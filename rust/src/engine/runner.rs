use crate::engine::edges::{
    artifact_uses_item_placeholder, capture_output_snapshots, check_file_disk,
    check_step_artifacts, load_step_outputs_context, merge_runtime_catalog, read_file_disk,
    resolve_escalated_executor, resolve_inject_payload, resolve_provider_runtime,
    resolve_subworkflow_candidates, summarize_outputs_context, validate_pre_step_inputs,
    verify_step_outputs_post_run, OutputSnapshot,
};
use crate::engine::executors::{
    run_shell_gate, run_streaming_command, AgentExecKind, AgentExecRequest,
    StepExecutor, StepExecutorCallbacks, TerminalAttachedEvent,
};
use crate::engine::expr::{
    build_effective_ctx, evaluate_condition, parse_git_log_commits, substitute_vars, GitCommit,
    DEFAULT_STEP_TIMEOUT_SEC, DRY_RUN_MIN_STEP_MS, DRY_RUN_MIN_SUBSTEP_MS,
};
use crate::engine::foreach::{
    parse_for_each_items, run_with_concurrency_and_deps, ForEachItem, ItemRunOutput,
};
use crate::engine::graph::{
    execute_workflow_graph, wait_minimum_duration, BoundsAction, ExhaustedAction, GraphHooks,
    GraphStepOutcome, WorkflowGraphResult,
};
use crate::engine::prompt::{build_judge_prompt, build_step_prompt, parse_judge_verdict, RetryContext};
use crate::spec::{load_runtime_registry, spec_meta};
use crate::yaml_doc::parse_yaml_to_json;
use async_trait::async_trait;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const MAX_SUBWORKFLOW_DEPTH: usize = 6;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeEvent {
    pub protocol_version: String,
    pub run_id: String,
    pub seq: usize,
    pub timestamp: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workflow_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub step_id: Option<String>,
    #[serde(rename = "type")]
    pub event_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payload: Option<Value>,
}

#[derive(Debug, Clone)]
pub struct HumanGateRequest {
    pub run_id: String,
    pub workflow_id: String,
    pub step_id: String,
    pub gate_id: String,
    pub message: String,
    pub show: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HumanGateDecision {
    pub decision: String, // "approve" | "reject" | "abort" | custom
    pub outcome: Option<String>,
    pub comment: String,
}

#[derive(Debug, Clone)]
pub struct EscalationPromptRequest {
    pub run_id: String,
    pub workflow_id: String,
    pub step_id: String,
    pub from_step_id: String,
    pub message: String,
    pub reason: String,
}

#[derive(Debug, Clone)]
pub enum EscalationDecision {
    Retry { comment: String },
    Continue { comment: String },
    Abort { reason: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StepEscalationInfo {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempt: Option<usize>,
}

#[async_trait]
pub trait RunnerCallbacks: Send + Sync {
    async fn on_event(&self, event: RuntimeEvent, track_on_card: bool, parent_run_id: Option<&str>);
    async fn on_terminal_attached(&self, _info: TerminalAttachedEvent) {}
    async fn on_agent_status(&self, _step_id: &str, _status: &str, _message: Option<&str>) {}
    async fn on_step_escalation(&self, _step_id: &str, _info: StepEscalationInfo) {}
    async fn on_reset_downstream(&self, _target_id: &str, _downstream: &HashSet<String>) {}
    async fn wait_human_gate(&self, req: HumanGateRequest) -> Option<HumanGateDecision> {
        let _ = req;
        None
    }
    async fn wait_human_escalation(
        &self,
        _req: EscalationPromptRequest,
    ) -> Option<EscalationDecision> {
        None
    }
}

pub fn make_run_id(prefix: &str) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let ts = (nanos / 1_000_000) as u64;
    let suffix = (nanos % 0xffffff) as u32;
    format!("{prefix}_{ts}_{suffix:06x}")
}

#[derive(Clone)]
pub struct WorkflowRunOptions {
    pub run_id: String,
    pub mode: String, // "live" | "dry-run"
    pub runtime_id: Option<String>,
    pub cwd: Option<String>,
    pub base_dir: Option<String>,
    pub repo_root: Option<String>,
    pub variables: Map<String, Value>,
    pub payload: Option<Value>,
    pub start_step_id: Option<String>,
    pub initial_completed_steps: Vec<String>,
    pub initial_retry_counts: HashMap<String, usize>,
    pub initial_step_run_counts: HashMap<String, usize>,
    pub auto_approve_human_in_dry_run: bool,
    pub executor_catalog_override: Option<Value>,
    pub depth: usize,
    pub track_on_card: bool,
    pub parent_run_id: Option<String>,
}

impl Default for WorkflowRunOptions {
    fn default() -> Self {
        Self {
            run_id: make_run_id("run"),
            mode: "dry-run".to_string(),
            runtime_id: None,
            cwd: None,
            base_dir: None,
            repo_root: None,
            variables: Map::new(),
            payload: None,
            start_step_id: None,
            initial_completed_steps: Vec::new(),
            initial_retry_counts: HashMap::new(),
            initial_step_run_counts: HashMap::new(),
            auto_approve_human_in_dry_run: false,
            executor_catalog_override: None,
            depth: 0,
            track_on_card: true,
            parent_run_id: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRunResult {
    pub ok: bool,
    pub aborted: bool,
    pub run_id: String,
    pub workflow_id: String,
    pub terminal: String,
    pub reason: String,
    pub completed_steps: Vec<String>,
    pub retry_counts: HashMap<String, usize>,
    pub step_run_counts: HashMap<String, usize>,
}

struct ExecCbForwarder {
    cb: Arc<dyn RunnerCallbacks>,
    opts: WorkflowRunOptions,
    workflow_id: String,
    seq_counter: Arc<AtomicUsize>,
    track_on_card: bool,
}

#[async_trait]
impl StepExecutorCallbacks for ExecCbForwarder {
    async fn on_log(&self, step_id: &str, level: &str, message: &str) {
        emit_ev(
            &self.cb,
            &self.opts,
            &self.workflow_id,
            &self.seq_counter,
            Some(step_id),
            "step.log",
            Some(json!({ "level": level, "message": message })),
        )
        .await;
    }

    async fn on_terminal_attached(&self, info: TerminalAttachedEvent) {
        if self.track_on_card {
            self.cb.on_terminal_attached(info).await;
        }
    }

    async fn on_agent_status(&self, step_id: &str, status: &str, message: Option<&str>) {
        if self.track_on_card {
            self.cb.on_agent_status(step_id, status, message).await;
        }
    }
}

fn load_runtime_catalog(cwd: &str, repo_root: Option<&str>, override_cat: Option<&Value>) -> Value {
    if let Some(ov) = override_cat {
        return ov.clone();
    }
    let root_path = repo_root.map(Path::new);
    let base = load_runtime_registry(None, root_path).unwrap_or_else(|_| json!({ "runtimes": {} }));
    let cwd_env = Path::new(cwd).join("env-profile.json");
    let root_env = repo_root.map(|r| Path::new(r).join("env-profile.json"));
    let env_profile = [Some(cwd_env), root_env]
        .into_iter()
        .flatten()
        .find(|p| p.is_file())
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
    merge_runtime_catalog(&base, env_profile.as_ref())
}

async fn run_git_capture(args: &[&str], cwd: &str) -> (bool, String) {
    let owned: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
    let out = run_streaming_command("git", &owned, cwd, Some(Duration::from_secs(5)), None, |_, _| {}).await;
    (out.ok, out.stdout)
}

async fn capture_step_commits(cwd: &str, before_sha: Option<&str>) -> Vec<GitCommit> {
    let (_, after_raw) = run_git_capture(&["rev-parse", "HEAD"], cwd).await;
    let after_sha = after_raw.trim();
    if let (Some(b), false) = (before_sha, after_sha.is_empty()) {
        if b != after_sha {
            let range = format!("{b}..HEAD");
            let (ok, out) = run_git_capture(&["log", "--format=%H\t%s", &range], cwd).await;
            if ok {
                let commits = parse_git_log_commits(&out);
                if !commits.is_empty() {
                    return commits;
                }
            }
        }
    }
    let (ok_up, out_up) = run_git_capture(&["log", "--format=%H\t%s", "@{u}..HEAD"], cwd).await;
    if ok_up && !out_up.trim().is_empty() {
        let commits = parse_git_log_commits(&out_up);
        if !commits.is_empty() {
            return commits;
        }
    }
    let (ok_one, out_one) = run_git_capture(&["log", "-n", "1", "--format=%H\t%s", "HEAD"], cwd).await;
    if ok_one && !out_one.trim().is_empty() {
        return parse_git_log_commits(&out_one);
    }
    Vec::new()
}

pub fn list_matches_disk(dir: &str, pattern: &str) -> Vec<String> {
    crate::engine::edges::list_wildcard_matches(dir, pattern)
}

fn list_git_commits_sync(cwd: &str) -> Vec<GitCommit> {
    let Ok(out) = std::process::Command::new("git")
        .args(["log", "--format=%H%x09%s", "-n", "50"])
        .current_dir(cwd)
        .output()
    else {
        return Vec::new();
    };
    if !out.status.success() {
        return Vec::new();
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    parse_git_log_commits(&stdout)
}

#[allow(clippy::too_many_arguments)]
async fn run_subworkflow_once(
    uses_raw: &str,
    effective_step: &Value,
    step_id: &str,
    workflow_id: &str,
    effective_cwd: &str,
    base_opts: &WorkflowRunOptions,
    vars: &Map<String, Value>,
    extra_ctx: &Value,
    retry_context: Option<&RetryContext>,
    item_tag: Option<&str>,
    executor: Arc<dyn StepExecutor>,
    cb: Arc<dyn RunnerCallbacks>,
    seq_counter: Arc<AtomicUsize>,
    is_aborted: Arc<AtomicBool>,
) -> (bool, String) {
    let sub_uses = substitute_vars(uses_raw, vars, Some(extra_ctx));
    let candidates = resolve_subworkflow_candidates(
        &sub_uses,
        base_opts.base_dir.as_deref().unwrap_or(""),
        effective_cwd,
        base_opts.repo_root.as_deref().unwrap_or(""),
    );
    let Some(sub_file) = candidates.into_iter().find(|p| Path::new(p).is_file()) else {
        let msg = format!("Sub-workflow not found: \"{sub_uses}\"");
        emit_ev(
            &cb,
            base_opts,
            workflow_id,
            &seq_counter,
            Some(step_id),
            "step.log",
            Some(json!({ "level": "error", "message": msg })),
        )
        .await;
        return (false, msg);
    };

    let sub_doc = match std::fs::read_to_string(&sub_file)
        .map_err(|e| e.to_string())
        .and_then(|raw| parse_yaml_to_json(&raw))
    {
        Ok(doc) => doc,
        Err(e) => {
            let msg = format!("Failed loading sub-workflow {sub_file}: {e}");
            emit_ev(
                &cb,
                base_opts,
                workflow_id,
                &seq_counter,
                Some(step_id),
                "step.log",
                Some(json!({ "level": "error", "message": msg })),
            )
            .await;
            return (false, msg);
        }
    };

    let mut sub_vars = vars.clone();
    if let Some(with_map) = effective_step.get("with").and_then(|v| v.as_object()) {
        for (k, v) in with_map {
            let v_str = match v {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            let resolved = substitute_vars(&v_str, vars, Some(extra_ctx));
            sub_vars.insert(k.clone(), Value::String(resolved));
        }
    }
    if let Some(rc) = retry_context {
        if let Some(ref reason) = rc.reason {
            if !reason.trim().is_empty() {
                sub_vars.insert("retry_reason".to_string(), Value::String(reason.clone()));
            }
        }
        if let Some(attempt) = rc.attempt {
            if attempt > 0 {
                sub_vars.insert(
                    "retry_attempt".to_string(),
                    Value::String(attempt.to_string()),
                );
            }
        }
        for inj in &rc.injected_files {
            if !inj.snippet.trim().is_empty() {
                sub_vars.insert(inj.slot.clone(), Value::String(inj.snippet.clone()));
            }
        }
    }

    let sub_run_id = make_run_id("sub");
    let tag_prefix = item_tag
        .map(|t| format!("[Sub-workflow {t}]"))
        .unwrap_or_else(|| "[Sub-workflow]".to_string());
    emit_ev(
        &cb,
        base_opts,
        workflow_id,
        &seq_counter,
        Some(step_id),
        "step.log",
        Some(json!({
            "level": "info",
            "message": format!("{tag_prefix} Entering {sub_uses} ({sub_file}, runId={sub_run_id})"),
        })),
    )
    .await;

    let mut sub_opts = base_opts.clone();
    sub_opts.run_id = sub_run_id;
    sub_opts.cwd = Some(effective_cwd.to_string());
    sub_opts.base_dir = Path::new(&sub_file)
        .parent()
        .map(|p| p.to_string_lossy().to_string());
    sub_opts.variables = sub_vars;
    if let Some(step_prov) = effective_step
        .pointer("/executor/provider")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        sub_opts.runtime_id = Some(step_prov.to_string());
    }
    sub_opts.start_step_id = None;
    sub_opts.initial_completed_steps = Vec::new();
    sub_opts.initial_retry_counts = HashMap::new();
    sub_opts.initial_step_run_counts = HashMap::new();
    sub_opts.depth = base_opts.depth + 1;
    sub_opts.track_on_card = false;
    sub_opts.parent_run_id = Some(
        base_opts
            .parent_run_id
            .clone()
            .unwrap_or_else(|| base_opts.run_id.clone()),
    );

    let sub_res = execute_workflow_boxed(sub_doc, sub_opts, executor, cb, is_aborted).await;
    if !sub_res.ok {
        let reason = if sub_res.reason.is_empty() {
            format!("Sub-workflow {sub_uses} exited {}", sub_res.terminal)
        } else {
            sub_res.reason
        };
        (false, reason)
    } else {
        (true, String::new())
    }
}

pub async fn execute_workflow(
    doc: Value,
    opts: WorkflowRunOptions,
    executor: Arc<dyn StepExecutor>,
    cb: Arc<dyn RunnerCallbacks>,
    is_aborted: Arc<AtomicBool>,
) -> WorkflowRunResult {
    execute_workflow_boxed(doc, opts, executor, cb, is_aborted).await
}

fn execute_workflow_boxed(
    doc: Value,
    opts: WorkflowRunOptions,
    executor: Arc<dyn StepExecutor>,
    cb: Arc<dyn RunnerCallbacks>,
    is_aborted: Arc<AtomicBool>,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = WorkflowRunResult> + Send>> {
    Box::pin(async move {
        let workflow_id = doc
            .pointer("/metadata/id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("workflow")
            .to_string();

        if opts.depth > MAX_SUBWORKFLOW_DEPTH {
            let msg = format!("Sub-workflow recursion depth exceeded ({MAX_SUBWORKFLOW_DEPTH}).");
            emit_ev(
                &cb,
                &opts,
                &workflow_id,
                &AtomicUsize::new(0),
                None,
                "run.failed",
                Some(json!({ "message": msg })),
            )
            .await;
            return WorkflowRunResult {
                ok: false,
                aborted: false,
                run_id: opts.run_id,
                workflow_id,
                terminal: "ABORT".to_string(),
                reason: msg,
                completed_steps: Vec::new(),
                retry_counts: HashMap::new(),
                step_run_counts: HashMap::new(),
            };
        }

        let seq_counter = Arc::new(AtomicUsize::new(0));
        let steps_arr = doc
            .get("steps")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        if steps_arr.is_empty() {
            let msg = "Workflow has no steps.".to_string();
            emit_ev(
                &cb,
                &opts,
                &workflow_id,
                &seq_counter,
                None,
                "run.failed",
                Some(json!({ "message": msg })),
            )
            .await;
            return WorkflowRunResult {
                ok: false,
                aborted: false,
                run_id: opts.run_id,
                workflow_id,
                terminal: "ABORT".to_string(),
                reason: msg,
                completed_steps: Vec::new(),
                retry_counts: HashMap::new(),
                step_run_counts: HashMap::new(),
            };
        }

        let default_cwd = std::env::current_dir()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| ".".to_string());
        let workspace_base_cwd = opts
            .cwd
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(&default_cwd)
            .to_string();
        let effective_cwd = match doc.pointer("/workspace/dir").and_then(|v| v.as_str()).map(|s| s.trim()).filter(|s| !s.is_empty()) {
            Some(wd) => {
                let sub = substitute_vars(wd, &opts.variables, None);
                let p = Path::new(&sub);
                if p.is_absolute() {
                    sub
                } else {
                    Path::new(&workspace_base_cwd).join(sub).to_string_lossy().to_string()
                }
            }
            None => workspace_base_cwd.clone(),
        };

        let catalog = load_runtime_catalog(
            &effective_cwd,
            opts.repo_root.as_deref(),
            opts.executor_catalog_override.as_ref(),
        );

        let entry_step = opts
            .start_step_id
            .as_deref()
            .and_then(|id| steps_arr.iter().find(|s| s.get("id").and_then(|v| v.as_str()) == Some(id)))
            .or_else(|| {
                steps_arr.iter().find(|s| {
                    matches!(
                        s.pointer("/trigger/type").and_then(|v| v.as_str()),
                        Some("manual" | "schedule" | "webhook")
                    )
                })
            })
            .or_else(|| steps_arr.first())
            .cloned()
            .unwrap();
        let entry_step_id = entry_step
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        // Build base extra context with trigger + vars + preloaded completed step outputs
        let mut steps_ctx_map = Map::new();
        for sid in &opts.initial_completed_steps {
            if sid == &entry_step_id {
                continue;
            }
            if let Some(done_step) = steps_arr
                .iter()
                .find(|s| s.get("id").and_then(|v| v.as_str()) == Some(sid.as_str()))
            {
                let out_ctx = load_step_outputs_context(
                    done_step,
                    &effective_cwd,
                    &opts.variables,
                    &read_file_disk,
                    Some(&list_matches_disk),
                    None,
                );
                steps_ctx_map.insert(sid.clone(), json!({ "outputs": out_ctx.to_json() }));
            }
        }

        let trigger_payload = opts.payload.clone().unwrap_or_else(|| json!({}));
        let shared_steps_ctx = Arc::new(Mutex::new(steps_ctx_map));

        let build_base_extra_ctx = {
            let doc_c = doc.clone();
            let vars_c = opts.variables.clone();
            let trig_p = trigger_payload.clone();
            let steps_arc = Arc::clone(&shared_steps_ctx);
            let run_id_c = opts.run_id.clone();
            move || -> Value {
                let s_map = steps_arc.lock().unwrap().clone();
                json!({
                    "run": { "id": run_id_c },
                    "doc": doc_c,
                    "trigger": { "payload": trig_p },
                    "vars": vars_c,
                    "steps": Value::Object(s_map),
                })
            }
        };

        emit_ev(
            &cb,
            &opts,
            &workflow_id,
            &seq_counter,
            None,
            "run.started",
            Some(json!({ "mode": opts.mode, "entryStepId": entry_step_id })),
        )
        .await;

        struct RunnerHooks {
            doc: Value,
            opts: WorkflowRunOptions,
            workflow_id: String,
            effective_cwd: String,
            catalog: Value,
            executor: Arc<dyn StepExecutor>,
            cb: Arc<dyn RunnerCallbacks>,
            is_aborted: Arc<AtomicBool>,
            seq_counter: Arc<AtomicUsize>,
            shared_steps_ctx: Arc<Mutex<Map<String, Value>>>,
            trigger_payload: Value,
            call_seq: AtomicUsize,
        }

        impl RunnerHooks {
            fn base_extra_ctx(&self) -> Value {
                let s_map = self.shared_steps_ctx.lock().unwrap().clone();
                json!({
                    "run": { "id": self.opts.run_id },
                    "doc": self.doc,
                    "trigger": { "payload": self.trigger_payload },
                    "vars": self.opts.variables,
                    "steps": Value::Object(s_map),
                })
            }

            async fn emit(&self, step_id: Option<&str>, event_type: &str, payload: Option<Value>) {
                emit_ev(
                    &self.cb,
                    &self.opts,
                    &self.workflow_id,
                    &self.seq_counter,
                    step_id,
                    event_type,
                    payload,
                )
                .await;
            }
        }

        #[async_trait]
        impl GraphHooks for RunnerHooks {
            fn is_aborted(&self) -> bool {
                self.is_aborted.load(Ordering::SeqCst)
            }

            async fn on_resume_skip(&self, step: &Value) -> Option<Value> {
                let sid = step.get("id").and_then(|v| v.as_str()).unwrap_or("");
                self.emit(
                    Some(sid),
                    "step.log",
                    Some(json!({ "level": "info", "message": format!("[Resume] Skipping completed step \"{sid}\"") })),
                )
                .await;
                let base_ctx = self.base_extra_ctx();
                let out_ctx = load_step_outputs_context(
                    step,
                    &self.effective_cwd,
                    &self.opts.variables,
                    &read_file_disk,
                    Some(&list_matches_disk),
                    Some(&base_ctx),
                );
                let out_json = out_ctx.to_json();
                {
                    let mut map = self.shared_steps_ctx.lock().unwrap();
                    map.insert(sid.to_string(), json!({ "outputs": out_json }));
                }
                let updated_base = self.base_extra_ctx();
                let eval_ctx = json!({
                    "outputs": out_json,
                    "steps": updated_base.get("steps").cloned().unwrap_or(json!({})),
                    "trigger": { "payload": self.trigger_payload },
                    "vars": self.opts.variables,
                });
                crate::engine::edges::select_pass_edge(step, &eval_ctx).edge
            }

            async fn on_fork(&self, step: &Value, targets: &[String]) {
                let sid = step.get("id").and_then(|v| v.as_str()).unwrap_or("");
                self.emit(Some(sid), "branch.forked", Some(json!({ "targets": targets }))).await;
            }

            async fn on_join_wait(&self, join_step: &Value, missing: &[String]) {
                let sid = join_step.get("id").and_then(|v| v.as_str()).unwrap_or("");
                self.emit(
                    Some(sid),
                    "step.log",
                    Some(json!({
                        "level": "info",
                        "message": format!("Join step \"{sid}\" waiting for branch(es): {}", missing.join(", ")),
                    })),
                )
                .await;
            }

            async fn on_join_ready(&self, join_step: &Value, join_mode: &str, arrived: &[String]) {
                let sid = join_step.get("id").and_then(|v| v.as_str()).unwrap_or("");
                self.emit(
                    Some(sid),
                    "branch.joined",
                    Some(json!({ "join": join_mode, "arrived": arrived })),
                )
                .await;
            }

            async fn on_reset_downstream(&self, target_id: &str, downstream: &HashSet<String>) {
                self.cb.on_reset_downstream(target_id, downstream).await;
            }

            async fn on_retry(
                &self,
                from_step: &Value,
                target_step: &Value,
                fail_edge: &Value,
                attempt: usize,
                max_retries: usize,
                res: &GraphStepOutcome,
            ) -> RetryContext {
                let from_id = from_step.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let target_id = target_step.get("id").and_then(|v| v.as_str()).unwrap_or("");
                self.emit(
                    Some(from_id),
                    "loop.retrying",
                    Some(json!({
                        "from": from_id,
                        "to": target_id,
                        "attempt": attempt,
                        "max": max_retries,
                    })),
                )
                .await;

                let base_ctx = self.base_extra_ctx();
                let (inj_lines, injected_files) = resolve_inject_payload(
                    fail_edge,
                    Some(from_step),
                    &self.effective_cwd,
                    &self.opts.variables,
                    &read_file_disk,
                    &res.verification_results,
                    &res.human_comment,
                    Some(&base_ctx),
                );
                for line in inj_lines {
                    self.emit(
                        Some(target_id),
                        "step.log",
                        Some(json!({ "level": "info", "message": line })),
                    )
                    .await;
                }

                let target_rt = resolve_provider_runtime(
                    self.opts.runtime_id.as_deref(),
                    target_step,
                    &self.catalog,
                );
                let esc_exec = resolve_escalated_executor(
                    target_step,
                    fail_edge,
                    Some(&target_rt.profile),
                );

                if fail_edge.get("escalate").is_some() {
                    let esc_model = esc_exec
                        .get("model")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .map(String::from);
                    let esc_effort = esc_exec
                        .get("effort")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .map(String::from);
                    self.cb
                        .on_step_escalation(
                            target_id,
                            StepEscalationInfo {
                                model: esc_model.clone(),
                                effort: esc_effort.clone(),
                                attempt: Some(attempt),
                            },
                        )
                        .await;
                    self.emit(
                        Some(target_id),
                        "step.log",
                        Some(json!({
                            "level": "warn",
                            "message": format!(
                                "Escalating \"{}\" -> model={}, effort={}",
                                target_id,
                                esc_model.as_deref().unwrap_or("default"),
                                esc_effort.as_deref().unwrap_or("default")
                            ),
                        })),
                    )
                    .await;
                }

                RetryContext {
                    attempt: Some(attempt),
                    max: Some(max_retries),
                    from_step: Some(from_id.to_string()),
                    reason: if res.reason.is_empty() {
                        None
                    } else {
                        Some(res.reason.clone())
                    },
                    human_comment: if res.human_comment.is_empty() {
                        None
                    } else {
                        Some(res.human_comment.clone())
                    },
                    inject: fail_edge.get("inject").cloned(),
                    injected_files,
                    escalated_executor: Some(esc_exec),
                }
            }

            async fn on_exhausted(
                &self,
                from_step: &Value,
                fail_edge: &Value,
                ex_target: &str,
                attempt: usize,
                max_retries: usize,
                res: &GraphStepOutcome,
                step_ids: &HashSet<String>,
            ) -> ExhaustedAction {
                let from_id = from_step.get("id").and_then(|v| v.as_str()).unwrap_or("");
                self.emit(
                    Some(from_id),
                    "loop.exhausted",
                    Some(json!({
                        "from": from_id,
                        "to": fail_edge.get("goto").and_then(|v| v.as_str()).unwrap_or(""),
                        "attempt": attempt,
                        "max": max_retries,
                        "terminal": ex_target,
                    })),
                )
                .await;

                if ex_target == "HUMAN_ESCALATION" {
                    let goto_id = fail_edge
                        .get("goto")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let req = EscalationPromptRequest {
                        run_id: self.opts.run_id.clone(),
                        workflow_id: self.workflow_id.clone(),
                        step_id: if goto_id.is_empty() {
                            from_id.to_string()
                        } else {
                            goto_id.clone()
                        },
                        from_step_id: from_id.to_string(),
                        message: format!(
                            "Retry budget exhausted ({attempt}/{max_retries}) after {from_id} failed: {}. Approve to continue or Reject to abort.",
                            res.reason
                        ),
                        reason: res.reason.clone(),
                    };
                    if let Some(decision) = self.cb.wait_human_escalation(req).await {
                        match decision {
                            EscalationDecision::Retry { comment } => {
                                if !goto_id.is_empty() && step_ids.contains(&goto_id) {
                                    return ExhaustedAction::Goto {
                                        goto: goto_id,
                                        retry_context: Some(RetryContext {
                                            attempt: Some(attempt + 1),
                                            max: Some(max_retries + 1),
                                            from_step: Some(from_id.to_string()),
                                            reason: Some(res.reason.clone()),
                                            human_comment: Some(comment),
                                            inject: fail_edge.get("inject").cloned(),
                                            injected_files: Vec::new(),
                                            escalated_executor: None,
                                        }),
                                    };
                                }
                                return ExhaustedAction::Continue;
                            }
                            EscalationDecision::Continue { .. } => {
                                return ExhaustedAction::Continue;
                            }
                            EscalationDecision::Abort { reason } => {
                                return ExhaustedAction::Abort {
                                    reason: Some(reason),
                                    terminal: Some("HUMAN_ESCALATION".to_string()),
                                };
                            }
                        }
                    }
                    return ExhaustedAction::Abort {
                        reason: Some(format!(
                            "Retry budget exhausted ({attempt}/{max_retries}) -> HUMAN_ESCALATION"
                        )),
                        terminal: Some("HUMAN_ESCALATION".to_string()),
                    };
                }

                if ex_target == "END" {
                    return ExhaustedAction::Goto {
                        goto: "END".to_string(),
                        retry_context: None,
                    };
                }
                if crate::engine::expr::is_terminal_state(ex_target) {
                    return ExhaustedAction::Abort {
                        reason: Some(format!("Retry budget exhausted ({attempt}/{max_retries}) -> {ex_target}")),
                        terminal: Some(ex_target.to_string()),
                    };
                }
                if step_ids.contains(ex_target) {
                    return ExhaustedAction::Goto {
                        goto: ex_target.to_string(),
                        retry_context: None,
                    };
                }
                ExhaustedAction::Abort {
                    reason: Some(format!("onExhausted target \"{ex_target}\" not found")),
                    terminal: Some("ABORT".to_string()),
                }
            }

            async fn on_bounds_exceeded(&self, step: &Value, max_runs: usize) -> BoundsAction {
                let sid = step.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let msg = format!("Step \"{sid}\" exceeded bounds.max ({max_runs})");
                self.emit(
                    Some(sid),
                    "step.log",
                    Some(json!({ "level": "error", "message": msg })),
                )
                .await;
                BoundsAction::Abort { reason: msg }
            }

            async fn run_step(
                &self,
                step: Value,
                retry_context: Option<RetryContext>,
            ) -> GraphStepOutcome {
                let step_id = step.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let step_name = step
                    .get("name")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&step_id)
                    .to_string();
                let mut effective_step = step.clone();
                if let Some(ref rc) = retry_context {
                    if let Some(ref esc_exec) = rc.escalated_executor {
                        if let Some(obj) = effective_step.as_object_mut() {
                            obj.insert("executor".to_string(), esc_exec.clone());
                        }
                    }
                }

                let timeout_sec = effective_step
                    .pointer("/executor/budget/timeoutSec")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(DEFAULT_STEP_TIMEOUT_SEC);
                let agent_name = effective_step
                    .pointer("/executor/agent")
                    .or_else(|| effective_step.pointer("/executor/role"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("orchestrator")
                    .to_string();
                let model_name = effective_step
                    .pointer("/executor/model")
                    .and_then(|v| v.as_str())
                    .unwrap_or("default")
                    .to_string();
                let effort_name = effective_step
                    .pointer("/executor/effort")
                    .and_then(|v| v.as_str())
                    .unwrap_or("medium")
                    .to_string();

                let resolved_rt = resolve_provider_runtime(
                    self.opts.runtime_id.as_deref(),
                    &effective_step,
                    &self.catalog,
                );

                let started = Instant::now();
                self.emit(
                    Some(&step_id),
                    "step.started",
                    Some(json!({
                        "agent": agent_name,
                        "model": model_name,
                        "effort": effort_name,
                        "provider": resolved_rt.id,
                        "mode": self.opts.mode,
                    })),
                )
                .await;

                let base_ctx = self.base_extra_ctx();
                let mut step_ok = true;
                let mut manual_override_pass = false;
                let mut fail_reason = String::new();
                let mut human_comment = String::new();
                let mut last_agent_output = String::new();

                if self.opts.mode == "live" {
                    if let Err(pre_err) = validate_pre_step_inputs(
                        &effective_step,
                        Some(&self.doc),
                        &self.effective_cwd,
                        &self.opts.variables,
                        Some(&base_ctx),
                    ) {
                        step_ok = false;
                        fail_reason = pre_err.clone();
                        self.emit(
                            Some(&step_id),
                            "step.log",
                            Some(json!({
                                "level": "error",
                                "message": pre_err,
                            })),
                        )
                        .await;
                    }
                } else {
                    let pre_check = check_step_artifacts(
                        &effective_step,
                        &self.effective_cwd,
                        &self.opts.variables,
                        &check_file_disk,
                        Some(&list_matches_disk),
                        Some(&base_ctx),
                    );
                    if !pre_check.missing_inputs.is_empty() {
                        let missing_names: Vec<&str> = pre_check
                            .missing_inputs
                            .iter()
                            .map(|m| m.name.as_str())
                            .collect();
                        self.emit(
                            Some(&step_id),
                            "step.log",
                            Some(json!({
                                "level": "info",
                                "message": format!("Missing required input(s): {}", missing_names.join(", ")),
                            })),
                        )
                        .await;
                    }
                }

                // Capture pre-step output fingerprints (for stale-file detection) and git SHA
                let pre_out_snapshots = if self.opts.mode == "live" && step_ok {
                    capture_output_snapshots(
                        &effective_step,
                        &self.effective_cwd,
                        &self.opts.variables,
                        Some(&base_ctx),
                    )
                } else {
                    OutputSnapshot::default()
                };
                let (_, before_sha_raw) = run_git_capture(&["rev-parse", "HEAD"], &self.effective_cwd).await;
                let before_sha = Some(before_sha_raw.trim().to_string()).filter(|s| !s.is_empty());

                let min_dry_ms = if self.opts.depth > 0 {
                    DRY_RUN_MIN_SUBSTEP_MS
                } else {
                    DRY_RUN_MIN_STEP_MS
                };

                let uses_opt: Option<String> = effective_step
                    .get("uses")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());

                // Branch 1: Pre-flight failed
                if !step_ok {
                    // Pre-flight input/placeholder validation failed in live mode; skip step body.
                } else if effective_step
                    .pointer("/execution/mode")
                    .and_then(|v| v.as_str())
                    == Some("for_each")
                {
                    // Branch 2: `for_each` fan-out (supports BOTH normal agent steps AND `uses:` sub-workflows per item!)
                    let cwd_for_commits = self.effective_cwd.clone();
                    let list_commits_fn = move |_prod_id: Option<&str>| -> Vec<GitCommit> {
                        list_git_commits_sync(&cwd_for_commits)
                    };
                    let items = parse_for_each_items(
                        &effective_step,
                        Some(&self.doc),
                        &self.effective_cwd,
                        &self.opts.variables,
                        &read_file_disk,
                        Some(&list_matches_disk),
                        Some(&list_commits_fn),
                        Some(&base_ctx),
                    );
                    let items_src = effective_step
                        .pointer("/execution/items")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let min_items = effective_step
                        .pointer("/execution/min_items")
                        .and_then(|v| v.as_u64())
                        .map(|n| n as usize)
                        .unwrap_or(1);
                    let max_items = effective_step
                        .pointer("/execution/max_items")
                        .and_then(|v| v.as_u64())
                        .map(|n| n as usize);

                    if self.opts.mode == "live" && items.len() < min_items {
                        step_ok = false;
                        fail_reason = format!(
                            "[for_each] Expected at least {min_items} item(s) from \"{items_src}\", found {} (set execution.min_items: 0 to allow empty).",
                            items.len()
                        );
                        self.emit(
                            Some(&step_id),
                            "step.log",
                            Some(json!({
                                "level": "error",
                                "message": fail_reason,
                            })),
                        )
                        .await;
                    } else if self.opts.mode == "live" && max_items.map(|m| items.len() > m).unwrap_or(false) {
                        let max_v = max_items.unwrap();
                        step_ok = false;
                        fail_reason = format!(
                            "[for_each] Expected at most {max_v} item(s) from \"{items_src}\", found {}.",
                            items.len()
                        );
                        self.emit(
                            Some(&step_id),
                            "step.log",
                            Some(json!({
                                "level": "error",
                                "message": fail_reason,
                            })),
                        )
                        .await;
                    } else if items.is_empty() {
                        self.emit(
                            Some(&step_id),
                            "step.log",
                            Some(json!({
                                "level": "info",
                                "message": format!("[for_each] 0 items parsed from \"{items_src}\" — continuing."),
                            })),
                        )
                        .await;
                        if self.opts.mode != "live" {
                            wait_minimum_duration(started, min_dry_ms, &self.is_aborted, 150).await;
                        }
                    } else {
                        let max_conc = effective_step
                            .pointer("/execution/max_concurrency")
                            .and_then(|v| v.as_u64())
                            .map(|n| n as usize)
                            .unwrap_or(3)
                            .max(1);
                        let mode_hint = if let Some(ref u) = uses_opt {
                            format!(", sub-workflow={u}")
                        } else {
                            String::new()
                        };
                        self.emit(
                            Some(&step_id),
                            "step.log",
                            Some(json!({
                                "level": "info",
                                "message": format!("[for_each] Dispatching {} item(s) (max_concurrency={max_conc}{mode_hint})", items.len()),
                            })),
                        )
                        .await;

                        let is_live = self.opts.mode == "live";
                        let has_item_outputs = effective_step
                            .get("outputs")
                            .and_then(|v| v.as_array())
                            .map(|arr| arr.iter().any(artifact_uses_item_placeholder))
                            .unwrap_or(false);
                        let eff_step_c = effective_step.clone();
                        let doc_c = self.doc.clone();
                        let vars_c = self.opts.variables.clone();
                        let cwd_c = self.effective_cwd.clone();
                        let retry_c = retry_context.clone();
                        let base_ctx_c = base_ctx.clone();
                        let wf_id_c = self.workflow_id.clone();
                        let run_id_c = self.opts.run_id.clone();
                        let rt_c = resolved_rt.clone();
                        let exec_c = Arc::clone(&self.executor);
                        let cb_c = Arc::clone(&self.cb);
                        let seq_c = Arc::clone(&self.seq_counter);
                        let opts_c = self.opts.clone();
                        let aborted_c = Arc::clone(&self.is_aborted);
                        let sid_c = step_id.clone();
                        let uses_c = uses_opt.clone();
                        let call_seq_base = self.call_seq.fetch_add(items.len(), Ordering::SeqCst);

                        let batch = run_with_concurrency_and_deps(
                            items,
                            max_conc,
                            Arc::clone(&self.is_aborted),
                            move |item: ForEachItem, idx: usize, total: usize| {
                                let eff_step_i = eff_step_c.clone();
                                let doc_i = doc_c.clone();
                                let vars_i = vars_c.clone();
                                let cwd_i = cwd_c.clone();
                                let retry_i = retry_c.clone();
                                let base_ctx_i = base_ctx_c.clone();
                                let wf_id_i = wf_id_c.clone();
                                let run_id_i = run_id_c.clone();
                                let rt_i = rt_c.clone();
                                let exec_i = Arc::clone(&exec_c);
                                let cb_i = Arc::clone(&cb_c);
                                let seq_i = Arc::clone(&seq_c);
                                let opts_i = opts_c.clone();
                                let aborted_i = Arc::clone(&aborted_c);
                                let sid_i = sid_c.clone();
                                let uses_i = uses_c.clone();

                                Box::pin(async move {
                                    let fe_val = json!({
                                        "i": idx + 1,
                                        "index": idx,
                                        "total": total,
                                        "id": item.id,
                                        "label": item.label,
                                        "raw": item.raw,
                                    });
                                    let raw_str = match &item.raw {
                                        Value::String(s) => s.clone(),
                                        Value::Null => item.label.clone(),
                                        other => serde_json::to_string(other).unwrap_or_else(|_| item.label.clone()),
                                    };
                                    let mut item_vars = vars_i.clone();
                                    item_vars.insert("item_id".to_string(), Value::String(item.id.clone()));
                                    item_vars.insert("item_label".to_string(), Value::String(item.label.clone()));
                                    item_vars.insert("item_index".to_string(), Value::String((idx + 1).to_string()));
                                    item_vars.insert("item_total".to_string(), Value::String(total.to_string()));
                                    item_vars.insert("item".to_string(), Value::String(raw_str));

                                    let mut item_ctx_map = base_ctx_i
                                        .as_object()
                                        .cloned()
                                        .unwrap_or_default();
                                    item_ctx_map.insert("item".to_string(), fe_val.clone());
                                    item_ctx_map.insert("vars".to_string(), Value::Object(item_vars.clone()));
                                    let item_ctx = Value::Object(item_ctx_map);

                                    let item_pre_snap = if is_live && has_item_outputs {
                                        capture_output_snapshots(
                                            &eff_step_i,
                                            &cwd_i,
                                            &item_vars,
                                            Some(&item_ctx),
                                        )
                                    } else {
                                        OutputSnapshot::default()
                                    };

                                    // Case 2A: `for_each` + `uses:` (run reusable sub-workflow once per item!)
                                    if let Some(ref uses_raw_str) = uses_i {
                                        let item_tag = format!("[{}/{}] {}", idx + 1, total, item.id);
                                        let (sub_ok, sub_err) = run_subworkflow_once(
                                            uses_raw_str,
                                            &eff_step_i,
                                            &sid_i,
                                            &wf_id_i,
                                            &cwd_i,
                                            &opts_i,
                                            &item_vars,
                                            &item_ctx,
                                            retry_i.as_ref(),
                                            Some(&item_tag),
                                            exec_i,
                                            Arc::clone(&cb_i),
                                            Arc::clone(&seq_i),
                                            aborted_i,
                                        )
                                        .await;
                                        if !sub_ok {
                                            return ItemRunOutput {
                                                ok: false,
                                                value: json!({ "error": sub_err }),
                                            };
                                        }
                                        if is_live && has_item_outputs {
                                            if let Err(v_err) = verify_step_outputs_post_run(
                                                &eff_step_i,
                                                Some(&doc_i),
                                                &cwd_i,
                                                &item_vars,
                                                Some(&item_ctx),
                                                &item_pre_snap,
                                            ) {
                                                emit_ev(
                                                    &cb_i,
                                                    &opts_i,
                                                    &wf_id_i,
                                                    &seq_i,
                                                    Some(&sid_i),
                                                    "step.log",
                                                    Some(json!({ "level": "error", "message": v_err })),
                                                )
                                                .await;
                                                return ItemRunOutput {
                                                    ok: false,
                                                    value: json!({ "error": v_err }),
                                                };
                                            }
                                        }
                                        return ItemRunOutput {
                                            ok: true,
                                            value: Value::Null,
                                        };
                                    }

                                    // Case 2B: `for_each` with normal agent step
                                    let prompt = build_step_prompt(
                                        &eff_step_i,
                                        Some(&doc_i),
                                        &item_vars,
                                        &cwd_i,
                                        retry_i.as_ref(),
                                        &[],
                                        Some(&item_ctx),
                                        Some(&fe_val),
                                    );
                                    if !is_live {
                                        tokio::time::sleep(Duration::from_millis(150)).await;
                                        emit_ev(
                                            &cb_i,
                                            &opts_i,
                                            &wf_id_i,
                                            &seq_i,
                                            Some(&sid_i),
                                            "step.log",
                                            Some(json!({
                                                "level": "ok",
                                                "message": format!("[Dry-Run] for_each [{}/{}] {} simulated pass", idx + 1, total, item.label),
                                            })),
                                        )
                                        .await;
                                        return ItemRunOutput {
                                            ok: true,
                                            value: Value::Null,
                                        };
                                    }

                                    let record_card = opts_i.track_on_card && idx == 0;
                                    let fwd = Arc::new(ExecCbForwarder {
                                        cb: Arc::clone(&cb_i),
                                        opts: opts_i.clone(),
                                        workflow_id: wf_id_i.clone(),
                                        seq_counter: Arc::clone(&seq_i),
                                        track_on_card: record_card,
                                    });

                                    let req = AgentExecRequest {
                                        call_id: format!("{run_id_i}:{sid_i}:fe:{}", call_seq_base + idx),
                                        run_id: run_id_i.clone(),
                                        step_id: sid_i.clone(),
                                        step: eff_step_i.clone(),
                                        workflow_id: wf_id_i.clone(),
                                        cwd: cwd_i.clone(),
                                        prompt,
                                        kind: AgentExecKind::ForEachItem,
                                        record_on_step_card: record_card,
                                        title: format!(
                                            "{} [{}]",
                                            eff_step_i.get("name").and_then(|v| v.as_str()).unwrap_or(&sid_i),
                                            item.label
                                        ),
                                        runtime_id: rt_i.id.clone(),
                                        binary: rt_i.binary.clone(),
                                        profile: rt_i.profile.clone(),
                                        timeout_sec,
                                        for_each_index: Some(idx),
                                        tab_title: format!("{sid_i}[{}]", idx + 1),
                                        labels: HashMap::new(),
                                        metadata: json!({
                                            "agenticworkflow": {
                                                "runId": run_id_i,
                                                "stepId": sid_i,
                                                "forEachIndex": idx,
                                            }
                                        }),
                                    };
                                    let res = exec_i.execute_agent(req, Arc::clone(&aborted_i), fwd).await;
                                    if res.canceled_by_user {
                                        aborted_i.store(true, Ordering::SeqCst);
                                    }
                                    if res.ok && is_live && has_item_outputs {
                                        if let Err(v_err) = verify_step_outputs_post_run(
                                            &eff_step_i,
                                            Some(&doc_i),
                                            &cwd_i,
                                            &item_vars,
                                            Some(&item_ctx),
                                            &item_pre_snap,
                                        ) {
                                            emit_ev(
                                                &cb_i,
                                                &opts_i,
                                                &wf_id_i,
                                                &seq_i,
                                                Some(&sid_i),
                                                "step.log",
                                                Some(json!({ "level": "error", "message": v_err })),
                                            )
                                            .await;
                                            return ItemRunOutput {
                                                ok: false,
                                                value: json!({ "error": v_err }),
                                            };
                                        }
                                    }
                                    ItemRunOutput {
                                        ok: res.ok,
                                        value: json!({
                                            "error": res.error,
                                            "outputText": res.output_text,
                                        }),
                                    }
                                })
                            },
                        )
                        .await;

                        if !is_live {
                            wait_minimum_duration(started, min_dry_ms, &self.is_aborted, 150).await;
                        }
                        if !batch.all_passed {
                            step_ok = false;
                            let msgs: Vec<String> = batch
                                .failed_items
                                .iter()
                                .map(|f| {
                                    format!(
                                        "{}: {}",
                                        f.id,
                                        f.reason.as_deref().unwrap_or("failed")
                                    )
                                })
                                .collect();
                            fail_reason = format!("for_each item failure(s): {}", msgs.join("; "));
                        }
                    }
                } else if let Some(ref uses_raw) = uses_opt {
                    // Branch 3: Single sub-workflow (`step.uses`)
                    let (sub_ok, sub_err) = run_subworkflow_once(
                        uses_raw,
                        &effective_step,
                        &step_id,
                        &self.workflow_id,
                        &self.effective_cwd,
                        &self.opts,
                        &self.opts.variables,
                        &base_ctx,
                        retry_context.as_ref(),
                        None,
                        Arc::clone(&self.executor),
                        Arc::clone(&self.cb),
                        Arc::clone(&self.seq_counter),
                        Arc::clone(&self.is_aborted),
                    )
                    .await;
                    if !sub_ok {
                        step_ok = false;
                        fail_reason = sub_err;
                    }
                } else {
                    // Branch 3: Single step execution
                    let prompt = build_step_prompt(
                        &effective_step,
                        Some(&self.doc),
                        &self.opts.variables,
                        &self.effective_cwd,
                        retry_context.as_ref(),
                        &[],
                        Some(&base_ctx),
                        None,
                    );

                    if self.opts.mode != "live" {
                        let aborted = wait_minimum_duration(started, min_dry_ms, &self.is_aborted, 150).await;
                        if aborted {
                            step_ok = false;
                            fail_reason = "Aborted".to_string();
                        } else {
                            self.emit(
                                Some(&step_id),
                                "step.log",
                                Some(json!({
                                    "level": "info",
                                    "message": format!(
                                        "[Dry-Run] Simulated step \"{}\" (provider={}, model={}, effort={})",
                                        step_name, resolved_rt.id, model_name, effort_name
                                    ),
                                })),
                            )
                            .await;
                        }
                    } else {
                        let fwd = Arc::new(ExecCbForwarder {
                            cb: Arc::clone(&self.cb),
                            opts: self.opts.clone(),
                            workflow_id: self.workflow_id.clone(),
                            seq_counter: Arc::clone(&self.seq_counter),
                            track_on_card: self.opts.track_on_card,
                        });

                        let call_num = self.call_seq.fetch_add(1, Ordering::SeqCst);
                        let req = AgentExecRequest {
                            call_id: format!("{}:{step_id}:{call_num}", self.opts.run_id),
                            run_id: self.opts.run_id.clone(),
                            step_id: step_id.clone(),
                            step: effective_step.clone(),
                            workflow_id: self.workflow_id.clone(),
                            cwd: self.effective_cwd.clone(),
                            prompt,
                            kind: AgentExecKind::Step,
                            record_on_step_card: self.opts.track_on_card,
                            title: step_name.clone(),
                            runtime_id: resolved_rt.id.clone(),
                            binary: resolved_rt.binary.clone(),
                            profile: resolved_rt.profile.clone(),
                            timeout_sec,
                            for_each_index: None,
                            tab_title: step_id.clone(),
                            labels: HashMap::new(),
                            metadata: json!({
                                "agenticworkflow": {
                                    "runId": self.opts.run_id,
                                    "workflowId": self.workflow_id,
                                    "stepId": step_id,
                                }
                            }),
                        };
                        let res = self
                            .executor
                            .execute_agent(req, Arc::clone(&self.is_aborted), fwd)
                            .await;
                        last_agent_output = res.output_text.clone();
                        manual_override_pass = res.ok && res.manual_override;
                        if res.canceled_by_user {
                            self.is_aborted.store(true, Ordering::SeqCst);
                            let abort_reason = res
                                .error
                                .unwrap_or_else(|| "Agent session stopped by user".to_string());
                            return GraphStepOutcome {
                                outcome: "abort".to_string(),
                                reason: abort_reason,
                                ..Default::default()
                            };
                        }
                        if !res.ok {
                            step_ok = false;
                            fail_reason = res.error.unwrap_or_else(|| "Agent execution failed".to_string());
                        }
                    }
                }

                // Abort check right after step body
                if self.is_aborted.load(Ordering::SeqCst) {
                    return GraphStepOutcome {
                        outcome: "abort".to_string(),
                        reason: "Aborted".to_string(),
                        ..Default::default()
                    };
                }

                // Load outputs + git commits context
                let step_commits = if step_ok && self.opts.mode == "live" {
                    capture_step_commits(&self.effective_cwd, before_sha.as_deref()).await
                } else {
                    Vec::new()
                };
                if step_ok && !manual_override_pass && self.opts.mode == "live" {
                    if let Err(verify_err) = verify_step_outputs_post_run(
                        &effective_step,
                        Some(&self.doc),
                        &self.effective_cwd,
                        &self.opts.variables,
                        Some(&base_ctx),
                        &pre_out_snapshots,
                    ) {
                        step_ok = false;
                        fail_reason = verify_err;
                        self.emit(
                            Some(&step_id),
                            "step.log",
                            Some(json!({
                                "level": "error",
                                "message": fail_reason,
                            })),
                        )
                        .await;
                    }
                }

                let out_ctx = load_step_outputs_context(
                    &effective_step,
                    &self.effective_cwd,
                    &self.opts.variables,
                    &read_file_disk,
                    Some(&list_matches_disk),
                    Some(&base_ctx),
                );
                let out_json = out_ctx.to_json();
                {
                    let mut map = self.shared_steps_ctx.lock().unwrap();
                    let commits_json: Value = serde_json::to_value(&step_commits).unwrap_or(json!([]));
                    map.insert(
                        step_id.clone(),
                        json!({
                            "outputs": out_json,
                            "commits": commits_json,
                        }),
                    );
                }

                // Verification gates
                let mut verification_results: Map<String, Value> = Map::new();
                let mut last_decision_val = Value::Null;
                let ver_gates = effective_step
                    .get("verification")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();

                for gate in ver_gates {
                    if !step_ok || self.is_aborted.load(Ordering::SeqCst) {
                        break;
                    }
                    let gate_id = gate
                        .get("id")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .unwrap_or("gate")
                        .to_string();
                    let gate_type = gate
                        .get("type")
                        .and_then(|v| v.as_str())
                        .unwrap_or("deterministic")
                        .to_string();

                    let updated_steps = Value::Object(self.shared_steps_ctx.lock().unwrap().clone());
                    let gate_eval_ctx = json!({
                        "outputs": out_json,
                        "steps": updated_steps,
                        "verification": Value::Object(verification_results.clone()),
                        "decision": last_decision_val,
                        "trigger": { "payload": self.trigger_payload },
                        "vars": self.opts.variables,
                    });

                    if gate_type == "deterministic" {
                        let cmd_raw = gate.get("command").and_then(|v| v.as_str()).unwrap_or("");
                        let cmd_sub = substitute_vars(cmd_raw, &self.opts.variables, Some(&base_ctx));
                        let expected_code = gate
                            .get("expectExitCode")
                            .and_then(|v| v.as_i64())
                            .unwrap_or(0) as i32;

                        if self.opts.mode != "live" {
                            verification_results.insert(
                                gate_id.clone(),
                                json!({ "exitCode": expected_code, "outcome": "pass", "simulated": true }),
                            );
                            self.emit(
                                Some(&step_id),
                                "gate.checked",
                                Some(json!({ "gateId": gate_id, "gateType": "deterministic", "ok": true, "exitCode": expected_code })),
                            )
                            .await;
                        } else if !cmd_sub.trim().is_empty() {
                            let gate_timeout_sec = gate.get("timeoutSec").and_then(|v| v.as_u64());
                            let shell_timeout = match gate_timeout_sec {
                                Some(0) => 0,
                                Some(s) => s.saturating_mul(1000),
                                None => timeout_sec.saturating_mul(1000),
                            };
                            let res = run_shell_gate(
                                &cmd_sub,
                                &self.effective_cwd,
                                shell_timeout,
                                Some(Arc::clone(&self.is_aborted)),
                            )
                            .await;
                            if res.aborted || self.is_aborted.load(Ordering::SeqCst) {
                                return GraphStepOutcome {
                                    outcome: "abort".to_string(),
                                    reason: "Aborted".to_string(),
                                    ..Default::default()
                                };
                            }
                            let ok = res.ok && res.exit_code == expected_code;
                            verification_results.insert(
                                gate_id.clone(),
                                json!({
                                    "exitCode": res.exit_code,
                                    "outcome": if ok { "pass" } else { "fail" },
                                    "stdout": res.stdout,
                                    "stderr": res.stderr,
                                }),
                            );
                            self.emit(
                                Some(&step_id),
                                "gate.checked",
                                Some(json!({ "gateId": gate_id, "gateType": "deterministic", "ok": ok, "exitCode": res.exit_code })),
                            )
                            .await;
                            if !ok {
                                step_ok = false;
                                fail_reason = format!(
                                    "Deterministic gate \"{gate_id}\" exited {} (expected {expected_code})",
                                    res.exit_code
                                );
                            }
                        } else if let Some(rule) = gate.get("rule").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                            let ok = evaluate_condition(rule, &gate_eval_ctx).unwrap_or(false);
                            verification_results.insert(
                                gate_id.clone(),
                                json!({ "outcome": if ok { "pass" } else { "fail" } }),
                            );
                            self.emit(
                                Some(&step_id),
                                "gate.checked",
                                Some(json!({ "gateId": gate_id, "gateType": "deterministic", "ok": ok, "exitCode": Value::Null })),
                            )
                            .await;
                            if !ok {
                                step_ok = false;
                                fail_reason = format!("Deterministic rule gate \"{gate_id}\" evaluated false");
                            }
                        }
                    } else if gate_type == "judge" {
                        let rule_str = gate.get("rule").and_then(|v| v.as_str()).unwrap_or("");
                        let expr_res = if !rule_str.trim().is_empty() {
                            evaluate_condition(rule_str, &gate_eval_ctx)
                        } else {
                            None
                        };

                        let (ok, verdict_reason) = if let Some(b) = expr_res {
                            (
                                b,
                                if b {
                                    "Rule expression passed".to_string()
                                } else {
                                    "Rule expression failed".to_string()
                                },
                            )
                        } else if self.opts.mode != "live" {
                            (true, "Simulated judge pass (dry-run)".to_string())
                        } else {
                            let summary = summarize_outputs_context(&out_ctx);
                            let summary_or_last = if summary.trim().is_empty() {
                                last_agent_output.clone()
                            } else {
                                summary
                            };
                            let j_prompt = build_judge_prompt(
                                &gate,
                                &effective_step,
                                &self.effective_cwd,
                                &self.opts.variables,
                                &summary_or_last,
                            );

                            let fwd = Arc::new(ExecCbForwarder {
                                cb: Arc::clone(&self.cb),
                                opts: self.opts.clone(),
                                workflow_id: self.workflow_id.clone(),
                                seq_counter: Arc::clone(&self.seq_counter),
                                track_on_card: false,
                            });

                            let call_num = self.call_seq.fetch_add(1, Ordering::SeqCst);
                            let req = AgentExecRequest {
                                call_id: format!("{}:{step_id}:judge:{call_num}", self.opts.run_id),
                                run_id: self.opts.run_id.clone(),
                                step_id: step_id.clone(),
                                step: effective_step.clone(),
                                workflow_id: self.workflow_id.clone(),
                                cwd: self.effective_cwd.clone(),
                                prompt: j_prompt,
                                kind: AgentExecKind::Judge,
                                record_on_step_card: false,
                                title: format!("Judge: {gate_id}"),
                                runtime_id: resolved_rt.id.clone(),
                                binary: resolved_rt.binary.clone(),
                                profile: resolved_rt.profile.clone(),
                                timeout_sec,
                                for_each_index: None,
                                tab_title: format!("{step_id}:judge"),
                                labels: HashMap::new(),
                                metadata: json!({
                                    "agenticworkflow": {
                                        "runId": self.opts.run_id,
                                        "stepId": step_id,
                                        "gateId": gate_id,
                                    }
                                }),
                            };
                            let j_res = self
                                .executor
                                .execute_agent(req, Arc::clone(&self.is_aborted), fwd)
                                .await;
                            if j_res.canceled_by_user || self.is_aborted.load(Ordering::SeqCst) {
                                self.is_aborted.store(true, Ordering::SeqCst);
                                return GraphStepOutcome {
                                    outcome: "abort".to_string(),
                                    reason: j_res
                                        .error
                                        .unwrap_or_else(|| "Aborted".to_string()),
                                    ..Default::default()
                                };
                            }
                            if !j_res.ok {
                                (
                                    false,
                                    j_res
                                        .error
                                        .unwrap_or_else(|| "Judge execution failed".to_string()),
                                )
                            } else {
                                let parsed = parse_judge_verdict(&j_res.output_text);
                                (parsed.passed, parsed.reason)
                            }
                        };

                        verification_results.insert(
                            gate_id.clone(),
                            json!({
                                "outcome": if ok { "pass" } else { "fail" },
                                "reason": verdict_reason,
                            }),
                        );
                        self.emit(
                            Some(&step_id),
                            "gate.checked",
                            Some(json!({ "gateId": gate_id, "gateType": "judge", "ok": ok, "reason": verdict_reason })),
                        )
                        .await;
                        if !ok {
                            step_ok = false;
                            fail_reason = if verdict_reason.is_empty() {
                                format!("Judge gate \"{gate_id}\" failed")
                            } else {
                                format!("Judge gate \"{gate_id}\" failed: {verdict_reason}")
                            };
                        }
                    } else if gate_type == "human" {
                        let raw_msg = gate
                            .get("message")
                            .or_else(|| gate.get("prompt"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("Approve step output?");
                        let msg_sub = substitute_vars(raw_msg, &self.opts.variables, Some(&base_ctx));
                        let show: Vec<String> = gate
                            .get("show")
                            .and_then(|v| v.as_array())
                            .map(|a| {
                                a.iter()
                                    .filter_map(|x| x.as_str())
                                    .map(|s| substitute_vars(s, &self.opts.variables, Some(&base_ctx)))
                                    .collect()
                            })
                            .unwrap_or_default();

                        if self.opts.mode != "live" && self.opts.auto_approve_human_in_dry_run {
                            verification_results.insert(
                                gate_id.clone(),
                                json!({ "outcome": "pass", "decision": "approve", "input": { "comment": "" } }),
                            );
                            self.emit(
                                Some(&step_id),
                                "gate.checked",
                                Some(json!({ "gateId": gate_id, "gateType": "human", "ok": true })),
                            )
                            .await;
                        } else {
                            self.emit(
                                Some(&step_id),
                                "gate.waiting_human",
                                Some(json!({
                                    "gateId": gate_id,
                                    "gateType": "human",
                                    "message": msg_sub,
                                    "show": show,
                                })),
                            )
                            .await;

                            let dec_opt = self
                                .cb
                                .wait_human_gate(HumanGateRequest {
                                    run_id: self.opts.run_id.clone(),
                                    workflow_id: self.workflow_id.clone(),
                                    step_id: step_id.clone(),
                                    gate_id: gate_id.clone(),
                                    message: msg_sub,
                                    show,
                                })
                                .await;

                            let Some(dec) = dec_opt else {
                                // Headless wait disabled -> pause/abort
                                step_ok = false;
                                fail_reason = format!("Waiting for human gate \"{gate_id}\" (no interactive responder)");
                                break;
                            };

                            if dec.decision == "abort" {
                                return GraphStepOutcome {
                                    outcome: "abort".to_string(),
                                    reason: if dec.comment.is_empty() {
                                        "Aborted by user".to_string()
                                    } else {
                                        dec.comment
                                    },
                                    ..Default::default()
                                };
                            }

                            let outcome_mapped = dec
                                .outcome
                                .clone()
                                .or_else(|| {
                                    gate.pointer(&format!("/decisions/{}/outcome", dec.decision))
                                        .and_then(|v| v.as_str())
                                        .map(String::from)
                                })
                                .unwrap_or_else(|| {
                                    if dec.decision == "reject" {
                                        "fail".to_string()
                                    } else {
                                        "pass".to_string()
                                    }
                                });
                            let gate_ok = outcome_mapped != "fail";
                            human_comment = dec.comment.clone();
                            last_decision_val = json!({
                                "decision": dec.decision,
                                "outcome": outcome_mapped,
                                "input": { "comment": dec.comment },
                            });
                            verification_results.insert(
                                gate_id.clone(),
                                json!({
                                    "outcome": outcome_mapped,
                                    "decision": dec.decision,
                                    "input": { "comment": dec.comment },
                                }),
                            );
                            self.emit(
                                Some(&step_id),
                                "gate.human_resolved",
                                Some(json!({
                                    "gateId": gate_id,
                                    "decision": dec.decision,
                                    "comment": dec.comment,
                                })),
                            )
                            .await;
                            self.emit(
                                Some(&step_id),
                                "gate.checked",
                                Some(json!({ "gateId": gate_id, "gateType": "human", "ok": gate_ok })),
                            )
                            .await;

                            if !gate_ok {
                                step_ok = false;
                                fail_reason = if !human_comment.is_empty() {
                                    format!("Human gate \"{gate_id}\" rejected: {human_comment}")
                                } else {
                                    format!("Human gate \"{gate_id}\" rejected")
                                };
                            }
                        }
                    }
                }

                if self.is_aborted.load(Ordering::SeqCst) {
                    return GraphStepOutcome {
                        outcome: "abort".to_string(),
                        reason: "Aborted".to_string(),
                        ..Default::default()
                    };
                }

                let duration_ms = started.elapsed().as_millis() as u64;
                if step_ok {
                    self.emit(
                        Some(&step_id),
                        "step.passed",
                        Some(json!({ "durationMs": duration_ms })),
                    )
                    .await;
                } else {
                    self.emit(
                        Some(&step_id),
                        "step.failed",
                        Some(json!({ "durationMs": duration_ms, "message": fail_reason })),
                    )
                    .await;
                }

                let final_steps = Value::Object(self.shared_steps_ctx.lock().unwrap().clone());
                let eval_ctx = json!({
                    "outputs": out_json,
                    "steps": final_steps,
                    "verification": Value::Object(verification_results.clone()),
                    "decision": last_decision_val,
                    "trigger": { "payload": self.trigger_payload },
                    "vars": self.opts.variables,
                });

                GraphStepOutcome {
                    outcome: if step_ok { "passed" } else { "failed" }.to_string(),
                    reason: fail_reason,
                    human_comment,
                    verification_results,
                    out_ctx: out_json,
                    eval_ctx,
                }
            }
        }

        let _ = build_base_extra_ctx();
        let hooks = Arc::new(RunnerHooks {
            doc: doc.clone(),
            opts: opts.clone(),
            workflow_id: workflow_id.clone(),
            effective_cwd: effective_cwd.clone(),
            catalog,
            executor,
            cb: Arc::clone(&cb),
            is_aborted: Arc::clone(&is_aborted),
            seq_counter: Arc::clone(&seq_counter),
            shared_steps_ctx,
            trigger_payload,
            call_seq: AtomicUsize::new(1),
        });

        let graph_res: WorkflowGraphResult = execute_workflow_graph(
            &doc,
            Arc::clone(&hooks) as Arc<dyn GraphHooks>,
            Some(&entry_step_id),
            opts.initial_completed_steps.clone(),
            opts.initial_retry_counts.clone(),
            opts.initial_step_run_counts.clone(),
            None,
        )
        .await;

        if opts.depth == 0 && (graph_res.aborted || !graph_res.ok || is_aborted.load(Ordering::SeqCst)) {
            hooks.executor.cancel_all().await;
        }

        let final_event = if graph_res.aborted {
            "run.aborted"
        } else if graph_res.ok {
            "run.completed"
        } else {
            "run.failed"
        };
        emit_ev(
            &cb,
            &opts,
            &workflow_id,
            &seq_counter,
            None,
            final_event,
            Some(json!({
                "terminal": graph_res.terminal,
                "reason": graph_res.reason,
                "message": graph_res.reason,
            })),
        )
        .await;

        WorkflowRunResult {
            ok: graph_res.ok,
            aborted: graph_res.aborted,
            run_id: opts.run_id,
            workflow_id,
            terminal: graph_res.terminal,
            reason: graph_res.reason,
            completed_steps: graph_res.completed_steps,
            retry_counts: graph_res.retry_counts,
            step_run_counts: graph_res.step_run_counts,
        }
    })
}

async fn emit_ev(
    cb: &Arc<dyn RunnerCallbacks>,
    opts: &WorkflowRunOptions,
    workflow_id: &str,
    seq_counter: &AtomicUsize,
    step_id: Option<&str>,
    event_type: &str,
    payload: Option<Value>,
) {
    let seq = seq_counter.fetch_add(1, Ordering::SeqCst) + 1;
    let ev = RuntimeEvent {
        protocol_version: spec_meta().spec_version.clone(),
        run_id: opts.run_id.clone(),
        seq,
        timestamp: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        workflow_id: Some(workflow_id.to_string()),
        step_id: step_id.map(String::from),
        event_type: event_type.to_string(),
        payload,
    };
    cb.on_event(ev, opts.track_on_card, opts.parent_run_id.as_deref())
        .await;
}

pub fn build_eval_extra_ctx(doc: &Value, vars: &Map<String, Value>, trigger_payload: Option<&Value>) -> Value {
    build_effective_ctx(
        Some(doc),
        vars,
        Some(&json!({ "trigger": { "payload": trigger_payload.cloned().unwrap_or(json!({})) } })),
    )
}
