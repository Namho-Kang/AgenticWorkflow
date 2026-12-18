use crate::engine::expr::{
    evaluate_condition, extract_text_fields, get_dir_name, glob_to_regex, join_path,
    resolve_artifact_path, resolve_dotted_segments, strip_extension, substitute_vars,
    truncate_snippet, DEFAULT_EFFORTS, MAX_SNIPPET_CHARS,
};
use crate::engine::prompt::InjectedFileEntry;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::path::PathBuf;

fn to_arr(val: Option<&Value>) -> Vec<Value> {
    match val {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(a)) => a.clone(),
        Some(v) => vec![v.clone()],
    }
}

#[derive(Debug, Clone)]
pub struct EdgeSelection {
    pub edge: Option<Value>,
    pub matched_by: &'static str,
}

fn select_transition_edge(raw_edges: Option<&Value>, ctx: &Value) -> EdgeSelection {
    let edges = to_arr(raw_edges);
    if edges.is_empty() {
        return EdgeSelection {
            edge: None,
            matched_by: "none",
        };
    }

    for e in &edges {
        if let Some(when_expr) = e
            .get("when")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
        {
            if evaluate_condition(when_expr, ctx) == Some(true) {
                return EdgeSelection {
                    edge: Some(e.clone()),
                    matched_by: "when",
                };
            }
        }
    }

    for e in &edges {
        if e.get("default").and_then(|v| v.as_bool()) == Some(true) {
            return EdgeSelection {
                edge: Some(e.clone()),
                matched_by: "default",
            };
        }
    }

    for e in &edges {
        let has_when = e
            .get("when")
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        if !has_when {
            return EdgeSelection {
                edge: Some(e.clone()),
                matched_by: "unconditional",
            };
        }
    }

    EdgeSelection {
        edge: None,
        matched_by: "none",
    }
}

pub fn select_pass_edge(step: &Value, ctx: &Value) -> EdgeSelection {
    select_transition_edge(step.pointer("/transitions/on_pass"), ctx)
}

pub fn select_fail_edge(step: &Value, ctx: &Value) -> EdgeSelection {
    select_transition_edge(step.pointer("/transitions/on_fail"), ctx)
}

pub fn resolve_escalated_executor(
    step: &Value,
    fail_edge: &Value,
    runtime_profile: Option<&Value>,
) -> Value {
    let mut next = step
        .get("executor")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();

    let Some(esc) = fail_edge.get("escalate").and_then(|v| v.as_object()) else {
        return Value::Object(next);
    };

    if let Some(prov) = esc.get("provider").and_then(|v| v.as_str()).map(|s| s.trim()).filter(|s| !s.is_empty()) {
        next.insert("provider".to_string(), Value::String(prov.to_string()));
        next.remove("runtime");
    }
    if let Some(m) = esc.get("model").and_then(|v| v.as_str()).map(|s| s.trim()).filter(|s| !s.is_empty()) {
        next.insert("model".to_string(), Value::String(m.to_string()));
    }
    if let Some(req) = esc.get("effort").and_then(|v| v.as_str()).map(|s| s.trim()).filter(|s| !s.is_empty()) {
        if req == "+1" {
            let prof_efforts: Vec<String> = runtime_profile
                .and_then(|p| p.get("efforts"))
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            let scale: Vec<String> = if !prof_efforts.is_empty() {
                prof_efforts
            } else {
                DEFAULT_EFFORTS.iter().map(|s| (*s).to_string()).collect()
            };

            let cur_raw = next
                .get("effort")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();

            if let Some(idx) = scale.iter().position(|e| e == &cur_raw) {
                let next_idx = (idx + 1).min(scale.len() - 1);
                next.insert("effort".to_string(), Value::String(scale[next_idx].clone()));
            } else if let Some(std_idx) = DEFAULT_EFFORTS.iter().position(|&e| e == cur_raw) {
                let mut bumped = scale.last().cloned().unwrap_or_else(|| "high".to_string());
                for &lvl in &DEFAULT_EFFORTS[std_idx + 1..] {
                    if scale.iter().any(|s| s == lvl) {
                        bumped = lvl.to_string();
                        break;
                    }
                }
                next.insert("effort".to_string(), Value::String(bumped));
            } else {
                let def_eff = runtime_profile
                    .and_then(|p| p.get("defaultEffort"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("medium")
                    .to_ascii_lowercase();
                let def_idx = scale.iter().position(|e| e == &def_eff);
                let idx = match def_idx {
                    Some(di) => (di + 1).min(scale.len() - 1),
                    None => ((scale.len() / 2) + 1).min(scale.len().saturating_sub(1)),
                };
                if let Some(v) = scale.get(idx) {
                    next.insert("effort".to_string(), Value::String(v.clone()));
                }
            }
        } else {
            next.insert("effort".to_string(), Value::String(req.to_string()));
        }
    }

    Value::Object(next)
}

pub fn list_wildcard_matches(dir: &str, pattern: &str) -> Vec<String> {
    let re = glob_to_regex(pattern);
    let Ok(rd) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut matches = Vec::new();
    for entry in rd.filter_map(|e| e.ok()) {
        if let Some(name) = entry.file_name().to_str() {
            if re.is_match(name) {
                matches.push(name.to_string());
            }
        }
    }
    matches.sort();
    matches
}

pub fn read_file_disk(abs_path: &str) -> Option<String> {
    std::fs::read_to_string(abs_path).ok()
}

/// Checks whether `abs_path` exists as a regular file on disk (including binary files such as `.pptx`, `.pdf`, `.png`
/// that cannot be decoded as UTF-8 by `read_file_disk`).
pub fn check_file_disk(abs_path: &str) -> Option<String> {
    let p = std::path::Path::new(abs_path);
    if p.is_file() {
        Some(std::fs::read_to_string(p).unwrap_or_default())
    } else {
        None
    }
}

/// Transitions any in-flight step statuses (`running`, `blocked`, `waiting_human`, `escalated`) to `replacement`
/// (typically `"idle"`) when a workflow run finishes, fails, or is stopped.
pub fn settle_active_step_statuses(step_status: &mut Map<String, Value>, replacement: &str) {
    for val in step_status.values_mut() {
        if matches!(
            val.as_str(),
            Some("running" | "blocked" | "waiting_human" | "escalated")
        ) {
            *val = Value::String(replacement.to_string());
        }
    }
}

pub fn resolve_inject_payload<F>(
    fail_edge: &Value,
    step: Option<&Value>,
    cwd: &str,
    var_values: &Map<String, Value>,
    read_file: &F,
    verification_results: &Map<String, Value>,
    human_comment: &str,
    extra_ctx: Option<&Value>,
) -> (Vec<String>, Vec<InjectedFileEntry>)
where
    F: Fn(&str) -> Option<String>,
{
    resolve_inject_payload_impl(
        fail_edge,
        step,
        cwd,
        var_values,
        read_file,
        verification_results,
        human_comment,
        extra_ctx,
    )
}

fn resolve_inject_payload_impl<F>(
    fail_edge: &Value,
    step: Option<&Value>,
    cwd: &str,
    var_values: &Map<String, Value>,
    read_file: &F,
    verification_results: &Map<String, Value>,
    human_comment: &str,
    extra_ctx: Option<&Value>,
) -> (Vec<String>, Vec<InjectedFileEntry>)
where
    F: Fn(&str) -> Option<String>,
{
    let Some(inj_map) = fail_edge.get("inject").and_then(|v| v.as_object()) else {
        return (Vec::new(), Vec::new());
    };
    let eff_cwd = if cwd.trim().is_empty() { "." } else { cwd.trim() };

    let mut inject_ctx = extra_ctx
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    inject_ctx.insert(
        "verification".to_string(),
        Value::Object(verification_results.clone()),
    );
    inject_ctx.insert(
        "decision".to_string(),
        json!({ "input": { "comment": human_comment } }),
    );
    let inject_ctx_val = Value::Object(inject_ctx);

    let re_out = Regex::new(r"^outputs\.(.+)$").unwrap();
    let re_ver = Regex::new(r"^verification\.([a-zA-Z0-9_-]+)\.(.+)$").unwrap();
    let re_step_out = Regex::new(r"^steps\.([a-zA-Z0-9_-]+)\.outputs\.(.+)$").unwrap();

    let mut lines = Vec::new();
    let mut injected_files = Vec::new();
    let step_outputs = to_arr(step.and_then(|s| s.get("outputs")));

    for (slot, raw_expr) in inj_map {
        let expr = match raw_expr {
            Value::String(s) => s.trim().to_string(),
            other => other.to_string().trim().to_string(),
        };
        if expr.is_empty() {
            continue;
        }

        if let Some(caps) = re_out.captures(&expr) {
            let target_name = substitute_vars(caps.get(1).unwrap().as_str(), var_values, Some(&inject_ctx_val));
            let found_art = step_outputs
                .iter()
                .find(|o| {
                    let oname = o.get("name").and_then(|v| v.as_str()).unwrap_or("");
                    oname == target_name
                        || substitute_vars(oname, var_values, Some(&inject_ctx_val)) == target_name
                        || strip_extension(oname) == strip_extension(&target_name)
                })
                .cloned()
                .unwrap_or_else(|| json!({ "name": target_name }));
            let resolved_path = resolve_artifact_path(&found_art, eff_cwd, var_values, Some(&inject_ctx_val));
            let content = read_file(&resolved_path);
            let snippet = match &content {
                Some(txt) => truncate_snippet(txt, MAX_SNIPPET_CHARS),
                None => "(missing output file)".to_string(),
            };
            injected_files.push(InjectedFileEntry {
                slot: slot.clone(),
                path: Some(resolved_path.clone()),
                snippet,
            });
            lines.push(if content.is_some() {
                format!("Injected {slot} from {resolved_path}")
            } else {
                format!("Injected {slot} -> {resolved_path} (not found on disk)")
            });
            continue;
        }

        if let Some(caps) = re_ver.captures(&expr) {
            let gate_id = caps.get(1).unwrap().as_str();
            let rest_path = caps.get(2).unwrap().as_str();
            let segs: Vec<&str> = rest_path.split('.').collect();
            let mut val = verification_results
                .get(gate_id)
                .and_then(|g| resolve_dotted_segments(g, &segs));
            let is_empty_val = val
                .as_ref()
                .map(|v| v.is_null() || v.as_str() == Some(""))
                .unwrap_or(true);
            if is_empty_val && segs.last().copied() == Some("comment") && !human_comment.is_empty()
            {
                val = Some(Value::String(human_comment.to_string()));
            }
            let text_val = match val {
                None | Some(Value::Null) => String::new(),
                Some(Value::String(s)) => s,
                Some(other) => serde_json::to_string_pretty(&other).unwrap_or_else(|_| other.to_string()),
            };
            if !text_val.trim().is_empty() {
                injected_files.push(InjectedFileEntry {
                    slot: slot.clone(),
                    path: None,
                    snippet: truncate_snippet(&text_val, MAX_SNIPPET_CHARS),
                });
                lines.push(format!("Injected {slot} from verification.{gate_id}.{rest_path}"));
            }
            continue;
        }

        if let Some(caps) = re_step_out.captures(&expr) {
            let target_name = substitute_vars(caps.get(2).unwrap().as_str(), var_values, Some(&inject_ctx_val));
            let resolved_path = resolve_artifact_path(
                &json!({ "name": target_name }),
                eff_cwd,
                var_values,
                Some(&inject_ctx_val),
            );
            let content = read_file(&resolved_path);
            let snippet = match &content {
                Some(txt) => truncate_snippet(txt, MAX_SNIPPET_CHARS),
                None => "(missing output file)".to_string(),
            };
            injected_files.push(InjectedFileEntry {
                slot: slot.clone(),
                path: Some(resolved_path.clone()),
                snippet,
            });
            lines.push(format!("Injected {slot} from {resolved_path}"));
            continue;
        }

        let evaluated = substitute_vars(&expr, var_values, Some(&inject_ctx_val));
        if !evaluated.is_empty() {
            if !evaluated.contains('\n') {
                let candidate_path = resolve_artifact_path(
                    &json!(evaluated.clone()),
                    eff_cwd,
                    var_values,
                    Some(&inject_ctx_val),
                );
                if let Some(content) = read_file(&candidate_path) {
                    injected_files.push(InjectedFileEntry {
                        slot: slot.clone(),
                        path: Some(candidate_path.clone()),
                        snippet: truncate_snippet(&content, MAX_SNIPPET_CHARS),
                    });
                    lines.push(format!("Injected {slot} from {candidate_path}"));
                    continue;
                }
            }
            injected_files.push(InjectedFileEntry {
                slot: slot.clone(),
                path: None,
                snippet: truncate_snippet(&evaluated, MAX_SNIPPET_CHARS),
            });
            lines.push(format!("Injected {slot}: {}", truncate_snippet(&evaluated, 200)));
        }
    }

    (lines, injected_files)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactCheckItem {
    pub name: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub required: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StepArtifactsSummary {
    pub missing_inputs: Vec<ArtifactCheckItem>,
    pub present_inputs: Vec<ArtifactCheckItem>,
    pub missing_outputs: Vec<ArtifactCheckItem>,
    pub present_outputs: Vec<ArtifactCheckItem>,
}

pub fn check_step_artifacts<F, L>(
    step: &Value,
    cwd: &str,
    var_values: &Map<String, Value>,
    read_file: &F,
    list_matches: Option<&L>,
    extra_ctx: Option<&Value>,
) -> StepArtifactsSummary
where
    F: Fn(&str) -> Option<String>,
    L: Fn(&str, &str) -> Vec<String>,
{
    let eff_cwd = if cwd.trim().is_empty() { "." } else { cwd.trim() };
    let mut summary = StepArtifactsSummary::default();

    let exists_fn = |resolved_path: &str| -> bool {
        if resolved_path.contains('*') {
            if let Some(lm) = list_matches {
                let dir = crate::engine::expr::get_dir_name(resolved_path);
                let base = crate::engine::expr::get_base_name(resolved_path);
                return !lm(dir, base).is_empty();
            }
        }
        read_file(resolved_path).is_some()
    };

    for inp in to_arr(step.get("inputs")) {
        let required = inp.get("required").and_then(|v| v.as_bool()) != Some(false);
        let p = resolve_artifact_path(&inp, eff_cwd, var_values, extra_ctx);
        let name = inp
            .get("name")
            .and_then(|v| v.as_str())
            .map(String::from)
            .unwrap_or_else(|| p.clone());
        if exists_fn(&p) {
            summary.present_inputs.push(ArtifactCheckItem {
                name,
                path: p,
                required: Some(required),
                mode: None,
            });
        } else if required {
            summary.missing_inputs.push(ArtifactCheckItem {
                name,
                path: p,
                required: Some(true),
                mode: None,
            });
        }
    }

    for out in to_arr(step.get("outputs")) {
        let p = resolve_artifact_path(&out, eff_cwd, var_values, extra_ctx);
        let name = out
            .get("name")
            .and_then(|v| v.as_str())
            .map(String::from)
            .unwrap_or_else(|| p.clone());
        let mode = out
            .get("mode")
            .and_then(|v| v.as_str())
            .unwrap_or("create")
            .to_string();
        if exists_fn(&p) {
            summary.present_outputs.push(ArtifactCheckItem {
                name,
                path: p,
                required: None,
                mode: Some(mode),
            });
        } else {
            summary.missing_outputs.push(ArtifactCheckItem {
                name,
                path: p,
                required: None,
                mode: Some(mode),
            });
        }
    }

    summary
}

#[derive(Debug, Clone, Default)]
pub struct StepOutputsContext {
    pub by_name: Map<String, Value>,
    pub by_stem: Map<String, Value>,
    pub missing_required: Vec<ArtifactCheckItem>,
}

impl StepOutputsContext {
    pub fn to_json(&self) -> Value {
        let mut merged = self.by_stem.clone();
        for (k, v) in &self.by_name {
            merged.insert(k.clone(), v.clone());
        }
        merged.insert("byName".to_string(), Value::Object(self.by_name.clone()));
        merged.insert("byStem".to_string(), Value::Object(self.by_stem.clone()));
        Value::Object(merged)
    }
}

pub fn load_step_outputs_context<F, L>(
    step: &Value,
    cwd: &str,
    var_values: &Map<String, Value>,
    read_file: &F,
    list_matches: Option<&L>,
    extra_ctx: Option<&Value>,
) -> StepOutputsContext
where
    F: Fn(&str) -> Option<String>,
    L: Fn(&str, &str) -> Vec<String>,
{
    let mut ctx = StepOutputsContext::default();
    let eff_cwd = if cwd.trim().is_empty() { "." } else { cwd.trim() };

    for out in to_arr(step.get("outputs")) {
        let resolved_path = resolve_artifact_path(&out, eff_cwd, var_values, extra_ctx);
        if resolved_path.is_empty() {
            continue;
        }
        let raw_name = out
            .get("name")
            .and_then(|v| v.as_str())
            .map(String::from)
            .unwrap_or_else(|| resolved_path.clone());
        let stem = strip_extension(&raw_name);
        let path_base = crate::engine::expr::get_base_name(&resolved_path).to_string();
        let path_stem = strip_extension(&path_base);

        let mut actual_path = resolved_path.clone();
        if resolved_path.contains('*') {
            if let Some(lm) = list_matches {
                let dir = get_dir_name(&resolved_path);
                let base = crate::engine::expr::get_base_name(&resolved_path);
                let matches = lm(dir, base);
                if let Some(m) = matches.first() {
                    actual_path = if m.contains('/') {
                        m.clone()
                    } else {
                        join_path(dir, m)
                    };
                }
            }
        }

        let Some(raw_text) = read_file(&actual_path) else {
            ctx.missing_required.push(ArtifactCheckItem {
                name: raw_name,
                path: resolved_path,
                required: None,
                mode: None,
            });
            continue;
        };

        let trimmed = raw_text.trim();
        let actual_base = crate::engine::expr::get_base_name(&actual_path).to_string();
        let actual_stem = strip_extension(&actual_base);
        let looks_json = raw_name.to_ascii_lowercase().ends_with(".json")
            || path_base.to_ascii_lowercase().ends_with(".json")
            || actual_base.to_ascii_lowercase().ends_with(".json")
            || trimmed.starts_with('{')
            || trimmed.starts_with('[');

        let parsed: Value = if looks_json {
            serde_json::from_str::<Value>(trimmed).unwrap_or_else(|_| build_text_output_obj(&raw_text))
        } else {
            build_text_output_obj(&raw_text)
        };

        ctx.by_name.insert(raw_name.clone(), parsed.clone());
        ctx.by_stem.insert(stem, parsed.clone());
        if !path_base.is_empty() && !ctx.by_name.contains_key(&path_base) {
            ctx.by_name.insert(path_base, parsed.clone());
        }
        if !path_stem.is_empty() && !ctx.by_stem.contains_key(&path_stem) {
            ctx.by_stem.insert(path_stem, parsed.clone());
        }
        if !actual_base.is_empty() && !ctx.by_name.contains_key(&actual_base) {
            ctx.by_name.insert(actual_base, parsed.clone());
        }
        if !actual_stem.is_empty() && !ctx.by_stem.contains_key(&actual_stem) {
            ctx.by_stem.insert(actual_stem, parsed);
        }
    }

    ctx
}

fn build_text_output_obj(raw_text: &str) -> Value {
    let mut fields = extract_text_fields(raw_text);
    fields.insert("text".to_string(), Value::String(raw_text.to_string()));
    fields.insert("_raw".to_string(), Value::String(raw_text.to_string()));
    Value::Object(fields)
}

pub fn summarize_outputs_context(out_ctx: &StepOutputsContext) -> String {
    if out_ctx.by_name.is_empty() {
        return String::new();
    }
    let mut seen_raws = HashSet::new();
    let mut parts = Vec::new();
    for (name, val) in &out_ctx.by_name {
        let body = if let Some(s) = val.as_str() {
            s.to_string()
        } else if let Some(txt) = val.get("text").and_then(|v| v.as_str()) {
            txt.to_string()
        } else {
            serde_json::to_string_pretty(val).unwrap_or_default()
        };
        if !seen_raws.insert(body.clone()) {
            continue;
        }
        let clipped: String = body.chars().take(1500).collect();
        parts.push(format!("### {name}\n{clipped}"));
    }
    parts.join("\n\n")
}

// ---------------------------------------------------------------------------
// Sub-workflow Candidate Resolution
// ---------------------------------------------------------------------------

pub fn resolve_subworkflow_candidates(
    uses_value: &str,
    base_dir: &str,
    cwd: &str,
    repo_root: &str,
) -> Vec<String> {
    let raw = uses_value.trim();
    if raw.is_empty() {
        return Vec::new();
    }

    let has_yaml_ext = Regex::new(r"(?i)\.ya?ml$").unwrap().is_match(raw);
    let mut seen = HashSet::new();
    let mut candidates = Vec::new();
    let mut push_path = |p: String| {
        if has_yaml_ext {
            if seen.insert(p.clone()) {
                candidates.push(p);
            }
        } else {
            for ext in ["", ".yaml", ".yml"] {
                let full = format!("{p}{ext}");
                if seen.insert(full.clone()) {
                    candidates.push(full);
                }
            }
        }
    };

    let win_abs = raw.len() >= 3
        && raw.as_bytes()[0].is_ascii_alphabetic()
        && raw.as_bytes()[1] == b':'
        && (raw.as_bytes()[2] == b'/' || raw.as_bytes()[2] == b'\\');
    if raw.starts_with('/') || win_abs {
        push_path(raw.to_string());
        return candidates;
    }

    let roots: Vec<&str> = [base_dir, cwd, repo_root]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect();
    for root in &roots {
        push_path(join_path(root, raw));
    }
    for root in &roots {
        for sub in [".agenticWorkflows", "local-workflows", "examples"] {
            push_path(join_path(&join_path(root, sub), raw));
        }
    }

    candidates
}

// ---------------------------------------------------------------------------
// Provider Invocation Builder
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInvocation {
    pub argv: Vec<String>,
    pub post_launch_prompt: Option<String>,
    pub warnings: Vec<String>,
    pub kind: String,
    pub model: String,
    pub effort: String,
    pub agent: String,
}

fn infer_provider_kind(runtime_id: &str, binary: &str) -> &'static str {
    let r = runtime_id.trim().to_ascii_lowercase();
    let b = crate::engine::expr::get_base_name(binary).to_ascii_lowercase();
    if r == "claude-code" || r == "claude" || b == "claude" {
        "claude"
    } else if r == "antigravity" || r == "agy" || b == "agy" || b == "antigravity" {
        "agy"
    } else if r == "codex" || b == "codex" {
        "codex"
    } else if r == "opencode" || b == "opencode" {
        "opencode"
    } else if r == "kiro" || b == "kiro-cli" || b == "kiro" {
        "kiro"
    } else if r == "hermes" || b == "hermes" {
        "hermes"
    } else if r == "openbot" || b == "openbot" {
        "openbot"
    } else if r == "grokbot" || r == "grok" || b == "grokbot" || b == "grok" {
        "grokbot"
    } else if r == "gemini" || b == "gemini" {
        "gemini"
    } else if r == "pi" || b == "pi" {
        "pi"
    } else {
        "generic"
    }
}

pub fn build_provider_invocation(
    runtime_id: &str,
    binary: &str,
    step: &Value,
    prompt_text: &str,
    profile: Option<&Value>,
    headless_direct: bool,
) -> ProviderInvocation {
    let bin = if binary.trim().is_empty() {
        runtime_id
    } else {
        binary.trim()
    };
    let kind = infer_provider_kind(runtime_id, bin);
    let mut warnings = Vec::new();

    let raw_model = step
        .pointer("/executor/model")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let mut model = if raw_model.is_empty()
        || matches!(
            raw_model.to_ascii_lowercase().as_str(),
            "orchestrator" | "auto" | "default"
        ) {
        String::new()
    } else {
        raw_model.to_string()
    };

    if !model.is_empty() {
        if let Some(alias) = profile
            .and_then(|p| p.pointer(&format!("/modelAliasMap/{model}")))
            .and_then(|v| v.as_str())
        {
            model = alias.to_string();
        }
        let prof_models: Vec<&str> = profile
            .and_then(|p| p.get("models"))
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str()).collect())
            .unwrap_or_default();
        if !prof_models.is_empty() {
            let evergreen: Vec<&str> = profile
                .and_then(|p| p.get("evergreenAliases"))
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|x| x.as_str()).collect())
                .unwrap_or_default();
            if !prof_models.contains(&model.as_str()) && !evergreen.contains(&model.as_str()) {
                warnings.push(format!(
                    "Model \"{model}\" is not listed for {runtime_id}; falling back to {runtime_id}'s default model."
                ));
                model.clear();
            }
        }
    }

    let raw_effort = step
        .pointer("/executor/effort")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let prof_efforts: Vec<&str> = profile
        .and_then(|p| p.get("efforts"))
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str()).collect())
        .unwrap_or_else(|| vec!["low", "medium", "high", "xhigh", "max"]);
    let effort = if !raw_effort.is_empty() && prof_efforts.contains(&raw_effort.as_str()) {
        raw_effort
    } else {
        String::new()
    };

    let raw_agent = step
        .pointer("/executor/agent")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let agent = if raw_agent.is_empty()
        || matches!(
            raw_agent.to_ascii_lowercase().as_str(),
            "orchestrator" | "default" | "auto"
        ) {
        String::new()
    } else {
        raw_agent.to_string()
    };

    let mut argv = vec![bin.to_string()];
    let mut post_launch_prompt: Option<String> = None;

    match kind {
        "claude" => {
            if headless_direct {
                argv.push("-p".to_string());
            }
            if !model.is_empty() {
                argv.push("--model".to_string());
                argv.push(model.clone());
            }
            if !effort.is_empty() {
                argv.push("--effort".to_string());
                argv.push(effort.clone());
            }
            if !agent.is_empty() {
                argv.push("--agent".to_string());
                argv.push(agent.clone());
            }
            argv.push(prompt_text.to_string());
        }
        "agy" => {
            if !model.is_empty() {
                argv.push("--model".to_string());
                argv.push(model.clone());
            }
            if !effort.is_empty() {
                argv.push("--effort".to_string());
                argv.push(effort.clone());
            }
            if !agent.is_empty() {
                argv.push("--agent".to_string());
                argv.push(agent.clone());
            }
            argv.push(if headless_direct { "-p" } else { "-i" }.to_string());
            argv.push(prompt_text.to_string());
        }
        "codex" => {
            if headless_direct {
                argv.push("exec".to_string());
            }
            if !model.is_empty() {
                argv.push("-m".to_string());
                argv.push(model.clone());
            }
            if !effort.is_empty() {
                argv.push("-c".to_string());
                argv.push(format!("model_reasoning_effort={effort}"));
            }
            argv.push(prompt_text.to_string());
        }
        "opencode" => {
            if headless_direct {
                argv.push("run".to_string());
            }
            if !model.is_empty() {
                argv.push("-m".to_string());
                argv.push(model.clone());
            }
            if !agent.is_empty() {
                argv.push("--agent".to_string());
                argv.push(agent.clone());
            }
            if !headless_direct {
                argv.push("--prompt".to_string());
            }
            argv.push(prompt_text.to_string());
        }
        "kiro" => {
            argv.push("chat".to_string());
            if headless_direct {
                argv.push("--no-interactive".to_string());
                argv.push("--trust-all-tools".to_string());
            }
            if !model.is_empty() {
                argv.push("--model".to_string());
                argv.push(model.clone());
            }
            if !effort.is_empty() {
                argv.push("--effort".to_string());
                argv.push(effort.clone());
            }
            if !agent.is_empty() {
                argv.push("--agent".to_string());
                argv.push(agent.clone());
            }
            argv.push(prompt_text.to_string());
        }
        "hermes" => {
            argv.push("chat".to_string());
            if !model.is_empty() {
                argv.push("--model".to_string());
                argv.push(model.clone());
            }
            if headless_direct {
                argv.push("-q".to_string());
                argv.push(prompt_text.to_string());
            } else {
                post_launch_prompt = Some(prompt_text.to_string());
            }
        }
        "openbot" | "grokbot" => {
            if !model.is_empty() {
                argv.push("--model".to_string());
                argv.push(model.clone());
            }
            argv.push(prompt_text.to_string());
        }
        "gemini" => {
            if !model.is_empty() {
                argv.push("-m".to_string());
                argv.push(model.clone());
            }
            argv.push(if headless_direct { "-p" } else { "-i" }.to_string());
            argv.push(prompt_text.to_string());
        }
        "pi" => {
            if headless_direct {
                argv.push("-p".to_string());
            }
            if !model.is_empty() {
                argv.push("--model".to_string());
                argv.push(model.clone());
            }
            if !effort.is_empty() {
                argv.push("--thinking".to_string());
                argv.push(effort.clone());
            }
            argv.push(prompt_text.to_string());
        }
        _ => {
            argv.push(prompt_text.to_string());
        }
    }

    ProviderInvocation {
        argv,
        post_launch_prompt,
        warnings,
        kind: kind.to_string(),
        model,
        effort,
        agent,
    }
}

pub fn find_cli_on_path(names: &[&str]) -> Option<String> {
    let home = crate::yaml_doc::home_dir();
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    dirs.extend([
        home.join(".local/agy/bin"),
        home.join(".local/bin"),
        home.join(".kiro/bin"),
        PathBuf::from("/Applications/Kiro.app/Contents/Resources/app/bin"),
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        home.join(".npm-global/bin"),
        home.join(".volta/bin"),
        home.join(".bun/bin"),
        home.join(".cargo/bin"),
        home.join("Library/pnpm"),
    ]);
    #[cfg(windows)]
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        dirs.push(PathBuf::from(&local_app).join("Programs/Kiro/bin"));
        dirs.push(PathBuf::from(&local_app).join("Programs/kiro-cli/bin"));
    }

    for &name in names {
        for dir in &dirs {
            let full = dir.join(name);
            if full.is_file() {
                return Some(full.to_string_lossy().to_string());
            }
            #[cfg(windows)]
            for ext in ["exe", "cmd", "bat"] {
                let with_ext = dir.join(format!("{name}.{ext}"));
                if with_ext.is_file() {
                    return Some(with_ext.to_string_lossy().to_string());
                }
            }
        }
    }
    None
}

pub fn runtime_binary_candidates(rt_id: &str) -> &'static [&'static str] {
    match rt_id {
        "claude-code" | "claude" => &["claude"],
        "codex" => &["codex"],
        "antigravity" | "agy" => &["agy", "antigravity"],
        "opencode" => &["opencode"],
        "kiro" => &["kiro-cli", "kiro"],
        "hermes" => &["hermes"],
        "openbot" => &["openbot"],
        "grokbot" | "grok" => &["grokbot", "grok"],
        "gemini" => &["gemini"],
        "pi" => &["pi"],
        _ => &[],
    }
}

pub fn build_provider_candidates(registry: &Value) -> Vec<crate::engine::expr::ProviderCandidate> {
    let mut out = Vec::new();
    if let Some(runtimes) = registry.get("runtimes").and_then(|v| v.as_object()) {
        for (id, rt) in runtimes {
            out.push(crate::engine::expr::ProviderCandidate {
                id: id.clone(),
                name: rt.get("name").and_then(|v| v.as_str()).map(String::from),
                short_name: rt.get("shortName").and_then(|v| v.as_str()).map(String::from),
            });
        }
    }
    out
}

pub fn runtime_order() -> &'static [&'static str] {
    &[
        "claude-code",
        "codex",
        "antigravity",
        "opencode",
        "kiro",
        "hermes",
        "openbot",
        "grokbot",
        "gemini",
        "pi",
    ]
}

pub fn merge_runtime_catalog(base_registry: &Value, env_profile: Option<&Value>) -> Value {
    let mut merged = base_registry.clone();
    let Some(env) = env_profile else {
        return merged;
    };
    if let Some(def) = env.get("defaultRuntime").and_then(|v| v.as_str()) {
        if let Some(m) = merged.as_object_mut() {
            m.insert("defaultRuntime".to_string(), Value::String(def.to_string()));
        }
    }
    if let (Some(merged_rts), Some(env_rts)) = (
        merged.get_mut("runtimes").and_then(|v| v.as_object_mut()),
        env.get("runtimes").and_then(|v| v.as_object()),
    ) {
        for (rt_id, ov) in env_rts {
            let entry = merged_rts.entry(rt_id.clone()).or_insert_with(|| json!({ "id": rt_id }));
            if let (Some(e_obj), Some(ov_obj)) = (entry.as_object_mut(), ov.as_object()) {
                for (k, v) in ov_obj {
                    e_obj.insert(k.clone(), v.clone());
                }
                let bin = ov_obj
                    .get("resolvedPath")
                    .or_else(|| ov_obj.get("binary"))
                    .cloned()
                    .unwrap_or(Value::Null);
                e_obj.insert("binary".to_string(), bin);
            }
        }
    }
    merged
}

#[derive(Debug, Clone)]
pub struct ResolvedRuntime {
    pub id: String,
    pub binary: Option<String>,
    pub profile: Value,
    pub explicit_provider: bool,
}

pub fn resolve_provider_runtime(
    runtime_id: Option<&str>,
    step: &Value,
    catalog: &Value,
) -> ResolvedRuntime {
    let candidates = build_provider_candidates(catalog);
    let explicit_raw = crate::engine::expr::get_step_executor_provider(step);
    let rts = catalog.get("runtimes").and_then(|v| v.as_object());

    if !explicit_raw.is_empty() {
        let matched = crate::engine::expr::resolve_step_provider_id(step, None, &candidates);
        let id = matched.resolved_id;
        let prof = rts.and_then(|m| m.get(&id)).cloned().unwrap_or_else(|| json!({ "id": id }));
        let cat_bin = prof
            .get("resolvedPath")
            .or_else(|| prof.get("binary"))
            .and_then(|v| v.as_str())
            .map(String::from);
        let cands = runtime_binary_candidates(&id);
        let bin = cat_bin.or_else(|| {
            if cands.is_empty() {
                find_cli_on_path(&[id.as_str()])
            } else {
                find_cli_on_path(cands)
            }
        });
        return ResolvedRuntime {
            id,
            binary: bin,
            profile: prof,
            explicit_provider: true,
        };
    }

    let mut try_order: Vec<String> = Vec::new();
    let mut seen = HashSet::new();
    let mut push_rt = |id: &str| {
        if !id.is_empty() && seen.insert(id.to_string()) {
            try_order.push(id.to_string());
        }
    };

    if let Some(rt) = runtime_id.filter(|s| !s.is_empty() && *s != "portable") {
        let matched = crate::engine::expr::resolve_step_provider_id(
            &Value::Null,
            Some(rt),
            &candidates,
        );
        push_rt(if matched.matched {
            &matched.resolved_id
        } else {
            rt
        });
    }
    if let Some(def) = catalog
        .get("defaultRuntime")
        .and_then(|v| v.as_str())
        .filter(|s| *s != "portable")
    {
        push_rt(def);
    }
    if let Some(m) = rts {
        for (id, rt) in m {
            let detected = rt.get("detected").and_then(|v| v.as_bool()) == Some(true);
            let has_bin = rt
                .get("binary")
                .and_then(|v| v.as_str())
                .map(|s| !s.is_empty())
                .unwrap_or(false);
            if id != "portable" && detected && has_bin {
                push_rt(id);
            }
        }
    }
    for &id in runtime_order() {
        push_rt(id);
    }

    for id in &try_order {
        let prof = rts.and_then(|m| m.get(id)).cloned().unwrap_or_else(|| json!({ "id": id }));
        let cat_bin = prof
            .get("resolvedPath")
            .or_else(|| prof.get("binary"))
            .and_then(|v| v.as_str())
            .map(String::from);
        let cands = runtime_binary_candidates(id);
        let bin = cat_bin.or_else(|| {
            if cands.is_empty() {
                find_cli_on_path(&[id.as_str()])
            } else {
                find_cli_on_path(cands)
            }
        });
        if let Some(b) = bin {
            return ResolvedRuntime {
                id: id.clone(),
                binary: Some(b),
                profile: prof,
                explicit_provider: false,
            };
        }
    }

    let fb_id = runtime_id
        .map(String::from)
        .or_else(|| {
            catalog
                .get("defaultRuntime")
                .and_then(|v| v.as_str())
                .map(String::from)
        })
        .unwrap_or_else(|| "claude-code".to_string());
    let fb_prof = rts
        .and_then(|m| m.get(&fb_id))
        .cloned()
        .unwrap_or_else(|| json!({ "id": fb_id }));
    ResolvedRuntime {
        id: fb_id,
        binary: None,
        profile: fb_prof,
        explicit_provider: false,
    }
}

fn is_likely_binary_bytes(bytes: &[u8]) -> bool {
    let sample_len = bytes.len().min(8192);
    let sample = &bytes[..sample_len];
    if sample.contains(&0) {
        return true;
    }
    std::str::from_utf8(sample).is_err() && std::str::from_utf8(bytes).is_err()
}

fn peek_file_is_binary(path: &std::path::Path) -> bool {
    use std::io::Read;
    let Ok(mut f) = std::fs::File::open(path) else {
        return false;
    };
    let mut buf = [0u8; 4096];
    let Ok(n) = f.read(&mut buf) else {
        return false;
    };
    if n == 0 {
        return false;
    }
    let slice = &buf[..n];
    if slice.contains(&0) {
        return true;
    }
    // Trim up to 3 trailing bytes in case a multi-byte UTF-8 char straddles the 4096-byte boundary.
    for trim in 0..=3usize.min(n) {
        if std::str::from_utf8(&slice[..n - trim]).is_ok() {
            return false;
        }
    }
    true
}

fn make_relative_display_path(abs_path: &str, base_cwd: &str) -> String {
    let abs_p = std::path::Path::new(abs_path);
    let base_p = std::path::Path::new(base_cwd);
    if let Ok(rel) = abs_p.strip_prefix(base_p) {
        let s = rel.to_string_lossy().replace('\\', "/");
        if !s.is_empty() {
            return s;
        }
    }
    abs_path.to_string()
}

/// Inspect all declared `inputs` and `outputs` for a workflow step, resolving `{var}` placeholders,
/// `workspace.dir`, upstream `from: steps.<prev>.outputs.<name>` locations, wildcards, and live
/// on-disk existence / file size / binary status.
pub fn inspect_step_artifacts(
    doc: &Value,
    step_id: &str,
    cwd: &str,
    var_values: &Map<String, Value>,
) -> Value {
    let base_cwd_raw = if cwd.trim().is_empty() { "." } else { cwd.trim() };
    let base_cwd = std::fs::canonicalize(base_cwd_raw)
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| base_cwd_raw.to_string());

    let extra_ctx = json!({
        "workspace": doc.get("workspace").cloned().unwrap_or_else(|| json!({})),
        "vars": var_values,
    });

    let ws_dir_raw = doc
        .pointer("/workspace/dir")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .unwrap_or("");
    let eff_cwd = if ws_dir_raw.is_empty() {
        base_cwd.clone()
    } else {
        let sub = substitute_vars(ws_dir_raw, var_values, Some(&extra_ctx));
        let exp = crate::yaml_doc::expand_user_path(&sub);
        if exp.is_absolute() {
            exp.to_string_lossy().to_string()
        } else {
            join_path(&base_cwd, &exp.to_string_lossy())
        }
    };

    let steps = doc
        .get("steps")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let Some(step) = steps
        .iter()
        .find(|s| s.get("id").and_then(|v| v.as_str()) == Some(step_id))
    else {
        return json!({
            "ok": false,
            "error": format!("Step \"{step_id}\" not found in workflow"),
            "stepId": step_id,
            "stepName": step_id,
            "cwd": eff_cwd,
            "inputs": [],
            "outputs": [],
        });
    };

    let step_name = step
        .get("name")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(step_id)
        .to_string();

    let from_re = Regex::new(r"^steps\.([a-zA-Z0-9_-]+)\.outputs\.([a-zA-Z0-9._\-{}*]+)$").unwrap();

    let inspect_one = |art: &Value, is_input: bool| -> Value {
        let raw_name = art.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let display_name = substitute_vars(raw_name, var_values, Some(&extra_ctx));
        let from_str = art.get("from").and_then(|v| v.as_str()).map(String::from);
        let source_str = art.get("source").and_then(|v| v.as_str()).map(String::from);
        let required = if is_input {
            Some(art.get("required").and_then(|v| v.as_bool()) != Some(false))
        } else {
            None
        };
        let mode = if !is_input {
            Some(
                art.get("mode")
                    .and_then(|v| v.as_str())
                    .unwrap_or("create")
                    .to_string(),
            )
        } else {
            None
        };

        // Inherit upstream producer output dir/path when `from: steps.<prev>.outputs.<name>` is set
        // and the input itself does not override `dir` or `path`.
        let mut effective_art = art.clone();
        if is_input {
            let has_own_loc = art
                .get("path")
                .and_then(|v| v.as_str())
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false)
                || art
                    .get("dir")
                    .and_then(|v| v.as_str())
                    .map(|s| !s.trim().is_empty())
                    .unwrap_or(false);
            if !has_own_loc {
                if let Some(ref f) = from_str {
                    if let Some(caps) = from_re.captures(f.trim()) {
                        let prod_step_id = caps.get(1).unwrap().as_str();
                        let prod_out_name = caps.get(2).unwrap().as_str();
                        if let Some(prod_step) = steps
                            .iter()
                            .find(|s| s.get("id").and_then(|v| v.as_str()) == Some(prod_step_id))
                        {
                            if let Some(prod_out) = prod_step
                                .get("outputs")
                                .and_then(|v| v.as_array())
                                .and_then(|arr| {
                                    arr.iter().find(|o| {
                                        o.get("name").and_then(|v| v.as_str()) == Some(prod_out_name)
                                    })
                                })
                            {
                                if let Some(obj) = effective_art.as_object_mut() {
                                    if let Some(p) = prod_out.get("path").cloned() {
                                        obj.insert("path".to_string(), p);
                                    }
                                    if let Some(d) = prod_out.get("dir").cloned() {
                                        obj.insert("dir".to_string(), d);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        let template_resolved =
            resolve_artifact_path(&effective_art, &eff_cwd, var_values, Some(&extra_ctx));

        let mut matched_paths: Vec<String> = Vec::new();
        let resolved_path = if template_resolved.contains('*') {
            let dir = get_dir_name(&template_resolved);
            let base = crate::engine::expr::get_base_name(&template_resolved);
            let matches = crate::engine::runner::list_matches_disk(dir, base);
            for m in &matches {
                let full = if m.contains('/') || std::path::Path::new(m).is_absolute() {
                    m.clone()
                } else {
                    join_path(dir, m)
                };
                matched_paths.push(full);
            }
            matched_paths
                .first()
                .cloned()
                .unwrap_or_else(|| template_resolved.clone())
        } else {
            template_resolved.clone()
        };

        let path_obj = std::path::Path::new(&resolved_path);
        let exists = path_obj.is_file();
        let (size_bytes, is_binary) = if exists {
            let sz = std::fs::metadata(path_obj).ok().map(|m| m.len());
            let bin = peek_file_is_binary(path_obj);
            (sz, bin)
        } else {
            (None, false)
        };
        let relative_path = make_relative_display_path(&resolved_path, &base_cwd);

        json!({
            "name": raw_name,
            "displayName": if display_name.is_empty() { raw_name.to_string() } else { display_name },
            "resolvedPath": resolved_path,
            "relativePath": relative_path,
            "exists": exists,
            "sizeBytes": size_bytes,
            "isBinary": is_binary,
            "required": required,
            "mode": mode,
            "from": from_str,
            "source": source_str,
            "matchedPaths": matched_paths,
        })
    };

    let inputs: Vec<Value> = to_arr(step.get("inputs"))
        .iter()
        .map(|a| inspect_one(a, true))
        .collect();
    let outputs: Vec<Value> = to_arr(step.get("outputs"))
        .iter()
        .map(|a| inspect_one(a, false))
        .collect();

    json!({
        "ok": true,
        "stepId": step_id,
        "stepName": step_name,
        "cwd": eff_cwd,
        "inputs": inputs,
        "outputs": outputs,
    })
}

/// Read a bounded UTF-8 text preview (or binary metadata) for an artifact file on disk.
pub fn read_artifact_preview(abs_path: &str, cwd: Option<&str>, max_bytes: usize) -> Value {
    let trimmed = abs_path.trim();
    if trimmed.is_empty() {
        return json!({
            "ok": false,
            "exists": false,
            "path": "",
            "error": "Empty file path",
        });
    }
    let exp = crate::yaml_doc::expand_user_path(trimmed);
    let target = if exp.is_absolute() {
        exp
    } else if let Some(base) = cwd.filter(|s| !s.trim().is_empty()) {
        PathBuf::from(base.trim()).join(exp)
    } else {
        exp
    };
    let target_str = target.to_string_lossy().to_string();
    if !target.is_file() {
        return json!({
            "ok": true,
            "exists": false,
            "path": target_str,
            "sizeBytes": Value::Null,
            "isBinary": false,
            "truncated": false,
            "content": Value::Null,
            "error": "File does not exist on disk yet.",
        });
    }

    let size_bytes = std::fs::metadata(&target).ok().map(|m| m.len()).unwrap_or(0);
    let limit = max_bytes.clamp(1024, 1024 * 1024);
    use std::io::Read;
    let Ok(f) = std::fs::File::open(&target) else {
        return json!({
            "ok": false,
            "exists": true,
            "path": target_str,
            "sizeBytes": size_bytes,
            "error": "Failed to open file",
        });
    };
    let mut buf = Vec::with_capacity((size_bytes as usize).min(limit + 1));
    if let Err(e) = f.take((limit + 1) as u64).read_to_end(&mut buf) {
        return json!({
            "ok": false,
            "exists": true,
            "path": target_str,
            "sizeBytes": size_bytes,
            "error": format!("Failed to read file: {e}"),
        });
    }
    let truncated = buf.len() > limit;
    if truncated {
        buf.truncate(limit);
    }

    if is_likely_binary_bytes(&buf) {
        return json!({
            "ok": true,
            "exists": true,
            "path": target_str,
            "sizeBytes": size_bytes,
            "isBinary": true,
            "truncated": false,
            "content": Value::Null,
        });
    }

    let content = String::from_utf8_lossy(&buf).to_string();
    json!({
        "ok": true,
        "exists": true,
        "path": target_str,
        "sizeBytes": size_bytes,
        "isBinary": false,
        "truncated": truncated,
        "content": content,
    })
}
