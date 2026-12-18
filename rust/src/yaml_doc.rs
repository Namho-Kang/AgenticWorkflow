use crate::spec::{read_default_spec_version, spec_meta};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Number, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const TOP_KEY_ORDER: &[&str] = &[
    "specVersion",
    "kind",
    "orchestration",
    "metadata",
    "workspace",
    "steps",
];
pub const METADATA_KEY_ORDER: &[&str] = &["id", "name", "version", "description"];
pub const WORKSPACE_KEY_ORDER: &[&str] = &[
    "dir",
    "variables",
    "variableOptions",
    "variableSources",
    "assignees",
    "artifactRoot",
];
pub const STEP_KEY_ORDER: &[&str] = &[
    "id",
    "name",
    "assignee",
    "uses",
    "with",
    "bounds",
    "trigger",
    "execution",
    "inputs",
    "executor",
    "instructions",
    "custom_instructions",
    "retry_instruction",
    "verification",
    "outputs",
    "transitions",
];

pub const PROVIDER_ALIAS_GROUPS: &[&[&str]] = &[
    &["claude", "claude-code", "claude code", "claude_code"],
    &["antigravity", "agy", "antigravity (agy)"],
    &["kiro", "kiro-cli", "kiro cli"],
    &["codex", "openai-codex", "openai codex"],
    &["opencode", "open-code", "open code"],
    &["hermes", "hermes-agent", "hermes agent"],
    &["gemini", "gemini-cli", "gemini cli"],
    &["openbot", "open-bot"],
    &["grokbot", "grok", "grok-bot"],
];

pub fn canon_provider_key(raw: &str) -> String {
    let norm = raw.trim().to_lowercase();
    if norm.is_empty() {
        return String::new();
    }
    for grp in PROVIDER_ALIAS_GROUPS {
        if grp.iter().any(|&a| a == norm) {
            return grp[0].to_string();
        }
    }
    norm
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Diagnostic {
    pub severity: String,
    pub code: String,
    pub path: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScannedFileEntry {
    pub name: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScanDirResult {
    pub folder: String,
    pub files: Vec<ScannedFileEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowSummary {
    pub id: String,
    pub name: String,
    pub file_path: String,
    pub file_name: String,
    pub trigger_type: String,
    pub step_count: usize,
}

#[derive(Debug, Clone)]
pub struct DiscoveredWorkflowEntry {
    pub summary: WorkflowSummary,
    pub doc: Value,
    pub yaml: String,
}

#[derive(Debug, Clone)]
pub struct DiscoverWorkflowsResult {
    pub cwd: String,
    pub folder: String,
    pub files: Vec<WorkflowSummary>,
    pub entries: Vec<DiscoveredWorkflowEntry>,
}

pub fn yaml_value_to_json(val: &serde_yaml::Value) -> Value {
    match val {
        serde_yaml::Value::Null => Value::Null,
        serde_yaml::Value::Bool(b) => Value::Bool(*b),
        serde_yaml::Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Value::Number(Number::from(i))
            } else if let Some(u) = n.as_u64() {
                Value::Number(Number::from(u))
            } else if let Some(f) = n.as_f64() {
                Number::from_f64(f)
                    .map(Value::Number)
                    .unwrap_or_else(|| Value::String(f.to_string()))
            } else {
                Value::Null
            }
        }
        serde_yaml::Value::String(s) => Value::String(s.clone()),
        serde_yaml::Value::Sequence(seq) => {
            Value::Array(seq.iter().map(yaml_value_to_json).collect())
        }
        serde_yaml::Value::Mapping(map) => {
            let mut obj = Map::new();
            for (k, v) in map {
                let key_str = match k {
                    serde_yaml::Value::String(s) => s.clone(),
                    serde_yaml::Value::Number(n) => n.to_string(),
                    serde_yaml::Value::Bool(b) => b.to_string(),
                    serde_yaml::Value::Null => "null".to_string(),
                    other => serde_yaml::to_string(other)
                        .unwrap_or_default()
                        .trim()
                        .to_string(),
                };
                obj.insert(key_str, yaml_value_to_json(v));
            }
            Value::Object(obj)
        }
        serde_yaml::Value::Tagged(tagged) => yaml_value_to_json(&tagged.value),
    }
}

pub fn parse_yaml_to_json(raw: &str) -> Result<Value, String> {
    if raw.trim().is_empty() {
        return Ok(Value::Null);
    }
    let yval: serde_yaml::Value =
        serde_yaml::from_str(raw).map_err(|e| format!("YAML parse error: {e}"))?;
    Ok(yaml_value_to_json(&yval))
}

fn scalar_to_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

fn coerce_scalar_map(v: &mut Value) {
    if let Some(obj) = v.as_object_mut() {
        for (_, entry) in obj.iter_mut() {
            if !entry.is_string() {
                *entry = Value::String(scalar_to_string(entry));
            }
        }
    }
}

/// Normalize parsed document for UI / Paseo Zod schemas (`normalizeDocDefaults` + edge coercions).
pub fn normalize_workflow_doc(raw: Value, project_root: Option<&Path>) -> Value {
    let mut obj = match raw {
        Value::Object(m) => m,
        _ => Map::new(),
    };

    let spec_ver = obj
        .get("specVersion")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| read_default_spec_version(project_root));
    obj.insert("specVersion".to_string(), Value::String(spec_ver));

    let kind = obj
        .get("kind")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "AgenticWorkflow".to_string());
    obj.insert("kind".to_string(), Value::String(kind));

    let mut meta = match obj.remove("metadata") {
        Some(Value::Object(m)) => m,
        _ => Map::new(),
    };
    let meta_id = meta
        .get("id")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "untitled-workflow".to_string());
    meta.insert("id".to_string(), Value::String(meta_id));
    obj.insert("metadata".to_string(), Value::Object(meta));

    let mut steps = match obj.remove("steps") {
        Some(Value::Array(arr)) => arr,
        _ => Vec::new(),
    };

    for step in &mut steps {
        if let Some(s_obj) = step.as_object_mut() {
            if let Some(with_val) = s_obj.get_mut("with") {
                coerce_scalar_map(with_val);
            }
            if let Some(tr_obj) = s_obj
                .get_mut("transitions")
                .and_then(|t| t.as_object_mut())
            {
                if let Some(on_fail) = tr_obj.get_mut("on_fail") {
                    let normalize_fail_edge = |edge: &mut Value| {
                        if let Some(e_obj) = edge.as_object_mut() {
                            if let Some(inj) = e_obj.get_mut("inject") {
                                coerce_scalar_map(inj);
                            }
                            if let Some(ex) = e_obj.get_mut("onExhausted") {
                                if let Some(s) = ex.as_str() {
                                    *ex = json!({ "goto": s });
                                }
                            }
                        }
                    };
                    if let Some(arr) = on_fail.as_array_mut() {
                        for e in arr.iter_mut() {
                            normalize_fail_edge(e);
                        }
                    } else {
                        normalize_fail_edge(on_fail);
                    }
                }
            }
        }
    }

    obj.insert("steps".to_string(), Value::Array(steps));
    Value::Object(obj)
}

fn yaml_scalar(v: &Value) -> String {
    match v {
        Value::Null => "\"\"".to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => {
            let needs_quote = s.is_empty()
                || starts_with_yaml_special(s)
                || ends_with_yaml_special(s)
                || is_yaml_reserved_word(s)
                || is_numeric_string(s)
                || s.contains(": ")
                || s.contains(" #")
                || s.contains("\t")
                || s.contains('\n');
            if needs_quote {
                serde_json::to_string(s).unwrap_or_else(|_| format!("\"{s}\""))
            } else {
                s.clone()
            }
        }
        other => serde_json::to_string(other).unwrap_or_else(|_| "\"\"".to_string()),
    }
}

fn starts_with_yaml_special(s: &str) -> bool {
    let Some(ch) = s.chars().next() else {
        return true;
    };
    ch.is_whitespace()
        || matches!(
            ch,
            ':' | '#'
                | '{'
                | '}'
                | '['
                | ']'
                | ','
                | '&'
                | '*'
                | '?'
                | '|'
                | '<'
                | '>'
                | '='
                | '!'
                | '%'
                | '@'
                | '`'
                | '\''
                | '"'
                | '-'
        )
}

fn ends_with_yaml_special(s: &str) -> bool {
    let Some(ch) = s.chars().last() else {
        return false;
    };
    ch.is_whitespace() || ch == ':'
}

fn is_yaml_reserved_word(s: &str) -> bool {
    matches!(
        s.to_ascii_lowercase().as_str(),
        "true" | "false" | "null" | "yes" | "no" | "on" | "off"
    )
}

fn is_numeric_string(s: &str) -> bool {
    if s.is_empty() {
        return false;
    }
    let bytes = s.as_bytes();
    let mut seen_dot = false;
    for (i, &b) in bytes.iter().enumerate() {
        if b.is_ascii_digit() {
            continue;
        }
        if b == b'.' && !seen_dot && i > 0 && i + 1 < bytes.len() {
            seen_dot = true;
            continue;
        }
        return false;
    }
    true
}

fn ordered_entries<'a>(
    obj: &'a Map<String, Value>,
    preferred_order: Option<&[&str]>,
) -> Vec<(&'a String, &'a Value)> {
    let mut entries: Vec<(&'a String, &'a Value)> = obj.iter().collect();
    if let Some(order) = preferred_order {
        entries.sort_by_key(|(k, _)| {
            order
                .iter()
                .position(|&p| p == k.as_str())
                .unwrap_or(1000)
        });
    }
    entries
}

fn format_key_val(
    k: &str,
    v: &Value,
    indent: usize,
    prefix: &str,
    child_order: Option<&[&str]>,
) -> String {
    if let Some(s) = v.as_str() {
        if s.contains('\n') {
            let pad = " ".repeat(indent + 2);
            let normalized = s.replace("\r\n", "\n");
            let body: Vec<String> = normalized
                .split('\n')
                .map(|line| {
                    if line.is_empty() {
                        String::new()
                    } else {
                        format!("{pad}{line}")
                    }
                })
                .collect();
            return format!("{prefix}{k}: |-\n{}", body.join("\n"));
        }
    }
    match v {
        Value::Array(arr) if arr.is_empty() => format!("{prefix}{k}: []"),
        Value::Object(m) if m.is_empty() => format!("{prefix}{k}: {{}}"),
        Value::Array(_) | Value::Object(_) => {
            let item_order = if k == "steps" {
                Some(STEP_KEY_ORDER)
            } else {
                None
            };
            format!(
                "{prefix}{k}:\n{}",
                dump_yaml_value(v, indent + 2, child_order, item_order)
            )
        }
        _ => format!("{prefix}{k}: {}", yaml_scalar(v)),
    }
}

fn dump_yaml_value(
    val: &Value,
    indent: usize,
    object_order: Option<&[&str]>,
    array_item_order: Option<&[&str]>,
) -> String {
    let pad = " ".repeat(indent);
    match val {
        Value::Null => "null".to_string(),
        Value::Bool(_) | Value::Number(_) | Value::String(_) => yaml_scalar(val),
        Value::Array(arr) => {
            if arr.is_empty() {
                return "[]".to_string();
            }
            arr.iter()
                .map(|item| {
                    if let Some(obj) = item.as_object() {
                        let entries = ordered_entries(obj, array_item_order);
                        if entries.is_empty() {
                            return format!("{pad}- {{}}");
                        }
                        let (first_k, first_v) = entries[0];
                        let first_line =
                            format_key_val(first_k, first_v, indent + 2, &format!("{pad}- "), None);
                        let mut lines = vec![first_line];
                        let item_pad = " ".repeat(indent + 2);
                        for (k, v) in entries.into_iter().skip(1) {
                            lines.push(format_key_val(k, v, indent + 2, &item_pad, None));
                        }
                        lines.join("\n")
                    } else {
                        format!("{pad}- {}", dump_yaml_value(item, indent + 2, None, None))
                    }
                })
                .collect::<Vec<_>>()
                .join("\n")
        }
        Value::Object(obj) => {
            let entries = ordered_entries(obj, object_order);
            if entries.is_empty() {
                return "{}".to_string();
            }
            entries
                .into_iter()
                .map(|(k, v)| {
                    let next_order = if indent == 0 && k == "metadata" {
                        Some(METADATA_KEY_ORDER)
                    } else if indent == 0 && k == "workspace" {
                        Some(WORKSPACE_KEY_ORDER)
                    } else {
                        None
                    };
                    format_key_val(k, v, indent, &pad, next_order)
                })
                .collect::<Vec<_>>()
                .join("\n")
        }
    }
}

pub fn stringify_yaml(doc: &Value) -> String {
    format!("{}\n", dump_yaml_value(doc, 0, Some(TOP_KEY_ORDER), None))
}

// ---------------------------------------------------------------------------
// Canonical Static, Semantic & Graph Workflow Validator
// ---------------------------------------------------------------------------

fn to_arr(v: Option<&Value>) -> Vec<&Value> {
    match v {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(arr)) => arr.iter().collect(),
        Some(other) => vec![other],
    }
}

fn extract_single_brace_vars(text: &str) -> Vec<String> {
    let bytes = text.as_bytes();
    let re = Regex::new(r"\{([a-zA-Z0-9_]+)\}").unwrap();
    let mut out = Vec::new();
    for cap in re.captures_iter(text) {
        let m = cap.get(0).unwrap();
        let prev = if m.start() > 0 {
            Some(bytes[m.start() - 1])
        } else {
            None
        };
        let next = bytes.get(m.end()).copied();
        if prev != Some(b'{') && next != Some(b'}') {
            out.push(cap.get(1).unwrap().as_str().to_string());
        }
    }
    out
}

fn resolve_effort_fallback_value(step: &Value, profile: &Value) -> String {
    let cur = step
        .pointer("/executor/effort")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if !cur.is_empty() {
        if let Some(mapped) = profile
            .get("effortFallbackMap")
            .and_then(|m| m.get(cur))
            .and_then(|v| v.as_str())
        {
            return mapped.to_string();
        }
    }
    profile
        .get("defaultEffort")
        .and_then(|v| v.as_str())
        .unwrap_or("medium")
        .to_string()
}

fn resolve_step_validation_runtime_profile<'a>(
    step: &Value,
    fallback_profile: Option<&'a Value>,
    registry: &'a Value,
) -> Option<&'a Value> {
    let raw = step
        .pointer("/executor/provider")
        .or_else(|| step.pointer("/executor/runtime"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if raw.is_empty()
        || matches!(
            raw.to_ascii_lowercase().as_str(),
            "default" | "inherit" | "auto" | "orchestrator" | "portable"
        )
    {
        return fallback_profile;
    }
    let runtimes = registry.get("runtimes")?.as_object()?;
    if let Some(exact) = runtimes.get(raw) {
        return Some(exact);
    }
    let req_lower = raw.to_ascii_lowercase();
    let req_canon = canon_provider_key(raw);
    for rt in runtimes.values() {
        let matches_lower = ["id", "name", "shortName"].iter().any(|field| {
            rt.get(field)
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_ascii_lowercase() == req_lower)
                .unwrap_or(false)
        });
        if matches_lower {
            return Some(rt);
        }
    }
    for rt in runtimes.values() {
        let matches_canon = ["id", "name", "shortName"].iter().any(|field| {
            rt.get(field)
                .and_then(|v| v.as_str())
                .map(|s| canon_provider_key(s) == req_canon)
                .unwrap_or(false)
        });
        if matches_canon {
            return Some(rt);
        }
    }
    None
}

fn collect_allowed_efforts(registry: &Value, base: &[String]) -> Vec<String> {
    let mut set: HashSet<String> = base.iter().cloned().collect();
    let mut ordered: Vec<String> = base.to_vec();
    if let Some(std_effs) = registry.get("standardEfforts").and_then(|v| v.as_array()) {
        for e in std_effs {
            if let Some(s) = e.as_str() {
                if set.insert(s.to_string()) {
                    ordered.push(s.to_string());
                }
            }
        }
    }
    if let Some(runtimes) = registry.get("runtimes").and_then(|v| v.as_object()) {
        for rt in runtimes.values() {
            if let Some(effs) = rt.get("efforts").and_then(|v| v.as_array()) {
                for e in effs {
                    if let Some(s) = e.as_str() {
                        if set.insert(s.to_string()) {
                            ordered.push(s.to_string());
                        }
                    }
                }
            }
        }
    }
    ordered
}

pub fn validate_workflow_doc(
    doc: &Value,
    runtime_id: Option<&str>,
    registry: &Value,
    default_spec_version: Option<&str>,
) -> Vec<Diagnostic> {
    let meta = spec_meta();
    let def_spec_ver = default_spec_version.unwrap_or(&meta.spec_version);
    let mut diagnostics = Vec::new();
    let mut add = |severity: &str, code: &str, path: String, message: String| {
        diagnostics.push(Diagnostic {
            severity: severity.to_string(),
            code: code.to_string(),
            path,
            message,
        });
    };

    let Some(doc_obj) = doc.as_object() else {
        add(
            "error",
            "E_ROOT_OBJECT",
            "root".to_string(),
            "Workflow document must be a valid YAML mapping object.".to_string(),
        );
        return diagnostics;
    };

    let allowed_top: HashSet<&str> = meta.allowed_top_keys.iter().map(String::as_str).collect();
    for k in doc_obj.keys() {
        if !allowed_top.contains(k.as_str()) {
            add(
                "warning",
                "W_UNKNOWN_TOP_KEY",
                k.clone(),
                format!("Unknown top-level key \"{k}\"."),
            );
        }
    }

    let spec_ver = match doc_obj.get("specVersion") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    };
    if !meta.spec_version_re.is_match(&spec_ver) {
        let shown = doc_obj
            .get("specVersion")
            .and_then(|v| match v {
                Value::String(s) => Some(s.clone()),
                Value::Number(n) => Some(n.to_string()),
                _ => None,
            })
            .unwrap_or_else(|| "missing".to_string());
        add(
            "error",
            "E_SPEC_VERSION",
            "specVersion".to_string(),
            format!(
                "Expected semantic specVersion (e.g. \"{def_spec_ver}\"), got \"{shown}\"."
            ),
        );
    }

    let kind_val = doc_obj.get("kind").and_then(|v| v.as_str());
    if kind_val != Some("AgenticWorkflow") {
        add(
            "error",
            "E_KIND",
            "kind".to_string(),
            format!(
                "Expected kind \"AgenticWorkflow\", got \"{}\".",
                kind_val.unwrap_or("missing")
            ),
        );
    }

    let has_meta_id = doc_obj
        .get("metadata")
        .and_then(|m| m.as_object())
        .and_then(|m| m.get("id"))
        .and_then(|id| id.as_str())
        .map(|s| !s.is_empty())
        .unwrap_or(false);
    if !has_meta_id {
        add(
            "error",
            "E_METADATA_ID",
            "metadata.id".to_string(),
            "Missing required metadata.id field.".to_string(),
        );
    }

    if let Some(orch) = doc_obj.get("orchestration") {
        if orch != "orchestrator" && orch != "dashboard" {
            let shown = scalar_to_string(orch);
            add(
                "error",
                "E_ORCHESTRATION_INVALID",
                "orchestration".to_string(),
                format!("Invalid orchestration \"{shown}\". Allowed: orchestrator, dashboard."),
            );
        }
    }

    let steps = match doc_obj.get("steps").and_then(|s| s.as_array()) {
        Some(arr) if !arr.is_empty() => arr,
        _ => {
            add(
                "error",
                "E_NO_STEPS",
                "steps".to_string(),
                "Workflow must define at least one step.".to_string(),
            );
            return diagnostics;
        }
    };

    let allowed_efforts_vec = collect_allowed_efforts(registry, &meta.allowed_efforts);
    let allowed_efforts: HashSet<String> = allowed_efforts_vec.iter().cloned().collect();
    let allowed_esc_vec = collect_allowed_efforts(registry, &meta.escalate_efforts);
    let allowed_esc_efforts: HashSet<String> = allowed_esc_vec.into_iter().collect();

    let runtime_profile = runtime_id
        .and_then(|id| registry.pointer(&format!("/runtimes/{id}")));
    let is_dashboard_mode = doc_obj.get("orchestration").and_then(|v| v.as_str()) == Some("dashboard");

    let mut declared_assignees: HashSet<String> = HashSet::new();
    let mut declared_vars: HashSet<String> = HashSet::new();

    if let Some(ws_obj) = doc_obj.get("workspace").and_then(|w| w.as_object()) {
        if let Some(assignees_val) = ws_obj.get("assignees") {
            if let Some(arr) = assignees_val.as_array() {
                for (idx, a) in arr.iter().enumerate() {
                    let s = a.as_str().map(|x| x.trim()).unwrap_or("");
                    if s.is_empty() {
                        add(
                            "error",
                            "E_WORKSPACE_ASSIGNEE_EMPTY",
                            format!("workspace.assignees[{idx}]"),
                            "Assignee entries must be non-empty strings.".to_string(),
                        );
                    } else {
                        declared_assignees.insert(s.to_string());
                    }
                }
            } else {
                add(
                    "error",
                    "E_WORKSPACE_ASSIGNEES",
                    "workspace.assignees".to_string(),
                    "workspace.assignees must be an array of non-empty strings.".to_string(),
                );
            }
        }

        if let Some(vars_arr) = ws_obj.get("variables").and_then(|v| v.as_array()) {
            for v in vars_arr {
                if let Some(s) = v.as_str() {
                    let t = s.trim();
                    if !t.is_empty() {
                        declared_vars.insert(t.to_string());
                    }
                }
            }
        }

        if let Some(ws_dir) = ws_obj.get("dir").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
            for vn in extract_single_brace_vars(ws_dir) {
                if !declared_vars.contains(&vn) {
                    add(
                        "warning",
                        "W_UNDECLARED_VAR",
                        "workspace.dir".to_string(),
                        format!("Undeclared variable {{{vn}}} in workspace.dir \"{ws_dir}\"."),
                    );
                }
            }
        }

        if let Some(vo_val) = ws_obj.get("variableOptions") {
            if let Some(vo_map) = vo_val.as_object() {
                for (v_key, v_list_val) in vo_map {
                    let Some(v_list) = v_list_val.as_array() else {
                        add(
                            "error",
                            "E_WORKSPACE_VARIABLE_OPTIONS",
                            format!("workspace.variableOptions.{v_key}"),
                            format!(
                                "workspace.variableOptions.{v_key} must be an array of non-empty strings."
                            ),
                        );
                        continue;
                    };
                    for (idx, opt) in v_list.iter().enumerate() {
                        let s = opt.as_str().map(|x| x.trim()).unwrap_or("");
                        if s.is_empty() {
                            add(
                                "error",
                                "E_WORKSPACE_VARIABLE_OPTION_EMPTY",
                                format!("workspace.variableOptions.{v_key}[{idx}]"),
                                "Variable option entries must be non-empty strings.".to_string(),
                            );
                        }
                    }
                    if !declared_vars.is_empty() && !declared_vars.contains(v_key) {
                        add(
                            "warning",
                            "W_VARIABLE_OPTION_UNDECLARED",
                            format!("workspace.variableOptions.{v_key}"),
                            format!(
                                "Variable \"{v_key}\" in variableOptions is not declared in workspace.variables."
                            ),
                        );
                    }
                }
            } else {
                add(
                    "error",
                    "E_WORKSPACE_VARIABLE_OPTIONS",
                    "workspace.variableOptions".to_string(),
                    "workspace.variableOptions must be a mapping of variable names to string arrays."
                        .to_string(),
                );
            }
        }

        if let Some(vs_val) = ws_obj.get("variableSources") {
            if let Some(vs_map) = vs_val.as_object() {
                for (v_key, v_src_val) in vs_map {
                    let Some(v_src) = v_src_val.as_object() else {
                        add(
                            "error",
                            "E_WORKSPACE_VARIABLE_SOURCES",
                            format!("workspace.variableSources.{v_key}"),
                            format!(
                                "workspace.variableSources.{v_key} must be an object with {{ dir, type }}."
                            ),
                        );
                        continue;
                    };
                    if let Some(t_val) = v_src.get("type") {
                        let t_str = t_val.as_str().unwrap_or("");
                        if !matches!(t_str, "dirs" | "files" | "entries") {
                            add(
                                "error",
                                "E_VARIABLE_SOURCE_TYPE",
                                format!("workspace.variableSources.{v_key}.type"),
                                format!(
                                    "Invalid variable source type \"{t_str}\". Use \"dirs\", \"files\", or \"entries\"."
                                ),
                            );
                        }
                    }
                    if !declared_vars.is_empty() && !declared_vars.contains(v_key) {
                        add(
                            "warning",
                            "W_VARIABLE_SOURCE_UNDECLARED",
                            format!("workspace.variableSources.{v_key}"),
                            format!(
                                "Variable \"{v_key}\" in variableSources is not declared in workspace.variables."
                            ),
                        );
                    }
                }
            } else {
                add(
                    "error",
                    "E_WORKSPACE_VARIABLE_SOURCES",
                    "workspace.variableSources".to_string(),
                    "workspace.variableSources must be a mapping of variable names to directory source objects."
                        .to_string(),
                );
            }
        }
    }

    let allowed_step_keys: HashSet<&str> = meta.allowed_step_keys.iter().map(String::as_str).collect();
    let terminal_states: HashSet<&str> = meta.terminal_states.iter().map(String::as_str).collect();
    let allowed_triggers: HashSet<&str> = meta.allowed_trigger_types.iter().map(String::as_str).collect();
    let allowed_ver_types: HashSet<&str> = meta.allowed_ver_types.iter().map(String::as_str).collect();
    let allowed_model_policies: HashSet<&str> = meta.allowed_model_policies.iter().map(String::as_str).collect();

    let ext_re = Regex::new(r"\.[a-zA-Z0-9]+$").unwrap();
    let step_out_ref_re =
        Regex::new(r"^steps\.([a-zA-Z0-9_-]+)\.outputs\.([a-zA-Z0-9._\-{}*]+)$").unwrap();
    let foreach_out_ref_re =
        Regex::new(r"^steps\.([a-zA-Z0-9_-]+)\.outputs\.([a-zA-Z0-9._\-{}*]+)").unwrap();
    let local_out_ref_re = Regex::new(r"^outputs\.([a-zA-Z0-9._\-{}*]+)$").unwrap();
    let ver_ref_re = Regex::new(r"^verification\.([a-zA-Z0-9_-]+)(?:\..+)?$").unwrap();

    let mut step_map: HashMap<String, &Value> = HashMap::new();
    let mut step_index_map: HashMap<String, usize> = HashMap::new();

    // First pass
    for (idx, step) in steps.iter().enumerate() {
        let prefix = format!("steps[{idx}]");
        let Some(step_obj) = step.as_object() else {
            add(
                "error",
                "E_STEP_OBJECT",
                prefix,
                "Step must be a YAML mapping object.".to_string(),
            );
            continue;
        };

        let id_str_opt = step_obj
            .get("id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty());
        let label = id_str_opt.unwrap_or(&prefix);

        for k in step_obj.keys() {
            if !allowed_step_keys.contains(k.as_str()) {
                add(
                    "warning",
                    "W_UNKNOWN_STEP_KEY",
                    format!("{label}.{k}"),
                    format!("Unknown step key \"{k}\"."),
                );
            }
        }

        let Some(step_id) = id_str_opt else {
            add(
                "error",
                "E_STEP_ID_MISSING",
                format!("{prefix}.id"),
                "Step is missing required string \"id\".".to_string(),
            );
            continue;
        };

        if !meta.step_id_re.is_match(step_id) {
            add(
                "error",
                "E_STEP_ID_FORMAT",
                format!("{step_id}.id"),
                format!(
                    "Step ID \"{step_id}\" must match {}.",
                    meta.step_id_pattern_str
                ),
            );
        }
        if terminal_states.contains(step_id) {
            add(
                "error",
                "E_STEP_ID_RESERVED",
                format!("{step_id}.id"),
                format!("Step ID \"{step_id}\" is a reserved terminal keyword."),
            );
        }
        if step_map.contains_key(step_id) {
            add(
                "error",
                "E_STEP_ID_DUPLICATE",
                format!("{step_id}.id"),
                format!("Duplicate step ID \"{step_id}\"."),
            );
        } else {
            step_map.insert(step_id.to_string(), step);
            step_index_map.insert(step_id.to_string(), idx);
        }

        if let Some(asg_val) = step_obj.get("assignee") {
            if !asg_val.is_null() {
                let asg = asg_val.as_str().map(|s| s.trim()).unwrap_or("");
                if asg.is_empty() {
                    add(
                        "error",
                        "E_STEP_ASSIGNEE_EMPTY",
                        format!("{step_id}.assignee"),
                        "Step assignee must be a non-empty string when specified.".to_string(),
                    );
                } else if !declared_assignees.is_empty() && !declared_assignees.contains(asg) {
                    add(
                        "warning",
                        "W_STEP_ASSIGNEE_UNLISTED",
                        format!("{step_id}.assignee"),
                        format!("Assignee \"{asg}\" is not listed in workspace.assignees."),
                    );
                }
            }
        }

        if let Some(bounds) = step_obj.get("bounds").and_then(|b| b.as_object()) {
            let max_num = bounds.get("max").and_then(|v| v.as_f64());
            match max_num {
                Some(m) if m >= 1.0 => {}
                _ => add(
                    "error",
                    "E_STEP_BOUNDS",
                    format!("{step_id}.bounds.max"),
                    "Step bounds.max must be an integer >= 1.".to_string(),
                ),
            }
            if let (Some(min_n), Some(max_n)) = (
                bounds.get("min").and_then(|v| v.as_f64()),
                max_num,
            ) {
                if min_n > max_n {
                    add(
                        "error",
                        "E_STEP_BOUNDS_RANGE",
                        format!("{step_id}.bounds"),
                        format!("bounds.min ({min_n}) cannot exceed bounds.max ({max_n})."),
                    );
                }
            }
        }

        if let Some(trig) = step_obj.get("trigger").and_then(|t| t.as_object()) {
            let t_type = trig.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if !allowed_triggers.contains(t_type) {
                add(
                    "error",
                    "E_TRIGGER_TYPE",
                    format!("{step_id}.trigger.type"),
                    format!("Invalid trigger type \"{t_type}\". Allowed: manual, after_step, webhook, schedule."),
                );
            }
            if t_type == "after_step" {
                let from_len = trig.get("from").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
                if from_len == 0 {
                    add(
                        "warning",
                        "W_TRIGGER_FROM_EMPTY",
                        format!("{step_id}.trigger.from"),
                        "trigger.type is \"after_step\" but trigger.from is empty.".to_string(),
                    );
                }
            }
            if t_type == "webhook"
                && !trig.get("event").map(|v| !v.is_null() && v != "").unwrap_or(false)
                && !trig.get("path").map(|v| !v.is_null() && v != "").unwrap_or(false)
            {
                add(
                    "warning",
                    "W_WEBHOOK_EMPTY",
                    format!("{step_id}.trigger"),
                    "Webhook trigger should declare \"event\" (e.g., github.pull_request.opened) or \"path\".".to_string(),
                );
            }
            if t_type == "schedule" {
                let cron_expr = trig
                    .get("cron")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                if cron_expr.is_empty() {
                    add(
                        "error",
                        "E_SCHEDULE_CRON_MISSING",
                        format!("{step_id}.trigger.cron"),
                        "Schedule trigger requires a 5-field \"cron\" expression (e.g., \"0 9 * * 1-5\").".to_string(),
                    );
                } else if cron_expr.split_whitespace().count() != 5 {
                    add(
                        "warning",
                        "W_SCHEDULE_CRON_FORMAT",
                        format!("{step_id}.trigger.cron"),
                        format!("Cron expression \"{cron_expr}\" should have 5 whitespace-separated fields (min hour dom mon dow)."),
                    );
                }
            }
            if let Some(join_val) = trig.get("join").and_then(|v| v.as_str()) {
                if join_val != "all" && join_val != "any" {
                    add(
                        "error",
                        "E_TRIGGER_JOIN",
                        format!("{step_id}.trigger.join"),
                        format!("Invalid trigger.join \"{join_val}\". Allowed: all, any."),
                    );
                }
            }
        }

        if let Some(exec_cfg) = step_obj.get("execution").and_then(|e| e.as_object()) {
            let mode = exec_cfg
                .get("mode")
                .and_then(|v| v.as_str())
                .unwrap_or("single");
            if mode != "single" && mode != "for_each" {
                add(
                    "error",
                    "E_EXEC_MODE",
                    format!("{step_id}.execution.mode"),
                    format!("Invalid execution.mode \"{mode}\". Allowed: single, for_each."),
                );
            }
            if mode == "for_each" {
                let items_empty = exec_cfg
                    .get("items")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().is_empty())
                    .unwrap_or(true);
                if items_empty {
                    add(
                        "error",
                        "E_FOREACH_ITEMS",
                        format!("{step_id}.execution.items"),
                        "execution.mode \"for_each\" must specify \"items\" source.".to_string(),
                    );
                }
            }
            if let Some(mc) = exec_cfg.get("max_concurrency") {
                if mc.as_f64().map(|n| n < 1.0).unwrap_or(true) {
                    add(
                        "error",
                        "E_FOREACH_CONCURRENCY",
                        format!("{step_id}.execution.max_concurrency"),
                        "execution.max_concurrency must be an integer >= 1.".to_string(),
                    );
                }
            }
            let min_it = exec_cfg.get("min_items").and_then(|v| v.as_i64());
            let max_it = exec_cfg.get("max_items").and_then(|v| v.as_i64());
            if let Some(v) = exec_cfg.get("min_items") {
                if v.as_i64().map(|n| n < 0).unwrap_or(true) {
                    add(
                        "error",
                        "E_FOREACH_BOUNDS",
                        format!("{step_id}.execution.min_items"),
                        "execution.min_items must be an integer >= 0.".to_string(),
                    );
                }
            }
            if let Some(v) = exec_cfg.get("max_items") {
                if v.as_i64().map(|n| n < 1).unwrap_or(true) {
                    add(
                        "error",
                        "E_FOREACH_BOUNDS",
                        format!("{step_id}.execution.max_items"),
                        "execution.max_items must be an integer >= 1.".to_string(),
                    );
                }
            }
            if let (Some(mn), Some(mx)) = (min_it, max_it) {
                if mn > mx {
                    add(
                        "error",
                        "E_FOREACH_BOUNDS",
                        format!("{step_id}.execution"),
                        format!("execution.min_items ({mn}) cannot exceed execution.max_items ({mx})."),
                    );
                }
            }
        }

        let is_subworkflow = step_obj
            .get("uses")
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        if !is_subworkflow {
            let Some(exec_obj) = step_obj.get("executor").and_then(|e| e.as_object()) else {
                add(
                    "error",
                    "E_EXECUTOR_MISSING",
                    format!("{step_id}.executor"),
                    "Missing required executor block (or declare \"uses\" for a sub-workflow).".to_string(),
                );
                // Match JS: still check instructions below!
                let instr_missing = step_obj
                    .get("instructions")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().is_empty())
                    .unwrap_or(true);
                if instr_missing {
                    add(
                        "error",
                        "E_INSTRUCTIONS_MISSING",
                        format!("{step_id}.instructions"),
                        format!("Step \"{step_id}\" is missing step instructions (prompt)."),
                    );
                }
                // Continue with inputs/verification/outputs/transitions
                validate_step_artifacts_and_transitions_first_pass(
                    step_id,
                    step_obj,
                    is_dashboard_mode,
                    &declared_vars,
                    &allowed_ver_types,
                    &ext_re,
                    &mut add,
                );
                continue;
            };

            for p_field in ["provider", "runtime"] {
                if let Some(pv) = exec_obj.get(p_field) {
                    let valid = pv.as_str().map(|s| !s.trim().is_empty()).unwrap_or(false);
                    if !valid {
                        add(
                            "error",
                            "E_EXECUTOR_PROVIDER",
                            format!("{step_id}.executor.{p_field}"),
                            format!("executor.{p_field} must be a non-empty string when specified."),
                        );
                    }
                }
            }

            let step_rt_profile =
                resolve_step_validation_runtime_profile(step, runtime_profile, registry);
            if exec_obj.get("agent").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).is_none()
                && exec_obj.get("role").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).is_none()
            {
                add(
                    "warning",
                    "W_EXECUTOR_AGENT",
                    format!("{step_id}.executor"),
                    "Executor should declare \"agent\" or \"role\".".to_string(),
                );
            }
            if let Some(mp) = exec_obj.get("modelPolicy").and_then(|v| v.as_str()) {
                if !mp.is_empty() && !allowed_model_policies.contains(mp) {
                    add(
                        "error",
                        "E_MODEL_POLICY",
                        format!("{step_id}.executor.modelPolicy"),
                        format!("Invalid modelPolicy \"{mp}\". Allowed: fast, balanced, reasoning."),
                    );
                }
            }
            if is_dashboard_mode {
                let agent_s = exec_obj.get("agent").and_then(|v| v.as_str()).unwrap_or("");
                if agent_s == "orchestrator" || agent_s == "auto" {
                    add(
                        "error",
                        "E_DASHBOARD_AGENT",
                        format!("{step_id}.executor.agent"),
                        "Dashboard mode requires an explicit agent (cannot use \"orchestrator\").".to_string(),
                    );
                }
                if exec_obj.get("model").and_then(|v| v.as_str()) == Some("orchestrator") {
                    add(
                        "error",
                        "E_DASHBOARD_MODEL",
                        format!("{step_id}.executor.model"),
                        "Dashboard mode requires an explicit model (cannot use \"orchestrator\").".to_string(),
                    );
                }
                let eff_s = exec_obj.get("effort").and_then(|v| v.as_str()).unwrap_or("");
                if eff_s == "orchestrator" || eff_s == "auto" {
                    add(
                        "error",
                        "E_DASHBOARD_EFFORT",
                        format!("{step_id}.executor.effort"),
                        "Dashboard mode requires an explicit effort (cannot use \"orchestrator\").".to_string(),
                    );
                }
            }

            let effort_s = exec_obj.get("effort").and_then(|v| v.as_str()).unwrap_or("");
            if effort_s.is_empty() {
                add(
                    "error",
                    "E_EFFORT_MISSING",
                    format!("{step_id}.executor.effort"),
                    "executor.effort is required.".to_string(),
                );
            } else if !allowed_efforts.contains(effort_s) {
                add(
                    "error",
                    "E_EFFORT_INVALID",
                    format!("{step_id}.executor.effort"),
                    format!(
                        "Invalid effort \"{effort_s}\". Allowed: {}.",
                        allowed_efforts_vec.join(", ")
                    ),
                );
            } else if let Some(rt_prof) = step_rt_profile {
                if effort_s != "orchestrator" && effort_s != "auto" {
                    let supported = rt_prof
                        .get("efforts")
                        .and_then(|v| v.as_array())
                        .map(|arr| arr.iter().any(|x| x.as_str() == Some(effort_s)))
                        .unwrap_or(false);
                    if !supported {
                        let fb = resolve_effort_fallback_value(step, rt_prof);
                        let rt_name = rt_prof
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or("runtime");
                        add(
                            "warning",
                            "W_RUNTIME_EFFORT_FALLBACK",
                            format!("{step_id}.executor.effort"),
                            format!("\"{effort_s}\" is not native to {rt_name}; installs as \"{fb}\"."),
                        );
                    }
                }
            }

            let instr_missing = step_obj
                .get("instructions")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().is_empty())
                .unwrap_or(true);
            if instr_missing {
                add(
                    "error",
                    "E_INSTRUCTIONS_MISSING",
                    format!("{step_id}.instructions"),
                    format!("Step \"{step_id}\" is missing step instructions (prompt)."),
                );
            }
        }

        validate_step_artifacts_and_transitions_first_pass(
            step_id,
            step_obj,
            is_dashboard_mode,
            &declared_vars,
            &allowed_ver_types,
            &ext_re,
            &mut add,
        );
    }

    // Second pass: cross-step references, graph adjacency, loops, inject integrity
    let mut injected_slots_by_step: HashMap<String, HashSet<String>> = HashMap::new();
    let mut graph_adj: HashMap<String, HashSet<String>> = HashMap::new();
    let mut can_reach_end = false;

    for (idx, step) in steps.iter().enumerate() {
        let Some(step_obj) = step.as_object() else {
            continue;
        };
        let Some(step_id) = step_obj.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else {
            continue;
        };
        graph_adj.entry(step_id.to_string()).or_default();

        if let Some(trig) = step_obj.get("trigger").and_then(|v| v.as_object()) {
            for trig_field in ["from", "or_after_step"] {
                if let Some(arr) = trig.get(trig_field).and_then(|v| v.as_array()) {
                    for r in arr {
                        let ref_id = r.as_str().unwrap_or("");
                        if ref_id == step_id {
                            add(
                                "error",
                                "E_TRIGGER_SELF",
                                format!("{step_id}.trigger.{trig_field}"),
                                format!("Step \"{step_id}\" cannot reference itself in trigger.{trig_field}."),
                            );
                        } else if !step_map.contains_key(ref_id) {
                            add(
                                "error",
                                "E_TRIGGER_REF",
                                format!("{step_id}.trigger.{trig_field}"),
                                format!("Referenced trigger step \"{ref_id}\" does not exist."),
                            );
                        }
                    }
                }
            }
        }

        if let Some(inputs) = step_obj.get("inputs").and_then(|v| v.as_array()) {
            for inp in inputs {
                let Some(inp_obj) = inp.as_object() else {
                    continue;
                };
                let Some(from_val) = inp_obj.get("from").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else {
                    continue;
                };
                let inp_name = inp_obj.get("name").and_then(|v| v.as_str()).unwrap_or("");
                let Some(caps) = step_out_ref_re.captures(from_val) else {
                    add(
                        "error",
                        "E_INPUT_FROM_SYNTAX",
                        format!("{step_id}.inputs.{inp_name}.from"),
                        format!("Invalid \"from\" reference \"{from_val}\". Expected \"steps.<step_id>.outputs.<output_name>\"."),
                    );
                    continue;
                };
                let prod_step_id = caps.get(1).unwrap().as_str();
                let prod_out_name = caps.get(2).unwrap().as_str();
                if prod_step_id == step_id {
                    add(
                        "error",
                        "E_INPUT_SELF",
                        format!("{step_id}.inputs.{inp_name}.from"),
                        format!("Step \"{step_id}\" cannot consume its own output \"{prod_out_name}\" as a 1st-run input."),
                    );
                    continue;
                }
                let Some(prod_step) = step_map.get(prod_step_id) else {
                    add(
                        "error",
                        "E_INPUT_STEP_REF",
                        format!("{step_id}.inputs.{inp_name}.from"),
                        format!("Referenced producer step \"{prod_step_id}\" does not exist."),
                    );
                    continue;
                };
                let prod_out = prod_step
                    .get("outputs")
                    .and_then(|v| v.as_array())
                    .and_then(|arr| {
                        arr.iter()
                            .find(|o| o.get("name").and_then(|n| n.as_str()) == Some(prod_out_name))
                    });
                let Some(prod_out) = prod_out else {
                    add(
                        "error",
                        "E_INPUT_OUT_REF",
                        format!("{step_id}.inputs.{inp_name}.from"),
                        format!("Step \"{prod_step_id}\" does not declare output \"{prod_out_name}\"."),
                    );
                    continue;
                };
                if let (Some(it), Some(pt)) = (
                    inp_obj.get("type").and_then(|v| v.as_str()),
                    prod_out.get("type").and_then(|v| v.as_str()),
                ) {
                    if !it.is_empty() && !pt.is_empty() && it != pt {
                        add(
                            "warning",
                            "W_INPUT_TYPE_MISMATCH",
                            format!("{step_id}.inputs.{inp_name}.type"),
                            format!("Input type \"{it}\" differs from producer \"{prod_step_id}.outputs.{prod_out_name}\" type \"{pt}\"."),
                        );
                    }
                }
                if let Some(&prod_idx) = step_index_map.get(prod_step_id) {
                    let is_req = inp_obj.get("required").and_then(|v| v.as_bool()) != Some(false);
                    if prod_idx > idx && is_req {
                        add(
                            "warning",
                            "W_INPUT_DOWNSTREAM",
                            format!("{step_id}.inputs.{inp_name}.from"),
                            format!(
                                "Required input references downstream step \"{prod_step_id}\" (#{} > #{}).",
                                prod_idx + 1,
                                idx + 1
                            ),
                        );
                    }
                }
            }
        }

        if let Some(with_map) = step_obj.get("with").and_then(|v| v.as_object()) {
            for (param_key, expr) in with_map {
                let expr_s = scalar_to_string(expr);
                let Some(caps) = step_out_ref_re.captures(&expr_s) else {
                    continue;
                };
                let prod_step_id = caps.get(1).unwrap().as_str();
                let prod_out_name = caps.get(2).unwrap().as_str();
                match step_map.get(prod_step_id) {
                    None => add(
                        "error",
                        "E_WITH_STEP_REF",
                        format!("{step_id}.with.{param_key}"),
                        format!("Referenced producer step \"{prod_step_id}\" does not exist."),
                    ),
                    Some(prod_step) => {
                        let has_out = prod_step
                            .get("outputs")
                            .and_then(|v| v.as_array())
                            .map(|arr| {
                                arr.iter().any(|o| {
                                    o.get("name").and_then(|n| n.as_str()) == Some(prod_out_name)
                                })
                            })
                            .unwrap_or(false);
                        if !has_out {
                            add(
                                "error",
                                "E_WITH_OUT_REF",
                                format!("{step_id}.with.{param_key}"),
                                format!("Step \"{prod_step_id}\" does not declare output \"{prod_out_name}\"."),
                            );
                        }
                    }
                }
            }
        }

        if step.pointer("/execution/mode").and_then(|v| v.as_str()) == Some("for_each") {
            if let Some(items_s) = step.pointer("/execution/items").and_then(|v| v.as_str()) {
                if let Some(caps) = foreach_out_ref_re.captures(items_s) {
                    let prod_step_id = caps.get(1).unwrap().as_str();
                    let prod_out_name = caps.get(2).unwrap().as_str();
                    match step_map.get(prod_step_id) {
                        None => add(
                            "error",
                            "E_FOREACH_STEP_REF",
                            format!("{step_id}.execution.items"),
                            format!("Referenced step \"{prod_step_id}\" does not exist."),
                        ),
                        Some(prod_step) => {
                            let has_out = prod_step
                                .get("outputs")
                                .and_then(|v| v.as_array())
                                .map(|arr| {
                                    arr.iter().any(|o| {
                                        o.get("name").and_then(|n| n.as_str())
                                            == Some(prod_out_name)
                                    })
                                })
                                .unwrap_or(false);
                            if !has_out {
                                add(
                                    "error",
                                    "E_FOREACH_OUT_REF",
                                    format!("{step_id}.execution.items"),
                                    format!("Step \"{prod_step_id}\" does not declare output \"{prod_out_name}\"."),
                                );
                            }
                        }
                    }
                }
            }
        }

        let transitions = step_obj.get("transitions").and_then(|v| v.as_object());
        let raw_on_pass = transitions.and_then(|t| t.get("on_pass"));
        let raw_on_fail = transitions.and_then(|t| t.get("on_fail"));

        let check_edge = |edge: &Value, edge_path: String, is_fail: bool,
                          add: &mut dyn FnMut(&str, &str, String, String),
                          graph_adj: &mut HashMap<String, HashSet<String>>,
                          injected_slots_by_step: &mut HashMap<String, HashSet<String>>,
                          can_reach_end: &mut bool| {
            let Some(edge_obj) = edge.as_object() else {
                add(
                    "error",
                    "E_EDGE_OBJECT",
                    edge_path,
                    "Transition edge must be an object.".to_string(),
                );
                return;
            };

            if !is_fail {
                if let Some(par_arr) = edge_obj.get("parallel").and_then(|v| v.as_array()) {
                    if par_arr.len() < 2 {
                        add(
                            "error",
                            "E_PARALLEL_MIN",
                            format!("{edge_path}.parallel"),
                            "Parallel fork must list at least 2 target steps.".to_string(),
                        );
                    }
                    let mut seen_targets = HashSet::new();
                    for (p_idx, p_val) in par_arr.iter().enumerate() {
                        let p_target = p_val.as_str().unwrap_or("");
                        if p_target == step_id {
                            add(
                                "error",
                                "E_PASS_SELF_LOOP",
                                format!("{edge_path}.parallel[{p_idx}]"),
                                format!("Step \"{step_id}\" cannot fork to itself."),
                            );
                        } else if terminal_states.contains(p_target) {
                            add(
                                "error",
                                "E_PARALLEL_TERMINAL",
                                format!("{edge_path}.parallel[{p_idx}]"),
                                format!("Parallel fork target \"{p_target}\" cannot be a terminal state."),
                            );
                        } else if !step_map.contains_key(p_target) {
                            add(
                                "error",
                                "E_EDGE_TARGET",
                                format!("{edge_path}.parallel[{p_idx}]"),
                                format!("Parallel target step \"{p_target}\" does not exist."),
                            );
                        } else if !seen_targets.insert(p_target.to_string()) {
                            add(
                                "warning",
                                "W_PARALLEL_DUP",
                                format!("{edge_path}.parallel[{p_idx}]"),
                                format!("Duplicate parallel target \"{p_target}\"."),
                            );
                        } else {
                            graph_adj
                                .entry(step_id.to_string())
                                .or_default()
                                .insert(p_target.to_string());
                        }
                    }
                    return;
                }
            }

            let Some(goto) = edge_obj.get("goto").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else {
                add(
                    "error",
                    "E_EDGE_GOTO",
                    format!("{edge_path}.goto"),
                    "Transition edge is missing required \"goto\".".to_string(),
                );
                return;
            };

            let is_terminal = terminal_states.contains(goto);
            let target_step = step_map.get(goto).copied();
            if goto == "END" {
                *can_reach_end = true;
            }
            if !is_terminal && target_step.is_some() {
                graph_adj
                    .entry(step_id.to_string())
                    .or_default()
                    .insert(goto.to_string());
            }
            if !is_terminal && target_step.is_none() {
                add(
                    "error",
                    "E_EDGE_TARGET",
                    format!("{edge_path}.goto"),
                    format!("Target step \"{goto}\" does not exist."),
                );
            }
            if !is_fail && goto == step_id {
                add(
                    "error",
                    "E_PASS_SELF_LOOP",
                    format!("{edge_path}.goto"),
                    format!("Step \"{step_id}\" cannot transition to itself on_pass (creates an unbounded loop)."),
                );
            }
            if is_fail && !is_terminal {
                let valid_max = edge
                    .pointer("/bounds/max")
                    .and_then(|v| v.as_f64())
                    .map(|m| m >= 1.0)
                    .unwrap_or(false);
                if !valid_max {
                    add(
                        "error",
                        "E_LOOP_UNBOUNDED",
                        format!("{edge_path}.bounds.max"),
                        format!("Loop edge \"{step_id} -> {goto}\" must specify bounds.max >= 1 to prevent infinite loops."),
                    );
                }
                let has_exh = edge
                    .pointer("/onExhausted/goto")
                    .and_then(|v| v.as_str())
                    .map(|s| !s.is_empty())
                    .unwrap_or(false);
                if !has_exh {
                    add(
                        "warning",
                        "W_LOOP_NO_EXHAUSTED",
                        format!("{edge_path}.onExhausted"),
                        format!("Loop edge \"{step_id} -> {goto}\" should define onExhausted.goto (e.g., HUMAN_ESCALATION or ABORT)."),
                    );
                }
            }

            if let (Some(min_n), Some(max_n)) = (
                edge.pointer("/bounds/min").and_then(|v| v.as_f64()),
                edge.pointer("/bounds/max").and_then(|v| v.as_f64()),
            ) {
                if min_n > max_n {
                    add(
                        "error",
                        "E_EDGE_BOUNDS_RANGE",
                        format!("{edge_path}.bounds"),
                        format!("bounds.min ({min_n}) cannot exceed bounds.max ({max_n})."),
                    );
                }
            }

            if let Some(esc) = edge_obj.get("escalate").and_then(|v| v.as_object()) {
                if is_terminal {
                    add(
                        "warning",
                        "W_TERMINAL_ESCALATE",
                        format!("{edge_path}.escalate"),
                        format!("Escalation has no effect on terminal transition \"{goto}\"."),
                    );
                }
                if let Some(eff) = esc.get("effort").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    if eff != "+1" && !allowed_esc_efforts.contains(eff) {
                        add(
                            "error",
                            "E_ESCALATE_EFFORT",
                            format!("{edge_path}.escalate.effort"),
                            format!(
                                "Invalid escalation effort \"{eff}\". Allowed: +1, {}.",
                                allowed_esc_efforts.iter().cloned().collect::<Vec<_>>().join(", ")
                            ),
                        );
                    }
                }
            }

            if let Some(ex_target) = edge
                .pointer("/onExhausted/goto")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
            {
                if ex_target == "END" {
                    *can_reach_end = true;
                }
                if !terminal_states.contains(ex_target) && !step_map.contains_key(ex_target) {
                    add(
                        "error",
                        "E_EXHAUSTED_TARGET",
                        format!("{edge_path}.onExhausted.goto"),
                        format!("onExhausted target \"{ex_target}\" does not exist."),
                    );
                } else if !terminal_states.contains(ex_target) {
                    graph_adj
                        .entry(step_id.to_string())
                        .or_default()
                        .insert(ex_target.to_string());
                }
            }

            if let Some(inj) = edge_obj.get("inject").and_then(|v| v.as_object()) {
                if is_terminal {
                    add(
                        "warning",
                        "W_TERMINAL_INJECT",
                        format!("{edge_path}.inject"),
                        format!("Inject block has no effect on terminal transition \"{goto}\"."),
                    );
                } else if let Some(t_step) = target_step {
                    let t_id = t_step.get("id").and_then(|v| v.as_str()).unwrap_or(goto);
                    let slots = injected_slots_by_step.entry(t_id.to_string()).or_default();
                    let target_inputs = t_step.get("inputs").and_then(|v| v.as_array());

                    for (slot_name, expr_raw) in inj {
                        slots.insert(slot_name.clone());
                        let expr = scalar_to_string(expr_raw);
                        let target_inp = target_inputs.and_then(|arr| {
                            arr.iter().find(|i| {
                                i.get("name").and_then(|n| n.as_str()) == Some(slot_name.as_str())
                            })
                        });
                        match target_inp {
                            None => add(
                                "error",
                                "E_INJECT_TARGET_MISSING",
                                format!("{edge_path}.inject.{slot_name}"),
                                format!("Target step \"{goto}\" has no input slot named \"{slot_name}\"."),
                            ),
                            Some(inp) => {
                                let is_req =
                                    inp.get("required").and_then(|v| v.as_bool()) != Some(false);
                                let has_from = inp
                                    .get("from")
                                    .and_then(|v| v.as_str())
                                    .map(|s| !s.is_empty())
                                    .unwrap_or(false);
                                let has_src = inp
                                    .get("source")
                                    .and_then(|v| v.as_str())
                                    .map(|s| !s.is_empty())
                                    .unwrap_or(false);
                                if is_req && !has_from && !has_src {
                                    add(
                                        "warning",
                                        "W_INJECT_SLOT_REQUIRED",
                                        format!("{edge_path}.inject.{slot_name}"),
                                        format!("Retry inject slot \"{goto}.inputs.{slot_name}\" should set \"required: false\"."),
                                    );
                                }
                            }
                        }

                        if let Some(caps) = local_out_ref_re.captures(&expr) {
                            let out_name = caps.get(1).unwrap().as_str();
                            let src_out = step_obj
                                .get("outputs")
                                .and_then(|v| v.as_array())
                                .and_then(|arr| {
                                    arr.iter().find(|o| {
                                        o.get("name").and_then(|n| n.as_str()) == Some(out_name)
                                    })
                                });
                            match src_out {
                                None => add(
                                    "error",
                                    "E_INJECT_SRC_OUTPUT",
                                    format!("{edge_path}.inject.{slot_name}"),
                                    format!("Inject expression \"{expr}\" references non-existent output \"{out_name}\" on step \"{step_id}\"."),
                                ),
                                Some(so) => {
                                    if let (Some(ti), Some(it), Some(st)) = (
                                        target_inp,
                                        target_inp.and_then(|t| t.get("type")).and_then(|v| v.as_str()),
                                        so.get("type").and_then(|v| v.as_str()),
                                    ) {
                                        let _ = ti;
                                        if !it.is_empty()
                                            && !st.is_empty()
                                            && expr == format!("outputs.{out_name}")
                                            && it != st
                                        {
                                            add(
                                                "warning",
                                                "W_INJECT_TYPE_MISMATCH",
                                                format!("{edge_path}.inject.{slot_name}"),
                                                format!("Injected output \"{step_id}.outputs.{out_name}\" ({st}) differs from target slot \"{goto}.inputs.{slot_name}\" ({it})."),
                                            );
                                        }
                                    }
                                }
                            }
                        } else if let Some(caps) = ver_ref_re.captures(&expr) {
                            let ver_id = caps.get(1).unwrap().as_str();
                            let has_ver = step_obj
                                .get("verification")
                                .and_then(|v| v.as_array())
                                .map(|arr| {
                                    arr.iter().any(|v| {
                                        v.get("id").and_then(|i| i.as_str()) == Some(ver_id)
                                    })
                                })
                                .unwrap_or(false);
                            if !has_ver {
                                add(
                                    "error",
                                    "E_INJECT_SRC_VER",
                                    format!("{edge_path}.inject.{slot_name}"),
                                    format!("Inject expression \"{expr}\" references non-existent verification gate \"{ver_id}\" on step \"{step_id}\"."),
                                );
                            }
                        }
                    }
                }
            }
        };

        let pass_edges = to_arr(raw_on_pass);
        let is_pass_arr = raw_on_pass.map(|v| v.is_array()).unwrap_or(false);
        for (i, e) in pass_edges.iter().enumerate() {
            let path = if is_pass_arr {
                format!("{step_id}.transitions.on_pass[{i}]")
            } else {
                format!("{step_id}.transitions.on_pass")
            };
            check_edge(
                e,
                path,
                false,
                &mut add,
                &mut graph_adj,
                &mut injected_slots_by_step,
                &mut can_reach_end,
            );
        }
        if pass_edges.len() > 1 {
            let unguarded = pass_edges.iter().any(|e| {
                let has_when = e
                    .get("when")
                    .and_then(|v| v.as_str())
                    .map(|s| !s.is_empty())
                    .unwrap_or(false);
                let is_def = e.get("default").and_then(|v| v.as_bool()) == Some(true);
                !has_when && !is_def
            });
            if unguarded {
                add(
                    "warning",
                    "W_PASS_BRANCH_UNGUARDED",
                    format!("{step_id}.transitions.on_pass"),
                    "Multiple on_pass branches should each declare \"when\" or \"default: true\".".to_string(),
                );
            }
        }

        let fail_edges = to_arr(raw_on_fail);
        let is_fail_arr = raw_on_fail.map(|v| v.is_array()).unwrap_or(false);
        for (i, e) in fail_edges.iter().enumerate() {
            let path = if is_fail_arr {
                format!("{step_id}.transitions.on_fail[{i}]")
            } else {
                format!("{step_id}.transitions.on_fail")
            };
            check_edge(
                e,
                path,
                true,
                &mut add,
                &mut graph_adj,
                &mut injected_slots_by_step,
                &mut can_reach_end,
            );
        }
        if fail_edges.len() > 1 {
            let unguarded = fail_edges.iter().any(|e| {
                let has_when = e
                    .get("when")
                    .and_then(|v| v.as_str())
                    .map(|s| !s.is_empty())
                    .unwrap_or(false);
                let is_def = e.get("default").and_then(|v| v.as_bool()) == Some(true);
                !has_when && !is_def
            });
            if unguarded {
                add(
                    "warning",
                    "W_FAIL_BRANCH_UNGUARDED",
                    format!("{step_id}.transitions.on_fail"),
                    "Multiple on_fail branches should each declare \"when\" or \"default: true\".".to_string(),
                );
            }
        }
    }

    // Reachability & orphan slots
    let mut visited: HashSet<String> = HashSet::new();
    let mut queue: VecDeque<String> = VecDeque::new();
    for (i, s) in steps.iter().enumerate() {
        let Some(sid) = s.get("id").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) else {
            continue;
        };
        let t_type = s.pointer("/trigger/type").and_then(|v| v.as_str()).unwrap_or("");
        if (i == 0 || matches!(t_type, "manual" | "webhook" | "schedule"))
            && visited.insert(sid.to_string())
        {
            queue.push_back(sid.to_string());
        }
    }
    while let Some(cur) = queue.pop_front() {
        if let Some(neighbors) = graph_adj.get(&cur) {
            for n in neighbors {
                if visited.insert(n.clone()) {
                    queue.push_back(n.clone());
                }
            }
        }
    }

    for step in steps {
        let Some(sid) = step.get("id").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) else {
            continue;
        };
        if !visited.contains(sid) {
            add(
                "warning",
                "W_STEP_UNREACHABLE",
                sid.to_string(),
                format!("Step \"{sid}\" is unreachable from any entry step."),
            );
        }
        let active_injects = injected_slots_by_step.get(sid);
        if let Some(inputs) = step.get("inputs").and_then(|v| v.as_array()) {
            for inp in inputs {
                let Some(inp_name) = inp.get("name").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else {
                    continue;
                };
                let is_opt = inp.get("required").and_then(|v| v.as_bool()) == Some(false);
                let has_from = inp.get("from").and_then(|v| v.as_str()).map(|s| !s.is_empty()).unwrap_or(false);
                let has_src = inp.get("source").and_then(|v| v.as_str()).map(|s| !s.is_empty()).unwrap_or(false);
                let injected = active_injects.map(|s| s.contains(inp_name)).unwrap_or(false);
                if is_opt && !has_from && !has_src && !injected {
                    add(
                        "warning",
                        "W_ORPHAN_INJECT_SLOT",
                        format!("{sid}.inputs.{inp_name}"),
                        format!("Optional input \"{inp_name}\" has no source/from and is not injected by any on_fail loop."),
                    );
                }
            }
        }
    }

    if !can_reach_end {
        add(
            "warning",
            "W_NO_END_TRANSITION",
            "steps".to_string(),
            "No step transitions to terminal state \"END\".".to_string(),
        );
    }

    diagnostics
}

fn validate_step_artifacts_and_transitions_first_pass(
    step_id: &str,
    step_obj: &Map<String, Value>,
    is_dashboard_mode: bool,
    declared_vars: &HashSet<String>,
    allowed_ver_types: &HashSet<&str>,
    ext_re: &Regex,
    add: &mut dyn FnMut(&str, &str, String, String),
) {
    if let Some(inputs) = step_obj.get("inputs").and_then(|v| v.as_array()) {
        let mut input_names = HashSet::new();
        for (i_idx, inp) in inputs.iter().enumerate() {
            let name = inp.get("name").and_then(|v| v.as_str()).unwrap_or("");
            if name.is_empty() {
                add(
                    "error",
                    "E_INPUT_NAME",
                    format!("{step_id}.inputs[{i_idx}]"),
                    "Input artifact is missing required \"name\".".to_string(),
                );
                continue;
            }
            if name.contains('/') || name.contains('\\') {
                add(
                    "error",
                    "E_INPUT_PATH_IN_NAME",
                    format!("{step_id}.inputs.{name}"),
                    format!("Input \"{name}\" must be a filename without \"/\" (put folder paths or {{var}} directories in \"dir\", \"path\", or \"workspace.dir\")."),
                );
            }
            if !ext_re.is_match(name) {
                add(
                    "error",
                    "E_INPUT_EXT",
                    format!("{step_id}.inputs.{name}"),
                    format!("Input \"{name}\" must include a file extension (e.g. .md, .json, .diff)."),
                );
            }
            if !input_names.insert(name.to_string()) {
                add(
                    "error",
                    "E_INPUT_DUPLICATE",
                    format!("{step_id}.inputs.{name}"),
                    format!("Duplicate input name \"{name}\" in step \"{step_id}\"."),
                );
            }
            let mut seen_inp_vars = HashSet::new();
            for (f_key, f_val) in [
                ("name", Some(name)),
                ("dir", inp.get("dir").and_then(|v| v.as_str())),
                ("path", inp.get("path").and_then(|v| v.as_str())),
            ] {
                let Some(val_s) = f_val.filter(|s| !s.is_empty()) else {
                    continue;
                };
                let is_fe_step = step_obj
                    .get("execution")
                    .and_then(|e| e.get("mode"))
                    .and_then(|v| v.as_str())
                    == Some("for_each");
                for vn in extract_single_brace_vars(val_s) {
                    if is_fe_step && crate::engine::edges::is_item_placeholder_token(&vn) {
                        continue;
                    }
                    if !declared_vars.contains(&vn) && seen_inp_vars.insert(vn.clone()) {
                        let p = if f_key == "name" {
                            format!("{step_id}.inputs.{name}")
                        } else {
                            format!("{step_id}.inputs.{name}.{f_key}")
                        };
                        add(
                            "warning",
                            "W_UNDECLARED_VAR",
                            p,
                            format!("Undeclared variable {{{vn}}} in \"{val_s}\" (step \"{step_id}\")."),
                        );
                    }
                }
            }
        }
    }

    if let Some(ver) = step_obj.get("verification").and_then(|v| v.as_array()) {
        let mut ver_ids = HashSet::new();
        for (v_idx, v) in ver.iter().enumerate() {
            let v_path = format!("{step_id}.verification[{v_idx}]");
            let Some(v_obj) = v.as_object() else {
                add(
                    "error",
                    "E_VERIFICATION_OBJECT",
                    v_path,
                    "Verification gate must be an object.".to_string(),
                );
                continue;
            };
            let vid = v_obj.get("id").and_then(|x| x.as_str()).unwrap_or("");
            if vid.is_empty() {
                add(
                    "error",
                    "E_VERIFICATION_ID",
                    format!("{v_path}.id"),
                    "Verification gate is missing required \"id\".".to_string(),
                );
            } else if !ver_ids.insert(vid.to_string()) {
                add(
                    "error",
                    "E_VERIFICATION_DUPLICATE",
                    format!("{step_id}.verification.{vid}"),
                    format!("Duplicate verification ID \"{vid}\"."),
                );
            }

            let vtype = v_obj.get("type").and_then(|x| x.as_str()).unwrap_or("");
            if !allowed_ver_types.contains(vtype) {
                add(
                    "error",
                    "E_VERIFICATION_TYPE",
                    format!("{v_path}.type"),
                    format!("Invalid verification type \"{vtype}\". Allowed: deterministic, judge, human."),
                );
            } else if vtype == "deterministic" {
                let has_cmd = v_obj.get("command").and_then(|x| x.as_str()).map(|s| !s.is_empty()).unwrap_or(false);
                let has_rule = v_obj.get("rule").and_then(|x| x.as_str()).map(|s| !s.is_empty()).unwrap_or(false);
                if !has_cmd && !has_rule {
                    add(
                        "error",
                        "E_VERIFICATION_DET",
                        v_path,
                        "Deterministic verification must declare \"command\" or \"rule\".".to_string(),
                    );
                }
            } else if vtype == "judge" {
                if is_dashboard_mode {
                    add(
                        "error",
                        "E_DASHBOARD_JUDGE",
                        v_path,
                        "AI Review (judge) gate is not supported in Dashboard mode.".to_string(),
                    );
                } else {
                    let has_rub = v_obj.get("rubric").and_then(|x| x.as_str()).map(|s| !s.is_empty()).unwrap_or(false);
                    let has_rule = v_obj.get("rule").and_then(|x| x.as_str()).map(|s| !s.is_empty()).unwrap_or(false);
                    if !has_rub && !has_rule {
                        add(
                            "error",
                            "E_VERIFICATION_JUDGE",
                            v_path,
                            "Judge verification must declare \"rubric\" or \"rule\".".to_string(),
                        );
                    }
                }
            } else if vtype == "human" {
                let has_msg = v_obj.get("message").and_then(|x| x.as_str()).map(|s| !s.is_empty()).unwrap_or(false);
                let has_prompt = v_obj.get("prompt").and_then(|x| x.as_str()).map(|s| !s.is_empty()).unwrap_or(false);
                if !has_msg && !has_prompt {
                    add(
                        "warning",
                        "W_VERIFICATION_HUMAN",
                        v_path,
                        "Human verification should declare a \"message\" prompt.".to_string(),
                    );
                }
            }
        }
    }

    if let Some(outputs) = step_obj.get("outputs").and_then(|v| v.as_array()) {
        let mut out_names = HashSet::new();
        for (o_idx, out) in outputs.iter().enumerate() {
            let name = out.get("name").and_then(|v| v.as_str()).unwrap_or("");
            if name.is_empty() {
                add(
                    "error",
                    "E_OUTPUT_NAME",
                    format!("{step_id}.outputs[{o_idx}]"),
                    "Output artifact is missing required \"name\".".to_string(),
                );
                continue;
            }
            if name.contains('/') || name.contains('\\') {
                add(
                    "error",
                    "E_OUTPUT_PATH_IN_NAME",
                    format!("{step_id}.outputs.{name}"),
                    format!("Output \"{name}\" must be a filename without \"/\" (put folder paths or {{var}} directories in \"dir\", \"path\", or \"workspace.dir\")."),
                );
            }
            if !ext_re.is_match(name) {
                add(
                    "error",
                    "E_OUTPUT_EXT",
                    format!("{step_id}.outputs.{name}"),
                    format!("Output \"{name}\" must include a file extension (e.g. .md, .json, .diff)."),
                );
            }
            if !out_names.insert(name.to_string()) {
                add(
                    "error",
                    "E_OUTPUT_DUPLICATE",
                    format!("{step_id}.outputs.{name}"),
                    format!("Duplicate output name \"{name}\" in step \"{step_id}\"."),
                );
            }
            let mut seen_out_vars = HashSet::new();
            for (f_key, f_val) in [
                ("name", Some(name)),
                ("dir", out.get("dir").and_then(|v| v.as_str())),
                ("path", out.get("path").and_then(|v| v.as_str())),
            ] {
                let Some(val_s) = f_val.filter(|s| !s.is_empty()) else {
                    continue;
                };
                let is_fe_step = step_obj
                    .get("execution")
                    .and_then(|e| e.get("mode"))
                    .and_then(|v| v.as_str())
                    == Some("for_each");
                for vn in extract_single_brace_vars(val_s) {
                    if is_fe_step && crate::engine::edges::is_item_placeholder_token(&vn) {
                        continue;
                    }
                    if !declared_vars.contains(&vn) && seen_out_vars.insert(vn.clone()) {
                        let p = if f_key == "name" {
                            format!("{step_id}.outputs.{name}")
                        } else {
                            format!("{step_id}.outputs.{name}.{f_key}")
                        };
                        add(
                            "warning",
                            "W_UNDECLARED_VAR",
                            p,
                            format!("Undeclared variable {{{vn}}} in \"{val_s}\" (step \"{step_id}\")."),
                        );
                    }
                }
            }
            if let Some(mb) = out.get("minBytes") {
                if mb.as_i64().map(|n| n < 0).unwrap_or(true) {
                    add(
                        "error",
                        "E_OUTPUT_CONTRACT",
                        format!("{step_id}.outputs.{name}.minBytes"),
                        "Output minBytes must be an integer >= 0.".to_string(),
                    );
                }
            }
            let o_min = out.get("minItems").and_then(|v| v.as_i64());
            let o_max = out.get("maxItems").and_then(|v| v.as_i64());
            if let Some(v) = out.get("minItems") {
                if v.as_i64().map(|n| n < 0).unwrap_or(true) {
                    add(
                        "error",
                        "E_OUTPUT_CONTRACT",
                        format!("{step_id}.outputs.{name}.minItems"),
                        "Output minItems must be an integer >= 0.".to_string(),
                    );
                }
            }
            if let Some(v) = out.get("maxItems") {
                if v.as_i64().map(|n| n < 1).unwrap_or(true) {
                    add(
                        "error",
                        "E_OUTPUT_CONTRACT",
                        format!("{step_id}.outputs.{name}.maxItems"),
                        "Output maxItems must be an integer >= 1.".to_string(),
                    );
                }
            }
            if let (Some(mn), Some(mx)) = (o_min, o_max) {
                if mn > mx {
                    add(
                        "error",
                        "E_OUTPUT_CONTRACT",
                        format!("{step_id}.outputs.{name}"),
                        format!("Output minItems ({mn}) cannot exceed maxItems ({mx})."),
                    );
                }
            }
        }
    }

    let has_on_pass = step_obj
        .get("transitions")
        .and_then(|t| t.get("on_pass"))
        .map(|v| !v.is_null())
        .unwrap_or(false);
    if !has_on_pass {
        add(
            "error",
            "E_ON_PASS_MISSING",
            format!("{step_id}.transitions.on_pass"),
            "Step must define transitions.on_pass.".to_string(),
        );
    }
}

// ---------------------------------------------------------------------------
// File Helpers: Atomic Write, Folder Scan, Workflow Discovery
// ---------------------------------------------------------------------------

pub fn atomic_write(target: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create directory {}: {e}", parent.display()))?;
        }
    }
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id();
    let file_name = target
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("awf");
    let tmp = target.with_file_name(format!(".{file_name}.{pid}.{nanos}.tmp"));
    std::fs::write(&tmp, content)
        .map_err(|e| format!("Failed writing temp file {}: {e}", tmp.display()))?;
    if let Err(e) = std::fs::rename(&tmp, target) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("Failed renaming temp file {}: {e}", target.display()));
    }
    Ok(())
}

pub fn expand_user_path(raw: &str) -> PathBuf {
    let s = raw.trim();
    if s.is_empty() {
        return PathBuf::new();
    }
    if s == "~" {
        return home_dir();
    }
    if let Some(rest) = s.strip_prefix("~/").or_else(|| s.strip_prefix("~\\")) {
        return home_dir().join(rest);
    }
    PathBuf::from(s)
}

pub fn home_dir() -> PathBuf {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn is_yaml_filename(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".yaml") || lower.ends_with(".yml")
}

pub fn list_yaml_files_in_dir(dir: &Path) -> Vec<PathBuf> {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files: Vec<PathBuf> = rd
        .filter_map(|e| e.ok())
        .filter(|e| {
            e.file_type().map(|ft| ft.is_file()).unwrap_or(false)
                && e.file_name()
                    .to_str()
                    .map(is_yaml_filename)
                    .unwrap_or(false)
        })
        .map(|e| e.path())
        .collect();
    files.sort();
    files
}

pub fn scan_workflow_dir(dir: &Path) -> ScanDirResult {
    let resolved = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    let mut folder = resolved.clone();
    let mut files = list_yaml_files_in_dir(&folder);

    if files.is_empty() {
        let sub = resolved.join(".agenticWorkflows");
        if sub.is_dir() {
            let sub_files = list_yaml_files_in_dir(&sub);
            if !sub_files.is_empty() || folder == resolved {
                folder = sub;
                files = sub_files;
            }
        }
    }

    let entries = files
        .into_iter()
        .map(|p| ScannedFileEntry {
            name: p
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or_default()
                .to_string(),
            path: p.to_string_lossy().to_string(),
        })
        .collect();

    ScanDirResult {
        folder: folder.to_string_lossy().to_string(),
        files: entries,
    }
}

pub fn slugify_workflow_id(raw: &str) -> String {
    let trimmed = raw.trim().to_ascii_lowercase();
    let re = Regex::new(r"[^a-z0-9_-]+").unwrap();
    let replaced = re.replace_all(&trimmed, "-");
    let cleaned = replaced.trim_matches('-');
    if cleaned.is_empty() {
        "workflow".to_string()
    } else {
        cleaned.to_string()
    }
}

pub fn strip_yaml_ext_and_ver(file_name: &str) -> String {
    let re = Regex::new(r"(?i)\.v\d+\.\d+\.ya?ml$|\.ya?ml$").unwrap();
    re.replace(file_name, "").to_string()
}

pub fn discover_workflows(cwd: &Path) -> DiscoverWorkflowsResult {
    let resolved_cwd = std::fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    let folder = resolved_cwd.join(".agenticWorkflows");

    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut candidates: Vec<PathBuf> = Vec::new();
    let mut push_unique = |p: PathBuf| {
        let abs = std::fs::canonicalize(&p).unwrap_or(p);
        if seen.insert(abs.clone()) {
            candidates.push(abs);
        }
    };

    for p in list_yaml_files_in_dir(&folder) {
        push_unique(p);
    }
    for p in list_yaml_files_in_dir(&resolved_cwd.join("local-workflows")) {
        push_unique(p);
    }
    let ex = resolved_cwd.join("examples").join("workflow.yaml");
    if ex.is_file() {
        push_unique(ex);
    }

    let mut entries = Vec::new();
    for file_path in candidates {
        let Ok(raw) = std::fs::read_to_string(&file_path) else {
            continue;
        };
        let Ok(parsed) = parse_yaml_to_json(&raw) else {
            continue;
        };
        let Some(rec) = parsed.as_object() else {
            continue;
        };
        if let Some(kind) = rec.get("kind").and_then(|v| v.as_str()) {
            if !kind.is_empty() && kind != "AgenticWorkflow" {
                continue;
            }
        }
        if !rec.get("steps").map(|s| s.is_array()).unwrap_or(false) {
            continue;
        }

        let doc = normalize_workflow_doc(parsed, Some(&resolved_cwd));
        let file_name = file_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or_default()
            .to_string();
        let stem = strip_yaml_ext_and_ver(&file_name);
        let id = doc
            .pointer("/metadata/id")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| stem.clone());
        let name = doc
            .pointer("/metadata/name")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| id.clone());
        let steps_arr = doc.get("steps").and_then(|v| v.as_array());
        let trigger_type = steps_arr
            .and_then(|arr| {
                arr.iter()
                    .find(|s| {
                        s.pointer("/trigger/type")
                            .and_then(|t| t.as_str())
                            .map(|t| matches!(t, "manual" | "schedule" | "webhook"))
                            .unwrap_or(false)
                    })
                    .or_else(|| arr.first())
            })
            .and_then(|s| s.pointer("/trigger/type"))
            .and_then(|v| v.as_str())
            .unwrap_or("manual")
            .to_string();
        let step_count = steps_arr.map(|a| a.len()).unwrap_or(0);

        entries.push(DiscoveredWorkflowEntry {
            summary: WorkflowSummary {
                id,
                name,
                file_path: file_path.to_string_lossy().to_string(),
                file_name,
                trigger_type,
                step_count,
            },
            doc,
            yaml: raw,
        });
    }

    let files = entries.iter().map(|e| e.summary.clone()).collect();
    DiscoverWorkflowsResult {
        cwd: resolved_cwd.to_string_lossy().to_string(),
        folder: folder.to_string_lossy().to_string(),
        files,
        entries,
    }
}
