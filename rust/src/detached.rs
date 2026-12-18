use crate::engine::checkpoint::{
    build_rerun_seed_state, create_checkpoint_payload, load_checkpoint, resolve_resume_start_step,
    save_checkpoint, CanonicalCheckpoint,
};
use crate::engine::edges::settle_active_step_statuses;
use crate::engine::executors::{
    CliStepExecutor, HcStepExecutor, StepExecutor, TerminalAttachedEvent,
};
use crate::engine::runner::{
    execute_workflow, make_run_id, EscalationDecision, EscalationPromptRequest,
    HumanGateDecision, HumanGateRequest, RunnerCallbacks, RuntimeEvent, StepEscalationInfo,
    WorkflowRunOptions,
};
use crate::yaml_doc::atomic_write;
use async_trait::async_trait;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::oneshot;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetachedRunSpec {
    pub run_id: String,
    pub file_path: Option<String>,
    pub doc: Value,
    pub mode: String,
    pub executor: String, // "hc" | "cli"
    pub runtime_id: Option<String>,
    pub cwd: String,
    pub variables: Map<String, Value>,
    pub payload: Option<Value>,
    pub start_step_id: Option<String>,
    pub resume: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetachedStateSnapshot {
    pub run_id: String,
    pub workflow_id: String,
    pub file_path: Option<String>,
    pub mode: String,
    pub status: String, // "running" | "waiting_human" | "completed" | "failed" | "aborted"
    pub step_status: Map<String, Value>,
    pub step_terminals: Map<String, Value>,
    pub step_escalation: Map<String, Value>,
    pub human_prompts: Map<String, Value>,
    pub logs: Vec<Value>,
    pub completed_steps: Vec<String>,
    pub retry_counts: HashMap<String, usize>,
    pub step_run_counts: HashMap<String, usize>,
    pub current_step_id: Option<String>,
    pub terminal: Option<String>,
    pub reason: Option<String>,
    pub resumable: bool,
    pub updated_at: String,
}

pub fn runs_dir_for_cwd(cwd: &Path) -> PathBuf {
    cwd.join(".agenticWorkflows").join(".runs")
}

pub fn launch_detached_run(spec: DetachedRunSpec) -> Result<Value, String> {
    let cwd_path = PathBuf::from(&spec.cwd);
    let runs_dir = runs_dir_for_cwd(&cwd_path);
    let run_dir = runs_dir.join(&spec.run_id);
    let cmd_dir = run_dir.join("cmd");
    std::fs::create_dir_all(&cmd_dir)
        .map_err(|e| format!("Failed creating detached run dir {}: {e}", run_dir.display()))?;

    let spec_file = run_dir.join("spec.json");
    let state_file = run_dir.join("state.json");
    let events_file = run_dir.join("events.ndjson");

    let spec_text = serde_json::to_string_pretty(&spec).map_err(|e| e.to_string())?;
    atomic_write(&spec_file, &spec_text)?;
    let _ = std::fs::write(&events_file, "");

    let wf_id = spec
        .doc
        .pointer("/metadata/id")
        .and_then(|v| v.as_str())
        .unwrap_or("workflow")
        .to_string();
    let mut initial_status = Map::new();
    if let Some(steps) = spec.doc.get("steps").and_then(|v| v.as_array()) {
        for s in steps {
            if let Some(sid) = s.get("id").and_then(|v| v.as_str()) {
                initial_status.insert(sid.to_string(), Value::String("idle".to_string()));
            }
        }
    }
    let init_snap = DetachedStateSnapshot {
        run_id: spec.run_id.clone(),
        workflow_id: wf_id,
        file_path: spec.file_path.clone(),
        mode: spec.mode.clone(),
        status: "running".to_string(),
        step_status: initial_status,
        step_terminals: Map::new(),
        step_escalation: Map::new(),
        human_prompts: Map::new(),
        logs: Vec::new(),
        completed_steps: Vec::new(),
        retry_counts: HashMap::new(),
        step_run_counts: HashMap::new(),
        current_step_id: spec.start_step_id.clone(),
        terminal: None,
        reason: None,
        resumable: false,
        updated_at: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    };
    let init_text = serde_json::to_string_pretty(&init_snap).map_err(|e| e.to_string())?;
    atomic_write(&state_file, &init_text)?;

    let exe = std::env::current_exe().map_err(|e| format!("Failed locating current binary: {e}"))?;
    let mut child_cmd = Command::new(exe);
    child_cmd
        .args(["run", "--worker", &run_dir.to_string_lossy()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            child_cmd.pre_exec(|| {
                libc::setsid();
                Ok(())
            });
        }
    }

    let child = child_cmd
        .spawn()
        .map_err(|e| format!("Failed spawning detached worker: {e}"))?;
    let _ = atomic_write(&run_dir.join("pid"), &child.id().to_string());

    Ok(json!({
        "ok": true,
        "runId": spec.run_id,
        "pid": child.id(),
        "runDir": run_dir.to_string_lossy(),
        "stateFile": state_file.to_string_lossy(),
        "eventsFile": events_file.to_string_lossy(),
        "cmdDir": cmd_dir.to_string_lossy(),
    }))
}

fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        unsafe { libc::kill(pid as i32, 0) == 0 }
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        true
    }
}

/// Find the most recently updated detached run in `<cwd>/.agenticWorkflows/.runs/` that is still
/// running or waiting for human input and whose worker PID is alive.
pub fn find_latest_active_detached_run(cwd: &Path, workflow_id: Option<&str>) -> Option<Value> {
    let runs_dir = runs_dir_for_cwd(cwd);
    let entries = std::fs::read_dir(&runs_dir).ok()?;
    let mut best: Option<(String, Value)> = None;

    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let state_file = dir.join("state.json");
        let Ok(raw) = std::fs::read_to_string(&state_file) else {
            continue;
        };
        let Ok(snap) = serde_json::from_str::<DetachedStateSnapshot>(&raw) else {
            continue;
        };
        if !matches!(snap.status.as_str(), "running" | "waiting_human") {
            continue;
        }
        if let Some(wf) = workflow_id.filter(|s| !s.trim().is_empty()) {
            if snap.workflow_id != wf {
                continue;
            }
        }
        let pid_opt = std::fs::read_to_string(dir.join("pid"))
            .ok()
            .and_then(|s| s.trim().parse::<u32>().ok());
        if let Some(pid) = pid_opt {
            if !is_pid_alive(pid) {
                continue;
            }
        }
        let key = snap.updated_at.clone();
        let candidate = json!({
            "runId": snap.run_id,
            "workflowId": snap.workflow_id,
            "filePath": snap.file_path,
            "mode": snap.mode,
            "status": snap.status,
            "pid": pid_opt,
            "stateFile": state_file.to_string_lossy(),
            "snapshot": serde_json::to_value(&snap).unwrap_or(Value::Null),
        });
        let replace = match &best {
            None => true,
            Some((prev_ts, _)) => key > *prev_ts,
        };
        if replace {
            best = Some((key, candidate));
        }
    }

    best.map(|(_, v)| v)
}

pub fn write_detached_command(cwd: &Path, run_id: &str, payload: &Value) -> Result<Value, String> {
    let cmd_dir = runs_dir_for_cwd(cwd).join(run_id).join("cmd");
    if !cmd_dir.is_dir() {
        return Err(format!("Run command directory not found: {}", cmd_dir.display()));
    }
    let cmd_id = make_run_id("cmd");
    let target = cmd_dir.join(format!("{cmd_id}.json"));
    let text = serde_json::to_string(payload).map_err(|e| e.to_string())?;
    atomic_write(&target, &text)?;
    Ok(json!({ "ok": true, "runId": run_id, "commandFile": target.to_string_lossy() }))
}

struct DetachedCallbacks {
    state_file: PathBuf,
    events_file: PathBuf,
    cwd: PathBuf,
    state: Mutex<DetachedStateSnapshot>,
    human_waiters: Mutex<HashMap<String, oneshot::Sender<HumanGateDecision>>>,
    esc_waiters: Mutex<HashMap<String, oneshot::Sender<EscalationDecision>>>,
}

impl DetachedCallbacks {
    fn flush_locked(&self, snap: &DetachedStateSnapshot, cp_status: Option<&str>) {
        if let Ok(txt) = serde_json::to_string(snap) {
            let _ = atomic_write(&self.state_file, &txt);
        }
        if let Some(cs) = cp_status {
            let cp: CanonicalCheckpoint = create_checkpoint_payload(&json!({
                "runId": snap.run_id,
                "workflowId": snap.workflow_id,
                "filePath": snap.file_path,
                "mode": snap.mode,
                "status": cs,
                "varValues": Map::new(),
                "stepStatus": snap.step_status,
                "stepAgents": snap.step_terminals,
                "stepEscalation": snap.step_escalation,
                "completedSteps": snap.completed_steps,
                "stepRunCounts": snap.step_run_counts,
                "retryCounts": snap.retry_counts,
                "currentStepId": snap.current_step_id,
            }));
            let _ = save_checkpoint(&self.cwd, &cp);
        }
    }

    fn append_event(&self, ev: &RuntimeEvent) {
        if let Ok(line) = serde_json::to_string(ev) {
            if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&self.events_file) {
                let _ = writeln!(f, "{line}");
            }
        }
    }
}

#[async_trait]
impl RunnerCallbacks for DetachedCallbacks {
    async fn on_event(&self, event: RuntimeEvent, track_on_card: bool, _parent_run_id: Option<&str>) {
        self.append_event(&event);
        let mut st = self.state.lock().unwrap();
        st.updated_at = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let sid = event.step_id.as_deref().unwrap_or("");
        let mut cp_status: Option<&str> = None;

        match event.event_type.as_str() {
            "step.started" if track_on_card && !sid.is_empty() => {
                st.step_status.insert(sid.to_string(), Value::String("running".to_string()));
                st.current_step_id = Some(sid.to_string());
                let prev = st.step_run_counts.get(sid).copied().unwrap_or(0);
                st.step_run_counts.insert(sid.to_string(), prev + 1);
                cp_status = Some("running");
            }
            "step.log" => {
                if let Some(p) = &event.payload {
                    let msg = p.get("message").and_then(|v| v.as_str()).unwrap_or("");
                    let lvl = p.get("level").and_then(|v| v.as_str()).unwrap_or("info");
                    if !msg.is_empty() {
                        st.logs.push(json!({
                            "ts": event.timestamp,
                            "stepId": event.step_id,
                            "level": lvl,
                            "message": msg,
                        }));
                        if st.logs.len() > 400 {
                            let drop_n = st.logs.len() - 400;
                            st.logs.drain(0..drop_n);
                        }
                    }
                }
            }
            "step.passed" if track_on_card && !sid.is_empty() => {
                st.step_status.insert(sid.to_string(), Value::String("passed".to_string()));
                st.human_prompts.remove(sid);
                if !st.completed_steps.iter().any(|x| x == sid) {
                    st.completed_steps.push(sid.to_string());
                }
                cp_status = Some("running");
            }
            "step.failed" if track_on_card && !sid.is_empty() => {
                st.step_status.insert(sid.to_string(), Value::String("failed".to_string()));
                st.human_prompts.remove(sid);
                cp_status = Some("running");
            }
            "gate.waiting_human" if track_on_card && !sid.is_empty() => {
                st.step_status.insert(sid.to_string(), Value::String("waiting_human".to_string()));
                st.status = "waiting_human".to_string();
                st.current_step_id = Some(sid.to_string());
                if let Some(p) = &event.payload {
                    st.human_prompts.insert(sid.to_string(), p.clone());
                }
                cp_status = Some("paused");
            }
            "gate.human_resolved" if track_on_card && !sid.is_empty() => {
                st.human_prompts.remove(sid);
                if st.human_prompts.is_empty() && st.status == "waiting_human" {
                    st.status = "running".to_string();
                    st.step_status.insert(sid.to_string(), Value::String("running".to_string()));
                }
                cp_status = Some("running");
            }
            "loop.retrying" if track_on_card => {
                if let Some(p) = &event.payload {
                    let from = p.get("from").and_then(|v| v.as_str()).unwrap_or("");
                    let to = p.get("to").and_then(|v| v.as_str()).unwrap_or("");
                    let att = p.get("attempt").and_then(|v| v.as_u64()).unwrap_or(1) as usize;
                    if !from.is_empty() && !to.is_empty() {
                        st.retry_counts.insert(format!("{from}->{to}"), att);
                    }
                }
                cp_status = Some("running");
            }
            "run.completed" => {
                st.status = "completed".to_string();
                st.terminal = Some("END".to_string());
                settle_active_step_statuses(&mut st.step_status, "idle");
                st.human_prompts.clear();
                st.resumable = false;
                cp_status = Some("completed");
            }
            "run.aborted" => {
                let reason = event
                    .payload
                    .as_ref()
                    .and_then(|p| p.get("reason"))
                    .and_then(|v| v.as_str())
                    .map(String::from);
                st.status = "aborted".to_string();
                st.terminal = Some("ABORT".to_string());
                st.reason = reason;
                settle_active_step_statuses(&mut st.step_status, "idle");
                st.human_prompts.clear();
                st.resumable = !st.completed_steps.is_empty();
                cp_status = Some(if st.resumable { "paused" } else { "failed" });
            }
            "run.failed" => {
                let term = event
                    .payload
                    .as_ref()
                    .and_then(|p| p.get("terminal"))
                    .and_then(|v| v.as_str())
                    .map(String::from);
                let reason = event
                    .payload
                    .as_ref()
                    .and_then(|p| p.get("reason"))
                    .and_then(|v| v.as_str())
                    .map(String::from);
                st.status = "failed".to_string();
                st.terminal = term;
                st.reason = reason;
                settle_active_step_statuses(&mut st.step_status, "idle");
                st.human_prompts.clear();
                st.resumable = !st.completed_steps.is_empty();
                cp_status = Some(if st.resumable { "paused" } else { "failed" });
            }
            _ => {}
        }

        self.flush_locked(&st, cp_status);
    }

    async fn on_terminal_attached(&self, info: TerminalAttachedEvent) {
        let mut st = self.state.lock().unwrap();
        let entry = st
            .step_terminals
            .entry(info.step_id.clone())
            .or_insert_with(|| json!({ "tabs": [] }));
        if let Some(tabs) = entry.get_mut("tabs").and_then(|v| v.as_array_mut()) {
            tabs.push(json!({
                "address": info.address,
                "name": info.name,
                "runtime": info.runtime,
                "model": info.model,
                "label": info.label,
                "tabTitle": info.tab_title,
                "isJudge": info.is_judge,
                "forEachIndex": info.for_each_index,
            }));
        }
        if !info.is_judge {
            if let Some(obj) = entry.as_object_mut() {
                obj.insert("address".to_string(), Value::String(info.address));
                obj.insert("name".to_string(), Value::String(info.name));
                obj.insert("runtime".to_string(), Value::String(info.runtime));
            }
        }
        st.updated_at = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        self.flush_locked(&st, None);
    }

    async fn on_agent_status(&self, step_id: &str, status: &str, message: Option<&str>) {
        let mut st = self.state.lock().unwrap();
        st.step_status.insert(step_id.to_string(), Value::String(status.to_string()));
        if let Some(msg) = message {
            st.logs.push(json!({
                "ts": Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                "stepId": step_id,
                "level": if status == "blocked" { "warn" } else { "info" },
                "message": msg,
            }));
        }
        st.updated_at = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        self.flush_locked(&st, None);
    }

    async fn on_step_escalation(&self, step_id: &str, info: StepEscalationInfo) {
        let mut st = self.state.lock().unwrap();
        st.step_escalation.insert(
            step_id.to_string(),
            serde_json::to_value(info).unwrap_or(Value::Null),
        );
        self.flush_locked(&st, None);
    }

    async fn on_reset_downstream(&self, _target_id: &str, downstream: &HashSet<String>) {
        let mut st = self.state.lock().unwrap();
        for sid in downstream {
            st.step_status.insert(sid.clone(), Value::String("idle".to_string()));
            st.human_prompts.remove(sid);
        }
        st.completed_steps.retain(|s| !downstream.contains(s));
        self.flush_locked(&st, None);
    }

    async fn wait_human_gate(&self, req: HumanGateRequest) -> Option<HumanGateDecision> {
        let (tx, rx) = oneshot::channel();
        self.human_waiters.lock().unwrap().insert(req.step_id, tx);
        rx.await.ok()
    }

    async fn wait_human_escalation(
        &self,
        req: EscalationPromptRequest,
    ) -> Option<EscalationDecision> {
        {
            let mut st = self.state.lock().unwrap();
            st.status = "waiting_human".to_string();
            st.step_status.insert(req.step_id.clone(), Value::String("waiting_human".to_string()));
            st.human_prompts.insert(
                req.step_id.clone(),
                json!({
                    "gateId": "human_escalation",
                    "isEscalation": true,
                    "fromStepId": req.from_step_id,
                    "message": req.message,
                }),
            );
            self.flush_locked(&st, Some("paused"));
        }
        let (tx, rx) = oneshot::channel();
        self.esc_waiters.lock().unwrap().insert(req.step_id, tx);
        rx.await.ok()
    }
}

pub async fn run_detached_worker(run_dir: &Path) -> Result<(), String> {
    let spec_raw = std::fs::read_to_string(run_dir.join("spec.json"))
        .map_err(|e| format!("Failed reading detached spec: {e}"))?;
    let spec: DetachedRunSpec = serde_json::from_str(&spec_raw).map_err(|e| e.to_string())?;
    let cwd = PathBuf::from(&spec.cwd);
    let state_file = run_dir.join("state.json");
    let events_file = run_dir.join("events.ndjson");
    let cmd_dir = run_dir.join("cmd");

    let mut start_step_id = spec.start_step_id.clone();
    let mut initial_completed = Vec::new();
    let mut initial_retries = HashMap::new();
    let mut initial_runs = HashMap::new();
    let mut init_step_status = Map::new();
    let mut init_step_terminals = Map::new();
    let mut init_step_escalation = Map::new();

    if let Some(steps) = spec.doc.get("steps").and_then(|v| v.as_array()) {
        for s in steps {
            if let Some(sid) = s.get("id").and_then(|v| v.as_str()) {
                init_step_status.insert(sid.to_string(), Value::String("idle".to_string()));
            }
        }
    }

    let wf_id = spec
        .doc
        .pointer("/metadata/id")
        .and_then(|v| v.as_str())
        .unwrap_or("workflow")
        .to_string();

    if spec.resume {
        if let Some(cp) = load_checkpoint(&cwd, Some(&wf_id)) {
            if start_step_id.is_none() {
                start_step_id = resolve_resume_start_step(&spec.doc, &cp);
            }
            initial_completed = cp.completed_steps.clone();
            initial_retries = cp.retry_counts.clone();
            initial_runs = cp.step_run_counts.clone();
            init_step_status = cp.step_status.clone();
            init_step_terminals = cp.step_agents.clone();
            init_step_escalation = cp.step_escalation.clone();
        }
    } else if let Some(ref sid) = start_step_id {
        if let Some(prev_cp) = load_checkpoint(&cwd, Some(&wf_id)) {
            let prev_json = serde_json::to_value(&prev_cp).unwrap_or(Value::Null);
            let seed = build_rerun_seed_state(&spec.doc, Some(sid), Some(&prev_json));
            if seed.is_partial_rerun {
                initial_completed = seed.completed_steps;
                initial_retries = seed.retry_counts;
                initial_runs = seed.step_run_counts;
                init_step_status = seed.step_status;
                init_step_terminals = seed.step_agents;
                init_step_escalation = seed.step_escalation;
            }
        }
    }

    let executor: Arc<dyn StepExecutor> = if spec.executor == "hc" {
        Arc::new(HcStepExecutor::new())
    } else {
        Arc::new(CliStepExecutor)
    };
    let is_aborted = Arc::new(AtomicBool::new(false));
    let cbs = Arc::new(DetachedCallbacks {
        state_file,
        events_file,
        cwd: cwd.clone(),
        state: Mutex::new(DetachedStateSnapshot {
            run_id: spec.run_id.clone(),
            workflow_id: wf_id,
            file_path: spec.file_path.clone(),
            mode: spec.mode.clone(),
            status: "running".to_string(),
            step_status: init_step_status,
            step_terminals: init_step_terminals,
            step_escalation: init_step_escalation,
            human_prompts: Map::new(),
            logs: Vec::new(),
            completed_steps: initial_completed.clone(),
            retry_counts: initial_retries.clone(),
            step_run_counts: initial_runs.clone(),
            current_step_id: start_step_id.clone(),
            terminal: None,
            reason: None,
            resumable: false,
            updated_at: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        }),
        human_waiters: Mutex::new(HashMap::new()),
        esc_waiters: Mutex::new(HashMap::new()),
    });

    // Spawn command watcher
    let watch_stop = Arc::new(AtomicBool::new(false));
    let watch_stop_c = Arc::clone(&watch_stop);
    let aborted_c = Arc::clone(&is_aborted);
    let cbs_c = Arc::clone(&cbs);
    let exec_c = Arc::clone(&executor);
    let watcher = tokio::spawn(async move {
        while !watch_stop_c.load(Ordering::SeqCst) {
            if let Ok(rd) = std::fs::read_dir(&cmd_dir) {
                let mut files: Vec<PathBuf> = rd
                    .filter_map(|e| e.ok())
                    .map(|e| e.path())
                    .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("json"))
                    .collect();
                files.sort();
                for f in files {
                    if let Ok(raw) = std::fs::read_to_string(&f) {
                        let _ = std::fs::remove_file(&f);
                        if let Ok(cmd) = serde_json::from_str::<Value>(&raw) {
                            let action = cmd.get("action").and_then(|v| v.as_str()).unwrap_or("");
                            let sid = cmd.get("stepId").and_then(|v| v.as_str()).unwrap_or("");
                            let comment = cmd.get("comment").and_then(|v| v.as_str()).unwrap_or("").to_string();
                            match action {
                                "abort" => {
                                    aborted_c.store(true, Ordering::SeqCst);
                                    let keys: Vec<String> = cbs_c.human_waiters.lock().unwrap().keys().cloned().collect();
                                    for k in keys {
                                        if let Some(tx) = cbs_c.human_waiters.lock().unwrap().remove(&k) {
                                            let _ = tx.send(HumanGateDecision {
                                                decision: "abort".to_string(),
                                                outcome: Some("abort".to_string()),
                                                comment: "Aborted by user".to_string(),
                                            });
                                        }
                                    }
                                    let ekeys: Vec<String> = cbs_c.esc_waiters.lock().unwrap().keys().cloned().collect();
                                    for k in ekeys {
                                        if let Some(tx) = cbs_c.esc_waiters.lock().unwrap().remove(&k) {
                                            let _ = tx.send(EscalationDecision::Abort {
                                                reason: "Aborted by user".to_string(),
                                            });
                                        }
                                    }
                                    exec_c.cancel_all().await;
                                }
                                "decision" => {
                                    let decision = cmd.get("decision").and_then(|v| v.as_str()).unwrap_or("approve").to_string();
                                    if let Some(tx) = cbs_c.human_waiters.lock().unwrap().remove(sid) {
                                        let _ = tx.send(HumanGateDecision {
                                            decision,
                                            outcome: None,
                                            comment,
                                        });
                                    }
                                }
                                "escalate" => {
                                    let esc_act = cmd.get("escalateAction").and_then(|v| v.as_str()).unwrap_or("continue");
                                    if let Some(tx) = cbs_c.esc_waiters.lock().unwrap().remove(sid) {
                                        let _ = cbs_c.state.lock().unwrap().human_prompts.remove(sid);
                                        if esc_act == "continue" || esc_act == "retry" {
                                            let _ = tx.send(EscalationDecision::Retry { comment });
                                        } else {
                                            let _ = tx.send(EscalationDecision::Abort {
                                                reason: if comment.is_empty() { "Aborted at escalation".to_string() } else { comment },
                                            });
                                        }
                                    }
                                }
                                "resolve-terminal" => {
                                    let addr = cmd.get("terminal").and_then(|v| v.as_str());
                                    let passed = cmd.get("outcome").and_then(|v| v.as_str()) != Some("failed");
                                    exec_c.resolve_terminal(sid, addr, passed).await;
                                }
                                _ => {}
                            }
                        }
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
    });

    let opts = WorkflowRunOptions {
        run_id: spec.run_id.clone(),
        mode: spec.mode.clone(),
        runtime_id: spec.runtime_id.clone(),
        cwd: Some(spec.cwd.clone()),
        base_dir: spec
            .file_path
            .as_deref()
            .and_then(|p| Path::new(p).parent())
            .map(|p| p.to_string_lossy().to_string()),
        repo_root: Some(spec.cwd.clone()),
        variables: spec.variables.clone(),
        payload: spec.payload.clone(),
        start_step_id,
        initial_completed_steps: initial_completed,
        initial_retry_counts: initial_retries,
        initial_step_run_counts: initial_runs,
        auto_approve_human_in_dry_run: false,
        executor_catalog_override: None,
        depth: 0,
        track_on_card: true,
        parent_run_id: None,
    };

    let _ = execute_workflow(spec.doc, opts, executor, cbs, is_aborted).await;
    watch_stop.store(true, Ordering::SeqCst);
    let _ = watcher.await;
    Ok(())
}
