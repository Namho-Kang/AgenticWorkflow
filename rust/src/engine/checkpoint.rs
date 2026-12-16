use crate::engine::graph::collect_downstream_steps;
use crate::yaml_doc::{atomic_write, expand_user_path};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalCheckpoint {
    pub version: u32,
    pub run_id: String,
    pub workflow_id: String,
    pub file_path: Option<String>,
    pub mode: String,
    pub status: String,
    pub selected_provider: Option<String>,
    pub var_values: Map<String, Value>,
    pub step_status: Map<String, Value>,
    pub step_agents: Map<String, Value>,
    pub step_escalation: Map<String, Value>,
    pub completed_steps: Vec<String>,
    pub step_run_counts: HashMap<String, usize>,
    pub retry_counts: HashMap<String, usize>,
    pub current_step_id: Option<String>,
    pub updated_at: String,
}

fn clone_object(v: Option<&Value>) -> Map<String, Value> {
    v.and_then(|x| x.as_object()).cloned().unwrap_or_default()
}

fn normalize_count_map(v: Option<&Value>) -> HashMap<String, usize> {
    let mut out = HashMap::new();
    if let Some(obj) = v.and_then(|x| x.as_object()) {
        for (k, val) in obj {
            if let Some(n) = val.as_u64() {
                out.insert(k.clone(), n as usize);
            } else if let Some(f) = val.as_f64() {
                if f.is_finite() && f >= 0.0 {
                    out.insert(k.clone(), f as usize);
                }
            }
        }
    }
    out
}

pub fn normalize_checkpoint(raw: &Value, defaults: Option<&Value>) -> Option<CanonicalCheckpoint> {
    let obj = raw.as_object()?;
    let def_obj = defaults.and_then(|d| d.as_object());

    let raw_status = obj
        .get("status")
        .or_else(|| def_obj.and_then(|d| d.get("status")))
        .and_then(|v| v.as_str())
        .unwrap_or("failed");
    let status = if raw_status == "done" {
        "completed".to_string()
    } else {
        raw_status.to_string()
    };

    let raw_mode = obj
        .get("mode")
        .or_else(|| def_obj.and_then(|d| d.get("mode")))
        .and_then(|v| v.as_str())
        .unwrap_or("dry-run");
    let mode = if raw_mode == "live" {
        "live".to_string()
    } else {
        "dry-run".to_string()
    };

    let mut retry_counts = normalize_count_map(obj.get("edgeRetryCounts"));
    for (k, v) in normalize_count_map(obj.get("retryCounts")) {
        retry_counts.insert(k, v);
    }

    let step_agents = if obj.get("stepAgents").and_then(|v| v.as_object()).is_some() {
        clone_object(obj.get("stepAgents"))
    } else {
        clone_object(obj.get("stepTerminals"))
    };

    let completed_steps: Vec<String> = obj
        .get("completedSteps")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| match x {
                    Value::String(s) => Some(s.clone()),
                    other if !other.is_null() => Some(other.to_string()),
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default();

    let str_or = |key: &str, fb: &str| -> String {
        obj.get(key)
            .or_else(|| def_obj.and_then(|d| d.get(key)))
            .and_then(|v| v.as_str())
            .unwrap_or(fb)
            .to_string()
    };

    let opt_str = |key: &str| -> Option<String> {
        obj.get(key)
            .or_else(|| def_obj.and_then(|d| d.get(key)))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
    };

    let updated_at = obj
        .get("updatedAt")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));

    Some(CanonicalCheckpoint {
        version: 1,
        run_id: str_or("runId", ""),
        workflow_id: str_or("workflowId", ""),
        file_path: opt_str("filePath"),
        mode,
        status,
        selected_provider: opt_str("selectedProvider"),
        var_values: clone_object(obj.get("varValues")),
        step_status: clone_object(obj.get("stepStatus")),
        step_agents,
        step_escalation: clone_object(obj.get("stepEscalation")),
        completed_steps,
        step_run_counts: normalize_count_map(obj.get("stepRunCounts")),
        retry_counts,
        current_step_id: opt_str("currentStepId"),
        updated_at,
    })
}

pub fn create_checkpoint_payload(fields: &Value) -> CanonicalCheckpoint {
    let mut patched = fields.clone();
    if let Some(obj) = patched.as_object_mut() {
        let cur = obj.get("status").and_then(|v| v.as_str()).unwrap_or("");
        if cur.is_empty() {
            obj.insert("status".to_string(), Value::String("running".to_string()));
        } else if cur == "done" {
            obj.insert("status".to_string(), Value::String("completed".to_string()));
        }
    }
    normalize_checkpoint(&patched, Some(&json!({ "status": "running" }))).unwrap_or(
        CanonicalCheckpoint {
            version: 1,
            run_id: String::new(),
            workflow_id: String::new(),
            file_path: None,
            mode: "dry-run".to_string(),
            status: "running".to_string(),
            selected_provider: None,
            var_values: Map::new(),
            step_status: Map::new(),
            step_agents: Map::new(),
            step_escalation: Map::new(),
            completed_steps: Vec::new(),
            step_run_counts: HashMap::new(),
            retry_counts: HashMap::new(),
            current_step_id: None,
            updated_at: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        },
    )
}

pub fn checkpoint_file_path(dir: &Path) -> PathBuf {
    dir.join(".agenticWorkflows")
        .join(".runs")
        .join("latest.json")
}

pub fn load_checkpoint(dir: &Path, workflow_id: Option<&str>) -> Option<CanonicalCheckpoint> {
    let path = checkpoint_file_path(dir);
    let raw = std::fs::read_to_string(&path).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    let cp = normalize_checkpoint(&val, None)?;
    if cp.run_id.is_empty() {
        return None;
    }
    if let Some(req_id) = workflow_id.map(|s| s.trim().trim_start_matches("local:")).filter(|s| !s.is_empty()) {
        let cp_id = cp.workflow_id.trim().trim_start_matches("local:");
        if cp_id != req_id {
            return None;
        }
    }
    Some(cp)
}

pub fn save_checkpoint(dir: &Path, cp: &CanonicalCheckpoint) -> Result<(), String> {
    let path = checkpoint_file_path(dir);
    let text = serde_json::to_string_pretty(cp).map_err(|e| e.to_string())?;
    atomic_write(&path, &format!("{text}\n"))
}

pub fn resolve_checkpoint_dir(raw_dir: Option<&str>, fallback_root: &Path) -> PathBuf {
    match raw_dir.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        None => fallback_root.to_path_buf(),
        Some(raw) => {
            let expanded = expand_user_path(raw);
            if expanded.is_absolute() {
                expanded
            } else {
                fallback_root.join(expanded)
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RerunSeedState {
    pub is_partial_rerun: bool,
    pub downstream: HashSet<String>,
    pub completed_steps: Vec<String>,
    pub step_status: Map<String, Value>,
    pub step_agents: Map<String, Value>,
    pub step_escalation: Map<String, Value>,
    pub step_run_counts: HashMap<String, usize>,
    pub retry_counts: HashMap<String, usize>,
}

pub fn build_rerun_seed_state(
    doc: &Value,
    start_step_id: Option<&str>,
    prev_state: Option<&Value>,
) -> RerunSeedState {
    let steps = doc
        .get("steps")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let step_ids: Vec<String> = steps
        .iter()
        .filter_map(|s| s.get("id").and_then(|v| v.as_str()).map(String::from))
        .collect();
    let has_start = start_step_id
        .filter(|id| !id.is_empty())
        .map(|id| step_ids.iter().any(|s| s == id))
        .unwrap_or(false);

    let mut step_status = Map::new();
    let mut step_agents = Map::new();
    let mut step_escalation = Map::new();
    let mut step_run_counts = HashMap::new();
    let mut retry_counts = HashMap::new();
    let mut completed_steps = Vec::new();

    if !has_start {
        for id in &step_ids {
            step_status.insert(id.clone(), Value::String("idle".to_string()));
        }
        return RerunSeedState {
            is_partial_rerun: false,
            downstream: step_ids.into_iter().collect(),
            completed_steps,
            step_status,
            step_agents,
            step_escalation,
            step_run_counts,
            retry_counts,
        };
    }

    let start_id = start_step_id.unwrap();
    let downstream = collect_downstream_steps(&steps, start_id);
    let prev_obj = prev_state.and_then(|v| v.as_object());

    let mut prev_passed: HashSet<String> = HashSet::new();
    if let Some(arr) = prev_obj
        .and_then(|o| o.get("completedSteps"))
        .and_then(|v| v.as_array())
    {
        for x in arr {
            if let Some(s) = x.as_str().filter(|s| !s.is_empty()) {
                prev_passed.insert(s.to_string());
            }
        }
    }
    if let Some(st_map) = prev_obj
        .and_then(|o| o.get("stepStatus"))
        .and_then(|v| v.as_object())
    {
        for (k, v) in st_map {
            if v.as_str() == Some("passed") {
                prev_passed.insert(k.clone());
            }
        }
    }

    let prev_agents = prev_obj
        .and_then(|o| o.get("stepAgents").or_else(|| o.get("stepTerminals")))
        .and_then(|v| v.as_object());
    let prev_esc = prev_obj
        .and_then(|o| o.get("stepEscalation"))
        .and_then(|v| v.as_object());
    let prev_run_counts = prev_obj
        .and_then(|o| o.get("stepRunCounts"))
        .and_then(|v| v.as_object());

    for id in &step_ids {
        if !downstream.contains(id) && prev_passed.contains(id) {
            step_status.insert(id.clone(), Value::String("passed".to_string()));
            completed_steps.push(id.clone());
            if let Some(a) = prev_agents.and_then(|m| m.get(id)) {
                step_agents.insert(id.clone(), a.clone());
            }
            if let Some(e) = prev_esc.and_then(|m| m.get(id)) {
                step_escalation.insert(id.clone(), e.clone());
            }
            if let Some(c) = prev_run_counts.and_then(|m| m.get(id)).and_then(|v| v.as_u64()) {
                step_run_counts.insert(id.clone(), c as usize);
            }
        } else {
            step_status.insert(id.clone(), Value::String("idle".to_string()));
        }
    }

    let mut edge_owner: HashMap<String, String> = HashMap::new();
    for s in &steps {
        let Some(sid) = s.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        if let Some(on_fail) = s.pointer("/transitions/on_fail") {
            let list: Vec<&Value> = if let Some(a) = on_fail.as_array() {
                a.iter().collect()
            } else if on_fail.is_object() {
                vec![on_fail]
            } else {
                Vec::new()
            };
            for fe in list {
                if let Some(eid) = fe.get("id").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
                    edge_owner.insert(eid.to_string(), sid.to_string());
                }
            }
        }
    }

    if let Some(prev_retries) = prev_obj
        .and_then(|o| o.get("retryCounts"))
        .and_then(|v| v.as_object())
    {
        for (edge_key, val) in prev_retries {
            let owner = if let Some(idx) = edge_key.find("->") {
                edge_key[..idx].to_string()
            } else {
                edge_owner.get(edge_key).cloned().unwrap_or_default()
            };
            if !owner.is_empty() && !downstream.contains(&owner) {
                if let Some(n) = val.as_u64() {
                    if n > 0 {
                        retry_counts.insert(edge_key.clone(), n as usize);
                    }
                }
            }
        }
    }

    RerunSeedState {
        is_partial_rerun: !completed_steps.is_empty(),
        downstream,
        completed_steps,
        step_status,
        step_agents,
        step_escalation,
        step_run_counts,
        retry_counts,
    }
}

pub fn resolve_resume_start_step(doc: &Value, cp: &CanonicalCheckpoint) -> Option<String> {
    let steps = doc.get("steps")?.as_array()?;
    let completed: HashSet<&str> = cp.completed_steps.iter().map(String::as_str).collect();

    if let Some(cur) = cp
        .current_step_id
        .as_deref()
        .filter(|id| !id.is_empty() && !completed.contains(*id))
    {
        if steps.iter().any(|s| s.get("id").and_then(|v| v.as_str()) == Some(cur)) {
            return Some(cur.to_string());
        }
    }

    for s in steps {
        let Some(sid) = s.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        if !completed.contains(sid) {
            let st = cp
                .step_status
                .get(sid)
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if matches!(st, "waiting_human" | "running" | "failed" | "escalated" | "blocked") {
                return Some(sid.to_string());
            }
        }
    }

    // BFS from entry step over on_pass edges
    let step_map: HashMap<&str, &Value> = steps
        .iter()
        .filter_map(|s| s.get("id").and_then(|v| v.as_str()).map(|id| (id, s)))
        .collect();
    let entry_id = steps
        .iter()
        .find(|s| {
            matches!(
                s.pointer("/trigger/type").and_then(|v| v.as_str()),
                Some("manual" | "schedule" | "webhook")
            )
        })
        .or_else(|| steps.first())
        .and_then(|s| s.get("id").and_then(|v| v.as_str()));

    if let Some(eid) = entry_id {
        let mut queue = VecDeque::new();
        let mut visited = HashSet::new();
        queue.push_back(eid);
        visited.insert(eid);
        while let Some(cur) = queue.pop_front() {
            if !completed.contains(cur) {
                return Some(cur.to_string());
            }
            if let Some(s) = step_map.get(cur) {
                if let Some(on_pass) = s.pointer("/transitions/on_pass") {
                    let edges: Vec<&Value> = if let Some(a) = on_pass.as_array() {
                        a.iter().collect()
                    } else if on_pass.is_object() {
                        vec![on_pass]
                    } else {
                        Vec::new()
                    };
                    for e in edges {
                        if let Some(par) = e.get("parallel").and_then(|v| v.as_array()) {
                            for p in par {
                                if let Some(t) = p.as_str() {
                                    if step_map.contains_key(t) && visited.insert(t) {
                                        queue.push_back(t);
                                    }
                                }
                            }
                        } else if let Some(g) = e.get("goto").and_then(|v| v.as_str()) {
                            if step_map.contains_key(g) && visited.insert(g) {
                                queue.push_back(g);
                            }
                        }
                    }
                }
            }
        }
    }

    steps
        .iter()
        .filter_map(|s| s.get("id").and_then(|v| v.as_str()))
        .find(|sid| !completed.contains(*sid))
        .map(String::from)
}
