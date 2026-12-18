use crate::engine::edges::{build_provider_invocation, find_cli_on_path};
use crate::engine::expr::{get_step_executor_provider, strip_ansi};
use async_trait::async_trait;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::oneshot;

const MAX_CAPTURE_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentExecKind {
    Step,
    ForEachItem,
    Judge,
}

#[derive(Debug, Clone)]
pub struct AgentExecRequest {
    pub call_id: String,
    pub run_id: String,
    pub step_id: String,
    pub step: Value,
    pub workflow_id: String,
    pub cwd: String,
    pub prompt: String,
    pub kind: AgentExecKind,
    pub record_on_step_card: bool,
    pub title: String,
    pub runtime_id: String,
    pub binary: Option<String>,
    pub profile: Value,
    pub timeout_sec: u64,
    pub for_each_index: Option<usize>,
    pub tab_title: String,
    pub labels: HashMap<String, String>,
    pub metadata: Value,
}

#[derive(Debug, Clone, Default)]
pub struct AgentExecResult {
    pub ok: bool,
    pub output_text: String,
    pub stderr: String,
    pub error: Option<String>,
    pub terminal_address: Option<String>,
    pub manual_override: bool,
    pub canceled_by_user: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalAttachedEvent {
    pub call_id: String,
    pub step_id: String,
    pub address: String,
    pub name: String,
    pub runtime: String,
    pub model: Option<String>,
    pub label: String,
    pub tab_title: String,
    pub is_judge: bool,
    pub for_each_index: Option<usize>,
}

#[async_trait]
pub trait StepExecutorCallbacks: Send + Sync {
    async fn on_log(&self, step_id: &str, level: &str, message: &str);
    async fn on_terminal_attached(&self, info: TerminalAttachedEvent);
    async fn on_agent_status(&self, step_id: &str, status: &str, message: Option<&str>);
}

#[async_trait]
pub trait StepExecutor: Send + Sync {
    fn uses_headless_direct(&self) -> bool {
        true
    }
    async fn execute_agent(
        &self,
        req: AgentExecRequest,
        is_aborted: Arc<AtomicBool>,
        cb: Arc<dyn StepExecutorCallbacks>,
    ) -> AgentExecResult;
    async fn resolve_terminal(&self, _step_id: &str, _address: Option<&str>, _passed: bool) {}
    async fn cancel_all(&self) {}
}

// ---------------------------------------------------------------------------
// Generic Command / Stream Helper
// ---------------------------------------------------------------------------

pub struct CmdOutput {
    pub ok: bool,
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub aborted: bool,
}

fn signal_pid_group(pid_opt: Option<u32>, sig: i32) {
    #[cfg(unix)]
    if let Some(pid) = pid_opt {
        let p = pid as i32;
        if p > 0 {
            unsafe {
                // Signal entire process group first (since we spawn with process_group(0)), then leader PID.
                if libc::kill(-p, sig) != 0 {
                    libc::kill(p, sig);
                }
            }
        }
    }
    #[cfg(not(unix))]
    let _ = (pid_opt, sig);
}

pub async fn run_streaming_command<F>(
    program: &str,
    args: &[String],
    cwd: &str,
    timeout: Option<Duration>,
    is_aborted: Option<Arc<AtomicBool>>,
    on_line: F,
) -> CmdOutput
where
    F: Fn(&str, &str) + Send + Sync + 'static,
{
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if !cwd.trim().is_empty() {
        cmd.current_dir(cwd);
    }
    #[cfg(unix)]
    cmd.process_group(0);

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return CmdOutput {
                ok: false,
                exit_code: -1,
                stdout: String::new(),
                stderr: e.to_string(),
                timed_out: false,
                aborted: false,
            };
        }
    };

    let cb = Arc::new(on_line);
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let spawn_reader = |pipe_opt: Option<tokio::process::ChildStdout>,
                        err_pipe_opt: Option<tokio::process::ChildStderr>,
                        level: &'static str,
                        cb: Arc<F>| {
        tokio::spawn(async move {
            let mut captured = String::new();
            let mut pending = String::new();
            let mut buf = [0u8; 4096];

            macro_rules! read_loop {
                ($r:expr) => {{
                    let mut reader = $r;
                    loop {
                        match reader.read(&mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                let text = String::from_utf8_lossy(&buf[..n]);
                                if captured.len() < MAX_CAPTURE_BYTES {
                                    let remain = MAX_CAPTURE_BYTES - captured.len();
                                    let slice: String = text.chars().take(remain).collect();
                                    captured.push_str(&slice);
                                }
                                pending.push_str(&text);
                                while let Some(pos) = pending.find('\n') {
                                    let line_raw = pending[..pos].trim_end_matches('\r').to_string();
                                    pending.drain(..=pos);
                                    let clean = strip_ansi(&line_raw).trim_end().to_string();
                                    if !clean.trim().is_empty() {
                                        cb(level, &clean);
                                    }
                                }
                            }
                        }
                    }
                    if !pending.trim().is_empty() {
                        let clean = strip_ansi(&pending).trim_end().to_string();
                        if !clean.trim().is_empty() {
                            cb(level, &clean);
                        }
                    }
                }};
            }

            if let Some(r) = pipe_opt {
                read_loop!(r);
            } else if let Some(r) = err_pipe_opt {
                read_loop!(r);
            }
            captured
        })
    };

    let out_task = spawn_reader(stdout_pipe, None, "info", Arc::clone(&cb));
    let err_task = spawn_reader(None, stderr_pipe, "error", Arc::clone(&cb));

    let pid = child.id();
    let start = Instant::now();
    let mut timed_out = false;
    let mut aborted = false;

    let exit_status = loop {
        if let Some(ref flag) = is_aborted {
            if flag.load(Ordering::SeqCst) {
                aborted = true;
                break None;
            }
        }
        if let Some(limit) = timeout {
            if start.elapsed() >= limit {
                timed_out = true;
                break None;
            }
        }
        match tokio::time::timeout(Duration::from_millis(100), child.wait()).await {
            Ok(Ok(st)) => break Some(st),
            Ok(Err(_)) => break None,
            Err(_) => continue,
        }
    };

    let status = match exit_status {
        Some(st) => Some(st),
        None => {
            #[cfg(unix)]
            signal_pid_group(pid, libc::SIGTERM);
            #[cfg(not(unix))]
            signal_pid_group(pid, 15);

            let grace = if aborted {
                Duration::from_millis(500)
            } else {
                Duration::from_millis(1500)
            };
            match tokio::time::timeout(grace, child.wait()).await {
                Ok(Ok(st)) => Some(st),
                _ => {
                    #[cfg(unix)]
                    signal_pid_group(pid, libc::SIGKILL);
                    let _ = child.kill().await;
                    tokio::time::timeout(Duration::from_millis(500), child.wait())
                        .await
                        .ok()
                        .and_then(|r| r.ok())
                }
            }
        }
    };

    // Never block indefinitely if a detached grandchild inherited stdout/stderr pipes.
    let out_abort = out_task.abort_handle();
    let err_abort = err_task.abort_handle();
    let stdout_str = match tokio::time::timeout(Duration::from_millis(600), out_task).await {
        Ok(Ok(s)) => s,
        _ => {
            out_abort.abort();
            String::new()
        }
    };
    let stderr_str = match tokio::time::timeout(Duration::from_millis(600), err_task).await {
        Ok(Ok(s)) => s,
        _ => {
            err_abort.abort();
            String::new()
        }
    };
    let exit_code = status.and_then(|s| s.code()).unwrap_or(-1);

    CmdOutput {
        ok: !timed_out && !aborted && exit_code == 0,
        exit_code,
        stdout: stdout_str,
        stderr: stderr_str,
        timed_out,
        aborted,
    }
}

pub async fn run_shell_gate(
    command_str: &str,
    cwd: &str,
    timeout_ms: u64,
    is_aborted: Option<Arc<AtomicBool>>,
) -> CmdOutput {
    let timeout = if timeout_ms > 0 {
        Some(Duration::from_millis(timeout_ms))
    } else {
        None
    };
    #[cfg(windows)]
    {
        let args = vec!["/C".to_string(), command_str.to_string()];
        run_streaming_command("cmd", &args, cwd, timeout, is_aborted, |_, _| {}).await
    }
    #[cfg(not(windows))]
    {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".to_string());
        let args = vec!["-lc".to_string(), command_str.to_string()];
        run_streaming_command(&shell, &args, cwd, timeout, is_aborted, |_, _| {}).await
    }
}

// ---------------------------------------------------------------------------
// Direct Headless CLI Step Executor
// ---------------------------------------------------------------------------

pub struct CliStepExecutor;

#[async_trait]
impl StepExecutor for CliStepExecutor {
    fn uses_headless_direct(&self) -> bool {
        true
    }

    async fn execute_agent(
        &self,
        req: AgentExecRequest,
        is_aborted: Arc<AtomicBool>,
        cb: Arc<dyn StepExecutorCallbacks>,
    ) -> AgentExecResult {
        let Some(binary) = req.binary.as_deref().filter(|s| !s.is_empty()) else {
            return AgentExecResult {
                ok: false,
                error: Some(format!(
                    "No CLI binary detected for provider \"{}\". Install it or check PATH.",
                    req.runtime_id
                )),
                ..Default::default()
            };
        };

        let inv = build_provider_invocation(
            &req.runtime_id,
            binary,
            &req.step,
            &req.prompt,
            Some(&req.profile),
            true,
        );
        for w in &inv.warnings {
            cb.on_log(&req.step_id, "warn", w).await;
        }
        if inv.argv.is_empty() {
            return AgentExecResult {
                ok: false,
                error: Some("Empty CLI argv".to_string()),
                ..Default::default()
            };
        }

        let prog = inv.argv[0].clone();
        let args = inv.argv[1..].to_vec();
        let timeout_label = if req.timeout_sec > 0 {
            format!("{}s", req.timeout_sec)
        } else {
            "unlimited".to_string()
        };
        cb.on_log(
            &req.step_id,
            "cmd",
            &format!(
                "[CLI] Running {} ({}{}) timeout={}",
                req.runtime_id,
                prog,
                if inv.effort.is_empty() {
                    String::new()
                } else {
                    format!(" · {}", inv.effort)
                },
                timeout_label
            ),
        )
        .await;

        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<(String, String)>();
        let cb_fwd = Arc::clone(&cb);
        let sid_fwd = req.step_id.clone();
        let log_task = tokio::spawn(async move {
            while let Some((lvl, msg)) = rx.recv().await {
                cb_fwd.on_log(&sid_fwd, &lvl, &msg).await;
            }
        });

        let out = run_streaming_command(
            &prog,
            &args,
            &req.cwd,
            if req.timeout_sec > 0 {
                Some(Duration::from_secs(req.timeout_sec))
            } else {
                None
            },
            Some(is_aborted),
            move |lvl, line| {
                let _ = tx.send((lvl.to_string(), line.to_string()));
            },
        )
        .await;
        let _ = log_task.await;

        if out.aborted {
            return AgentExecResult {
                ok: false,
                output_text: out.stdout,
                stderr: out.stderr,
                error: Some("Aborted".to_string()),
                canceled_by_user: true,
                ..Default::default()
            };
        }
        if out.timed_out {
            return AgentExecResult {
                ok: false,
                output_text: out.stdout,
                stderr: out.stderr,
                error: Some(format!("Timed out after {}s", req.timeout_sec)),
                ..Default::default()
            };
        }
        if !out.ok {
            let tail_src = if !out.stderr.trim().is_empty() {
                &out.stderr
            } else {
                &out.stdout
            };
            let clean_tail = strip_ansi(tail_src);
            let chars: Vec<char> = clean_tail.chars().collect();
            let snippet: String = if chars.len() > 800 {
                chars[chars.len() - 800..].iter().collect()
            } else {
                chars.into_iter().collect()
            };
            let err_msg = if snippet.trim().is_empty() {
                format!("Process exited with code {}", out.exit_code)
            } else {
                format!(
                    "Process exited with code {} — {}",
                    out.exit_code,
                    snippet.trim()
                )
            };
            return AgentExecResult {
                ok: false,
                output_text: out.stdout,
                stderr: out.stderr,
                error: Some(err_msg),
                ..Default::default()
            };
        }

        cb.on_log(
            &req.step_id,
            "ok",
            &format!("[CLI] {} exited 0", req.runtime_id),
        )
        .await;

        AgentExecResult {
            ok: true,
            output_text: out.stdout,
            stderr: out.stderr,
            ..Default::default()
        }
    }
}

// ---------------------------------------------------------------------------
// Herdr Core (`hc`) & Herdr TUI (`herdr`) Bridge + Step Executor
// ---------------------------------------------------------------------------

pub fn find_hc_binary() -> Option<String> {
    if let Ok(p) = std::env::var("HC_BIN_PATH") {
        let pb = PathBuf::from(p.trim());
        if pb.is_file() {
            return Some(pb.to_string_lossy().to_string());
        }
    }
    find_cli_on_path(&["hc"])
}

pub fn find_herdr_binary() -> Option<String> {
    if let Ok(p) = std::env::var("HERDR_BIN_PATH") {
        let pb = PathBuf::from(p.trim());
        if pb.is_file() {
            return Some(pb.to_string_lossy().to_string());
        }
    }
    find_cli_on_path(&["herdr"])
}

async fn run_cli_capture(bin: Option<&str>, args: &[String], timeout_ms: u64) -> (bool, i32, Option<Value>, String, String) {
    let Some(b) = bin else {
        return (false, -1, None, String::new(), "Binary not found".to_string());
    };
    let out = run_streaming_command(b, args, "", Some(Duration::from_millis(timeout_ms)), None, |_, _| {}).await;
    let stdout = out.stdout.trim().to_string();
    let stderr = out.stderr.trim().to_string();
    let data = if stdout.is_empty() {
        None
    } else {
        Some(serde_json::from_str::<Value>(&stdout).unwrap_or_else(|_| Value::String(stdout.clone())))
    };
    (out.ok, out.exit_code, data, stdout, stderr)
}

pub fn run_cli_sync_json(bin: Option<&str>, args: &[&str], timeout_ms: u64) -> (bool, i32, Option<Value>, String, String) {
    let Some(b) = bin else {
        return (false, -1, None, String::new(), "Binary not found".to_string());
    };
    let Ok(out) = std::process::Command::new(b)
        .args(args)
        .stdin(Stdio::null())
        .output()
    else {
        return (false, -1, None, String::new(), "Failed to execute".to_string());
    };
    let _ = timeout_ms;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    let code = out.status.code().unwrap_or(-1);
    let data = if stdout.is_empty() {
        None
    } else {
        Some(serde_json::from_str::<Value>(&stdout).unwrap_or_else(|_| Value::String(stdout.clone())))
    };
    (out.status.success(), code, data, stdout, stderr)
}

pub fn get_herdr_status(session: Option<&str>) -> Value {
    let hc_bin = find_hc_binary();
    let mut hc_running = false;
    let mut hc_version: Option<String> = None;

    if let (Some(ref bin), None) = (&hc_bin, session.filter(|s| !s.is_empty())) {
        let (ok, _, _, stdout, _) = run_cli_sync_json(Some(bin), &["server", "status"], 4000);
        hc_running = ok && stdout.to_ascii_lowercase().contains("running");
        let (vok, _, _, vout, _) = run_cli_sync_json(Some(bin), &["--version"], 3000);
        if vok && !vout.is_empty() {
            hc_version = Some(vout);
        }
    }

    let herdr_bin = find_herdr_binary();
    let mut herdr_running = false;
    let mut herdr_version: Option<String> = None;
    let mut workspaces: Vec<Value> = Vec::new();

    if let Some(ref bin) = herdr_bin {
        let mut st_args: Vec<&str> = Vec::new();
        if let Some(s) = session.filter(|s| !s.is_empty()) {
            st_args.push("--session");
            st_args.push(s);
        }
        st_args.extend(["status", "--json"]);
        let (ok, _, data, _, _) = run_cli_sync_json(Some(bin), &st_args, 4000);
        if ok {
            if let Some(d) = &data {
                herdr_running = d.pointer("/server/running").and_then(|v| v.as_bool()) == Some(true)
                    || d.pointer("/server/status").and_then(|v| v.as_str()) == Some("running")
                    || d.get("running").and_then(|v| v.as_bool()) == Some(true)
                    || d.get("server_pid").map(|v| !v.is_null()).unwrap_or(false);
                herdr_version = d
                    .pointer("/client/version")
                    .or_else(|| d.get("version"))
                    .and_then(|v| v.as_str())
                    .map(String::from);
            }
        }
        if herdr_running {
            let mut ws_args: Vec<&str> = Vec::new();
            if let Some(s) = session.filter(|s| !s.is_empty()) {
                ws_args.push("--session");
                ws_args.push(s);
            }
            ws_args.extend(["workspace", "list"]);
            let (wok, _, wdata, _, _) = run_cli_sync_json(Some(bin), &ws_args, 4000);
            if wok {
                if let Some(d) = wdata {
                    let list = d
                        .as_array()
                        .or_else(|| d.pointer("/result/workspaces").and_then(|v| v.as_array()))
                        .or_else(|| d.get("workspaces").and_then(|v| v.as_array()))
                        .cloned()
                        .unwrap_or_default();
                    for w in list {
                        workspaces.push(json!({
                            "id": w.get("workspace_id").or_else(|| w.get("id")).and_then(|v| v.as_str()).unwrap_or(""),
                            "name": w.get("name").or_else(|| w.get("label")).or_else(|| w.get("workspace_id")).and_then(|v| v.as_str()).unwrap_or(""),
                            "cwd": w.get("cwd").and_then(|v| v.as_str()).unwrap_or(""),
                        }));
                    }
                }
            }
        }
    }

    let backend = if hc_running {
        Some("hc")
    } else if herdr_running {
        Some("herdr")
    } else if hc_bin.is_some() {
        Some("hc")
    } else if herdr_bin.is_some() {
        Some("herdr")
    } else {
        None
    };

    let (top_bin, top_ver) = if backend == Some("hc") {
        (hc_bin.clone(), hc_version.clone())
    } else {
        (herdr_bin.clone(), herdr_version.clone())
    };

    json!({
        "installed": hc_bin.is_some() || herdr_bin.is_some(),
        "running": hc_running || herdr_running || !workspaces.is_empty(),
        "backend": backend,
        "hc": { "installed": hc_bin.is_some(), "running": hc_running, "bin": hc_bin, "version": hc_version },
        "herdr": { "installed": herdr_bin.is_some(), "running": herdr_running, "bin": herdr_bin, "version": herdr_version },
        "bin": top_bin,
        "version": top_ver,
        "workspaces": workspaces,
    })
}

pub fn resolve_herdr_agent_kind(runtime_id: &str, executor_agent: Option<&str>) -> &'static str {
    let lookup = |s: &str| -> Option<&'static str> {
        match s.trim().to_ascii_lowercase().as_str() {
            "claude-code" | "claude" => Some("claude"),
            "codex" => Some("codex"),
            "antigravity" | "agy" => Some("agy"),
            "opencode" => Some("opencode"),
            "kiro" => Some("kiro"),
            "hermes" => Some("hermes"),
            "grokbot" | "grok" => Some("grok"),
            "gemini" => Some("gemini"),
            "cursor" => Some("cursor"),
            "pi" => Some("pi"),
            _ => None,
        }
    };
    executor_agent
        .and_then(lookup)
        .or_else(|| lookup(runtime_id))
        .unwrap_or("claude")
}

pub struct HcStepExecutor {
    manual_waiters: Mutex<HashMap<String, oneshot::Sender<bool>>>,
    active_terminals: Mutex<HashSet<String>>,
}

impl Default for HcStepExecutor {
    fn default() -> Self {
        Self::new()
    }
}

impl HcStepExecutor {
    pub fn new() -> Self {
        Self {
            manual_waiters: Mutex::new(HashMap::new()),
            active_terminals: Mutex::new(HashSet::new()),
        }
    }

    fn key_for(step_id: &str, addr: &str) -> String {
        format!("{step_id}::{addr}")
    }
}

#[async_trait]
impl StepExecutor for HcStepExecutor {
    fn uses_headless_direct(&self) -> bool {
        false
    }

    async fn cancel_all(&self) {
        let addrs: Vec<String> = self
            .active_terminals
            .lock()
            .unwrap()
            .drain()
            .collect();
        if addrs.is_empty() {
            return;
        }
        let Some(hc_bin) = find_hc_binary() else {
            return;
        };
        for addr in addrs {
            let _ = run_cli_capture(
                Some(&hc_bin),
                &[
                    "interrupt".to_string(),
                    addr,
                    "--timeout".to_string(),
                    "2".to_string(),
                ],
                3_500,
            )
            .await;
        }
    }

    async fn resolve_terminal(&self, step_id: &str, address: Option<&str>, passed: bool) {
        let mut map = self.manual_waiters.lock().unwrap();
        if let Some(addr) = address.filter(|s| !s.is_empty()) {
            if let Some(tx) = map.remove(&Self::key_for(step_id, addr)) {
                let _ = tx.send(passed);
            }
        } else {
            let prefix = format!("{step_id}::");
            let matching_keys: Vec<String> = map
                .keys()
                .filter(|k| k.starts_with(&prefix))
                .cloned()
                .collect();
            for k in matching_keys {
                if let Some(tx) = map.remove(&k) {
                    let _ = tx.send(passed);
                }
            }
        }
    }

    async fn execute_agent(
        &self,
        req: AgentExecRequest,
        is_aborted: Arc<AtomicBool>,
        cb: Arc<dyn StepExecutorCallbacks>,
    ) -> AgentExecResult {
        let Some(hc_bin) = find_hc_binary() else {
            return AgentExecResult {
                ok: false,
                error: Some("Herdr Core (`hc`) binary not found.".to_string()),
                ..Default::default()
            };
        };

        let explicit_rt = get_step_executor_provider(&req.step);
        let eff_runtime = if !explicit_rt.is_empty() {
            explicit_rt
        } else {
            req.runtime_id.clone()
        };

        let clean_re = Regex::new(r"[^a-zA-Z0-9_-]").unwrap();
        let safe_step: String = clean_re
            .replace_all(&req.step_id, "_")
            .to_ascii_lowercase()
            .chars()
            .take(20)
            .collect();
        let safe_wf: String = clean_re
            .replace_all(
                if req.workflow_id.is_empty() {
                    "workflow"
                } else {
                    &req.workflow_id
                },
                "_",
            )
            .chars()
            .take(20)
            .collect();
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let tail_digits = format!("{:04}", nanos % 10000);
        let rand_byte = ((nanos >> 4) & 0xff) as u8;
        let term_name: String = format!("{safe_step}_{tail_digits}_{rand_byte:02x}")
            .chars()
            .take(31)
            .collect();

        let fallback_bin = resolve_herdr_agent_kind(
            &eff_runtime,
            req.step.pointer("/executor/agent").and_then(|v| v.as_str()),
        );
        let resolved_bin = req.binary.as_deref().unwrap_or(fallback_bin);
        let inv = build_provider_invocation(
            &eff_runtime,
            resolved_bin,
            &req.step,
            &req.prompt,
            Some(&req.profile),
            false,
        );
        for w in &inv.warnings {
            cb.on_log(&req.step_id, "warn", w).await;
        }

        let mut run_args = vec![
            "run".to_string(),
            "--bg".to_string(),
            "--json".to_string(),
            "--no-parent".to_string(),
            "--outlive-parent".to_string(),
            "--name".to_string(),
            term_name.clone(),
            "--cwd".to_string(),
            req.cwd.clone(),
            "--label".to_string(),
            format!("step={}", req.step_id),
            "--label".to_string(),
            format!("awf_step={}", req.step_id),
        ];
        if !req.workflow_id.is_empty() {
            run_args.push("--label".to_string());
            run_args.push(format!("workflow={safe_wf}"));
            run_args.push("--label".to_string());
            run_args.push(format!("awf_wf={safe_wf}"));
        }
        run_args.push("--".to_string());
        run_args.extend(inv.argv.clone());

        cb.on_log(
            &req.step_id,
            "info",
            &format!(
                "[Herdr Core] Launching persistent session \"{term_name}\" ({}{}{})",
                inv.kind,
                if inv.model.is_empty() {
                    String::new()
                } else {
                    format!(" · {}", inv.model)
                },
                if inv.effort.is_empty() {
                    String::new()
                } else {
                    format!(" · {}", inv.effort)
                },
            ),
        )
        .await;

        let (ok, code, data, stdout, stderr) =
            run_cli_capture(Some(&hc_bin), &run_args, 20_000).await;
        if !ok {
            let err_detail = if !stderr.is_empty() {
                stderr.clone()
            } else if !stdout.is_empty() {
                stdout.clone()
            } else {
                format!("exit {code}")
            };
            return AgentExecResult {
                ok: false,
                output_text: stdout,
                stderr,
                error: Some(format!("hc run failed: {err_detail}")),
                terminal_address: Some(term_name),
                ..Default::default()
            };
        }

        let term_addr = data
            .as_ref()
            .and_then(|d| d.get("address"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(&term_name)
            .to_string();
        let initial_turn = data
            .as_ref()
            .and_then(|d| d.get("turn"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0);

        // Immediately notify terminal attachment so UI opens tab live
        self.active_terminals
            .lock()
            .unwrap()
            .insert(term_addr.clone());
        cb.on_terminal_attached(TerminalAttachedEvent {
            call_id: req.call_id.clone(),
            step_id: req.step_id.clone(),
            address: term_addr.clone(),
            name: term_name.clone(),
            runtime: eff_runtime.clone(),
            model: if inv.model.is_empty() {
                None
            } else {
                Some(inv.model.clone())
            },
            label: req.title.clone(),
            tab_title: req.tab_title.clone(),
            is_judge: req.kind == AgentExecKind::Judge,
            for_each_index: req.for_each_index,
        })
        .await;

        if let Some(post_prompt) = inv.post_launch_prompt {
            if !is_aborted.load(Ordering::SeqCst) {
                let _ = run_cli_capture(
                    Some(&hc_bin),
                    &[
                        "wait".to_string(),
                        term_addr.clone(),
                        "--timeout".to_string(),
                        "15".to_string(),
                    ],
                    20_000,
                )
                .await;
            }
            if !is_aborted.load(Ordering::SeqCst) {
                let _ = run_cli_capture(
                    Some(&hc_bin),
                    &["send".to_string(), term_addr.clone(), post_prompt],
                    15_000,
                )
                .await;
            }
        }

        let (m_tx, mut m_rx) = oneshot::channel::<bool>();
        let key = Self::key_for(&req.step_id, &term_addr);
        self.manual_waiters.lock().unwrap().insert(key.clone(), m_tx);

        let deadline = if req.timeout_sec > 0 {
            Some(Instant::now() + Duration::from_secs(req.timeout_sec))
        } else {
            None
        };
        let mut saw_working = false;
        let mut last_blocked = false;
        let mut step_ok = false;
        let mut error_msg: Option<String> = None;
        let mut manual_override = false;
        let mut canceled_by_user = false;

        loop {
            if is_aborted.load(Ordering::SeqCst) {
                error_msg = Some("Aborted".to_string());
                canceled_by_user = true;
                break;
            }
            if let Some(dl) = deadline {
                if Instant::now() >= dl {
                    error_msg = Some(format!(
                        "Herdr session \"{term_addr}\" timed out after {}s",
                        req.timeout_sec
                    ));
                    break;
                }
            }

            tokio::select! {
                res = &mut m_rx => {
                    if let Ok(passed) = res {
                        manual_override = true;
                        step_ok = passed;
                        if !passed {
                            error_msg = Some(format!("Session \"{term_addr}\" marked failed by user."));
                        }
                        break;
                    }
                }
                _ = tokio::time::sleep(Duration::from_millis(450)) => {}
            }

            if is_aborted.load(Ordering::SeqCst) {
                error_msg = Some("Aborted".to_string());
                canceled_by_user = true;
                break;
            }

            let (g_ok, _, g_data, _, _) = run_cli_capture(
                Some(&hc_bin),
                &[
                    "get".to_string(),
                    term_addr.clone(),
                    "--json".to_string(),
                ],
                10_000,
            )
            .await;
            let Some(term) = g_data.filter(|d| g_ok && d.is_object()) else {
                continue;
            };

            let t_state = term.get("state").and_then(|v| v.as_str()).unwrap_or("");
            let t_status = term.get("status").and_then(|v| v.as_str()).unwrap_or("");
            let t_turn = term.get("turn").and_then(|v| v.as_u64()).unwrap_or(0);

            if t_status == "blocked" && !last_blocked {
                last_blocked = true;
                cb.on_agent_status(
                    &req.step_id,
                    "blocked",
                    Some(&format!("Terminal \"{term_addr}\" needs user input")),
                )
                .await;
            } else if t_status != "blocked" && last_blocked {
                last_blocked = false;
                cb.on_agent_status(&req.step_id, "running", None).await;
            }

            if t_state == "finished" {
                let exit_code = term.get("exit_code").and_then(|v| v.as_i64());
                let reason = term.get("reason").and_then(|v| v.as_str()).unwrap_or("");
                let reason_low = reason.to_ascii_lowercase();
                let was_stopped_reason = matches!(
                    reason_low.as_str(),
                    "killed" | "signal" | "interrupted" | "aborted" | "cancelled" | "canceled"
                );
                // Never mark an explicit non-zero exit code or killed/interrupted session as passed.
                let finished_cleanly = if was_stopped_reason {
                    false
                } else if let Some(code) = exit_code {
                    code == 0
                } else {
                    saw_working && t_turn > initial_turn
                };
                if finished_cleanly {
                    step_ok = true;
                } else {
                    step_ok = false;
                    if was_stopped_reason || matches!(exit_code, Some(130 | 143)) {
                        canceled_by_user = true;
                    }
                    let code_str = exit_code
                        .map(|c| c.to_string())
                        .unwrap_or_else(|| "unknown".to_string());
                    error_msg = Some(if !reason.is_empty() {
                        format!("Herdr session ended ({reason}, exit {code_str})")
                    } else {
                        format!("Herdr session exited with code {code_str}")
                    });
                }
                break;
            }

            if t_status == "working" {
                saw_working = true;
                continue;
            }

            if matches!(
                t_status,
                "error" | "failed" | "interrupted" | "cancelled" | "canceled" | "killed"
            ) {
                step_ok = false;
                if matches!(t_status, "interrupted" | "cancelled" | "canceled" | "killed") {
                    canceled_by_user = true;
                }
                error_msg = Some(format!("Herdr agent session ended with status \"{t_status}\"."));
                break;
            }

            if (saw_working || t_turn > initial_turn) && matches!(t_status, "done" | "idle") {
                tokio::time::sleep(Duration::from_millis(850)).await;
                let (r_ok, _, r_data, _, _) = run_cli_capture(
                    Some(&hc_bin),
                    &[
                        "get".to_string(),
                        term_addr.clone(),
                        "--json".to_string(),
                    ],
                    10_000,
                )
                .await;
                let recheck_state = r_data
                    .as_ref()
                    .filter(|_| r_ok)
                    .and_then(|d| d.get("state"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let recheck_status = r_data
                    .as_ref()
                    .filter(|_| r_ok)
                    .and_then(|d| d.get("status"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if recheck_state == "finished" || !matches!(recheck_status, "done" | "idle") {
                    continue;
                }
                step_ok = true;
                break;
            }
        }

        self.manual_waiters.lock().unwrap().remove(&key);
        let was_active = self.active_terminals.lock().unwrap().remove(&term_addr);
        if is_aborted.load(Ordering::SeqCst) {
            if was_active {
                let _ = run_cli_capture(
                    Some(&hc_bin),
                    &[
                        "interrupt".to_string(),
                        term_addr.clone(),
                        "--timeout".to_string(),
                        "2".to_string(),
                    ],
                    3_500,
                )
                .await;
            }
            return AgentExecResult {
                ok: false,
                error: Some("Aborted".to_string()),
                terminal_address: Some(term_addr),
                canceled_by_user: true,
                ..Default::default()
            };
        }

        let read_args = if req.kind == AgentExecKind::Judge {
            vec![
                "read".to_string(),
                "--lines".to_string(),
                "120".to_string(),
                term_addr.clone(),
            ]
        } else {
            vec!["read".to_string(), term_addr.clone()]
        };
        let (_, _, r_data, r_stdout, _) = run_cli_capture(Some(&hc_bin), &read_args, 15_000).await;
        let transcript = r_data
            .as_ref()
            .and_then(|d| d.as_str())
            .map(String::from)
            .unwrap_or(r_stdout);

        let clean_lines: Vec<String> = strip_ansi(&transcript)
            .split('\n')
            .map(|l| l.trim_end().to_string())
            .filter(|l| !l.trim().is_empty())
            .collect();

        let start_tail = clean_lines.len().saturating_sub(80);
        for line in &clean_lines[start_tail..] {
            cb.on_log(&req.step_id, if step_ok { "info" } else { "error" }, line)
                .await;
        }

        let joined = clean_lines.join("\n");
        let joined_chars: Vec<char> = joined.chars().collect();
        let detail_snippet: String = if joined_chars.len() > 600 {
            joined_chars[joined_chars.len() - 600..].iter().collect()
        } else {
            joined_chars.into_iter().collect()
        };

        let full_error = match error_msg {
            Some(e) if !step_ok && !detail_snippet.is_empty() => Some(format!("{e} — {detail_snippet}")),
            other => other,
        };

        let summary_msg = if step_ok {
            format!("[Herdr Core] Session \"{term_addr}\" completed")
        } else {
            format!(
                "[Herdr Core] Session \"{term_addr}\" failed: {}",
                full_error.as_deref().unwrap_or("")
            )
        };
        cb.on_log(&req.step_id, if step_ok { "ok" } else { "error" }, &summary_msg)
            .await;

        AgentExecResult {
            ok: step_ok,
            output_text: transcript,
            stderr: full_error.clone().unwrap_or_default(),
            error: full_error,
            terminal_address: Some(term_addr),
            manual_override,
            canceled_by_user,
        }
    }
}

/// Sync helper used by `POST /api/run-step` when `useHerdr == true` (supports `hc` or TUI `herdr`).
pub fn run_step_in_herdr_sync(
    step: &Value,
    cwd: &str,
    resolved_prompt: &str,
    runtime_id: &str,
    workflow_id: &str,
    session: Option<&str>,
    workspace_id: Option<&str>,
    timeout_ms: u64,
    logs: &mut Vec<String>,
) -> Value {
    let status = get_herdr_status(session);
    if status.get("installed").and_then(|v| v.as_bool()) != Some(true) {
        return json!({
            "ok": false,
            "skipped": true,
            "reason": "Herdr (hc / herdr) is not installed",
        });
    }
    if status.get("running").and_then(|v| v.as_bool()) != Some(true) {
        return json!({
            "ok": false,
            "skipped": true,
            "reason": "No active Herdr server session (open Herdr app or run `hc server start` / `herdr`)",
        });
    }

    let explicit_rt = get_step_executor_provider(step);
    let eff_runtime = if !explicit_rt.is_empty() {
        explicit_rt
    } else {
        runtime_id.to_string()
    };
    let backend = status.get("backend").and_then(|v| v.as_str()).unwrap_or("");
    let step_id = step.get("id").and_then(|v| v.as_str()).unwrap_or("step");
    let step_name = step.get("name").and_then(|v| v.as_str()).unwrap_or(step_id);
    let prompt_text = if resolved_prompt.trim().is_empty() {
        format!("Execute workflow step \"{step_name}\".")
    } else {
        resolved_prompt.to_string()
    };

    if backend == "hc" && session.filter(|s| !s.is_empty()).is_none() {
        let hc_bin = find_hc_binary();
        let timeout_sec = if timeout_ms > 0 { (timeout_ms / 1000).max(10) } else { 0 };
        let fallback_kind = resolve_herdr_agent_kind(
            &eff_runtime,
            step.pointer("/executor/agent").and_then(|v| v.as_str()),
        );
        let inv = build_provider_invocation(&eff_runtime, fallback_kind, step, &prompt_text, None, false);
        let clean_re = Regex::new(r"[^a-zA-Z0-9_-]").unwrap();
        let safe_step: String = clean_re.replace_all(step_id, "_").to_ascii_lowercase().chars().take(20).collect();
        let safe_wf: String = clean_re.replace_all(if workflow_id.is_empty() { "workflow" } else { workflow_id }, "_").chars().take(20).collect();
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
        let term_name: String = format!("{safe_step}_{:04}_{:02x}", nanos % 10000, (nanos >> 4) & 0xff).chars().take(31).collect();

        logs.push(format!("  [Herdr Core] Spawning terminal \"{term_name}\" ({}) in {cwd}…", inv.kind));
        let mut args = vec![
            "run", "--bg", "--json", "--no-parent", "--outlive-parent",
            "--name", &term_name, "--cwd", cwd,
        ];
        let lbl1 = format!("step={step_id}");
        let lbl2 = format!("awf_step={step_id}");
        args.extend(["--label", &lbl1, "--label", &lbl2]);
        let lbl3 = format!("workflow={safe_wf}");
        let lbl4 = format!("awf_wf={safe_wf}");
        if !workflow_id.is_empty() {
            args.extend(["--label", &lbl3, "--label", &lbl4]);
        }
        args.push("--");
        for a in &inv.argv {
            args.push(a.as_str());
        }
        let (ok, _, data, stdout, stderr) = run_cli_sync_json(hc_bin.as_deref(), &args, 20_000);
        if !ok {
            return json!({
                "ok": false,
                "backend": "hc",
                "agentName": term_name,
                "kind": inv.kind,
                "error": format!("hc run failed: {}", if stderr.is_empty() { stdout } else { stderr }),
            });
        }
        let term_addr = data
            .as_ref()
            .and_then(|d| d.get("address"))
            .and_then(|v| v.as_str())
            .unwrap_or(&term_name)
            .to_string();

        if let Some(ref p) = inv.post_launch_prompt {
            let _ = run_cli_sync_json(hc_bin.as_deref(), &["wait", &term_addr, "--timeout", "15"], 20_000);
            let (sok, _, _, sout, serr) = run_cli_sync_json(hc_bin.as_deref(), &["send", &term_addr, p], 15_000);
            if !sok {
                return json!({
                    "ok": false,
                    "backend": "hc",
                    "agentName": term_addr,
                    "kind": inv.kind,
                    "error": format!("hc send failed: {}", if serr.is_empty() { sout } else { serr }),
                });
            }
        }

        let (wok, _, _, wout, werr) = if timeout_sec > 0 {
            let t_sec_s = timeout_sec.to_string();
            logs.push(format!("  [Herdr Core] Waiting for \"{term_addr}\" (timeout {timeout_sec}s)…"));
            run_cli_sync_json(
                hc_bin.as_deref(),
                &["wait", &term_addr, "--timeout", &t_sec_s],
                timeout_ms + 10_000,
            )
        } else {
            logs.push(format!("  [Herdr Core] Waiting for \"{term_addr}\" (no timeout)…"));
            run_cli_sync_json(hc_bin.as_deref(), &["wait", &term_addr], 0)
        };
        let (_, _, r_data, r_stdout, _) = run_cli_sync_json(hc_bin.as_deref(), &["read", &term_addr], 15_000);
        let raw_tx = r_data
            .as_ref()
            .and_then(|d| d.as_str())
            .map(String::from)
            .unwrap_or(r_stdout);
        let transcript = strip_ansi(&raw_tx);
        let blocked_re = Regex::new(r"(?i)needs_you|blocked|approval|permission").unwrap();
        let blocked = blocked_re.is_match(&wout);
        logs.push(format!(
            "  [Herdr Core] Terminal \"{term_addr}\" settled ({})",
            if blocked { "needs input" } else if wok { "done" } else { "timeout/error" }
        ));
        let clipped_tx: String = {
            let c: Vec<char> = transcript.chars().collect();
            if c.len() > 4000 { c[c.len() - 4000..].iter().collect() } else { c.into_iter().collect() }
        };
        return json!({
            "ok": wok && !blocked,
            "blocked": blocked,
            "backend": "hc",
            "paneId": term_addr,
            "agentName": term_addr,
            "kind": inv.kind,
            "agentState": if blocked { "blocked" } else if wok { "done" } else { "failed" },
            "transcript": clipped_tx,
            "error": if wok { Value::Null } else { Value::String(if werr.is_empty() { wout } else { werr }) },
        });
    }

    // Herdr TUI fallback
    let herdr_bin = find_herdr_binary();
    let run_herdr = |args: &[&str], t_ms: u64| {
        let mut full = Vec::new();
        if let Some(s) = session.filter(|x| !x.is_empty()) {
            full.push("--session");
            full.push(s);
        }
        full.extend_from_slice(args);
        run_cli_sync_json(herdr_bin.as_deref(), &full, t_ms)
    };

    let mut target_ws = workspace_id
        .map(String::from)
        .or_else(|| {
            status
                .pointer("/workspaces/0/id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(String::from)
        });
    if target_ws.is_none() {
        logs.push(format!("  [Herdr] Creating workspace at {cwd}…"));
        let (_, _, w_data, _, _) = run_herdr(&["workspace", "create", "--cwd", cwd], 15_000);
        target_ws = w_data.as_ref().and_then(|d| {
            d.pointer("/result/workspace/workspace_id")
                .or_else(|| d.pointer("/result/workspace_id"))
                .or_else(|| d.get("workspace_id"))
                .and_then(|v| v.as_str())
                .map(String::from)
        });
        if target_ws.is_none() {
            return json!({
                "ok": false,
                "skipped": true,
                "reason": "No active Herdr workspace found and auto-create failed",
            });
        }
    }
    let ws_id = target_ws.unwrap();
    let kind = resolve_herdr_agent_kind(
        &eff_runtime,
        step.pointer("/executor/agent").and_then(|v| v.as_str()),
    );
    let safe_re = Regex::new(r"[^a-z0-9_-]+").unwrap();
    let step_lower = step_id.to_ascii_lowercase();
    let base_nm = safe_re.replace_all(&step_lower, "_");
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let agent_name: String = format!("{}_{:04}", &base_nm[..base_nm.len().min(24)], nanos % 10000)
        .chars()
        .take(31)
        .collect();
    let label: String = format!("awf:{step_id}").chars().take(28).collect();

    logs.push(format!("  [Herdr] Creating tab in workspace {ws_id} (cwd={cwd})…"));
    let (tok, _, t_data, tout, terr) = run_herdr(
        &["tab", "create", "--workspace", &ws_id, "--cwd", cwd, "--label", &label, "--no-focus"],
        15_000,
    );
    if !tok {
        return json!({ "ok": false, "error": format!("herdr tab create failed: {}", if terr.is_empty() { tout } else { terr }) });
    }
    let pane_id = t_data.as_ref().and_then(|d| {
        d.pointer("/result/pane/pane_id")
            .or_else(|| d.pointer("/result/tab/pane_id"))
            .or_else(|| d.pointer("/result/pane_id"))
            .or_else(|| d.get("pane_id"))
            .and_then(|v| v.as_str())
            .map(String::from)
    });
    let Some(pid) = pane_id else {
        return json!({ "ok": false, "error": format!("Could not extract pane_id from Herdr response: {tout}") });
    };

    logs.push(format!("  [Herdr] Starting agent \"{agent_name}\" (--kind {kind}) in pane {pid}…"));
    let (sok, _, _, sout, serr) = run_herdr(
        &["agent", "start", &agent_name, "--kind", kind, "--pane", &pid, "--timeout", "60000"],
        65_000,
    );
    if !sok {
        return json!({
            "ok": false, "paneId": pid, "agentName": agent_name, "kind": kind,
            "error": format!("herdr agent start failed: {}", if serr.is_empty() { sout } else { serr }),
        });
    }

    logs.push(format!("  [Herdr] Submitting step prompt to {agent_name} and waiting for completion…"));
    let (pok, _, p_data, pout, perr) = if timeout_ms > 0 {
        let tms = timeout_ms.to_string();
        run_herdr(
            &["agent", "prompt", &agent_name, &prompt_text, "--wait", "--timeout", &tms],
            timeout_ms + 10_000,
        )
    } else {
        run_herdr(
            &["agent", "prompt", &agent_name, &prompt_text, "--wait"],
            0,
        )
    };
    let (_, _, rd_data, rd_out, _) = run_herdr(
        &["agent", "read", &agent_name, "--source", "recent-unwrapped", "--lines", "80"],
        15_000,
    );
    let transcript = rd_data
        .as_ref()
        .and_then(|d| {
            d.as_str()
                .or_else(|| d.pointer("/result/text").and_then(|v| v.as_str()))
                .or_else(|| d.pointer("/result/output").and_then(|v| v.as_str()))
        })
        .map(String::from)
        .unwrap_or(rd_out);
    let agent_state = p_data
        .as_ref()
        .and_then(|d| {
            d.pointer("/result/status")
                .or_else(|| d.pointer("/result/agent/status"))
                .and_then(|v| v.as_str())
        })
        .unwrap_or(if pok { "done" } else { "failed" })
        .to_string();
    logs.push(format!("  [Herdr] Agent \"{agent_name}\" finished with state={agent_state} (pane {pid})"));
    let c: Vec<char> = transcript.chars().collect();
    let clipped: String = if c.len() > 4000 { c[c.len() - 4000..].iter().collect() } else { c.into_iter().collect() };
    json!({
        "ok": pok && agent_state != "blocked",
        "blocked": agent_state == "blocked",
        "backend": "herdr",
        "paneId": pid,
        "agentName": agent_name,
        "kind": kind,
        "agentState": agent_state,
        "transcript": clipped,
        "error": if pok { Value::Null } else { Value::String(if perr.is_empty() { pout } else { perr }) },
    })
}
