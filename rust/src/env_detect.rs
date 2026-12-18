use crate::engine::edges::find_cli_on_path;
use crate::engine::expr::{dedupe_strings, strip_ansi};
use crate::spec::{load_runtime_registry, read_default_spec_version};
use crate::yaml_doc::home_dir;
use chrono::Utc;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KiroModelsOutput {
    pub models: Vec<String>,
    pub default_model: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub efforts: Vec<String>,
}

pub fn parse_kiro_list_models_output(raw_output: &str) -> KiroModelsOutput {
    let clean = strip_ansi(raw_output).replace('\r', "\n");
    let trimmed = clean.trim();
    if trimmed.is_empty() {
        return KiroModelsOutput::default();
    }

    if trimmed.starts_with('[') || trimmed.starts_with('{') {
        if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
            let list_opt = parsed
                .as_array()
                .or_else(|| parsed.get("models").and_then(|v| v.as_array()))
                .or_else(|| parsed.get("data").and_then(|v| v.as_array()));
            if let Some(list) = list_opt {
                let mut models = Vec::new();
                let mut default_model: Option<String> = None;
                for item in list {
                    if let Some(s) = item.as_str().map(|x| x.trim()).filter(|x| !x.is_empty()) {
                        models.push(s.to_string());
                    } else if let Some(obj) = item.as_object() {
                        let id = ["id", "model", "name", "slug"]
                            .iter()
                            .filter_map(|k| obj.get(*k).and_then(|v| v.as_str()))
                            .map(|s| s.trim())
                            .find(|s| !s.is_empty());
                        if let Some(id_s) = id {
                            models.push(id_s.to_string());
                            let is_def = ["isDefault", "default", "current"].iter().any(|k| {
                                obj.get(*k)
                                    .map(|v| v.as_bool() == Some(true) || (v.is_string() && !v.as_str().unwrap().is_empty()))
                                    .unwrap_or(false)
                            });
                            if is_def && default_model.is_none() {
                                default_model = Some(id_s.to_string());
                            }
                        }
                    }
                }
                return KiroModelsOutput {
                    models: dedupe_strings(models),
                    default_model,
                    efforts: Vec::new(),
                };
            }
        }
    }

    let non_model_tokens: HashSet<&str> = [
        "available", "model", "models", "name", "id", "credits", "description", "default",
        "current", "error", "warning", "note", "tip", "usage", "none",
    ]
    .into_iter()
    .collect();

    let divider_re = Regex::new(r"^[-=─━_*•.\s]+$").unwrap();
    let spinner_re = Regex::new(r"^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]").unwrap();
    let header_re =
        Regex::new(r"(?i)^(available\s+models|fetching|loading|usage:|error:|warning:|note:|tip:)")
            .unwrap();
    let def_paren_re = Regex::new(r"(?i)\(\s*(default|current)\s*\)").unwrap();
    let def_brack_re = Regex::new(r"(?i)\[\s*(default|current)\s*\]").unwrap();
    let star_re = Regex::new(r"^[*✓✔▸❯>]\s+").unwrap();
    let lead_bullet_re = Regex::new(r"^(?:[*•\-–—>▸❯✓✔|│]\s*|\d+\.\s+)+").unwrap();
    let tok_re = Regex::new(r"(?i)^([a-z0-9][a-z0-9._:/-]*)(?:\s|[|│,]|$)").unwrap();
    let mult_re = Regex::new(r"(?i)^\d+(\.\d+)?x?$").unwrap();

    let mut models = Vec::new();
    let mut default_model: Option<String> = None;

    for raw_line in trimmed.split('\n') {
        let line = raw_line.trim();
        if line.is_empty()
            || divider_re.is_match(line)
            || spinner_re.is_match(line)
            || header_re.is_match(line)
            || line.ends_with(':')
        {
            continue;
        }
        let is_default =
            star_re.is_match(line) || def_paren_re.is_match(line) || def_brack_re.is_match(line);
        let stripped = lead_bullet_re.replace(line, "").trim().to_string();
        if stripped.is_empty() {
            continue;
        }
        let Some(caps) = tok_re.captures(&stripped) else {
            continue;
        };
        let candidate = caps.get(1).unwrap().as_str().trim();
        if candidate.is_empty()
            || non_model_tokens.contains(candidate.to_ascii_lowercase().as_str())
            || mult_re.is_match(candidate)
        {
            continue;
        }
        models.push(candidate.to_string());
        if is_default && default_model.is_none() {
            default_model = Some(candidate.to_string());
        }
    }

    KiroModelsOutput {
        models: dedupe_strings(models),
        default_model,
        efforts: Vec::new(),
    }
}

pub fn parse_frontmatter(md_text: &str) -> HashMap<String, String> {
    let mut result = HashMap::new();
    let re = Regex::new(r"^---\r?\n([\s\S]*?)\r?\n---").unwrap();
    let Some(caps) = re.captures(md_text) else {
        return result;
    };
    let kv_re = Regex::new(r"^\s*([a-zA-Z0-9_-]+)\s*:\s*(.+?)\s*$").unwrap();
    for line in caps.get(1).unwrap().as_str().split('\n') {
        let line_clean = line.trim_end_matches('\r');
        if let Some(kv) = kv_re.captures(line_clean) {
            let mut val = kv.get(2).unwrap().as_str().trim().to_string();
            if val.len() >= 2
                && ((val.starts_with('"') && val.ends_with('"'))
                    || (val.starts_with('\'') && val.ends_with('\'')))
            {
                val = val[1..val.len() - 1].to_string();
            }
            result.insert(kv.get(1).unwrap().as_str().to_string(), val);
        }
    }
    result
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct AgentFileMeta {
    pub name: Option<String>,
    pub description: Option<String>,
    pub model: Option<String>,
}

pub fn parse_agent_file_meta(content: &str, filename: &str) -> AgentFileMeta {
    let lower = filename.to_ascii_lowercase();
    let readme_re = Regex::new(r"(?i)^readme\.(md|ya?ml|json|toml|txt)$").unwrap();
    if lower.is_empty() || readme_re.is_match(&lower) {
        return AgentFileMeta::default();
    }
    let stem_re = Regex::new(r"(?i)\.(md|ya?ml|json|toml)$").unwrap();
    let stem = stem_re.replace(filename, "").trim().to_string();
    let mut parsed_name = String::new();
    let mut parsed_desc = String::new();
    let mut parsed_model = String::new();

    if lower.ends_with(".json") {
        if let Ok(data) = serde_json::from_str::<Value>(content) {
            if let Some(s) = data.get("name").and_then(|v| v.as_str()).map(|s| s.trim()) {
                parsed_name = s.to_string();
            }
            if let Some(s) = data.get("description").and_then(|v| v.as_str()).map(|s| s.trim()) {
                parsed_desc = s.to_string();
            }
            if let Some(s) = data.get("model").and_then(|v| v.as_str()).map(|s| s.trim()) {
                parsed_model = s.to_string();
            }
        }
    } else if lower.ends_with(".md") {
        let fm = parse_frontmatter(content);
        if let Some(s) = fm.get("name").map(|s| s.trim()) {
            parsed_name = s.to_string();
        }
        if let Some(s) = fm.get("description").map(|s| s.trim()) {
            parsed_desc = s.to_string();
        }
        if let Some(s) = fm.get("model").map(|s| s.trim()) {
            parsed_model = s.to_string();
        }
    } else if lower.ends_with(".yaml") || lower.ends_with(".yml") || lower.ends_with(".toml") {
        let name_re = Regex::new(r#"(?m)^\s*name\s*[:=]\s*["']?([^"'\r\n#]+)["']?"#).unwrap();
        let desc_re =
            Regex::new(r#"(?m)^\s*description\s*[:=]\s*["']?([^"'\r\n#]+)["']?"#).unwrap();
        let model_re = Regex::new(r#"(?m)^\s*model\s*[:=]\s*["']?([^"'\r\n#]+)["']?"#).unwrap();
        if let Some(c) = name_re.captures(content) {
            parsed_name = c.get(1).unwrap().as_str().trim().to_string();
        }
        if let Some(c) = desc_re.captures(content) {
            parsed_desc = c.get(1).unwrap().as_str().trim().to_string();
        }
        if let Some(c) = model_re.captures(content) {
            parsed_model = c.get(1).unwrap().as_str().trim().to_string();
        }
    } else {
        return AgentFileMeta::default();
    }

    let final_name = if !parsed_name.is_empty() {
        Some(parsed_name)
    } else if !stem.is_empty() {
        Some(stem)
    } else {
        None
    };
    if final_name
        .as_deref()
        .map(|s| s.to_ascii_lowercase() == "readme")
        .unwrap_or(false)
    {
        return AgentFileMeta::default();
    }

    AgentFileMeta {
        name: final_name,
        description: if parsed_desc.is_empty() {
            None
        } else {
            Some(parsed_desc)
        },
        model: if parsed_model.is_empty() {
            None
        } else {
            Some(parsed_model)
        },
    }
}

pub fn clean_workspace_var_name(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches(|c| c == '{' || c == '}');
    let re = Regex::new(r"[^a-zA-Z0-9_]+").unwrap();
    re.replace_all(trimmed, "_").trim_matches('_').to_string()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceListAcc {
    pub assignees: Vec<String>,
    pub variables: Vec<String>,
    pub variable_options: HashMap<String, Vec<String>>,
}

pub fn parse_workspace_list_file(
    raw_text: &str,
    file_path_or_ext: &str,
    kind: &str,
    acc: &mut WorkspaceListAcc,
) -> bool {
    if raw_text.trim().is_empty() {
        return false;
    }
    let is_json = file_path_or_ext.to_ascii_lowercase().ends_with(".json");

    let add_var = |raw_name: &str, raw_opts: Option<&Value>, acc: &mut WorkspaceListAcc| {
        let k = clean_workspace_var_name(raw_name);
        if k.is_empty() {
            return;
        }
        acc.variables.push(k.clone());
        if let Some(ro) = raw_opts {
            let list: Vec<String> = match ro {
                Value::Array(arr) => arr
                    .iter()
                    .filter_map(|v| match v {
                        Value::String(s) => Some(s.clone()),
                        other if !other.is_null() => Some(other.to_string()),
                        _ => None,
                    })
                    .collect(),
                Value::String(s) => s.split(',').map(String::from).collect(),
                _ => Vec::new(),
            };
            let cleaned = dedupe_strings(list);
            if !cleaned.is_empty() {
                let mut combined = acc.variable_options.get(&k).cloned().unwrap_or_default();
                combined.extend(cleaned);
                acc.variable_options.insert(k, dedupe_strings(combined));
            }
        }
    };

    let merge_var_map = |map: &Map<String, Value>, acc: &mut WorkspaceListAcc| {
        for (k, v) in map {
            add_var(k, Some(v), acc);
        }
    };

    if kind == "config" {
        let Ok(Value::Object(data)) = serde_json::from_str::<Value>(raw_text) else {
            return false;
        };
        let mut touched = false;
        if let Some(arr) = data.get("assignees").and_then(|v| v.as_array()) {
            for a in arr {
                if let Some(s) = a.as_str().map(|x| x.trim()).filter(|x| !x.is_empty()) {
                    acc.assignees.push(s.to_string());
                }
            }
            touched = true;
        }
        match data.get("variables") {
            Some(Value::Array(arr)) => {
                for v in arr {
                    if let Some(s) = v.as_str() {
                        add_var(s, None, acc);
                    }
                }
                touched = true;
            }
            Some(Value::Object(m)) => {
                merge_var_map(m, acc);
                touched = true;
            }
            _ => {}
        }
        for key in ["variableOptions", "variable_options"] {
            if let Some(Value::Object(m)) = data.get(key) {
                merge_var_map(m, acc);
                touched = true;
            }
        }
        return touched;
    }

    if kind == "assignees" {
        if is_json {
            let Ok(data) = serde_json::from_str::<Value>(raw_text) else {
                return false;
            };
            let list = data
                .as_array()
                .or_else(|| data.get("assignees").and_then(|v| v.as_array()));
            let Some(arr) = list else {
                return false;
            };
            for a in arr {
                if let Some(s) = a.as_str().map(|x| x.trim()).filter(|x| !x.is_empty()) {
                    acc.assignees.push(s.to_string());
                }
            }
            return true;
        }
        let comment_re = Regex::new(r"#.*$").unwrap();
        let mut found = false;
        for raw_line in raw_text.split('\n') {
            let clean = comment_re.replace(raw_line, "").trim().to_string();
            if clean.is_empty() {
                continue;
            }
            for part in clean.split(',') {
                let s = part.trim();
                if !s.is_empty() {
                    acc.assignees.push(s.to_string());
                    found = true;
                }
            }
        }
        return found;
    }

    if kind == "variables" {
        if is_json {
            let Ok(data) = serde_json::from_str::<Value>(raw_text) else {
                return false;
            };
            if let Some(arr) = data.as_array() {
                for v in arr {
                    if let Some(s) = v.as_str() {
                        add_var(s, None, acc);
                    }
                }
                return true;
            }
            if let Some(obj) = data.as_object() {
                let has_explicit = obj.get("variables").map(|v| v.is_array()).unwrap_or(false)
                    || obj.contains_key("variableOptions")
                    || obj.contains_key("variable_options");
                if has_explicit {
                    if let Some(arr) = obj.get("variables").and_then(|v| v.as_array()) {
                        for v in arr {
                            if let Some(s) = v.as_str() {
                                add_var(s, None, acc);
                            }
                        }
                    }
                    if let Some(m) = obj.get("variableOptions").and_then(|v| v.as_object()) {
                        merge_var_map(m, acc);
                    }
                    if let Some(m) = obj.get("variable_options").and_then(|v| v.as_object()) {
                        merge_var_map(m, acc);
                    }
                } else {
                    merge_var_map(obj, acc);
                }
                return true;
            }
            return false;
        }
        let comment_re = Regex::new(r"#.*$").unwrap();
        let kv_re = Regex::new(r"^([a-zA-Z0-9_{}]+)\s*[:=]\s*(.+)$").unwrap();
        let mut found = false;
        for raw_line in raw_text.split('\n') {
            let clean = comment_re.replace(raw_line, "").trim().to_string();
            if clean.is_empty() {
                continue;
            }
            if let Some(kv) = kv_re.captures(&clean) {
                let k = kv.get(1).unwrap().as_str();
                let v = Value::String(kv.get(2).unwrap().as_str().to_string());
                add_var(k, Some(&v), acc);
                found = true;
            } else {
                for part in clean.split(',') {
                    if !part.trim().is_empty() {
                        add_var(part.trim(), None, acc);
                        found = true;
                    }
                }
            }
        }
        return found;
    }

    false
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceListsResult {
    pub project_dir: String,
    pub assignees: Vec<String>,
    pub variables: Vec<String>,
    pub variable_options: HashMap<String, Vec<String>>,
    pub sources: Vec<String>,
}

fn project_dir_variants(project_dir: Option<&Path>) -> Vec<PathBuf> {
    let raw = match project_dir {
        Some(p) => std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf()),
        None => std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
    };
    let base = raw.file_name().and_then(|s| s.to_str()).unwrap_or("");
    if base == ".agenticWorkflows" || base == "local-workflows" {
        if let Some(parent) = raw.parent() {
            return vec![parent.to_path_buf(), raw];
        }
    }
    vec![raw]
}

pub fn scan_workspace_lists(project_dir: Option<&Path>, home: Option<&Path>) -> WorkspaceListsResult {
    let variants = project_dir_variants(project_dir);
    let root_dir = &variants[0];
    let home_buf = home.map(PathBuf::from).unwrap_or_else(home_dir);

    let mut acc = WorkspaceListAcc::default();
    let mut sources = Vec::new();
    let mut ingest = |p: PathBuf, kind: &str| {
        if let Ok(text) = std::fs::read_to_string(&p) {
            if parse_workspace_list_file(&text, &p.to_string_lossy(), kind, &mut acc) {
                sources.push(p.to_string_lossy().to_string());
            }
        }
    };

    ingest(root_dir.join("agenticworkflow.config.json"), "config");
    ingest(root_dir.join(".agenticWorkflows").join("config.json"), "config");
    ingest(root_dir.join(".agenticWorkflows").join("assignees.json"), "assignees");
    ingest(root_dir.join(".agenticWorkflows").join("assignees.txt"), "assignees");
    ingest(root_dir.join(".agenticWorkflows").join("variables.json"), "variables");
    ingest(root_dir.join(".agenticWorkflows").join("variables.txt"), "variables");

    let global_dir = home_buf.join(".agenticworkflow");
    ingest(global_dir.join("config.json"), "config");
    ingest(global_dir.join("assignees.json"), "assignees");
    ingest(global_dir.join("assignees.txt"), "assignees");
    ingest(global_dir.join("variables.json"), "variables");
    ingest(global_dir.join("variables.txt"), "variables");

    WorkspaceListsResult {
        project_dir: root_dir.to_string_lossy().to_string(),
        assignees: dedupe_strings(acc.assignees),
        variables: dedupe_strings(acc.variables),
        variable_options: acc.variable_options,
        sources: dedupe_strings(sources),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ResolvedVariableSources {
    pub options: HashMap<String, Vec<String>>,
    #[serde(rename = "resolvedDirs")]
    pub resolved_dirs: HashMap<String, String>,
}

pub fn resolve_variable_sources(
    variable_sources: &Value,
    base_dir: &Path,
) -> ResolvedVariableSources {
    let mut out = ResolvedVariableSources::default();
    let Some(map) = variable_sources.as_object() else {
        return out;
    };

    for (raw_key, raw_src) in map {
        let var_name = clean_workspace_var_name(raw_key);
        if var_name.is_empty() {
            continue;
        }
        let (raw_dir, src_type, pattern, strip_ext) = if let Some(s) = raw_src.as_str() {
            (s.trim().to_string(), "dirs".to_string(), None, false)
        } else if let Some(obj) = raw_src.as_object() {
            let d = obj
                .get("dir")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .unwrap_or_default();
            let t = obj
                .get("type")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_ascii_lowercase())
                .unwrap_or_else(|| "dirs".to_string());
            let p = obj
                .get("pattern")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let se = obj
                .get("stripExtension")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            (d, t, p, se)
        } else {
            continue;
        };

        let target_dir = if raw_dir.is_empty() {
            base_dir.to_path_buf()
        } else {
            let exp = crate::yaml_doc::expand_user_path(&raw_dir);
            if exp.is_absolute() {
                exp
            } else {
                base_dir.join(exp)
            }
        };
        let resolved = std::fs::canonicalize(&target_dir).unwrap_or(target_dir);
        out.resolved_dirs
            .insert(var_name.clone(), resolved.to_string_lossy().to_string());

        let pat_re = pattern
            .as_deref()
            .map(crate::engine::expr::glob_to_regex);

        let mut items: Vec<String> = Vec::new();
        if let Ok(rd) = std::fs::read_dir(&resolved) {
            for entry in rd.filter_map(|e| e.ok()) {
                let name = entry.file_name().to_string_lossy().to_string();
                if name.starts_with('.') || name == "node_modules" || name == ".DS_Store" {
                    continue;
                }
                let Ok(meta) = entry.metadata() else {
                    continue;
                };
                let is_dir = meta.is_dir();
                let is_file = meta.is_file();
                let keep = match src_type.as_str() {
                    "files" => is_file,
                    "entries" => is_dir || is_file,
                    _ => is_dir,
                };
                if !keep {
                    continue;
                }
                if let Some(ref re) = pat_re {
                    if !re.is_match(&name) {
                        continue;
                    }
                }
                let val = if strip_ext && is_file {
                    crate::engine::expr::strip_extension(&name)
                } else {
                    name
                };
                if !val.trim().is_empty() {
                    items.push(val);
                }
            }
        }
        items.sort_by(|a, b| {
            a.to_ascii_lowercase()
                .cmp(&b.to_ascii_lowercase())
                .then_with(|| a.cmp(b))
        });
        out.options.insert(var_name, dedupe_strings(items));
    }

    out
}

pub fn list_directory_entries(raw_path: &str, base_cwd: &Path) -> Value {
    let home = home_dir();
    let trimmed = raw_path.trim();
    let requested = if trimmed.is_empty() {
        base_cwd.to_path_buf()
    } else {
        let exp = crate::yaml_doc::expand_user_path(trimmed);
        if exp.is_absolute() {
            exp
        } else {
            base_cwd.join(exp)
        }
    };
    let mut probe = requested;
    while !probe.exists() {
        match probe.parent() {
            Some(p) if p != probe => probe = p.to_path_buf(),
            _ => break,
        }
    }
    let mut target = std::fs::canonicalize(&probe).unwrap_or(probe);
    if target.exists() && !target.is_dir() {
        if let Some(p) = target.parent() {
            target = p.to_path_buf();
        }
    }
    let mut entries_list = Vec::new();
    let err_msg = match std::fs::read_dir(&target) {
        Err(e) => Some(e.to_string()),
        Ok(rd) => {
            let mut items: Vec<(bool, String, Value)> = rd
                .filter_map(|e| e.ok())
                .filter_map(|e| {
                    let name = e.file_name().to_string_lossy().to_string();
                    if name == "node_modules" || name == ".DS_Store" {
                        return None;
                    }
                    if name.starts_with('.') && name != ".agenticWorkflows" {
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
            items.sort_by(|a, b| match (a.0, b.0) {
                (true, false) => std::cmp::Ordering::Less,
                (false, true) => std::cmp::Ordering::Greater,
                _ => a.1.to_ascii_lowercase().cmp(&b.1.to_ascii_lowercase()).then_with(|| a.1.cmp(&b.1)),
            });
            entries_list = items.into_iter().map(|x| x.2).collect();
            None
        }
    };
    let parent = target
        .parent()
        .filter(|p| *p != target.as_path())
        .map(|p| p.to_string_lossy().to_string());
    let mut res = json!({
        "path": target.to_string_lossy(),
        "parent": parent,
        "home": home.to_string_lossy(),
        "cwd": base_cwd.to_string_lossy(),
        "entries": entries_list,
    });
    if let Some(em) = err_msg {
        res.as_object_mut()
            .unwrap()
            .insert("error".to_string(), Value::String(em));
    }
    res
}

fn scan_agent_dirs(dirs: &[PathBuf]) -> Vec<String> {
    let mut agents = Vec::new();
    for dir in dirs {
        let Ok(rd) = std::fs::read_dir(dir) else {
            continue;
        };
        let mut entries: Vec<_> = rd.filter_map(|e| e.ok()).collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let Some(fname) = entry.file_name().to_str().map(String::from) else {
                continue;
            };
            let Ok(raw) = std::fs::read_to_string(&path) else {
                continue;
            };
            let meta = parse_agent_file_meta(&raw, &fname);
            if let Some(n) = meta.name {
                agents.push(n);
            }
        }
    }
    dedupe_strings(agents)
}

fn parse_simple_toml_models(toml_text: &str) -> (Vec<String>, Option<String>, Option<String>) {
    let comment_re = Regex::new(r"#.*$").unwrap();
    let kv_re = Regex::new(r#"^([a-zA-Z0-9_.-]+)\s*=\s*["']([^"']+)["']"#).unwrap();
    let mut models = Vec::new();
    let mut default_model = None;
    let mut effort = None;
    let mut in_section = false;

    for raw_line in toml_text.split('\n') {
        let line = comment_re.replace(raw_line, "").trim().to_string();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            in_section = true;
            continue;
        }
        if let Some(kv) = kv_re.captures(&line) {
            let key = kv.get(1).unwrap().as_str();
            let val = kv.get(2).unwrap().as_str();
            if key == "model" {
                models.push(val.to_string());
                if !in_section && default_model.is_none() {
                    default_model = Some(val.to_string());
                }
            } else if key == "model_reasoning_effort" && !in_section && effort.is_none() {
                effort = Some(val.to_string());
            }
        }
    }
    (dedupe_strings(models), default_model, effort)
}

fn parse_codex_config_agents(toml_text: &str) -> Vec<String> {
    let comment_re = Regex::new(r"#.*$").unwrap();
    let sec_re = Regex::new(r"^\[([^\]]+)\]$").unwrap();
    let agent_sec_re = Regex::new(r"^agents\.([a-zA-Z0-9_.-]+)$").unwrap();
    let mut agents = Vec::new();

    for raw_line in toml_text.split('\n') {
        let line = comment_re.replace(raw_line, "").trim().to_string();
        if line.is_empty() {
            continue;
        }
        if let Some(sec) = sec_re.captures(&line) {
            if let Some(am) = agent_sec_re.captures(sec.get(1).unwrap().as_str().trim()) {
                agents.push(am.get(1).unwrap().as_str().to_string());
            }
        }
    }
    dedupe_strings(agents)
}

fn parse_opencode_json_agents(paths: &[PathBuf]) -> Vec<String> {
    let mut agents = Vec::new();
    for cp in paths {
        let Ok(raw) = std::fs::read_to_string(cp) else {
            continue;
        };
        let Ok(cfg) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        if let Some(agent_map) = cfg.get("agent").and_then(|v| v.as_object()) {
            for name in agent_map.keys() {
                if !name.trim().is_empty() {
                    agents.push(name.trim().to_string());
                }
            }
        }
    }
    dedupe_strings(agents)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuntimeAgentsResult {
    pub agents: Vec<String>,
    pub models: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AllRuntimeAgentsResult {
    pub project_dir: String,
    pub runtimes: HashMap<String, RuntimeAgentsResult>,
    pub workspace_lists: WorkspaceListsResult,
}

pub fn scan_all_runtime_agents(project_dir: Option<&Path>, home: Option<&Path>) -> AllRuntimeAgentsResult {
    let variants = project_dir_variants(project_dir);
    let home_buf = home.map(PathBuf::from).unwrap_or_else(home_dir);

    let expand = |sub: &[&str], globals: Vec<PathBuf>| -> Vec<PathBuf> {
        let mut dirs: Vec<PathBuf> = variants
            .iter()
            .map(|p| {
                let mut b = p.clone();
                for s in sub {
                    b.push(s);
                }
                b
            })
            .collect();
        dirs.extend(globals);
        dirs
    };

    let specs: Vec<(&str, Vec<PathBuf>)> = vec![
        ("claude-code", expand(&[".claude", "agents"], vec![home_buf.join(".claude/agents")])),
        ("codex", expand(&[".codex", "agents"], vec![home_buf.join(".codex/agents")])),
        (
            "antigravity",
            variants
                .iter()
                .flat_map(|p| vec![p.join(".gemini/agents"), p.join(".agents")])
                .chain([home_buf.join(".gemini/agents")])
                .collect(),
        ),
        ("opencode", expand(&[".opencode", "agents"], vec![home_buf.join(".config/opencode/agents")])),
        ("hermes", expand(&[".hermes", "agents"], vec![home_buf.join(".hermes/agents")])),
        ("kiro", expand(&[".kiro", "agents"], vec![home_buf.join(".kiro/agents")])),
        ("openbot", expand(&[".openbot", "agents"], vec![home_buf.join(".openbot/agents")])),
        ("grokbot", expand(&[".grokbot", "agents"], vec![home_buf.join(".grokbot/agents")])),
    ];

    let mut runtimes: HashMap<String, RuntimeAgentsResult> = HashMap::new();
    for (rt_id, dirs) in specs {
        let mut agents = scan_agent_dirs(&dirs);
        if rt_id == "codex" {
            let mut toml_paths: Vec<PathBuf> = variants
                .iter()
                .map(|p| p.join(".codex/config.toml"))
                .collect();
            toml_paths.push(home_buf.join(".codex/config.toml"));
            for cp in toml_paths {
                if let Ok(txt) = std::fs::read_to_string(&cp) {
                    agents.extend(parse_codex_config_agents(&txt));
                }
            }
        } else if rt_id == "opencode" {
            let mut json_paths: Vec<PathBuf> =
                variants.iter().map(|p| p.join("opencode.json")).collect();
            json_paths.push(home_buf.join(".config/opencode/opencode.json"));
            agents.extend(parse_opencode_json_agents(&json_paths));
        }
        runtimes.insert(
            rt_id.to_string(),
            RuntimeAgentsResult {
                agents: dedupe_strings(agents),
                models: Vec::new(),
            },
        );
    }

    let all_agents: Vec<String> = runtimes
        .values()
        .flat_map(|r| r.agents.iter().cloned())
        .collect();
    runtimes.insert(
        "portable".to_string(),
        RuntimeAgentsResult {
            agents: dedupe_strings(all_agents),
            models: Vec::new(),
        },
    );

    let workspace_lists = scan_workspace_lists(Some(&variants[0]), Some(&home_buf));
    AllRuntimeAgentsResult {
        project_dir: variants[0].to_string_lossy().to_string(),
        runtimes,
        workspace_lists,
    }
}

// ---------------------------------------------------------------------------
// Bounded-Timeout External CLI Probes
// ---------------------------------------------------------------------------

fn run_sync_with_timeout_combined(
    bin: &str,
    args: &[&str],
    stdin_data: Option<&str>,
    timeout_ms: u64,
) -> Option<(i32, String, String)> {
    let mut cmd = Command::new(bin);
    cmd.args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if stdin_data.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }

    let mut child = cmd.spawn().ok()?;
    if let Some(input) = stdin_data {
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(input.as_bytes());
        }
    }

    let stdout_handle = child.stdout.take().map(|mut pipe| {
        std::thread::spawn(move || {
            let mut buf = String::new();
            let _ = pipe.read_to_string(&mut buf);
            buf
        })
    });
    let stderr_handle = child.stderr.take().map(|mut pipe| {
        std::thread::spawn(move || {
            let mut buf = String::new();
            let _ = pipe.read_to_string(&mut buf);
            buf
        })
    });

    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut exit_code = None;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                exit_code = Some(status.code().unwrap_or(-1));
                break;
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(_) => break,
        }
    }

    let out = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let err = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    exit_code.map(|c| (c, out, err))
}

fn run_sync_with_timeout(
    bin: &str,
    args: &[&str],
    stdin_data: Option<&str>,
    timeout_ms: u64,
) -> Option<(i32, String)> {
    let (code, out, _err) = run_sync_with_timeout_combined(bin, args, stdin_data, timeout_ms)?;
    Some((code, out))
}

fn find_bin_with_info(candidates: &[&str]) -> Option<(String, String)> {
    for &c in candidates {
        if let Some(p) = find_cli_on_path(&[c]) {
            return Some((c.to_string(), p));
        }
    }
    None
}

fn probe_version(bin_path: Option<&str>) -> Option<String> {
    let bp = bin_path?;
    let (code, out) = run_sync_with_timeout(bp, &["--version"], None, 2500)?;
    if code != 0 {
        return None;
    }
    out.lines()
        .next()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn scan_skill_dirs(dirs: &[PathBuf]) -> Vec<String> {
    let mut skills = Vec::new();
    for dir in dirs {
        let Ok(rd) = std::fs::read_dir(dir) else {
            continue;
        };
        for entry in rd.filter_map(|e| e.ok()) {
            let p = entry.path();
            if !p.is_dir() {
                continue;
            }
            let sk = p.join("SKILL.md");
            if let Ok(txt) = std::fs::read_to_string(&sk) {
                let fm = parse_frontmatter(&txt);
                let name = fm
                    .get("name")
                    .cloned()
                    .unwrap_or_else(|| entry.file_name().to_string_lossy().to_string());
                skills.push(name);
            }
        }
    }
    dedupe_strings(skills)
}

pub fn probe_acp_models(bin_path: &str, args: &[&str], cwd: Option<&Path>) -> KiroModelsOutput {
    use std::io::BufRead;
    let work_dir = cwd
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| home_dir()));
    let mut cmd = Command::new(bin_path);
    cmd.args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let Ok(mut child) = cmd.spawn() else {
        return KiroModelsOutput::default();
    };

    let Some(mut stdin) = child.stdin.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return KiroModelsOutput::default();
    };
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return KiroModelsOutput::default();
    };

    let (tx, rx) = std::sync::mpsc::channel::<Value>();
    let reader_handle = std::thread::spawn(move || {
        let reader = std::io::BufReader::new(stdout);
        for line in reader.lines().map_while(Result::ok) {
            let t = line.trim();
            if t.starts_with('{') {
                if let Ok(v) = serde_json::from_str::<Value>(t) {
                    if tx.send(v).is_err() {
                        break;
                    }
                }
            }
        }
    });

    let init_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": 1,
            "clientCapabilities": {},
            "clientInfo": { "name": "awf", "version": "0.4.0" }
        }
    });
    let sess_req = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "session/new",
        "params": {
            "cwd": work_dir.to_string_lossy(),
            "mcpServers": []
        }
    });

    let _ = writeln!(stdin, "{}", init_req);
    let _ = stdin.flush();

    let mut models = Vec::new();
    let mut efforts = Vec::new();
    let mut default_model: Option<String> = None;
    let mut sent_session = false;
    let deadline = Instant::now() + Duration::from_millis(8_000);

    let push_option_values = |opt: &Value, dest: &mut Vec<String>| {
        if let Some(choices) = opt.get("options").and_then(|v| v.as_array()) {
            for ch in choices {
                if let Some(val) = ch
                    .get("value")
                    .or_else(|| ch.get("id"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                {
                    dest.push(val.to_string());
                }
                if let Some(group_opts) = ch.get("options").and_then(|v| v.as_array()) {
                    for sub in group_opts {
                        if let Some(val) = sub
                            .get("value")
                            .or_else(|| sub.get("id"))
                            .and_then(|v| v.as_str())
                            .map(|s| s.trim())
                            .filter(|s| !s.is_empty())
                        {
                            dest.push(val.to_string());
                        }
                    }
                }
            }
        }
    };

    while Instant::now() < deadline {
        let remain = deadline.saturating_duration_since(Instant::now());
        let Ok(msg) = rx.recv_timeout(remain.min(Duration::from_millis(250))) else {
            if let Ok(Some(_)) = child.try_wait() {
                break;
            }
            continue;
        };
        let id_num = msg.get("id").and_then(|v| v.as_i64());
        if id_num == Some(1) && !sent_session {
            sent_session = true;
            let _ = writeln!(stdin, "{}", sess_req);
            let _ = stdin.flush();
            continue;
        }
        if id_num == Some(2) {
            if let Some(res) = msg.get("result") {
                if let Some(cur) = res
                    .pointer("/models/currentModelId")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                {
                    default_model = Some(cur.to_string());
                }
                if let Some(avail) = res.pointer("/models/availableModels").and_then(|v| v.as_array()) {
                    for item in avail {
                        if let Some(mid) = item
                            .get("modelId")
                            .or_else(|| item.get("id"))
                            .and_then(|v| v.as_str())
                            .map(|s| s.trim())
                            .filter(|s| !s.is_empty())
                        {
                            models.push(mid.to_string());
                        }
                        if let Some(reffs) = item
                            .pointer("/_meta/reasoningEfforts")
                            .or_else(|| item.get("reasoningEfforts"))
                            .and_then(|v| v.as_array())
                        {
                            for e in reffs {
                                let eid = e.as_str().or_else(|| {
                                    e.get("effort")
                                        .or_else(|| e.get("value"))
                                        .or_else(|| e.get("id"))
                                        .and_then(|v| v.as_str())
                                });
                                if let Some(es) = eid.map(|s| s.trim()).filter(|s| !s.is_empty()) {
                                    efforts.push(es.to_string());
                                }
                            }
                        }
                    }
                }
                if let Some(cfg_opts) = res.get("configOptions").and_then(|v| v.as_array()) {
                    for opt in cfg_opts {
                        let cat = opt.get("category").and_then(|v| v.as_str()).unwrap_or("");
                        if cat == "model" {
                            if default_model.is_none() {
                                default_model = opt
                                    .get("currentValue")
                                    .and_then(|v| v.as_str())
                                    .map(|s| s.trim().to_string())
                                    .filter(|s| !s.is_empty());
                            }
                            push_option_values(opt, &mut models);
                        } else if matches!(cat, "thought_level" | "reasoning_effort" | "thinking") {
                            push_option_values(opt, &mut efforts);
                        }
                    }
                }
            }
            break;
        }
    }

    drop(stdin);
    let _ = child.kill();
    let _ = child.wait();
    let _ = reader_handle.join();

    KiroModelsOutput {
        models: dedupe_strings(models),
        default_model,
        efforts: dedupe_strings(efforts),
    }
}

/// Interactive Claude Code control-request handshake (keeps stdin open until `control_response`,
/// matching Paseo's `claude/model-discovery.js`).
pub fn probe_claude_live(bin_path: &str) -> (Vec<String>, Vec<String>) {
    use std::io::BufRead;
    let args = [
        "-p",
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--verbose",
        "--no-session-persistence",
        "--tools", "",
        "--strict-mcp-config",
        "--setting-sources", "user",
        "--settings", "{\"disableAllHooks\":true}",
    ];
    let mut cmd = Command::new(bin_path);
    cmd.args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let Ok(mut child) = cmd.spawn() else {
        return (Vec::new(), Vec::new());
    };
    let Some(mut stdin) = child.stdin.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return (Vec::new(), Vec::new());
    };
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return (Vec::new(), Vec::new());
    };

    let (tx, rx) = std::sync::mpsc::channel::<Value>();
    let reader_handle = std::thread::spawn(move || {
        let reader = std::io::BufReader::new(stdout);
        for line in reader.lines().map_while(Result::ok) {
            let t = line.trim();
            if t.starts_with('{') {
                if let Ok(v) = serde_json::from_str::<Value>(t) {
                    if tx.send(v).is_err() {
                        break;
                    }
                }
            }
        }
    });

    let init_msg = "{\"type\":\"control_request\",\"request_id\":\"init1\",\"request\":{\"subtype\":\"initialize\"}}\n";
    let _ = stdin.write_all(init_msg.as_bytes());
    let _ = stdin.flush();

    let mut m_list = Vec::new();
    let mut e_list = Vec::new();
    let date_re = Regex::new(r"-\d{8}$").unwrap();
    let deadline = Instant::now() + Duration::from_millis(8_000);

    while Instant::now() < deadline {
        let remain = deadline.saturating_duration_since(Instant::now());
        let Ok(msg) = rx.recv_timeout(remain.min(Duration::from_millis(250))) else {
            if let Ok(Some(_)) = child.try_wait() {
                break;
            }
            continue;
        };
        if msg.get("type").and_then(|v| v.as_str()) == Some("control_response") {
            if let Some(arr) = msg
                .pointer("/response/response/models")
                .and_then(|v| v.as_array())
            {
                for m in arr {
                    if m.get("value").and_then(|v| v.as_str()) == Some("default") {
                        continue;
                    }
                    let raw_id = m
                        .get("resolvedModel")
                        .or_else(|| m.get("value"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim();
                    let clean = date_re.replace(raw_id, "").to_string();
                    let is_overflow = m.get("overflow").and_then(|v| v.as_bool()) == Some(true);
                    if !clean.is_empty() && !is_overflow {
                        m_list.push(clean);
                    }
                    if let Some(effs) = m.get("supportedEffortLevels").and_then(|v| v.as_array()) {
                        for e in effs {
                            if let Some(es) = e.as_str() {
                                e_list.push(es.to_string());
                            }
                        }
                    }
                }
                if m_list.is_empty() {
                    for m in arr {
                        let raw_id = m
                            .get("resolvedModel")
                            .or_else(|| m.get("value"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .trim();
                        let clean = date_re.replace(raw_id, "").to_string();
                        if !clean.is_empty() && clean != "default" {
                            m_list.push(clean);
                        }
                    }
                }
            }
            break;
        }
    }

    drop(stdin);
    let grace = Instant::now() + Duration::from_millis(800);
    while Instant::now() < grace {
        if let Ok(Some(_)) = child.try_wait() {
            break;
        }
        std::thread::sleep(Duration::from_millis(40));
    }
    let _ = child.kill();
    let _ = child.wait();
    let _ = reader_handle.join();

    (dedupe_strings(m_list), dedupe_strings(e_list))
}

fn extract_codex_model_list(
    list: &[Value],
    m_out: &mut Vec<String>,
    e_out: &mut Vec<String>,
    d_out: &mut Option<String>,
) {
    for m in list {
        if m.get("hidden").and_then(|v| v.as_bool()) == Some(true) {
            continue;
        }
        if let Some(id) = m
            .get("id")
            .or_else(|| m.get("slug"))
            .or_else(|| m.get("model"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
        {
            m_out.push(id.to_string());
            if m.get("isDefault").and_then(|v| v.as_bool()) == Some(true) && d_out.is_none() {
                *d_out = Some(id.to_string());
            }
        }
        if let Some(effs) = m
            .get("supportedReasoningEfforts")
            .or_else(|| m.get("supported_reasoning_levels"))
            .and_then(|v| v.as_array())
        {
            for e in effs {
                let eid = e.as_str().or_else(|| {
                    e.get("reasoningEffort")
                        .or_else(|| e.get("effort"))
                        .or_else(|| e.get("id"))
                        .and_then(|v| v.as_str())
                });
                if let Some(es) = eid.map(|s| s.trim()).filter(|s| !s.is_empty()) {
                    e_out.push(es.to_string());
                }
            }
        }
    }
}

/// Interactive Codex `app-server` JSON-RPC 2.0 handshake (`initialize` -> `initialized` -> `model/list`,
/// matching Paseo's `codex-app-server-agent.js`).
pub fn probe_codex_app_server_models(bin_path: &str, spec_version: &str) -> KiroModelsOutput {
    use std::io::BufRead;
    let mut cmd = Command::new(bin_path);
    cmd.args(["app-server"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let Ok(mut child) = cmd.spawn() else {
        return KiroModelsOutput::default();
    };
    let Some(mut stdin) = child.stdin.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return KiroModelsOutput::default();
    };
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return KiroModelsOutput::default();
    };

    let (tx, rx) = std::sync::mpsc::channel::<Value>();
    let reader_handle = std::thread::spawn(move || {
        let reader = std::io::BufReader::new(stdout);
        for line in reader.lines().map_while(Result::ok) {
            let t = line.trim();
            if t.starts_with('{') {
                if let Ok(v) = serde_json::from_str::<Value>(t) {
                    if tx.send(v).is_err() {
                        break;
                    }
                }
            }
        }
    });

    let init_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "clientInfo": {
                "name": "agenticworkflow",
                "version": format!("{spec_version}.0")
            }
        }
    });
    let initialized_notif = json!({
        "jsonrpc": "2.0",
        "method": "initialized"
    });
    let list_req = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "model/list",
        "params": {}
    });

    let _ = writeln!(stdin, "{}", init_req);
    let _ = stdin.flush();

    let mut models = Vec::new();
    let mut efforts = Vec::new();
    let mut default_model: Option<String> = None;
    let mut sent_list = false;
    let deadline = Instant::now() + Duration::from_millis(8_000);

    while Instant::now() < deadline {
        let remain = deadline.saturating_duration_since(Instant::now());
        let Ok(msg) = rx.recv_timeout(remain.min(Duration::from_millis(250))) else {
            if let Ok(Some(_)) = child.try_wait() {
                break;
            }
            continue;
        };
        let id_num = msg.get("id").and_then(|v| v.as_i64());
        if id_num == Some(1) && !sent_list {
            sent_list = true;
            let _ = writeln!(stdin, "{}", initialized_notif);
            let _ = writeln!(stdin, "{}", list_req);
            let _ = stdin.flush();
            continue;
        }
        if id_num == Some(2) {
            if let Some(list) = msg
                .pointer("/result/data")
                .or_else(|| msg.pointer("/result/models"))
                .and_then(|v| v.as_array())
            {
                extract_codex_model_list(list, &mut models, &mut efforts, &mut default_model);
            }
            break;
        }
    }

    drop(stdin);
    let _ = child.kill();
    let _ = child.wait();
    let _ = reader_handle.join();

    KiroModelsOutput {
        models: dedupe_strings(models),
        default_model,
        efforts: dedupe_strings(efforts),
    }
}

fn probe_generic_cli_models(bin_path: &str, cwd: Option<&Path>) -> KiroModelsOutput {
    for args in [&["models"][..], &["--list-models"][..]] {
        if let Some((_code, out, err)) = run_sync_with_timeout_combined(bin_path, args, None, 6_000) {
            let parsed_out = parse_kiro_list_models_output(&out);
            if !parsed_out.models.is_empty() {
                return parsed_out;
            }
            if !err.trim().is_empty() {
                let parsed_comb = parse_kiro_list_models_output(&format!("{out}\n{err}"));
                if !parsed_comb.models.is_empty() {
                    return parsed_comb;
                }
            }
        }
    }
    probe_acp_models(bin_path, &["acp"], cwd)
}

pub fn probe_kiro_live(bin_path: &str) -> KiroModelsOutput {
    for args in [
        &["chat", "--list-models"][..],
        &["chat", "--list-models", "--format", "json"][..],
    ] {
        if let Some((_code, out, err)) = run_sync_with_timeout_combined(bin_path, args, None, 12_000) {
            let parsed_out = parse_kiro_list_models_output(&out);
            if !parsed_out.models.is_empty() {
                return parsed_out;
            }
            if !err.trim().is_empty() {
                let combined = format!("{out}\n{err}");
                let parsed_comb = parse_kiro_list_models_output(&combined);
                if !parsed_comb.models.is_empty() {
                    return parsed_comb;
                }
            }
        }
    }
    probe_acp_models(bin_path, &["acp"], None)
}

pub fn probe_kiro_live_cached() -> (Option<String>, KiroModelsOutput, Option<String>) {
    use std::sync::{Mutex, OnceLock};
    static CACHE: OnceLock<Mutex<Option<(Instant, Option<String>, KiroModelsOutput, Option<String>)>>> =
        OnceLock::new();
    let lock = CACHE.get_or_init(|| Mutex::new(None));
    {
        let guard = lock.lock().unwrap();
        if let Some((ts, ref bin, ref out, ref cfg)) = *guard {
            let ttl = if out.models.is_empty() {
                Duration::from_secs(5)
            } else {
                Duration::from_secs(60)
            };
            if ts.elapsed() < ttl {
                return (bin.clone(), out.clone(), cfg.clone());
            }
        }
    }
    let kiro_cli_bin = find_cli_on_path(&["kiro-cli"]);
    let bin = kiro_cli_bin.clone().or_else(|| find_cli_on_path(&["kiro"]));
    let live = kiro_cli_bin
        .as_deref()
        .or(bin.as_deref())
        .map(probe_kiro_live)
        .unwrap_or_default();
    let home = home_dir();
    let cfg_model = std::fs::read_to_string(home.join(".kiro/settings/cli.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|c| c.get("model").and_then(|v| v.as_str()).map(|s| s.trim().to_string()))
        .filter(|s| !s.is_empty());
    *lock.lock().unwrap() = Some((Instant::now(), bin.clone(), live.clone(), cfg_model.clone()));
    (bin, live, cfg_model)
}

pub fn detect_environment(
    project_dir: &Path,
    config_path: Option<&Path>,
    no_ollama: bool,
) -> Value {
    let home = home_dir();
    let base_registry = load_runtime_registry(None, Some(project_dir))
        .unwrap_or_else(|_| json!({ "runtimes": {} }));
    let spec_version = read_default_spec_version(Some(project_dir));

    let ollama_models: Vec<String> = if no_ollama {
        Vec::new()
    } else if let Some(bin) = find_cli_on_path(&["ollama"]) {
        if let Some((0, out)) = run_sync_with_timeout(&bin, &["list"], None, 2500) {
            dedupe_strings(
                out.lines()
                    .skip(1)
                    .filter_map(|l| l.split_whitespace().next().map(String::from)),
            )
        } else {
            Vec::new()
        }
    } else {
        Vec::new()
    };
    let ollama_prefixed: Vec<String> = ollama_models
        .iter()
        .map(|m| format!("ollama/{m}"))
        .collect();

    let scanned_all = scan_all_runtime_agents(Some(project_dir), Some(&home));
    let mut runtimes = Map::new();
    let mut detected_runtimes: Vec<String> = Vec::new();

    let read_json = |p: PathBuf| -> Option<Value> {
        std::fs::read_to_string(p)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
    };

    // 1. Claude Code
    {
        let base = base_registry.pointer("/runtimes/claude-code");
        let bin_info = find_bin_with_info(&["claude"]);
        let bin = bin_info.as_ref().map(|x| x.0.clone());
        let resolved_path = bin_info.as_ref().map(|x| x.1.clone());
        let version = probe_version(resolved_path.as_deref());

        let auth: Option<Value> = resolved_path.as_deref().and_then(|bp| {
            let (0, out) = run_sync_with_timeout(bp, &["auth", "status"], None, 3000)? else {
                return None;
            };
            let parsed: Value = serde_json::from_str(out.trim()).ok()?;
            Some(json!({
                "loggedIn": parsed.get("loggedIn").and_then(|v| v.as_bool()).unwrap_or(false),
                "authMethod": parsed.get("authMethod").cloned().unwrap_or(Value::Null),
                "planTier": parsed.get("planTier").or_else(|| parsed.get("subscriptionType")).cloned().unwrap_or(Value::Null),
            }))
        });

        let (live_models, live_efforts) = resolved_path
            .as_deref()
            .map(probe_claude_live)
            .unwrap_or_default();

        // Latest family sorting merged with ~/.claude.json (+ preserve any custom non-family live models)
        let mut cands = live_models.clone();
        if let Some(cj) = read_json(home.join(".claude.json")) {
            if let Some(cache) = cj.get("additionalModelCostsCache").and_then(|v| v.as_object()) {
                cands.extend(cache.keys().cloned());
            }
        }
        let fam_re = Regex::new(r"(?i)^claude-([a-z]+)-(\d+)(?:-(\d+))?$").unwrap();
        let date_re = Regex::new(r"-\d{8}$").unwrap();
        let mut best_by_fam: HashMap<String, (String, u64, u64)> = HashMap::new();
        for raw in cands {
            let clean = date_re.replace(raw.trim(), "").to_string();
            if let Some(caps) = fam_re.captures(&clean) {
                let fam = caps.get(1).unwrap().as_str().to_ascii_lowercase();
                let maj: u64 = caps.get(2).unwrap().as_str().parse().unwrap_or(0);
                let min: u64 = caps
                    .get(3)
                    .and_then(|m| m.as_str().parse().ok())
                    .unwrap_or(0);
                let replace = match best_by_fam.get(&fam) {
                    None => true,
                    Some((_, pm, pn)) => maj > *pm || (maj == *pm && min > *pn),
                };
                if replace {
                    best_by_fam.insert(fam, (clean, maj, min));
                }
            }
        }
        let mut latest_family_models = Vec::new();
        for fam in ["opus", "sonnet", "haiku", "fable"] {
            if let Some(e) = best_by_fam.get(fam) {
                latest_family_models.push(e.0.clone());
            }
        }
        for (fam, e) in &best_by_fam {
            if !["opus", "sonnet", "haiku", "fable"].contains(&fam.as_str()) {
                latest_family_models.push(e.0.clone());
            }
        }
        for raw in &live_models {
            let clean = date_re.replace(raw.trim(), "").to_string();
            if !clean.is_empty() && !fam_re.is_match(&clean) {
                latest_family_models.push(clean);
            }
        }

        const CLAUDE_SETTINGS_MODEL_ENV_KEYS: &[&str] = &[
            "ANTHROPIC_MODEL",
            "ANTHROPIC_SMALL_FAST_MODEL",
            "ANTHROPIC_DEFAULT_FABLE_MODEL",
            "ANTHROPIC_DEFAULT_OPUS_MODEL",
            "ANTHROPIC_DEFAULT_SONNET_MODEL",
            "ANTHROPIC_DEFAULT_HAIKU_MODEL",
        ];
        let mut configured_models = Vec::new();
        let mut default_model: Option<String> = None;
        for key in CLAUDE_SETTINGS_MODEL_ENV_KEYS {
            if let Ok(val) = std::env::var(key) {
                let t = val.trim().to_string();
                if !t.is_empty() {
                    if *key == "ANTHROPIC_MODEL" && default_model.is_none() {
                        default_model = Some(t.clone());
                    }
                    configured_models.push(t);
                }
            }
        }
        for sp in [
            project_dir.join(".claude/settings.local.json"),
            project_dir.join(".claude/settings.json"),
            home.join(".claude/settings.json"),
        ] {
            if let Some(data) = read_json(sp) {
                if let Some(m) = data.get("model").and_then(|v| v.as_str()).map(|s| s.trim()).filter(|s| !s.is_empty()) {
                    if default_model.is_none() {
                        default_model = Some(m.to_string());
                    }
                    configured_models.push(m.to_string());
                }
                if let Some(arr) = data.get("availableModels").and_then(|v| v.as_array()) {
                    for x in arr {
                        if let Some(s) = x.as_str().map(|s| s.trim()).filter(|s| !s.is_empty()) {
                            configured_models.push(s.to_string());
                        }
                    }
                }
                if let Some(env_obj) = data.get("env").and_then(|v| v.as_object()) {
                    for key in CLAUDE_SETTINGS_MODEL_ENV_KEYS {
                        if let Some(v) = env_obj
                            .get(*key)
                            .and_then(|v| v.as_str())
                            .map(|s| s.trim())
                            .filter(|s| !s.is_empty())
                        {
                            if *key == "ANTHROPIC_MODEL" && default_model.is_none() {
                                default_model = Some(v.to_string());
                            }
                            configured_models.push(v.to_string());
                        }
                    }
                }
            }
        }

        let evergreen: Vec<String> = base
            .and_then(|b| b.get("evergreenAliases"))
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
            .unwrap_or_default();
        let md_scan = scanned_all.runtimes.get("claude-code");
        let md_agents = md_scan.map(|s| s.agents.clone()).unwrap_or_default();
        let detected = resolved_path.is_some();
        let ready = detected
            && auth
                .as_ref()
                .and_then(|a| a.get("loggedIn"))
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
        if detected {
            detected_runtimes.push("claude-code".to_string());
        }
        let combined_models = if detected {
            let mut all = Vec::new();
            all.extend(latest_family_models.clone());
            all.extend(configured_models);
            all.extend(evergreen);
            dedupe_strings(all)
        } else {
            Vec::new()
        };
        let eff_val = if !live_efforts.is_empty() {
            json!(live_efforts)
        } else {
            Value::Null
        };
        let mut obj = json!({
            "detected": detected,
            "ready": ready,
            "binary": bin,
            "resolvedPath": resolved_path,
            "version": version,
            "auth": auth,
            "defaultModel": if detected { default_model.or_else(|| latest_family_models.first().cloned()) } else { None },
            "models": combined_models,
            "agents": md_agents,
        });
        if !eff_val.is_null() {
            obj.as_object_mut().unwrap().insert("efforts".to_string(), eff_val);
        }
        runtimes.insert("claude-code".to_string(), obj);
    }

    // 2. Codex CLI
    {
        let bin_info = find_bin_with_info(&["codex"]);
        let bin = bin_info.as_ref().map(|x| x.0.clone());
        let resolved_path = bin_info.as_ref().map(|x| x.1.clone());
        let version = probe_version(resolved_path.as_deref());

        let mut live_models = Vec::new();
        let mut live_efforts = Vec::new();
        let mut live_default: Option<String> = None;

        if let Some(bp) = resolved_path.as_deref() {
            let probed = probe_codex_app_server_models(bp, &spec_version);
            live_models = probed.models;
            live_efforts = probed.efforts;
            live_default = probed.default_model;
        }
        if live_models.is_empty() {
            if let Some(cache) = read_json(home.join(".codex/models_cache.json")) {
                if let Some(list) = cache
                    .get("models")
                    .or_else(|| cache.get("data"))
                    .and_then(|v| v.as_array())
                {
                    extract_codex_model_list(list, &mut live_models, &mut live_efforts, &mut live_default);
                }
            }
        }
        let live_models = dedupe_strings(live_models);
        let live_efforts = dedupe_strings(live_efforts);

        let mut toml_models = Vec::new();
        let mut default_model = None;
        for cp in [
            project_dir.join(".codex/config.toml"),
            home.join(".codex/config.toml"),
        ] {
            if let Ok(txt) = std::fs::read_to_string(cp) {
                let (m, dm, _) = parse_simple_toml_models(&txt);
                if dm.is_some() && default_model.is_none() {
                    default_model = dm;
                }
                toml_models.extend(m);
            }
        }
        let scan = scanned_all.runtimes.get("codex");
        let scan_agents = scan.map(|s| s.agents.clone()).unwrap_or_default();
        let detected = resolved_path.is_some();
        if detected {
            detected_runtimes.push("codex".to_string());
        }
        let mut all_m = Vec::new();
        if detected {
            all_m.extend(live_models.clone());
            all_m.extend(toml_models);
        }
        let mut obj = json!({
            "detected": detected,
            "ready": detected,
            "binary": bin,
            "resolvedPath": resolved_path,
            "version": version,
            "defaultModel": if detected { default_model.or(live_default).or_else(|| live_models.first().cloned()) } else { None },
            "models": dedupe_strings(all_m),
            "agents": scan_agents,
        });
        if !live_efforts.is_empty() {
            obj.as_object_mut()
                .unwrap()
                .insert("efforts".to_string(), json!(live_efforts));
        }
        runtimes.insert("codex".to_string(), obj);
    }

    // 3. Antigravity
    {
        let base = base_registry.pointer("/runtimes/antigravity");
        let bin_info = find_bin_with_info(&["agy", "antigravity"]);
        let bin = bin_info.as_ref().map(|x| x.0.clone());
        let resolved_path = bin_info.as_ref().map(|x| x.1.clone());
        let version = probe_version(resolved_path.as_deref());

        let mut agy_models = Vec::new();
        let mut agy_efforts = Vec::new();
        let mut agy_agents = Vec::new();
        if let Some(bp) = resolved_path.as_deref() {
            let eff_re = Regex::new(r"-(none|minimal|low|medium|high|xhigh|max)$").unwrap();
            let spin_re = Regex::new(r"^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]").unwrap();
            let id_re = Regex::new(r"(?i)^([a-z0-9][a-z0-9._-]+)\s+").unwrap();
            if let Some((0, out)) = run_sync_with_timeout(bp, &["models"], None, 6000) {
                let clean = strip_ansi(&out).replace('\r', "\n");
                for raw_line in clean.lines() {
                    let line = raw_line.trim();
                    if line.is_empty() || line.starts_with("Fetching") || spin_re.is_match(line) {
                        continue;
                    }
                    if let Some(c) = id_re.captures(line) {
                        let full_id = c.get(1).unwrap().as_str();
                        if let Some(ec) = eff_re.captures(full_id) {
                            let base_id = &full_id[..full_id.len() - ec.get(0).unwrap().as_str().len()];
                            agy_models.push(base_id.to_string());
                            agy_efforts.push(ec.get(1).unwrap().as_str().to_string());
                        } else {
                            agy_models.push(full_id.to_string());
                        }
                    }
                }
            }
            let ag_re = Regex::new(r"^([a-zA-Z0-9._-]+)\b").unwrap();
            let skip_ag = Regex::new(r"(?i)^(no|name|available|agents?)$").unwrap();
            if let Some((0, out)) = run_sync_with_timeout(bp, &["agents"], None, 4000) {
                for line in strip_ansi(&out).trim().lines() {
                    if let Some(c) = ag_re.captures(line.trim()) {
                        let tok = c.get(1).unwrap().as_str();
                        if !skip_ag.is_match(tok) {
                            agy_agents.push(tok.to_string());
                        }
                    }
                }
            }
        }
        let mut agy_models = dedupe_strings(agy_models);
        let mut agy_acp_default: Option<String> = None;
        if agy_models.is_empty() {
            if let Some(bp) = resolved_path.as_deref() {
                let acp = probe_acp_models(bp, &["acp"], Some(project_dir));
                agy_models = acp.models;
                agy_acp_default = acp.default_model;
                agy_efforts.extend(acp.efforts);
            }
        }
        let agy_efforts = dedupe_strings(agy_efforts);
        let agy_agents = dedupe_strings(agy_agents);
        let scan = scanned_all.runtimes.get("antigravity");
        let scan_agents = scan.map(|s| s.agents.clone()).unwrap_or_default();
        let skills = scan_skill_dirs(&[
            project_dir.join(".agents/skills"),
            home.join(".gemini/config/skills"),
        ]);

        let mut configured_models = Vec::new();
        let mut default_model = None;
        let agy_settings = read_json(home.join(".gemini/antigravity-cli/settings.json"))
            .or_else(|| read_json(home.join(".gemini/settings.json")));
        if let Some(m_str) = agy_settings
            .as_ref()
            .and_then(|s| s.get("model"))
            .and_then(|v| v.as_str())
        {
            let paren_re = Regex::new(r"\s*\([^)]*\)\s*$").unwrap();
            let raw_agy = paren_re.replace(m_str, "").trim().to_string();
            let slug = Regex::new(r"\s+")
                .unwrap()
                .replace_all(&raw_agy.to_ascii_lowercase(), "-")
                .into_owned();
            let base_models: Vec<String> = base
                .and_then(|b| b.get("models"))
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                .unwrap_or_default();
            let check_pool = if !agy_models.is_empty() { &agy_models } else { &base_models };
            let chosen = if check_pool.contains(&slug) { slug } else { raw_agy };
            if !chosen.is_empty() {
                configured_models.push(chosen.clone());
                default_model = Some(chosen);
            }
        }

        let detected = resolved_path.is_some();
        if detected {
            detected_runtimes.push("antigravity".to_string());
        }
        let all_models = if detected {
            dedupe_strings(configured_models.into_iter().chain(agy_models.clone()).collect::<Vec<_>>())
        } else {
            Vec::new()
        };
        let all_agents = if detected {
            dedupe_strings(agy_agents.into_iter().chain(scan_agents).collect::<Vec<_>>())
        } else {
            dedupe_strings(scan_agents)
        };
        let mut obj = json!({
            "detected": detected,
            "ready": detected,
            "binary": bin,
            "resolvedPath": resolved_path,
            "version": version,
            "defaultModel": if detected { default_model.or(agy_acp_default).or_else(|| agy_models.first().cloned()) } else { None },
            "models": all_models,
            "agents": all_agents,
            "skills": if detected { skills } else { Vec::new() },
        });
        if !agy_efforts.is_empty() {
            obj.as_object_mut()
                .unwrap()
                .insert("efforts".to_string(), json!(agy_efforts));
        }
        runtimes.insert("antigravity".to_string(), obj);
    }

    // 4. OpenCode
    {
        let bin_info = find_bin_with_info(&["opencode"]);
        let bin = bin_info.as_ref().map(|x| x.0.clone());
        let resolved_path = bin_info.as_ref().map(|x| x.1.clone());
        let version = probe_version(resolved_path.as_deref());
        let mut oc_models = Vec::new();
        if let Some(bp) = resolved_path.as_deref() {
            if let Some((_code, out, err)) = run_sync_with_timeout_combined(bp, &["models"], None, 8000) {
                let collect_oc = |text: &str, dest: &mut Vec<String>| {
                    for raw in strip_ansi(text).lines() {
                        let t = raw.trim();
                        if !t.is_empty() && !t.chars().any(char::is_whitespace) && t.contains('/') {
                            dest.push(t.to_string());
                        }
                    }
                };
                collect_oc(&out, &mut oc_models);
                if oc_models.is_empty() && !err.trim().is_empty() {
                    collect_oc(&err, &mut oc_models);
                }
            }
        }
        let mut default_model = None;
        for cp in [
            project_dir.join("opencode.json"),
            home.join(".config/opencode/opencode.json"),
        ] {
            if let Some(cfg) = read_json(cp) {
                if let Some(m) = cfg.get("model").and_then(|v| v.as_str()) {
                    if default_model.is_none() {
                        default_model = Some(m.to_string());
                    }
                    oc_models.push(m.to_string());
                }
                if let Some(sm) = cfg.get("small_model").and_then(|v| v.as_str()) {
                    oc_models.push(sm.to_string());
                }
                if let Some(prov_map) = cfg.get("provider").and_then(|v| v.as_object()) {
                    for (pname, pcfg) in prov_map {
                        if let Some(pm) = pcfg.get("models").and_then(|v| v.as_object()) {
                            for mkey in pm.keys() {
                                oc_models.push(if mkey.contains('/') {
                                    mkey.clone()
                                } else {
                                    format!("{pname}/{mkey}")
                                });
                            }
                        }
                    }
                }
            }
        }
        let scan = scanned_all.runtimes.get("opencode");
        let scan_agents = scan.map(|s| s.agents.clone()).unwrap_or_default();
        let detected = resolved_path.is_some();
        if detected {
            detected_runtimes.push("opencode".to_string());
        }
        let all_models = if detected {
            dedupe_strings(
                oc_models
                    .into_iter()
                    .chain(ollama_prefixed.clone())
                    .collect::<Vec<_>>(),
            )
        } else {
            Vec::new()
        };
        runtimes.insert(
            "opencode".to_string(),
            json!({
                "detected": detected,
                "ready": detected,
                "binary": bin,
                "resolvedPath": resolved_path,
                "version": version,
                "defaultModel": if detected { default_model.or_else(|| all_models.first().cloned()) } else { None },
                "models": all_models,
                "agents": scan_agents,
            }),
        );
    }

    // 5. Hermes
    {
        let bin_info = find_bin_with_info(&["hermes"]);
        let bin = bin_info.as_ref().map(|x| x.0.clone());
        let resolved_path = bin_info.as_ref().map(|x| x.1.clone());
        let version = probe_version(resolved_path.as_deref());
        let scan = scanned_all.runtimes.get("hermes");
        let scan_agents = scan.map(|s| s.agents.clone()).unwrap_or_default();
        let skills = scan_skill_dirs(&[
            project_dir.join(".hermes/skills"),
            home.join(".hermes/skills"),
        ]);
        let hermes_acp = resolved_path
            .as_deref()
            .map(|bp| probe_acp_models(bp, &["acp"], Some(project_dir)))
            .unwrap_or_default();
        let hermes_default_model = hermes_acp.default_model.or_else(|| {
            std::fs::read_to_string(home.join(".hermes/config.yaml"))
                .ok()
                .and_then(|txt| {
                    Regex::new(r#"(?m)^\s*model\s*:\s*["']?([^\s"'#]+)["']?"#)
                        .unwrap()
                        .captures(&txt)
                        .map(|c| c.get(1).unwrap().as_str().trim().to_string())
                })
        });
        let detected = resolved_path.is_some();
        if detected {
            detected_runtimes.push("hermes".to_string());
        }
        let models = if detected {
            dedupe_strings(
                hermes_acp
                    .models
                    .into_iter()
                    .chain(hermes_default_model.clone())
                    .chain(ollama_prefixed.clone())
                    .collect::<Vec<_>>(),
            )
        } else {
            Vec::new()
        };
        let mut obj = json!({
            "detected": detected,
            "ready": detected,
            "binary": bin,
            "resolvedPath": resolved_path,
            "version": version,
            "defaultModel": if detected { hermes_default_model } else { None },
            "models": models,
            "agents": scan_agents,
            "skills": if detected { skills } else { Vec::new() },
        });
        if !hermes_acp.efforts.is_empty() {
            obj.as_object_mut()
                .unwrap()
                .insert("efforts".to_string(), json!(hermes_acp.efforts));
        }
        runtimes.insert("hermes".to_string(), obj);
    }

    // 6. Kiro
    {
        let kiro_cli_bin = find_bin_with_info(&["kiro-cli"]);
        let bin_info = kiro_cli_bin.clone().or_else(|| find_bin_with_info(&["kiro"]));
        let bin = bin_info.as_ref().map(|x| x.0.clone());
        let resolved_path = bin_info.as_ref().map(|x| x.1.clone());
        let version = probe_version(resolved_path.as_deref());
        let kiro_live = kiro_cli_bin
            .as_ref()
            .or(bin_info.as_ref())
            .map(|x| probe_kiro_live(&x.1))
            .unwrap_or_default();
        let scan = scanned_all.runtimes.get("kiro");
        let kiro_agents = scan.map(|s| s.agents.clone()).unwrap_or_default();
        let kiro_cfg_model = read_json(home.join(".kiro/settings/cli.json"))
            .and_then(|c| c.get("model").and_then(|v| v.as_str()).map(|s| s.trim().to_string()))
            .filter(|s| !s.is_empty());
        let kiro_models = dedupe_strings(
            kiro_live
                .models
                .into_iter()
                .chain(kiro_cfg_model.clone())
                .collect::<Vec<_>>(),
        );
        let has_kiro_dir = home.join(".kiro").exists()
            || project_dir.join(".kiro/agents").exists()
            || !kiro_agents.is_empty();
        let detected = resolved_path.is_some() || has_kiro_dir;
        if detected {
            detected_runtimes.push("kiro".to_string());
        }
        let mut obj = json!({
            "detected": detected,
            "ready": resolved_path.is_some(),
            "binary": bin,
            "resolvedPath": resolved_path,
            "version": version,
            "defaultModel": kiro_cfg_model.or(kiro_live.default_model).or_else(|| kiro_models.first().cloned()),
            "models": kiro_models,
            "agents": dedupe_strings(kiro_agents),
        });
        if !kiro_live.efforts.is_empty() {
            obj.as_object_mut()
                .unwrap()
                .insert("efforts".to_string(), json!(kiro_live.efforts));
        }
        runtimes.insert("kiro".to_string(), obj);
    }

    // 7. Openbot & Grokbot
    for (rt_id, cands) in [("openbot", &["openbot"][..]), ("grokbot", &["grokbot", "grok"][..])] {
        let bin_info = find_bin_with_info(cands);
        let bin = bin_info.as_ref().map(|x| x.0.clone());
        let resolved_path = bin_info.as_ref().map(|x| x.1.clone());
        let version = probe_version(resolved_path.as_deref());
        let scan = scanned_all.runtimes.get(rt_id);
        let scan_agents = dedupe_strings(scan.map(|s| s.agents.clone()).unwrap_or_default());
        let detected = resolved_path.is_some();
        if detected {
            detected_runtimes.push(rt_id.to_string());
        }
        let probed = resolved_path
            .as_deref()
            .map(|bp| probe_generic_cli_models(bp, Some(project_dir)))
            .unwrap_or_default();
        let mut cfg_models = Vec::new();
        let mut cfg_default: Option<String> = None;
        if let Some(cfg) = read_json(home.join(format!(".{rt_id}/config.json"))) {
            if let Some(m) = cfg
                .get("model")
                .and_then(|v| v.as_str())
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
            {
                cfg_default = Some(m.to_string());
                cfg_models.push(m.to_string());
            }
            if let Some(arr) = cfg.get("models").and_then(|v| v.as_array()) {
                for x in arr {
                    if let Some(s) = x.as_str().map(|s| s.trim()).filter(|s| !s.is_empty()) {
                        cfg_models.push(s.to_string());
                    }
                }
            }
        }
        let bot_models = if detected {
            dedupe_strings(
                probed
                    .models
                    .into_iter()
                    .chain(cfg_models)
                    .collect::<Vec<_>>(),
            )
        } else {
            Vec::new()
        };
        let bot_default = if detected {
            cfg_default
                .or(probed.default_model)
                .or_else(|| bot_models.first().cloned())
        } else {
            None
        };
        let mut obj = json!({
            "detected": detected,
            "ready": detected,
            "binary": bin,
            "resolvedPath": resolved_path,
            "version": version,
            "defaultModel": bot_default,
            "models": bot_models,
            "agents": scan_agents,
        });
        if !probed.efforts.is_empty() {
            obj.as_object_mut()
                .unwrap()
                .insert("efforts".to_string(), json!(probed.efforts));
        }
        runtimes.insert(rt_id.to_string(), obj);
    }

    // 8. Portable
    {
        let mut all_live = ollama_prefixed;
        let mut all_agents = Vec::new();
        for rt in runtimes.values() {
            if rt.get("detected").and_then(|v| v.as_bool()) == Some(true) {
                if let Some(arr) = rt.get("models").and_then(|v| v.as_array()) {
                    all_live.extend(arr.iter().filter_map(|v| v.as_str().map(String::from)));
                }
            }
            if let Some(arr) = rt.get("agents").and_then(|v| v.as_array()) {
                all_agents.extend(arr.iter().filter_map(|v| v.as_str().map(String::from)));
            }
        }
        let all_live = dedupe_strings(all_live);
        let all_agents = dedupe_strings(all_agents);
        runtimes.insert(
            "portable".to_string(),
            json!({
                "detected": false,
                "binary": Value::Null,
                "defaultModel": all_live.first().cloned(),
                "models": all_live,
                "agents": all_agents,
            }),
        );
    }

    // Optional agenticworkflow.config.json override
    let resolved_cfg = config_path
        .map(PathBuf::from)
        .unwrap_or_else(|| project_dir.join("agenticworkflow.config.json"));
    let user_cfg = read_json(resolved_cfg);
    if let Some(uc) = user_cfg.as_ref().and_then(|v| v.as_object()) {
        if let Some(uc_rts) = uc.get("runtimes").and_then(|v| v.as_object()) {
            for (rt_id, ov) in uc_rts {
                let Some(ov_obj) = ov.as_object() else {
                    continue;
                };
                let mut cur = runtimes
                    .get(rt_id)
                    .and_then(|v| v.as_object())
                    .cloned()
                    .unwrap_or_else(|| {
                        json!({ "detected": true, "binary": Value::Null, "models": [], "agents": [] })
                            .as_object()
                            .unwrap()
                            .clone()
                    });
                let cur_models: Vec<String> = cur
                    .get("models")
                    .and_then(|v| v.as_array())
                    .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                    .unwrap_or_default();
                let cur_agents: Vec<String> = cur
                    .get("agents")
                    .and_then(|v| v.as_array())
                    .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                    .unwrap_or_default();
                for (k, v) in ov_obj {
                    cur.insert(k.clone(), v.clone());
                }
                let det = ov_obj
                    .get("detected")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);
                cur.insert("detected".to_string(), Value::Bool(det));
                let mut ov_models: Vec<String> = ov_obj
                    .get("models")
                    .and_then(|v| v.as_array())
                    .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                    .unwrap_or_default();
                ov_models.extend(cur_models);
                cur.insert("models".to_string(), json!(dedupe_strings(ov_models)));
                let mut ov_agents: Vec<String> = ov_obj
                    .get("agents")
                    .and_then(|v| v.as_array())
                    .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                    .unwrap_or_default();
                ov_agents.extend(cur_agents);
                cur.insert("agents".to_string(), json!(dedupe_strings(ov_agents)));
                runtimes.insert(rt_id.clone(), Value::Object(cur));
                if det && rt_id != "portable" && !detected_runtimes.contains(rt_id) {
                    detected_runtimes.push(rt_id.clone());
                }
            }
        }
        if let Some(extra_m) = uc.get("models").and_then(|v| v.as_array()) {
            let mut m: Vec<String> = extra_m
                .iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect();
            if let Some(pm) = runtimes.get_mut("portable").and_then(|p| p.get_mut("models")) {
                if let Some(arr) = pm.as_array() {
                    m.extend(arr.iter().filter_map(|v| v.as_str().map(String::from)));
                }
                *pm = json!(dedupe_strings(m));
            }
        }
        if let Some(extra_a) = uc.get("agents").and_then(|v| v.as_array()) {
            let mut a: Vec<String> = extra_a
                .iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect();
            if let Some(pa) = runtimes.get_mut("portable").and_then(|p| p.get_mut("agents")) {
                if let Some(arr) = pa.as_array() {
                    a.extend(arr.iter().filter_map(|v| v.as_str().map(String::from)));
                }
                *pa = json!(dedupe_strings(a));
            }
        }
    }

    let default_runtime = user_cfg
        .as_ref()
        .and_then(|u| u.get("defaultRuntime"))
        .and_then(|v| v.as_str())
        .filter(|rt| runtimes.contains_key(*rt))
        .map(String::from)
        .or_else(|| detected_runtimes.first().cloned())
        .unwrap_or_else(|| "portable".to_string());

    let project_name = project_dir
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("project")
        .to_string();

    json!({
        "schemaVersion": spec_version,
        "generatedAt": Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        "projectName": project_name,
        "detectedRuntimes": detected_runtimes,
        "defaultRuntime": default_runtime,
        "localModels": { "ollama": ollama_models },
        "workspaceLists": scanned_all.workspace_lists,
        "runtimes": Value::Object(runtimes),
    })
}
