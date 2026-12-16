use crate::yaml_doc::{
    is_yaml_filename, normalize_workflow_doc, parse_yaml_to_json, strip_yaml_ext_and_ver,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleTriggerInfo {
    #[serde(rename = "type")]
    pub trigger_type: String,
    pub workflow_id: String,
    pub workflow_name: String,
    pub file_path: String,
    pub step_id: String,
    pub step_name: String,
    pub cron: String,
    pub timezone: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookTriggerInfo {
    #[serde(rename = "type")]
    pub trigger_type: String,
    pub workflow_id: String,
    pub workflow_name: String,
    pub file_path: String,
    pub step_id: String,
    pub step_name: String,
    pub path: String,
    pub event: Option<String>,
}

#[derive(Debug, Clone)]
pub struct TriggerWorkflowEntry {
    pub id: String,
    pub name: String,
    pub file_path: String,
    pub doc: Value,
    pub schedules: Vec<ScheduleTriggerInfo>,
    pub webhooks: Vec<WebhookTriggerInfo>,
}

#[derive(Debug, Clone)]
pub struct DiscoveredTriggersResult {
    pub workflows: Vec<TriggerWorkflowEntry>,
    pub schedules: Vec<ScheduleTriggerInfo>,
    pub webhooks: Vec<WebhookTriggerInfo>,
}

pub fn normalize_webhook_path(raw_path: &str) -> String {
    let mut p = raw_path.trim().to_string();
    if p.is_empty() {
        return String::new();
    }
    if !p.starts_with('/') {
        p = format!("/{p}");
    }
    if p.len() > 1 && p.ends_with('/') {
        p.pop();
    }
    p
}

pub fn matches_webhook_event(
    expected_event: Option<&str>,
    incoming_event: Option<&str>,
    body: &Value,
) -> bool {
    let Some(expected_raw) = expected_event.map(|s| s.trim()).filter(|s| !s.is_empty()) else {
        return true;
    };
    let Some(inc_raw) = incoming_event.map(|s| s.trim()).filter(|s| !s.is_empty()) else {
        return true;
    };
    let expected = expected_raw.to_ascii_lowercase();
    let incoming = inc_raw.to_ascii_lowercase();
    let action = body
        .get("action")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();

    let mut candidates = vec![incoming.clone()];
    if !action.is_empty() {
        candidates.push(format!("{incoming}.{action}"));
        candidates.push(format!("github.{incoming}.{action}"));
    }
    candidates.push(format!("github.{incoming}"));

    candidates.iter().any(|c| c == &expected)
}

fn collect_yaml_files_from_target(target: &Path, seen: &mut HashSet<PathBuf>) {
    let abs = std::fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
    if !abs.exists() {
        return;
    }
    if abs.is_file() {
        if abs
            .file_name()
            .and_then(|s| s.to_str())
            .map(is_yaml_filename)
            .unwrap_or(false)
        {
            seen.insert(abs);
        }
        return;
    }
    if !abs.is_dir() {
        return;
    }

    if let Ok(rd) = std::fs::read_dir(&abs) {
        for entry in rd.filter_map(|e| e.ok()) {
            let name = entry.file_name();
            let name_s = name.to_string_lossy();
            if name_s == ".git" || name_s == "node_modules" {
                continue;
            }
            let p = entry.path();
            if p.is_file() && is_yaml_filename(&name_s) {
                seen.insert(std::fs::canonicalize(&p).unwrap_or(p));
            }
        }
    }

    for sub in [".agenticWorkflows", "local-workflows"] {
        let sub_dir = abs.join(sub);
        if sub_dir != abs && sub_dir.is_dir() {
            if let Ok(rd) = std::fs::read_dir(&sub_dir) {
                for entry in rd.filter_map(|e| e.ok()) {
                    let p = entry.path();
                    if p.is_file()
                        && p.file_name()
                            .and_then(|s| s.to_str())
                            .map(is_yaml_filename)
                            .unwrap_or(false)
                    {
                        seen.insert(std::fs::canonicalize(&p).unwrap_or(p));
                    }
                }
            }
        }
    }
}

pub fn discover_triggerable_workflows(dirs: &[PathBuf]) -> DiscoveredTriggersResult {
    let targets: Vec<PathBuf> = if dirs.is_empty() {
        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        vec![cwd.join(".agenticWorkflows"), cwd.join("local-workflows")]
    } else {
        dirs.to_vec()
    };

    let mut seen = HashSet::new();
    for t in &targets {
        collect_yaml_files_from_target(t, &mut seen);
    }
    let mut sorted_files: Vec<PathBuf> = seen.into_iter().collect();
    sorted_files.sort();

    let mut workflows = Vec::new();
    let mut schedules = Vec::new();
    let mut webhooks = Vec::new();

    for file_path in sorted_files {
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
        let Some(steps_arr) = rec.get("steps").and_then(|v| v.as_array()) else {
            continue;
        };
        if steps_arr.is_empty() {
            continue;
        }

        let file_stem = file_path
            .file_name()
            .and_then(|s| s.to_str())
            .map(strip_yaml_ext_and_ver)
            .unwrap_or_else(|| "workflow".to_string());
        let doc = normalize_workflow_doc(parsed, file_path.parent());
        let wf_id = doc
            .pointer("/metadata/id")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| file_stem.clone());
        let wf_name = doc
            .pointer("/metadata/name")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| wf_id.clone());

        let fp_str = file_path.to_string_lossy().to_string();
        let mut wf_scheds = Vec::new();
        let mut wf_hooks = Vec::new();

        for step in doc.get("steps").and_then(|v| v.as_array()).into_iter().flatten() {
            let Some(sid) = step.get("id").and_then(|v| v.as_str()) else {
                continue;
            };
            let sname = step
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or(sid)
                .to_string();
            let Some(trig) = step.get("trigger").and_then(|v| v.as_object()) else {
                continue;
            };
            let t_type = trig.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if t_type == "schedule" {
                if let Some(cron) = trig
                    .get("cron")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                {
                    let tz = trig
                        .get("timezone")
                        .and_then(|v| v.as_str())
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                    let entry = ScheduleTriggerInfo {
                        trigger_type: "schedule".to_string(),
                        workflow_id: wf_id.clone(),
                        workflow_name: wf_name.clone(),
                        file_path: fp_str.clone(),
                        step_id: sid.to_string(),
                        step_name: sname,
                        cron,
                        timezone: tz,
                    };
                    schedules.push(entry.clone());
                    wf_scheds.push(entry);
                }
            } else if t_type == "webhook" {
                let raw_path = trig
                    .get("path")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty())
                    .map(String::from)
                    .unwrap_or_else(|| format!("/api/webhooks/{wf_id}"));
                let norm_path = normalize_webhook_path(&raw_path);
                let ev = trig
                    .get("event")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                let entry = WebhookTriggerInfo {
                    trigger_type: "webhook".to_string(),
                    workflow_id: wf_id.clone(),
                    workflow_name: wf_name.clone(),
                    file_path: fp_str.clone(),
                    step_id: sid.to_string(),
                    step_name: sname,
                    path: norm_path,
                    event: ev,
                };
                webhooks.push(entry.clone());
                wf_hooks.push(entry);
            }
        }

        workflows.push(TriggerWorkflowEntry {
            id: wf_id,
            name: wf_name,
            file_path: fp_str,
            doc,
            schedules: wf_scheds,
            webhooks: wf_hooks,
        });
    }

    DiscoveredTriggersResult {
        workflows,
        schedules,
        webhooks,
    }
}
