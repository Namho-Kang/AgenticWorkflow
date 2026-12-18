use crate::engine::expr::{dedupe_strings, get_step_executor_provider};
use crate::spec::{load_runtime_registry, read_default_spec_version, SKILL_AUTHOR_MD, SKILL_RUNNER_MD};
use crate::yaml_doc::{atomic_write, home_dir, parse_yaml_to_json, slugify_workflow_id};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

fn as_arr(v: Option<&Value>) -> Vec<Value> {
    match v {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(a)) => a.clone(),
        Some(other) => vec![other.clone()],
    }
}

pub fn escape_yaml_scalar(s: &str) -> String {
    let special = Regex::new(r#"[:#\[\]{},&*!?|>'"%@`\n]"#).unwrap();
    if s.is_empty() || s.trim() != s || special.is_match(s) {
        serde_json::to_string(s).unwrap_or_else(|_| format!("\"{s}\""))
    } else {
        s.to_string()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StepResolutionValue {
    pub value: String,
    pub mapped_from: Option<String>,
    pub orchestrator_managed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StepResolution {
    pub step: Value,
    pub model: StepResolutionValue,
    pub effort: StepResolutionValue,
}

pub fn infer_known_model_tier(raw_model: &str, all_runtimes: Option<&Value>) -> Option<&'static str> {
    if raw_model.is_empty() {
        return None;
    }
    let mut is_built_in = false;
    let mut has_runtimes = false;
    if let Some(rts) = all_runtimes {
        let iter_vals: Vec<Value> = if let Some(arr) = rts.as_array() {
            arr.clone()
        } else if let Some(obj) = rts.as_object() {
            obj.values().cloned().collect()
        } else {
            Vec::new()
        };
        has_runtimes = !iter_vals.is_empty();
        for rt in &iter_vals {
            if rt
                .get("models")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().any(|x| x.as_str() == Some(raw_model)))
                .unwrap_or(false)
            {
                is_built_in = true;
            }
            if let Some(tm) = rt.get("modelTierMap").and_then(|v| v.as_object()) {
                for (tier, mn) in tm {
                    if mn.as_str() == Some(raw_model) {
                        return match tier.as_str() {
                            "fast" => Some("fast"),
                            "balanced" => Some("balanced"),
                            "reasoning" => Some("reasoning"),
                            _ => None,
                        };
                    }
                }
            }
        }
    }
    if has_runtimes && !is_built_in {
        return None;
    }
    let lower = raw_model.to_ascii_lowercase();
    let r_re = Regex::new(r"opus|sol|o3|pro|carbon|grok-4(?!-fast)|deepseek-r1|reasoning|best").unwrap();
    let f_re = Regex::new(r"haiku|flash_lite|hydrogen|terra|mini|fast").unwrap();
    if r_re.is_match(&lower) {
        return Some("reasoning");
    }
    if f_re.is_match(&lower) {
        return Some("fast");
    }
    if is_built_in {
        Some("balanced")
    } else {
        None
    }
}

pub fn resolve_model_for_runtime(
    step: &Value,
    profile: &Value,
    all_runtimes: Option<&Value>,
) -> StepResolutionValue {
    let raw_model = step
        .pointer("/executor/model")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let policy = step
        .pointer("/executor/modelPolicy")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();

    if raw_model == "orchestrator" {
        return StepResolutionValue {
            value: "orchestrator".to_string(),
            mapped_from: None,
            orchestrator_managed: true,
        };
    }
    if !raw_model.is_empty() {
        let in_prof = profile
            .get("models")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().any(|x| x.as_str() == Some(raw_model.as_str())))
            .unwrap_or(false);
        if in_prof {
            return StepResolutionValue {
                value: raw_model,
                mapped_from: None,
                orchestrator_managed: false,
            };
        }
        if let Some(alias) = profile
            .pointer(&format!("/modelAliasMap/{raw_model}"))
            .and_then(|v| v.as_str())
        {
            return StepResolutionValue {
                value: alias.to_string(),
                mapped_from: Some(raw_model),
                orchestrator_managed: false,
            };
        }
        if let Some(tier) = infer_known_model_tier(&raw_model, all_runtimes) {
            let target = profile
                .pointer(&format!("/modelTierMap/{tier}"))
                .or_else(|| profile.get("defaultModel"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if !target.is_empty() && target != raw_model {
                return StepResolutionValue {
                    value: target.to_string(),
                    mapped_from: Some(raw_model),
                    orchestrator_managed: false,
                };
            }
        }
        return StepResolutionValue {
            value: raw_model,
            mapped_from: None,
            orchestrator_managed: false,
        };
    }
    if !policy.is_empty() {
        if let Some(t) = profile
            .pointer(&format!("/modelTierMap/{policy}"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        {
            return StepResolutionValue {
                value: t.to_string(),
                mapped_from: Some(format!("policy:{policy}")),
                orchestrator_managed: false,
            };
        }
    }
    let def_m = profile
        .get("defaultModel")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("default")
        .to_string();
    StepResolutionValue {
        value: def_m,
        mapped_from: Some("default".to_string()),
        orchestrator_managed: false,
    }
}

pub fn resolve_effort_for_runtime(
    step: &Value,
    profile: &Value,
    resolved_model: Option<&StepResolutionValue>,
) -> StepResolutionValue {
    let owned_model;
    let eff_model = match resolved_model {
        Some(m) => m,
        None => {
            owned_model = resolve_model_for_runtime(step, profile, None);
            &owned_model
        }
    };
    let no_eff = profile
        .get("noEffortModels")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().any(|x| x.as_str() == Some(eff_model.value.as_str())))
        .unwrap_or(false);
    if no_eff {
        return StepResolutionValue {
            value: "auto".to_string(),
            mapped_from: None,
            orchestrator_managed: true,
        };
    }
    let raw_eff = step
        .pointer("/executor/effort")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if raw_eff == "orchestrator" || raw_eff == "auto" {
        return StepResolutionValue {
            value: raw_eff,
            mapped_from: None,
            orchestrator_managed: true,
        };
    }
    if !raw_eff.is_empty() {
        let supported = profile
            .get("efforts")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().any(|x| x.as_str() == Some(raw_eff.as_str())))
            .unwrap_or(false);
        if supported {
            return StepResolutionValue {
                value: raw_eff,
                mapped_from: None,
                orchestrator_managed: false,
            };
        }
        if let Some(fb) = profile
            .pointer(&format!("/effortFallbackMap/{raw_eff}"))
            .and_then(|v| v.as_str())
        {
            return StepResolutionValue {
                value: fb.to_string(),
                mapped_from: Some(raw_eff),
                orchestrator_managed: false,
            };
        }
    }
    let def_e = profile
        .get("defaultEffort")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("medium")
        .to_string();
    StepResolutionValue {
        value: def_e,
        mapped_from: Some(if raw_eff.is_empty() {
            "default".to_string()
        } else {
            raw_eff
        }),
        orchestrator_managed: false,
    }
}

pub fn merge_marked_section(existing: &str, marker_id: &str, section_content: &str) -> String {
    let start_tag = format!("<!-- {marker_id}:start -->");
    let end_tag = format!("<!-- {marker_id}:end -->");
    let block = format!("{start_tag}\n{}\n{end_tag}", section_content.trim());

    if let Some(start_idx) = existing.find(&start_tag) {
        if let Some(rel_end) = existing[start_idx..].find(&end_tag) {
            let end_idx = start_idx + rel_end;
            if end_idx > start_idx {
                let before = existing[..start_idx].trim_end();
                let after = existing[end_idx + end_tag.len()..].trim_start();
                let parts: Vec<&str> = [before, &block, after]
                    .into_iter()
                    .filter(|s| !s.is_empty())
                    .collect();
                return format!("{}\n", parts.join("\n\n"));
            }
        }
    }
    let trimmed = existing.trim_end();
    if trimmed.is_empty() {
        format!("{block}\n")
    } else {
        format!("{trimmed}\n\n{block}\n")
    }
}

struct ChatCmdInfo {
    command: String,
    file_path: String,
}

fn get_step_chat_command(wf_id: &str, step_id: &str, runtime_id: &str) -> ChatCmdInfo {
    let clean_re = Regex::new(r"[^a-zA-Z0-9_-]").unwrap();
    let safe_wf = clean_re.replace_all(if wf_id.is_empty() { "workflow" } else { wf_id }, "-").into_owned();
    let safe_step = clean_re.replace_all(step_id, "-").into_owned();
    let slug = if safe_step.is_empty() {
        format!("wf-{safe_wf}")
    } else {
        format!("wf-{safe_wf}-{safe_step}")
    };
    let rt = runtime_id.trim().to_ascii_lowercase();
    match rt.as_str() {
        "kiro" => ChatCmdInfo {
            command: format!("@{slug}"),
            file_path: format!(".kiro/prompts/{slug}.md"),
        },
        "opencode" => ChatCmdInfo {
            command: format!("/{slug}"),
            file_path: format!(".opencode/commands/{slug}.md"),
        },
        "antigravity" => ChatCmdInfo {
            command: format!("/{slug}"),
            file_path: format!(".agents/workflows/{slug}.md"),
        },
        "codex" => ChatCmdInfo {
            command: format!("/prompts:{slug}"),
            file_path: format!(".codex/prompts/{slug}.md"),
        },
        "hermes" => ChatCmdInfo {
            command: if safe_step.is_empty() {
                format!("Run workflow {safe_wf}")
            } else {
                format!("Run step {step_id} of {safe_wf}")
            },
            file_path: if safe_step.is_empty() {
                format!(".hermes/skills/{safe_wf}/SKILL.md")
            } else {
                format!(".hermes/skills/{safe_wf}/steps/{safe_step}.md")
            },
        },
        _ => ChatCmdInfo {
            command: format!("/{slug}"),
            file_path: format!(".claude/commands/{slug}.md"),
        },
    }
}

fn summarize_step_contract(
    step: &Value,
    resolved_model: &StepResolutionValue,
    resolved_effort: &StepResolutionValue,
    workflow_path: &str,
    workflow_dir: &str,
) -> String {
    let sid = step.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let sname = step
        .get("name")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(sid);
    let inputs = as_arr(step.get("inputs"));
    let required_inputs: Vec<&Value> = inputs
        .iter()
        .filter(|i| i.get("required").and_then(|v| v.as_bool()) != Some(false))
        .collect();
    let retry_inputs: Vec<&Value> = inputs
        .iter()
        .filter(|i| {
            i.get("required").and_then(|v| v.as_bool()) == Some(false)
                && i.get("from").and_then(|v| v.as_str()).unwrap_or("").is_empty()
                && i.get("source").and_then(|v| v.as_str()).unwrap_or("").is_empty()
        })
        .collect();
    let verifications = as_arr(step.get("verification"));
    let outputs = as_arr(step.get("outputs"));
    let on_pass = as_arr(step.pointer("/transitions/on_pass"));
    let on_fail = as_arr(step.pointer("/transitions/on_fail"));

    let mut lines = Vec::new();
    if let Some(uses) = step.get("uses").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
        lines.push(format!(
            "Invoke reusable sub-workflow `{uses}` for step **{sname}** (`{sid}`)."
        ));
        if let Some(wm) = step.get("with").and_then(|v| v.as_object()).filter(|m| !m.is_empty()) {
            lines.push(String::new());
            lines.push("## Sub-workflow Inputs (`with`)".to_string());
            for (k, v) in wm {
                let vs = match v {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                };
                lines.push(format!("- `{k}`: `{vs}`"));
            }
        }
    } else {
        lines.push(format!(
            "You execute the **{sname}** (`{sid}`) step of `{workflow_path}`."
        ));
        lines.push(String::new());
        lines.push("## Executor".to_string());
        let exp_prov = get_step_executor_provider(step);
        if !exp_prov.is_empty() {
            lines.push(format!("- Provider: `{exp_prov}` (step override)"));
        }
        let agent_val = step
            .pointer("/executor/agent")
            .or_else(|| step.pointer("/executor/role"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(sid);
        let orch_ag = if agent_val == "orchestrator" || agent_val == "auto" {
            " (orchestrator decides dynamically)"
        } else {
            ""
        };
        lines.push(format!("- Role/Agent: `{agent_val}`{orch_ag}"));
        let m_note = if resolved_model.orchestrator_managed {
            " (orchestrator decides dynamically)".to_string()
        } else if let Some(ref mf) = resolved_model.mapped_from {
            format!(" (mapped from `{mf}`)")
        } else {
            String::new()
        };
        lines.push(format!("- Model: `{}`{m_note}", resolved_model.value));
        let e_note = if resolved_effort.orchestrator_managed {
            " (orchestrator decides dynamically)".to_string()
        } else if let Some(ref mf) = resolved_effort.mapped_from {
            format!(" (mapped from `{mf}`)")
        } else {
            String::new()
        };
        lines.push(format!("- Effort: `{}`{e_note}", resolved_effort.value));
    }

    if step.pointer("/execution/mode").and_then(|v| v.as_str()) == Some("for_each") {
        lines.push(String::new());
        lines.push("## Parallel Execution (`for_each`)".to_string());
        let items_s = step.pointer("/execution/items").and_then(|v| v.as_str()).unwrap_or("");
        let ik_note = step
            .pointer("/execution/item_key")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|k| format!(" (field: `{k}`)"))
            .unwrap_or_default();
        lines.push(format!("- Source list: `{items_s}`{ik_note}"));
        if let Some(df) = step.pointer("/execution/dependency_field").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
            lines.push(format!(
                "- Dependency field: `{df}` (run independent items in parallel; wait for prerequisites when set)"
            ));
        } else {
            lines.push("- Dependencies: none (all items may execute in parallel)".to_string());
        }
        if let Some(mc) = step.pointer("/execution/max_concurrency").and_then(|v| v.as_u64()) {
            lines.push(format!("- Max concurrency: `{mc}`"));
        }
    }

    if let Some(instr) = step.get("instructions").and_then(|v| v.as_str()).map(|s| s.trim()).filter(|s| !s.is_empty()) {
        lines.push(String::new());
        lines.push("## Step Instructions".to_string());
        lines.push(instr.to_string());
    }

    lines.push(String::new());
    lines.push("## Inputs".to_string());
    if required_inputs.is_empty() {
        lines.push("- Required: none".to_string());
    } else {
        for inp in &required_inputs {
            let iname = inp.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let origin = if let Some(f) = inp.get("from").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                format!("from `{f}`")
            } else if let Some(s) = inp.get("source").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                format!("source `{s}`")
            } else {
                "required".to_string()
            };
            let loc = if let Some(p) = inp.get("path").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                format!(", file: `{p}`")
            } else {
                let d = inp.get("dir").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or(workflow_dir);
                if d.is_empty() { String::new() } else { format!(", dir: `{d}`") }
            };
            lines.push(format!("- Required: `{iname}` ({origin}{loc})"));
        }
    }
    if !retry_inputs.is_empty() {
        let opt_list: Vec<String> = retry_inputs
            .iter()
            .filter_map(|i| i.get("name").and_then(|v| v.as_str()).map(|n| format!("`{n}`")))
            .collect();
        lines.push(format!("- Optional inputs (read if present, skip if missing): {}", opt_list.join(", ")));
    }

    if !verifications.is_empty() {
        lines.push(String::new());
        lines.push("## Verification Gates".to_string());
        for v in &verifications {
            let vtype = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
            let vid = v.get("id").and_then(|x| x.as_str()).unwrap_or("");
            if vtype == "deterministic" {
                let cmd = v.get("command").or_else(|| v.get("rule")).and_then(|x| x.as_str()).unwrap_or("");
                let exp = v.get("expectExitCode").and_then(|x| x.as_i64()).unwrap_or(0);
                lines.push(format!(
                    "- [Shell Command] `{}`: run `{cmd}` (expect exit code `{exp}`)",
                    if vid.is_empty() { "check" } else { vid }
                ));
            } else if vtype == "judge" {
                let crit = v.get("rubric").or_else(|| v.get("rule")).and_then(|x| x.as_str()).unwrap_or("");
                lines.push(format!(
                    "- [AI Review] `{}`: {crit}",
                    if vid.is_empty() { "judge" } else { vid }
                ));
            } else if vtype == "human" {
                let msg = v.get("message").and_then(|x| x.as_str()).unwrap_or("Require human approval before continuing.");
                lines.push(format!(
                    "- [Human Approval] `{}`: {msg}",
                    if vid.is_empty() { "approval" } else { vid }
                ));
            }
        }
    }

    lines.push(String::new());
    lines.push("## Outputs".to_string());
    for out in &outputs {
        let oname = out.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let loc = if let Some(p) = out.get("path").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
            format!(" (path: `{p}`)")
        } else {
            let d = out.get("dir").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or(workflow_dir);
            if d.is_empty() { String::new() } else { format!(" (save to: `{d}`)") }
        };
        let mode_tag = if out.get("mode").and_then(|v| v.as_str()) == Some("update") {
            " [updates existing input]"
        } else {
            ""
        };
        lines.push(format!("- `{oname}`{mode_tag}{loc}"));
    }

    lines.push(String::new());
    lines.push("## Transitions & Loop Bounds".to_string());
    if let Some(j) = step.pointer("/trigger/join").and_then(|v| v.as_str()) {
        lines.push(format!("- Incoming join mode: `{j}`"));
    }
    for edge in &on_pass {
        let when_note = edge
            .get("when")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|w| format!(" when `{w}`"))
            .unwrap_or_default();
        if let Some(par) = edge.get("parallel").and_then(|v| v.as_array()) {
            let ts: Vec<String> = par
                .iter()
                .filter_map(|t| t.as_str().map(|s| format!("`{s}`")))
                .collect();
            lines.push(format!("- On pass{when_note}: run in parallel → {}", ts.join(" + ")));
        } else {
            let goto = edge.get("goto").and_then(|v| v.as_str()).unwrap_or("");
            lines.push(format!("- On pass{when_note}: goto `{goto}`"));
        }
    }
    for edge in &on_fail {
        let when_note = edge
            .get("when")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|w| format!(" when `{w}`"))
            .unwrap_or_default();
        let goto = edge.get("goto").and_then(|v| v.as_str()).unwrap_or("");
        let max_str = edge
            .pointer("/bounds/max")
            .and_then(|v| v.as_u64())
            .map(|m| format!("max {m}"))
            .unwrap_or_else(|| "bounded".to_string());
        let inject_str = edge
            .get("inject")
            .and_then(|v| v.as_object())
            .map(|m| {
                let ks: Vec<String> = m.keys().map(|k| format!("`{k}`")).collect();
                format!(" · inject {}", ks.join(", "))
            })
            .unwrap_or_default();
        let mut esc_parts = Vec::new();
        if let Some(em) = edge.pointer("/escalate/model").and_then(|v| v.as_str()) {
            esc_parts.push(format!("model={em}"));
        }
        if let Some(ee) = edge.pointer("/escalate/effort").and_then(|v| v.as_str()) {
            esc_parts.push(format!("effort={ee}"));
        }
        let esc_str = if esc_parts.is_empty() {
            String::new()
        } else {
            format!(" · escalate ({})", esc_parts.join(", "))
        };
        let exh_str = edge
            .pointer("/onExhausted/goto")
            .and_then(|v| v.as_str())
            .map(|g| format!(" · onExhausted → `{g}`"))
            .unwrap_or_default();
        lines.push(format!(
            "- On fail{when_note}: goto `{goto}` ({max_str}{inject_str}{esc_str}{exh_str})"
        ));
    }

    let retry_instr = step
        .get("retry_instruction")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    if !retry_inputs.is_empty() || retry_instr.is_some() {
        let rline = retry_instr.map(String::from).unwrap_or_else(|| {
            let names: Vec<&str> = retry_inputs
                .iter()
                .filter_map(|i| i.get("name").and_then(|v| v.as_str()))
                .collect();
            format!(
                "On retry: review the injected feedback ({}) and fix the root cause before re-verifying.",
                names.join(", ")
            )
        });
        lines.push(String::new());
        lines.push(format!("> **Retry appendix**: {rline}"));
    }

    lines.join("\n")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallPlanFile {
    pub path: String,
    pub mode: String, // "write" | "merge-section"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub marker_id: Option<String>,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallPlan {
    pub wf_id: String,
    pub wf_name: String,
    pub workflow_path: String,
    pub step_resolutions: Vec<StepResolution>,
    pub files: Vec<InstallPlanFile>,
}

pub fn generate_install_plan(
    doc: &Value,
    raw_yaml: &str,
    profile: &Value,
    all_runtimes: Option<&Value>,
) -> InstallPlan {
    let raw_wf_id = doc
        .pointer("/metadata/id")
        .and_then(|v| v.as_str())
        .unwrap_or("workflow");
    let clean_re = Regex::new(r"[^a-zA-Z0-9_-]").unwrap();
    let wf_id = clean_re.replace_all(raw_wf_id, "-").into_owned();
    let wf_name = doc
        .pointer("/metadata/name")
        .and_then(|v| v.as_str())
        .unwrap_or(&wf_id)
        .to_string();
    let steps = doc
        .get("steps")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let workflow_path = profile
        .pointer("/install/workflowPath")
        .and_then(|v| v.as_str())
        .unwrap_or(".agenticWorkflows/{workflowId}.yaml")
        .replace("{workflowId}", &wf_id);

    let step_resolutions: Vec<StepResolution> = steps
        .into_iter()
        .map(|step| {
            let model = resolve_model_for_runtime(&step, profile, all_runtimes);
            let effort = resolve_effort_for_runtime(&step, profile, Some(&model));
            StepResolution {
                step,
                model,
                effort,
            }
        })
        .collect();

    let mut files = Vec::new();
    files.push(InstallPlanFile {
        path: workflow_path.clone(),
        mode: "write".to_string(),
        marker_id: None,
        content: if raw_yaml.ends_with('\n') {
            raw_yaml.to_string()
        } else {
            format!("{raw_yaml}\n")
        },
    });

    let rt_id = profile.get("id").and_then(|v| v.as_str()).unwrap_or("portable");
    let rt_name = profile.get("name").and_then(|v| v.as_str()).unwrap_or(rt_id);
    let strategy = profile
        .pointer("/install/strategy")
        .and_then(|v| v.as_str())
        .unwrap_or("portable");
    let wf_dir = doc
        .pointer("/workspace/dir")
        .and_then(|v| v.as_str())
        .unwrap_or("");

    let full_chat = get_step_chat_command(&wf_id, "", rt_id);
    let rows: Vec<String> = step_resolutions
        .iter()
        .map(|sr| {
            let sid = sr.step.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let sname = sr.step.get("name").and_then(|v| v.as_str()).unwrap_or(sid);
            let uses = sr.step.get("uses").and_then(|v| v.as_str());
            let exec_cell = uses
                .map(|u| format!("uses: {u}"))
                .unwrap_or_else(|| format!("`{}`", sr.model.value));
            let eff_cell = if uses.is_some() {
                "—".to_string()
            } else {
                format!("`{}`", sr.effort.value)
            };
            let pass_t: Vec<String> = as_arr(sr.step.pointer("/transitions/on_pass"))
                .iter()
                .filter_map(|e| {
                    if let Some(p) = e.get("parallel").and_then(|v| v.as_array()) {
                        let list: Vec<&str> = p.iter().filter_map(|x| x.as_str()).collect();
                        Some(format!("parallel({})", list.join(" + ")))
                    } else {
                        e.get("goto").and_then(|v| v.as_str()).map(String::from)
                    }
                })
                .collect();
            let pass_str = if pass_t.is_empty() {
                "END".to_string()
            } else {
                pass_t.join(", ")
            };
            let fail_t: Vec<String> = as_arr(sr.step.pointer("/transitions/on_fail"))
                .iter()
                .filter_map(|e| {
                    let g = e.get("goto").and_then(|v| v.as_str())?;
                    let max_n = e.pointer("/bounds/max").and_then(|v| v.as_u64()).map(|n| format!(" (max {n})")).unwrap_or_default();
                    let em = e.pointer("/escalate/model").and_then(|v| v.as_str());
                    let ee = e.pointer("/escalate/effort").and_then(|v| v.as_str());
                    let esc_parts: Vec<&str> = [em, ee].into_iter().flatten().collect();
                    let esc_s = if esc_parts.is_empty() { String::new() } else { format!(" ↑{}", esc_parts.join("/")) };
                    Some(format!("{g}{max_n}{esc_s}"))
                })
                .collect();
            let fail_str = if fail_t.is_empty() {
                "—".to_string()
            } else {
                fail_t.join(", ")
            };
            format!("| `{sid}` | {sname} | {exec_cell} | {eff_cell} | {pass_str} | {fail_str} |")
        })
        .collect();

    let step_cmd_rows: Vec<String> = step_resolutions
        .iter()
        .map(|sr| {
            let sid = sr.step.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let sname = sr.step.get("name").and_then(|v| v.as_str()).unwrap_or(sid);
            let cmd = get_step_chat_command(&wf_id, sid, rt_id);
            format!("| `{sid}` | {sname} | `{}` | `{}` |", cmd.command, cmd.file_path)
        })
        .collect();

    let mut ov_lines = vec![
        format!("## AgenticWorkflow: {wf_name} (`{wf_id}`)"),
        String::new(),
        format!("- Source of truth: `{workflow_path}`"),
        format!("- Runtime profile: **{rt_name}** (`{rt_id}`)"),
        format!("- Full workflow command: `{}`", full_chat.command),
        String::new(),
        "| Step ID | Name | Model | Effort | On Pass | On Fail |".to_string(),
        "| :--- | :--- | :--- | :--- | :--- | :--- |".to_string(),
    ];
    ov_lines.extend(rows);
    ov_lines.extend([
        String::new(),
        "### Per-Step Execution Commands (Single Step Only)".to_string(),
        "| Step ID | Name | Chat Command | Prompt File |".to_string(),
        "| :--- | :--- | :--- | :--- |".to_string(),
    ]);
    ov_lines.extend(step_cmd_rows);
    ov_lines.extend([
        String::new(),
        "### Execution Rules".to_string(),
        "- Execute steps strictly in workflow order and do not advance until every `verification` gate passes.".to_string(),
        "- Substitute `{var}` placeholders across `workspace.dir` and every input/output `name`, `dir`, and `path`, and verify every declared `outputs` file exists on disk before marking a step passed (missing output files MUST fail the step).".to_string(),
        "- To run a **single step only**, invoke its per-step command above (or ask the agent to run only that step): execute only that step and its verification gates, then stop and report the next transition.".to_string(),
        "- On `on_fail`, inject failure artifacts into the target step's `required: false` slots and never exceed `bounds.max`.".to_string(),
        "- When `bounds.max` is reached, immediately follow `onExhausted` (`HUMAN_ESCALATION` or `ABORT`).".to_string(),
    ]);
    if rt_id == "claude-code" && step_resolutions.iter().any(|r| r.effort.value == "ultracode") {
        ov_lines.push("- Steps marked `effort: ultracode` run at `xhigh` reasoning with autonomous multi-subagent orchestration (`/effort ultracode`).".to_string());
    }
    let overview_md = ov_lines.join("\n");

    let build_step_contracts = |ref_path: &str| -> String {
        step_resolutions
            .iter()
            .map(|sr| {
                let sid = sr.step.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let sname = sr.step.get("name").and_then(|v| v.as_str()).unwrap_or(sid);
                format!(
                    "### Step: `{sid}` ({sname})\n\n{}",
                    summarize_step_contract(&sr.step, &sr.model, &sr.effort, ref_path, wf_dir)
                )
            })
            .collect::<Vec<_>>()
            .join("\n\n---\n\n")
    };

    match strategy {
        "claude-code" | "codex" | "opencode" => {
            let entry = profile
                .pointer("/install/entrypointFile")
                .and_then(|v| v.as_str())
                .unwrap_or("AGENTS.md")
                .to_string();
            let details = build_step_contracts(&workflow_path);
            files.push(InstallPlanFile {
                path: entry,
                mode: "merge-section".to_string(),
                marker_id: Some(format!("agenticworkflow:{wf_id}")),
                content: format!("{overview_md}\n\n## Step Contracts\n\n{details}\n"),
            });
        }
        "antigravity" | "hermes" => {
            let skill_dir = profile
                .pointer("/install/skillDir")
                .and_then(|v| v.as_str())
                .unwrap_or(".agents/skills/{workflowId}")
                .replace("{workflowId}", &wf_id);
            let ref_p = if strategy == "antigravity" {
                "references/workflow.yaml"
            } else {
                &workflow_path
            };
            let details = build_step_contracts(ref_p);
            let default_desc = if strategy == "antigravity" {
                format!("Executes the {wf_name} AgenticWorkflow pipeline.")
            } else {
                format!("Hermes Agent skill for {wf_name}")
            };
            let desc = doc
                .pointer("/metadata/description")
                .and_then(|v| v.as_str())
                .unwrap_or(&default_desc);
            let skill_md = format!(
                "---\nname: {wf_id}\ndescription: {}\n---\n\n{overview_md}\n\n## Step Contracts\n\n{details}\n",
                escape_yaml_scalar(desc)
            );
            files.push(InstallPlanFile {
                path: format!("{skill_dir}/SKILL.md"),
                mode: "write".to_string(),
                marker_id: None,
                content: skill_md,
            });
        }
        "kiro" => {
            let steering_path = profile
                .pointer("/install/steeringPath")
                .and_then(|v| v.as_str())
                .unwrap_or(".kiro/steering/{workflowId}.md")
                .replace("{workflowId}", &wf_id);
            let details = build_step_contracts(&workflow_path);
            files.push(InstallPlanFile {
                path: steering_path,
                mode: "write".to_string(),
                marker_id: None,
                content: format!("# Kiro Workflow Steering\n\n{overview_md}\n\n## Step Contracts\n\n{details}\n"),
            });
        }
        "bot-adapter" => {
            let adapter_path = profile
                .pointer("/install/adapterPath")
                .and_then(|v| v.as_str())
                .unwrap_or(".openbot/workflows/{workflowId}.adapter.yaml")
                .replace("{workflowId}", &wf_id);
            let mut y_lines = vec![
                format!("# {rt_name} adapter generated from AgenticWorkflow"),
                format!("runtime: {rt_id}"),
                format!("workflow: {workflow_path}"),
                format!("workflowId: {wf_id}"),
                "steps:".to_string(),
            ];
            for sr in &step_resolutions {
                let sid = sr.step.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let sname = sr.step.get("name").and_then(|v| v.as_str()).unwrap_or(sid);
                let ag = sr.step.pointer("/executor/agent").and_then(|v| v.as_str()).unwrap_or(sid);
                y_lines.push(format!("  - id: {sid}"));
                y_lines.push(format!("    name: {}", escape_yaml_scalar(sname)));
                y_lines.push(format!("    agent: {}", escape_yaml_scalar(ag)));
                y_lines.push(format!("    model: {}", escape_yaml_scalar(&sr.model.value)));
                y_lines.push(format!("    effort: {}", escape_yaml_scalar(&sr.effort.value)));
            }
            files.push(InstallPlanFile {
                path: adapter_path,
                mode: "write".to_string(),
                marker_id: None,
                content: format!("{}\n", y_lines.join("\n")),
            });
        }
        _ => {}
    }

    if strategy != "bot-adapter" {
        let vars: Vec<String> = doc
            .pointer("/workspace/variables")
            .and_then(|v| v.as_array())
            .map(|a| dedupe_strings(a.iter().filter_map(|x| x.as_str().map(String::from))))
            .unwrap_or_default();
        let var_opts = doc.pointer("/workspace/variableOptions").and_then(|v| v.as_object());
        let var_srcs = doc
            .pointer("/workspace/variableSources")
            .or_else(|| doc.pointer("/workspace/variable_sources"))
            .and_then(|v| v.as_object());

        let format_var_summary = || -> String {
            vars.iter()
                .map(|v| {
                    let mut notes: Vec<String> = Vec::new();
                    if let Some(src_obj) = var_srcs.and_then(|m| m.get(v)).and_then(|o| o.as_object()) {
                        let sdir = src_obj.get("dir").and_then(|d| d.as_str()).unwrap_or("").trim();
                        if !sdir.is_empty() {
                            let stype = src_obj
                                .get("type")
                                .and_then(|t| t.as_str())
                                .filter(|t| matches!(*t, "dirs" | "files" | "entries"))
                                .unwrap_or("dirs");
                            notes.push(format!("scan {stype} in {sdir}"));
                        }
                    }
                    if let Some(arr) = var_opts.and_then(|m| m.get(v)).and_then(|o| o.as_array()) {
                        let s: Vec<&str> = arr.iter().filter_map(|x| x.as_str()).collect();
                        if !s.is_empty() {
                            notes.push(format!("options: {}", s.join(", ")));
                        }
                    }
                    let suffix = if notes.is_empty() {
                        String::new()
                    } else {
                        format!(" ({})", notes.join("; "))
                    };
                    format!("`{{{v}}}`{suffix}")
                })
                .collect::<Vec<_>>()
                .join(", ")
        };

        if strategy != "hermes" {
            let full_cmd_info = get_step_chat_command(&wf_id, "", rt_id);
            let mut fl = vec![
                "---".to_string(),
                format!("description: {}", escape_yaml_scalar(&format!("Run the full \"{wf_name}\" AgenticWorkflow ({workflow_path})."))),
                "---".to_string(),
                String::new(),
                format!("# Run Workflow: {wf_name} (`{wf_id}`)"),
                String::new(),
                format!("Read `{workflow_path}` in full and execute it strictly using the `agenticworkflow-runner` rules."),
                String::new(),
                "- If `$ARGUMENTS` contains `step=<id>` (or a single step ID), run ONLY that step and stop.".to_string(),
                "- If `$ARGUMENTS` contains `from=<id>`, start from step `<id>` and continue to `END`.".to_string(),
                "- Parse any `key=value` variable pairs from `$ARGUMENTS`.".to_string(),
            ];
            if !vars.is_empty() {
                fl.push(format!("- Workspace variables: {}. Ask the user for any missing values before starting.", format_var_summary()));
            }
            fl.push(String::new());
            fl.push("## Steps".to_string());
            for sr in &step_resolutions {
                let sid = sr.step.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let sname = sr.step.get("name").and_then(|v| v.as_str()).unwrap_or(sid);
                let cmd = get_step_chat_command(&wf_id, sid, rt_id);
                fl.push(format!("- `{sid}` ({sname}) — single-step command: `{}`", cmd.command));
            }
            files.push(InstallPlanFile {
                path: full_cmd_info.file_path,
                mode: "write".to_string(),
                marker_id: None,
                content: format!("{}\n", fl.join("\n")),
            });
        }

        for sr in &step_resolutions {
            let sid = sr.step.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let sname = sr.step.get("name").and_then(|v| v.as_str()).unwrap_or(sid);
            let cmd = get_step_chat_command(&wf_id, sid, rt_id);
            let desc = format!("Run ONLY step \"{sname}\" ({sid}) from {wf_name} ({wf_id}).");
            let mut sl = vec![
                "---".to_string(),
                format!("description: {}", escape_yaml_scalar(&desc)),
                "---".to_string(),
                String::new(),
                format!("# Run Single Step: {sname} (`{sid}`)"),
                String::new(),
                format!("Execute **ONLY** step `{sid}` from `{workflow_path}` (workflow: **{wf_name}**)."),
                String::new(),
                "## Single-Step Rules".to_string(),
                format!("1. Load `{workflow_path}` and locate step `{sid}`."),
                "2. If the user passed arguments (`$ARGUMENTS`), parse any `key=value` variable overrides from them.".to_string(),
            ];
            if !vars.is_empty() {
                sl.push(format!("3. Resolve required workspace variables before running: {}. Ask the user for any missing variable value.", format_var_summary()));
            } else {
                sl.push("3. No dynamic workspace variables are required for this workflow.".to_string());
            }
            if let Some(asg) = sr.step.get("assignee").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                sl.push(format!("4. Step assignee: `{asg}`."));
            }
            sl.extend([
                "5. Reuse any upstream input files already on disk. If a required input file is missing, report the missing path and ask before fabricating it.".to_string(),
                "6. Execute this step, write every declared `outputs` file to its resolved path on disk (substituting `{var}` in `name` / `dir` / `path` / `workspace.dir`; missing output files MUST fail the step), and run ALL declared `verification` gates (`deterministic`, `judge`, `human`).".to_string(),
                "7. **STOP after this step finishes.** Report pass/fail, produced outputs, and the next `on_pass` / `on_fail` transition target — do **NOT** automatically continue to downstream steps unless the user explicitly asks to run from this step onwards.".to_string(),
                String::new(),
                "---".to_string(),
                String::new(),
                summarize_step_contract(&sr.step, &sr.model, &sr.effort, &workflow_path, wf_dir),
            ]);
            files.push(InstallPlanFile {
                path: cmd.file_path,
                mode: "write".to_string(),
                marker_id: None,
                content: format!("{}\n", sl.join("\n")),
            });
        }
    }

    InstallPlan {
        wf_id,
        wf_name,
        workflow_path,
        step_resolutions,
        files,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallWorkflowResult {
    pub wf_id: String,
    pub wf_name: String,
    pub runtime_id: String,
    pub target_dir: String,
    pub files_written: Vec<String>,
}

pub fn install_workflow_to_target(
    doc: Option<&Value>,
    raw_yaml: &str,
    runtime_id: &str,
    target_dir: &Path,
    profiles_path: Option<&Path>,
) -> Result<InstallWorkflowResult, String> {
    let registry = load_runtime_registry(profiles_path, None)?;
    let profile = registry
        .pointer(&format!("/runtimes/{runtime_id}"))
        .ok_or_else(|| {
            let avail: Vec<&str> = registry
                .get("runtimes")
                .and_then(|v| v.as_object())
                .map(|m| m.keys().map(String::as_str).collect())
                .unwrap_or_default();
            format!("Unknown runtime \"{runtime_id}\". Available: {}", avail.join(", "))
        })?;

    let parsed_owned;
    let parsed_doc = match doc {
        Some(d) => d,
        None => {
            parsed_owned = parse_yaml_to_json(raw_yaml)?;
            &parsed_owned
        }
    };
    if parsed_doc
        .get("steps")
        .and_then(|v| v.as_array())
        .map(|a| a.is_empty())
        .unwrap_or(true)
    {
        return Err("Workflow must define at least one step.".to_string());
    }

    let plan = generate_install_plan(parsed_doc, raw_yaml, profile, Some(&registry));
    let target_root = std::fs::canonicalize(target_dir).unwrap_or_else(|_| target_dir.to_path_buf());
    let mut files_written = Vec::new();
    for file in &plan.files {
        let dest = target_root.join(&file.path);
        let final_content = if file.mode == "merge-section" {
            let existing = std::fs::read_to_string(&dest).unwrap_or_default();
            merge_marked_section(
                &existing,
                file.marker_id.as_deref().unwrap_or("agenticworkflow"),
                &file.content,
            )
        } else {
            file.content.clone()
        };
        atomic_write(&dest, &final_content)?;
        files_written.push(file.path.clone());
    }

    Ok(InstallWorkflowResult {
        wf_id: plan.wf_id,
        wf_name: plan.wf_name,
        runtime_id: profile
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or(runtime_id)
            .to_string(),
        target_dir: target_root.to_string_lossy().to_string(),
        files_written,
    })
}

pub fn install_skills(
    providers: Option<&str>,
    skill: &str,
    global: bool,
    target: Option<&Path>,
    dry_run: bool,
) -> Result<Vec<String>, String> {
    let home = home_dir();
    let target_root = target
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));

    let supported = ["claude-code", "antigravity", "kiro", "codex", "opencode", "hermes"];
    let selected_skills: Vec<(&str, &str)> = match skill {
        "all" => vec![
            ("agenticworkflow-author", SKILL_AUTHOR_MD),
            ("agenticworkflow-runner", SKILL_RUNNER_MD),
        ],
        "author" => vec![("agenticworkflow-author", SKILL_AUTHOR_MD)],
        "runner" => vec![("agenticworkflow-runner", SKILL_RUNNER_MD)],
        other => return Err(format!("Unknown --skill \"{other}\". Use \"all\", \"author\", or \"runner\".")),
    };

    let selected_rts: Vec<String> = match providers.unwrap_or("auto") {
        "all" => supported.iter().map(|s| (*s).to_string()).collect(),
        "auto" => {
            let mut det = Vec::new();
            if home.join(".claude").exists() || crate::engine::edges::find_cli_on_path(&["claude"]).is_some() {
                det.push("claude-code".to_string());
            }
            if home.join(".gemini/antigravity-cli").exists()
                || home.join(".gemini/config").exists()
                || crate::engine::edges::find_cli_on_path(&["agy"]).is_some()
            {
                det.push("antigravity".to_string());
            }
            if home.join(".kiro").exists()
                || crate::engine::edges::find_cli_on_path(&["kiro-cli", "kiro"]).is_some()
            {
                det.push("kiro".to_string());
            }
            if home.join(".codex").exists() || crate::engine::edges::find_cli_on_path(&["codex"]).is_some() {
                det.push("codex".to_string());
            }
            if home.join(".config/opencode").exists()
                || crate::engine::edges::find_cli_on_path(&["opencode"]).is_some()
            {
                det.push("opencode".to_string());
            }
            if home.join(".hermes").exists() || crate::engine::edges::find_cli_on_path(&["hermes"]).is_some() {
                det.push("hermes".to_string());
            }
            det
        }
        csv => {
            let mut list = Vec::new();
            for p in csv.split(',').map(|s| s.trim()).filter(|s| !s.is_empty()) {
                if !supported.contains(&p) {
                    return Err(format!("Unknown provider \"{p}\". Available: {}, auto, all", supported.join(", ")));
                }
                list.push(p.to_string());
            }
            list
        }
    };

    let mut written = Vec::new();
    for rt in selected_rts {
        for (skill_id, content) in &selected_skills {
            let dest = match (rt.as_str(), global) {
                ("claude-code", true) => home.join(".claude/skills").join(skill_id).join("SKILL.md"),
                ("claude-code", false) => target_root.join(".claude/skills").join(skill_id).join("SKILL.md"),
                ("antigravity", true) => home.join(".gemini/config/skills").join(skill_id).join("SKILL.md"),
                ("antigravity", false) => target_root.join(".agents/skills").join(skill_id).join("SKILL.md"),
                ("kiro", true) => home.join(".kiro/steering").join(format!("{skill_id}.md")),
                ("kiro", false) => target_root.join(".kiro/steering").join(format!("{skill_id}.md")),
                ("codex", true) => home.join(".codex/skills").join(skill_id).join("SKILL.md"),
                ("codex", false) => target_root.join(".codex/skills").join(skill_id).join("SKILL.md"),
                ("opencode", true) => home.join(".config/opencode/skills").join(skill_id).join("SKILL.md"),
                ("opencode", false) => target_root.join(".opencode/skills").join(skill_id).join("SKILL.md"),
                ("hermes", true) => home.join(".hermes/skills").join(skill_id).join("SKILL.md"),
                ("hermes", false) => target_root.join(".hermes/skills").join(skill_id).join("SKILL.md"),
                _ => continue,
            };
            if !dry_run {
                atomic_write(&dest, content)?;
            }
            written.push(dest.to_string_lossy().to_string());
        }
    }
    Ok(written)
}

// ---------------------------------------------------------------------------
// A2UI & OpenUI Exporters
// ---------------------------------------------------------------------------

fn compute_export_dag_layers(steps: &[Value]) -> Vec<Vec<Value>> {
    let valid_steps: Vec<Value> = steps
        .iter()
        .filter(|s| s.get("id").and_then(|v| v.as_str()).map(|x| !x.is_empty()).unwrap_or(false))
        .cloned()
        .collect();
    if valid_steps.is_empty() {
        return Vec::new();
    }
    let mut idx_map = HashMap::new();
    let mut step_ids = HashSet::new();
    for (i, s) in valid_steps.iter().enumerate() {
        let sid = s.get("id").unwrap().as_str().unwrap().to_string();
        idx_map.insert(sid.clone(), i);
        step_ids.insert(sid);
    }

    let mut fwd_edges: Vec<(String, String, bool)> = Vec::new();
    let mut in_degree: HashMap<String, usize> = HashMap::new();
    let mut track_by_step: HashMap<String, usize> = HashMap::new();
    for s in &valid_steps {
        in_degree.insert(s.get("id").unwrap().as_str().unwrap().to_string(), 0);
    }

    for s in &valid_steps {
        let sid = s.get("id").unwrap().as_str().unwrap();
        let src_idx = idx_map[sid];
        for e in as_arr(s.pointer("/transitions/on_pass")) {
            if let Some(par) = e.get("parallel").and_then(|v| v.as_array()) {
                if par.len() >= 2 {
                    for (p_idx, t) in par.iter().enumerate() {
                        if let Some(tid) = t.as_str() {
                            if step_ids.contains(tid) && idx_map[tid] > src_idx {
                                fwd_edges.push((sid.to_string(), tid.to_string(), true));
                                *in_degree.entry(tid.to_string()).or_default() += 1;
                                track_by_step.entry(tid.to_string()).or_insert(p_idx);
                            }
                        }
                    }
                }
            } else if let Some(tid) = e.get("goto").and_then(|v| v.as_str()) {
                if step_ids.contains(tid) && idx_map[tid] > src_idx {
                    fwd_edges.push((sid.to_string(), tid.to_string(), false));
                    *in_degree.entry(tid.to_string()).or_default() += 1;
                }
            }
        }
    }

    let mut rank_by_step: HashMap<String, usize> = valid_steps
        .iter()
        .map(|s| (s.get("id").unwrap().as_str().unwrap().to_string(), 0))
        .collect();
    for _ in 0..valid_steps.len() {
        let mut changed = false;
        for (from, to, _) in &fwd_edges {
            let next_rank = rank_by_step[from] + 1;
            if next_rank > rank_by_step[to] {
                rank_by_step.insert(to.clone(), next_rank);
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }

    for _ in 0..valid_steps.len() {
        let mut changed = false;
        for (from, to, is_par) in &fwd_edges {
            if *is_par {
                continue;
            }
            if !track_by_step.contains_key(to)
                && track_by_step.contains_key(from)
                && in_degree.get(to).copied().unwrap_or(0) == 1
            {
                let tr = track_by_step[from];
                track_by_step.insert(to.clone(), tr);
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }

    let max_rank = rank_by_step.values().copied().max().unwrap_or(0);
    let mut layers = Vec::new();
    for r in 0..=max_rank {
        let mut at_rank: Vec<Value> = valid_steps
            .iter()
            .filter(|s| rank_by_step.get(s.get("id").unwrap().as_str().unwrap()).copied().unwrap_or(0) == r)
            .cloned()
            .collect();
        at_rank.sort_by_key(|s| {
            let id = s.get("id").unwrap().as_str().unwrap();
            (
                track_by_step.get(id).copied().unwrap_or(999),
                idx_map[id],
            )
        });
        if !at_rank.is_empty() {
            layers.push(at_rank);
        }
    }
    layers
}

pub fn compile_workflow_to_a2ui_envelopes(doc: &Value) -> Vec<Value> {
    let wf_id = slugify_workflow_id(
        doc.pointer("/metadata/id")
            .and_then(|v| v.as_str())
            .unwrap_or("workflow"),
    );
    let wf_name = doc
        .pointer("/metadata/name")
        .and_then(|v| v.as_str())
        .unwrap_or(&wf_id)
        .to_string();
    let wf_dir = doc
        .pointer("/workspace/dir")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let variables: Vec<String> = doc
        .pointer("/workspace/variables")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).filter(|s| !s.is_empty()).collect())
        .unwrap_or_default();
    let all_steps: Vec<Value> = doc
        .get("steps")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter(|s| s.get("id").and_then(|v| v.as_str()).is_some()).cloned().collect())
        .unwrap_or_default();
    let layers = compute_export_dag_layers(&all_steps);

    let mut components: Vec<Value> = Vec::new();
    let mut root_children = vec!["wf_header".to_string()];

    let header_children = if wf_dir.is_empty() {
        vec!["wf_title"]
    } else {
        vec!["wf_title", "wf_dir_label"]
    };
    components.push(json!({ "id": "wf_header", "component": "Column", "children": header_children }));
    components.push(json!({ "id": "wf_title", "component": "Text", "text": "@path:/workflow/name", "usageHint": "h1" }));
    if !wf_dir.is_empty() {
        components.push(json!({ "id": "wf_dir_label", "component": "Text", "text": "@path:/workflow/workingDir", "usageHint": "caption" }));
    }

    if !variables.is_empty() {
        let var_ids: Vec<String> = variables.iter().map(|v| format!("var_input_{v}")).collect();
        root_children.push("wf_variables_row".to_string());
        components.push(json!({ "id": "wf_variables_row", "component": "Row", "children": var_ids }));
        for v in &variables {
            components.push(json!({
                "id": format!("var_input_{v}"),
                "component": "TextField",
                "label": v,
                "value": format!("@path:/variables/{v}"),
            }));
        }
    }

    for (r_idx, rank_steps) in layers.iter().enumerate() {
        let stage_id = format!("stage_{}", r_idx + 1);
        let card_ids: Vec<String> = rank_steps
            .iter()
            .map(|s| format!("step_card_{}", s.get("id").unwrap().as_str().unwrap()))
            .collect();
        root_children.push(stage_id.clone());
        components.push(json!({
            "id": stage_id,
            "component": if rank_steps.len() > 1 { "Row" } else { "Column" },
            "children": card_ids,
        }));
        for step in rank_steps {
            let sid = step.get("id").unwrap().as_str().unwrap();
            let sname = step.get("name").and_then(|v| v.as_str()).unwrap_or(sid);
            let card_id = format!("step_card_{sid}");
            let body_id = format!("step_body_{sid}");
            let title_id = format!("step_title_{sid}");
            let meta_id = format!("step_meta_{sid}");
            let status_id = format!("step_status_{sid}");
            let actions_id = format!("step_actions_{sid}");

            let mut body_children = vec![title_id.clone(), meta_id.clone(), status_id.clone()];
            let has_human = as_arr(step.get("verification"))
                .iter()
                .any(|v| v.get("type").and_then(|t| t.as_str()) == Some("human"));
            let is_manual = step.pointer("/trigger/type").and_then(|v| v.as_str()).unwrap_or("manual") == "manual";

            let mut action_btns = Vec::new();
            if is_manual {
                let run_btn = format!("btn_run_{sid}");
                action_btns.push(run_btn.clone());
                components.push(json!({
                    "id": run_btn,
                    "component": "Button",
                    "label": format!("Run {sname}"),
                    "@call": "runWorkflowStep",
                    "params": { "stepId": sid },
                }));
            }
            if has_human {
                let app_btn = format!("btn_approve_{sid}");
                let rej_btn = format!("btn_reject_{sid}");
                action_btns.push(app_btn.clone());
                action_btns.push(rej_btn.clone());
                components.push(json!({
                    "id": app_btn,
                    "component": "Button",
                    "label": "Approve",
                    "@call": "submitHumanApproval",
                    "params": { "stepId": sid, "decision": "approve" },
                }));
                components.push(json!({
                    "id": rej_btn,
                    "component": "Button",
                    "label": "Reject",
                    "@call": "submitHumanApproval",
                    "params": { "stepId": sid, "decision": "reject" },
                }));
            }
            if !action_btns.is_empty() {
                body_children.push(actions_id.clone());
                components.push(json!({ "id": actions_id, "component": "Row", "children": action_btns }));
            }
            components.push(json!({ "id": card_id, "component": "Card", "child": body_id }));
            components.push(json!({ "id": body_id, "component": "Column", "children": body_children }));
            components.push(json!({ "id": title_id, "component": "Text", "text": sname, "usageHint": "h3" }));
            let agent_info = if let Some(u) = step.get("uses").and_then(|v| v.as_str()) {
                format!("Calls workflow: {u}")
            } else {
                format!(
                    "{} · {} · {}",
                    step.pointer("/executor/agent").and_then(|v| v.as_str()).unwrap_or("orchestrator"),
                    step.pointer("/executor/model").and_then(|v| v.as_str()).unwrap_or("orchestrator"),
                    step.pointer("/executor/effort").and_then(|v| v.as_str()).unwrap_or("orchestrator"),
                )
            };
            components.push(json!({ "id": meta_id, "component": "Text", "text": agent_info, "usageHint": "caption" }));
            components.push(json!({ "id": status_id, "component": "Text", "text": format!("@path:/steps/{sid}/status"), "usageHint": "body" }));
        }
    }

    components.insert(
        0,
        json!({ "id": "workflow_root", "component": "Column", "children": root_children }),
    );

    let mut wf_vm = vec![
        json!({ "key": "id", "valueString": wf_id }),
        json!({ "key": "name", "valueString": wf_name }),
    ];
    if !wf_dir.is_empty() {
        wf_vm.push(json!({ "key": "workingDir", "valueString": wf_dir }));
    }
    let mut data_contents = vec![json!({ "key": "workflow", "valueMap": wf_vm })];
    if !variables.is_empty() {
        let vms: Vec<Value> = variables.iter().map(|v| json!({ "key": v, "valueString": "" })).collect();
        data_contents.push(json!({ "key": "variables", "valueMap": vms }));
    }
    let step_vms: Vec<Value> = all_steps
        .iter()
        .map(|s| {
            let sid = s.get("id").unwrap().as_str().unwrap();
            let outs: Vec<String> = as_arr(s.get("outputs"))
                .into_iter()
                .filter_map(|o| o.get("name").and_then(|v| v.as_str().map(String::from)))
                .collect();
            json!({
                "key": sid,
                "valueMap": [
                    { "key": "status", "valueString": "pending" },
                    { "key": "outputs", "valueString": outs.join(", ") },
                ]
            })
        })
        .collect();
    data_contents.push(json!({ "key": "steps", "valueMap": step_vms }));

    vec![
        json!({ "createSurface": { "surfaceId": wf_id, "root": "workflow_root" } }),
        json!({ "updateComponents": { "surfaceId": wf_id, "components": components } }),
        json!({ "updateDataModel": { "surfaceId": wf_id, "contents": data_contents } }),
    ]
}

pub fn compile_workflow_to_openui_lang(doc: &Value) -> String {
    let wf_id = slugify_workflow_id(
        doc.pointer("/metadata/id")
            .and_then(|v| v.as_str())
            .unwrap_or("workflow"),
    );
    let wf_name = doc.pointer("/metadata/name").and_then(|v| v.as_str()).unwrap_or(&wf_id);
    let wf_dir = doc.pointer("/workspace/dir").and_then(|v| v.as_str()).unwrap_or("");
    let variables: Vec<String> = doc
        .pointer("/workspace/variables")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).filter(|s| !s.is_empty()).collect())
        .unwrap_or_default();
    let layers = compute_export_dag_layers(
        doc.get("steps").and_then(|v| v.as_array()).map(|v| v.as_slice()).unwrap_or(&[]),
    );
    let q = |s: &str| serde_json::to_string(s).unwrap_or_else(|_| format!("\"{s}\""));

    let mut lines = Vec::new();
    let mut root_items = vec!["header".to_string()];
    if !variables.is_empty() {
        root_items.push("variables_bar".to_string());
    }
    for i in 0..layers.len() {
        root_items.push(format!("stage_{}", i + 1));
    }
    lines.push(format!("root = Stack([{}])", root_items.join(", ")));
    let subtitle = if wf_dir.is_empty() {
        format!("AgenticWorkflow · {wf_id}")
    } else {
        format!("Working dir: {wf_dir}")
    };
    lines.push(format!("header = Header({}, {})", q(wf_name), q(&subtitle)));
    if !variables.is_empty() {
        let vnames: Vec<String> = variables.iter().map(|v| format!("var_{v}")).collect();
        lines.push(format!("variables_bar = Row([{}])", vnames.join(", ")));
        for v in &variables {
            lines.push(format!("var_{v} = VariableInput({}, {})", q(v), q(&format!("Enter {{{v}}}"))));
        }
    }

    let id_clean = Regex::new(r"[^a-zA-Z0-9_]").unwrap();
    for (r_idx, rank_steps) in layers.iter().enumerate() {
        let s_ids: Vec<String> = rank_steps
            .iter()
            .map(|s| format!("step_{}", id_clean.replace_all(s.get("id").unwrap().as_str().unwrap(), "_")))
            .collect();
        if rank_steps.len() > 1 {
            lines.push(format!("stage_{} = Row([{}])", r_idx + 1, s_ids.join(", ")));
        } else {
            lines.push(format!("stage_{} = {}", r_idx + 1, s_ids[0]));
        }
        for (idx_in_rank, step) in rank_steps.iter().enumerate() {
            let sid = step.get("id").unwrap().as_str().unwrap();
            let var_key = &s_ids[idx_in_rank];
            let title = step.get("name").and_then(|v| v.as_str()).unwrap_or(sid);
            let agent = step
                .get("uses")
                .and_then(|v| v.as_str())
                .map(|u| format!("uses:{u}"))
                .unwrap_or_else(|| step.pointer("/executor/agent").and_then(|v| v.as_str()).unwrap_or("orchestrator").to_string());
            let model = if step.get("uses").is_some() {
                "sub-workflow"
            } else {
                step.pointer("/executor/model").and_then(|v| v.as_str()).unwrap_or("orchestrator")
            };
            let outs: Vec<String> = as_arr(step.get("outputs"))
                .iter()
                .filter_map(|o| o.get("name").and_then(|v| v.as_str()).map(String::from))
                .collect();
            let has_human = as_arr(step.get("verification"))
                .iter()
                .any(|v| v.get("type").and_then(|t| t.as_str()) == Some("human"));
            let is_manual = step.pointer("/trigger/type").and_then(|v| v.as_str()).unwrap_or("manual") == "manual";
            let is_for_each = step.pointer("/execution/mode").and_then(|v| v.as_str()) == Some("for_each");
            let mut action_refs = Vec::new();
            if is_manual {
                action_refs.push(format!("{var_key}_run"));
            }
            if has_human {
                action_refs.push(format!("{var_key}_approve"));
                action_refs.push(format!("{var_key}_reject"));
            }
            lines.push(format!(
                "{var_key} = StepCard({}, {}, {}, {}, {}, {}, [{}])",
                q(sid),
                q(title),
                q(&agent),
                q(model),
                serde_json::to_string(&outs).unwrap_or_else(|_| "[]".to_string()),
                if is_for_each { "true" } else { "false" },
                action_refs.join(", ")
            ));
            if is_manual {
                lines.push(format!(
                    "{var_key}_run = Button({}, @Run(\"runStep\", {}))",
                    q(&format!("Run {title}")),
                    q(sid)
                ));
            }
            if has_human {
                lines.push(format!("{var_key}_approve = Button(\"Approve\", @Run(\"approveStep\", {}))", q(sid)));
                lines.push(format!("{var_key}_reject = Button(\"Reject\", @Run(\"rejectStep\", {}))", q(sid)));
            }
        }
    }
    format!("{}\n", lines.join("\n"))
}

pub fn compile_openui_library_spec(doc: &Value, project_root: Option<&Path>) -> Value {
    let spec_version = read_default_spec_version(project_root);
    let wf_id = slugify_workflow_id(
        doc.pointer("/metadata/id")
            .and_then(|v| v.as_str())
            .unwrap_or("workflow"),
    );
    let ver = doc
        .pointer("/metadata/version")
        .and_then(|v| v.as_str())
        .map(String::from)
        .unwrap_or_else(|| format!("{spec_version}.0"));
    json!({
        "$schema": "http://json-schema.org/draft-07/schema#",
        "id": format!("agenticworkflow-{wf_id}"),
        "version": ver,
        "root": "Stack",
        "components": {
            "Stack": { "props": ["children"], "description": "Vertical layout container for sequential workflow stages." },
            "Row": { "props": ["children"], "description": "Horizontal layout container for parallel workflow tracks or action buttons." },
            "Header": { "props": ["title", "subtitle"], "description": "Workflow header banner." },
            "VariableInput": { "props": ["name", "placeholder"], "description": "Dynamic workflow variable input (e.g. {ticket_id})." },
            "StepCard": {
                "props": ["stepId", "title", "agent", "model", "outputs", "forEach", "actions"],
                "description": "Interactive workflow step card showing executor, outputs, parallel fan-out mode, and action buttons.",
            },
            "Button": { "props": ["label", "action"], "description": "Interactive button invoking @Run host actions." },
        },
        "actions": {
            "@Run": {
                "description": "Invoke a workflow host action (runStep, approveStep, rejectStep).",
                "params": ["actionName", "stepId"],
            },
        },
    })
}
