use async_trait::async_trait;
use awf::engine::checkpoint::{
    build_rerun_seed_state, create_checkpoint_payload, normalize_checkpoint,
    resolve_resume_start_step,
};
use awf::engine::cron::{format_minute_bucket, matches_cron};
use awf::engine::edges::{
    build_provider_invocation, check_step_artifacts, load_step_outputs_context,
    merge_runtime_catalog, resolve_escalated_executor, resolve_inject_payload,
    resolve_provider_runtime, resolve_subworkflow_candidates, select_fail_edge, select_pass_edge,
};
use awf::engine::expr::{
    build_effective_ctx, evaluate_condition, get_step_executor_provider, glob_to_regex, join_path,
    parse_git_log_commits, resolve_artifact_path, resolve_step_provider_id, strip_ansi,
    substitute_vars, ProviderCandidate, DEFAULT_SHELL_GATE_TIMEOUT_MS, DEFAULT_STEP_TIMEOUT_SEC,
};
use awf::engine::foreach::{parse_for_each_items, run_with_concurrency_and_deps, ItemRunOutput};
use awf::engine::graph::{
    collect_downstream_steps, execute_workflow_graph, GraphHooks, GraphStepOutcome,
};
use awf::engine::prompt::{
    build_judge_prompt, build_step_prompt, parse_judge_verdict, InjectedFileEntry, RetryContext,
};
use awf::env_detect::{
    clean_workspace_var_name, parse_agent_file_meta, parse_frontmatter,
    parse_kiro_list_models_output, parse_workspace_list_file, scan_all_runtime_agents,
    scan_workspace_lists, WorkspaceListAcc,
};
use awf::installer::{
    compile_openui_library_spec, compile_workflow_to_a2ui_envelopes,
    compile_workflow_to_openui_lang, generate_install_plan, merge_marked_section,
};
use awf::spec::{load_runtime_registry, spec_meta};
use awf::yaml_doc::{parse_yaml_to_json, stringify_yaml, validate_workflow_doc};
use chrono::{DateTime, Utc};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tempfile::TempDir;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_path_buf()
}

fn load_example_workflow() -> Value {
    let raw = std::fs::read_to_string(repo_root().join("examples/workflow.yaml")).unwrap();
    parse_yaml_to_json(&raw).unwrap()
}

fn empty_read(_: &str) -> Option<String> {
    None
}

// ---------------------------------------------------------------------------
// 1. Expression, Paths, Prompts & Condition Evaluator
// ---------------------------------------------------------------------------

#[test]
fn substitute_vars_and_nested_expressions() {
    let mut vars = Map::new();
    vars.insert("ticket_id".into(), json!("42"));
    vars.insert("branch".into(), json!("feat/x"));
    vars.insert("extra".into(), json!("world"));
    let extra_ctx = json!({
        "workspace": { "artifactRoot": ".wf/artifacts/${{ run.id }}" },
        "run": { "id": "run-2026" },
        "trigger": { "payload": { "requirement": "Add OAuth2 login", "repo": "acme/app" } },
        "outputs": { "review_doc": { "status": "FAIL" } },
        "forEach": { "item": { "id": "UC-2" } },
        "steps": { "design": { "outputs": { "design_meta": { "code_impact": "minor" } } } }
    });

    assert_eq!(
        substitute_vars(
            "docs/Design_{ticket_id}.md -> ${{ outputs.review_doc.status }}",
            &vars,
            Some(&extra_ctx),
        ),
        "docs/Design_42.md -> FAIL"
    );
    assert_eq!(
        substitute_vars(
            "Item ${{ forEach.item.id }} on {branch}",
            &vars,
            Some(&extra_ctx),
        ),
        "Item UC-2 on feat/x"
    );
    assert_eq!(
        substitute_vars(
            "Nested ${{ workspace.artifactRoot }}/design.md",
            &vars,
            Some(&extra_ctx),
        ),
        "Nested .wf/artifacts/run-2026/design.md"
    );
    assert_eq!(
        substitute_vars("{unknown_var} and ${{ missing.expr }}", &vars, Some(&extra_ctx)),
        "{unknown_var} and ${{ missing.expr }}"
    );
    assert_eq!(
        substitute_vars("Impact=${{ steps.design.outputs.design_meta.code_impact }}", &vars, Some(&extra_ctx)),
        "Impact=minor"
    );
}

#[test]
fn join_path_handles_posix_overrides_and_dotdot() {
    assert_eq!(join_path("/repo", "design.md"), "/repo/design.md");
    assert_eq!(join_path("/repo/", "./docs/design.md"), "/repo/docs/design.md");
    assert_eq!(join_path("/repo/sub", "../design.md"), "/repo/design.md");
    assert_eq!(join_path("/repo", "/abs/path.md"), "/abs/path.md");
    assert_eq!(join_path(".", "./a/b.md"), "a/b.md");
    assert_eq!(join_path("/repo/", ""), "/repo");
    assert_eq!(join_path("/", "a"), "/a");
    assert_eq!(join_path("/", ""), "/");
}

#[test]
fn resolve_artifact_path_supports_all_forms() {
    let mut vars = Map::new();
    vars.insert("ticket_id".into(), json!("77"));
    vars.insert("run_id".into(), json!("r1"));

    assert_eq!(
        resolve_artifact_path(&json!("notes/{ticket_id}.md"), "/repo", &vars, None),
        "/repo/notes/77.md"
    );
    assert_eq!(
        resolve_artifact_path(&json!({ "dir": "docs", "name": "Design_{ticket_id}.md" }), "/repo", &vars, None),
        "/repo/docs/Design_77.md"
    );
    assert_eq!(
        resolve_artifact_path(&json!({ "name": "summary_{ticket_id}.md" }), "/repo", &vars, None),
        "/repo/summary_77.md"
    );
    assert_eq!(
        resolve_artifact_path(&json!({ "path": "custom/out.json" }), "/repo", &vars, None),
        "/repo/custom/out.json"
    );
    assert_eq!(
        resolve_artifact_path(&json!({ "dir": "sub", "path": "ignored_name", "name": "Fallback.md" }), "/repo", &vars, None),
        "/repo/ignored_name"
    );
    let item_ctx = json!({ "forEach": { "item": { "id": "UC-9" } } });
    assert_eq!(
        resolve_artifact_path(&json!({ "dir": "docs/${{ forEach.item.id }}", "name": "Test.md" }), "/repo", &vars, Some(&item_ctx)),
        "/repo/docs/UC-9/Test.md"
    );
}

#[test]
fn build_step_prompt_renders_all_sections_and_omits_retry_instruction_when_fresh() {
    let doc = json!({
        "metadata": { "id": "feat", "name": "Feature Delivery" },
        "workspace": { "base_dir": "/work", "custom_instructions": "Follow strict TypeScript rules for T-{ticket_id}." }
    });
    let step = json!({
        "id": "implement",
        "name": "Implement Feature",
        "instructions": "Implement ticket T-{ticket_id} cleanly.",
        "custom_instructions": "Follow strict TypeScript rules for T-{ticket_id}.",
        "retry_instruction": "Focus strictly on fixing the failing tests for T-{ticket_id}.",
        "inputs": [
            { "name": "Spec_{ticket_id}.md", "dir": "docs", "required": true },
            { "name": "hints.md", "required": false }
        ],
        "outputs": [
            { "name": "Plan_{ticket_id}.md", "dir": "docs", "mode": "update" },
            { "path": ".wf/artifacts/${{ run.id }}/changes.patch" }
        ],
        "verification": [
            { "id": "unit", "type": "deterministic", "command": "npm test -- T-{ticket_id}", "expectExitCode": 0 },
            { "id": "lint", "type": "deterministic", "command": "npm run lint-check", "expectExitCode": 2 },
            { "id": "review", "type": "judge", "rule": "outputs.review.status == 'PASS'", "rubric": "Zero regressions" }
        ]
    });
    let mut vars = Map::new();
    vars.insert("ticket_id".into(), json!("12"));
    let extra_ctx = json!({ "run": { "id": "r5" } });
    let fe_item = json!({ "index": 1, "total": 3, "label": "UC-2: Billing", "raw": "Handle Stripe webhook" });
    let retry = RetryContext {
        attempt: Some(2),
        max: Some(3),
        from_step: Some("review".into()),
        reason: Some("Missing edge-case test".into()),
        human_comment: Some("Add null check on payload".into()),
        inject: None,
        injected_files: vec![InjectedFileEntry {
            slot: "review_doc.md".into(),
            path: Some("/work/.wf/artifacts/r5/review.md".into()),
            snippet: "status: FAIL".into(),
        }],
        escalated_executor: None,
    };

    let prompt = build_step_prompt(
        &step,
        Some(&doc),
        &vars,
        "/work",
        Some(&retry),
        &retry.injected_files,
        Some(&extra_ctx),
        Some(&fe_item),
    );

    assert!(prompt.contains("[AgenticWorkflow: Feature Delivery | Step: Implement Feature (implement)]"), "{prompt}");
    assert!(prompt.contains("[Item 2/3: UC-2: Billing]"), "{prompt}");
    assert!(prompt.contains("Handle Stripe webhook"), "{prompt}");
    assert!(prompt.contains("Retry Attempt 2/3 (triggered from review)"), "{prompt}");
    assert!(prompt.contains("Failure detail: Missing edge-case test"), "{prompt}");
    assert!(prompt.contains("Reviewer comment: Add null check on payload"), "{prompt}");
    assert!(prompt.contains("review_doc.md (/work/.wf/artifacts/r5/review.md)"), "{prompt}");
    assert!(prompt.contains("status: FAIL"), "{prompt}");
    assert!(prompt.contains("Implement ticket T-12 cleanly."), "{prompt}");
    assert!(prompt.contains("Follow strict TypeScript rules for T-12."), "{prompt}");
    assert!(prompt.contains("/work/docs/Spec_12.md (required)"), "{prompt}");
    assert!(prompt.contains("/work/hints.md (optional"), "{prompt}");
    assert!(prompt.contains("/work/docs/Plan_12.md (mode: update"), "{prompt}");
    assert!(prompt.contains("/work/.wf/artifacts/r5/changes.patch"), "{prompt}");
    assert!(prompt.contains("npm test -- T-12 (expectExitCode: 0)"), "{prompt}");
    assert!(prompt.contains("npm run lint-check (expectExitCode: 2)"), "{prompt}");
    assert!(prompt.contains("rule: outputs.review.status == 'PASS'"), "{prompt}");
    assert!(prompt.contains("rubric: Zero regressions"), "{prompt}");
    assert!(prompt.contains("Retry Instruction:\nFocus strictly on fixing the failing tests for T-12."), "{prompt}");

    let fresh_prompt = build_step_prompt(&step, Some(&doc), &vars, "/work", None, &[], Some(&extra_ctx), None);
    assert!(!fresh_prompt.contains("Focus strictly on fixing"));
}

#[test]
fn evaluate_condition_handles_precedence_and_text_fields() {
    let ctx = json!({
        "outputs": {
            "design_meta": { "code_impact": "none", "confidence": 92 },
            "review_doc": { "status": "FAIL", "failure_type": "impl_bug" }
        },
        "verification": {
            "deterministic_0": { "exitCode": 1 }
        },
        "steps": {
            "design": { "outputs": { "design_meta": { "code_impact": "minor" } } }
        }
    });

    assert_eq!(evaluate_condition("outputs.design_meta.code_impact == 'none'", &ctx), Some(true));
    assert_eq!(evaluate_condition("outputs.design_meta.confidence >= 90 && verification.deterministic_0.exitCode == 1", &ctx), Some(true));
    assert_eq!(evaluate_condition("outputs.review_doc.status == 'PASS' || (outputs.review_doc.status == 'FAIL' && outputs.review_doc.failure_type == 'impl_bug')", &ctx), Some(true));
    assert_eq!(evaluate_condition("!(outputs.review_doc.status == 'PASS')", &ctx), Some(true));
    assert_eq!(evaluate_condition("steps.design.outputs.design_meta.code_impact == 'minor'", &ctx), Some(true));
    assert_eq!(evaluate_condition("", &ctx), Some(false));
}

// ---------------------------------------------------------------------------
// 2. Outputs, Artifacts, Edges, Escalation & Inject Payload
// ---------------------------------------------------------------------------

#[test]
fn load_step_outputs_and_check_artifacts_with_wildcards() {
    let step = json!({
        "id": "analyze",
        "inputs": [
            { "name": "req.md", "required": true },
            { "name": "opt.md", "required": false }
        ],
        "outputs": [
            { "name": "review_doc.md", "required": true },
            { "name": "meta.json", "required": true },
            { "name": "Feature_Ticket_*.md", "dir": "docs", "required": true },
            { "name": "missing_report.json", "required": true }
        ]
    });
    let vars = Map::new();
    let files: HashMap<&str, &str> = HashMap::from([
        ("/repo/req.md", "# Req"),
        ("/repo/review_doc.md", "# Review\nstatus: PASS\nClean architecture\n"),
        ("/repo/meta.json", r#"{"score": 95, "ok": true}"#),
        ("/repo/docs/Feature_Ticket_99.md", "# Ticket 99\nstatus: READY\n"),
    ]);
    let read_fn = |p: &str| files.get(p).map(|s| s.to_string());
    let list_fn = |dir: &str, pat: &str| -> Vec<String> {
        let rx = glob_to_regex(pat);
        files
            .keys()
            .filter(|p| {
                let d = p.rsplit_once('/').map(|x| x.0).unwrap_or(".");
                let b = p.rsplit_once('/').map(|x| x.1).unwrap_or(p);
                d == dir && rx.is_match(b)
            })
            .map(|p| (*p).to_string())
            .collect()
    };

    let art = check_step_artifacts(&step, "/repo", &vars, &read_fn, Some(&list_fn), None);
    assert!(art.missing_inputs.is_empty());
    assert_eq!(art.present_inputs.len(), 1);
    assert_eq!(art.present_outputs.len(), 3);
    assert_eq!(art.missing_outputs.len(), 1);
    assert_eq!(art.missing_outputs[0].name, "missing_report.json");

    let out_ctx = load_step_outputs_context(&step, "/repo", &vars, &read_fn, Some(&list_fn), None);
    assert_eq!(out_ctx.by_stem.get("review_doc").and_then(|v| v.get("status")).and_then(|v| v.as_str()), Some("PASS"));
    assert_eq!(out_ctx.by_stem.get("meta").and_then(|v| v.get("score")).and_then(|v| v.as_i64()), Some(95));
    assert_eq!(out_ctx.by_stem.get("Feature_Ticket_*").and_then(|v| v.get("status")).and_then(|v| v.as_str()), Some("READY"));
    assert_eq!(out_ctx.missing_required.len(), 1);
    assert_eq!(out_ctx.missing_required[0].name, "missing_report.json");
}

#[test]
fn select_pass_and_fail_edges_on_example_workflow() {
    let doc = load_example_workflow();
    let steps = doc["steps"].as_array().unwrap();
    let design = steps.iter().find(|s| s["id"] == "design").unwrap();
    let review = steps.iter().find(|s| s["id"] == "review").unwrap();
    let tester = steps.iter().find(|s| s["id"] == "tester").unwrap();

    let ctx_none = json!({ "outputs": { "design_meta": { "code_impact": "none" } } });
    let pass_none = select_pass_edge(design, &ctx_none);
    assert_eq!(pass_none.edge.as_ref().and_then(|e| e["goto"].as_str()), Some("tester"));
    assert_eq!(pass_none.matched_by, "when");

    let ctx_req = json!({ "outputs": { "design_meta": { "code_impact": "major" } } });
    let pass_req = select_pass_edge(design, &ctx_req);
    assert_eq!(pass_req.edge.as_ref().and_then(|e| e["goto"].as_str()), Some("implement"));
    assert_eq!(pass_req.matched_by, "default");

    let review_fail = select_fail_edge(review, &json!({}));
    assert_eq!(review_fail.edge.as_ref().and_then(|e| e["goto"].as_str()), Some("implement"));
    assert_eq!(review_fail.matched_by, "unconditional");

    let impl_bug = select_fail_edge(tester, &json!({ "outputs": { "test_report": { "root_cause": "implementation_bug" } } }));
    assert_eq!(impl_bug.edge.as_ref().and_then(|e| e["goto"].as_str()), Some("implement"));
    assert_eq!(impl_bug.edge.as_ref().and_then(|e| e["id"].as_str()), Some("test_impl_bug_loop"));
    assert_eq!(impl_bug.matched_by, "when");

    let design_flaw = select_fail_edge(tester, &json!({ "outputs": { "test_report": { "root_cause": "design_flaw" } } }));
    assert_eq!(design_flaw.edge.as_ref().and_then(|e| e["goto"].as_str()), Some("design"));
    assert_eq!(design_flaw.edge.as_ref().and_then(|e| e["id"].as_str()), Some("test_design_flaw_loop"));

    let unknown = select_fail_edge(tester, &json!({ "outputs": { "test_report": { "root_cause": "other" } } }));
    assert!(unknown.edge.is_none());
    assert_eq!(unknown.matched_by, "none");

    let fork_step = json!({
        "id": "plan",
        "transitions": { "on_pass": [{ "parallel": ["backend", "frontend"], "default": true }] }
    });
    let fork_res = select_pass_edge(&fork_step, &json!({}));
    assert_eq!(fork_res.matched_by, "default");
    assert_eq!(fork_res.edge.unwrap()["parallel"], json!(["backend", "frontend"]));
}

#[test]
fn resolve_escalated_executor_bumps_clamps_and_does_not_mutate() {
    let step = json!({
        "id": "impl",
        "executor": { "model": "claude-sonnet", "effort": "medium" }
    });
    let bumped = resolve_escalated_executor(
        &step,
        &json!({ "escalate": { "effort": "+1" } }),
        Some(&json!({ "efforts": ["low", "medium", "high", "xhigh"] })),
    );
    assert_eq!(bumped["effort"], "high");
    assert_eq!(bumped["model"], "claude-sonnet");
    assert_eq!(step["executor"]["effort"], "medium");

    let bumped_default = resolve_escalated_executor(
        &step,
        &json!({ "escalate": { "effort": "+1", "model": "claude-opus" } }),
        Some(&json!({ "efforts": ["low", "medium", "high", "xhigh"] })),
    );
    assert_eq!(bumped_default["model"], "claude-opus");

    let high_step = json!({ "executor": { "effort": "max" } });
    let clamped = resolve_escalated_executor(
        &high_step,
        &json!({ "escalate": { "effort": "+1" } }),
        None,
    );
    assert_eq!(clamped["effort"], "max");

    let explicit = resolve_escalated_executor(
        &step,
        &json!({ "escalate": { "effort": "ultracode", "model": "opus", "provider": "claude-code" } }),
        None,
    );
    assert_eq!(explicit["effort"], "ultracode");
    assert_eq!(explicit["model"], "opus");
    assert_eq!(explicit["provider"], "claude-code");
}

#[test]
fn resolve_inject_payload_reads_outputs_stderr_and_human_comment() {
    let fail_edge = json!({
        "inject": {
            "review_doc.md": "outputs.review_doc",
            "build_error.log": "verification.deterministic_0.stderr",
            "human_feedback.md": "verification.human.input.comment"
        }
    });
    let step = json!({
        "id": "review",
        "outputs": [{ "name": "review_doc.md", "path": ".wf/artifacts/${{ run.id }}/review.md" }]
    });
    let read_fn = |p: &str| -> Option<String> {
        if p == "/repo/.wf/artifacts/r1/review.md" {
            Some("SQL injection risk on line 14.".into())
        } else {
            None
        }
    };
    let mut ver_res = Map::new();
    ver_res.insert("deterministic_0".into(), json!({ "stderr": "Error: Cannot find module './auth'" }));
    let (lines, files) = resolve_inject_payload(
        &fail_edge,
        Some(&step),
        "/repo",
        &Map::new(),
        &read_fn,
        &ver_res,
        "Please decouple auth from billing.",
        Some(&json!({ "run": { "id": "r1" } })),
    );
    assert_eq!(files.len(), 3);
    assert_eq!(lines.len(), 3);
    let rev = files.iter().find(|f| f.slot == "review_doc.md").unwrap();
    assert_eq!(rev.path.as_deref(), Some("/repo/.wf/artifacts/r1/review.md"));
    assert!(rev.snippet.contains("SQL injection risk"));
    let build = files.iter().find(|f| f.slot == "build_error.log").unwrap();
    assert!(build.path.is_none());
    assert!(build.snippet.contains("Cannot find module"));
    let hum = files.iter().find(|f| f.slot == "human_feedback.md").unwrap();
    assert_eq!(hum.snippet, "Please decouple auth from billing.");
}

// ---------------------------------------------------------------------------
// 3. for_each, Concurrency + Deps, Judge Verdict, Cron, Downstream Reset
// ---------------------------------------------------------------------------

#[test]
fn parse_for_each_items_json_markdown_and_git_commits() {
    let md = "\
### UC-1: Auth Login
Details 1
Depends on: none

### UC-2: Billing
Details 2
Depends on: UC-1

### UC-3: Dashboard
Details 3
Depends on: UC-1, UC-2
";
    let step_md = json!({
        "execution": { "mode": "for_each", "items": "specs.md", "dependency_field": "depends_on" }
    });
    let md_items = parse_for_each_items::<_, fn(&str, &str) -> Vec<String>, fn(Option<&str>) -> Vec<_>>(
        &step_md,
        None,
        "/repo",
        &Map::new(),
        &|p| if p == "/repo/specs.md" { Some(md.into()) } else { None },
        None,
        None,
        None,
    );
    assert_eq!(md_items.len(), 3);
    assert_eq!(md_items[0].id, "UC-1");
    assert!(md_items[0].depends_on.is_empty());
    assert_eq!(md_items[1].id, "UC-2");
    assert_eq!(md_items[1].depends_on, vec!["UC-1"]);
    assert_eq!(md_items[2].id, "UC-3");
    assert_eq!(md_items[2].depends_on, vec!["UC-1", "UC-2"]);

    let json_obj = r#"{ "use_cases": [ { "id": "A", "depends_on": [] }, { "id": "B", "depends_on": ["A"] }, { "id": "C", "depends_on": "A, B" } ] }"#;
    let step_json = json!({
        "execution": { "mode": "for_each", "items": "cases.json", "dependency_field": "depends_on" }
    });
    let json_items = parse_for_each_items::<_, fn(&str, &str) -> Vec<String>, fn(Option<&str>) -> Vec<_>>(
        &step_json,
        None,
        "/repo",
        &Map::new(),
        &|p| if p == "/repo/cases.json" { Some(json_obj.into()) } else { None },
        None,
        None,
        None,
    );
    assert_eq!(json_items.len(), 3);
    assert_eq!(json_items[2].depends_on, vec!["A", "B"]);

    // steps.<id>.commits expression support
    let step_commits = json!({
        "execution": { "mode": "for_each", "items": "steps.detect.commits" }
    });
    let git_out = "aaaa1111\tfeat: first commit\nbbbb2222\tfix: second commit\n";
    let parsed_commits = parse_git_log_commits(git_out);
    assert_eq!(parsed_commits.len(), 2);
    let extra = json!({
        "steps": {
            "detect": {
                "commits": parsed_commits
            }
        }
    });
    let commit_items = parse_for_each_items::<_, fn(&str, &str) -> Vec<String>, fn(Option<&str>) -> Vec<_>>(
        &step_commits,
        None,
        "/repo",
        &Map::new(),
        &empty_read,
        None,
        None,
        Some(&extra),
    );
    assert_eq!(commit_items.len(), 2);
    assert_eq!(commit_items[0].id, "aaaa111");
}

#[tokio::test]
async fn run_with_concurrency_and_deps_enforces_order_and_failure_propagation() {
    let items = vec![
        awf::engine::foreach::ForEachItem {
            id: "A".into(),
            label: "A".into(),
            raw: json!("A"),
            depends_on: vec![],
        },
        awf::engine::foreach::ForEachItem {
            id: "B".into(),
            label: "B".into(),
            raw: json!("B"),
            depends_on: vec!["A".into()],
        },
        awf::engine::foreach::ForEachItem {
            id: "C".into(),
            label: "C".into(),
            raw: json!("C"),
            depends_on: vec!["A".into()],
        },
        awf::engine::foreach::ForEachItem {
            id: "D".into(),
            label: "D".into(),
            raw: json!("D"),
            depends_on: vec!["B".into(), "C".into()],
        },
    ];
    let order = Arc::new(Mutex::new(Vec::<String>::new()));
    let active = Arc::new(AtomicUsize::new(0));
    let max_active = Arc::new(AtomicUsize::new(0));
    let res = run_with_concurrency_and_deps(
        items,
        2,
        Arc::new(AtomicBool::new(false)),
        |item, _, _| {
            let order = Arc::clone(&order);
            let active = Arc::clone(&active);
            let max_active = Arc::clone(&max_active);
            Box::pin(async move {
                let cur = active.fetch_add(1, Ordering::SeqCst) + 1;
                max_active.fetch_max(cur, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(15)).await;
                order.lock().unwrap().push(item.id.clone());
                active.fetch_sub(1, Ordering::SeqCst);
                ItemRunOutput { ok: item.id != "B", value: json!(null) }
            })
        },
    )
    .await;

    assert!(!res.all_passed);
    assert!(max_active.load(Ordering::SeqCst) <= 2);
    let ran = order.lock().unwrap().clone();
    assert_eq!(ran[0], "A");
    assert!(!ran.contains(&"D".to_string()), "D must be skipped when B fails");
    let d_res = res.results.iter().find(|r| r.id == "D").unwrap();
    assert!(d_res.skipped);
    assert!(!d_res.ok);
}

#[test]
fn judge_prompt_and_verdict_parser_strip_ansi_and_ignore_echoed_templates() {
    let prompt = build_judge_prompt(
        &json!({ "id": "judge", "rubric": "Zero bugs", "rule": "outputs.review.status == 'PASS'" }),
        &json!({ "id": "review", "name": "Review" }),
        "/repo",
        &Map::new(),
        "Raw output",
    );
    assert!(prompt.contains("Zero bugs"));

    let echoed = "\x1b[32mOutput either:\nVERDICT: PASS - ... (or VERDICT: FAIL)\n\nACTUAL RESULT:\nVERDICT: FAIL - Missing auth check\nREASON: Line 42 unguarded\x1b[0m";
    let v = parse_judge_verdict(echoed);
    assert_eq!(v.verdict, "FAIL");
    assert!(!v.passed);
    assert_eq!(strip_ansi("hi\x1b[31m!\x1b[0m"), "hi!");

    let pass_v = parse_judge_verdict("**VERDICT**: **PASS** - All clean");
    assert_eq!(pass_v.verdict, "PASS");
    assert!(pass_v.passed);
}

#[test]
fn cron_matches_vixie_and_timezone() {
    let dt: DateTime<Utc> = "2026-06-15T00:30:00Z".parse().unwrap(); // 09:30 Asia/Seoul on Mon (dow=1)
    assert!(matches_cron("30 9 * * 1", dt, Some("Asia/Seoul")));
    assert!(!matches_cron("30 9 * * 2", dt, Some("Asia/Seoul")));
    assert!(matches_cron("*/15 0 * * *", dt, Some("UTC")));
    assert!(matches_cron("30 0 * * 7,1", dt, Some("UTC")));
    assert_eq!(
        format_minute_bucket(dt, Some("Asia/Seoul")).as_deref(),
        Some("2026-06-15 09:30")
    );
}

#[test]
fn collect_downstream_steps_respects_on_pass_only() {
    let steps = vec![
        json!({ "id": "plan", "transitions": { "on_pass": [{ "parallel": ["cr", "tr"] }] } }),
        json!({ "id": "cr", "transitions": { "on_pass": { "goto": "test" }, "on_fail": { "goto": "plan" } } }),
        json!({ "id": "tr", "transitions": { "on_pass": { "goto": "test" } } }),
        json!({ "id": "test", "transitions": { "on_pass": { "goto": "END" }, "on_fail": { "goto": "plan" } } }),
    ];
    let ds = collect_downstream_steps(&steps, "cr");
    assert!(ds.contains("cr"));
    assert!(ds.contains("test"));
    assert!(!ds.contains("plan"));
    assert!(!ds.contains("tr"));
}

// ---------------------------------------------------------------------------
// 4. All 10 DAG Topologies + Resume + onExhausted + bounds
// ---------------------------------------------------------------------------

type OutcomeFn = Box<dyn Fn(&Value, usize, Option<&RetryContext>) -> GraphStepOutcome + Send + Sync>;

struct MockHooks {
    order: Arc<Mutex<Vec<String>>>,
    calls: Arc<Mutex<HashMap<String, usize>>>,
    delays_ms: HashMap<String, u64>,
    completed_resume: HashSet<String>,
    outcome_fn: OutcomeFn,
}

impl MockHooks {
    fn new(f: impl Fn(&Value, usize, Option<&RetryContext>) -> GraphStepOutcome + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self {
            order: Arc::new(Mutex::new(Vec::new())),
            calls: Arc::new(Mutex::new(HashMap::new())),
            delays_ms: HashMap::new(),
            completed_resume: HashSet::new(),
            outcome_fn: Box::new(f),
        })
    }

    fn with_delays(
        delays_ms: HashMap<String, u64>,
        f: impl Fn(&Value, usize, Option<&RetryContext>) -> GraphStepOutcome + Send + Sync + 'static,
    ) -> Arc<Self> {
        Arc::new(Self {
            order: Arc::new(Mutex::new(Vec::new())),
            calls: Arc::new(Mutex::new(HashMap::new())),
            delays_ms,
            completed_resume: HashSet::new(),
            outcome_fn: Box::new(f),
        })
    }
}

#[async_trait]
impl GraphHooks for MockHooks {
    async fn run_step(&self, step: Value, retry_context: Option<RetryContext>) -> GraphStepOutcome {
        let sid = step["id"].as_str().unwrap_or("").to_string();
        if let Some(&ms) = self.delays_ms.get(&sid) {
            tokio::time::sleep(Duration::from_millis(ms)).await;
        }
        let n = {
            let mut map = self.calls.lock().unwrap();
            let v = map.get(&sid).copied().unwrap_or(0) + 1;
            map.insert(sid.clone(), v);
            v
        };
        self.order.lock().unwrap().push(sid.clone());
        (self.outcome_fn)(&step, n, retry_context.as_ref())
    }

    async fn on_resume_skip(&self, step: &Value) -> Option<Value> {
        let sid = step["id"].as_str()?;
        if self.completed_resume.contains(sid) {
            select_pass_edge(step, &json!({})).edge
        } else {
            None
        }
    }
}

fn pass_outcome(eval_ctx: Value) -> GraphStepOutcome {
    GraphStepOutcome {
        outcome: "passed".into(),
        eval_ctx,
        ..Default::default()
    }
}

fn fail_outcome(reason: &str, eval_ctx: Value) -> GraphStepOutcome {
    GraphStepOutcome {
        outcome: "failed".into(),
        reason: reason.into(),
        eval_ctx,
        ..Default::default()
    }
}

#[tokio::test]
async fn dag_topology_1_linear_chain() {
    let doc = json!({
        "steps": [
            { "id": "A", "trigger": { "type": "manual" }, "transitions": { "on_pass": { "goto": "B" } } },
            { "id": "B", "trigger": { "type": "after_step", "from": "A" }, "transitions": { "on_pass": { "goto": "C" } } },
            { "id": "C", "trigger": { "type": "after_step", "from": "B" }, "transitions": { "on_pass": { "goto": "END" } } }
        ]
    });
    let hooks = MockHooks::new(|_, _, _| pass_outcome(json!({})));
    let res = execute_workflow_graph(&doc, hooks.clone(), None, vec![], HashMap::new(), HashMap::new(), None).await;
    assert!(res.ok);
    assert_eq!(res.terminal, "END");
    assert_eq!(*hooks.order.lock().unwrap(), vec!["A", "B", "C"]);
}

#[tokio::test]
async fn dag_topology_2_conditional_bypass() {
    let doc = load_example_workflow();
    let hooks = MockHooks::new(|step, _, _| {
        let sid = step["id"].as_str().unwrap();
        if sid == "design" {
            pass_outcome(json!({ "outputs": { "design_meta": { "code_impact": "none" } } }))
        } else {
            pass_outcome(json!({}))
        }
    });
    let res = execute_workflow_graph(&doc, hooks.clone(), None, vec![], HashMap::new(), HashMap::new(), None).await;
    assert!(res.ok);
    let ran = hooks.order.lock().unwrap().clone();
    assert_eq!(ran, vec!["design", "tester"]);
}

#[tokio::test]
async fn dag_topology_3_two_way_fork_join_all() {
    let doc = json!({
        "steps": [
            { "id": "plan", "trigger": { "type": "manual" }, "transitions": { "on_pass": [{ "parallel": ["cr", "tr"] }] } },
            { "id": "cr", "trigger": { "type": "after_step", "from": "plan" }, "transitions": { "on_pass": { "goto": "test" } } },
            { "id": "tr", "trigger": { "type": "after_step", "from": "plan" }, "transitions": { "on_pass": { "goto": "test" } } },
            { "id": "test", "trigger": { "type": "after_step", "from": ["cr", "tr"], "join": "all" }, "transitions": { "on_pass": { "goto": "END" } } }
        ]
    });
    let delays = HashMap::from([("cr".into(), 10u64), ("tr".into(), 45u64)]);
    let hooks = MockHooks::with_delays(delays, |_, _, _| pass_outcome(json!({})));
    let res = execute_workflow_graph(&doc, hooks.clone(), None, vec![], HashMap::new(), HashMap::new(), None).await;
    assert!(res.ok);
    let ran = hooks.order.lock().unwrap().clone();
    assert_eq!(ran[0], "plan");
    assert_eq!(ran.last().map(String::as_str), Some("test"));
    assert_eq!(hooks.calls.lock().unwrap().get("test").copied(), Some(1));
}

#[tokio::test]
async fn dag_topology_4_two_way_fork_join_any() {
    let doc = json!({
        "steps": [
            { "id": "plan", "trigger": { "type": "manual" }, "transitions": { "on_pass": [{ "parallel": ["fast", "slow"] }] } },
            { "id": "fast", "transitions": { "on_pass": { "goto": "join" } } },
            { "id": "slow", "transitions": { "on_pass": { "goto": "join" } } },
            { "id": "join", "trigger": { "type": "after_step", "from": ["fast", "slow"], "join": "any" }, "transitions": { "on_pass": { "goto": "END" } } }
        ]
    });
    let delays = HashMap::from([("fast".into(), 5u64), ("slow".into(), 60u64)]);
    let hooks = MockHooks::with_delays(delays, |_, _, _| pass_outcome(json!({})));
    let res = execute_workflow_graph(&doc, hooks.clone(), None, vec![], HashMap::new(), HashMap::new(), None).await;
    assert!(res.ok);
    assert_eq!(hooks.calls.lock().unwrap().get("join").copied(), Some(1));
    let ran = hooks.order.lock().unwrap().clone();
    let idx_fast = ran.iter().position(|x| x == "fast").unwrap();
    let idx_join = ran.iter().position(|x| x == "join").unwrap();
    let idx_slow = ran.iter().position(|x| x == "slow").unwrap();
    assert!(idx_fast < idx_join && idx_join < idx_slow, "order: {ran:?}");
}

#[tokio::test]
async fn dag_topology_5_three_way_partial_join() {
    let doc = json!({
        "steps": [
            { "id": "plan", "trigger": { "type": "manual" }, "transitions": { "on_pass": [{ "parallel": ["A", "B", "C"] }] } },
            { "id": "A", "transitions": { "on_pass": { "goto": "J1" } } },
            { "id": "B", "transitions": { "on_pass": { "goto": "J1" } } },
            { "id": "C", "transitions": { "on_pass": { "goto": "J2" } } },
            { "id": "J1", "trigger": { "type": "after_step", "from": ["A", "B"], "join": "all" }, "transitions": { "on_pass": { "goto": "J2" } } },
            { "id": "J2", "trigger": { "type": "after_step", "from": ["J1", "C"], "join": "all" }, "transitions": { "on_pass": { "goto": "END" } } }
        ]
    });
    let hooks = MockHooks::new(|_, _, _| pass_outcome(json!({})));
    let res = execute_workflow_graph(&doc, hooks.clone(), None, vec![], HashMap::new(), HashMap::new(), None).await;
    assert!(res.ok);
    let calls = hooks.calls.lock().unwrap().clone();
    assert_eq!(calls.get("J1").copied(), Some(1));
    assert_eq!(calls.get("J2").copied(), Some(1));
}

#[tokio::test]
async fn dag_topology_6_nested_parallel_fork() {
    let doc = json!({
        "steps": [
            { "id": "plan", "trigger": { "type": "manual" }, "transitions": { "on_pass": [{ "parallel": ["A", "B"] }] } },
            { "id": "A", "transitions": { "on_pass": [{ "parallel": ["A1", "A2"] }] } },
            { "id": "A1", "transitions": { "on_pass": { "goto": "A_join" } } },
            { "id": "A2", "transitions": { "on_pass": { "goto": "A_join" } } },
            { "id": "A_join", "trigger": { "type": "after_step", "from": ["A1", "A2"], "join": "all" }, "transitions": { "on_pass": { "goto": "Final" } } },
            { "id": "B", "transitions": { "on_pass": { "goto": "Final" } } },
            { "id": "Final", "trigger": { "type": "after_step", "from": ["A_join", "B"], "join": "all" }, "transitions": { "on_pass": { "goto": "END" } } }
        ]
    });
    let hooks = MockHooks::new(|_, _, _| pass_outcome(json!({})));
    let res = execute_workflow_graph(&doc, hooks.clone(), None, vec![], HashMap::new(), HashMap::new(), None).await;
    assert!(res.ok);
    assert_eq!(hooks.calls.lock().unwrap().get("Final").copied(), Some(1));
}

#[tokio::test]
async fn dag_topology_7_retry_inside_parallel_branch() {
    let doc = json!({
        "steps": [
            { "id": "plan", "trigger": { "type": "manual" }, "transitions": { "on_pass": [{ "parallel": ["impl", "tr"] }] } },
            { "id": "impl", "transitions": { "on_pass": { "goto": "cr" } } },
            { "id": "cr", "transitions": { "on_pass": { "goto": "test" }, "on_fail": { "goto": "impl", "bounds": { "max": 2 } } } },
            { "id": "tr", "transitions": { "on_pass": { "goto": "test" } } },
            { "id": "test", "trigger": { "type": "after_step", "from": ["cr", "tr"], "join": "all" }, "transitions": { "on_pass": { "goto": "END" } } }
        ]
    });
    let hooks = MockHooks::new(|step, n, _| {
        if step["id"] == "cr" && n == 1 {
            fail_outcome("lint fail", json!({}))
        } else {
            pass_outcome(json!({}))
        }
    });
    let res = execute_workflow_graph(&doc, hooks.clone(), None, vec![], HashMap::new(), HashMap::new(), None).await;
    assert!(res.ok);
    let calls = hooks.calls.lock().unwrap().clone();
    assert_eq!(calls.get("impl").copied(), Some(2));
    assert_eq!(calls.get("cr").copied(), Some(2));
    assert_eq!(calls.get("tr").copied(), Some(1));
    assert_eq!(calls.get("test").copied(), Some(1));
}

#[tokio::test]
async fn dag_topology_8_retry_above_fork_resets_both_branches() {
    let doc = json!({
        "steps": [
            { "id": "plan", "trigger": { "type": "manual" }, "transitions": { "on_pass": [{ "parallel": ["cr", "tr"] }] } },
            { "id": "cr", "transitions": { "on_pass": { "goto": "test" } } },
            { "id": "tr", "transitions": { "on_pass": { "goto": "test" } } },
            { "id": "test", "trigger": { "type": "after_step", "from": ["cr", "tr"], "join": "all" }, "transitions": { "on_pass": { "goto": "END" }, "on_fail": { "goto": "plan", "bounds": { "max": 2 } } } }
        ]
    });
    let hooks = MockHooks::new(|step, n, _| {
        if step["id"] == "test" && n == 1 {
            fail_outcome("needs replan", json!({}))
        } else {
            pass_outcome(json!({}))
        }
    });
    let res = execute_workflow_graph(&doc, hooks.clone(), None, vec![], HashMap::new(), HashMap::new(), None).await;
    assert!(res.ok);
    let calls = hooks.calls.lock().unwrap().clone();
    assert_eq!(calls.get("plan").copied(), Some(2));
    assert_eq!(calls.get("cr").copied(), Some(2));
    assert_eq!(calls.get("tr").copied(), Some(2));
    assert_eq!(calls.get("test").copied(), Some(2));
}

#[tokio::test]
async fn dag_topology_9_asymmetric_conditional_exit_unblocks_join() {
    let doc = json!({
        "steps": [
            { "id": "plan", "trigger": { "type": "manual" }, "transitions": { "on_pass": [{ "parallel": ["A", "B"] }] } },
            { "id": "A", "transitions": { "on_pass": { "goto": "J" } } },
            { "id": "B", "transitions": { "on_pass": [{ "when": "outputs.skip == true", "goto": "END" }, { "default": true, "goto": "J" }] } },
            { "id": "J", "trigger": { "type": "after_step", "from": ["A", "B"], "join": "all" }, "transitions": { "on_pass": { "goto": "END" } } }
        ]
    });
    let hooks = MockHooks::new(|step, _, _| {
        if step["id"] == "B" {
            pass_outcome(json!({ "outputs": { "skip": true } }))
        } else {
            pass_outcome(json!({}))
        }
    });
    let res = execute_workflow_graph(&doc, hooks.clone(), None, vec![], HashMap::new(), HashMap::new(), None).await;
    assert!(res.ok);
    assert_eq!(hooks.calls.lock().unwrap().get("J").copied(), Some(1));
}

#[tokio::test]
async fn dag_topology_10_self_retry_loop_within_bounds() {
    let doc = json!({
        "steps": [
            { "id": "plan", "trigger": { "type": "manual" }, "transitions": { "on_pass": { "goto": "impl" } } },
            { "id": "impl", "transitions": { "on_pass": { "goto": "END" }, "on_fail": { "goto": "impl", "bounds": { "max": 2 } } } }
        ]
    });
    let hooks = MockHooks::new(|step, n, _| {
        if step["id"] == "impl" && n <= 2 {
            fail_outcome("compile err", json!({}))
        } else {
            pass_outcome(json!({}))
        }
    });
    let res = execute_workflow_graph(&doc, hooks.clone(), None, vec![], HashMap::new(), HashMap::new(), None).await;
    assert!(res.ok);
    assert_eq!(hooks.calls.lock().unwrap().get("impl").copied(), Some(3));
}

#[tokio::test]
async fn resume_fast_forward_and_on_exhausted_actions() {
    let doc = json!({
        "steps": [
            { "id": "plan", "trigger": { "type": "manual" }, "transitions": { "on_pass": [{ "parallel": ["cr", "tr"] }] } },
            { "id": "cr", "transitions": { "on_pass": { "goto": "test" } } },
            { "id": "tr", "transitions": { "on_pass": { "goto": "test" } } },
            { "id": "test", "trigger": { "type": "after_step", "from": ["cr", "tr"], "join": "all" }, "transitions": { "on_pass": { "goto": "END" }, "on_fail": { "goto": "cr", "bounds": { "max": 1 }, "onExhausted": "HUMAN_ESCALATION" } } }
        ]
    });
    let hooks = Arc::new(MockHooks {
        order: Arc::new(Mutex::new(Vec::new())),
        calls: Arc::new(Mutex::new(HashMap::new())),
        delays_ms: HashMap::new(),
        completed_resume: HashSet::from(["plan".into(), "cr".into(), "tr".into()]),
        outcome_fn: Box::new(|step, _, _| {
            if step["id"] == "test" {
                fail_outcome("still failing", json!({}))
            } else {
                pass_outcome(json!({}))
            }
        }),
    });
    let retry_counts = HashMap::from([("test->cr".into(), 1usize)]);
    let res = execute_workflow_graph(
        &doc,
        hooks.clone(),
        Some("plan"),
        vec!["plan".into(), "cr".into(), "tr".into()],
        retry_counts,
        HashMap::new(),
        None,
    )
    .await;
    assert!(!res.ok);
    assert_eq!(res.terminal, "HUMAN_ESCALATION");
    assert!(!hooks.calls.lock().unwrap().contains_key("plan"));
    assert_eq!(hooks.calls.lock().unwrap().get("test").copied(), Some(1));
}

#[test]
fn rerun_seed_state_and_resume_start_step_behave_accurately() {
    let doc = json!({
        "steps": [
            { "id": "plan", "trigger": { "type": "manual" }, "transitions": { "on_pass": [{ "parallel": ["cr", "tr"] }] } },
            { "id": "cr", "transitions": { "on_pass": { "goto": "test" } } },
            { "id": "tr", "transitions": { "on_pass": { "goto": "test" } } },
            { "id": "test", "trigger": { "type": "after_step", "from": ["cr", "tr"], "join": "all" }, "transitions": { "on_pass": { "goto": "END" } } }
        ]
    });
    let prev = json!({
        "completedSteps": ["plan", "cr", "tr", "test"],
        "stepStatus": { "plan": "passed", "cr": "passed", "tr": "passed", "test": "passed" },
        "stepAgents": { "plan": { "agentId": "a1" }, "cr": { "agentId": "a2" }, "tr": { "agentId": "a3" }, "test": { "agentId": "a4" } },
        "stepRunCounts": { "plan": 1, "cr": 1, "tr": 1, "test": 1 },
        "retryCounts": { "test->cr": 1 }
    });
    let seed = build_rerun_seed_state(&doc, Some("cr"), Some(&prev));
    assert!(seed.is_partial_rerun);
    assert!(seed.downstream.contains("cr") && seed.downstream.contains("test"));
    assert!(!seed.downstream.contains("plan") && !seed.downstream.contains("tr"));
    assert_eq!(seed.completed_steps, vec!["plan", "tr"]);
    assert_eq!(seed.step_status.get("cr").and_then(|v| v.as_str()), Some("idle"));
    assert_eq!(seed.step_status.get("tr").and_then(|v| v.as_str()), Some("passed"));
    assert!(seed.step_agents.contains_key("tr"));
    assert!(!seed.step_agents.contains_key("cr"));

    let cp = normalize_checkpoint(
        &json!({
            "workflowId": "demo",
            "status": "done",
            "mode": "live",
            "completedSteps": ["plan"],
            "edgeRetryCounts": { "e1": 1 },
            "stepTerminals": { "plan": { "address": "term_1" } }
        }),
        None,
    )
    .unwrap();
    assert_eq!(cp.status, "completed");
    assert_eq!(cp.retry_counts.get("e1").copied(), Some(1));
    assert!(cp.step_agents.contains_key("plan"));

    let resume_cp = create_checkpoint_payload(&json!({
        "workflowId": "demo",
        "completedSteps": ["plan", "cr"],
        "stepStatus": { "plan": "passed", "cr": "passed", "tr": "failed", "test": "idle" }
    }));
    assert_eq!(resolve_resume_start_step(&doc, &resume_cp).as_deref(), Some("tr"));
}

// ---------------------------------------------------------------------------
// 5. Env Detect Parsers, Provider Overrides, Validator, Installers & Exporters
// ---------------------------------------------------------------------------

#[test]
fn env_parsers_and_filesystem_scanners_work() {
    let kiro = parse_kiro_list_models_output("* claude-sonnet-4.5 (default)\n- claude-opus-4\n  auto\n");
    assert_eq!(kiro.models, vec!["claude-sonnet-4.5", "claude-opus-4", "auto"]);
    assert_eq!(kiro.default_model.as_deref(), Some("claude-sonnet-4.5"));

    let fm = parse_frontmatter("---\nname: \"planner\"\ndescription: Design spec\nmodel: sonnet\n---\n# Body\n");
    assert_eq!(fm.get("name").map(String::as_str), Some("planner"));
    assert_eq!(fm.get("model").map(String::as_str), Some("sonnet"));

    let meta_md = parse_agent_file_meta("---\nname: reviewer\nmodel: opus\n---\nReviews PRs", "ignored.md");
    assert_eq!(meta_md.name.as_deref(), Some("reviewer"));
    assert_eq!(meta_md.model.as_deref(), Some("opus"));
    let meta_json = parse_agent_file_meta(r#"{"name":"coder","description":"Writes","model":"gpt-5"}"#, "fallback.json");
    assert_eq!(meta_json.name.as_deref(), Some("coder"));

    assert_eq!(clean_workspace_var_name(" ${ticket_id} "), "ticket_id");

    let mut acc = WorkspaceListAcc::default();
    assert!(parse_workspace_list_file(
        &json!({ "assignees": ["alice", "alice"], "variables": ["{ticket_id}"], "variableOptions": { "env": ["dev", "prod"] } }).to_string(),
        "config.json",
        "config",
        &mut acc,
    ));
    assert_eq!(acc.variable_options.get("env").unwrap(), &vec!["dev", "prod"]);

    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    std::fs::create_dir_all(root.join(".kiro/agents")).unwrap();
    std::fs::create_dir_all(root.join(".claude/agents")).unwrap();
    std::fs::create_dir_all(root.join(".agenticWorkflows")).unwrap();
    std::fs::write(root.join(".kiro/agents/k-agent.md"), "---\nname: kiro-architect\nmodel: claude-sonnet-4.5\n---\n").unwrap();
    std::fs::write(root.join(".claude/agents/c-agent.md"), "---\nname: claude-reviewer\n---\n").unwrap();
    std::fs::write(root.join(".agenticWorkflows/assignees.txt"), "alice\nbob\n").unwrap();

    let scanned = scan_all_runtime_agents(Some(root), Some(root));
    assert!(scanned.runtimes["kiro"].agents.contains(&"kiro-architect".to_string()));
    assert!(scanned.runtimes["claude-code"].agents.contains(&"claude-reviewer".to_string()));

    let lists = scan_workspace_lists(Some(root), Some(root));
    assert_eq!(lists.assignees, vec!["alice", "bob"]);
}

#[test]
fn provider_override_resolution_and_invocation_builders() {
    let reg = load_runtime_registry(None, Some(&repo_root())).unwrap();
    let catalog = merge_runtime_catalog(
        &reg,
        Some(&json!({
            "runtimes": {
                "claude-code": { "id": "claude-code", "binary": "claude", "available": true },
                "codex": { "id": "codex", "binary": "codex", "available": true },
                "kiro": { "id": "kiro", "binary": "kiro-cli", "available": true }
            }
        })),
    );

    let step = json!({
        "id": "impl",
        "executor": { "provider": "Codex", "model": "gpt-5", "effort": "high", "agent": "coder" }
    });
    assert_eq!(get_step_executor_provider(&step), "Codex");
    let matched = resolve_step_provider_id(&step, Some("claude-code"), &[
        ProviderCandidate { id: "claude-code".into(), name: Some("Claude Code".into()), short_name: Some("claude".into()) },
        ProviderCandidate { id: "codex".into(), name: Some("Codex".into()), short_name: None },
    ]);
    assert_eq!(matched.resolved_id, "codex");

    let rt = resolve_provider_runtime(Some("claude-code"), &step, &catalog);
    assert_eq!(rt.id, "codex");
    assert!(rt.explicit_provider);

    let claude_inv = build_provider_invocation("claude-code", "claude", &json!({ "executor": { "model": "sonnet", "effort": "high", "agent": "arch" } }), "Do X", None, true);
    assert_eq!(claude_inv.kind, "claude");
    assert!(claude_inv.argv.contains(&"--effort".to_string()));
    assert!(claude_inv.argv.contains(&"--agent".to_string()));

    let kiro_inv = build_provider_invocation("kiro", "kiro-cli", &json!({ "executor": { "agent": "k-arch", "model": "auto" } }), "Do Y", None, true);
    assert_eq!(kiro_inv.kind, "kiro");
    assert!(kiro_inv.argv.contains(&"--agent".to_string()));
    assert!(!kiro_inv.argv.iter().any(|a| a == "--model"), "kiro should omit 'auto' model flag");
}

#[test]
fn validator_strict_mode_exporters_and_all_9_runtime_install_plans() {
    let reg = load_runtime_registry(None, Some(&repo_root())).unwrap();
    let ex_doc = load_example_workflow();
    let diags = validate_workflow_doc(&ex_doc, None, &reg, None);
    let errs: Vec<_> = diags.iter().filter(|d| d.severity == "error").collect();
    assert!(errs.is_empty(), "example workflow errors: {errs:?}");

    let mixed_doc = json!({
        "specVersion": spec_meta().spec_version,
        "kind": "AgenticWorkflow",
        "metadata": { "id": "mixed-prov", "name": "Mixed Providers" },
        "steps": [
            {
                "id": "impl",
                "trigger": { "type": "manual" },
                "executor": { "provider": "claude-code", "agent": "coder", "model": "opus", "effort": "ultracode" },
                "instructions": "Implement cleanly.",
                "transitions": { "on_pass": { "goto": "review" } }
            },
            {
                "id": "review",
                "trigger": { "type": "after_step", "from": ["impl"] },
                "executor": { "provider": "codex", "agent": "reviewer", "model": "gpt-5.4", "effort": "xhigh" },
                "instructions": "Review cleanly.",
                "transitions": { "on_pass": { "goto": "END" } }
            }
        ]
    });
    let mixed_diags = validate_workflow_doc(&mixed_doc, Some("codex"), &reg, None);
    assert!(
        !mixed_diags.iter().any(|d| d.code == "W_RUNTIME_EFFORT_FALLBACK" || d.severity == "error"),
        "mixed provider effort validation unexpected diags: {mixed_diags:?}"
    );

    let empty_prov_doc = json!({
        "specVersion": spec_meta().spec_version,
        "kind": "AgenticWorkflow",
        "metadata": { "id": "empty-prov", "name": "Empty Prov" },
        "steps": [{
            "id": "s1",
            "trigger": { "type": "manual" },
            "executor": { "provider": "   " },
            "transitions": { "on_pass": { "goto": "END" } }
        }]
    });
    assert!(validate_workflow_doc(&empty_prov_doc, None, &reg, None).iter().any(|d| d.code == "E_EXECUTOR_PROVIDER"));

    // A2UI & OpenUI exporters
    let a2ui = compile_workflow_to_a2ui_envelopes(&ex_doc);
    assert_eq!(a2ui.len(), 3);
    let mut ui_doc = ex_doc.clone();
    ui_doc["workspace"]["variables"] = json!(["ticket_id"]);
    let openui = compile_workflow_to_openui_lang(&ui_doc);
    assert!(openui.contains("VariableInput("), "openui: {openui}");
    let lib_spec = compile_openui_library_spec(&ui_doc, None);
    assert_eq!(lib_spec["root"], "Stack");

    // Merge marked section idempotency
    let merged = merge_marked_section("# Doc\n", "awf:demo", "Hello");
    assert!(merged.contains("<!-- awf:demo:start -->"));
    let merged2 = merge_marked_section(&merged, "awf:demo", "Updated");
    assert!(!merged2.contains("Hello") && merged2.contains("Updated"));

    // All 9 runtimes install plan generation
    let raw_yaml = stringify_yaml(&ex_doc);
    let rts = reg["runtimes"].as_object().unwrap();
    assert!(rts.len() >= 9, "expected >= 9 runtimes in registry");
    for (rt_id, prof) in rts {
        let plan = generate_install_plan(&ex_doc, &raw_yaml, prof, Some(&reg));
        assert!(
            plan.files.iter().any(|f| f.path.ends_with(".yaml")),
            "runtime {rt_id} plan missing .yaml file"
        );
    }

    assert_eq!(DEFAULT_SHELL_GATE_TIMEOUT_MS, 60000);
    assert_eq!(DEFAULT_STEP_TIMEOUT_SEC, 0);

    // Subworkflow candidate resolution
    let cands = resolve_subworkflow_candidates("./sub", "/work/dir", "/repo", "/repo");
    assert!(cands.iter().any(|c| c.ends_with("sub.yaml")));
    assert_eq!(build_effective_ctx(Some(&ex_doc), &Map::new(), None)["workspace"].is_object(), true);
}

#[test]
fn resolve_variable_sources_scans_dirs_files_and_validates() {
    let tmp = tempfile::tempdir().unwrap();
    let feat_dir = tmp.path().join("features");
    std::fs::create_dir_all(feat_dir.join("auth")).unwrap();
    std::fs::create_dir_all(feat_dir.join("Billing")).unwrap();
    std::fs::create_dir_all(feat_dir.join(".hidden")).unwrap();
    std::fs::create_dir_all(feat_dir.join("node_modules")).unwrap();
    std::fs::write(feat_dir.join("README.md"), "# docs").unwrap();
    std::fs::write(feat_dir.join("spec_v1.yaml"), "a: 1").unwrap();
    std::fs::write(feat_dir.join("spec_v2.yaml"), "a: 2").unwrap();

    let sources = json!({
        "feature": { "dir": "./features", "type": "dirs" },
        "spec_file": { "dir": "./features", "type": "files", "pattern": "spec_*.yaml", "stripExtension": true }
    });
    let resolved = awf::env_detect::resolve_variable_sources(&sources, tmp.path());
    assert_eq!(
        resolved.options.get("feature").cloned().unwrap_or_default(),
        vec!["auth".to_string(), "Billing".to_string()]
    );
    assert_eq!(
        resolved.options.get("spec_file").cloned().unwrap_or_default(),
        vec!["spec_v1".to_string(), "spec_v2".to_string()]
    );
    assert!(resolved.resolved_dirs.get("feature").is_some());

    // Validator accepts valid variableSources and flags invalid type
    let reg = load_runtime_registry(None, Some(&repo_root())).unwrap();
    let doc_ok = json!({
        "specVersion": "0.4",
        "kind": "AgenticWorkflow",
        "metadata": { "id": "feat-test", "name": "Feat Test" },
        "workspace": {
            "variables": ["feature"],
            "variableSources": { "feature": { "dir": "./features", "type": "dirs" } }
        },
        "steps": [{
            "id": "plan",
            "trigger": { "type": "manual" },
            "executor": { "agent": "architect", "model": "opus", "effort": "high" },
            "instructions": "Work on {feature}",
            "transitions": { "on_pass": { "goto": "END" } }
        }]
    });
    let diags_ok = validate_workflow_doc(&doc_ok, None, &reg, None);
    assert_eq!(diags_ok.iter().filter(|d| d.severity == "error").count(), 0);

    let mut doc_bad = doc_ok.clone();
    doc_bad["workspace"]["variableSources"]["feature"]["type"] = json!("bogus");
    let diags_bad = validate_workflow_doc(&doc_bad, None, &reg, None);
    assert!(diags_bad.iter().any(|d| d.code == "E_VARIABLE_SOURCE_TYPE"));
}

#[test]
fn probe_kiro_live_parses_chat_list_models_stdout_stderr_and_bullets() {
    let parsed_table = awf::env_detect::parse_kiro_list_models_output(
        "Available models:\n* auto                  (default) - Models chosen by task\n│ claude-sonnet-4.5 │ 1.3x credits\n  claude-opus-4.5       2.2x credits\n  1. claude-haiku-4.5   0.4x credits\n",
    );
    assert_eq!(parsed_table.default_model.as_deref(), Some("auto"));
    assert_eq!(
        parsed_table.models,
        vec![
            "auto".to_string(),
            "claude-sonnet-4.5".to_string(),
            "claude-opus-4.5".to_string(),
            "claude-haiku-4.5".to_string(),
        ]
    );

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let fake_kiro = tmp.path().join("kiro-cli");
        std::fs::write(
            &fake_kiro,
            "#!/bin/sh\nif [ \"$1\" = \"chat\" ] && [ \"$2\" = \"--list-models\" ]; then\n  echo \"* claude-sonnet-4.5 (default)\" >&2\n  echo \"  claude-opus-4.5\" >&2\n  exit 0\nfi\nexit 1\n",
        )
        .unwrap();
        let mut perms = std::fs::metadata(&fake_kiro).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&fake_kiro, perms).unwrap();

        let live = awf::env_detect::probe_kiro_live(fake_kiro.to_str().unwrap());
        assert_eq!(live.default_model.as_deref(), Some("claude-sonnet-4.5"));
        assert_eq!(
            live.models,
            vec!["claude-sonnet-4.5".to_string(), "claude-opus-4.5".to_string()]
        );

        // Agent files must NEVER pollute runtime model lists (agents only)
        let kiro_agents_dir = tmp.path().join(".kiro/agents");
        std::fs::create_dir_all(&kiro_agents_dir).unwrap();
        std::fs::write(
            kiro_agents_dir.join("analyst.md"),
            "---\nname: analyst\nmodel: bogus-agent-file-model\n---\nPrompt",
        )
        .unwrap();
        let scanned = awf::env_detect::scan_all_runtime_agents(Some(tmp.path()), Some(tmp.path()));
        let kiro_scan = scanned.runtimes.get("kiro").unwrap();
        assert_eq!(kiro_scan.agents, vec!["analyst".to_string()]);
        assert!(kiro_scan.models.is_empty());

        // ACP protocol model discovery (initialize -> session/new -> availableModels)
        let fake_acp = tmp.path().join("fake-acp");
        std::fs::write(
            &fake_acp,
            "#!/bin/sh\nwhile IFS= read -r line; do\n  case \"$line\" in\n    *\"initialize\"*) echo '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1}}' ;;\n    *\"session/new\"*) echo '{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"sessionId\":\"s1\",\"models\":{\"currentModelId\":\"claude-sonnet-4.5\",\"availableModels\":[{\"modelId\":\"auto\"},{\"modelId\":\"claude-sonnet-4.5\"},{\"modelId\":\"claude-opus-4.5\"}]}}}' ; exit 0 ;;\n  esac\ndone\n",
        )
        .unwrap();
        let mut p2 = std::fs::metadata(&fake_acp).unwrap().permissions();
        p2.set_mode(0o755);
        std::fs::set_permissions(&fake_acp, p2).unwrap();

        let acp_res = awf::env_detect::probe_acp_models(fake_acp.to_str().unwrap(), &["acp"], Some(tmp.path()));
        assert_eq!(acp_res.default_model.as_deref(), Some("claude-sonnet-4.5"));
        assert_eq!(
            acp_res.models,
            vec![
                "auto".to_string(),
                "claude-sonnet-4.5".to_string(),
                "claude-opus-4.5".to_string()
            ]
        );

        // Codex interactive app-server JSON-RPC handshake (initialize -> initialized -> model/list)
        let fake_codex = tmp.path().join("fake-codex");
        std::fs::write(
            &fake_codex,
            "#!/bin/sh\nwhile IFS= read -r line; do\n  case \"$line\" in\n    *\"\\\"method\\\":\\\"initialize\\\"\"*) echo '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"ok\":true}}' ;;\n    *\"\\\"method\\\":\\\"model/list\\\"\"*) echo '{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"data\":[{\"id\":\"gpt-5.4\",\"isDefault\":true,\"supportedReasoningEfforts\":[\"low\",\"medium\",\"high\",\"xhigh\"]},{\"id\":\"gpt-5.4-mini\"}]}}' ; exit 0 ;;\n  esac\ndone\n",
        )
        .unwrap();
        let mut p3 = std::fs::metadata(&fake_codex).unwrap().permissions();
        p3.set_mode(0o755);
        std::fs::set_permissions(&fake_codex, p3).unwrap();

        let codex_res = awf::env_detect::probe_codex_app_server_models(fake_codex.to_str().unwrap(), "0.4");
        assert_eq!(codex_res.default_model.as_deref(), Some("gpt-5.4"));
        assert_eq!(codex_res.models, vec!["gpt-5.4".to_string(), "gpt-5.4-mini".to_string()]);
        assert_eq!(
            codex_res.efforts,
            vec!["low".to_string(), "medium".to_string(), "high".to_string(), "xhigh".to_string()]
        );

        // Claude interactive control_request handshake (initialize -> control_response)
        let fake_claude = tmp.path().join("fake-claude");
        std::fs::write(
            &fake_claude,
            "#!/bin/sh\nwhile IFS= read -r line; do\n  case \"$line\" in\n    *\"control_request\"*) echo '{\"type\":\"control_response\",\"response\":{\"response\":{\"models\":[{\"value\":\"claude-opus-5-5\",\"supportedEffortLevels\":[\"low\",\"medium\",\"high\",\"max\"]},{\"value\":\"claude-sonnet-5-5\"}]}}}' ; exit 0 ;;\n  esac\ndone\n",
        )
        .unwrap();
        let mut p4 = std::fs::metadata(&fake_claude).unwrap().permissions();
        p4.set_mode(0o755);
        std::fs::set_permissions(&fake_claude, p4).unwrap();

        let (c_models, c_efforts) = awf::env_detect::probe_claude_live(fake_claude.to_str().unwrap());
        assert_eq!(c_models, vec!["claude-opus-5-5".to_string(), "claude-sonnet-5-5".to_string()]);
        assert_eq!(
            c_efforts,
            vec!["low".to_string(), "medium".to_string(), "high".to_string(), "max".to_string()]
        );
    }
}

#[test]
fn output_var_in_dir_path_and_embedded_skills_are_up_to_date() {
    assert!(awf::spec::SKILL_AUTHOR_MD.contains("variableSources"));
    assert!(awf::spec::SKILL_AUTHOR_MD.contains("dir: features/{feature}"));
    assert!(awf::spec::SKILL_RUNNER_MD.contains("variableSources"));
    assert!(awf::spec::SKILL_AUTHOR_MD.contains("minItems"));
    assert!(awf::spec::SKILL_RUNNER_MD.contains("allowUnchanged"));
    assert!(awf::spec::SKILL_RUNNER_MD.contains("Never mark a step `passed` if any check above fails"));

    let bad_doc = json!({
        "specVersion": "0.4",
        "kind": "AgenticWorkflow",
        "metadata": { "id": "var-test", "name": "Var Test" },
        "workspace": {
            "variables": ["feature"],
            "variableSources": { "feature": { "dir": "./features", "type": "dirs" } }
        },
        "steps": [{
            "id": "design",
            "trigger": { "type": "manual" },
            "executor": { "agent": "architect", "model": "orchestrator", "effort": "medium" },
            "instructions": "Write design",
            "outputs": [
                { "name": "features/{feature}/design.md" },
                { "name": "spec.md", "dir": "docs/{missing_var}" }
            ],
            "transitions": { "on_pass": { "goto": "END" } }
        }]
    });
    let reg = awf::spec::load_runtime_registry(None, None).unwrap();
    let diags = awf::yaml_doc::validate_workflow_doc(&bad_doc, None, &reg, None);
    assert!(diags.iter().any(|d| d.code == "E_OUTPUT_PATH_IN_NAME"));
    assert!(diags.iter().any(|d| d.code == "W_UNDECLARED_VAR" && d.path.contains("spec.md.dir")));

    let good_doc = json!({
        "specVersion": "0.4",
        "kind": "AgenticWorkflow",
        "metadata": { "id": "var-good", "name": "Var Good" },
        "workspace": {
            "variables": ["feature"],
            "variableSources": { "feature": { "dir": "./features", "type": "dirs" } }
        },
        "steps": [{
            "id": "design",
            "trigger": { "type": "manual" },
            "executor": { "agent": "architect", "model": "orchestrator", "effort": "medium" },
            "instructions": "Write design",
            "outputs": [{ "name": "design.md", "dir": "features/{feature}" }],
            "transitions": { "on_pass": { "goto": "END" } }
        }]
    });
    let good_diags = awf::yaml_doc::validate_workflow_doc(&good_doc, None, &reg, None);
    assert!(
        !good_diags.iter().any(|d| d.severity == "error" || d.code == "W_UNDECLARED_VAR"),
        "Unexpected diagnostics: {good_diags:?}"
    );
    let prof = reg.pointer("/runtimes/claude-code").unwrap();
    let plan = awf::installer::generate_install_plan(&good_doc, "specVersion: \"0.4\"\n", prof, Some(&reg));
    let step_cmd = plan.files.iter().find(|f| f.path.contains("wf-var-good-design")).unwrap();
    assert!(step_cmd.content.contains("scan dirs in ./features"));
    assert!(step_cmd.content.contains("missing output files MUST fail the step"));
}

#[test]
fn inspect_step_artifacts_and_read_artifact_preview_handle_vars_upstream_from_and_binary() {
    let tmp = tempfile::tempdir().unwrap();
    let feat_dir = tmp.path().join("features").join("auth");
    std::fs::create_dir_all(&feat_dir).unwrap();
    std::fs::write(feat_dir.join("design.md"), "# Auth Design\n\nDetails here.\n").unwrap();
    std::fs::write(feat_dir.join("deck_auth.pptx"), b"PK\x03\x04\x00\x00binary-pptx").unwrap();

    let doc = json!({
        "specVersion": "0.4",
        "kind": "AgenticWorkflow",
        "metadata": { "id": "art-test", "name": "Art Test" },
        "workspace": {
            "variables": ["feature"]
        },
        "steps": [
            {
                "id": "design",
                "name": "Design",
                "outputs": [
                    { "name": "design.md", "dir": "features/{feature}" },
                    { "name": "deck_{feature}.pptx", "dir": "features/{feature}" }
                ],
                "transitions": { "on_pass": { "goto": "review" } }
            },
            {
                "id": "review",
                "name": "Review",
                "inputs": [
                    { "name": "design.md", "from": "steps.design.outputs.design.md" }
                ],
                "outputs": [
                    { "name": "review_{feature}.md", "dir": "features/{feature}" }
                ],
                "transitions": { "on_pass": { "goto": "END" } }
            }
        ]
    });

    let mut vars = serde_json::Map::new();
    vars.insert("feature".into(), json!("auth"));

    let design_info = awf::engine::edges::inspect_step_artifacts(
        &doc,
        "design",
        tmp.path().to_str().unwrap(),
        &vars,
    );
    assert_eq!(design_info["ok"], json!(true));
    let design_outs = design_info["outputs"].as_array().unwrap();
    assert_eq!(design_outs.len(), 2);
    assert_eq!(design_outs[0]["exists"], json!(true));
    assert_eq!(design_outs[0]["isBinary"], json!(false));
    assert_eq!(design_outs[0]["relativePath"], json!("features/auth/design.md"));
    assert_eq!(design_outs[1]["exists"], json!(true));
    assert_eq!(design_outs[1]["isBinary"], json!(true));
    assert_eq!(design_outs[1]["displayName"], json!("deck_auth.pptx"));

    let review_info = awf::engine::edges::inspect_step_artifacts(
        &doc,
        "review",
        tmp.path().to_str().unwrap(),
        &vars,
    );
    let rev_ins = review_info["inputs"].as_array().unwrap();
    let rev_outs = review_info["outputs"].as_array().unwrap();
    // Inherited upstream producer `dir: features/{feature}` via `from`!
    assert_eq!(rev_ins[0]["exists"], json!(true));
    assert_eq!(rev_ins[0]["relativePath"], json!("features/auth/design.md"));
    assert_eq!(rev_outs[0]["exists"], json!(false));
    assert_eq!(rev_outs[0]["relativePath"], json!("features/auth/review_auth.md"));

    let text_prev = awf::engine::edges::read_artifact_preview(
        rev_ins[0]["resolvedPath"].as_str().unwrap(),
        None,
        65536,
    );
    assert_eq!(text_prev["ok"], json!(true));
    assert_eq!(text_prev["exists"], json!(true));
    assert_eq!(text_prev["isBinary"], json!(false));
    assert!(text_prev["content"].as_str().unwrap().contains("# Auth Design"));

    let bin_prev = awf::engine::edges::read_artifact_preview(
        design_outs[1]["resolvedPath"].as_str().unwrap(),
        None,
        65536,
    );
    assert_eq!(bin_prev["exists"], json!(true));
    assert_eq!(bin_prev["isBinary"], json!(true));

    let miss_prev = awf::engine::edges::read_artifact_preview(
        rev_outs[0]["resolvedPath"].as_str().unwrap(),
        None,
        65536,
    );
    assert_eq!(miss_prev["exists"], json!(false));
}

#[test]
fn edge_empty_whitespace_and_invalid_json_outputs_fail() {
    let tmp = tempfile::tempdir().unwrap();
    let cwd = tmp.path().to_str().unwrap();
    let vars = serde_json::Map::new();
    let empty_snap = awf::engine::edges::OutputSnapshot::default();

    // 1. 0-byte file -> FAIL
    std::fs::write(tmp.path().join("empty.md"), "").unwrap();
    let step_empty = json!({ "id": "s1", "outputs": [{ "name": "empty.md" }] });
    let err = awf::engine::edges::verify_step_outputs_post_run(&step_empty, None, cwd, &vars, None, &empty_snap)
        .unwrap_err();
    assert!(err.contains("empty (0 bytes)"), "got: {err}");

    // 2. allowEmpty: true -> PASS
    let step_allow = json!({ "id": "s1", "outputs": [{ "name": "empty.md", "allowEmpty": true }] });
    assert!(awf::engine::edges::verify_step_outputs_post_run(&step_allow, None, cwd, &vars, None, &empty_snap).is_ok());

    // 3. Whitespace-only file -> FAIL
    std::fs::write(tmp.path().join("ws.md"), "   \n\t\n  ").unwrap();
    let step_ws = json!({ "id": "s2", "outputs": [{ "name": "ws.md" }] });
    let err = awf::engine::edges::verify_step_outputs_post_run(&step_ws, None, cwd, &vars, None, &empty_snap)
        .unwrap_err();
    assert!(err.contains("whitespace"), "got: {err}");

    // 4. Invalid JSON -> FAIL
    std::fs::write(tmp.path().join("bad.json"), "{ not valid json").unwrap();
    let step_bad = json!({ "id": "s3", "outputs": [{ "name": "bad.json" }] });
    let err = awf::engine::edges::verify_step_outputs_post_run(&step_bad, None, cwd, &vars, None, &empty_snap)
        .unwrap_err();
    assert!(err.contains("invalid JSON"), "got: {err}");

    // 5. Empty JSON array [] -> FAIL
    std::fs::write(tmp.path().join("arr.json"), "[]").unwrap();
    let step_arr = json!({ "id": "s4", "outputs": [{ "name": "arr.json" }] });
    let err = awf::engine::edges::verify_step_outputs_post_run(&step_arr, None, cwd, &vars, None, &empty_snap)
        .unwrap_err();
    assert!(err.contains("JSON file is empty"), "got: {err}");

    // 6. Directory at output path -> FAIL
    std::fs::create_dir(tmp.path().join("dir.md")).unwrap();
    let step_dir = json!({ "id": "s5", "outputs": [{ "name": "dir.md" }] });
    let err = awf::engine::edges::verify_step_outputs_post_run(&step_dir, None, cwd, &vars, None, &empty_snap)
        .unwrap_err();
    assert!(err.contains("directory"), "got: {err}");

    // 7. minBytes enforcement
    std::fs::write(tmp.path().join("short.md"), "hi").unwrap();
    let step_minb = json!({ "id": "s6", "outputs": [{ "name": "short.md", "minBytes": 50 }] });
    let err = awf::engine::edges::verify_step_outputs_post_run(&step_minb, None, cwd, &vars, None, &empty_snap)
        .unwrap_err();
    assert!(err.contains("minBytes 50"), "got: {err}");
}

#[test]
fn edge_stale_file_from_previous_run_fails_until_updated() {
    let tmp = tempfile::tempdir().unwrap();
    let cwd = tmp.path().to_str().unwrap();
    let vars = serde_json::Map::new();
    let out_path = tmp.path().join("hypotheses.md");
    std::fs::write(&out_path, "## Hypotheses\n- H1: old run\n").unwrap();

    let step = json!({ "id": "hyp", "outputs": [{ "name": "hypotheses.md" }] });
    let pre_snap = awf::engine::edges::capture_output_snapshots(&step, cwd, &vars, None);

    // Step finishes without touching the file -> stale FAIL!
    let err = awf::engine::edges::verify_step_outputs_post_run(&step, None, cwd, &vars, None, &pre_snap)
        .unwrap_err();
    assert!(err.contains("stale file from a previous run"), "got: {err}");

    // allowUnchanged: true -> PASS
    let step_allow = json!({
        "id": "hyp",
        "outputs": [{ "name": "hypotheses.md", "allowUnchanged": true }]
    });
    assert!(awf::engine::edges::verify_step_outputs_post_run(&step_allow, None, cwd, &vars, None, &pre_snap).is_ok());

    // Step writes updated content -> PASS
    std::thread::sleep(std::time::Duration::from_millis(15));
    std::fs::write(&out_path, "## Hypotheses\n- H1: new run\n- H2: new run\n").unwrap();
    assert!(awf::engine::edges::verify_step_outputs_post_run(&step, None, cwd, &vars, None, &pre_snap).is_ok());
}

#[test]
fn edge_structured_item_count_hypotheses_min_and_max() {
    let tmp = tempfile::tempdir().unwrap();
    let cwd = tmp.path().to_str().unwrap();
    let vars = serde_json::Map::new();
    let empty_snap = awf::engine::edges::OutputSnapshot::default();
    let path = tmp.path().join("hypotheses.md");

    let step = json!({
        "id": "generate_hypotheses",
        "outputs": [{
            "name": "hypotheses.md",
            "itemKey": "Hypotheses",
            "minItems": 3,
            "maxItems": 4,
            "requiredSections": ["## Hypotheses", "## Evidence"]
        }]
    });

    // 0 hypotheses (prose only, no items) -> FAIL
    std::fs::write(&path, "## Hypotheses\nNo hypotheses generated.\n## Evidence\nNone.\n").unwrap();
    let err = awf::engine::edges::verify_step_outputs_post_run(&step, None, cwd, &vars, None, &empty_snap)
        .unwrap_err();
    assert!(err.contains("at least 3 structured item(s)"), "got: {err}");
    assert!(err.contains("found 0"), "got: {err}");

    // 1 hypothesis when 3 required -> FAIL
    std::fs::write(&path, "## Hypotheses\n- H1: only one\n## Evidence\nSome data\n").unwrap();
    let err = awf::engine::edges::verify_step_outputs_post_run(&step, None, cwd, &vars, None, &empty_snap)
        .unwrap_err();
    assert!(err.contains("at least 3 structured item(s)"), "got: {err}");
    assert!(err.contains("found 1"), "got: {err}");

    // 3 hypotheses but missing required section -> FAIL
    std::fs::write(&path, "## Hypotheses\n- H1: a\n- H2: b\n- H3: c\n").unwrap();
    let err = awf::engine::edges::verify_step_outputs_post_run(&step, None, cwd, &vars, None, &empty_snap)
        .unwrap_err();
    assert!(err.contains("missing required section"), "got: {err}");

    // 3 hypotheses + required sections -> PASS
    std::fs::write(&path, "## Hypotheses\n- H1: a\n- H2: b\n- H3: c\n## Evidence\nLogs\n").unwrap();
    assert!(awf::engine::edges::verify_step_outputs_post_run(&step, None, cwd, &vars, None, &empty_snap).is_ok());

    // 5 hypotheses when maxItems is 4 -> FAIL
    std::fs::write(&path, "## Hypotheses\n- H1: a\n- H2: b\n- H3: c\n- H4: d\n- H5: e\n## Evidence\nLogs\n").unwrap();
    let err = awf::engine::edges::verify_step_outputs_post_run(&step, None, cwd, &vars, None, &empty_snap)
        .unwrap_err();
    assert!(err.contains("at most 4 structured item(s)"), "got: {err}");
}

#[test]
fn edge_downstream_foreach_contract_enforced_at_producer() {
    let tmp = tempfile::tempdir().unwrap();
    let cwd = tmp.path().to_str().unwrap();
    let vars = serde_json::Map::new();
    let empty_snap = awf::engine::edges::OutputSnapshot::default();
    let path = tmp.path().join("hypotheses.json");

    let doc = json!({
        "steps": [
            {
                "id": "propose",
                "outputs": [{ "name": "hypotheses.json" }]
            },
            {
                "id": "validate_each",
                "execution": {
                    "mode": "for_each",
                    "items": "steps.propose.outputs.hypotheses.json",
                    "item_key": "hypotheses",
                    "min_items": 3
                }
            }
        ]
    });
    let step = &doc["steps"][0];

    // Only 1 hypothesis in JSON -> fails right at `propose` because downstream `validate_each` needs 3!
    std::fs::write(&path, r#"{"hypotheses": [{"id": "H1", "title": "Only one"}]}"#).unwrap();
    let err = awf::engine::edges::verify_step_outputs_post_run(step, Some(&doc), cwd, &vars, None, &empty_snap)
        .unwrap_err();
    assert!(err.contains("downstream for_each step \"validate_each\""), "got: {err}");
    assert!(err.contains("requires at least 3 item(s)"), "got: {err}");

    // 3 hypotheses -> PASS
    std::fs::write(
        &path,
        r#"{"hypotheses": [{"id": "H1"}, {"id": "H2"}, {"id": "H3"}]}"#,
    )
    .unwrap();
    assert!(awf::engine::edges::verify_step_outputs_post_run(step, Some(&doc), cwd, &vars, None, &empty_snap).is_ok());
}

#[test]
fn edge_pre_step_unresolved_var_and_missing_or_empty_required_input() {
    let tmp = tempfile::tempdir().unwrap();
    let cwd = tmp.path().to_str().unwrap();
    let vars = serde_json::Map::new();

    // 1. Unresolved {feature} placeholder -> FAIL before agent starts
    let step_var = json!({
        "id": "design",
        "outputs": [{ "name": "design.md", "dir": "features/{feature}" }]
    });
    let err = awf::engine::edges::validate_pre_step_inputs(&step_var, None, cwd, &vars, None)
        .unwrap_err();
    assert!(err.contains("unresolved variable placeholder"), "got: {err}");
    assert!(err.contains("{feature}"), "got: {err}");

    // 2. Missing required input -> FAIL
    let step_miss = json!({
        "id": "review",
        "inputs": [{ "name": "spec.md", "required": true }]
    });
    let err = awf::engine::edges::validate_pre_step_inputs(&step_miss, None, cwd, &vars, None)
        .unwrap_err();
    assert!(err.contains("does not exist"), "got: {err}");

    // 3. Empty required input -> FAIL
    std::fs::write(tmp.path().join("spec.md"), "   \n").unwrap();
    let err = awf::engine::edges::validate_pre_step_inputs(&step_miss, None, cwd, &vars, None)
        .unwrap_err();
    assert!(err.contains("whitespace"), "got: {err}");

    // 4. Optional input (required: false) or allowEmpty: true -> PASS
    let step_opt = json!({
        "id": "review",
        "inputs": [
            { "name": "missing_retry_feedback.md", "required": false },
            { "name": "spec.md", "required": true, "allowEmpty": true }
        ]
    });
    assert!(awf::engine::edges::validate_pre_step_inputs(&step_opt, None, cwd, &vars, None).is_ok());
}

#[tokio::test]
async fn edge_live_runner_foreach_zero_items_fails_unless_min_items_zero() {
    let tmp = tempfile::tempdir().unwrap();
    let cwd = tmp.path().to_str().unwrap();
    std::fs::write(tmp.path().join("items.json"), r#"{"hypotheses": []}"#).unwrap();

    let make_doc = |min_items: Option<u64>| {
        let mut exec = json!({
            "mode": "for_each",
            "items": "items.json",
            "item_key": "hypotheses",
            "max_concurrency": 2
        });
        if let Some(m) = min_items {
            exec["min_items"] = json!(m);
        }
        json!({
            "specVersion": "1.2",
            "kind": "AgenticWorkflow",
            "metadata": { "id": "fe_test", "name": "ForEach Test" },
            "steps": [
                {
                    "id": "check_hyps",
                    "name": "Check Hypotheses",
                    "trigger": { "type": "manual" },
                    "execution": exec,
                    "executor": { "agent": "orchestrator", "model": "orchestrator", "effort": "low" },
                    "instructions": "Check each hypothesis",
                    "transitions": { "on_pass": { "goto": "END" } }
                }
            ]
        })
    };

    struct DummyCb;
    #[async_trait::async_trait]
    impl awf::engine::runner::RunnerCallbacks for DummyCb {
        async fn on_event(
            &self,
            _: awf::engine::runner::RuntimeEvent,
            _: bool,
            _: Option<&str>,
        ) {
        }
    }

    // Default (min_items = 1) in live mode -> 0 items MUST FAIL
    let mut opts = awf::engine::runner::WorkflowRunOptions::default();
    opts.mode = "live".to_string();
    opts.cwd = Some(cwd.to_string());
    let exec_arc: Arc<dyn awf::engine::executors::StepExecutor> =
        Arc::new(awf::engine::executors::CliStepExecutor);
    let cb_arc: Arc<dyn awf::engine::runner::RunnerCallbacks> = Arc::new(DummyCb);
    let res_fail = awf::engine::runner::execute_workflow(
        make_doc(None),
        opts,
        exec_arc.clone(),
        cb_arc.clone(),
        Arc::new(AtomicBool::new(false)),
    )
    .await;
    assert!(!res_fail.ok, "0 items in live for_each must fail by default");

    // Explicit min_items: 0 -> 0 items PASSES
    let mut opts_ok = awf::engine::runner::WorkflowRunOptions::default();
    opts_ok.mode = "live".to_string();
    opts_ok.cwd = Some(cwd.to_string());
    let res_ok = awf::engine::runner::execute_workflow(
        make_doc(Some(0)),
        opts_ok,
        exec_arc,
        cb_arc,
        Arc::new(AtomicBool::new(false)),
    )
    .await;
    assert!(res_ok.ok, "min_items: 0 should allow 0 items to pass");
}

#[test]
fn edge_validator_rejects_invalid_output_and_foreach_bounds() {
    let bad_doc = json!({
        "specVersion": "1.2",
        "kind": "AgenticWorkflow",
        "metadata": { "id": "bad_bounds", "name": "Bad Bounds" },
        "steps": [
            {
                "id": "s1",
                "name": "Step 1",
                "trigger": { "type": "manual" },
                "executor": { "agent": "orchestrator", "model": "orchestrator", "effort": "low" },
                "instructions": "Produce output",
                "outputs": [
                    { "name": "out.md", "minItems": 5, "maxItems": 2, "minBytes": -1 }
                ],
                "transitions": { "on_pass": { "goto": "s2" } }
            },
            {
                "id": "s2",
                "name": "Step 2",
                "trigger": { "type": "after_step", "from": "s1" },
                "execution": {
                    "mode": "for_each",
                    "items": "steps.s1.outputs.out.md",
                    "min_items": 4,
                    "max_items": 2
                },
                "executor": { "agent": "orchestrator", "model": "orchestrator", "effort": "low" },
                "instructions": "Consume",
                "transitions": { "on_pass": { "goto": "END" } }
            }
        ]
    });
    let issues = awf::yaml_doc::validate_workflow_doc(&bad_doc, None, &json!({}), None);
    let codes: Vec<&str> = issues.iter().map(|i| i.code.as_str()).collect();
    assert!(codes.contains(&"E_OUTPUT_CONTRACT"), "issues: {:?}", issues);
    assert!(codes.contains(&"E_FOREACH_BOUNDS"), "issues: {:?}", issues);
}

#[tokio::test]
async fn combo_for_each_with_uses_subworkflow_and_per_item_outputs() {
    let tmp = tempfile::tempdir().unwrap();
    let cwd = tmp.path().to_str().unwrap();

    // Upstream Use Cases file with 3 UCs (UC-2 depends on UC-1)
    std::fs::write(
        tmp.path().join("use_cases.md"),
        "## Use Cases\n- [UC-1] Login flow\n- [UC-2] Token refresh (depends_on: UC-1)\n- [UC-3] Logout flow\n",
    )
    .unwrap();

    // Reusable sub-workflow invoked once per UC
    let sub_yaml = r#"specVersion: "1.2"
kind: AgenticWorkflow
metadata:
  id: uc_sub
  name: UC Sub-workflow
workspace:
  variables:
    - uc_id
    - uc_title
steps:
  - id: run_uc
    name: Run UC
    trigger:
      type: manual
    executor:
      agent: orchestrator
      model: orchestrator
      effort: low
    instructions: "Implement {uc_id} ({uc_title})"
    outputs:
      - name: "{uc_id}.md"
        dir: uc_results
    transitions:
      on_pass:
        goto: END
"#;
    std::fs::write(tmp.path().join("uc_sub.yaml"), sub_yaml).unwrap();

    // Parent workflow combining `execution.mode: for_each` + `uses: uc_sub.yaml` + `with:` + per-item `{item.id}` output
    let parent_doc = json!({
        "specVersion": "1.2",
        "kind": "AgenticWorkflow",
        "metadata": { "id": "parent_uc", "name": "Parent UC Workflow" },
        "steps": [
            {
                "id": "per_uc",
                "name": "Run Per UC",
                "trigger": { "type": "manual" },
                "uses": "uc_sub.yaml",
                "with": {
                    "uc_id": "{item.id}",
                    "uc_title": "{item.label}"
                },
                "execution": {
                    "mode": "for_each",
                    "items": "use_cases.md",
                    "item_key": "Use Cases",
                    "dependency_field": "depends_on",
                    "max_concurrency": 2
                },
                "outputs": [
                    { "name": "{item.id}.md", "dir": "uc_results" }
                ],
                "transitions": { "on_pass": { "goto": "END" } }
            }
        ]
    });

    // Validator should NOT warn W_UNDECLARED_VAR for `{item.id}` on a for_each step
    let val_issues = awf::yaml_doc::validate_workflow_doc(&parent_doc, None, &json!({}), None);
    assert!(
        !val_issues.iter().any(|i| i.code == "W_UNDECLARED_VAR"),
        "unexpected W_UNDECLARED_VAR: {:?}",
        val_issues
    );

    // Mock executor that records each sub-workflow step prompt & writes uc_results/<uc_id>.md
    struct MockUcExec {
        seen_prompts: Arc<Mutex<Vec<String>>>,
        root: std::path::PathBuf,
    }
    #[async_trait::async_trait]
    impl awf::engine::executors::StepExecutor for MockUcExec {
        async fn execute_agent(
            &self,
            req: awf::engine::executors::AgentExecRequest,
            _is_aborted: Arc<AtomicBool>,
            _cb: Arc<dyn awf::engine::executors::StepExecutorCallbacks>,
        ) -> awf::engine::executors::AgentExecResult {
            self.seen_prompts.lock().unwrap().push(req.prompt.clone());
            // Extract UC-1 / UC-2 / UC-3 from prompt and create expected output file
            let re = regex::Regex::new(r"(UC-\d+)").unwrap();
            if let Some(caps) = re.captures(&req.prompt) {
                let uc = caps.get(1).unwrap().as_str();
                let dir = self.root.join("uc_results");
                let _ = std::fs::create_dir_all(&dir);
                let _ = std::fs::write(dir.join(format!("{uc}.md")), format!("# {uc} done\n"));
            }
            awf::engine::executors::AgentExecResult {
                ok: true,
                output_text: "done".to_string(),
                ..Default::default()
            }
        }
    }
    struct DummyCb;
    #[async_trait::async_trait]
    impl awf::engine::runner::RunnerCallbacks for DummyCb {
        async fn on_event(
            &self,
            _: awf::engine::runner::RuntimeEvent,
            _: bool,
            _: Option<&str>,
        ) {
        }
    }

    let seen = Arc::new(Mutex::new(Vec::new()));
    let exec_arc: Arc<dyn awf::engine::executors::StepExecutor> = Arc::new(MockUcExec {
        seen_prompts: Arc::clone(&seen),
        root: tmp.path().to_path_buf(),
    });
    let cb_arc: Arc<dyn awf::engine::runner::RunnerCallbacks> = Arc::new(DummyCb);

    let mut opts = awf::engine::runner::WorkflowRunOptions::default();
    opts.mode = "live".to_string();
    opts.cwd = Some(cwd.to_string());
    opts.base_dir = Some(cwd.to_string());

    let res = awf::engine::runner::execute_workflow(
        parent_doc,
        opts,
        exec_arc,
        cb_arc,
        Arc::new(AtomicBool::new(false)),
    )
    .await;
    assert!(res.ok, "for_each + uses must succeed, got: {}", res.reason);

    let prompts = seen.lock().unwrap().clone();
    assert_eq!(prompts.len(), 3, "sub-workflow must run once per UC (3 times), got: {prompts:?}");
    let joined = prompts.join("\n---\n");
    assert!(joined.contains("Implement UC-1 (Login flow)"), "prompts: {joined}");
    assert!(joined.contains("Implement UC-2 (Token refresh"), "prompts: {joined}");
    assert!(joined.contains("Implement UC-3 (Logout flow)"), "prompts: {joined}");
    // Dependency order check: UC-1 must run before UC-2
    let idx_uc1 = prompts.iter().position(|p| p.contains("UC-1")).unwrap();
    let idx_uc2 = prompts.iter().position(|p| p.contains("UC-2")).unwrap();
    assert!(idx_uc1 < idx_uc2, "UC-1 must precede UC-2: {prompts:?}");
    // All 3 per-item output files must exist
    assert!(tmp.path().join("uc_results/UC-1.md").is_file());
    assert!(tmp.path().join("uc_results/UC-2.md").is_file());
    assert!(tmp.path().join("uc_results/UC-3.md").is_file());
}
