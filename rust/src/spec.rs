use regex::Regex;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::OnceLock;

pub const WORKFLOW_SCHEMA_JSON: &str = include_str!("../../spec/workflow.schema.json");
pub const EVENTS_SCHEMA_JSON: &str = include_str!("../../spec/events.schema.json");
pub const RUNTIME_PROFILES_JSON: &str = include_str!("../../spec/runtime-profiles.json");
pub const EXAMPLE_WORKFLOW_YAML: &str = include_str!("../../examples/workflow.yaml");
pub const SKILL_AUTHOR_MD: &str = include_str!("../../skills/agenticworkflow-author/SKILL.md");
pub const SKILL_RUNNER_MD: &str = include_str!("../../skills/agenticworkflow-runner/SKILL.md");

#[derive(Debug, Clone)]
pub struct SpecMeta {
    pub spec_version: String,
    pub spec_version_pattern_str: String,
    pub spec_version_re: Regex,
    pub step_id_pattern_str: String,
    pub step_id_re: Regex,
    pub artifact_name_re: Regex,
    pub terminal_states: Vec<String>,
    pub standard_efforts: Vec<String>,
    pub allowed_efforts: Vec<String>,
    pub escalate_efforts: Vec<String>,
    pub allowed_top_keys: Vec<String>,
    pub allowed_step_keys: Vec<String>,
    pub allowed_trigger_types: Vec<String>,
    pub allowed_ver_types: Vec<String>,
    pub allowed_model_policies: Vec<String>,
    pub valid_event_types: Vec<String>,
    pub runtime_registry: Value,
}

static SPEC_META: OnceLock<SpecMeta> = OnceLock::new();

fn extract_str_array(val: Option<&Value>, fallback: &[&str]) -> Vec<String> {
    if let Some(arr) = val.and_then(|v| v.as_array()) {
        let items: Vec<String> = arr
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect();
        if !items.is_empty() {
            return items;
        }
    }
    fallback.iter().map(|s| (*s).to_string()).collect()
}

pub fn spec_meta() -> &'static SpecMeta {
    SPEC_META.get_or_init(|| {
        let wf_schema: Value = serde_json::from_str(WORKFLOW_SCHEMA_JSON).unwrap_or(Value::Null);
        let ev_schema: Value = serde_json::from_str(EVENTS_SCHEMA_JSON).unwrap_or(Value::Null);
        let rt_profiles: Value =
            serde_json::from_str(RUNTIME_PROFILES_JSON).unwrap_or_else(|_| json!({"runtimes": {}}));

        let spec_version = wf_schema
            .pointer("/properties/specVersion/default")
            .or_else(|| wf_schema.pointer("/properties/specVersion/const"))
            .and_then(|v| v.as_str())
            .unwrap_or("0.4")
            .to_string();

        let spec_version_pattern_str = wf_schema
            .pointer("/properties/specVersion/pattern")
            .and_then(|v| v.as_str())
            .unwrap_or(r"^\d+\.\d+$")
            .to_string();

        let step_id_pattern_str = wf_schema
            .pointer("/$defs/stepId/pattern")
            .and_then(|v| v.as_str())
            .unwrap_or(r"^[a-zA-Z0-9][a-zA-Z0-9_-]*$")
            .to_string();

        let artifact_name_pattern_str = wf_schema
            .pointer("/$defs/outputArtifact/properties/name/pattern")
            .and_then(|v| v.as_str())
            .unwrap_or(r"^[a-zA-Z0-9_{}*][a-zA-Z0-9._\-{}*]*\.[a-zA-Z0-9]+$")
            .to_string();

        let terminal_states = extract_str_array(
            wf_schema.pointer("/$defs/terminalState/enum"),
            &["END", "ABORT", "HUMAN_ESCALATION"],
        );
        let standard_efforts = extract_str_array(
            rt_profiles.pointer("/standardEfforts"),
            &["none", "minimal", "low", "medium", "high", "xhigh", "max"],
        );
        let mut fallback_allowed_efforts = vec!["orchestrator".to_string(), "auto".to_string()];
        fallback_allowed_efforts.extend(standard_efforts.clone());
        let allowed_efforts = extract_str_array(
            wf_schema.pointer("/$defs/executor/properties/effort/enum"),
            &fallback_allowed_efforts
                .iter()
                .map(|s| s.as_str())
                .collect::<Vec<_>>(),
        );
        let mut fallback_escalate = vec!["+1".to_string()];
        fallback_escalate.extend(standard_efforts.clone());
        let escalate_efforts = extract_str_array(
            wf_schema.pointer("/$defs/failEdge/properties/escalate/properties/effort/enum"),
            &fallback_escalate
                .iter()
                .map(|s| s.as_str())
                .collect::<Vec<_>>(),
        );

        let allowed_top_keys = wf_schema
            .pointer("/properties")
            .and_then(|v| v.as_object())
            .map(|o| o.keys().cloned().collect())
            .unwrap_or_else(|| {
                vec![
                    "specVersion",
                    "kind",
                    "orchestration",
                    "metadata",
                    "workspace",
                    "steps",
                ]
                .into_iter()
                .map(String::from)
                .collect()
            });

        let allowed_step_keys = wf_schema
            .pointer("/$defs/step/properties")
            .and_then(|v| v.as_object())
            .map(|o| o.keys().cloned().collect())
            .unwrap_or_else(|| {
                vec![
                    "id",
                    "name",
                    "assignee",
                    "uses",
                    "with",
                    "bounds",
                    "trigger",
                    "execution",
                    "instructions",
                    "custom_instructions",
                    "retry_instruction",
                    "inputs",
                    "executor",
                    "verification",
                    "outputs",
                    "transitions",
                ]
                .into_iter()
                .map(String::from)
                .collect()
            });

        let allowed_trigger_types = extract_str_array(
            wf_schema.pointer("/$defs/trigger/properties/type/enum"),
            &["manual", "after_step", "webhook", "schedule"],
        );
        let allowed_ver_types = extract_str_array(
            wf_schema.pointer("/$defs/verificationGate/properties/type/enum"),
            &["deterministic", "judge", "human"],
        );
        let allowed_model_policies = extract_str_array(
            wf_schema.pointer("/$defs/executor/properties/modelPolicy/enum"),
            &["fast", "balanced", "reasoning"],
        );
        let valid_event_types = extract_str_array(
            ev_schema.pointer("/properties/type/enum"),
            &[
                "run.started",
                "run.completed",
                "run.failed",
                "run.aborted",
                "step.started",
                "step.log",
                "step.passed",
                "step.failed",
                "branch.forked",
                "branch.joined",
                "gate.checked",
                "gate.waiting_human",
                "gate.human_resolved",
                "loop.retrying",
                "loop.exhausted",
            ],
        );

        SpecMeta {
            spec_version,
            spec_version_re: Regex::new(&spec_version_pattern_str)
                .unwrap_or_else(|_| Regex::new(r"^\d+\.\d+$").unwrap()),
            spec_version_pattern_str,
            step_id_re: Regex::new(&step_id_pattern_str)
                .unwrap_or_else(|_| Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9_-]*$").unwrap()),
            step_id_pattern_str,
            artifact_name_re: Regex::new(&artifact_name_pattern_str)
                .unwrap_or_else(|_| Regex::new(r"\.[a-zA-Z0-9]+$").unwrap()),
            terminal_states,
            standard_efforts,
            allowed_efforts,
            escalate_efforts,
            allowed_top_keys,
            allowed_step_keys,
            allowed_trigger_types,
            allowed_ver_types,
            allowed_model_policies,
            valid_event_types,
            runtime_registry: rt_profiles,
        }
    })
}

pub fn load_runtime_registry(
    profiles_path: Option<&Path>,
    project_root: Option<&Path>,
) -> Result<Value, String> {
    if let Some(p) = profiles_path {
        let raw = std::fs::read_to_string(p)
            .map_err(|e| format!("Failed to read profiles at {}: {}", p.display(), e))?;
        return serde_json::from_str(&raw)
            .map_err(|e| format!("Failed to parse profiles JSON at {}: {}", p.display(), e));
    }
    if let Some(root) = project_root {
        let disk = root.join("spec").join("runtime-profiles.json");
        if disk.is_file() {
            if let Ok(raw) = std::fs::read_to_string(&disk) {
                if let Ok(parsed) = serde_json::from_str::<Value>(&raw) {
                    return Ok(parsed);
                }
            }
        }
    }
    Ok(spec_meta().runtime_registry.clone())
}

pub fn read_default_spec_version(project_root: Option<&Path>) -> String {
    if let Some(root) = project_root {
        let candidate = root.join("spec").join("workflow.schema.json");
        if candidate.is_file() {
            if let Ok(raw) = std::fs::read_to_string(&candidate) {
                if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                    if let Some(ver) = v
                        .pointer("/properties/specVersion/default")
                        .or_else(|| v.pointer("/properties/specVersion/const"))
                        .and_then(|x| x.as_str())
                    {
                        if spec_meta().spec_version_re.is_match(ver) {
                            return ver.to_string();
                        }
                    }
                }
            }
        }
    }
    spec_meta().spec_version.clone()
}
