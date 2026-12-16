use crate::engine::expr::{
    build_effective_ctx, resolve_artifact_path, strip_ansi, substitute_vars, truncate_snippet,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::sync::OnceLock;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InjectedFileEntry {
    pub slot: String,
    pub path: Option<String>,
    pub snippet: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryContext {
    pub attempt: Option<usize>,
    pub max: Option<usize>,
    pub from_step: Option<String>,
    pub reason: Option<String>,
    pub human_comment: Option<String>,
    pub inject: Option<Value>,
    #[serde(default)]
    pub injected_files: Vec<InjectedFileEntry>,
    pub escalated_executor: Option<Value>,
}

fn to_arr(val: Option<&Value>) -> Vec<&Value> {
    match val {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(a)) => a.iter().collect(),
        Some(v) => vec![v],
    }
}

pub fn build_step_prompt(
    step: &Value,
    doc: Option<&Value>,
    var_values: &Map<String, Value>,
    cwd: &str,
    retry_context: Option<&RetryContext>,
    injected_files: &[InjectedFileEntry],
    extra_ctx: Option<&Value>,
    for_each_item: Option<&Value>,
) -> String {
    let eff_ctx = build_effective_ctx(doc, var_values, extra_ctx);
    let sub = |s: &str| substitute_vars(s, var_values, Some(&eff_ctx));

    let wf_name = doc
        .and_then(|d| d.pointer("/metadata/name"))
        .or_else(|| doc.and_then(|d| d.pointer("/metadata/id")))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("Workflow");
    let step_id = step.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let step_label = step
        .get("name")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(if step_id.is_empty() { "Step" } else { step_id });

    let mut sections: Vec<String> = Vec::new();
    sections.push(format!(
        "[AgenticWorkflow: {wf_name} | Step: {step_label} ({step_id})]"
    ));
    sections.push(String::new());

    if let Some(item) = for_each_item.filter(|v| !v.is_null()) {
        if let Some(s) = item.as_str() {
            sections.push(format!("[Item 1/1: {s}]"));
        } else if let Some(obj) = item.as_object() {
            let pos = obj
                .get("i")
                .or_else(|| obj.get("position"))
                .and_then(|v| v.as_u64())
                .map(|n| n.to_string())
                .or_else(|| {
                    obj.get("index")
                        .and_then(|v| v.as_u64())
                        .map(|n| (n + 1).to_string())
                })
                .unwrap_or_else(|| "1".to_string());
            let total = obj
                .get("total")
                .or_else(|| obj.get("n"))
                .map(|v| match v {
                    Value::String(s) => s.clone(),
                    Value::Number(n) => n.to_string(),
                    other => other.to_string(),
                })
                .unwrap_or_else(|| "?".to_string());
            let item_label = obj
                .get("label")
                .or_else(|| obj.get("id"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .unwrap_or_else(|| {
                    serde_json::to_string(obj.get("raw").unwrap_or(item)).unwrap_or_default()
                });
            sections.push(format!("[Item {pos}/{total}: {item_label}]"));
            if let Some(raw_val) = obj.get("raw").filter(|v| !v.is_null()) {
                let detail = if let Some(rs) = raw_val.as_str() {
                    rs.to_string()
                } else {
                    serde_json::to_string_pretty(raw_val).unwrap_or_default()
                };
                let trimmed = detail.trim();
                if !trimmed.is_empty() && trimmed != item_label.trim() {
                    sections.push("Work Item:".to_string());
                    sections.push(sub(trimmed));
                    sections.push(String::new());
                }
            }
        }
    }

    let mut all_injected: Vec<InjectedFileEntry> = Vec::new();
    if let Some(rc) = retry_context {
        let attempt = rc.attempt.unwrap_or(1);
        let max_str = rc
            .max
            .map(|m| m.to_string())
            .unwrap_or_else(|| "?".to_string());
        let from_step = rc
            .from_step
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or("previous verification");
        sections.push(format!(
            "Retry Attempt {attempt}/{max_str} (triggered from {from_step}):"
        ));
        if let Some(reason) = rc.reason.as_deref().filter(|s| !s.is_empty()) {
            sections.push(format!("Failure detail: {}", sub(reason)));
        }
        if let Some(comment) = rc.human_comment.as_deref().filter(|s| !s.is_empty()) {
            sections.push(format!("Reviewer comment: {}", sub(comment)));
        }
        if let Some(inj) = rc.inject.as_ref() {
            match inj {
                Value::String(s) if !s.trim().is_empty() => {
                    for line in s.split('\n') {
                        sections.push(sub(line));
                    }
                }
                Value::Array(arr) => {
                    for item in arr {
                        let s = item.as_str().unwrap_or("");
                        if !s.trim().is_empty() {
                            sections.push(sub(s));
                        }
                    }
                }
                _ => {}
            }
        }
        all_injected.extend(rc.injected_files.iter().cloned());
        sections.push(String::new());
    }

    all_injected.extend(injected_files.iter().cloned());
    if !all_injected.is_empty() {
        sections.push("Injected Context:".to_string());
        let mut seen = HashSet::new();
        for entry in all_injected {
            let key = format!(
                "{}::{}",
                entry.slot,
                entry.path.as_deref().unwrap_or("")
            );
            if !seen.insert(key) {
                continue;
            }
            if let Some(p) = entry.path.as_deref().filter(|s| !s.is_empty()) {
                sections.push(format!("- {} ({p})", entry.slot));
            } else {
                sections.push(format!("- {}", entry.slot));
            }
            if !entry.snippet.trim().is_empty() {
                for line in entry.snippet.split('\n') {
                    sections.push(format!("  {line}"));
                }
            }
        }
        sections.push(String::new());
    }

    let instr = step
        .get("instructions")
        .and_then(|v| v.as_str())
        .map(|s| sub(s).trim().to_string())
        .filter(|s| !s.is_empty());
    if let Some(inst) = instr {
        sections.push("Instructions:".to_string());
        sections.push(inst);
        sections.push(String::new());
    } else {
        sections.push(format!(
            "Instructions:\nExecute workflow step \"{step_label}\"."
        ));
        sections.push(String::new());
    }

    if let Some(custom) = step
        .get("custom_instructions")
        .and_then(|v| v.as_str())
        .map(|s| sub(s).trim().to_string())
        .filter(|s| !s.is_empty())
    {
        sections.push("Additional Instructions:".to_string());
        sections.push(custom);
        sections.push(String::new());
    }

    let inputs = to_arr(step.get("inputs"));
    if !inputs.is_empty() {
        sections.push("Inputs:".to_string());
        for inp in inputs {
            let p = resolve_artifact_path(inp, cwd, var_values, Some(&eff_ctx));
            let is_opt = inp.get("required").and_then(|v| v.as_bool()) == Some(false);
            let req_tag = if is_opt {
                "optional — read if present, skip if missing"
            } else {
                "required"
            };
            let src = inp
                .get("source")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| format!(" [source: {}]", sub(s)))
                .unwrap_or_default();
            sections.push(format!("- {p} ({req_tag}){src}"));
        }
        sections.push(String::new());
    }

    let outputs = to_arr(step.get("outputs"));
    if !outputs.is_empty() {
        sections.push("Expected Outputs:".to_string());
        for out in outputs {
            let p = resolve_artifact_path(out, cwd, var_values, Some(&eff_ctx));
            let mode = out.get("mode").and_then(|v| v.as_str()).unwrap_or("");
            let mode_note = if mode == "update" {
                " (mode: update — modify existing file in place)"
            } else {
                ""
            };
            sections.push(format!("- {p}{mode_note}"));
        }
        sections.push(String::new());
    }

    let ver = to_arr(step.get("verification"));
    let mut ver_lines = Vec::new();
    for v in ver {
        let vtype = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
        let vid = v.get("id").and_then(|x| x.as_str()).unwrap_or("");
        if vtype == "deterministic" {
            if let Some(cmd) = v.get("command").and_then(|x| x.as_str()).filter(|s| !s.is_empty()) {
                let id_lbl = if vid.is_empty() { "check" } else { vid };
                let exp = v
                    .get("expectExitCode")
                    .and_then(|x| x.as_i64())
                    .unwrap_or(0);
                ver_lines.push(format!(
                    "- [deterministic:{id_lbl}] {} (expectExitCode: {exp})",
                    sub(cmd)
                ));
            }
        } else if vtype == "judge" {
            let rule_s = v.get("rule").and_then(|x| x.as_str()).unwrap_or("");
            let rub_s = v.get("rubric").and_then(|x| x.as_str()).unwrap_or("");
            if !rule_s.is_empty() || !rub_s.is_empty() {
                let id_lbl = if vid.is_empty() { "review" } else { vid };
                let mut desc = Vec::new();
                if !rule_s.is_empty() {
                    desc.push(format!("rule: {}", sub(rule_s)));
                }
                if !rub_s.is_empty() {
                    desc.push(format!("rubric: {}", sub(rub_s)));
                }
                ver_lines.push(format!("- [judge:{id_lbl}] {}", desc.join(" | ")));
            }
        }
    }
    if !ver_lines.is_empty() {
        sections.push("Verification:".to_string());
        sections.extend(ver_lines);
        sections.push(String::new());
    }

    if retry_context.is_some() {
        if let Some(ri) = step
            .get("retry_instruction")
            .and_then(|v| v.as_str())
            .map(|s| sub(s).trim().to_string())
            .filter(|s| !s.is_empty())
        {
            sections.push("Retry Instruction:".to_string());
            sections.push(ri);
            sections.push(String::new());
        }
    }

    sections.join("\n").trim().to_string()
}

pub fn build_judge_prompt(
    gate: &Value,
    step: &Value,
    cwd: &str,
    var_values: &Map<String, Value>,
    outputs_summary: &str,
) -> String {
    let eff_cwd = if cwd.trim().is_empty() { "." } else { cwd.trim() };
    let sub = |s: &str| substitute_vars(s, var_values, None);

    let step_id = step.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let step_label = step
        .get("name")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(if step_id.is_empty() { "Step" } else { step_id });
    let gate_id = gate
        .get("id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("judge");

    let mut lines = vec![
        format!("[AgenticWorkflow Judge Verification | Step: {step_label} ({step_id}) | Gate: {gate_id}]"),
        format!("Working directory: {eff_cwd}"),
        String::new(),
        "Evaluate the step outputs against the verification criteria below and emit a strict final verdict.".to_string(),
        String::new(),
    ];

    if let Some(rule) = gate.get("rule").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
        lines.push("Rule:".to_string());
        lines.push(sub(rule).trim().to_string());
        lines.push(String::new());
    }
    if let Some(rubric) = gate
        .get("rubric")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
    {
        lines.push("Rubric:".to_string());
        lines.push(sub(rubric).trim().to_string());
        lines.push(String::new());
    }
    if let Some(extra) = gate
        .get("prompt")
        .or_else(|| gate.get("message"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
    {
        lines.push(sub(extra).trim().to_string());
        lines.push(String::new());
    }

    let outputs = to_arr(step.get("outputs"));
    if !outputs.is_empty() {
        lines.push("Produced Outputs to Inspect:".to_string());
        for out in outputs {
            lines.push(format!("- {}", resolve_artifact_path(out, eff_cwd, var_values, None)));
        }
        lines.push(String::new());
    }

    if !outputs_summary.trim().is_empty() {
        lines.push("Output Contents Summary:".to_string());
        lines.push(truncate_snippet(outputs_summary, 4000));
        lines.push(String::new());
    }

    lines.push("You MUST end your response with exactly:".to_string());
    lines.push("VERDICT: PASS  (or FAIL)".to_string());
    lines.push("REASON: <concise one-line justification>".to_string());

    lines.join("\n")
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JudgeVerdict {
    pub verdict: String,
    pub passed: bool,
    pub reason: String,
}

pub fn parse_judge_verdict(text: &str) -> JudgeVerdict {
    if text.trim().is_empty() {
        return JudgeVerdict {
            verdict: "UNKNOWN".to_string(),
            passed: false,
            reason: "Empty judge output".to_string(),
        };
    }

    static VERDICT_RE: OnceLock<Regex> = OnceLock::new();
    static REASON_RE: OnceLock<Regex> = OnceLock::new();
    static ECHO_1: OnceLock<Regex> = OnceLock::new();
    static ECHO_2: OnceLock<Regex> = OnceLock::new();
    static ECHO_3: OnceLock<Regex> = OnceLock::new();

    let verdict_re = VERDICT_RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:[-*#>\s]*)(?:\*\*|__)?(?:VERDICT|RESULT|STATUS)(?:\*\*|__)?\s*[:=-]\s*(?:\*\*|__)?(PASS|FAIL)(?:\*\*|__)?(?:\s*[-–—:|]\s*(.+))?$").unwrap()
    });
    let reason_re = REASON_RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:[-*#>\s]*)(?:\*\*|__)?REASON(?:\*\*|__)?\s*[:=-]\s*(.+)$").unwrap()
    });
    let echo_1 = ECHO_1.get_or_init(|| Regex::new(r"(?i)\(or\s+(?:VERDICT:\s*)?FAIL\)").unwrap());
    let echo_2 = ECHO_2.get_or_init(|| Regex::new(r"(?i)PASS\s*[|/]\s*FAIL").unwrap());
    let echo_3 = ECHO_3.get_or_init(|| Regex::new(r"(?i)<concise").unwrap());

    let clean = strip_ansi(text);
    let lines: Vec<String> = clean.split('\n').map(|s| s.trim().to_string()).collect();

    let mut verdict = "UNKNOWN".to_string();
    let mut verdict_idx: Option<usize> = None;
    let mut inline_reason = String::new();

    for (idx, line) in lines.iter().enumerate() {
        if line.is_empty() {
            continue;
        }
        if echo_1.is_match(line) || echo_2.is_match(line) {
            continue;
        }
        if let Some(caps) = verdict_re.captures(line) {
            verdict = caps.get(1).unwrap().as_str().to_ascii_uppercase();
            verdict_idx = Some(idx);
            if let Some(tail) = caps.get(2) {
                inline_reason = tail.as_str().trim().to_string();
            }
        }
    }

    let mut reason = String::new();
    let start_idx = verdict_idx.unwrap_or(0);
    for line in &lines[start_idx..] {
        if line.is_empty() || echo_3.is_match(line) {
            continue;
        }
        if let Some(caps) = reason_re.captures(line) {
            reason = caps.get(1).unwrap().as_str().trim().to_string();
        }
    }
    if reason.is_empty() && start_idx > 0 {
        for line in &lines[..start_idx] {
            if line.is_empty() || echo_3.is_match(line) {
                continue;
            }
            if let Some(caps) = reason_re.captures(line) {
                reason = caps.get(1).unwrap().as_str().trim().to_string();
            }
        }
    }
    if reason.is_empty() {
        reason = inline_reason;
    }
    if reason.is_empty() && verdict == "UNKNOWN" {
        reason = "No VERDICT line found".to_string();
    }

    JudgeVerdict {
        passed: verdict == "PASS",
        verdict,
        reason,
    }
}
