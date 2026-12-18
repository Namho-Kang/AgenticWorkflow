use async_trait::async_trait;
use awf::bridge::run_bridge_stdio;
use awf::detached::{
    launch_detached_run, run_detached_worker, write_detached_command, DetachedRunSpec,
};
use awf::engine::checkpoint::{
    create_checkpoint_payload, load_checkpoint, resolve_checkpoint_dir, save_checkpoint,
};
use awf::engine::cron::matches_cron;
use awf::engine::executors::{
    get_herdr_status, CliStepExecutor, HcStepExecutor, StepExecutor,
};
use awf::engine::runner::{
    execute_workflow, make_run_id, EscalationDecision, EscalationPromptRequest,
    HumanGateDecision, HumanGateRequest, RunnerCallbacks, RuntimeEvent, WorkflowRunOptions,
};
use awf::env_detect::{detect_environment, scan_all_runtime_agents};
use awf::installer::{
    compile_openui_library_spec, compile_workflow_to_a2ui_envelopes,
    compile_workflow_to_openui_lang, install_skills, install_workflow_to_target,
};
use awf::server::{run_serve, ServerOptions};
use awf::spec::{load_runtime_registry, read_default_spec_version};
use awf::triggers::discover_triggerable_workflows;
use awf::yaml_doc::{
    atomic_write, expand_user_path, parse_yaml_to_json, scan_workflow_dir, stringify_yaml,
    validate_workflow_doc,
};
use chrono::Utc;
use clap::{Args, Parser, Subcommand};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[derive(Parser)]
#[command(
    name = "awf",
    version,
    about = "AgenticWorkflow unified Rust server, CLI/daemon runner, and DAG execution engine"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Start the AgenticWorkflow local Studio HTTP & SSE server
    Serve {
        #[arg(long)]
        host: Option<String>,
        #[arg(long)]
        port: Option<u16>,
        #[arg(long = "auto-port")]
        auto_port: bool,
        #[arg(long = "no-detect")]
        no_detect: bool,
        #[arg(long = "no-scheduler")]
        no_scheduler: bool,
        #[arg(long = "workflows-dir")]
        workflows_dirs: Vec<PathBuf>,
        #[arg(long, default_value = "dry-run")]
        mode: String,
        #[arg(long)]
        root: Option<PathBuf>,
    },
    /// Run a workflow headless, detached (for Herdr), or send control commands to a detached run
    Run(RunArgs),
    /// Run headless cron trigger scheduler daemon
    Daemon {
        #[arg(long = "dir")]
        dirs: Vec<PathBuf>,
        #[arg(long, default_value = "dry-run")]
        mode: String,
        #[arg(long)]
        herdr: bool,
        #[arg(long = "no-herdr")]
        no_herdr: bool,
        #[arg(long)]
        runtime: Option<String>,
        #[arg(long = "tick-ms", default_value_t = 20000)]
        tick_ms: u64,
    },
    /// Discover or evaluate workflow triggers
    Triggers {
        #[command(subcommand)]
        action: TriggersAction,
    },
    /// Validate one or more AgenticWorkflow YAML files
    Validate {
        files: Vec<PathBuf>,
        #[arg(short = 'r', long = "runtime")]
        runtime: Option<String>,
        #[arg(short = 'p', long = "profiles")]
        profiles: Option<PathBuf>,
        #[arg(long)]
        strict: bool,
        #[arg(long)]
        json: bool,
    },
    /// Scan local CLIs, models, agents, and workspace lists
    Env {
        #[arg(long, default_value = ".")]
        project: PathBuf,
        #[arg(long, default_value = "env-profile.json")]
        out: PathBuf,
        #[arg(long)]
        config: Option<PathBuf>,
        #[arg(long)]
        stdout: bool,
        #[arg(long = "agents-only")]
        agents_only: bool,
        #[arg(long = "no-ollama")]
        no_ollama: bool,
        #[arg(long)]
        json: bool,
    },
    /// YAML parse/scan/write/stringify utilities
    Yaml {
        #[command(subcommand)]
        action: YamlAction,
    },
    /// Read or write workflow run checkpoints
    Checkpoint {
        #[command(subcommand)]
        action: CheckpointAction,
    },
    /// Install workflows or skills into runtime directories
    Install {
        #[command(subcommand)]
        action: InstallAction,
    },
    /// Convert AgenticWorkflow YAML into A2UI or OpenUI formats
    Export {
        #[arg(short = 'f', long = "format", default_value = "a2ui")]
        format: String,
        #[arg(short = 'w', long = "workflow", default_value = "examples/workflow.yaml")]
        workflow: PathBuf,
        #[arg(short = 'o', long = "out")]
        out: Option<PathBuf>,
    },
    /// Bidirectional NDJSON JSON-RPC 2.0 daemon for Paseo plugin
    Bridge {
        #[arg(long)]
        stdio: bool,
    },
}

#[derive(Args)]
struct RunArgs {
    #[command(subcommand)]
    sub: Option<RunSubcommand>,
    #[arg(long)]
    once: Option<PathBuf>,
    #[arg(long)]
    workflow: Option<PathBuf>,
    #[arg(long = "doc-json")]
    doc_json: Option<String>,
    #[arg(long, default_value = "dry-run")]
    mode: String,
    #[arg(long)]
    executor: Option<String>,
    #[arg(long)]
    herdr: bool,
    #[arg(long = "no-herdr")]
    no_herdr: bool,
    #[arg(long)]
    runtime: Option<String>,
    #[arg(long)]
    cwd: Option<PathBuf>,
    #[arg(long = "var")]
    vars: Vec<String>,
    #[arg(long = "start-step")]
    start_step: Option<String>,
    #[arg(long)]
    resume: bool,
    #[arg(long)]
    json: bool,
    #[arg(long)]
    detach: bool,
    #[arg(long)]
    worker: Option<PathBuf>,
    #[arg(long = "trigger-payload")]
    trigger_payload: Option<String>,
}

#[derive(Subcommand)]
enum RunSubcommand {
    Decision {
        run_id: String,
        #[arg(long)]
        step: String,
        #[arg(long)]
        gate: Option<String>,
        #[arg(long, default_value = "approve")]
        decision: String,
        #[arg(long, default_value = "")]
        comment: String,
        #[arg(long, default_value = ".")]
        cwd: PathBuf,
    },
    Escalate {
        run_id: String,
        #[arg(long)]
        step: String,
        #[arg(long, default_value = "continue")]
        action: String,
        #[arg(long, default_value = "")]
        comment: String,
        #[arg(long, default_value = ".")]
        cwd: PathBuf,
    },
    ResolveTerminal {
        run_id: String,
        #[arg(long)]
        step: String,
        #[arg(long)]
        terminal: Option<String>,
        #[arg(long, default_value = "passed")]
        outcome: String,
        #[arg(long, default_value = ".")]
        cwd: PathBuf,
    },
    Abort {
        run_id: String,
        #[arg(long, default_value = ".")]
        cwd: PathBuf,
    },
}

#[derive(Subcommand)]
enum TriggersAction {
    List {
        #[arg(long = "dir")]
        dirs: Vec<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    CheckCron {
        #[arg(long)]
        cron: String,
        #[arg(long)]
        tz: Option<String>,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum YamlAction {
    Parse { file: PathBuf },
    ParseText {
        text: Option<String>,
        #[arg(long)]
        stdin: bool,
    },
    Scan { dir: PathBuf },
    Write {
        file: PathBuf,
        content: Option<String>,
        #[arg(long)]
        text: Option<String>,
    },
    Stringify,
    ResolveVars {
        #[arg(long = "sources-json")]
        sources_json: Option<String>,
        #[arg(long)]
        file: Option<PathBuf>,
        #[arg(long = "base-dir", default_value = ".")]
        base_dir: PathBuf,
    },
    LsDirs {
        #[arg(long)]
        path: Option<String>,
        #[arg(long, default_value = ".")]
        cwd: PathBuf,
    },
    InspectArtifacts {
        #[arg(long)]
        step: String,
        #[arg(long)]
        file: Option<PathBuf>,
        #[arg(long = "doc-json")]
        doc_json: Option<String>,
        #[arg(long = "vars-json")]
        vars_json: Option<String>,
        #[arg(long, default_value = ".")]
        cwd: PathBuf,
    },
    ReadArtifact {
        #[arg(long)]
        path: String,
        #[arg(long, default_value = ".")]
        cwd: PathBuf,
        #[arg(long = "max-bytes", default_value_t = 262144)]
        max_bytes: usize,
    },
}

#[derive(Subcommand)]
enum CheckpointAction {
    Get {
        #[arg(long, default_value = ".")]
        cwd: PathBuf,
        #[arg(long)]
        workflow: Option<String>,
        #[arg(long)]
        json: bool,
    },
    Set {
        #[arg(long, default_value = ".")]
        cwd: PathBuf,
        #[arg(long)]
        json: Option<String>,
    },
    Active {
        #[arg(long, default_value = ".")]
        cwd: PathBuf,
        #[arg(long)]
        workflow: Option<String>,
    },
}

#[derive(Subcommand)]
enum InstallAction {
    Workflow {
        #[arg(short = 'r', long = "runtime")]
        runtime: Option<String>,
        #[arg(short = 'w', long = "workflow", default_value = "examples/workflow.yaml")]
        workflow: PathBuf,
        #[arg(short = 't', long = "target", default_value = ".")]
        target: PathBuf,
        #[arg(short = 'p', long = "profiles")]
        profiles: Option<PathBuf>,
        #[arg(long = "with-skills")]
        with_skills: bool,
        #[arg(long = "dry-run")]
        dry_run: bool,
        #[arg(long)]
        print: bool,
        #[arg(long = "skip-validate")]
        skip_validate: bool,
        #[arg(long = "list-runtimes")]
        list_runtimes: bool,
        #[arg(long)]
        json: bool,
    },
    Skill {
        #[arg(short = 'k', long = "skill", default_value = "all")]
        skill: String,
        #[arg(short = 'p', long = "provider", alias = "runtime")]
        provider: Option<String>,
        #[arg(long)]
        all: bool,
        #[arg(short = 'g', long = "global")]
        global: bool,
        #[arg(short = 's', long = "scope", default_value = "project")]
        scope: String,
        #[arg(short = 't', long = "target")]
        target: Option<PathBuf>,
        #[arg(long = "dry-run")]
        dry_run: bool,
    },
}

fn read_stdin_all() -> String {
    let mut s = String::new();
    let _ = std::io::stdin().read_to_string(&mut s);
    s
}

fn parse_var_pairs(pairs: &[String]) -> Map<String, Value> {
    let mut m = Map::new();
    for p in pairs {
        if let Some(eq) = p.find('=') {
            let k = p[..eq].trim();
            let v = &p[eq + 1..];
            if !k.is_empty() {
                m.insert(k.to_string(), Value::String(v.to_string()));
            }
        }
    }
    m
}

struct CliRunnerCallbacks {
    json_ndjson: bool,
}

#[async_trait]
impl RunnerCallbacks for CliRunnerCallbacks {
    async fn on_event(&self, event: RuntimeEvent, _track_on_card: bool, _parent_run_id: Option<&str>) {
        if self.json_ndjson {
            println!("{}", serde_json::to_string(&event).unwrap());
        } else {
            match event.event_type.as_str() {
                "run.started" => println!("[awf] Started run {}", event.run_id),
                "step.started" => {
                    println!("[{}] started", event.step_id.as_deref().unwrap_or(""));
                }
                "step.log" => {
                    if let Some(msg) = event.payload.as_ref().and_then(|p| p.get("message")).and_then(|v| v.as_str()) {
                        println!("  [{}] {msg}", event.step_id.as_deref().unwrap_or(""));
                    }
                }
                "step.passed" => println!("[{}] passed", event.step_id.as_deref().unwrap_or("")),
                "step.failed" => {
                    let msg = event.payload.as_ref().and_then(|p| p.get("message")).and_then(|v| v.as_str()).unwrap_or("");
                    eprintln!("[{}] failed: {msg}", event.step_id.as_deref().unwrap_or(""));
                }
                "run.completed" => println!("[awf] Completed cleanly."),
                "run.failed" | "run.aborted" => {
                    let msg = event.payload.as_ref().and_then(|p| p.get("reason")).and_then(|v| v.as_str()).unwrap_or("");
                    eprintln!("[awf] {}: {msg}", event.event_type);
                }
                _ => {}
            }
        }
    }

    async fn wait_human_gate(&self, _req: HumanGateRequest) -> Option<HumanGateDecision> {
        None
    }

    async fn wait_human_escalation(
        &self,
        _req: EscalationPromptRequest,
    ) -> Option<EscalationDecision> {
        None
    }
}

#[tokio::main]
async fn main() {
    let cli = Cli::parse();
    match cli.command {
        Commands::Serve {
            host,
            port,
            auto_port,
            no_detect,
            no_scheduler,
            workflows_dirs,
            mode,
            root,
        } => {
            let mut opts = ServerOptions::default();
            if let Some(h) = host {
                opts.host = h;
            }
            if let Some(p) = port {
                opts.port = p;
            }
            opts.auto_port = auto_port;
            opts.detect = !no_detect;
            opts.scheduler = !no_scheduler;
            opts.workflows_dirs = workflows_dirs;
            opts.mode = if mode == "live" { "live".into() } else { "dry-run".into() };
            if let Some(r) = root {
                opts.root = r;
            }
            if let Err(e) = run_serve(opts).await {
                eprintln!("Server error: {e}");
                std::process::exit(1);
            }
        }
        Commands::Bridge { stdio: _ } => {
            if let Err(e) = run_bridge_stdio().await {
                eprintln!("Bridge error: {e}");
                std::process::exit(1);
            }
        }
        Commands::Run(rargs) => {
            if let Some(sub) = rargs.sub {
                let res = match sub {
                    RunSubcommand::Decision {
                        run_id,
                        step,
                        gate,
                        decision,
                        comment,
                        cwd,
                    } => {
                        let resolved = std::fs::canonicalize(&cwd).unwrap_or(cwd);
                        write_detached_command(
                            &resolved,
                            &run_id,
                            &json!({
                                "action": "decision",
                                "stepId": step,
                                "gateId": gate,
                                "decision": decision,
                                "comment": comment,
                            }),
                        )
                    }
                    RunSubcommand::Escalate {
                        run_id,
                        step,
                        action,
                        comment,
                        cwd,
                    } => {
                        let resolved = std::fs::canonicalize(&cwd).unwrap_or(cwd);
                        write_detached_command(
                            &resolved,
                            &run_id,
                            &json!({
                                "action": "escalate",
                                "stepId": step,
                                "escalateAction": action,
                                "comment": comment,
                            }),
                        )
                    }
                    RunSubcommand::ResolveTerminal {
                        run_id,
                        step,
                        terminal,
                        outcome,
                        cwd,
                    } => {
                        let resolved = std::fs::canonicalize(&cwd).unwrap_or(cwd);
                        write_detached_command(
                            &resolved,
                            &run_id,
                            &json!({
                                "action": "resolve-terminal",
                                "stepId": step,
                                "terminal": terminal,
                                "outcome": outcome,
                            }),
                        )
                    }
                    RunSubcommand::Abort { run_id, cwd } => {
                        let resolved = std::fs::canonicalize(&cwd).unwrap_or(cwd);
                        write_detached_command(&resolved, &run_id, &json!({ "action": "abort" }))
                    }
                };
                match res {
                    Ok(v) => println!("{}", serde_json::to_string(&v).unwrap()),
                    Err(e) => {
                        eprintln!("{e}");
                        std::process::exit(1);
                    }
                }
                return;
            }

            if let Some(worker_dir) = rargs.worker {
                if let Err(e) = run_detached_worker(&worker_dir).await {
                    eprintln!("Worker error: {e}");
                    std::process::exit(1);
                }
                return;
            }

            let file_path = rargs.once.or(rargs.workflow);
            let doc = if let Some(dj) = rargs.doc_json {
                match serde_json::from_str::<Value>(&dj) {
                    Ok(v) => v,
                    Err(e) => {
                        eprintln!("Invalid --doc-json: {e}");
                        std::process::exit(1);
                    }
                }
            } else if let Some(ref fp) = file_path {
                match std::fs::read_to_string(fp)
                    .map_err(|e| e.to_string())
                    .and_then(|raw| parse_yaml_to_json(&raw))
                {
                    Ok(v) => v,
                    Err(e) => {
                        eprintln!("Error loading {}: {e}", fp.display());
                        std::process::exit(1);
                    }
                }
            } else {
                eprintln!("Usage: awf run --once <workflow.yaml> [--mode live|dry-run]");
                std::process::exit(1);
            };

            let cwd_buf = rargs
                .cwd
                .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
            let resolved_cwd = std::fs::canonicalize(&cwd_buf).unwrap_or(cwd_buf);
            let vars = parse_var_pairs(&rargs.vars);
            let payload = rargs
                .trigger_payload
                .as_deref()
                .and_then(|s| serde_json::from_str::<Value>(s).ok());
            let mode = if rargs.mode == "live" { "live".into() } else { "dry-run".into() };
            let exec_mode = rargs.executor.unwrap_or_else(|| {
                if rargs.herdr && !rargs.no_herdr { "hc".into() } else { "cli".into() }
            });

            if rargs.detach {
                let spec = DetachedRunSpec {
                    run_id: make_run_id("herdr"),
                    file_path: file_path.map(|p| p.to_string_lossy().to_string()),
                    doc,
                    mode,
                    executor: exec_mode,
                    runtime_id: rargs.runtime,
                    cwd: resolved_cwd.to_string_lossy().to_string(),
                    variables: vars,
                    payload,
                    start_step_id: rargs.start_step,
                    resume: rargs.resume,
                };
                match launch_detached_run(spec) {
                    Ok(info) => {
                        println!("{}", serde_json::to_string(&info).unwrap());
                        return;
                    }
                    Err(e) => {
                        eprintln!("Failed launching detached run: {e}");
                        std::process::exit(1);
                    }
                }
            }

            let use_hc = exec_mode == "hc"
                && mode == "live"
                && get_herdr_status(None).pointer("/hc/running").and_then(|v| v.as_bool()) == Some(true);
            let executor: Arc<dyn StepExecutor> = if use_hc {
                Arc::new(HcStepExecutor::new())
            } else {
                Arc::new(CliStepExecutor)
            };
            let is_aborted = Arc::new(AtomicBool::new(false));
            let cbs = Arc::new(CliRunnerCallbacks { json_ndjson: rargs.json });

            let opts = WorkflowRunOptions {
                run_id: make_run_id("cli"),
                mode: mode.clone(),
                runtime_id: rargs.runtime,
                cwd: Some(resolved_cwd.to_string_lossy().to_string()),
                base_dir: file_path
                    .as_deref()
                    .and_then(|p| p.parent())
                    .map(|p| p.to_string_lossy().to_string()),
                repo_root: Some(resolved_cwd.to_string_lossy().to_string()),
                variables: vars,
                payload,
                start_step_id: rargs.start_step,
                initial_completed_steps: Vec::new(),
                initial_retry_counts: HashMap::new(),
                initial_step_run_counts: HashMap::new(),
                auto_approve_human_in_dry_run: mode != "live",
                executor_catalog_override: None,
                depth: 0,
                track_on_card: true,
                parent_run_id: None,
            };

            let res = execute_workflow(doc, opts, executor, cbs, is_aborted).await;
            if !res.ok {
                std::process::exit(1);
            }
        }
        Commands::Daemon {
            dirs,
            mode,
            herdr,
            no_herdr,
            runtime,
            tick_ms,
        } => {
            let eff_mode = if mode == "live" { "live".to_string() } else { "dry-run".to_string() };
            let use_herdr = herdr && !no_herdr;
            let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
            let mut fired_buckets: HashMap<String, Instant> = HashMap::new();
            let mut interval = tokio::time::interval(Duration::from_millis(tick_ms.max(1000)));
            let abort_signal = Arc::new(AtomicBool::new(false));
            let abort_sig_c = Arc::clone(&abort_signal);
            tokio::spawn(async move {
                let _ = tokio::signal::ctrl_c().await;
                abort_sig_c.store(true, Ordering::SeqCst);
            });

            println!(
                "[awf daemon] Started (mode={eff_mode}, herdr={use_herdr}, tick={}ms)",
                tick_ms
            );
            while !abort_signal.load(Ordering::SeqCst) {
                interval.tick().await;
                let now = Utc::now();
                let now_inst = Instant::now();
                fired_buckets.retain(|_, t| now_inst.duration_since(*t) < Duration::from_secs(7200));

                let disc = discover_triggerable_workflows(&dirs);
                for sched in disc.schedules {
                    if !matches_cron(&sched.cron, now, sched.timezone.as_deref()) {
                        continue;
                    }
                    let Some(bucket) = awf::engine::cron::format_minute_bucket(
                        now,
                        sched.timezone.as_deref(),
                    ) else {
                        continue;
                    };
                    let key = format!("{}|{}|{bucket}", sched.workflow_id, sched.step_id);
                    if fired_buckets.contains_key(&key) {
                        continue;
                    }
                    fired_buckets.insert(key, now_inst);

                    if let Some(wf) = disc.workflows.iter().find(|w| w.file_path == sched.file_path) {
                        let exec_impl: Arc<dyn StepExecutor> = if use_herdr
                            && eff_mode == "live"
                            && get_herdr_status(None).pointer("/hc/running").and_then(|v| v.as_bool()) == Some(true)
                        {
                            Arc::new(HcStepExecutor::new())
                        } else {
                            Arc::new(CliStepExecutor)
                        };
                        let cbs = Arc::new(CliRunnerCallbacks { json_ndjson: false });
                        let opts = WorkflowRunOptions {
                            run_id: make_run_id("sched"),
                            mode: eff_mode.clone(),
                            runtime_id: runtime.clone(),
                            cwd: Some(cwd.to_string_lossy().to_string()),
                            base_dir: Path::new(&wf.file_path).parent().map(|p| p.to_string_lossy().to_string()),
                            repo_root: Some(cwd.to_string_lossy().to_string()),
                            variables: Map::new(),
                            payload: Some(json!({
                                "schedule": {
                                    "cron": sched.cron,
                                    "timezone": sched.timezone,
                                    "triggeredAt": now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                                }
                            })),
                            start_step_id: Some(sched.step_id.clone()),
                            initial_completed_steps: Vec::new(),
                            initial_retry_counts: HashMap::new(),
                            initial_step_run_counts: HashMap::new(),
                            auto_approve_human_in_dry_run: eff_mode != "live",
                            executor_catalog_override: None,
                            depth: 0,
                            track_on_card: true,
                            parent_run_id: None,
                        };
                        let ab = Arc::clone(&abort_signal);
                        let doc_c = wf.doc.clone();
                        tokio::spawn(async move {
                            let _ = execute_workflow(doc_c, opts, exec_impl, cbs, ab).await;
                        });
                    }
                }
            }
        }
        Commands::Triggers { action } => match action {
            TriggersAction::List { dirs, json: as_json } => {
                let disc = discover_triggerable_workflows(&dirs);
                if as_json {
                    let wf_summaries: Vec<Value> = disc
                        .workflows
                        .iter()
                        .map(|w| json!({ "id": w.id, "name": w.name, "filePath": w.file_path }))
                        .collect();
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&json!({
                            "schedules": disc.schedules,
                            "webhooks": disc.webhooks,
                            "workflows": wf_summaries,
                        }))
                        .unwrap()
                    );
                } else {
                    println!(
                        "Workflows: {}, Schedules: {}, Webhooks: {}",
                        disc.workflows.len(),
                        disc.schedules.len(),
                        disc.webhooks.len()
                    );
                    for s in &disc.schedules {
                        println!("  [schedule] {}::{} ({})", s.workflow_id, s.step_id, s.cron);
                    }
                    for w in &disc.webhooks {
                        println!("  [webhook]  {}::{} ({})", w.workflow_id, w.step_id, w.path);
                    }
                }
            }
            TriggersAction::CheckCron { cron, tz, json: as_json } => {
                let now = Utc::now();
                let matches = matches_cron(&cron, now, tz.as_deref());
                let bucket = awf::engine::cron::format_minute_bucket(now, tz.as_deref());
                if as_json {
                    println!("{}", json!({ "matches": matches, "bucket": bucket, "cron": cron }));
                } else {
                    println!("matches={matches} bucket={}", bucket.unwrap_or_default());
                }
            }
        },
        Commands::Validate {
            files,
            runtime,
            profiles,
            strict,
            json: json_out,
        } => {
            let registry = match load_runtime_registry(profiles.as_deref(), None) {
                Ok(r) => r,
                Err(e) => {
                    eprintln!("Error: {e}");
                    std::process::exit(1);
                }
            };
            if let Some(rt) = runtime.as_deref() {
                if registry.get("runtimes").and_then(|r| r.get(rt)).is_none() {
                    eprintln!("Error: Unknown runtime \"{rt}\"");
                    std::process::exit(1);
                }
            }
            let targets = if files.is_empty() {
                vec![PathBuf::from("examples/workflow.yaml")]
            } else {
                files
            };
            let def_ver = read_default_spec_version(None);
            let mut results = Vec::new();
            let mut total_errors = 0usize;
            let mut total_warnings = 0usize;

            for file in &targets {
                let mut diags = Vec::new();
                if !file.exists() {
                    diags.push(awf::yaml_doc::Diagnostic {
                        severity: "error".into(),
                        code: "E_FILE_NOT_FOUND".into(),
                        path: file.to_string_lossy().into(),
                        message: format!("Workflow file not found: {}", file.display()),
                    });
                } else {
                    match std::fs::read_to_string(file) {
                        Ok(raw) => match parse_yaml_to_json(&raw) {
                            Ok(doc) => {
                                diags = validate_workflow_doc(
                                    &doc,
                                    runtime.as_deref(),
                                    &registry,
                                    Some(&def_ver),
                                );
                            }
                            Err(e) => diags.push(awf::yaml_doc::Diagnostic {
                                severity: "error".into(),
                                code: "E_YAML_PARSE".into(),
                                path: "root".into(),
                                message: e,
                            }),
                        },
                        Err(e) => diags.push(awf::yaml_doc::Diagnostic {
                            severity: "error".into(),
                            code: "E_FILE_NOT_FOUND".into(),
                            path: file.to_string_lossy().into(),
                            message: e.to_string(),
                        }),
                    }
                }
                let errs = diags.iter().filter(|d| d.severity == "error").count();
                let warns = diags.iter().filter(|d| d.severity == "warning").count();
                total_errors += errs;
                total_warnings += warns;
                results.push(json!({
                    "file": file.to_string_lossy(),
                    "errors": errs,
                    "warnings": warns,
                    "diagnostics": diags,
                }));
            }

            let ok = total_errors == 0 && (!strict || total_warnings == 0);
            if json_out {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({ "ok": ok, "results": results })).unwrap()
                );
            } else {
                for r in &results {
                    println!("Validating: {}", r["file"].as_str().unwrap_or(""));
                    if let Some(arr) = r["diagnostics"].as_array() {
                        for d in arr {
                            let sev = d["severity"].as_str().unwrap_or("");
                            let tag = if sev == "error" { "ERROR" } else { "WARN " };
                            println!(
                                "  {tag} [{}] {} — {}",
                                d["code"].as_str().unwrap_or(""),
                                d["path"].as_str().unwrap_or(""),
                                d["message"].as_str().unwrap_or("")
                            );
                        }
                    }
                    println!(
                        "  Result: {} error(s), {} warning(s)\n",
                        r["errors"].as_u64().unwrap_or(0),
                        r["warnings"].as_u64().unwrap_or(0)
                    );
                }
            }
            if !ok {
                std::process::exit(1);
            }
        }
        Commands::Env {
            project,
            out,
            config,
            stdout,
            agents_only,
            no_ollama,
            json: as_json,
        } => {
            if agents_only {
                let res = scan_all_runtime_agents(Some(&project), None);
                println!("{}", serde_json::to_string_pretty(&res).unwrap());
                return;
            }
            let profile = detect_environment(&project, config.as_deref(), no_ollama);
            let txt = format!("{}\n", serde_json::to_string_pretty(&profile).unwrap());
            if stdout || as_json {
                print!("{txt}");
            } else if let Err(e) = atomic_write(&out, &txt) {
                eprintln!("Failed writing {}: {e}", out.display());
                std::process::exit(1);
            } else {
                println!("Wrote environment profile to {}", out.display());
            }
        }
        Commands::Yaml { action } => match action {
            YamlAction::Parse { file } => match std::fs::read_to_string(&file) {
                Ok(raw) => match parse_yaml_to_json(&raw) {
                    Ok(v) => println!("{}", serde_json::to_string(&v).unwrap()),
                    Err(e) => {
                        eprintln!("{e}");
                        std::process::exit(1);
                    }
                },
                Err(e) => {
                    eprintln!("Error reading {}: {e}", file.display());
                    std::process::exit(1);
                }
            },
            YamlAction::ParseText { text, stdin: _ } => {
                let raw = text.unwrap_or_else(read_stdin_all);
                match parse_yaml_to_json(&raw) {
                    Ok(v) if v.is_object() => println!("{}", serde_json::to_string(&v).unwrap()),
                    Ok(_) => {
                        eprintln!("YAML root must be a mapping object.");
                        std::process::exit(1);
                    }
                    Err(e) => {
                        eprintln!("{e}");
                        std::process::exit(1);
                    }
                }
            }
            YamlAction::Scan { dir } => {
                let res = scan_workflow_dir(&dir);
                println!("{}", serde_json::to_string(&res).unwrap());
            }
            YamlAction::Write { file, content, text } => {
                let body = text.or(content).unwrap_or_else(read_stdin_all);
                let normalized = if body.ends_with('\n') {
                    body
                } else {
                    format!("{body}\n")
                };
                if let Err(e) = atomic_write(&file, &normalized) {
                    eprintln!("{e}");
                    std::process::exit(1);
                }
                let abs = std::fs::canonicalize(&file).unwrap_or(file);
                println!("{}", json!({ "ok": true, "path": abs.to_string_lossy() }));
            }
            YamlAction::Stringify => {
                let raw = read_stdin_all();
                match serde_json::from_str::<Value>(&raw) {
                    Ok(v) => print!("{}", stringify_yaml(&v)),
                    Err(e) => {
                        eprintln!("Invalid JSON: {e}");
                        std::process::exit(1);
                    }
                }
            }
            YamlAction::ResolveVars {
                sources_json,
                file,
                base_dir,
            } => {
                let sources_val = if let Some(raw_json) = sources_json {
                    serde_json::from_str::<Value>(&raw_json).unwrap_or_else(|_| json!({}))
                } else if let Some(fp) = file {
                    std::fs::read_to_string(&fp)
                        .ok()
                        .and_then(|s| parse_yaml_to_json(&s).ok())
                        .and_then(|d| {
                            d.pointer("/workspace/variableSources")
                                .or_else(|| d.pointer("/workspace/variable_sources"))
                                .cloned()
                        })
                        .unwrap_or_else(|| json!({}))
                } else {
                    json!({})
                };
                let resolved = awf::env_detect::resolve_variable_sources(&sources_val, &base_dir);
                println!(
                    "{}",
                    serde_json::to_string(&json!({
                        "ok": true,
                        "baseDir": base_dir.to_string_lossy(),
                        "options": resolved.options,
                        "resolvedDirs": resolved.resolved_dirs,
                    }))
                    .unwrap()
                );
            }
            YamlAction::LsDirs { path, cwd } => {
                let res = awf::env_detect::list_directory_entries(path.as_deref().unwrap_or(""), &cwd);
                println!("{}", serde_json::to_string(&res).unwrap());
            }
            YamlAction::InspectArtifacts {
                step,
                file,
                doc_json,
                vars_json,
                cwd,
            } => {
                let doc = if let Some(raw) = doc_json {
                    serde_json::from_str::<Value>(&raw).unwrap_or_else(|_| json!({}))
                } else if let Some(fp) = file {
                    std::fs::read_to_string(&fp)
                        .ok()
                        .and_then(|s| parse_yaml_to_json(&s).ok())
                        .unwrap_or_else(|| json!({}))
                } else {
                    let raw = read_stdin_all();
                    serde_json::from_str::<Value>(&raw)
                        .or_else(|_| parse_yaml_to_json(&raw))
                        .unwrap_or_else(|_| json!({}))
                };
                let vars = vars_json
                    .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                    .and_then(|v| v.as_object().cloned())
                    .unwrap_or_default();
                let res = awf::engine::edges::inspect_step_artifacts(
                    &doc,
                    &step,
                    &cwd.to_string_lossy(),
                    &vars,
                );
                println!("{}", serde_json::to_string(&res).unwrap());
            }
            YamlAction::ReadArtifact {
                path,
                cwd,
                max_bytes,
            } => {
                let res = awf::engine::edges::read_artifact_preview(
                    &path,
                    Some(&cwd.to_string_lossy()),
                    max_bytes,
                );
                println!("{}", serde_json::to_string(&res).unwrap());
            }
        },
        Commands::Checkpoint { action } => match action {
            CheckpointAction::Get {
                cwd,
                workflow,
                json: _,
            } => {
                let dir = resolve_checkpoint_dir(None, &cwd);
                let cp = load_checkpoint(&dir, workflow.as_deref());
                println!("{}", json!({ "checkpoint": cp }));
            }
            CheckpointAction::Set { cwd, json: payload } => {
                let raw = payload.unwrap_or_else(read_stdin_all);
                match serde_json::from_str::<Value>(&raw) {
                    Ok(v) => {
                        let cp = create_checkpoint_payload(&v);
                        if let Err(e) = save_checkpoint(&cwd, &cp) {
                            eprintln!("{e}");
                            std::process::exit(1);
                        }
                        println!("{}", json!({ "ok": true, "checkpoint": cp }));
                    }
                    Err(e) => {
                        eprintln!("Invalid checkpoint JSON: {e}");
                        std::process::exit(1);
                    }
                }
            }
            CheckpointAction::Active { cwd, workflow } => {
                let dir = resolve_checkpoint_dir(None, &cwd);
                let cp = load_checkpoint(&dir, workflow.as_deref());
                let active_run =
                    awf::detached::find_latest_active_detached_run(&cwd, workflow.as_deref());
                println!(
                    "{}",
                    json!({
                        "ok": true,
                        "activeRun": active_run,
                        "checkpoint": cp,
                    })
                );
            }
        },
        Commands::Install { action } => match action {
            InstallAction::Workflow {
                runtime,
                workflow,
                target,
                profiles,
                with_skills,
                dry_run,
                print,
                skip_validate,
                list_runtimes,
                json: json_out,
            } => {
                let registry = match load_runtime_registry(profiles.as_deref(), None) {
                    Ok(r) => r,
                    Err(e) => {
                        eprintln!("{e}");
                        std::process::exit(1);
                    }
                };
                if list_runtimes {
                    if let Some(rts) = registry.get("runtimes").and_then(|v| v.as_object()) {
                        for (id, rt) in rts {
                            println!(
                                "{:<13} {} — {}",
                                id,
                                rt.get("name").and_then(|v| v.as_str()).unwrap_or(""),
                                rt.pointer("/install/summary").and_then(|v| v.as_str()).unwrap_or("")
                            );
                        }
                    }
                    return;
                }
                let Some(rt_id) = runtime else {
                    eprintln!("Missing --runtime <id> (or pass --list-runtimes)");
                    std::process::exit(1);
                };
                let raw_yaml = match std::fs::read_to_string(&workflow) {
                    Ok(s) => s,
                    Err(e) => {
                        eprintln!("Error reading {}: {e}", workflow.display());
                        std::process::exit(1);
                    }
                };
                let doc = match parse_yaml_to_json(&raw_yaml) {
                    Ok(d) => d,
                    Err(e) => {
                        eprintln!("{e}");
                        std::process::exit(1);
                    }
                };
                if !skip_validate {
                    let diags = validate_workflow_doc(&doc, Some(&rt_id), &registry, None);
                    let errs: Vec<_> = diags.iter().filter(|d| d.severity == "error").collect();
                    if !errs.is_empty() {
                        for e in errs {
                            eprintln!("ERROR [{}] {} — {}", e.code, e.path, e.message);
                        }
                        std::process::exit(1);
                    }
                }
                if dry_run {
                    let Some(profile) = registry.pointer(&format!("/runtimes/{rt_id}")) else {
                        eprintln!("Unknown runtime \"{rt_id}\"");
                        std::process::exit(1);
                    };
                    let plan = awf::installer::generate_install_plan(&doc, &raw_yaml, profile, Some(&registry));
                    if json_out {
                        println!("{}", serde_json::to_string_pretty(&plan).unwrap());
                    } else {
                        println!("[DRY RUN] {} files planned for {} ({}):", plan.files.len(), plan.wf_id, rt_id);
                        for f in &plan.files {
                            println!("  [{}] {}", f.mode, f.path);
                            if print {
                                println!("---\n{}\n---", f.content);
                            }
                        }
                    }
                    return;
                }
                match install_workflow_to_target(Some(&doc), &raw_yaml, &rt_id, &target, profiles.as_deref()) {
                    Ok(res) => {
                        let skills_installed = if with_skills
                            && ["claude-code", "codex", "antigravity", "opencode", "hermes", "kiro"].contains(&res.runtime_id.as_str())
                        {
                            install_skills(Some(&res.runtime_id), "all", false, Some(&target), false).is_ok()
                        } else {
                            false
                        };
                        if json_out {
                            println!(
                                "{}",
                                serde_json::to_string(&json!({
                                    "ok": true,
                                    "wfId": res.wf_id,
                                    "wfName": res.wf_name,
                                    "runtimeId": res.runtime_id,
                                    "targetDir": res.target_dir,
                                    "filesWritten": res.files_written,
                                    "skillsInstalled": skills_installed,
                                }))
                                .unwrap()
                            );
                        } else {
                            println!("Installed {} for {} ({} files)", res.wf_id, res.runtime_id, res.files_written.len());
                        }
                    }
                    Err(e) => {
                        eprintln!("{e}");
                        std::process::exit(1);
                    }
                }
            }
            InstallAction::Skill {
                skill,
                provider,
                all,
                global,
                scope,
                target,
                dry_run,
            } => {
                let is_global = global || scope == "global";
                let prov_arg = if all {
                    Some("all")
                } else {
                    provider.as_deref()
                };
                match install_skills(prov_arg, &skill, is_global, target.as_deref(), dry_run) {
                    Ok(paths) => {
                        for p in &paths {
                            println!("  [{}] {p}", if dry_run { "DRY-RUN" } else { "INSTALL" });
                        }
                        if paths.is_empty() {
                            println!("No local providers auto-detected. Pass --provider <id> or --all.");
                        }
                    }
                    Err(e) => {
                        eprintln!("Error: {e}");
                        std::process::exit(1);
                    }
                }
            }
        },
        Commands::Export {
            format,
            workflow,
            out,
        } => {
            let raw = match std::fs::read_to_string(&workflow) {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("Error reading {}: {e}", workflow.display());
                    std::process::exit(1);
                }
            };
            let doc = match parse_yaml_to_json(&raw) {
                Ok(d) => d,
                Err(e) => {
                    eprintln!("{e}");
                    std::process::exit(1);
                }
            };
            let output = match format.as_str() {
                "a2ui" => format!(
                    "{}\n",
                    serde_json::to_string_pretty(&compile_workflow_to_a2ui_envelopes(&doc)).unwrap()
                ),
                "a2ui-jsonl" => compile_workflow_to_a2ui_envelopes(&doc)
                    .into_iter()
                    .map(|m| serde_json::to_string(&m).unwrap())
                    .collect::<Vec<_>>()
                    .join("\n")
                    + "\n",
                "openui" => compile_workflow_to_openui_lang(&doc),
                "openui-spec" => format!(
                    "{}\n",
                    serde_json::to_string_pretty(&compile_openui_library_spec(&doc, None)).unwrap()
                ),
                other => {
                    eprintln!("Unknown format \"{other}\". Use: a2ui, a2ui-jsonl, openui, openui-spec");
                    std::process::exit(1);
                }
            };
            if let Some(out_path) = out {
                let p = expand_user_path(&out_path.to_string_lossy());
                if let Err(e) = atomic_write(&p, &output) {
                    eprintln!("{e}");
                    std::process::exit(1);
                }
                println!("Wrote {format} output to {}", p.display());
            } else {
                print!("{output}");
            }
        }
    }
}
