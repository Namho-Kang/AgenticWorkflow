use crate::engine::checkpoint::{
    build_rerun_seed_state, create_checkpoint_payload, load_checkpoint, resolve_resume_start_step,
    save_checkpoint, CanonicalCheckpoint,
};
use crate::engine::cron::{format_minute_bucket, matches_cron};
use crate::engine::edges::settle_active_step_statuses;
use crate::engine::executors::{
    AgentExecRequest, AgentExecResult, StepExecutor, StepExecutorCallbacks,
};
use crate::engine::runner::{
    execute_workflow, make_run_id, EscalationDecision, EscalationPromptRequest,
    HumanGateDecision, HumanGateRequest, RunnerCallbacks, RuntimeEvent, StepEscalationInfo,
    WorkflowRunOptions,
};
use crate::env_detect::{probe_kiro_live_cached, scan_all_runtime_agents, scan_workspace_lists};
use crate::installer::install_workflow_to_target;
use crate::triggers::{discover_triggerable_workflows, normalize_webhook_path};
use crate::yaml_doc::{
    atomic_write, discover_workflows, expand_user_path, normalize_workflow_doc,
    parse_yaml_to_json, slugify_workflow_id, stringify_yaml, validate_workflow_doc,
};
use async_trait::async_trait;
use axum::body::Bytes;
use axum::extract::State as AxumState;
use axum::http::{Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};

const MAX_LOGS: usize = 400;

#[derive(Debug, Clone)]
struct TrackedWorkspace {
    workspace_key: String,
    workspace_id: Option<String>,
    cwd: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaseoRunSnapshot {
    pub run_id: String,
    pub workflow_id: String,
    pub file_path: Option<String>,
    pub mode: String,   // "dry-run" | "live"
    pub status: String, // "idle" | "running" | "waiting_human" | "completed" | "failed" | "aborted"
    pub selected_provider: Option<String>,
    pub step_status: Map<String, Value>,
    pub step_agents: Map<String, Value>,
    pub step_escalation: Map<String, Value>,
    pub human_prompts: Map<String, Value>,
    pub logs: Vec<Value>,
    pub var_values: Map<String, Value>,
    pub resumable: bool,
    pub updated_at: String,
}

struct WorkspaceRunControl {
    run_id: String,
    workspace_key: String,
    workspace_id: Option<String>,
    workspace_cwd: PathBuf,
    aborted: Arc<AtomicBool>,
    snapshot: Mutex<PaseoRunSnapshot>,
    human_waiters: Mutex<HashMap<String, oneshot::Sender<HumanGateDecision>>>,
    esc_waiters: Mutex<HashMap<String, oneshot::Sender<EscalationDecision>>>,
    active_calls: Mutex<HashMap<String, String>>, // callId -> stepId
    checkpoint_cp_cache: Mutex<CanonicalCheckpoint>,
}

pub struct BridgeState {
    out_tx: mpsc::UnboundedSender<String>,
    out_seq: AtomicUsize,
    pending_outbound: Mutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>,
    tracked_workspaces: Mutex<HashMap<String, TrackedWorkspace>>,
    auto_schedule_enabled: Mutex<HashMap<String, bool>>,
    active_runs: Mutex<HashMap<String, Arc<WorkspaceRunControl>>>,
    last_snapshots: Mutex<HashMap<String, PaseoRunSnapshot>>,
    webhook_base_url: Mutex<Option<String>>,
}

impl BridgeState {
    fn new(out_tx: mpsc::UnboundedSender<String>) -> Arc<Self> {
        Arc::new(Self {
            out_tx,
            out_seq: AtomicUsize::new(1),
            pending_outbound: Mutex::new(HashMap::new()),
            tracked_workspaces: Mutex::new(HashMap::new()),
            auto_schedule_enabled: Mutex::new(HashMap::new()),
            active_runs: Mutex::new(HashMap::new()),
            last_snapshots: Mutex::new(HashMap::new()),
            webhook_base_url: Mutex::new(None),
        })
    }

    fn send_raw(&self, msg: &Value) {
        if let Ok(line) = serde_json::to_string(msg) {
            let _ = self.out_tx.send(line);
        }
    }

    fn send_notification(&self, method: &str, params: Value) {
        self.send_raw(&json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        }));
    }

    fn emit_snapshot(&self, workspace_key: &str, snap: PaseoRunSnapshot) {
        self.last_snapshots
            .lock()
            .unwrap()
            .insert(workspace_key.to_string(), snap.clone());
        self.send_notification(
            "run.snapshot",
            json!({
                "workspaceKey": workspace_key,
                "snapshot": snap,
            }),
        );
    }

    async fn reverse_rpc(&self, method: &str, params: Value, timeout: Option<Duration>) -> Result<Value, String> {
        let id = format!("awf_{}", self.out_seq.fetch_add(1, Ordering::SeqCst));
        let (tx, rx) = oneshot::channel();
        self.pending_outbound
            .lock()
            .unwrap()
            .insert(id.clone(), tx);
        self.send_raw(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        }));
        match timeout {
            Some(limit) => match tokio::time::timeout(limit, rx).await {
                Ok(Ok(res)) => res,
                Ok(Err(_)) => Err("Reverse RPC channel closed".to_string()),
                Err(_) => {
                    self.pending_outbound.lock().unwrap().remove(&id);
                    Err(format!("Reverse RPC \"{method}\" timed out"))
                }
            },
            None => match rx.await {
                Ok(res) => res,
                Err(_) => Err("Reverse RPC channel closed".to_string()),
            },
        }
    }

    fn track_workspace(&self, ws_key: &str, ws_id: Option<&str>, cwd: &Path) {
        let canon = std::fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
        let mut map = self.tracked_workspaces.lock().unwrap();
        map.insert(
            ws_key.to_string(),
            TrackedWorkspace {
                workspace_key: ws_key.to_string(),
                workspace_id: ws_id.map(String::from),
                cwd: canon,
            },
        );
    }

    fn is_auto_schedule_enabled(&self, ws_key: &str, cwd: Option<&Path>) -> bool {
        let map = self.auto_schedule_enabled.lock().unwrap();
        if let Some(&v) = map.get(ws_key) {
            return v;
        }
        if let Some(c) = cwd {
            let cs = std::fs::canonicalize(c).unwrap_or_else(|_| c.to_path_buf());
            let ws_map = self.tracked_workspaces.lock().unwrap();
            for (k, tw) in ws_map.iter() {
                if tw.cwd == cs {
                    if let Some(&v) = map.get(k) {
                        return v;
                    }
                }
            }
        }
        false
    }
}

struct PaseoBridgeExecutor {
    bridge: Arc<BridgeState>,
    ctrl: Arc<WorkspaceRunControl>,
}

#[async_trait]
impl StepExecutor for PaseoBridgeExecutor {
    fn uses_headless_direct(&self) -> bool {
        false
    }

    async fn execute_agent(
        &self,
        req: AgentExecRequest,
        is_aborted: Arc<AtomicBool>,
        _cb: Arc<dyn StepExecutorCallbacks>,
    ) -> AgentExecResult {
        if is_aborted.load(Ordering::SeqCst) {
            return AgentExecResult {
                ok: false,
                error: Some("Aborted".to_string()),
                ..Default::default()
            };
        }

        let call_id = req.call_id.clone();
        self.ctrl
            .active_calls
            .lock()
            .unwrap()
            .insert(call_id.clone(), req.step_id.clone());

        let effort_opt = req
            .step
            .pointer("/executor/effort")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty() && !matches!(*s, "orchestrator" | "auto"));
        let model_opt = req
            .step
            .pointer("/executor/model")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty() && !matches!(*s, "orchestrator" | "auto" | "default"));

        let payload = json!({
            "callId": call_id,
            "runId": req.run_id,
            "workspaceKey": self.ctrl.workspace_key,
            "workspaceId": self.ctrl.workspace_id,
            "workingDir": req.cwd,
            "stepId": req.step_id,
            "kind": req.kind,
            "recordOnStepCard": req.record_on_step_card,
            "title": req.title,
            "prompt": req.prompt,
            "provider": req.runtime_id,
            "model": model_opt,
            "effort": effort_opt,
            "timeoutSec": req.timeout_sec,
            "labels": {
                "awf_workflow": req.workflow_id,
                "awf_step": req.step_id,
                "awf_run": req.run_id,
            },
            "metadata": req.metadata,
        });

        let wait_timeout = if req.timeout_sec > 0 {
            Some(Duration::from_secs(req.timeout_sec + 30))
        } else {
            None
        };
        let rpc_res = self
            .bridge
            .reverse_rpc("executor.run_agent", payload, wait_timeout)
            .await;

        self.ctrl.active_calls.lock().unwrap().remove(&call_id);

        match rpc_res {
            Ok(v) => {
                let canceled_by_user = v
                    .get("canceledByUser")
                    .and_then(|x| x.as_bool())
                    .unwrap_or(false);
                if canceled_by_user {
                    is_aborted.store(true, Ordering::SeqCst);
                }
                AgentExecResult {
                    ok: v.get("ok").and_then(|x| x.as_bool()).unwrap_or(false),
                    output_text: v
                        .get("outputText")
                        .and_then(|x| x.as_str())
                        .unwrap_or("")
                        .to_string(),
                    stderr: String::new(),
                    error: v
                        .get("error")
                        .and_then(|x| x.as_str())
                        .map(String::from),
                    terminal_address: v
                        .get("agentId")
                        .and_then(|x| x.as_str())
                        .map(String::from),
                    manual_override: v
                        .get("manualOverride")
                        .and_then(|x| x.as_bool())
                        .unwrap_or(false),
                    canceled_by_user,
                }
            }
            Err(e) => AgentExecResult {
                ok: false,
                error: Some(e),
                ..Default::default()
            },
        }
    }

    async fn cancel_all(&self) {
        let call_ids: Vec<String> = self
            .ctrl
            .active_calls
            .lock()
            .unwrap()
            .keys()
            .cloned()
            .collect();
        for cid in call_ids {
            self.bridge.send_notification(
                "executor.cancel_call",
                json!({ "callId": cid, "reason": "Aborted by user" }),
            );
        }
    }
}

struct PaseoRunnerCallbacks {
    bridge: Arc<BridgeState>,
    ctrl: Arc<WorkspaceRunControl>,
}

impl PaseoRunnerCallbacks {
    fn map_log_level(lvl: &str) -> &'static str {
        match lvl {
            "ok" | "success" => "success",
            "warn" => "warn",
            "error" => "error",
            _ => "info",
        }
    }

    fn persist_and_emit(&self, snap: &PaseoRunSnapshot, save_cp: bool) {
        if save_cp {
            let mut cp = self.ctrl.checkpoint_cp_cache.lock().unwrap();
            cp.status = match snap.status.as_str() {
                "completed" => "completed".to_string(),
                "waiting_human" => "paused".to_string(),
                "aborted" | "failed" => {
                    if cp.completed_steps.is_empty() {
                        "failed".to_string()
                    } else {
                        "paused".to_string()
                    }
                }
                _ => "running".to_string(),
            };
            cp.step_status = snap.step_status.clone();
            cp.step_agents = snap.step_agents.clone();
            cp.step_escalation = snap.step_escalation.clone();
            cp.updated_at = snap.updated_at.clone();
            let _ = save_checkpoint(&self.ctrl.workspace_cwd, &cp);
        }
        self.bridge
            .emit_snapshot(&self.ctrl.workspace_key, snap.clone());
    }
}

#[async_trait]
impl RunnerCallbacks for PaseoRunnerCallbacks {
    async fn on_event(&self, event: RuntimeEvent, track_on_card: bool, _parent_run_id: Option<&str>) {
        let mut save_cp = false;
        let snap_clone = {
            let mut snap = self.ctrl.snapshot.lock().unwrap();
            snap.updated_at = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            let sid = event.step_id.as_deref().unwrap_or("");

            match event.event_type.as_str() {
                "run.started" => {
                    snap.status = "running".to_string();
                    save_cp = true;
                }
                "step.started" if track_on_card && !sid.is_empty() => {
                    snap.step_status
                        .insert(sid.to_string(), Value::String("running".to_string()));
                    let mut cp = self.ctrl.checkpoint_cp_cache.lock().unwrap();
                    cp.current_step_id = Some(sid.to_string());
                    let prev = cp.step_run_counts.get(sid).copied().unwrap_or(0);
                    cp.step_run_counts.insert(sid.to_string(), prev + 1);
                    save_cp = true;
                }
                "step.log" => {
                    if let Some(p) = &event.payload {
                        let msg = p.get("message").and_then(|v| v.as_str()).unwrap_or("");
                        let lvl = p.get("level").and_then(|v| v.as_str()).unwrap_or("info");
                        if !msg.is_empty() {
                            snap.logs.push(json!({
                                "ts": event.timestamp,
                                "stepId": event.step_id,
                                "msg": msg,
                                "level": Self::map_log_level(lvl),
                            }));
                            if snap.logs.len() > MAX_LOGS {
                                let drop_n = snap.logs.len() - MAX_LOGS;
                                snap.logs.drain(0..drop_n);
                            }
                        }
                    }
                }
                "step.passed" if track_on_card && !sid.is_empty() => {
                    snap.step_status
                        .insert(sid.to_string(), Value::String("passed".to_string()));
                    snap.human_prompts.remove(sid);
                    {
                        let mut cp = self.ctrl.checkpoint_cp_cache.lock().unwrap();
                        if !cp.completed_steps.iter().any(|x| x == sid) {
                            cp.completed_steps.push(sid.to_string());
                        }
                    }
                    save_cp = true;
                }
                "step.failed" if track_on_card && !sid.is_empty() => {
                    snap.step_status
                        .insert(sid.to_string(), Value::String("failed".to_string()));
                    snap.human_prompts.remove(sid);
                    save_cp = true;
                }
                "gate.waiting_human" if track_on_card && !sid.is_empty() => {
                    snap.status = "waiting_human".to_string();
                    snap.step_status
                        .insert(sid.to_string(), Value::String("waiting_human".to_string()));
                    if let Some(p) = &event.payload {
                        snap.human_prompts.insert(
                            sid.to_string(),
                            json!({
                                "gateId": p.get("gateId"),
                                "message": p.get("message").and_then(|v| v.as_str()).unwrap_or("Approve step?"),
                                "show": p.get("show").cloned().unwrap_or(json!([])),
                            }),
                        );
                    }
                    save_cp = true;
                }
                "gate.human_resolved" if track_on_card && !sid.is_empty() => {
                    snap.human_prompts.remove(sid);
                    if snap.human_prompts.is_empty() && snap.status == "waiting_human" {
                        snap.status = "running".to_string();
                    }
                    snap.step_status
                        .insert(sid.to_string(), Value::String("running".to_string()));
                    save_cp = true;
                }
                "loop.retrying" if track_on_card => {
                    if let Some(p) = &event.payload {
                        let from = p.get("from").and_then(|v| v.as_str()).unwrap_or("");
                        let to = p.get("to").and_then(|v| v.as_str()).unwrap_or("");
                        let att = p.get("attempt").and_then(|v| v.as_u64()).unwrap_or(1) as usize;
                        if !from.is_empty() && !to.is_empty() {
                            self.ctrl
                                .checkpoint_cp_cache
                                .lock()
                                .unwrap()
                                .retry_counts
                                .insert(format!("{from}->{to}"), att);
                            snap.logs.push(json!({
                                "ts": event.timestamp,
                                "stepId": from,
                                "msg": format!("Retrying {from} -> {to} (attempt {att})"),
                                "level": "warn",
                            }));
                        }
                    }
                    save_cp = true;
                }
                "run.completed" => {
                    snap.status = "completed".to_string();
                    snap.resumable = false;
                    settle_active_step_statuses(&mut snap.step_status, "idle");
                    snap.human_prompts.clear();
                    snap.logs.push(json!({
                        "ts": event.timestamp,
                        "stepId": Value::Null,
                        "msg": "Workflow reached END cleanly.",
                        "level": "success",
                    }));
                    save_cp = true;
                }
                "run.aborted" => {
                    snap.status = "aborted".to_string();
                    settle_active_step_statuses(&mut snap.step_status, "idle");
                    snap.human_prompts.clear();
                    let has_done = !self
                        .ctrl
                        .checkpoint_cp_cache
                        .lock()
                        .unwrap()
                        .completed_steps
                        .is_empty();
                    snap.resumable = has_done;
                    let reason = event
                        .payload
                        .as_ref()
                        .and_then(|p| p.get("reason"))
                        .and_then(|v| v.as_str())
                        .map(|s| s.trim())
                        .filter(|s| !s.is_empty());
                    let already_logged = snap
                        .logs
                        .last()
                        .and_then(|l| l.get("msg"))
                        .and_then(|v| v.as_str())
                        .map(|m| m.starts_with("Workflow stopped"))
                        .unwrap_or(false);
                    if !already_logged {
                        let msg = match reason {
                            Some(r) if !r.eq_ignore_ascii_case("aborted") => {
                                format!("Workflow stopped: {r}")
                            }
                            _ => "Workflow stopped.".to_string(),
                        };
                        snap.logs.push(json!({
                            "ts": event.timestamp,
                            "stepId": Value::Null,
                            "msg": msg,
                            "level": "warn",
                        }));
                    }
                    save_cp = true;
                }
                "run.failed" => {
                    snap.status = "failed".to_string();
                    settle_active_step_statuses(&mut snap.step_status, "idle");
                    snap.human_prompts.clear();
                    let has_done = !self
                        .ctrl
                        .checkpoint_cp_cache
                        .lock()
                        .unwrap()
                        .completed_steps
                        .is_empty();
                    snap.resumable = has_done;
                    if let Some(reason) = event
                        .payload
                        .as_ref()
                        .and_then(|p| p.get("reason"))
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                    {
                        snap.logs.push(json!({
                            "ts": event.timestamp,
                            "stepId": Value::Null,
                            "msg": format!("Workflow ended: {reason}"),
                            "level": "error",
                        }));
                    }
                    save_cp = true;
                }
                _ => {}
            }
            snap.clone()
        };

        self.persist_and_emit(&snap_clone, save_cp);
    }

    async fn on_step_escalation(&self, step_id: &str, info: StepEscalationInfo) {
        let snap_clone = {
            let mut snap = self.ctrl.snapshot.lock().unwrap();
            snap.step_escalation.insert(
                step_id.to_string(),
                serde_json::to_value(info).unwrap_or(Value::Null),
            );
            snap.updated_at = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            snap.clone()
        };
        self.persist_and_emit(&snap_clone, true);
    }

    async fn on_reset_downstream(&self, _target_id: &str, downstream: &HashSet<String>) {
        let snap_clone = {
            let mut snap = self.ctrl.snapshot.lock().unwrap();
            for sid in downstream {
                snap.step_status
                    .insert(sid.clone(), Value::String("idle".to_string()));
                snap.human_prompts.remove(sid);
            }
            self.ctrl
                .checkpoint_cp_cache
                .lock()
                .unwrap()
                .completed_steps
                .retain(|s| !downstream.contains(s));
            snap.updated_at = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            snap.clone()
        };
        self.persist_and_emit(&snap_clone, true);
    }

    async fn wait_human_gate(&self, req: HumanGateRequest) -> Option<HumanGateDecision> {
        let (tx, rx) = oneshot::channel();
        self.ctrl
            .human_waiters
            .lock()
            .unwrap()
            .insert(req.step_id, tx);
        rx.await.ok()
    }

    async fn wait_human_escalation(
        &self,
        req: EscalationPromptRequest,
    ) -> Option<EscalationDecision> {
        let snap_clone = {
            let mut snap = self.ctrl.snapshot.lock().unwrap();
            snap.status = "waiting_human".to_string();
            snap.step_status.insert(
                req.step_id.clone(),
                Value::String("waiting_human".to_string()),
            );
            snap.human_prompts.insert(
                req.step_id.clone(),
                json!({
                    "gateId": "human_escalation",
                    "message": req.message,
                    "show": [],
                }),
            );
            snap.updated_at = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            snap.clone()
        };
        self.persist_and_emit(&snap_clone, true);

        let (tx, rx) = oneshot::channel();
        self.ctrl.esc_waiters.lock().unwrap().insert(req.step_id, tx);
        rx.await.ok()
    }
}

fn abort_workspace_run_ctrl(bridge: &BridgeState, ctrl: &WorkspaceRunControl, reason: &str) {
    ctrl.aborted.store(true, Ordering::SeqCst);
    let h_keys: Vec<String> = ctrl.human_waiters.lock().unwrap().keys().cloned().collect();
    for k in h_keys {
        if let Some(tx) = ctrl.human_waiters.lock().unwrap().remove(&k) {
            let _ = tx.send(HumanGateDecision {
                decision: "abort".to_string(),
                outcome: Some("abort".to_string()),
                comment: reason.to_string(),
            });
        }
    }
    let e_keys: Vec<String> = ctrl.esc_waiters.lock().unwrap().keys().cloned().collect();
    for k in e_keys {
        if let Some(tx) = ctrl.esc_waiters.lock().unwrap().remove(&k) {
            let _ = tx.send(EscalationDecision::Abort {
                reason: reason.to_string(),
            });
        }
    }
    let call_ids: Vec<String> = ctrl.active_calls.lock().unwrap().keys().cloned().collect();
    for cid in call_ids {
        bridge.send_notification(
            "executor.cancel_call",
            json!({ "callId": cid, "reason": reason }),
        );
    }
}

async fn start_workspace_run(bridge: Arc<BridgeState>, params: Value) -> Result<Value, String> {
    let ws_key = params
        .get("workspaceKey")
        .and_then(|v| v.as_str())
        .unwrap_or("default")
        .to_string();
    let ws_id = params
        .get("workspaceId")
        .and_then(|v| v.as_str())
        .map(String::from);
    let ws_cwd = PathBuf::from(
        params
            .get("workspaceCwd")
            .or_else(|| params.get("cwd"))
            .and_then(|v| v.as_str())
            .unwrap_or("."),
    );
    let file_path = params
        .get("filePath")
        .and_then(|v| v.as_str())
        .map(String::from);
    let doc = params
        .get("doc")
        .cloned()
        .ok_or_else(|| "Missing doc in run.start".to_string())?;
    let mode = if params.get("mode").and_then(|v| v.as_str()) == Some("live") {
        "live".to_string()
    } else {
        "dry-run".to_string()
    };
    let provider = params
        .get("provider")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from);
    let mut providers_catalog = params.get("providersCatalog").cloned();
    if providers_catalog.is_none() && mode == "live" {
        if let Ok(resolved) = bridge
            .reverse_rpc(
                "executor.resolve_providers",
                json!({ "workspaceKey": ws_key, "cwd": ws_cwd.to_string_lossy() }),
                Duration::from_secs(10).into(),
            )
            .await
        {
            providers_catalog = Some(resolved);
        }
    }

    let var_values = params
        .get("varValues")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    let mut start_step_id = params
        .get("startStepId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from);
    let resume = params.get("resume").and_then(|v| v.as_bool()) == Some(true);
    let trigger_payload = params.get("triggerPayload").cloned();

    // Abort existing active controller for this workspace
    if let Some(prev) = bridge.active_runs.lock().unwrap().remove(&ws_key) {
        abort_workspace_run_ctrl(&bridge, &prev, "Superseded");
    }

    let wf_id = doc
        .pointer("/metadata/id")
        .and_then(|v| v.as_str())
        .unwrap_or("workflow")
        .to_string();

    let mut run_id = make_run_id("run");
    let mut initial_completed = Vec::new();
    let mut initial_retries = HashMap::new();
    let mut initial_runs = HashMap::new();
    let mut step_status = Map::new();
    let mut step_agents = Map::new();
    let mut step_escalation = Map::new();

    if let Some(steps) = doc.get("steps").and_then(|v| v.as_array()) {
        for s in steps {
            if let Some(sid) = s.get("id").and_then(|v| v.as_str()) {
                step_status.insert(sid.to_string(), Value::String("idle".to_string()));
            }
        }
    }

    let prev_snap_opt = bridge.last_snapshots.lock().unwrap().get(&ws_key).cloned();

    if resume {
        if let Some(cp) = load_checkpoint(&ws_cwd, Some(&wf_id)) {
            if !cp.run_id.is_empty() {
                run_id = cp.run_id.clone();
            }
            if start_step_id.is_none() {
                start_step_id = resolve_resume_start_step(&doc, &cp);
            }
            initial_completed = cp.completed_steps.clone();
            initial_retries = cp.retry_counts.clone();
            initial_runs = cp.step_run_counts.clone();
            step_status = cp.step_status.clone();
            for (k, v) in step_status.iter_mut() {
                let _ = k;
                if matches!(v.as_str(), Some("running" | "blocked")) {
                    *v = Value::String("idle".to_string());
                }
            }
            step_agents = cp.step_agents.clone();
            step_escalation = cp.step_escalation.clone();
        }
    } else if let Some(ref sid) = start_step_id {
        let prev_val = prev_snap_opt
            .as_ref()
            .filter(|ps| ps.workflow_id == wf_id || ps.file_path == file_path)
            .map(|ps| serde_json::to_value(ps).unwrap_or(Value::Null));
        if let Some(pv) = prev_val {
            let seed = build_rerun_seed_state(&doc, Some(sid), Some(&pv));
            if seed.is_partial_rerun {
                initial_completed = seed.completed_steps;
                initial_retries = seed.retry_counts;
                initial_runs = seed.step_run_counts;
                step_status = seed.step_status;
                step_agents = seed.step_agents;
                step_escalation = seed.step_escalation;
            }
        }
    }

    let now_ts = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let snapshot = PaseoRunSnapshot {
        run_id: run_id.clone(),
        workflow_id: wf_id.clone(),
        file_path: file_path.clone(),
        mode: mode.clone(),
        status: "running".to_string(),
        selected_provider: provider.clone(),
        step_status: step_status.clone(),
        step_agents: step_agents.clone(),
        step_escalation: step_escalation.clone(),
        human_prompts: Map::new(),
        logs: vec![json!({
            "ts": now_ts,
            "stepId": Value::Null,
            "msg": format!("Started \"{}\" ({mode})", doc.pointer("/metadata/name").and_then(|v| v.as_str()).unwrap_or(&wf_id)),
            "level": "info",
        })],
        var_values: var_values.clone(),
        resumable: false,
        updated_at: now_ts,
    };

    let init_cp = create_checkpoint_payload(&json!({
        "runId": run_id,
        "workflowId": wf_id,
        "filePath": file_path,
        "mode": mode,
        "status": "running",
        "selectedProvider": provider,
        "varValues": var_values,
        "stepStatus": step_status,
        "stepAgents": step_agents,
        "stepEscalation": step_escalation,
        "completedSteps": initial_completed,
        "stepRunCounts": initial_runs,
        "retryCounts": initial_retries,
        "currentStepId": start_step_id,
    }));

    let ctrl = Arc::new(WorkspaceRunControl {
        run_id: run_id.clone(),
        workspace_key: ws_key.clone(),
        workspace_id: ws_id,
        workspace_cwd: ws_cwd.clone(),
        aborted: Arc::new(AtomicBool::new(false)),
        snapshot: Mutex::new(snapshot.clone()),
        human_waiters: Mutex::new(HashMap::new()),
        esc_waiters: Mutex::new(HashMap::new()),
        active_calls: Mutex::new(HashMap::new()),
        checkpoint_cp_cache: Mutex::new(init_cp),
    });

    bridge
        .active_runs
        .lock()
        .unwrap()
        .insert(ws_key.clone(), Arc::clone(&ctrl));
    bridge.emit_snapshot(&ws_key, snapshot.clone());

    let executor = Arc::new(PaseoBridgeExecutor {
        bridge: Arc::clone(&bridge),
        ctrl: Arc::clone(&ctrl),
    });
    let cbs = Arc::new(PaseoRunnerCallbacks {
        bridge: Arc::clone(&bridge),
        ctrl: Arc::clone(&ctrl),
    });

    let opts = WorkflowRunOptions {
        run_id: run_id.clone(),
        mode,
        runtime_id: provider,
        cwd: Some(ws_cwd.to_string_lossy().to_string()),
        base_dir: file_path
            .as_deref()
            .and_then(|p| Path::new(p).parent())
            .map(|p| p.to_string_lossy().to_string()),
        repo_root: Some(ws_cwd.to_string_lossy().to_string()),
        variables: var_values,
        payload: trigger_payload,
        start_step_id,
        initial_completed_steps: initial_completed,
        initial_retry_counts: initial_retries,
        initial_step_run_counts: initial_runs,
        auto_approve_human_in_dry_run: false,
        executor_catalog_override: providers_catalog,
        depth: 0,
        track_on_card: true,
        parent_run_id: None,
    };

    let abort_flag = Arc::clone(&ctrl.aborted);
    let bridge_c = Arc::clone(&bridge);
    let ws_key_c = ws_key.clone();
    let run_id_c = run_id.clone();

    tokio::spawn(async move {
        let _ = execute_workflow(doc, opts, executor, cbs, abort_flag).await;
        let mut active = bridge_c.active_runs.lock().unwrap();
        if active.get(&ws_key_c).map(|c| c.run_id == run_id_c).unwrap_or(false) {
            active.remove(&ws_key_c);
        }
    });

    Ok(json!({ "runId": run_id, "snapshot": snapshot }))
}

fn format_diagnostics(diags: Vec<crate::yaml_doc::Diagnostic>) -> Value {
    json!(diags)
}

async fn handle_inbound_rpc(
    bridge: Arc<BridgeState>,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    match method {
        "workspace.register" => {
            let ws_key = params
                .get("workspaceKey")
                .and_then(|v| v.as_str())
                .unwrap_or("default");
            let ws_id = params.get("workspaceId").and_then(|v| v.as_str());
            let cwd = PathBuf::from(
                params
                    .get("cwd")
                    .or_else(|| params.get("workspaceCwd"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("."),
            );
            bridge.track_workspace(ws_key, ws_id, &cwd);
            Ok(json!({ "ok": true }))
        }
        "workflow.list" => {
            let cwd = PathBuf::from(
                params
                    .get("cwd")
                    .or_else(|| params.get("workspaceCwd"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("."),
            );
            if let Some(wk) = params.get("workspaceKey").and_then(|v| v.as_str()) {
                bridge.track_workspace(wk, params.get("workspaceId").and_then(|v| v.as_str()), &cwd);
            }
            let disc = discover_workflows(&cwd);
            let resumable = load_checkpoint(&cwd, None)
                .filter(|cp| cp.status != "completed")
                .map(|cp| {
                    json!({
                        "workflowId": cp.workflow_id,
                        "filePath": cp.file_path.unwrap_or_default(),
                        "runId": cp.run_id,
                        "updatedAt": cp.updated_at,
                    })
                });
            Ok(json!({
                "cwd": disc.cwd,
                "folder": disc.folder,
                "files": disc.files,
                "resumable": resumable,
            }))
        }
        "workflow.load" => {
            let fp = params
                .get("filePath")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing filePath".to_string())?;
            let path = PathBuf::from(fp);
            let yaml = std::fs::read_to_string(&path)
                .map_err(|e| format!("Failed reading {}: {e}", path.display()))?;
            let parsed = parse_yaml_to_json(&yaml)?;
            let doc = normalize_workflow_doc(parsed, path.parent());
            let registry = crate::spec::load_runtime_registry(None, path.parent())
                .unwrap_or_else(|_| json!({ "runtimes": {} }));
            let diags = validate_workflow_doc(&doc, None, &registry, None);
            Ok(json!({
                "filePath": path.to_string_lossy(),
                "yaml": yaml,
                "doc": doc,
                "diagnostics": format_diagnostics(diags),
            }))
        }
        "workflow.save" => {
            let cwd = PathBuf::from(
                params
                    .get("cwd")
                    .or_else(|| params.get("workspaceCwd"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("."),
            );
            let resolved_cwd = std::fs::canonicalize(&cwd).unwrap_or(cwd);
            let (yaml_out, doc_out) = if let Some(raw_yaml) =
                params.get("yaml").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty())
            {
                let parsed = parse_yaml_to_json(raw_yaml)?;
                let doc = normalize_workflow_doc(parsed, Some(&resolved_cwd));
                let y = if raw_yaml.ends_with('\n') {
                    raw_yaml.to_string()
                } else {
                    format!("{raw_yaml}\n")
                };
                (y, doc)
            } else if let Some(doc_val) = params.get("doc").cloned() {
                let doc = normalize_workflow_doc(doc_val, Some(&resolved_cwd));
                let y = stringify_yaml(&doc);
                (y, doc)
            } else {
                return Err("Missing yaml or doc".to_string());
            };

            let target_path = if let Some(fp) = params
                .get("filePath")
                .and_then(|v| v.as_str())
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
            {
                let p = expand_user_path(fp);
                if p.is_absolute() { p } else { resolved_cwd.join(p) }
            } else {
                let slug = slugify_workflow_id(
                    doc_out
                        .pointer("/metadata/id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("workflow"),
                );
                resolved_cwd
                    .join(".agenticWorkflows")
                    .join(format!("{slug}.yaml"))
            };

            atomic_write(&target_path, &yaml_out)?;
            let registry = crate::spec::load_runtime_registry(None, Some(&resolved_cwd))
                .unwrap_or_else(|_| json!({ "runtimes": {} }));
            let diags = validate_workflow_doc(&doc_out, None, &registry, None);
            let canon = std::fs::canonicalize(&target_path).unwrap_or(target_path);
            Ok(json!({
                "filePath": canon.to_string_lossy(),
                "yaml": yaml_out,
                "doc": doc_out,
                "diagnostics": format_diagnostics(diags),
            }))
        }
        "workflow.parse" => {
            let yaml = params
                .get("yaml")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            match parse_yaml_to_json(yaml) {
                Err(e) => Ok(json!({ "doc": Value::Null, "error": e, "diagnostics": [] })),
                Ok(val) if !val.is_object() => {
                    Ok(json!({
                        "doc": Value::Null,
                        "error": "YAML root must be a mapping object.",
                        "diagnostics": [],
                    }))
                }
                Ok(val) => {
                    let doc = normalize_workflow_doc(val, None);
                    let registry = crate::spec::load_runtime_registry(None, None)
                        .unwrap_or_else(|_| json!({ "runtimes": {} }));
                    let diags = validate_workflow_doc(&doc, None, &registry, None);
                    Ok(json!({
                        "doc": doc,
                        "diagnostics": format_diagnostics(diags),
                    }))
                }
            }
        }
        "workflow.stringify" => {
            let doc = params
                .get("doc")
                .ok_or_else(|| "Missing doc".to_string())?;
            Ok(json!({ "yaml": stringify_yaml(doc) }))
        }
        "workflow.install" => {
            let mut cwd = PathBuf::from(params.get("cwd").and_then(|v| v.as_str()).unwrap_or("."));
            let bname = cwd.file_name().and_then(|s| s.to_str()).unwrap_or("");
            if bname == ".agenticWorkflows" || bname == "local-workflows" {
                if let Some(p) = cwd.parent() {
                    cwd = p.to_path_buf();
                }
            }
            let rt_id = params
                .get("runtimeId")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("claude-code");
            let doc = params.get("doc");
            let yaml_owned = match params.get("yaml").and_then(|v| v.as_str()) {
                Some(y) if !y.trim().is_empty() => y.to_string(),
                _ => doc.map(stringify_yaml).unwrap_or_default(),
            };
            match install_workflow_to_target(doc, &yaml_owned, rt_id, &cwd, None) {
                Ok(res) => Ok(json!({
                    "ok": true,
                    "runtimeId": res.runtime_id,
                    "targetDir": res.target_dir,
                    "filesWritten": res.files_written,
                })),
                Err(e) => Ok(json!({
                    "ok": false,
                    "runtimeId": rt_id,
                    "targetDir": cwd.to_string_lossy(),
                    "filesWritten": [],
                    "error": e,
                })),
            }
        }
        "fs.list" => {
            let base_cwd = PathBuf::from(params.get("cwd").and_then(|v| v.as_str()).unwrap_or("."));
            let raw_path = params
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            Ok(crate::env_detect::list_directory_entries(raw_path, &base_cwd))
        }
        "variables.resolve" => {
            let base_cwd = PathBuf::from(params.get("cwd").and_then(|v| v.as_str()).unwrap_or("."));
            let raw_base = params
                .get("baseDir")
                .or_else(|| params.pointer("/doc/workspace/dir"))
                .and_then(|v| v.as_str())
                .map(|s| s.trim())
                .filter(|s| !s.is_empty());
            let base_dir = match raw_base {
                Some(raw) => {
                    let exp = expand_user_path(raw);
                    if exp.is_absolute() {
                        exp
                    } else {
                        base_cwd.join(exp)
                    }
                }
                None => base_cwd,
            };
            let sources_val = params
                .get("variableSources")
                .or_else(|| params.pointer("/doc/workspace/variableSources"))
                .or_else(|| params.pointer("/doc/workspace/variable_sources"))
                .cloned()
                .unwrap_or_else(|| json!({}));
            let resolved = crate::env_detect::resolve_variable_sources(&sources_val, &base_dir);
            Ok(json!({
                "ok": true,
                "baseDir": base_dir.to_string_lossy(),
                "options": resolved.options,
                "resolvedDirs": resolved.resolved_dirs,
            }))
        }
        "artifacts.inspect" => {
            let Some(doc) = params.get("doc") else {
                return Err("Missing workflow doc".to_string());
            };
            let step_id = params
                .get("stepId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if step_id.is_empty() {
                return Err("Missing stepId".to_string());
            }
            let base_cwd = params
                .get("cwd")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(".");
            let vars = params
                .get("varValues")
                .or_else(|| params.get("variables"))
                .and_then(|v| v.as_object())
                .cloned()
                .unwrap_or_default();
            Ok(crate::engine::edges::inspect_step_artifacts(
                doc, step_id, base_cwd, &vars,
            ))
        }
        "artifacts.read" => {
            let path = params
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let base_cwd = params
                .get("cwd")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty());
            let max_bytes = params
                .get("maxBytes")
                .and_then(|v| v.as_u64())
                .map(|n| n as usize)
                .unwrap_or(256 * 1024);
            Ok(crate::engine::edges::read_artifact_preview(
                path, base_cwd, max_bytes,
            ))
        }
        "env.scan" => {
            let cwd = PathBuf::from(params.get("cwd").and_then(|v| v.as_str()).unwrap_or("."));
            let cwd_c = cwd.clone();
            let scanned = tokio::task::spawn_blocking(move || scan_all_runtime_agents(Some(&cwd_c), None))
                .await
                .unwrap_or_else(|_| scan_all_runtime_agents(Some(&cwd), None));

            let kiro_info = tokio::task::spawn_blocking(move || {
                let (bin, live, cfg_model) = probe_kiro_live_cached();
                json!({
                    "installed": bin.is_some(),
                    "bin": bin,
                    "models": live.models,
                    "defaultModel": cfg_model.or(live.default_model),
                })
            })
            .await
            .unwrap_or_else(|_| json!({ "installed": false, "models": [] }));
            let ws_lists = scan_workspace_lists(Some(&cwd), None);
            Ok(json!({
                "workspaceLists": ws_lists,
                "runtimes": scanned.runtimes,
                "localKiro": kiro_info,
            }))
        }
        "triggers.list" => {
            let cwd = PathBuf::from(params.get("cwd").and_then(|v| v.as_str()).unwrap_or("."));
            let ws_key = params.get("workspaceKey").and_then(|v| v.as_str()).unwrap_or("default");
            let disc = discover_triggerable_workflows(&[cwd.clone()]);
            let auto_enabled = bridge.is_auto_schedule_enabled(ws_key, Some(&cwd));
            let base_url = bridge.webhook_base_url.lock().unwrap().clone();
            Ok(json!({
                "schedules": disc.schedules,
                "webhooks": disc.webhooks,
                "autoScheduleEnabled": auto_enabled,
                "webhookBaseUrl": base_url,
            }))
        }
        "triggers.toggle_schedule" => {
            let ws_key = params.get("workspaceKey").and_then(|v| v.as_str()).unwrap_or("default");
            let cwd_opt = params.get("cwd").and_then(|v| v.as_str()).map(PathBuf::from);
            let current = bridge.is_auto_schedule_enabled(ws_key, cwd_opt.as_deref());
            let next = params
                .get("enabled")
                .and_then(|v| v.as_bool())
                .unwrap_or(!current);
            let mut map = bridge.auto_schedule_enabled.lock().unwrap();
            map.insert(ws_key.to_string(), next);
            if let Some(c) = cwd_opt {
                let cs = std::fs::canonicalize(&c).unwrap_or(c);
                let ws_map = bridge.tracked_workspaces.lock().unwrap();
                for (k, tw) in ws_map.iter() {
                    if tw.cwd == cs {
                        map.insert(k.clone(), next);
                    }
                }
            }
            Ok(json!({ "ok": true, "autoScheduleEnabled": next }))
        }
        "triggers.test" => {
            let ws_key = params.get("workspaceKey").and_then(|v| v.as_str()).unwrap_or("default").to_string();
            let ws_id = params.get("workspaceId").and_then(|v| v.as_str()).map(String::from);
            let ws_cwd = PathBuf::from(params.get("workspaceCwd").and_then(|v| v.as_str()).unwrap_or("."));
            let mode = params.get("mode").and_then(|v| v.as_str()).unwrap_or("dry-run");
            let doc = params.get("doc").cloned().ok_or_else(|| "Missing workflow doc".to_string())?;
            let steps = doc.get("steps").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let trig_step = steps
                .iter()
                .find(|s| {
                    matches!(
                        s.pointer("/trigger/type").and_then(|v| v.as_str()),
                        Some("schedule" | "webhook")
                    )
                })
                .or_else(|| steps.first())
                .cloned();
            let t_type = trig_step
                .as_ref()
                .and_then(|s| s.pointer("/trigger/type"))
                .and_then(|v| v.as_str())
                .unwrap_or("manual");
            let mut run_params = json!({
                "workspaceKey": ws_key,
                "workspaceId": ws_id,
                "workspaceCwd": ws_cwd.to_string_lossy(),
                "filePath": params.get("filePath"),
                "doc": doc,
                "mode": mode,
                "provider": params.get("provider"),
                "providersCatalog": params.get("providersCatalog"),
                "startStepId": trig_step.as_ref().and_then(|s| s.get("id")).and_then(|v| v.as_str()),
                "triggerPayload": {
                    "trigger": t_type,
                    "test": true,
                    "firedAt": Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                },
            });
            let _ = &mut run_params;
            let res = start_workspace_run(Arc::clone(&bridge), run_params).await?;
            let auto_enabled = bridge.is_auto_schedule_enabled(&ws_key, Some(&ws_cwd));
            Ok(json!({
                "ok": true,
                "autoScheduleEnabled": auto_enabled,
                "runId": res.get("runId"),
                "message": format!("Test trigger started ({t_type}, {mode})"),
            }))
        }
        "run.start" => start_workspace_run(bridge, params).await,
        "run.stop" => {
            let ws_key = params.get("workspaceKey").and_then(|v| v.as_str()).unwrap_or("default");
            let req_run_id = params.get("runId").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
            let ctrl_opt = find_active_run_ctrl(&bridge, ws_key, req_run_id);
            if let Some(ctrl) = ctrl_opt {
                abort_workspace_run_ctrl(&bridge, &ctrl, "Stopped by user");
                let has_done = !ctrl
                    .checkpoint_cp_cache
                    .lock()
                    .unwrap()
                    .completed_steps
                    .is_empty();
                let now_ts = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                let snap = {
                    let mut s = ctrl.snapshot.lock().unwrap();
                    s.status = "aborted".to_string();
                    settle_active_step_statuses(&mut s.step_status, "idle");
                    s.resumable = has_done;
                    s.human_prompts.clear();
                    s.logs.push(json!({
                        "ts": now_ts,
                        "stepId": Value::Null,
                        "msg": "Workflow stopped by user.",
                        "level": "warn",
                    }));
                    s.updated_at = now_ts;
                    s.clone()
                };
                {
                    let mut cp = ctrl.checkpoint_cp_cache.lock().unwrap();
                    cp.status = if has_done {
                        "paused".to_string()
                    } else {
                        "failed".to_string()
                    };
                    cp.step_status = snap.step_status.clone();
                    cp.updated_at = snap.updated_at.clone();
                    let _ = save_checkpoint(&ctrl.workspace_cwd, &cp);
                }
                bridge.emit_snapshot(&ctrl.workspace_key, snap.clone());
                if ctrl.workspace_key != ws_key {
                    bridge.emit_snapshot(ws_key, snap.clone());
                }
                return Ok(json!({ "ok": true, "snapshot": snap }));
            }
            Ok(json!({ "ok": false, "snapshot": Value::Null }))
        }
        "run.reset" => {
            let ws_key = params.get("workspaceKey").and_then(|v| v.as_str()).unwrap_or("default");
            let req_run_id = params.get("runId").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
            let ctrl_opt = {
                let mut map = bridge.active_runs.lock().unwrap();
                if let Some(c) = map.remove(ws_key) {
                    Some(c)
                } else {
                    let found_key = req_run_id
                        .and_then(|rid| {
                            map.iter()
                                .find(|(_, c)| c.run_id == rid)
                                .map(|(k, _)| k.clone())
                        })
                        .or_else(|| {
                            if map.len() == 1 {
                                map.keys().next().cloned()
                            } else {
                                None
                            }
                        });
                    found_key.and_then(|k| map.remove(&k))
                }
            };
            let alt_key = ctrl_opt.as_ref().map(|c| c.workspace_key.clone());
            if let Some(ctrl) = ctrl_opt {
                abort_workspace_run_ctrl(&bridge, &ctrl, "Reset by user");
            }
            let prev = bridge
                .last_snapshots
                .lock()
                .unwrap()
                .get(ws_key)
                .cloned()
                .or_else(|| {
                    alt_key
                        .as_deref()
                        .and_then(|k| bridge.last_snapshots.lock().unwrap().get(k).cloned())
                });
            let clean = prev.map(|p| {
                let mut reset_steps = Map::new();
                for k in p.step_status.keys() {
                    reset_steps.insert(k.clone(), Value::String("idle".to_string()));
                }
                PaseoRunSnapshot {
                    run_id: String::new(),
                    workflow_id: p.workflow_id,
                    file_path: p.file_path,
                    mode: p.mode,
                    status: "idle".to_string(),
                    selected_provider: p.selected_provider,
                    step_status: reset_steps,
                    step_agents: Map::new(),
                    step_escalation: Map::new(),
                    human_prompts: Map::new(),
                    logs: Vec::new(),
                    var_values: p.var_values,
                    resumable: false,
                    updated_at: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                }
            });
            if let Some(ref snap) = clean {
                bridge.emit_snapshot(ws_key, snap.clone());
                if let Some(ref k) = alt_key {
                    if k != ws_key {
                        bridge.emit_snapshot(k, snap.clone());
                    }
                }
            } else {
                bridge.last_snapshots.lock().unwrap().remove(ws_key);
                if let Some(ref k) = alt_key {
                    bridge.last_snapshots.lock().unwrap().remove(k);
                }
            }
            Ok(json!({ "ok": true, "snapshot": clean }))
        }
        "run.state" => {
            let ws_key = params.get("workspaceKey").and_then(|v| v.as_str()).unwrap_or("default");
            let req_wf_id = params
                .get("workflowId")
                .and_then(|v| v.as_str())
                .map(|s| s.trim())
                .filter(|s| !s.is_empty());
            let req_cwd = params
                .get("cwd")
                .and_then(|v| v.as_str())
                .map(|s| s.trim())
                .filter(|s| !s.is_empty());

            let in_mem = {
                let active_hit = {
                    let map = bridge.active_runs.lock().unwrap();
                    map.get(ws_key).cloned().or_else(|| {
                        req_wf_id.and_then(|wf| {
                            map.values()
                                .find(|c| c.snapshot.lock().unwrap().workflow_id == wf)
                                .cloned()
                        })
                    })
                };
                active_hit
                    .map(|c| c.snapshot.lock().unwrap().clone())
                    .or_else(|| bridge.last_snapshots.lock().unwrap().get(ws_key).cloned())
            };

            // Fallback to persisted disk checkpoint so step progress survives plugin/daemon restarts.
            let snap = in_mem.or_else(|| {
                let cwd_path = req_cwd
                    .map(PathBuf::from)
                    .or_else(|| {
                        bridge
                            .tracked_workspaces
                            .lock()
                            .unwrap()
                            .get(ws_key)
                            .map(|tw| tw.cwd.clone())
                    })?;
                let cp_dir = crate::engine::checkpoint::resolve_checkpoint_dir(None, &cwd_path);
                let cp = load_checkpoint(&cp_dir, req_wf_id)?;
                let mut step_status = cp.step_status.clone();
                // Any step left "running" from before a restart is no longer running in memory.
                settle_active_step_statuses(&mut step_status, "idle");
                for done_sid in &cp.completed_steps {
                    step_status.insert(done_sid.clone(), Value::String("passed".to_string()));
                }
                let status = match cp.status.as_str() {
                    "completed" => "completed".to_string(),
                    "failed" => "failed".to_string(),
                    _ => "aborted".to_string(),
                };
                let resumable = status != "completed" && !cp.completed_steps.is_empty();
                Some(PaseoRunSnapshot {
                    run_id: cp.run_id,
                    workflow_id: cp.workflow_id,
                    file_path: cp.file_path,
                    mode: cp.mode,
                    status,
                    selected_provider: None,
                    step_status,
                    step_agents: cp.step_agents,
                    step_escalation: cp.step_escalation,
                    human_prompts: Map::new(),
                    logs: Vec::new(),
                    var_values: cp.var_values,
                    resumable,
                    updated_at: cp.updated_at,
                })
            });
            Ok(json!({ "snapshot": snap }))
        }
        "run.human_decision" => {
            let ws_key = params.get("workspaceKey").and_then(|v| v.as_str()).unwrap_or("default");
            let req_run_id = params.get("runId").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
            let step_id = params.get("stepId").and_then(|v| v.as_str()).unwrap_or("");
            let decision = params.get("decision").and_then(|v| v.as_str()).unwrap_or("approve").to_string();
            let comment = params.get("comment").and_then(|v| v.as_str()).unwrap_or("").to_string();

            let Some(ctrl) = find_active_run_ctrl(&bridge, ws_key, req_run_id) else {
                return Ok(json!({ "ok": false }));
            };
            if let Some(tx) = ctrl.human_waiters.lock().unwrap().remove(step_id) {
                let _ = tx.send(HumanGateDecision {
                    decision,
                    outcome: None,
                    comment,
                });
                return Ok(json!({ "ok": true }));
            }
            if let Some(tx) = ctrl.esc_waiters.lock().unwrap().remove(step_id) {
                {
                    let mut snap = ctrl.snapshot.lock().unwrap();
                    snap.human_prompts.remove(step_id);
                    if snap.human_prompts.is_empty() && snap.status == "waiting_human" {
                        snap.status = "running".to_string();
                    }
                    bridge.emit_snapshot(&ctrl.workspace_key, snap.clone());
                    if ctrl.workspace_key != ws_key {
                        bridge.emit_snapshot(ws_key, snap.clone());
                    }
                }
                if decision == "approve" {
                    let _ = tx.send(EscalationDecision::Retry { comment });
                } else {
                    let _ = tx.send(EscalationDecision::Abort {
                        reason: if comment.is_empty() {
                            "Rejected at escalation gate".to_string()
                        } else {
                            comment
                        },
                    });
                }
                return Ok(json!({ "ok": true }));
            }
            Ok(json!({ "ok": false }))
        }
        "run.mark_step_done" => {
            let ws_key = params.get("workspaceKey").and_then(|v| v.as_str()).unwrap_or("default");
            let req_run_id = params.get("runId").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
            let step_id = params.get("stepId").and_then(|v| v.as_str()).unwrap_or("");
            let outcome = params.get("outcome").and_then(|v| v.as_str()).unwrap_or("passed");
            let Some(ctrl) = find_active_run_ctrl(&bridge, ws_key, req_run_id) else {
                return Ok(json!({ "ok": false }));
            };
            let call_ids: Vec<String> = ctrl
                .active_calls
                .lock()
                .unwrap()
                .iter()
                .filter(|(_, sid)| sid.as_str() == step_id)
                .map(|(cid, _)| cid.clone())
                .collect();
            if call_ids.is_empty() {
                return Ok(json!({ "ok": false }));
            }
            for cid in call_ids {
                bridge.send_notification(
                    "executor.manual_done",
                    json!({ "callId": cid, "outcome": outcome }),
                );
            }
            Ok(json!({ "ok": true }))
        }
        other => Err(format!("Unknown bridge method: {other}")),
    }
}

fn find_active_run_ctrl(
    bridge: &Arc<BridgeState>,
    ws_key: &str,
    req_run_id: Option<&str>,
) -> Option<Arc<WorkspaceRunControl>> {
    let map = bridge.active_runs.lock().unwrap();
    map.get(ws_key)
        .filter(|c| req_run_id.map(|r| r == c.run_id).unwrap_or(true))
        .cloned()
        .or_else(|| {
            req_run_id.and_then(|rid| map.values().find(|c| c.run_id == rid).cloned())
        })
        .or_else(|| {
            if req_run_id.is_none() && map.len() == 1 {
                map.values().next().cloned()
            } else {
                None
            }
        })
}

fn handle_inbound_notification(bridge: &Arc<BridgeState>, method: &str, params: Value) {
    match method {
        "executor.agent_attached" => {
            let ws_key = params.get("workspaceKey").and_then(|v| v.as_str()).unwrap_or("");
            let step_id = params.get("stepId").and_then(|v| v.as_str()).unwrap_or("");
            let record = params.get("recordOnStepCard").and_then(|v| v.as_bool()) != Some(false);
            let Some(agent) = params.get("agent").cloned() else {
                return;
            };
            if !record || ws_key.is_empty() || step_id.is_empty() {
                return;
            }
            if let Some(ctrl) = bridge.active_runs.lock().unwrap().get(ws_key).cloned() {
                let snap = {
                    let mut s = ctrl.snapshot.lock().unwrap();
                    s.step_agents.insert(step_id.to_string(), agent.clone());
                    s.updated_at = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                    s.clone()
                };
                {
                    let mut cp = ctrl.checkpoint_cp_cache.lock().unwrap();
                    cp.step_agents.insert(step_id.to_string(), agent);
                    let _ = save_checkpoint(&ctrl.workspace_cwd, &cp);
                }
                bridge.emit_snapshot(ws_key, snap);
            }
        }
        "executor.agent_status" => {
            let ws_key = params.get("workspaceKey").and_then(|v| v.as_str()).unwrap_or("");
            let step_id = params.get("stepId").and_then(|v| v.as_str()).unwrap_or("");
            let status = params.get("status").and_then(|v| v.as_str()).unwrap_or("running");
            if let Some(ctrl) = bridge.active_runs.lock().unwrap().get(ws_key).cloned() {
                let snap = {
                    let mut s = ctrl.snapshot.lock().unwrap();
                    s.step_status.insert(step_id.to_string(), Value::String(status.to_string()));
                    if let Some(msg) = params.get("message").and_then(|v| v.as_str()).filter(|m| !m.is_empty()) {
                        s.logs.push(json!({
                            "ts": Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                            "stepId": step_id,
                            "msg": msg,
                            "level": if status == "blocked" { "warn" } else { "info" },
                        }));
                    }
                    s.updated_at = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                    s.clone()
                };
                bridge.emit_snapshot(ws_key, snap);
            }
        }
        _ => {}
    }
}

async fn bridge_webhook_handler(
    method: Method,
    uri: Uri,
    AxumState(bridge): AxumState<Arc<BridgeState>>,
    body_bytes: Bytes,
) -> Response {
    if uri.path() == "/health" && method == Method::GET {
        let base_url = bridge.webhook_base_url.lock().unwrap().clone();
        return (
            StatusCode::OK,
            Json(json!({ "ok": true, "webhookBaseUrl": base_url })),
        )
            .into_response();
    }
    if method != Method::POST {
        return (StatusCode::METHOD_NOT_ALLOWED, Json(json!({ "error": "Method not allowed" }))).into_response();
    }
    let req_path = normalize_webhook_path(uri.path());
    let body: Value = if body_bytes.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(&body_bytes).unwrap_or_else(|_| {
            json!({ "rawBody": String::from_utf8_lossy(&body_bytes).to_string() })
        })
    };

    // Dedupe workspaces by cwd, preferring entries with workspaceId
    let workspaces: Vec<TrackedWorkspace> = {
        let map = bridge.tracked_workspaces.lock().unwrap();
        let mut by_cwd: HashMap<PathBuf, TrackedWorkspace> = HashMap::new();
        for tw in map.values() {
            let replace = match by_cwd.get(&tw.cwd) {
                None => true,
                Some(prev) => prev.workspace_id.is_none() && tw.workspace_id.is_some(),
            };
            if replace {
                by_cwd.insert(tw.cwd.clone(), tw.clone());
            }
        }
        by_cwd.into_values().collect()
    };

    for ws in workspaces {
        let disc = discover_triggerable_workflows(&[ws.cwd.clone()]);
        if let Some(hook) = disc
            .webhooks
            .into_iter()
            .find(|w| normalize_webhook_path(&w.path) == req_path)
        {
            if let Some(wf) = disc
                .workflows
                .into_iter()
                .find(|w| w.file_path == hook.file_path)
            {
                let start_params = json!({
                    "workspaceKey": ws.workspace_key,
                    "workspaceId": ws.workspace_id,
                    "workspaceCwd": ws.cwd.to_string_lossy(),
                    "filePath": wf.file_path,
                    "doc": wf.doc,
                    "mode": "live",
                    "startStepId": hook.step_id,
                    "triggerPayload": {
                        "trigger": "webhook",
                        "test": false,
                        "firedAt": Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                        "path": hook.path,
                        "event": hook.event,
                        "payload": body,
                    },
                });
                match start_workspace_run(Arc::clone(&bridge), start_params).await {
                    Ok(res) => {
                        return (
                            StatusCode::ACCEPTED,
                            Json(json!({
                                "ok": true,
                                "runId": res.get("runId"),
                                "workflowId": wf.id,
                                "stepId": hook.step_id,
                                "path": hook.path,
                            })),
                        )
                            .into_response();
                    }
                    Err(e) => {
                        return (
                            StatusCode::INTERNAL_SERVER_ERROR,
                            Json(json!({ "ok": false, "error": e })),
                        )
                            .into_response();
                    }
                }
            }
        }
    }

    (
        StatusCode::NOT_FOUND,
        Json(json!({ "ok": false, "error": format!("No matching webhook for {req_path}") })),
    )
        .into_response()
}

pub async fn run_bridge_stdio() -> Result<(), String> {
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();
    let bridge = BridgeState::new(out_tx);

    // Writer task: serialized stdout NDJSON
    let writer_handle = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        while let Some(line) = out_rx.recv().await {
            if stdout.write_all(line.as_bytes()).await.is_err() {
                break;
            }
            if stdout.write_all(b"\n").await.is_err() {
                break;
            }
            let _ = stdout.flush().await;
        }
    });

    // Localhost webhook server
    let webhook_handle = if let Ok(listener) = tokio::net::TcpListener::bind("127.0.0.1:0").await {
        if let Ok(addr) = listener.local_addr() {
            let base_url = format!("http://127.0.0.1:{}", addr.port());
            *bridge.webhook_base_url.lock().unwrap() = Some(base_url.clone());
            bridge.send_notification("webhook.ready", json!({ "baseUrl": base_url }));
            let app = Router::new()
                .fallback(bridge_webhook_handler)
                .with_state(Arc::clone(&bridge));
            Some(tokio::spawn(async move {
                let _ = axum::serve(listener, app).await;
            }))
        } else {
            None
        }
    } else {
        None
    };

    // Background 20s cron loop
    let bridge_cron = Arc::clone(&bridge);
    let cron_handle = tokio::spawn(async move {
        let mut fired_buckets: HashMap<String, Instant> = HashMap::new();
        let mut interval = tokio::time::interval(Duration::from_secs(20));
        interval.tick().await;
        loop {
            interval.tick().await;
            let now = Utc::now();
            let now_inst = Instant::now();
            fired_buckets.retain(|_, t| now_inst.duration_since(*t) < Duration::from_secs(600));

            let workspaces: Vec<TrackedWorkspace> = {
                let map = bridge_cron.tracked_workspaces.lock().unwrap();
                let mut by_cwd: HashMap<PathBuf, TrackedWorkspace> = HashMap::new();
                for tw in map.values() {
                    let replace = match by_cwd.get(&tw.cwd) {
                        None => true,
                        Some(prev) => prev.workspace_id.is_none() && tw.workspace_id.is_some(),
                    };
                    if replace {
                        by_cwd.insert(tw.cwd.clone(), tw.clone());
                    }
                }
                by_cwd.into_values().collect()
            };

            for ws in workspaces {
                if !bridge_cron.is_auto_schedule_enabled(&ws.workspace_key, Some(&ws.cwd)) {
                    continue;
                }
                if bridge_cron.active_runs.lock().unwrap().contains_key(&ws.workspace_key) {
                    continue;
                }
                let disc = discover_triggerable_workflows(&[ws.cwd.clone()]);
                for sched in disc.schedules {
                    if !matches_cron(&sched.cron, now, sched.timezone.as_deref()) {
                        continue;
                    }
                    let Some(bucket) = format_minute_bucket(now, sched.timezone.as_deref()) else {
                        continue;
                    };
                    let key = format!("{}|{}|{}|{bucket}", ws.workspace_key, sched.workflow_id, sched.step_id);
                    if fired_buckets.contains_key(&key) {
                        continue;
                    }
                    fired_buckets.insert(key, now_inst);

                    if let Some(wf) = disc.workflows.iter().find(|w| w.file_path == sched.file_path) {
                        let start_params = json!({
                            "workspaceKey": ws.workspace_key,
                            "workspaceId": ws.workspace_id,
                            "workspaceCwd": ws.cwd.to_string_lossy(),
                            "filePath": wf.file_path,
                            "doc": wf.doc,
                            "mode": "live",
                            "startStepId": sched.step_id,
                            "triggerPayload": {
                                "trigger": "schedule",
                                "test": false,
                                "firedAt": now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                                "cron": sched.cron,
                            },
                        });
                        let _ = start_workspace_run(Arc::clone(&bridge_cron), start_params).await;
                        break;
                    }
                }
            }
        }
    });

    // Stdin JSON-RPC reader loop (exits cleanly on EOF)
    let stdin = tokio::io::stdin();
    let mut lines = BufReader::new(stdin).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };

        if let Some(method) = msg.get("method").and_then(|v| v.as_str()).map(String::from) {
            let params = msg.get("params").cloned().unwrap_or(json!({}));
            if let Some(req_id) = msg.get("id").cloned() {
                let bridge_c = Arc::clone(&bridge);
                tokio::spawn(async move {
                    match handle_inbound_rpc(Arc::clone(&bridge_c), &method, params).await {
                        Ok(result) => bridge_c.send_raw(&json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "result": result,
                        })),
                        Err(err_msg) => bridge_c.send_raw(&json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "error": { "code": -32000, "message": err_msg },
                        })),
                    }
                });
            } else {
                handle_inbound_notification(&bridge, &method, params);
            }
        } else if let Some(id_val) = msg.get("id") {
            let id_key = match id_val {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            if let Some(tx) = bridge.pending_outbound.lock().unwrap().remove(&id_key) {
                if let Some(err) = msg.get("error") {
                    let err_msg = err
                        .get("message")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Reverse RPC error")
                        .to_string();
                    let _ = tx.send(Err(err_msg));
                } else {
                    let res = msg.get("result").cloned().unwrap_or(Value::Null);
                    let _ = tx.send(Ok(res));
                }
            }
        }
    }

    // Stdin EOF: abort background tasks & exit cleanly
    cron_handle.abort();
    if let Some(h) = webhook_handle {
        h.abort();
    }
    let keys: Vec<String> = bridge.active_runs.lock().unwrap().keys().cloned().collect();
    for k in keys {
        if let Some(c) = bridge.active_runs.lock().unwrap().remove(&k) {
            c.aborted.store(true, Ordering::SeqCst);
        }
    }
    drop(bridge);
    let _ = writer_handle.await;
    Ok(())
}
