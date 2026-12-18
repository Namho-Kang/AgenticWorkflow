use crate::engine::checkpoint::{
    build_rerun_seed_state, create_checkpoint_payload, load_checkpoint, resolve_checkpoint_dir,
    resolve_resume_start_step, save_checkpoint, CanonicalCheckpoint,
};
use crate::engine::cron::{format_minute_bucket, matches_cron};
use crate::engine::edges::{
    capture_output_snapshots, check_file_disk, check_step_artifacts, settle_active_step_statuses,
    validate_pre_step_inputs, verify_step_outputs_post_run, OutputSnapshot,
};
use crate::engine::executors::{
    get_herdr_status, run_shell_gate, run_step_in_herdr_sync, CliStepExecutor, HcStepExecutor,
    StepExecutor,
};
use crate::engine::expr::substitute_vars;
use crate::engine::prompt::build_step_prompt;
use crate::engine::runner::{
    build_eval_extra_ctx, execute_workflow, list_matches_disk, make_run_id, HumanGateDecision,
    HumanGateRequest, RunnerCallbacks, RuntimeEvent, StepEscalationInfo, WorkflowRunOptions,
};
use crate::env_detect::{detect_environment, scan_all_runtime_agents};
use crate::installer::{install_skills, install_workflow_to_target};
use crate::spec::spec_meta;
use crate::triggers::{
    discover_triggerable_workflows, matches_webhook_event, normalize_webhook_path,
    WebhookTriggerInfo,
};
use crate::yaml_doc::{
    atomic_write, expand_user_path, home_dir, is_yaml_filename, list_yaml_files_in_dir,
    parse_yaml_to_json, slugify_workflow_id, strip_yaml_ext_and_ver,
};
use async_trait::async_trait;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, Method, StatusCode, Uri};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::Router;
use chrono::Utc;
use futures_util::stream::Stream;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::convert::Infallible;
use std::net::SocketAddr;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, oneshot};

const MAX_RECENT_RUNS: usize = 50;
const MAX_HISTORY_RUNS: usize = 50;
const MAX_EVENTS_PER_RUN: usize = 500;
const MAX_REQUEST_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct ServerOptions {
    pub host: String,
    pub port: u16,
    pub auto_port: bool,
    pub root: PathBuf,
    pub detect: bool,
    pub scheduler: bool,
    pub workflows_dirs: Vec<PathBuf>,
    pub mode: String, // "live" | "dry-run"
}

impl Default for ServerOptions {
    fn default() -> Self {
        Self {
            host: std::env::var("HOST").unwrap_or_else(|_| "0.0.0.0".to_string()),
            port: std::env::var("PORT")
                .ok()
                .and_then(|s| s.parse().ok())
                .unwrap_or(9090),
            auto_port: false,
            root: std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
            detect: true,
            scheduler: true,
            workflows_dirs: Vec::new(),
            mode: if std::env::var("AWF_TRIGGER_MODE").as_deref() == Ok("live") {
                "live".to_string()
            } else {
                "dry-run".to_string()
            },
        }
    }
}

#[derive(Debug, Clone)]
struct BroadcastEnvelope {
    root_run_id: Option<String>,
    event: RuntimeEvent,
}

struct ActiveRunEntry {
    aborted: Arc<AtomicBool>,
    executor: Arc<dyn StepExecutor>,
    workflow_id: String,
    mode: String,
    started_at: String,
}

struct PendingHumanEntry {
    root_run_id: String,
    tx: oneshot::Sender<HumanGateDecision>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecentRunRecord {
    run_id: String,
    workflow_id: String,
    trigger: String,
    mode: String,
    started_at: String,
    status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    resumed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    completed_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    terminal: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

pub struct ServerState {
    pub root: PathBuf,
    pub default_mode: String,
    pub scheduler_enabled: bool,
    workflow_scan_dirs: Mutex<Vec<PathBuf>>,
    sse_tx: broadcast::Sender<BroadcastEnvelope>,
    run_seq_counters: Mutex<HashMap<String, usize>>,
    run_event_history: Mutex<(VecDeque<String>, HashMap<String, Vec<RuntimeEvent>>)>,
    run_parent_map: Mutex<HashMap<String, String>>,
    recent_runs: Mutex<VecDeque<RecentRunRecord>>,
    active_runs: Mutex<HashMap<String, ActiveRunEntry>>,
    pending_humans: Mutex<HashMap<String, PendingHumanEntry>>,
    human_decisions: Mutex<HashMap<String, Value>>,
}

impl ServerState {
    pub fn new(opts: &ServerOptions) -> Arc<Self> {
        let root = std::fs::canonicalize(&opts.root).unwrap_or_else(|_| opts.root.clone());
        let mut scan_dirs = Vec::new();
        let mut seen = HashSet::new();
        for p in [
            root.join(".agenticWorkflows"),
            root.join("local-workflows"),
        ]
        .into_iter()
        .chain(opts.workflows_dirs.iter().cloned())
        {
            let abs = std::fs::canonicalize(&p).unwrap_or(p);
            if seen.insert(abs.clone()) {
                scan_dirs.push(abs);
            }
        }
        let (sse_tx, _) = broadcast::channel(512);
        Arc::new(Self {
            root,
            default_mode: if opts.mode == "live" { "live" } else { "dry-run" }.to_string(),
            scheduler_enabled: opts.scheduler,
            workflow_scan_dirs: Mutex::new(scan_dirs),
            sse_tx,
            run_seq_counters: Mutex::new(HashMap::new()),
            run_event_history: Mutex::new((VecDeque::new(), HashMap::new())),
            run_parent_map: Mutex::new(HashMap::new()),
            recent_runs: Mutex::new(VecDeque::new()),
            active_runs: Mutex::new(HashMap::new()),
            pending_humans: Mutex::new(HashMap::new()),
            human_decisions: Mutex::new(HashMap::new()),
        })
    }

    fn append_history(&self, run_id: &str, ev: &RuntimeEvent) {
        if run_id == "studio" {
            return;
        }
        let mut guard = self.run_event_history.lock().unwrap();
        let (order, map) = &mut *guard;
        if !map.contains_key(run_id) {
            if order.len() >= MAX_HISTORY_RUNS {
                if let Some(oldest) = order.pop_front() {
                    map.remove(&oldest);
                }
            }
            order.push_back(run_id.to_string());
        }
        let buf = map.entry(run_id.to_string()).or_default();
        buf.push(ev.clone());
        if buf.len() > MAX_EVENTS_PER_RUN {
            let excess = buf.len() - MAX_EVENTS_PER_RUN;
            buf.drain(0..excess);
        }
    }

    fn record_event(&self, ev: RuntimeEvent, root_run_id: Option<String>) {
        if let Some(ref root) = root_run_id {
            if root != &ev.run_id {
                self.run_parent_map
                    .lock()
                    .unwrap()
                    .insert(ev.run_id.clone(), root.clone());
                let mut parent_ev = ev.clone();
                let mut p_obj = parent_ev
                    .payload
                    .take()
                    .and_then(|v| v.as_object().cloned())
                    .unwrap_or_default();
                p_obj.insert("subRunId".to_string(), Value::String(ev.run_id.clone()));
                parent_ev.payload = Some(Value::Object(p_obj));
                self.append_history(root, &parent_ev);
            }
        }
        self.append_history(&ev.run_id, &ev);
        let _ = self.sse_tx.send(BroadcastEnvelope {
            root_run_id,
            event: ev,
        });
    }

    fn emit_synthetic_event(
        &self,
        run_id: &str,
        workflow_id: Option<&str>,
        step_id: Option<&str>,
        event_type: &str,
        payload: Option<Value>,
    ) -> RuntimeEvent {
        let seq = {
            let mut counters = self.run_seq_counters.lock().unwrap();
            let entry = counters.entry(run_id.to_string()).or_insert(0);
            *entry += 1;
            *entry
        };
        let ev = RuntimeEvent {
            protocol_version: spec_meta().spec_version.clone(),
            run_id: run_id.to_string(),
            seq,
            timestamp: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            workflow_id: workflow_id.map(String::from),
            step_id: step_id.map(String::from),
            event_type: event_type.to_string(),
            payload,
        };
        let root_opt = self.run_parent_map.lock().unwrap().get(run_id).cloned();
        self.record_event(ev.clone(), root_opt);
        ev
    }

    fn add_scan_dir(&self, dir: PathBuf) {
        let abs = std::fs::canonicalize(&dir).unwrap_or(dir);
        let mut dirs = self.workflow_scan_dirs.lock().unwrap();
        if !dirs.contains(&abs) {
            dirs.push(abs);
        }
    }

    fn get_scan_dirs(&self) -> Vec<PathBuf> {
        self.workflow_scan_dirs.lock().unwrap().clone()
    }

    fn record_recent_run_start(&self, rec: RecentRunRecord) {
        let mut list = self.recent_runs.lock().unwrap();
        list.push_front(rec);
        while list.len() > MAX_RECENT_RUNS {
            list.pop_back();
        }
    }

    fn finish_recent_run(&self, run_id: &str, status: &str, terminal: Option<String>, reason: Option<String>) {
        let mut list = self.recent_runs.lock().unwrap();
        if let Some(rec) = list.iter_mut().find(|r| r.run_id == run_id) {
            rec.status = status.to_string();
            rec.completed_at = Some(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
            rec.terminal = terminal;
            rec.reason = reason;
        }
    }
}

struct ServerRunCallbacks {
    state: Arc<ServerState>,
    root_run_id: String,
    cp_dir: PathBuf,
    cp_state: Mutex<CanonicalCheckpoint>,
    persist_checkpoint: bool,
    wait_for_human_gate: bool,
}

impl ServerRunCallbacks {
    fn save_cp_if_enabled(&self, cp: &CanonicalCheckpoint) {
        if self.persist_checkpoint {
            let _ = save_checkpoint(&self.cp_dir, cp);
        }
    }
}

#[async_trait]
impl RunnerCallbacks for ServerRunCallbacks {
    async fn on_event(&self, event: RuntimeEvent, track_on_card: bool, parent_run_id: Option<&str>) {
        let root_id = parent_run_id
            .map(String::from)
            .unwrap_or_else(|| self.root_run_id.clone());
        self.state.record_event(event.clone(), Some(root_id));

        if track_on_card {
            let mut cp = self.cp_state.lock().unwrap();
            cp.updated_at = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            let sid = event.step_id.as_deref().unwrap_or("");
            let mut should_save = false;

            match event.event_type.as_str() {
                "run.started" => {
                    cp.status = "running".to_string();
                    should_save = true;
                }
                "step.started" if !sid.is_empty() => {
                    cp.status = "running".to_string();
                    cp.current_step_id = Some(sid.to_string());
                    cp.step_status.insert(sid.to_string(), Value::String("running".to_string()));
                    let prev = cp.step_run_counts.get(sid).copied().unwrap_or(0);
                    cp.step_run_counts.insert(sid.to_string(), prev + 1);
                    should_save = true;
                }
                "gate.waiting_human" if !sid.is_empty() => {
                    cp.status = "paused".to_string();
                    cp.current_step_id = Some(sid.to_string());
                    cp.step_status.insert(sid.to_string(), Value::String("waiting_human".to_string()));
                    should_save = true;
                }
                "gate.human_resolved" if !sid.is_empty() => {
                    cp.status = "running".to_string();
                    cp.step_status.insert(sid.to_string(), Value::String("running".to_string()));
                    should_save = true;
                }
                "step.passed" if !sid.is_empty() => {
                    cp.status = "running".to_string();
                    cp.step_status.insert(sid.to_string(), Value::String("passed".to_string()));
                    if !cp.completed_steps.iter().any(|s| s == sid) {
                        cp.completed_steps.push(sid.to_string());
                    }
                    should_save = true;
                }
                "step.failed" if !sid.is_empty() => {
                    cp.status = "running".to_string();
                    cp.step_status.insert(sid.to_string(), Value::String("failed".to_string()));
                    should_save = true;
                }
                "loop.retrying" => {
                    if let Some(p) = &event.payload {
                        let from = p.get("from").and_then(|v| v.as_str()).unwrap_or("");
                        let to = p.get("to").and_then(|v| v.as_str()).unwrap_or("");
                        let att = p.get("attempt").and_then(|v| v.as_u64()).unwrap_or(1) as usize;
                        if !from.is_empty() && !to.is_empty() {
                            cp.retry_counts.insert(format!("{from}->{to}"), att);
                            should_save = true;
                        }
                    }
                }
                "run.completed" => {
                    cp.status = "completed".to_string();
                    settle_active_step_statuses(&mut cp.step_status, "idle");
                    cp.current_step_id = None;
                    should_save = true;
                }
                "run.failed" | "run.aborted" => {
                    settle_active_step_statuses(&mut cp.step_status, "idle");
                    cp.status = if cp.completed_steps.is_empty() {
                        "failed".to_string()
                    } else {
                        "paused".to_string()
                    };
                    should_save = true;
                }
                _ => {}
            }
            if should_save {
                self.save_cp_if_enabled(&cp);
            }
        }
    }

    async fn on_terminal_attached(&self, info: crate::engine::executors::TerminalAttachedEvent) {
        let mut cp = self.cp_state.lock().unwrap();
        cp.step_agents.insert(
            info.step_id,
            json!({
                "agentId": info.address,
                "title": info.tab_title,
                "provider": info.runtime,
                "model": info.model,
            }),
        );
        self.save_cp_if_enabled(&cp);
    }

    async fn on_step_escalation(&self, step_id: &str, info: StepEscalationInfo) {
        let mut cp = self.cp_state.lock().unwrap();
        cp.step_escalation
            .insert(step_id.to_string(), serde_json::to_value(info).unwrap_or(Value::Null));
        self.save_cp_if_enabled(&cp);
    }

    async fn on_reset_downstream(&self, _target_id: &str, downstream: &HashSet<String>) {
        let mut cp = self.cp_state.lock().unwrap();
        for sid in downstream {
            cp.step_status.insert(sid.clone(), Value::String("idle".to_string()));
        }
        cp.completed_steps.retain(|s| !downstream.contains(s));
        self.save_cp_if_enabled(&cp);
    }

    async fn wait_human_gate(&self, req: HumanGateRequest) -> Option<HumanGateDecision> {
        if !self.wait_for_human_gate {
            return None;
        }
        let key = format!("{}:{}", req.run_id, req.step_id);
        let (tx, rx) = oneshot::channel();
        self.state.pending_humans.lock().unwrap().insert(
            key.clone(),
            PendingHumanEntry {
                root_run_id: self.root_run_id.clone(),
                tx,
            },
        );
        let res = rx.await.ok();
        self.state.pending_humans.lock().unwrap().remove(&key);
        res
    }
}

struct LaunchRequest {
    run_id: String,
    doc: Value,
    file_path: Option<String>,
    trigger_type: String,
    mode: String,
    variables: Map<String, Value>,
    payload: Option<Value>,
    runtime_id: Option<String>,
    cwd: PathBuf,
    start_step_id: Option<String>,
    initial_completed_steps: Vec<String>,
    initial_retry_counts: HashMap<String, usize>,
    initial_step_run_counts: HashMap<String, usize>,
    use_herdr: bool,
    wait_for_human_gate: bool,
    persist_checkpoint: bool,
    resumed: bool,
    base_checkpoint: Option<CanonicalCheckpoint>,
}

fn launch_workflow_async(state: Arc<ServerState>, req: LaunchRequest) {
    let workflow_id = req
        .doc
        .pointer("/metadata/id")
        .and_then(|v| v.as_str())
        .unwrap_or("workflow")
        .to_string();

    state.record_recent_run_start(RecentRunRecord {
        run_id: req.run_id.clone(),
        workflow_id: workflow_id.clone(),
        trigger: req.trigger_type.clone(),
        mode: req.mode.clone(),
        started_at: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        status: "running".to_string(),
        resumed: if req.resumed { Some(true) } else { None },
        completed_at: None,
        terminal: None,
        reason: None,
    });

    let use_hc = req.use_herdr
        && req.mode == "live"
        && get_herdr_status(None).pointer("/hc/running").and_then(|v| v.as_bool()) == Some(true);
    let executor: Arc<dyn StepExecutor> = if use_hc {
        Arc::new(HcStepExecutor::new())
    } else {
        Arc::new(CliStepExecutor)
    };

    let abort_flag = Arc::new(AtomicBool::new(false));
    state.active_runs.lock().unwrap().insert(
        req.run_id.clone(),
        ActiveRunEntry {
            aborted: Arc::clone(&abort_flag),
            executor: Arc::clone(&executor),
            workflow_id: workflow_id.clone(),
            mode: req.mode.clone(),
            started_at: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        },
    );

    let initial_cp = create_checkpoint_payload(&json!({
        "runId": req.run_id,
        "workflowId": workflow_id,
        "filePath": req.file_path,
        "mode": req.mode,
        "status": "running",
        "selectedProvider": req.runtime_id,
        "varValues": req.variables,
        "stepStatus": req.base_checkpoint.as_ref().map(|c| c.step_status.clone()).unwrap_or_default(),
        "stepAgents": req.base_checkpoint.as_ref().map(|c| c.step_agents.clone()).unwrap_or_default(),
        "stepEscalation": req.base_checkpoint.as_ref().map(|c| c.step_escalation.clone()).unwrap_or_default(),
        "completedSteps": req.initial_completed_steps,
        "stepRunCounts": req.initial_step_run_counts,
        "retryCounts": req.initial_retry_counts,
        "currentStepId": req.start_step_id,
    }));

    let cbs = Arc::new(ServerRunCallbacks {
        state: Arc::clone(&state),
        root_run_id: req.run_id.clone(),
        cp_dir: req.cwd.clone(),
        cp_state: Mutex::new(initial_cp),
        persist_checkpoint: req.persist_checkpoint,
        wait_for_human_gate: req.wait_for_human_gate,
    });

    let run_id_c = req.run_id.clone();
    let base_dir = req
        .file_path
        .as_deref()
        .and_then(|p| Path::new(p).parent())
        .map(|p| p.to_string_lossy().to_string());
    let opts = WorkflowRunOptions {
        run_id: req.run_id,
        mode: req.mode,
        runtime_id: req.runtime_id,
        cwd: Some(req.cwd.to_string_lossy().to_string()),
        base_dir,
        repo_root: Some(state.root.to_string_lossy().to_string()),
        variables: req.variables,
        payload: req.payload,
        start_step_id: req.start_step_id,
        initial_completed_steps: req.initial_completed_steps,
        initial_retry_counts: req.initial_retry_counts,
        initial_step_run_counts: req.initial_step_run_counts,
        auto_approve_human_in_dry_run: !req.wait_for_human_gate,
        executor_catalog_override: None,
        depth: 0,
        track_on_card: true,
        parent_run_id: None,
    };

    tokio::spawn(async move {
        let res = execute_workflow(req.doc, opts, executor, cbs, abort_flag).await;
        state.active_runs.lock().unwrap().remove(&run_id_c);
        let st = if res.aborted {
            "aborted"
        } else if res.ok {
            "completed"
        } else {
            "failed"
        };
        state.finish_recent_run(&run_id_c, st, Some(res.terminal), Some(res.reason));
    });
}

// ---------------------------------------------------------------------------
// HTTP Route Handlers
// ---------------------------------------------------------------------------

fn json_resp(status: StatusCode, payload: Value) -> Response {
    let body = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string());
    (
        status,
        [
            (header::CONTENT_TYPE, "application/json; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        body,
    )
        .into_response()
}

fn parse_json_body_bytes(bytes: &Bytes) -> Result<Value, String> {
    if bytes.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_slice::<Value>(bytes).map_err(|e| format!("Invalid JSON body: {e}"))
}

fn resolve_workflow_by_id(state: &ServerState, raw_id: &str) -> Option<(String, String, Value)> {
    let needle = raw_id.trim().trim_start_matches("local:");
    let dirs = state.get_scan_dirs();
    let discovered = discover_triggerable_workflows(&dirs);
    if let Some(found) = discovered.workflows.into_iter().find(|w| {
        w.id == needle
            || w.file_path == needle
            || Path::new(&w.file_path)
                .file_name()
                .and_then(|s| s.to_str())
                .map(strip_yaml_ext_and_ver)
                .as_deref()
                == Some(needle)
    }) {
        return Some((found.id, found.file_path, found.doc));
    }
    let example_path = state.root.join("examples").join("workflow.yaml");
    if example_path.is_file() {
        if let Ok(raw) = std::fs::read_to_string(&example_path) {
            if let Ok(doc) = parse_yaml_to_json(&raw) {
                let id = doc
                    .pointer("/metadata/id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("dev-review-test-loop")
                    .to_string();
                if id == needle {
                    return Some((id, example_path.to_string_lossy().to_string(), doc));
                }
            }
        }
    }
    None
}

async fn api_herdr_status(Query(q): Query<HashMap<String, String>>) -> Response {
    let sess_owned = q.get("session").cloned();
    let out = tokio::task::spawn_blocking(move || get_herdr_status(sess_owned.as_deref()))
        .await
        .unwrap_or_else(|_| json!({ "installed": false, "running": false }));
    json_resp(StatusCode::OK, out)
}

async fn api_checkpoint(
    method: Method,
    State(state): State<Arc<ServerState>>,
    Query(q): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    match method {
        Method::GET => {
            let wf_id = q.get("workflowId").map(String::as_str);
            let dir = resolve_checkpoint_dir(q.get("dir").map(String::as_str), &state.root);
            let cp = load_checkpoint(&dir, wf_id);
            json_resp(StatusCode::OK, json!({ "checkpoint": cp }))
        }
        Method::POST => {
            let payload = match parse_json_body_bytes(&body) {
                Ok(v) => v,
                Err(e) => return json_resp(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": e })),
            };
            let dir_raw = payload
                .get("dir")
                .or_else(|| payload.get("workingDir"))
                .and_then(|v| v.as_str());
            let dir = resolve_checkpoint_dir(dir_raw, &state.root);
            let cp = create_checkpoint_payload(&payload);
            match save_checkpoint(&dir, &cp) {
                Ok(()) => json_resp(StatusCode::OK, json!({ "ok": true, "checkpoint": cp })),
                Err(e) => json_resp(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": e })),
            }
        }
        _ => json_resp(StatusCode::METHOD_NOT_ALLOWED, json!({ "error": "Method not allowed" })),
    }
}

async fn api_triggers(State(state): State<Arc<ServerState>>) -> Response {
    let dirs = state.get_scan_dirs();
    let discovered = discover_triggerable_workflows(&dirs);
    let recent: Vec<RecentRunRecord> = state.recent_runs.lock().unwrap().iter().cloned().collect();
    json_resp(
        StatusCode::OK,
        json!({
            "schedulerEnabled": state.scheduler_enabled,
            "mode": state.default_mode,
            "schedules": discovered.schedules,
            "webhooks": discovered.webhooks,
            "recentRuns": recent,
        }),
    )
}

fn pick_mode(body: &Value, q: &HashMap<String, String>, headers: &HeaderMap, default_mode: &str) -> String {
    let raw = body
        .get("mode")
        .and_then(|v| v.as_str())
        .or_else(|| q.get("mode").map(String::as_str))
        .or_else(|| {
            headers
                .get("x-workflow-mode")
                .and_then(|v| v.to_str().ok())
        })
        .unwrap_or(default_mode);
    if raw == "live" { "live".to_string() } else { "dry-run".to_string() }
}

fn prepare_run_request(
    state: &ServerState,
    run_prefix: &str,
    trigger_type: &str,
    default_wf_id: Option<&str>,
    body: Value,
    q: &HashMap<String, String>,
    headers: &HeaderMap,
) -> Result<LaunchRequest, (StatusCode, String)> {
    let mut doc = body.get("doc").cloned().filter(|d| !d.is_null());
    let mut file_path: Option<String> = body
        .get("filePath")
        .and_then(|v| v.as_str())
        .map(String::from);

    if doc.is_none() {
        let req_id = default_wf_id.or_else(|| body.get("workflowId").and_then(|v| v.as_str()));
        if let Some(id_str) = req_id {
            if let Some((_, fp, found_doc)) = resolve_workflow_by_id(state, id_str) {
                doc = Some(found_doc);
                if file_path.is_none() {
                    file_path = Some(fp);
                }
            }
        }
    }

    let Some(doc_val) = doc else {
        return Err((
            if default_wf_id.is_some() {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::BAD_REQUEST
            },
            match default_wf_id {
                Some(id) => format!("Workflow not found: {id}"),
                None => "Missing workflow doc or resolvable workflowId".to_string(),
            },
        ));
    };

    if doc_val
        .get("steps")
        .and_then(|v| v.as_array())
        .map(|a| a.is_empty())
        .unwrap_or(true)
    {
        return Err((
            StatusCode::BAD_REQUEST,
            "Workflow doc must have non-empty steps array".to_string(),
        ));
    }

    let working_dir_raw = body
        .get("workingDir")
        .or_else(|| body.get("cwd"))
        .and_then(|v| v.as_str());
    let cwd = resolve_checkpoint_dir(working_dir_raw, &state.root);

    let wf_id = doc_val
        .pointer("/metadata/id")
        .and_then(|v| v.as_str())
        .unwrap_or("workflow")
        .to_string();

    let resume_flag = body.get("resume").and_then(|v| v.as_bool()) == Some(true);
    let mut cp_opt: Option<CanonicalCheckpoint> = body
        .get("checkpoint")
        .filter(|v| v.is_object())
        .and_then(|v| crate::engine::checkpoint::normalize_checkpoint(v, None));
    if resume_flag && cp_opt.is_none() {
        cp_opt = load_checkpoint(&cwd, Some(&wf_id));
    }

    let mut start_step_id = body
        .get("startStepId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from);

    let mut initial_completed: Vec<String> = body
        .get("initialCompletedSteps")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
        .unwrap_or_default();
    let mut initial_retries: HashMap<String, usize> = body
        .get("initialRetryCounts")
        .and_then(|v| v.as_object())
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| v.as_u64().map(|n| (k.clone(), n as usize)))
                .collect()
        })
        .unwrap_or_default();
    let mut initial_runs: HashMap<String, usize> = body
        .get("initialStepRunCounts")
        .and_then(|v| v.as_object())
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| v.as_u64().map(|n| (k.clone(), n as usize)))
                .collect()
        })
        .unwrap_or_default();

    let mut resumed = false;
    let mut run_id = make_run_id(run_prefix);

    if resume_flag {
        if let Some(ref cp) = cp_opt {
            resumed = true;
            if !cp.run_id.is_empty() {
                run_id = cp.run_id.clone();
            }
            if start_step_id.is_none() {
                start_step_id = resolve_resume_start_step(&doc_val, cp);
            }
            if initial_completed.is_empty() {
                initial_completed = cp.completed_steps.clone();
            }
            if initial_retries.is_empty() {
                initial_retries = cp.retry_counts.clone();
            }
            if initial_runs.is_empty() {
                initial_runs = cp.step_run_counts.clone();
            }
        }
    } else if let Some(ref sid) = start_step_id {
        if initial_completed.is_empty() {
            if let Some(ref cp) = cp_opt {
                let cp_json = serde_json::to_value(cp).unwrap_or(Value::Null);
                let seed = build_rerun_seed_state(&doc_val, Some(sid), Some(&cp_json));
                if seed.is_partial_rerun {
                    initial_completed = seed.completed_steps;
                    initial_retries = seed.retry_counts;
                    initial_runs = seed.step_run_counts;
                }
            }
        }
    }

    let mode = pick_mode(&body, q, headers, &state.default_mode);
    let variables = body
        .get("variables")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    let payload = body.get("payload").cloned();
    let runtime_id = body
        .get("runtimeId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from);
    let use_herdr = body.get("useHerdr").and_then(|v| v.as_bool()) == Some(true);
    let wait_for_human_gate = body.get("autoApproveHuman").and_then(|v| v.as_bool()) != Some(true);
    let persist_checkpoint = body.get("persistCheckpoint").and_then(|v| v.as_bool()) != Some(false);

    Ok(LaunchRequest {
        run_id,
        doc: doc_val,
        file_path,
        trigger_type: trigger_type.to_string(),
        mode,
        variables,
        payload,
        runtime_id,
        cwd,
        start_step_id,
        initial_completed_steps: initial_completed,
        initial_retry_counts: initial_retries,
        initial_step_run_counts: initial_runs,
        use_herdr,
        wait_for_human_gate,
        persist_checkpoint,
        resumed,
        base_checkpoint: cp_opt,
    })
}

async fn api_workflows_run(
    method: Method,
    State(state): State<Arc<ServerState>>,
    Query(q): Query<HashMap<String, String>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if method != Method::POST {
        return json_resp(StatusCode::METHOD_NOT_ALLOWED, json!({ "error": "Method not allowed" }));
    }
    let parsed_body = match parse_json_body_bytes(&body) {
        Ok(v) => v,
        Err(e) => return json_resp(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": e })),
    };
    let req = match prepare_run_request(&state, "studio", "studio", None, parsed_body, &q, &headers) {
        Ok(r) => r,
        Err((st, msg)) => return json_resp(st, json!({ "ok": false, "error": msg })),
    };
    let run_id = req.run_id.clone();
    let wf_id = req
        .doc
        .pointer("/metadata/id")
        .and_then(|v| v.as_str())
        .unwrap_or("workflow")
        .to_string();
    let mode = req.mode.clone();
    let resumed = req.resumed;
    launch_workflow_async(state, req);
    json_resp(
        StatusCode::ACCEPTED,
        json!({ "ok": true, "runId": run_id, "workflowId": wf_id, "mode": mode, "resumed": resumed }),
    )
}

async fn api_workflow_id_run(
    method: Method,
    AxumPath(workflow_id): AxumPath<String>,
    State(state): State<Arc<ServerState>>,
    Query(q): Query<HashMap<String, String>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if method != Method::POST {
        return json_resp(StatusCode::METHOD_NOT_ALLOWED, json!({ "error": "Method not allowed" }));
    }
    let parsed_body = match parse_json_body_bytes(&body) {
        Ok(v) => v,
        Err(e) => return json_resp(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": e })),
    };
    let req = match prepare_run_request(
        &state,
        "api",
        "api",
        Some(&workflow_id),
        parsed_body,
        &q,
        &headers,
    ) {
        Ok(r) => r,
        Err((st, msg)) => return json_resp(st, json!({ "ok": false, "error": msg })),
    };
    let run_id = req.run_id.clone();
    let wf_id = req
        .doc
        .pointer("/metadata/id")
        .and_then(|v| v.as_str())
        .unwrap_or(&workflow_id)
        .to_string();
    let mode = req.mode.clone();
    let resumed = req.resumed;
    launch_workflow_async(state, req);
    json_resp(
        StatusCode::ACCEPTED,
        json!({ "ok": true, "runId": run_id, "workflowId": wf_id, "mode": mode, "resumed": resumed }),
    )
}

fn handle_webhook_hooks(
    state: Arc<ServerState>,
    hooks: Vec<WebhookTriggerInfo>,
    q: &HashMap<String, String>,
    headers: &HeaderMap,
    body_bytes: &Bytes,
) -> Response {
    let body: Value = if body_bytes.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(body_bytes).unwrap_or_else(|_| {
            json!({ "raw": String::from_utf8_lossy(body_bytes).to_string() })
        })
    };

    let incoming_event = body
        .get("event")
        .and_then(|v| v.as_str())
        .map(String::from)
        .or_else(|| {
            ["x-workflow-event", "x-webhook-event", "x-event-type", "x-github-event"]
                .iter()
                .find_map(|h| headers.get(*h).and_then(|v| v.to_str().ok()).map(String::from))
        });

    let Some(matched) = hooks.iter().find(|h| {
        matches_webhook_event(h.event.as_deref(), incoming_event.as_deref(), &body)
    }) else {
        return json_resp(
            StatusCode::BAD_REQUEST,
            json!({
                "ok": false,
                "error": "Webhook event mismatch",
                "expected": hooks.iter().filter_map(|h| h.event.as_deref()).collect::<Vec<_>>(),
                "received": incoming_event,
            }),
        );
    };

    let Some((wf_id, file_path, doc)) = resolve_workflow_by_id(&state, &matched.workflow_id) else {
        return json_resp(
            StatusCode::NOT_FOUND,
            json!({ "ok": false, "error": format!("Workflow not found: {}", matched.workflow_id) }),
        );
    };

    let mode = pick_mode(&body, q, headers, &state.default_mode);
    let variables = body
        .get("variables")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    let runtime_id = body
        .get("runtimeId")
        .and_then(|v| v.as_str())
        .map(String::from);
    let use_herdr = body.get("useHerdr").and_then(|v| v.as_bool()) == Some(true);
    let run_id = make_run_id("webhook");
    let step_id = Some(matched.step_id.clone());

    launch_workflow_async(
        state,
        LaunchRequest {
            run_id: run_id.clone(),
            doc,
            file_path: Some(file_path),
            trigger_type: "webhook".to_string(),
            mode: mode.clone(),
            variables,
            payload: Some(body),
            runtime_id,
            cwd: std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
            start_step_id: step_id.clone(),
            initial_completed_steps: Vec::new(),
            initial_retry_counts: HashMap::new(),
            initial_step_run_counts: HashMap::new(),
            use_herdr,
            wait_for_human_gate: false,
            persist_checkpoint: false,
            resumed: false,
            base_checkpoint: None,
        },
    );

    json_resp(
        StatusCode::ACCEPTED,
        json!({
            "ok": true,
            "runId": run_id,
            "workflowId": wf_id,
            "stepId": step_id,
            "trigger": "webhook",
            "mode": mode,
        }),
    )
}

async fn api_webhooks_by_id(
    method: Method,
    AxumPath(wf_id): AxumPath<String>,
    State(state): State<Arc<ServerState>>,
    Query(q): Query<HashMap<String, String>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if method != Method::POST {
        return json_resp(StatusCode::METHOD_NOT_ALLOWED, json!({ "error": "Method not allowed" }));
    }
    let dirs = state.get_scan_dirs();
    let discovered = discover_triggerable_workflows(&dirs);
    let matching: Vec<WebhookTriggerInfo> = discovered
        .webhooks
        .into_iter()
        .filter(|w| w.workflow_id == wf_id)
        .collect();
    if !matching.is_empty() {
        return handle_webhook_hooks(state, matching, &q, &headers, &body);
    }
    if let Some((found_id, fp, doc)) = resolve_workflow_by_id(&state, &wf_id) {
        let first_step = doc
            .pointer("/steps/0/id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        return handle_webhook_hooks(
            state,
            vec![WebhookTriggerInfo {
                trigger_type: "webhook".to_string(),
                workflow_id: found_id.clone(),
                workflow_name: found_id,
                file_path: fp,
                step_id: first_step,
                step_name: String::new(),
                path: format!("/api/webhooks/{wf_id}"),
                event: None,
            }],
            &q,
            &headers,
            &body,
        );
    }
    json_resp(
        StatusCode::NOT_FOUND,
        json!({ "ok": false, "error": format!("Webhook workflow not found: {wf_id}") }),
    )
}

async fn api_events_sse(
    State(state): State<Arc<ServerState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let filter_run_id = q.get("runId").filter(|s| !s.is_empty()).cloned();
    let replay: Vec<RuntimeEvent> = if let Some(ref rid) = filter_run_id {
        let guard = state.run_event_history.lock().unwrap();
        guard.1.get(rid).cloned().unwrap_or_default()
    } else {
        Vec::new()
    };
    let rx = state.sse_tx.subscribe();
    let ver = spec_meta().spec_version.clone();

    let stream = async_stream_channel(ver, replay, filter_run_id, rx);
    Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(25))
            .text("ping"),
    )
}

fn async_stream_channel(
    spec_ver: String,
    replay: Vec<RuntimeEvent>,
    filter_run_id: Option<String>,
    mut rx: broadcast::Receiver<BroadcastEnvelope>,
) -> impl Stream<Item = Result<Event, Infallible>> {
    let (tx, mpsc_rx) = tokio::sync::mpsc::channel::<Result<Event, Infallible>>(128);
    tokio::spawn(async move {
        let _ = tx
            .send(Ok(Event::default().comment(format!(
                " AgenticWorkflow Runtime Event Protocol v{spec_ver}"
            ))))
            .await;
        for ev in replay {
            let data = serde_json::to_string(&ev).unwrap_or_default();
            if tx
                .send(Ok(Event::default().event(ev.event_type).data(data)))
                .await
                .is_err()
            {
                return;
            }
        }
        loop {
            match rx.recv().await {
                Ok(env) => {
                    let matched = match &filter_run_id {
                        None => true,
                        Some(f) => {
                            &env.event.run_id == f || env.root_run_id.as_deref() == Some(f.as_str())
                        }
                    };
                    if !matched {
                        continue;
                    }
                    let data = serde_json::to_string(&env.event).unwrap_or_default();
                    if tx
                        .send(Ok(Event::default().event(env.event.event_type).data(data)))
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });
    tokio_stream::wrappers::ReceiverStream::new(mpsc_rx)
}

async fn api_ingest_run_event(
    method: Method,
    AxumPath(run_id): AxumPath<String>,
    State(state): State<Arc<ServerState>>,
    body: Bytes,
) -> Response {
    if method != Method::POST {
        return json_resp(StatusCode::METHOD_NOT_ALLOWED, json!({ "error": "Method not allowed" }));
    }
    let payload = match parse_json_body_bytes(&body) {
        Ok(v) => v,
        Err(e) => return json_resp(StatusCode::BAD_REQUEST, json!({ "error": e })),
    };
    let ev_type = payload.get("type").and_then(|v| v.as_str()).unwrap_or("");
    if !spec_meta().valid_event_types.iter().any(|t| t == ev_type) {
        return json_resp(
            StatusCode::BAD_REQUEST,
            json!({
                "error": format!("Invalid event type \"{ev_type}\""),
                "validTypes": spec_meta().valid_event_types,
            }),
        );
    }
    let wf_id = payload.get("workflowId").and_then(|v| v.as_str());
    let step_id = payload.get("stepId").and_then(|v| v.as_str());
    let ev_payload = payload.get("payload").cloned();
    let ev = state.emit_synthetic_event(&run_id, wf_id, step_id, ev_type, ev_payload);
    json_resp(StatusCode::OK, json!({ "ok": true, "event": ev }))
}

async fn api_run_decision(
    method: Method,
    AxumPath(run_id): AxumPath<String>,
    State(state): State<Arc<ServerState>>,
    Query(q): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    match method {
        Method::GET => {
            let step_id = q.get("stepId").cloned().unwrap_or_default();
            let key = format!("{run_id}:{step_id}");
            let rec = state.human_decisions.lock().unwrap().get(&key).cloned();
            json_resp(
                StatusCode::OK,
                json!({
                    "runId": run_id,
                    "stepId": step_id,
                    "resolved": rec.is_some(),
                    "decision": rec,
                }),
            )
        }
        Method::POST => {
            let payload = match parse_json_body_bytes(&body) {
                Ok(v) => v,
                Err(e) => return json_resp(StatusCode::BAD_REQUEST, json!({ "error": e })),
            };
            let step_id = payload
                .get("stepId")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let Some(sid) = step_id else {
                return json_resp(StatusCode::BAD_REQUEST, json!({ "error": "Missing stepId" }));
            };
            let decision = payload
                .get("decision")
                .and_then(|v| v.as_str())
                .unwrap_or("approve")
                .to_string();
            let gate_id = payload
                .get("gateId")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or_else(|| format!("{sid}_approval"));
            let comment = payload
                .get("comment")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let ts = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);

            let key = format!("{run_id}:{sid}");
            state.human_decisions.lock().unwrap().insert(
                key.clone(),
                json!({ "gateId": gate_id, "decision": decision, "comment": comment, "timestamp": ts }),
            );

            let waiter_opt = state.pending_humans.lock().unwrap().remove(&key);
            if let Some(waiter) = waiter_opt {
                let _ = waiter.tx.send(HumanGateDecision {
                    decision: decision.clone(),
                    outcome: None,
                    comment: comment.clone(),
                });
                let synth = json!({
                    "protocolVersion": spec_meta().spec_version,
                    "runId": run_id,
                    "timestamp": ts,
                    "workflowId": payload.get("workflowId"),
                    "stepId": sid,
                    "type": "gate.human_resolved",
                    "payload": { "gateId": gate_id, "decision": decision, "comment": comment },
                });
                json_resp(StatusCode::OK, json!({ "ok": true, "resumed": true, "event": synth }))
            } else {
                let wf_id = payload.get("workflowId").and_then(|v| v.as_str());
                let ev = state.emit_synthetic_event(
                    &run_id,
                    wf_id,
                    Some(&sid),
                    "gate.human_resolved",
                    Some(json!({ "gateId": gate_id, "decision": decision, "comment": comment })),
                );
                json_resp(StatusCode::OK, json!({ "ok": true, "resumed": false, "event": ev }))
            }
        }
        _ => json_resp(StatusCode::METHOD_NOT_ALLOWED, json!({ "error": "Method not allowed" })),
    }
}

async fn api_run_abort(
    method: Method,
    AxumPath(run_id): AxumPath<String>,
    State(state): State<Arc<ServerState>>,
) -> Response {
    if method != Method::POST {
        return json_resp(StatusCode::METHOD_NOT_ALLOWED, json!({ "error": "Method not allowed" }));
    }
    let (aborted, exec_opt) = if let Some(entry) = state.active_runs.lock().unwrap().remove(&run_id) {
        entry.aborted.store(true, Ordering::SeqCst);
        (true, Some(entry.executor))
    } else {
        (false, None)
    };
    if let Some(exec) = exec_opt {
        exec.cancel_all().await;
    }

    let matching_waiters: Vec<PendingHumanEntry> = {
        let mut map = state.pending_humans.lock().unwrap();
        let prefix = format!("{run_id}:");
        let keys: Vec<String> = map
            .iter()
            .filter(|(k, e)| k.starts_with(&prefix) || e.root_run_id == run_id)
            .map(|(k, _)| k.clone())
            .collect();
        keys.into_iter().filter_map(|k| map.remove(&k)).collect()
    };
    let released = matching_waiters.len();
    for w in matching_waiters {
        let _ = w.tx.send(HumanGateDecision {
            decision: "abort".to_string(),
            outcome: Some("abort".to_string()),
            comment: "Aborted by user".to_string(),
        });
    }

    json_resp(
        StatusCode::OK,
        json!({ "ok": true, "runId": run_id, "aborted": aborted, "released": released }),
    )
}

async fn api_fs(State(state): State<Arc<ServerState>>, Query(q): Query<HashMap<String, String>>) -> Response {
    let home = home_dir();
    let raw_path = q.get("path").map(|s| s.trim()).unwrap_or("");
    let requested_path = if raw_path.is_empty() {
        state.root.clone()
    } else {
        let expanded = expand_user_path(raw_path);
        if expanded.is_absolute() {
            expanded
        } else {
            state.root.join(expanded)
        }
    };

    let mut probe = requested_path.clone();
    let mut resolved_to_closest = false;
    while !probe.exists() {
        match probe.parent() {
            Some(p) if p != probe => {
                probe = p.to_path_buf();
                resolved_to_closest = true;
            }
            _ => break,
        }
    }

    let mut target_dir = std::fs::canonicalize(&probe).unwrap_or(probe);
    if target_dir.exists() && !target_dir.is_dir() {
        if let Some(p) = target_dir.parent() {
            target_dir = p.to_path_buf();
        }
    }

    match std::fs::read_dir(&target_dir) {
        Err(e) => json_resp(
            StatusCode::BAD_REQUEST,
            json!({
                "error": e.to_string(),
                "cwd": state.root.to_string_lossy(),
                "home": home.to_string_lossy(),
                "path": target_dir.to_string_lossy(),
            }),
        ),
        Ok(rd) => {
            let mut entries: Vec<(bool, String, Value)> = rd
                .filter_map(|e| e.ok())
                .filter_map(|e| {
                    let name = e.file_name().to_string_lossy().to_string();
                    if name == ".git" || name == "node_modules" || name == ".DS_Store" {
                        return None;
                    }
                    let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
                    Some((
                        is_dir,
                        name.clone(),
                        json!({
                            "name": name,
                            "path": e.path().to_string_lossy(),
                            "type": if is_dir { "dir" } else { "file" },
                        }),
                    ))
                })
                .collect();
            entries.sort_by(|a, b| match (a.0, b.0) {
                (true, false) => std::cmp::Ordering::Less,
                (false, true) => std::cmp::Ordering::Greater,
                _ => a.1.cmp(&b.1),
            });
            let list: Vec<Value> = entries.into_iter().map(|x| x.2).collect();
            let parent = target_dir
                .parent()
                .filter(|p| *p != target_dir.as_path())
                .map(|p| p.to_string_lossy().to_string());
            json_resp(
                StatusCode::OK,
                json!({
                    "cwd": state.root.to_string_lossy(),
                    "home": home.to_string_lossy(),
                    "path": target_dir.to_string_lossy(),
                    "requestedPath": requested_path.to_string_lossy(),
                    "resolvedToClosest": resolved_to_closest,
                    "parent": parent,
                    "entries": list,
                }),
            )
        }
    }
}

async fn api_agents(State(state): State<Arc<ServerState>>, Query(q): Query<HashMap<String, String>>) -> Response {
    let dir = resolve_checkpoint_dir(q.get("dir").map(String::as_str), &state.root);
    let mut res = tokio::task::spawn_blocking(move || scan_all_runtime_agents(Some(&dir), None))
        .await
        .unwrap_or_else(|_| scan_all_runtime_agents(Some(&state.root), None));
    let (_, kiro_live, kiro_cfg_model) = tokio::task::spawn_blocking(crate::env_detect::probe_kiro_live_cached)
        .await
        .unwrap_or_else(|_| (None, crate::env_detect::KiroModelsOutput::default(), None));
    if !kiro_live.models.is_empty() || kiro_cfg_model.is_some() {
        if let Some(kiro_entry) = res.runtimes.get_mut("kiro") {
            kiro_entry.models = crate::engine::expr::dedupe_strings(
                kiro_live
                    .models
                    .into_iter()
                    .chain(kiro_cfg_model)
                    .collect::<Vec<_>>(),
            );
        }
    }
    json_resp(
        StatusCode::OK,
        json!({
            "ok": true,
            "projectDir": res.project_dir,
            "runtimes": res.runtimes,
            "workspaceLists": res.workspace_lists,
        }),
    )
}

fn read_workflow_entry_json(full_path: &Path, id_prefix: &str) -> Option<Value> {
    let content = std::fs::read_to_string(full_path).ok()?;
    let file = full_path.file_name()?.to_string_lossy().to_string();
    let stem = strip_yaml_ext_and_ver(&file);
    let name_re = Regex::new(r#"(?m)^\s*name\s*:\s*['"]?([^'"\n]+)['"]?\s*$"#).unwrap();
    let name = name_re
        .captures(&content)
        .map(|c| c.get(1).unwrap().as_str().trim().to_string())
        .unwrap_or(stem);
    Some(json!({
        "id": format!("{id_prefix}{}", full_path.to_string_lossy()),
        "file": file,
        "filePath": full_path.to_string_lossy(),
        "folder": full_path.parent().map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        "name": name,
        "yaml": content,
    }))
}

async fn api_local_workflows(State(state): State<Arc<ServerState>>) -> Response {
    let mut seen = HashSet::new();
    let mut workflows = Vec::new();
    for dir in [
        state.root.join(".agenticWorkflows"),
        state.root.join("local-workflows"),
    ] {
        for full in list_yaml_files_in_dir(&dir) {
            let abs = std::fs::canonicalize(&full).unwrap_or(full);
            if seen.insert(abs.clone()) {
                if let Some(entry) = read_workflow_entry_json(&abs, "local:") {
                    workflows.push(entry);
                }
            }
        }
    }
    json_resp(
        StatusCode::OK,
        json!({ "workflows": workflows, "cwd": state.root.to_string_lossy() }),
    )
}

async fn api_workflows_list(
    State(state): State<Arc<ServerState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let base_dir = resolve_checkpoint_dir(q.get("dir").map(String::as_str), &state.root);
    if !base_dir.is_dir() {
        return json_resp(
            StatusCode::NOT_FOUND,
            json!({ "ok": false, "error": format!("Directory not found: {}", base_dir.display()), "workflows": [] }),
        );
    }
    let base_name = base_dir.file_name().and_then(|s| s.to_str()).unwrap_or("");
    let mut scan_dir = base_dir.clone();
    let mut strict_check = false;
    if base_name != ".agenticWorkflows" && base_name != "local-workflows" {
        let awf_dir = base_dir.join(".agenticWorkflows");
        if awf_dir.is_dir() {
            scan_dir = awf_dir;
        } else {
            strict_check = true;
        }
    }
    let kind_re = Regex::new(r#"(?i)kind\s*:\s*["']?AgenticWorkflow["']?"#).unwrap();
    let mut workflows = Vec::new();
    for full in list_yaml_files_in_dir(&scan_dir) {
        if let Some(entry) = read_workflow_entry_json(&full, "file:") {
            if strict_check {
                let yaml = entry.get("yaml").and_then(|v| v.as_str()).unwrap_or("");
                if !kind_re.is_match(yaml) {
                    continue;
                }
            }
            workflows.push(entry);
        }
    }
    json_resp(
        StatusCode::OK,
        json!({
            "ok": true,
            "baseDir": base_dir.to_string_lossy(),
            "folder": scan_dir.to_string_lossy(),
            "workflows": workflows,
        }),
    )
}

async fn api_workflows_save(
    method: Method,
    State(state): State<Arc<ServerState>>,
    body: Bytes,
) -> Response {
    if method != Method::POST {
        return json_resp(StatusCode::METHOD_NOT_ALLOWED, json!({ "error": "Method not allowed" }));
    }
    let payload = match parse_json_body_bytes(&body) {
        Ok(v) => v,
        Err(e) => return json_resp(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": e })),
    };
    let Some(yaml) = payload.get("yaml").and_then(|v| v.as_str()) else {
        return json_resp(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": "Missing yaml string" }));
    };

    let target_path = if let Some(fp) = payload
        .get("filePath")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        let mut expanded = expand_user_path(fp);
        if !expanded.is_absolute() {
            expanded = state.root.join(expanded);
        }
        let s = expanded.to_string_lossy().to_string();
        if !is_yaml_filename(&s) {
            PathBuf::from(format!("{s}.yaml"))
        } else {
            expanded
        }
    } else {
        let raw_dir = payload
            .get("dir")
            .or_else(|| payload.get("workingDir"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty());
        let Some(d_str) = raw_dir else {
            return json_resp(
                StatusCode::BAD_REQUEST,
                json!({ "ok": false, "error": "Missing filePath or dir" }),
            );
        };
        let mut base = expand_user_path(d_str);
        if !base.is_absolute() {
            base = state.root.join(base);
        }
        let bname = base.file_name().and_then(|s| s.to_str()).unwrap_or("");
        let folder = if bname == ".agenticWorkflows" || bname == "local-workflows" {
            base
        } else {
            base.join(".agenticWorkflows")
        };
        let slug = slugify_workflow_id(
            payload
                .get("workflowId")
                .and_then(|v| v.as_str())
                .unwrap_or("workflow"),
        );
        folder.join(format!("{slug}.yaml"))
    };

    let content = if yaml.ends_with('\n') {
        yaml.to_string()
    } else {
        format!("{yaml}\n")
    };
    if let Err(e) = atomic_write(&target_path, &content) {
        return json_resp(StatusCode::INTERNAL_SERVER_ERROR, json!({ "ok": false, "error": e }));
    }
    if let Some(parent) = target_path.parent() {
        state.add_scan_dir(parent.to_path_buf());
    }
    let abs = std::fs::canonicalize(&target_path).unwrap_or(target_path);
    let entry = read_workflow_entry_json(&abs, "file:").unwrap_or_else(|| json!({ "filePath": abs.to_string_lossy(), "yaml": content }));
    let mut out = entry.as_object().cloned().unwrap_or_default();
    out.insert("ok".to_string(), Value::Bool(true));
    json_resp(StatusCode::OK, Value::Object(out))
}

async fn api_workflows_install(
    method: Method,
    State(state): State<Arc<ServerState>>,
    body: Bytes,
) -> Response {
    if method != Method::POST {
        return json_resp(StatusCode::METHOD_NOT_ALLOWED, json!({ "error": "Method not allowed" }));
    }
    let payload = match parse_json_body_bytes(&body) {
        Ok(v) => v,
        Err(e) => return json_resp(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": e })),
    };
    let yaml = payload.get("yaml").and_then(|v| v.as_str()).unwrap_or("");
    let doc = payload.get("doc");
    if yaml.trim().is_empty() && doc.is_none() {
        return json_resp(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": "Missing yaml or doc" }));
    }
    let rt_id = payload
        .get("runtimeId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("claude-code");
    let mut target = resolve_checkpoint_dir(payload.get("targetDir").and_then(|v| v.as_str()), &state.root);
    let tname = target.file_name().and_then(|s| s.to_str()).unwrap_or("");
    if tname == ".agenticWorkflows" || tname == "local-workflows" {
        if let Some(parent) = target.parent() {
            target = parent.to_path_buf();
        }
    }

    match install_workflow_to_target(doc, yaml, rt_id, &target, None) {
        Err(e) => json_resp(StatusCode::INTERNAL_SERVER_ERROR, json!({ "ok": false, "error": e })),
        Ok(res) => {
            let skill_rts = ["claude-code", "codex", "antigravity", "opencode", "hermes", "kiro"];
            let skills_installed = if skill_rts.contains(&res.runtime_id.as_str()) {
                install_skills(Some(&res.runtime_id), "all", false, Some(&target), false).is_ok()
            } else {
                false
            };
            json_resp(
                StatusCode::OK,
                json!({
                    "ok": true,
                    "wfId": res.wf_id,
                    "wfName": res.wf_name,
                    "runtimeId": res.runtime_id,
                    "targetDir": res.target_dir,
                    "filesWritten": res.files_written,
                    "skillsInstalled": skills_installed,
                }),
            )
        }
    }
}

async fn api_run_step(
    method: Method,
    State(state): State<Arc<ServerState>>,
    body: Bytes,
) -> Response {
    if method != Method::POST {
        return json_resp(StatusCode::METHOD_NOT_ALLOWED, json!({ "error": "Method not allowed" }));
    }
    let payload = match parse_json_body_bytes(&body) {
        Ok(v) => v,
        Err(e) => return json_resp(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": e })),
    };
    let Some(step) = payload.get("step").cloned().filter(|s| s.get("id").and_then(|v| v.as_str()).map(|x| !x.is_empty()).unwrap_or(false)) else {
        return json_resp(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": "Missing valid step.id" }));
    };

    let started = Instant::now();
    let step_id = step.get("id").unwrap().as_str().unwrap().to_string();
    let mode = if payload.get("mode").and_then(|v| v.as_str()) == Some("live") {
        "live"
    } else {
        "dry-run"
    };
    let run_id = payload
        .get("runId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("studio")
        .to_string();
    let wf_id = payload
        .get("workflowId")
        .or_else(|| payload.pointer("/workflowMeta/id"))
        .and_then(|v| v.as_str())
        .map(String::from);
    let cwd = resolve_checkpoint_dir(payload.get("workingDir").and_then(|v| v.as_str()), &state.root);
    let cwd_str = cwd.to_string_lossy().to_string();
    let vars = payload
        .get("variables")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    let rt_id = payload
        .get("runtimeId")
        .and_then(|v| v.as_str())
        .unwrap_or("claude-code")
        .to_string();
    let workflow_doc = payload.get("workflowDoc").cloned().unwrap_or_else(|| {
        json!({ "metadata": payload.get("workflowMeta").cloned().unwrap_or(json!({ "id": wf_id })) })
    });

    state.emit_synthetic_event(
        &run_id,
        wf_id.as_deref(),
        Some(&step_id),
        "step.started",
        Some(json!({
            "agent": step.pointer("/executor/agent").and_then(|v| v.as_str()).unwrap_or("orchestrator"),
            "model": step.pointer("/executor/model").and_then(|v| v.as_str()).unwrap_or("default"),
        })),
    );

    let extra_ctx = build_eval_extra_ctx(&workflow_doc, &vars, None);
    let resolved_prompt = build_step_prompt(&step, Some(&workflow_doc), &vars, &cwd_str, None, &[], Some(&extra_ctx), None);

    let mut logs: Vec<String> = Vec::new();
    let mut waiting_human = Value::Null;
    let mut step_ok = true;
    let mut herdr_res = Value::Null;

    if mode == "live" {
        if let Err(pre_err) = validate_pre_step_inputs(
            &step,
            Some(&workflow_doc),
            &cwd_str,
            &vars,
            Some(&extra_ctx),
        ) {
            step_ok = false;
            logs.push(pre_err);
        }
    }

    let pre_out_snapshots = if mode == "live" && step_ok {
        capture_output_snapshots(&step, &cwd_str, &vars, Some(&extra_ctx))
    } else {
        OutputSnapshot::default()
    };

    if mode == "live" && step_ok && payload.get("useHerdr").and_then(|v| v.as_bool()) == Some(true) {
        let sess = payload.get("herdrSession").and_then(|v| v.as_str()).map(String::from);
        let ws_id = payload.get("herdrWorkspaceId").and_then(|v| v.as_str()).map(String::from);
        let step_c = step.clone();
        let cwd_c = cwd_str.clone();
        let rp_c = resolved_prompt.clone();
        let rt_c = rt_id.clone();
        let wf_c = wf_id.clone().unwrap_or_default();
        let timeout_ms = step
            .pointer("/executor/budget/timeoutSec")
            .and_then(|v| v.as_u64())
            .unwrap_or(0)
            .saturating_mul(1000);
        let (hr, hr_logs) = tokio::task::spawn_blocking(move || {
            let mut l = Vec::new();
            let res = run_step_in_herdr_sync(
                &step_c,
                &cwd_c,
                &rp_c,
                &rt_c,
                &wf_c,
                sess.as_deref(),
                ws_id.as_deref(),
                timeout_ms,
                &mut l,
            );
            (res, l)
        })
        .await
        .unwrap_or_else(|_| (json!({ "ok": false, "error": "Herdr task panicked" }), Vec::new()));
        logs.extend(hr_logs);
        if hr.get("blocked").and_then(|v| v.as_bool()) == Some(true) {
            waiting_human = json!({
                "id": "herdr_agent_blocked",
                "message": "Herdr agent session is blocked awaiting user input",
            });
        } else if hr.get("skipped").and_then(|v| v.as_bool()) != Some(true)
            && hr.get("ok").and_then(|v| v.as_bool()) != Some(true)
        {
            step_ok = false;
        }
        herdr_res = hr;
    }

    let artifacts = check_step_artifacts(&step, &cwd_str, &vars, &check_file_disk, Some(&list_matches_disk), Some(&extra_ctx));
    if mode == "live" && step_ok && waiting_human.is_null() {
        if let Err(verify_err) = verify_step_outputs_post_run(
            &step,
            Some(&workflow_doc),
            &cwd_str,
            &vars,
            Some(&extra_ctx),
            &pre_out_snapshots,
        ) {
            step_ok = false;
            logs.push(verify_err);
        }
    }

    let mut gate_results = Vec::new();
    if let Some(gates) = step.get("verification").and_then(|v| v.as_array()) {
        for g in gates {
            let gid = g.get("id").and_then(|v| v.as_str()).unwrap_or("gate").to_string();
            let gtype = g.get("type").and_then(|v| v.as_str()).unwrap_or("deterministic");
            match gtype {
                "deterministic" => {
                    if mode == "live" {
                        if let Some(cmd) = g.get("command").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                            let cmd_sub = substitute_vars(cmd, &vars, Some(&extra_ctx));
                            let exp = g.get("expectExitCode").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
                            let t_ms = g
                                .get("timeoutSec")
                                .and_then(|v| v.as_u64())
                                .or_else(|| step.pointer("/executor/budget/timeoutSec").and_then(|v| v.as_u64()))
                                .unwrap_or(0)
                                .saturating_mul(1000);
                            let res = run_shell_gate(&cmd_sub, &cwd_str, t_ms, None).await;
                            let ok = res.ok && res.exit_code == exp;
                            if !ok {
                                step_ok = false;
                            }
                            let so: String = res.stdout.chars().take(2000).collect();
                            let se: String = res.stderr.chars().take(2000).collect();
                            gate_results.push(json!({
                                "id": gid, "type": "deterministic", "ok": ok, "exitCode": res.exit_code,
                                "stdout": so, "stderr": se,
                            }));
                            state.emit_synthetic_event(
                                &run_id,
                                wf_id.as_deref(),
                                Some(&step_id),
                                "gate.checked",
                                Some(json!({ "gateId": gid, "gateType": "deterministic", "ok": ok, "exitCode": res.exit_code })),
                            );
                            continue;
                        }
                    }
                    gate_results.push(json!({ "id": gid, "type": "deterministic", "ok": true, "simulated": true }));
                    state.emit_synthetic_event(
                        &run_id,
                        wf_id.as_deref(),
                        Some(&step_id),
                        "gate.checked",
                        Some(json!({ "gateId": gid, "gateType": "deterministic", "ok": true })),
                    );
                }
                "judge" => {
                    gate_results.push(json!({ "id": gid, "type": "judge", "ok": true, "simulated": true }));
                    state.emit_synthetic_event(
                        &run_id,
                        wf_id.as_deref(),
                        Some(&step_id),
                        "gate.checked",
                        Some(json!({ "gateId": gid, "gateType": "judge", "ok": true })),
                    );
                }
                "human" => {
                    let msg = g
                        .get("message")
                        .or_else(|| g.get("prompt"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("Approve step?");
                    let msg_sub = substitute_vars(msg, &vars, Some(&extra_ctx));
                    waiting_human = json!({ "id": gid, "message": msg_sub });
                    gate_results.push(json!({ "id": gid, "type": "human", "ok": Value::Null, "waiting": true }));
                    state.emit_synthetic_event(
                        &run_id,
                        wf_id.as_deref(),
                        Some(&step_id),
                        "gate.waiting_human",
                        Some(json!({ "gateId": gid, "gateType": "human", "message": msg_sub })),
                    );
                }
                _ => {}
            }
        }
    }

    let status_str = if !waiting_human.is_null() {
        "waiting_human"
    } else if step_ok {
        "passed"
    } else {
        "failed"
    };
    let duration_ms = started.elapsed().as_millis() as u64;
    if status_str == "passed" {
        state.emit_synthetic_event(&run_id, wf_id.as_deref(), Some(&step_id), "step.passed", Some(json!({ "durationMs": duration_ms })));
    } else if status_str == "failed" {
        state.emit_synthetic_event(&run_id, wf_id.as_deref(), Some(&step_id), "step.failed", Some(json!({ "durationMs": duration_ms })));
    }

    json_resp(
        StatusCode::OK,
        json!({
            "stepId": step_id,
            "status": status_str,
            "mode": mode,
            "durationMs": duration_ms,
            "waitingHuman": waiting_human,
            "herdr": herdr_res,
            "inputChecks": { "present": artifacts.present_inputs, "missing": artifacts.missing_inputs },
            "outputChecks": { "present": artifacts.present_outputs, "missing": artifacts.missing_outputs },
            "gateResults": gate_results,
            "resolvedPrompt": resolved_prompt,
            "logs": logs,
        }),
    )
}

fn mime_for_ext(ext: &str) -> (&'static str, &'static str) {
    match ext.to_ascii_lowercase().as_str() {
        "html" => ("text/html; charset=utf-8", "no-cache"),
        "json" => ("application/json; charset=utf-8", "no-cache"),
        "yaml" | "yml" => ("text/yaml; charset=utf-8", "public, max-age=300"),
        "js" | "mjs" => ("application/javascript; charset=utf-8", "public, max-age=300"),
        "css" => ("text/css; charset=utf-8", "public, max-age=300"),
        "svg" => ("image/svg+xml", "public, max-age=300"),
        "png" => ("image/png", "public, max-age=300"),
        "ico" => ("image/x-icon", "public, max-age=300"),
        "md" => ("text/markdown; charset=utf-8", "public, max-age=300"),
        _ => ("application/octet-stream", "public, max-age=300"),
    }
}

async fn fallback_handler(
    method: Method,
    uri: Uri,
    State(state): State<Arc<ServerState>>,
    Query(q): Query<HashMap<String, String>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let raw_path = uri.path();
    if method == Method::POST {
        let norm_req = normalize_webhook_path(raw_path);
        let dirs = state.get_scan_dirs();
        let discovered = discover_triggerable_workflows(&dirs);
        let matched: Vec<WebhookTriggerInfo> = discovered
            .webhooks
            .into_iter()
            .filter(|w| normalize_webhook_path(&w.path) == norm_req)
            .collect();
        if !matched.is_empty() {
            return handle_webhook_hooks(state, matched, &q, &headers, &body);
        }
    }

    // Normalize trailing-slash solo view URLs so relative ./api/* paths resolve to /api/*
    if raw_path == "/canvas/" || raw_path == "/builder/" {
        let trimmed = raw_path.trim_end_matches('/');
        let target = if let Some(q_str) = uri.query() {
            format!("{trimmed}?{q_str}")
        } else {
            trimmed.to_string()
        };
        return (
            StatusCode::FOUND,
            [(header::LOCATION, target)],
            "",
        )
            .into_response();
    }

    // Static file serving with path traversal & hidden dotfile guards
    let rel_raw = if raw_path == "/" || raw_path == "/canvas" || raw_path == "/builder" {
        "index.html"
    } else {
        raw_path.trim_start_matches('/')
    };

    let mut clean_rel = PathBuf::new();
    for comp in Path::new(rel_raw).components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg.to_string_lossy();
                if s.starts_with('.') {
                    return (StatusCode::NOT_FOUND, "Not found").into_response();
                }
                clean_rel.push(seg);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return (StatusCode::FORBIDDEN, "Forbidden").into_response();
            }
        }
    }

    let candidate = state.root.join(&clean_rel);
    if !candidate.is_file() {
        return (StatusCode::NOT_FOUND, "Not found").into_response();
    }
    let canon = match std::fs::canonicalize(&candidate) {
        Ok(c) => c,
        Err(_) => return (StatusCode::NOT_FOUND, "Not found").into_response(),
    };
    if !canon.starts_with(&state.root) {
        return (StatusCode::FORBIDDEN, "Forbidden").into_response();
    }

    let ext = canon.extension().and_then(|s| s.to_str()).unwrap_or("");
    let (ctype, cache) = mime_for_ext(ext);
    match tokio::fs::read(&canon).await {
        Ok(bytes) => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, ctype), (header::CACHE_CONTROL, cache)],
            bytes,
        )
            .into_response(),
        Err(_) => (StatusCode::NOT_FOUND, "Not found").into_response(),
    }
}

async fn api_health(State(state): State<Arc<ServerState>>) -> Response {
    json_resp(
        StatusCode::OK,
        json!({
            "ok": true,
            "specVersion": spec_meta().spec_version,
            "mode": state.default_mode,
        }),
    )
}

async fn api_resolve_variables(
    State(state): State<Arc<ServerState>>,
    body: axum::body::Bytes,
) -> Response {
    let payload: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let raw_base = payload
        .get("baseDir")
        .or_else(|| payload.pointer("/doc/workspace/dir"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    let base_dir = match raw_base {
        Some(raw) => {
            let exp = expand_user_path(raw);
            if exp.is_absolute() {
                exp
            } else {
                state.root.join(exp)
            }
        }
        None => state.root.clone(),
    };
    let sources_val = payload
        .get("variableSources")
        .or_else(|| payload.pointer("/doc/workspace/variableSources"))
        .or_else(|| payload.pointer("/doc/workspace/variable_sources"))
        .cloned()
        .unwrap_or_else(|| json!({}));
    let resolved = crate::env_detect::resolve_variable_sources(&sources_val, &base_dir);
    json_resp(
        StatusCode::OK,
        json!({
            "ok": true,
            "baseDir": base_dir.to_string_lossy(),
            "options": resolved.options,
            "resolvedDirs": resolved.resolved_dirs,
        }),
    )
}

async fn api_artifacts_inspect(
    State(state): State<Arc<ServerState>>,
    body: axum::body::Bytes,
) -> Response {
    let payload: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let Some(doc) = payload.get("doc") else {
        return json_resp(
            StatusCode::BAD_REQUEST,
            json!({ "ok": false, "error": "Missing workflow doc" }),
        );
    };
    let step_id = payload
        .get("stepId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if step_id.is_empty() {
        return json_resp(
            StatusCode::BAD_REQUEST,
            json!({ "ok": false, "error": "Missing stepId" }),
        );
    }
    let raw_cwd = payload
        .get("workingDir")
        .or_else(|| payload.get("cwd"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    let base_cwd = match raw_cwd {
        Some(raw) => {
            let exp = expand_user_path(raw);
            if exp.is_absolute() {
                exp
            } else {
                state.root.join(exp)
            }
        }
        None => state.root.clone(),
    };
    let vars = payload
        .get("variables")
        .or_else(|| payload.get("varValues"))
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    let res = crate::engine::edges::inspect_step_artifacts(
        doc,
        &step_id,
        &base_cwd.to_string_lossy(),
        &vars,
    );
    json_resp(StatusCode::OK, res)
}

async fn api_artifacts_read(
    State(state): State<Arc<ServerState>>,
    body: axum::body::Bytes,
) -> Response {
    let payload: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let path = payload
        .get("path")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let raw_cwd = payload
        .get("workingDir")
        .or_else(|| payload.get("cwd"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    let base_cwd = match raw_cwd {
        Some(raw) => {
            let exp = expand_user_path(raw);
            if exp.is_absolute() {
                exp
            } else {
                state.root.join(exp)
            }
        }
        None => state.root.clone(),
    };
    let max_bytes = payload
        .get("maxBytes")
        .and_then(|v| v.as_u64())
        .map(|n| n as usize)
        .unwrap_or(256 * 1024);
    let res = crate::engine::edges::read_artifact_preview(
        path,
        Some(&base_cwd.to_string_lossy()),
        max_bytes,
    );
    json_resp(StatusCode::OK, res)
}

async fn api_runs_active(
    State(state): State<Arc<ServerState>>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let wf_id = query
        .get("workflowId")
        .or_else(|| query.get("workflow"))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let dir_param = query
        .get("dir")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let cp_cwd = match dir_param {
        Some(raw) => {
            let exp = expand_user_path(&raw);
            if exp.is_absolute() {
                exp
            } else {
                state.root.join(exp)
            }
        }
        None => state.root.clone(),
    };

    let active_run: Option<Value> = {
        let map = state.active_runs.lock().unwrap();
        let mut best: Option<(String, Value)> = None;
        for (rid, entry) in map.iter() {
            if entry.aborted.load(Ordering::SeqCst) {
                continue;
            }
            if let Some(ref want_wf) = wf_id {
                if &entry.workflow_id != want_wf {
                    continue;
                }
            }
            let cand = json!({
                "runId": rid,
                "workflowId": entry.workflow_id,
                "mode": entry.mode,
                "status": "running",
                "startedAt": entry.started_at,
            });
            let replace = match &best {
                None => true,
                Some((prev_ts, _)) => entry.started_at > *prev_ts,
            };
            if replace {
                best = Some((entry.started_at.clone(), cand));
            }
        }
        best.map(|(_, v)| v)
    };

    let cp_dir = resolve_checkpoint_dir(None, &cp_cwd);
    let checkpoint = load_checkpoint(&cp_dir, wf_id.as_deref());

    json_resp(
        StatusCode::OK,
        json!({
            "ok": true,
            "activeRun": active_run,
            "checkpoint": checkpoint,
        }),
    )
}

pub fn build_router(state: Arc<ServerState>) -> Router {
    Router::new()
        .route("/api/health", get(api_health))
        .route("/api/variables/resolve", post(api_resolve_variables))
        .route("/api/artifacts/inspect", post(api_artifacts_inspect))
        .route("/api/artifacts/read", post(api_artifacts_read))
        .route("/api/runs/active", get(api_runs_active))
        .route("/api/herdr/status", any(api_herdr_status))
        .route("/api/checkpoint", any(api_checkpoint))
        .route("/api/triggers", any(api_triggers))
        .route("/api/workflows/run", post(api_workflows_run))
        .route("/api/workflows/:workflowId/run", any(api_workflow_id_run))
        .route("/api/webhooks/:workflowId", any(api_webhooks_by_id))
        .route("/api/events", get(api_events_sse))
        .route("/api/runs/:runId/events", any(api_ingest_run_event))
        .route("/api/runs/:runId/decision", any(api_run_decision))
        .route("/api/runs/:runId/abort", any(api_run_abort))
        .route("/api/fs", any(api_fs))
        .route("/api/agents", any(api_agents))
        .route("/api/local-workflows", any(api_local_workflows))
        .route("/api/workflows/list", any(api_workflows_list))
        .route("/api/workflows/save", any(api_workflows_save))
        .route("/api/workflows/install", any(api_workflows_install))
        .route("/api/run-step", any(api_run_step))
        .fallback(fallback_handler)
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BYTES))
        .with_state(state)
}

pub fn spawn_trigger_scheduler(state: Arc<ServerState>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut fired_buckets: HashMap<String, Instant> = HashMap::new();
        let mut interval = tokio::time::interval(Duration::from_secs(20));
        interval.tick().await; // match serve.mjs behavior: first tick after interval or immediate
        loop {
            interval.tick().await;
            let now = Utc::now();
            let now_inst = Instant::now();
            fired_buckets.retain(|_, t| now_inst.duration_since(*t) < Duration::from_secs(7200));

            let dirs = state.get_scan_dirs();
            let discovered = discover_triggerable_workflows(&dirs);
            for sched in discovered.schedules {
                if !matches_cron(&sched.cron, now, sched.timezone.as_deref()) {
                    continue;
                }
                let Some(bucket) = format_minute_bucket(now, sched.timezone.as_deref()) else {
                    continue;
                };
                let key = format!("{}|{}|{bucket}", sched.workflow_id, sched.step_id);
                if fired_buckets.contains_key(&key) {
                    continue;
                }
                fired_buckets.insert(key, now_inst);

                if let Some(wf) = discovered
                    .workflows
                    .iter()
                    .find(|w| w.file_path == sched.file_path)
                {
                    let run_id = make_run_id("sched");
                    launch_workflow_async(
                        Arc::clone(&state),
                        LaunchRequest {
                            run_id,
                            doc: wf.doc.clone(),
                            file_path: Some(sched.file_path.clone()),
                            trigger_type: "schedule".to_string(),
                            mode: state.default_mode.clone(),
                            variables: Map::new(),
                            payload: Some(json!({
                                "schedule": {
                                    "cron": sched.cron,
                                    "timezone": sched.timezone,
                                    "triggeredAt": now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                                }
                            })),
                            runtime_id: None,
                            cwd: state.root.clone(),
                            start_step_id: Some(sched.step_id.clone()),
                            initial_completed_steps: Vec::new(),
                            initial_retry_counts: HashMap::new(),
                            initial_step_run_counts: HashMap::new(),
                            use_herdr: false,
                            wait_for_human_gate: state.default_mode == "live",
                            persist_checkpoint: false,
                            resumed: false,
                            base_checkpoint: None,
                        },
                    );
                }
            }
        }
    })
}

pub async fn bind_listener(host: &str, port: u16, auto_port: bool) -> Result<tokio::net::TcpListener, String> {
    let addr_str = format!("{host}:{port}");
    match tokio::net::TcpListener::bind(&addr_str).await {
        Ok(l) => Ok(l),
        Err(_e) if auto_port && port > 0 => {
            for candidate in (port + 1)..=port.saturating_add(50) {
                if let Ok(l) = tokio::net::TcpListener::bind(format!("{host}:{candidate}")).await {
                    return Ok(l);
                }
            }
            tokio::net::TcpListener::bind(format!("{host}:0"))
                .await
                .map_err(|e2| format!("Failed binding port {port}.. or :0: {e2}"))
        }
        Err(e) => Err(format!("Failed binding {addr_str}: {e}")),
    }
}

pub async fn run_serve(opts: ServerOptions) -> Result<(), String> {
    let state = ServerState::new(&opts);
    if opts.detect {
        let root_c = state.root.clone();
        if let Ok(profile) = tokio::task::spawn_blocking(move || detect_environment(&root_c, None, false)).await {
            if let Ok(txt) = serde_json::to_string_pretty(&profile) {
                let _ = atomic_write(&state.root.join("env-profile.json"), &format!("{txt}\n"));
            }
        }
    }

    let listener = bind_listener(&opts.host, opts.port, opts.auto_port).await?;
    let local_addr: SocketAddr = listener.local_addr().map_err(|e| e.to_string())?;
    let actual_port = local_addr.port();

    let sched_handle = if opts.scheduler {
        Some(spawn_trigger_scheduler(Arc::clone(&state)))
    } else {
        None
    };

    let dirs = state.get_scan_dirs();
    let disc = discover_triggerable_workflows(&dirs);
    println!("\nAgenticWorkflow Studio is live (Rust awf):");
    println!("  Local : http://127.0.0.1:{actual_port}");
    println!("  Bind  : http://{}:{}", opts.host, actual_port);
    if opts.scheduler {
        println!(
            "  Triggers: scheduler=on (mode={}), {} schedule(s), {} webhook(s)",
            state.default_mode,
            disc.schedules.len(),
            disc.webhooks.len()
        );
    } else {
        println!("  Triggers: scheduler=off");
    }

    let app = build_router(Arc::clone(&state));
    let shutdown = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    let serve_res = axum::serve(listener, app)
        .with_graceful_shutdown(shutdown)
        .await
        .map_err(|e| e.to_string());

    if let Some(h) = sched_handle {
        h.abort();
    }
    serve_res
}
