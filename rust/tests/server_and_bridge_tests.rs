use awf::server::{bind_listener, build_router, ServerOptions, ServerState};
use awf::spec::spec_meta;
use serde_json::{json, Value};
use std::io::Write;
use std::process::Stdio;
use std::time::{Duration, Instant};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;

// ---------------------------------------------------------------------------
// Minimal HTTP/1.1 client helper for real TCP integration tests
// ---------------------------------------------------------------------------

async fn http_request(
    port: u16,
    method: &str,
    path: &str,
    body: Option<&Value>,
) -> (u16, String) {
    let mut stream = TcpStream::connect(format!("127.0.0.1:{port}"))
        .await
        .expect("connect to ephemeral awf server");
    let body_str = body.map(|b| b.to_string()).unwrap_or_default();
    let req = if body.is_some() {
        format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body_str}",
            body_str.len()
        )
    } else {
        format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
        )
    };
    stream.write_all(req.as_bytes()).await.unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.unwrap();
    let txt = String::from_utf8_lossy(&raw).to_string();
    let (head, resp_body) = txt.split_once("\r\n\r\n").unwrap_or((&txt, ""));
    let status = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    (status, resp_body.to_string())
}

// ---------------------------------------------------------------------------
// 1. `awf serve` HTTP + SSE + Checkpoint + Path Traversal Tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn server_routes_sse_human_gate_and_abort() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path().to_path_buf();
    std::fs::write(root.join("index.html"), "<html><body>awf-test</body></html>").unwrap();
    std::fs::create_dir_all(root.join(".git")).unwrap();
    std::fs::write(root.join(".git/config"), "secret").unwrap();

    let opts = ServerOptions {
        host: "127.0.0.1".into(),
        port: 0,
        auto_port: false,
        root: root.clone(),
        detect: false,
        scheduler: false,
        workflows_dirs: vec![root.clone()],
        mode: "dry-run".into(),
    };
    let state = ServerState::new(&opts);
    let router = build_router(state);
    let listener = bind_listener("127.0.0.1", 0, false).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });

    // Basic routes & security guards
    let (st, health) = http_request(port, "GET", "/api/health", None).await;
    assert_eq!(st, 200, "health: {health}");
    let hv: Value = serde_json::from_str(&health).unwrap();
    assert_eq!(hv["ok"], true);

    let (st, html) = http_request(port, "GET", "/", None).await;
    assert_eq!(st, 200);
    assert!(html.contains("awf-test"));

    let (st, _) = http_request(port, "GET", "/../etc/passwd", None).await;
    assert_eq!(st, 403, "path traversal must return 403");

    let (st, _) = http_request(port, "GET", "/.git/config", None).await;
    assert_eq!(st, 404, "dotfile access must return 404");

    let (st, fs_body) = http_request(port, "GET", "/api/fs", None).await;
    assert_eq!(st, 200, "fs: {fs_body}");
    let fs_v: Value = serde_json::from_str(&fs_body).unwrap();
    assert!(fs_v["entries"].is_array());

    let (st, trig_body) = http_request(port, "GET", "/api/triggers", None).await;
    assert_eq!(st, 200, "triggers: {trig_body}");

    let (st, agents_body) = http_request(port, "GET", "/api/agents", None).await;
    assert_eq!(st, 200, "agents: {agents_body}");
    let av: Value = serde_json::from_str(&agents_body).unwrap();
    assert!(av["runtimes"].is_object());

    // Open SSE stream BEFORE launching workflow with human gate
    let mut sse_stream = TcpStream::connect(format!("127.0.0.1:{port}")).await.unwrap();
    let sse_req = format!("GET /api/events HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept: text/event-stream\r\n\r\n");
    sse_stream.write_all(sse_req.as_bytes()).await.unwrap();
    let mut sse_reader = BufReader::new(sse_stream);

    // Read HTTP response headers
    loop {
        let mut line = String::new();
        sse_reader.read_line(&mut line).await.unwrap();
        if line == "\r\n" || line.is_empty() {
            break;
        }
    }

    let wf_doc = json!({
        "specVersion": spec_meta().spec_version,
        "kind": "AgenticWorkflow",
        "metadata": { "id": "srv-human-test", "name": "Srv Human Test" },
        "steps": [{
            "id": "s1",
            "name": "Step One",
            "trigger": { "type": "manual" },
            "verification": [{ "id": "human_gate", "type": "human", "prompt": "Approve step 1?" }],
            "transitions": { "on_pass": { "goto": "END" } }
        }]
    });
    let (st, run_resp) = http_request(
        port,
        "POST",
        "/api/workflows/run",
        Some(&json!({
            "doc": wf_doc,
            "mode": "dry-run",
            "cwd": root.to_string_lossy(),
        })),
    )
    .await;
    assert_eq!(st, 202, "run: {run_resp}");
    let run_id = serde_json::from_str::<Value>(&run_resp).unwrap()["runId"]
        .as_str()
        .unwrap()
        .to_string();

    // Wait for `gate.waiting_human` SSE event
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut saw_human = false;
    while Instant::now() < deadline {
        let mut line = String::new();
        let r = tokio::time::timeout(Duration::from_secs(5), sse_reader.read_line(&mut line)).await;
        if let Ok(Ok(n)) = r {
            if n == 0 {
                break;
            }
            if line.contains("gate.waiting_human") && line.contains(&run_id) {
                saw_human = true;
                break;
            }
        }
    }
    assert!(saw_human, "expected gate.waiting_human SSE event for {run_id}");

    // Submit approve decision
    let (st, dec_resp) = http_request(
        port,
        "POST",
        &format!("/api/runs/{run_id}/decision"),
        Some(&json!({ "stepId": "s1", "decision": "approve", "comment": "lgtm" })),
    )
    .await;
    assert_eq!(st, 200, "decision: {dec_resp}");

    // Wait for run.completed SSE event
    let mut saw_completed = false;
    while Instant::now() < deadline {
        let mut line = String::new();
        let r = tokio::time::timeout(Duration::from_secs(5), sse_reader.read_line(&mut line)).await;
        if let Ok(Ok(n)) = r {
            if n == 0 {
                break;
            }
            if line.contains("run.completed") && line.contains(&run_id) {
                saw_completed = true;
                break;
            }
        }
    }
    assert!(saw_completed, "expected run.completed SSE event for {run_id}");

    // Verify checkpoint was saved
    let cp_qs = format!("/api/checkpoint?dir={}", root.to_string_lossy());
    let (st, cp_body) = http_request(port, "GET", &cp_qs, None).await;
    assert_eq!(st, 200, "checkpoint: {cp_body}");
    let cpv: Value = serde_json::from_str(&cp_body).unwrap();
    assert_eq!(cpv["checkpoint"]["status"], "completed");

    // Start a second run and abort it
    let (st, run2) = http_request(
        port,
        "POST",
        "/api/workflows/run",
        Some(&json!({ "doc": wf_doc, "mode": "dry-run", "cwd": root.to_string_lossy() })),
    )
    .await;
    assert_eq!(st, 202);
    let run2_id = serde_json::from_str::<Value>(&run2).unwrap()["runId"]
        .as_str()
        .unwrap()
        .to_string();
    tokio::time::sleep(Duration::from_millis(100)).await;
    let (st, abort_resp) = http_request(port, "POST", &format!("/api/runs/{run2_id}/abort"), Some(&json!({}))).await;
    assert_eq!(st, 200, "abort: {abort_resp}");

    srv.abort();
}

// ---------------------------------------------------------------------------
// 2. `awf bridge --stdio` Bidirectional NDJSON Subprocess Tests
// ---------------------------------------------------------------------------

struct BridgeClient {
    child: tokio::process::Child,
    stdin: tokio::process::ChildStdin,
    lines: tokio::sync::mpsc::UnboundedReceiver<Value>,
    next_id: i64,
}

impl BridgeClient {
    async fn spawn() -> Self {
        let bin = env!("CARGO_BIN_EXE_awf");
        let mut child = tokio::process::Command::new(bin)
            .args(["bridge", "--stdio"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn awf bridge --stdio");
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            while let Ok(n) = reader.read_line(&mut line).await {
                if n == 0 {
                    break;
                }
                if let Ok(v) = serde_json::from_str::<Value>(line.trim()) {
                    let _ = tx.send(v);
                }
                line.clear();
            }
        });
        Self {
            child,
            stdin,
            lines: rx,
            next_id: 1,
        }
    }

    async fn send_json(&mut self, v: &Value) {
        let mut s = v.to_string();
        s.push('\n');
        self.stdin.write_all(s.as_bytes()).await.unwrap();
        self.stdin.flush().await.unwrap();
    }

    async fn next_msg(&mut self, timeout_secs: u64) -> Option<Value> {
        tokio::time::timeout(Duration::from_secs(timeout_secs), self.lines.recv())
            .await
            .ok()
            .flatten()
    }

    async fn call(&mut self, method: &str, params: Value) -> Value {
        let id = self.next_id;
        self.next_id += 1;
        self.send_json(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))
            .await;
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            if let Some(msg) = self.next_msg(5).await {
                if msg.get("id").and_then(|v| v.as_i64()) == Some(id) && (msg.get("result").is_some() || msg.get("error").is_some()) {
                    return msg;
                }
            }
        }
        panic!("timeout waiting for RPC reply to {method}");
    }
}

#[tokio::test]
async fn bridge_stdio_reverse_rpc_human_gate_stop_and_clean_eof() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path().to_path_buf();
    let wf_yaml = format!(
        "specVersion: \"{}\"\nkind: AgenticWorkflow\nmetadata:\n  id: bridge-live\n  name: Bridge Live\nsteps:\n  - id: s1\n    name: S1\n    trigger:\n      type: manual\n    instructions: Run step 1\n    transitions:\n      on_pass:\n        goto: END\n",
        spec_meta().spec_version
    );
    std::fs::create_dir_all(root.join(".agenticWorkflows")).unwrap();
    std::fs::write(root.join(".agenticWorkflows/bridge-live.yaml"), &wf_yaml).unwrap();

    let mut client = BridgeClient::spawn().await;

    // Expect webhook.ready notification
    let ready = client.next_msg(5).await.expect("webhook.ready");
    assert_eq!(ready["method"], "webhook.ready");

    // Register workspace, parse & list
    let r_reg = client
        .call("workspace.register", json!({ "workspaceKey": "ws1", "workspaceId": "w1", "cwd": root.to_string_lossy() }))
        .await;
    assert_eq!(r_reg["result"]["ok"], true);

    let r_parse = client.call("workflow.parse", json!({ "yaml": wf_yaml })).await;
    assert_eq!(r_parse["result"]["doc"]["metadata"]["id"], "bridge-live");

    let r_list = client.call("workflow.list", json!({ "workspaceKey": "ws1", "cwd": root.to_string_lossy() })).await;
    assert_eq!(r_list["result"]["files"].as_array().unwrap().len(), 1);

    // Live workflow with reverse-RPC executor.run_agent + executor.agent_attached
    let live_doc = json!({
        "specVersion": spec_meta().spec_version,
        "kind": "AgenticWorkflow",
        "metadata": { "id": "bridge-live", "name": "Bridge Live" },
        "steps": [{
            "id": "s1",
            "name": "Step One",
            "trigger": { "type": "manual" },
            "instructions": "Do it",
            "transitions": { "on_pass": { "goto": "END" } }
        }]
    });
    let r_start = client
        .call(
            "run.start",
            json!({
                "workspaceKey": "ws1",
                "workspaceId": "w1",
                "workspaceCwd": root.to_string_lossy(),
                "doc": live_doc,
                "mode": "live",
                "providersCatalog": [{ "id": "claude-code", "name": "Claude", "available": true, "models": ["sonnet"], "efforts": ["medium"] }]
            }),
        )
        .await;
    assert!(r_start["result"]["runId"].is_string(), "run.start: {r_start}");

    let mut saw_completed_snap = false;
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        let Some(msg) = client.next_msg(5).await else { break; };
        if msg.get("method").and_then(|v| v.as_str()) == Some("executor.run_agent") {
            let rpc_id = msg["id"].clone();
            // Send nested agent attachment notification before returning result
            client
                .send_json(&json!({
                    "jsonrpc": "2.0",
                    "method": "executor.agent_attached",
                    "params": {
                        "workspaceKey": "ws1",
                        "stepId": "s1",
                        "recordOnStepCard": true,
                        "agent": { "agentId": "ag_123", "title": "S1", "provider": "claude-code", "model": "sonnet" }
                    }
                }))
                .await;
            client
                .send_json(&json!({
                    "jsonrpc": "2.0",
                    "id": rpc_id,
                    "result": { "ok": true, "outputText": "finished step 1", "agentId": "ag_123" }
                }))
                .await;
        } else if msg.get("method").and_then(|v| v.as_str()) == Some("run.snapshot") {
            let snap = &msg["params"]["snapshot"];
            if snap["status"] == "completed" {
                assert_eq!(snap["stepAgents"]["s1"]["agentId"], "ag_123");
                saw_completed_snap = true;
                break;
            }
        }
    }
    assert!(saw_completed_snap, "expected completed run.snapshot");

    // Human gate flow via bridge
    let human_doc = json!({
        "specVersion": spec_meta().spec_version,
        "kind": "AgenticWorkflow",
        "metadata": { "id": "bridge-human", "name": "Bridge Human" },
        "steps": [{
            "id": "h1",
            "trigger": { "type": "manual" },
            "verification": [{ "id": "human_gate", "type": "human", "prompt": "Confirm?" }],
            "transitions": { "on_pass": { "goto": "END" } }
        }]
    });
    let _ = client
        .call("run.start", json!({ "workspaceKey": "ws1", "workspaceCwd": root.to_string_lossy(), "doc": human_doc, "mode": "dry-run" }))
        .await;

    let mut prompt_seen = false;
    let h_deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < h_deadline {
        let Some(msg) = client.next_msg(5).await else { break; };
        if msg.get("method").and_then(|v| v.as_str()) == Some("run.snapshot") {
            if let Some(obj) = msg["params"]["snapshot"]["humanPrompts"].as_object() {
                if !obj.is_empty() {
                    prompt_seen = true;
                    break;
                }
            }
        }
    }
    assert!(prompt_seen, "expected humanPrompts in snapshot");

    let h_dec = client
        .call("run.human_decision", json!({ "workspaceKey": "ws1", "stepId": "h1", "decision": "approve", "comment": "ok" }))
        .await;
    assert_eq!(h_dec["result"]["ok"], true);

    let mut human_done = false;
    for _ in 0..30 {
        if let Some(msg) = client.next_msg(2).await {
            if msg["method"] == "run.snapshot" && msg["params"]["snapshot"]["status"] == "completed" {
                human_done = true;
                break;
            }
        }
    }
    assert!(human_done, "human workflow did not complete");

    // Close stdin and verify clean exit within 3s
    let BridgeClient { mut child, stdin, .. } = client;
    drop(stdin);
    let status = tokio::time::timeout(Duration::from_secs(3), child.wait())
        .await
        .expect("bridge must exit promptly on stdin EOF")
        .unwrap();
    assert!(status.success(), "bridge exited with {status}");
}

// ---------------------------------------------------------------------------
// 3. `awf run --detach` CLI Subprocess + Control Commands Test
// ---------------------------------------------------------------------------

#[test]
fn detached_run_human_decision_completes_cleanly() {
    let bin = env!("CARGO_BIN_EXE_awf");
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let wf_path = root.join("detach.yaml");
    std::fs::write(
        &wf_path,
        format!(
            "specVersion: \"{}\"\nkind: AgenticWorkflow\nmetadata:\n  id: detach-test\n  name: Detach Test\nsteps:\n  - id: s1\n    trigger:\n      type: manual\n    verification:\n      - id: human_gate\n        type: human\n        prompt: Approve detached?\n    transitions:\n      on_pass:\n        goto: END\n",
            spec_meta().spec_version
        ),
    )
    .unwrap();

    let start = std::process::Command::new(bin)
        .args([
            "run",
            "--workflow",
            wf_path.to_str().unwrap(),
            "--mode",
            "dry-run",
            "--detach",
            "--json",
            "--cwd",
            root.to_str().unwrap(),
        ])
        .output()
        .expect("spawn detached run");
    assert!(start.status.success(), "stderr: {}", String::from_utf8_lossy(&start.stderr));
    let info: Value = serde_json::from_slice(&start.stdout).expect("detached json output");
    assert_eq!(info["ok"], true);
    let run_id = info["runId"].as_str().unwrap().to_string();
    let state_file = info["stateFile"].as_str().unwrap().to_string();

    // Wait for waiting_human
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut awaiting = false;
    while Instant::now() < deadline {
        if let Ok(raw) = std::fs::read_to_string(&state_file) {
            if let Ok(st) = serde_json::from_str::<Value>(&raw) {
                if st["humanPrompts"].as_object().map(|m| !m.is_empty()).unwrap_or(false) {
                    awaiting = true;
                    break;
                }
            }
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    assert!(awaiting, "detached run never entered humanPrompts state");

    let dec = std::process::Command::new(bin)
        .args([
            "run",
            "decision",
            &run_id,
            "--step",
            "s1",
            "--decision",
            "approve",
            "--cwd",
            root.to_str().unwrap(),
        ])
        .output()
        .expect("send detached decision");
    assert!(dec.status.success(), "decision stderr: {}", String::from_utf8_lossy(&dec.stderr));

    let mut completed = false;
    while Instant::now() < deadline {
        if let Ok(raw) = std::fs::read_to_string(&state_file) {
            if let Ok(st) = serde_json::from_str::<Value>(&raw) {
                if st["status"] == "completed" {
                    completed = true;
                    break;
                }
            }
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    assert!(completed, "detached run did not complete after decision");
    let _ = std::io::stdout().flush();
}

// ---------------------------------------------------------------------------
// 4. Regression Tests: Stop Settles Running Steps, Missing Outputs Fail,
//    External Agent Stop Aborts Without Auto-Retry, and Process-Group Kill
// ---------------------------------------------------------------------------

#[tokio::test]
async fn bridge_stop_settles_running_steps_and_missing_outputs_fail_in_live_mode() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path().to_path_buf();
    let mut client = BridgeClient::spawn().await;

    let ready = client.next_msg(5).await.expect("webhook.ready");
    assert_eq!(ready["method"], "webhook.ready");

    let providers_cat = json!([{
        "id": "claude-code",
        "name": "Claude",
        "available": true,
        "models": ["sonnet"],
        "efforts": ["medium"]
    }]);

    // Part A: Agent exits ok:true WITHOUT producing declared output -> MUST fail, never pass!
    let missing_out_doc = json!({
        "specVersion": spec_meta().spec_version,
        "kind": "AgenticWorkflow",
        "metadata": { "id": "missing-output-test", "name": "Missing Output Test" },
        "steps": [{
            "id": "s1",
            "name": "Generate Analysis",
            "trigger": { "type": "manual" },
            "executor": { "effort": "medium" },
            "outputs": [{ "name": "FS_Analysis_001.md" }],
            "transitions": { "on_pass": { "goto": "END" } }
        }]
    });
    let r_a = client
        .call(
            "run.start",
            json!({
                "workspaceKey": "ws_out",
                "workspaceCwd": root.to_string_lossy(),
                "doc": missing_out_doc,
                "mode": "live",
                "providersCatalog": providers_cat,
            }),
        )
        .await;
    assert!(r_a["result"]["runId"].is_string());

    let mut final_a: Option<Value> = None;
    let deadline_a = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline_a {
        let Some(msg) = client.next_msg(5).await else { break; };
        if msg.get("method").and_then(|v| v.as_str()) == Some("executor.run_agent") {
            let rpc_id = msg["id"].clone();
            // Do NOT write FS_Analysis_001.md on disk!
            client
                .send_json(&json!({
                    "jsonrpc": "2.0",
                    "id": rpc_id,
                    "result": { "ok": true, "outputText": "I stopped early without writing file", "agentId": "ag_miss" }
                }))
                .await;
        } else if msg.get("method").and_then(|v| v.as_str()) == Some("run.snapshot") {
            let snap = msg["params"]["snapshot"].clone();
            if snap["status"] == "failed" || snap["status"] == "completed" {
                final_a = Some(snap);
                break;
            }
        }
    }
    let snap_a = final_a.expect("expected terminal snapshot for missing output run");
    assert_eq!(snap_a["status"], "failed", "missing output must fail workflow: {snap_a}");
    assert_eq!(snap_a["stepStatus"]["s1"], "failed", "missing output step must be failed, never passed");
    let has_missing_log = snap_a["logs"]
        .as_array()
        .unwrap()
        .iter()
        .any(|l| l["msg"].as_str().unwrap_or("").contains("missing required output file on disk"));
    assert!(has_missing_log, "expected missing output error in logs: {}", snap_a["logs"]);

    // Part B: Binary output file (.pptx with non-UTF8 bytes) created on disk -> MUST pass!
    let bin_out_doc = json!({
        "specVersion": spec_meta().spec_version,
        "kind": "AgenticWorkflow",
        "metadata": { "id": "binary-output-test", "name": "Binary Output Test" },
        "steps": [{
            "id": "s1",
            "name": "Generate Deck",
            "trigger": { "type": "manual" },
            "executor": { "effort": "medium" },
            "outputs": [{ "name": "FS_Deck_001.pptx" }],
            "transitions": { "on_pass": { "goto": "END" } }
        }]
    });
    let _ = client
        .call(
            "run.start",
            json!({
                "workspaceKey": "ws_bin",
                "workspaceCwd": root.to_string_lossy(),
                "doc": bin_out_doc,
                "mode": "live",
                "providersCatalog": providers_cat,
            }),
        )
        .await;
    let mut final_b: Option<Value> = None;
    let deadline_b = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline_b {
        let Some(msg) = client.next_msg(5).await else { break; };
        if msg.get("method").and_then(|v| v.as_str()) == Some("executor.run_agent") {
            std::fs::write(root.join("FS_Deck_001.pptx"), &[0x50, 0x4b, 0x03, 0x04, 0xff, 0xfe, 0x80]).unwrap();
            let rpc_id = msg["id"].clone();
            client
                .send_json(&json!({
                    "jsonrpc": "2.0",
                    "id": rpc_id,
                    "result": { "ok": true, "outputText": "wrote pptx", "agentId": "ag_bin" }
                }))
                .await;
        } else if msg.get("method").and_then(|v| v.as_str()) == Some("run.snapshot") {
            let snap = msg["params"]["snapshot"].clone();
            if snap["status"] == "completed" || snap["status"] == "failed" {
                final_b = Some(snap);
                break;
            }
        }
    }
    let snap_b = final_b.expect("expected terminal snapshot for binary output run");
    assert_eq!(snap_b["status"], "completed", "binary output on disk should pass: {snap_b}");
    assert_eq!(snap_b["stepStatus"]["s1"], "passed");

    // Part C: User clicks Stop (`run.stop`, even with different workspaceKey matched via runId)
    // -> cancels active call AND settles stepStatus["s1"] from "running" to "idle"!
    let stop_doc = json!({
        "specVersion": spec_meta().spec_version,
        "kind": "AgenticWorkflow",
        "metadata": { "id": "stop-test", "name": "Stop Test" },
        "steps": [{
            "id": "s1",
            "name": "Long Step",
            "trigger": { "type": "manual" },
            "executor": { "effort": "medium" },
            "transitions": { "on_pass": { "goto": "END" } }
        }]
    });
    let r_c = client
        .call(
            "run.start",
            json!({
                "workspaceKey": "ws_real_path",
                "workspaceCwd": root.to_string_lossy(),
                "doc": stop_doc,
                "mode": "live",
                "providersCatalog": providers_cat,
            }),
        )
        .await;
    let stop_run_id = r_c["result"]["runId"].as_str().unwrap().to_string();

    let mut pending_agent_rpc_id: Option<Value> = None;
    let deadline_c = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline_c {
        let Some(msg) = client.next_msg(5).await else { break; };
        if msg.get("method").and_then(|v| v.as_str()) == Some("executor.run_agent") {
            pending_agent_rpc_id = Some(msg["id"].clone());
            break;
        }
    }
    let agent_rpc_id = pending_agent_rpc_id.expect("expected executor.run_agent before stop");

    // Send run.stop with a DIFFERENT workspaceKey ("default") + runId to test runId fallback too!
    let stop_id = client.next_id;
    client.next_id += 1;
    client
        .send_json(&json!({
            "jsonrpc": "2.0",
            "id": stop_id,
            "method": "run.stop",
            "params": { "workspaceKey": "default", "runId": stop_run_id }
        }))
        .await;

    let mut saw_cancel_call = false;
    let mut stop_reply: Option<Value> = None;
    while Instant::now() < deadline_c && (!saw_cancel_call || stop_reply.is_none()) {
        let Some(msg) = client.next_msg(5).await else { break; };
        if msg.get("method").and_then(|v| v.as_str()) == Some("executor.cancel_call") {
            saw_cancel_call = true;
            client
                .send_json(&json!({
                    "jsonrpc": "2.0",
                    "id": agent_rpc_id,
                    "result": { "ok": false, "error": "Run aborted" }
                }))
                .await;
        } else if msg.get("id").and_then(|v| v.as_i64()) == Some(stop_id) {
            stop_reply = Some(msg);
        }
    }
    assert!(saw_cancel_call, "run.stop must emit executor.cancel_call");
    let sr = stop_reply.expect("expected run.stop response");
    assert_eq!(sr["result"]["ok"], true);
    assert_eq!(sr["result"]["snapshot"]["status"], "aborted");
    assert_eq!(
        sr["result"]["snapshot"]["stepStatus"]["s1"], "idle",
        "stopped step must settle out of running immediately"
    );

    // Part D: Agent stopped directly in Paseo UI (`canceledByUser: true`) on a step with retry loop
    // -> must abort immediately without auto-retrying!
    let retry_doc = json!({
        "specVersion": spec_meta().spec_version,
        "kind": "AgenticWorkflow",
        "metadata": { "id": "ext-cancel-test", "name": "Ext Cancel Test" },
        "steps": [{
            "id": "s1",
            "name": "Retryable Step",
            "trigger": { "type": "manual" },
            "executor": { "effort": "medium" },
            "transitions": {
                "on_pass": { "goto": "END" },
                "on_fail": { "goto": "s1", "bounds": { "max": 3 } }
            }
        }]
    });
    let _ = client
        .call(
            "run.start",
            json!({
                "workspaceKey": "ws_ext_cancel",
                "workspaceCwd": root.to_string_lossy(),
                "doc": retry_doc,
                "mode": "live",
                "providersCatalog": providers_cat,
            }),
        )
        .await;
    let mut agent_calls = 0usize;
    let mut final_d: Option<Value> = None;
    let deadline_d = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline_d {
        let Some(msg) = client.next_msg(5).await else { break; };
        if msg.get("method").and_then(|v| v.as_str()) == Some("executor.run_agent") {
            agent_calls += 1;
            let rpc_id = msg["id"].clone();
            client
                .send_json(&json!({
                    "jsonrpc": "2.0",
                    "id": rpc_id,
                    "result": {
                        "ok": false,
                        "canceledByUser": true,
                        "error": "Agent session stopped (user_canceled)",
                        "agentId": "ag_stopped"
                    }
                }))
                .await;
        } else if msg.get("method").and_then(|v| v.as_str()) == Some("run.snapshot") {
            let snap = msg["params"]["snapshot"].clone();
            if snap["workspaceKey"] == "ws_ext_cancel"
                || msg["params"]["workspaceKey"] == "ws_ext_cancel"
            {
                if snap["status"] == "aborted" || snap["status"] == "failed" || snap["status"] == "completed" {
                    final_d = Some(snap);
                    break;
                }
            }
        }
    }
    let snap_d = final_d.expect("expected aborted snapshot on external agent cancel");
    assert_eq!(agent_calls, 1, "must NOT auto-retry when user stopped the agent");
    assert_eq!(snap_d["status"], "aborted");
    assert_eq!(snap_d["stepStatus"]["s1"], "idle", "no step may remain running after abort");

    let BridgeClient { mut child, stdin, .. } = client;
    drop(stdin);
    let _ = tokio::time::timeout(Duration::from_secs(3), child.wait()).await;
}

#[cfg(unix)]
#[tokio::test]
async fn streaming_command_abort_kills_process_group_without_hanging_on_grandchild_pipes() {
    use awf::engine::executors::run_streaming_command;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    let abort_flag = Arc::new(AtomicBool::new(false));
    let flag_clone = Arc::clone(&abort_flag);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(180)).await;
        flag_clone.store(true, Ordering::SeqCst);
    });

    let started = Instant::now();
    let args = vec!["-c".to_string(), "(sleep 30) & sleep 30".to_string()];
    let out = run_streaming_command("/bin/sh", &args, "", None, Some(abort_flag), |_, _| {}).await;
    let elapsed = started.elapsed();

    assert!(out.aborted, "expected command to report aborted=true");
    assert!(!out.ok, "aborted command must not be ok");
    assert!(
        elapsed < Duration::from_secs(3),
        "abort with grandchild holding stdout took too long: {elapsed:?}"
    );
}

#[tokio::test]
async fn bridge_run_state_restores_disk_checkpoint_after_restart() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();

    // Pre-populate a saved checkpoint on disk (simulating a previous run before restart)
    let cp = awf::engine::checkpoint::create_checkpoint_payload(&json!({
        "runId": "run_prev_1",
        "workflowId": "persist-wf",
        "filePath": root.join(".agenticWorkflows/persist-wf.yaml").to_string_lossy(),
        "mode": "live",
        "status": "paused",
        "varValues": { "feature": "billing" },
        "stepStatus": { "s1": "passed", "s2": "running" },
        "completedSteps": ["s1"],
        "currentStepId": "s2"
    }));
    awf::engine::checkpoint::save_checkpoint(root, &cp).unwrap();

    // Fresh bridge process (empty in-memory active_runs / last_snapshots)
    let mut client = BridgeClient::spawn().await;
    let st = client
        .call(
            "run.state",
            json!({
                "workspaceKey": "ws_fresh",
                "cwd": root.to_string_lossy(),
                "workflowId": "persist-wf",
            }),
        )
        .await;
    let snap = &st["result"]["snapshot"];
    assert_eq!(snap["workflowId"], "persist-wf");
    assert_eq!(snap["stepStatus"]["s1"], "passed");
    assert_eq!(snap["stepStatus"]["s2"], "idle", "stale running step must be settled to idle after restart");
    assert_eq!(snap["varValues"]["feature"], "billing");
    assert_eq!(snap["resumable"], true);

    let BridgeClient { mut child, stdin, .. } = client;
    drop(stdin);
    let _ = tokio::time::timeout(Duration::from_secs(3), child.wait()).await;
}
