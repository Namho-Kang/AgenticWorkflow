// AUTO-GENERATED FROM spec/*.json BY scripts/sync-core.mjs — DO NOT EDIT DIRECTLY.

export const SPEC_VERSION = "0.4";
export const SPEC_VERSION_PATTERN = new RegExp("^\\d+\\.\\d+$");
export const STEP_ID_PATTERN = new RegExp("^[a-zA-Z0-9][a-zA-Z0-9_-]*$");
export const ARTIFACT_NAME_PATTERN = new RegExp("^[a-zA-Z0-9_{}*][a-zA-Z0-9._\\-{}*]*\\.[a-zA-Z0-9]+$");
export const TERMINAL_STATES = ["END","ABORT","HUMAN_ESCALATION"];
export const STANDARD_EFFORTS = ["none","minimal","low","medium","high","xhigh","max"];
export const ALLOWED_EFFORTS = ["orchestrator","auto","none","minimal","low","medium","high","xhigh","max","ultracode"];
export const ESCALATE_EFFORTS = ["+1","none","minimal","low","medium","high","xhigh","max","ultracode"];
export const ALLOWED_TOP_KEYS = ["specVersion","kind","orchestration","metadata","workspace","steps"];
export const ALLOWED_STEP_KEYS = ["id","name","assignee","uses","with","bounds","trigger","execution","instructions","custom_instructions","retry_instruction","inputs","executor","verification","outputs","transitions"];
export const ALLOWED_TRIGGER_TYPES = ["manual","after_step","webhook","schedule"];
export const ALLOWED_VER_TYPES = ["deterministic","judge","human"];
export const ALLOWED_MODEL_POLICIES = ["fast","balanced","reasoning"];
export const VALID_EVENT_TYPES = ["run.started","run.completed","run.failed","run.aborted","step.started","step.log","step.passed","step.failed","branch.forked","branch.joined","gate.checked","gate.waiting_human","gate.human_resolved","loop.retrying","loop.exhausted"];
export const RUNTIME_PROFILES = {
  "portable": {
    "id": "portable",
    "name": "Portable / Custom",
    "shortName": "Portable",
    "description": "Environment-neutral workflow authoring using standard effort levels and custom model names.",
    "defaultModel": "",
    "defaultEffort": "medium",
    "models": [],
    "efforts": [
      "none",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max"
    ],
    "effortNotes": {},
    "effortFallbackMap": {
      "ultracode": "xhigh"
    },
    "modelTierMap": {},
    "modelAliasMap": {},
    "install": {
      "strategy": "portable",
      "summary": ".agenticWorkflows/<workflow-id>.yaml",
      "workflowPath": ".agenticWorkflows/{workflowId}.yaml"
    }
  },
  "claude-code": {
    "id": "claude-code",
    "name": "Claude Code",
    "shortName": "Claude Code",
    "description": "Anthropic Claude Code CLI using CLAUDE.md orchestrator rules and installed agents.",
    "defaultModel": "",
    "defaultEffort": "medium",
    "models": [],
    "evergreenAliases": [
      "opus",
      "sonnet",
      "haiku",
      "opusplan",
      "sonnet[1m]",
      "opus[1m]"
    ],
    "modelNotes": {
      "opusplan": "Opus plan / Sonnet exec",
      "sonnet[1m]": "1M context",
      "opus[1m]": "1M context"
    },
    "efforts": [
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultracode"
    ],
    "effortNotes": {
      "ultracode": "xhigh + subagents"
    },
    "effortFallbackMap": {
      "none": "low",
      "minimal": "low"
    },
    "modelTierMap": {
      "fast": "haiku",
      "balanced": "sonnet",
      "reasoning": "opus"
    },
    "modelAliasMap": {
      "claude-opus": "opus",
      "claude-sonnet": "sonnet",
      "claude-haiku": "haiku"
    },
    "install": {
      "strategy": "claude-code",
      "summary": ".agenticWorkflows/<id>.yaml + CLAUDE.md",
      "workflowPath": ".agenticWorkflows/{workflowId}.yaml",
      "agentDir": ".claude/agents",
      "entrypointFile": "CLAUDE.md"
    }
  },
  "codex": {
    "id": "codex",
    "name": "OpenAI Codex CLI",
    "shortName": "Codex",
    "description": "OpenAI Codex CLI using AGENTS.md orchestrator rules and model_reasoning_effort.",
    "defaultModel": "",
    "defaultEffort": "high",
    "models": [],
    "efforts": [
      "none",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh"
    ],
    "effortNotes": {},
    "effortFallbackMap": {
      "max": "xhigh",
      "ultracode": "xhigh"
    },
    "modelTierMap": {},
    "modelAliasMap": {},
    "install": {
      "strategy": "codex",
      "summary": ".agenticWorkflows/<id>.yaml + AGENTS.md",
      "workflowPath": ".agenticWorkflows/{workflowId}.yaml",
      "agentDir": ".codex/agents",
      "entrypointFile": "AGENTS.md"
    }
  },
  "antigravity": {
    "id": "antigravity",
    "name": "Antigravity",
    "shortName": "Antigravity",
    "description": "Google Antigravity workspace skills (.agents/skills/<workflow>/SKILL.md).",
    "defaultModel": "",
    "defaultEffort": "high",
    "models": [],
    "efforts": [
      "low",
      "medium",
      "high",
      "xhigh"
    ],
    "effortNotes": {},
    "effortFallbackMap": {
      "none": "low",
      "minimal": "low",
      "max": "xhigh",
      "ultracode": "xhigh"
    },
    "modelTierMap": {},
    "modelAliasMap": {},
    "install": {
      "strategy": "antigravity",
      "summary": ".agents/skills/<id>/SKILL.md + references/workflow.yaml",
      "workflowPath": ".agents/skills/{workflowId}/references/workflow.yaml",
      "skillDir": ".agents/skills/{workflowId}",
      "entrypointFile": ".agents/skills/{workflowId}/SKILL.md"
    }
  },
  "opencode": {
    "id": "opencode",
    "name": "OpenCode",
    "shortName": "OpenCode",
    "description": "OpenCode CLI using AGENTS.md orchestrator rules with provider/model and effort.",
    "defaultModel": "",
    "defaultEffort": "high",
    "models": [],
    "efforts": [
      "low",
      "medium",
      "high",
      "xhigh",
      "max"
    ],
    "effortNotes": {},
    "effortFallbackMap": {
      "none": "low",
      "minimal": "low",
      "ultracode": "xhigh"
    },
    "modelTierMap": {},
    "modelAliasMap": {},
    "install": {
      "strategy": "opencode",
      "summary": ".agenticWorkflows/<id>.yaml + AGENTS.md",
      "workflowPath": ".agenticWorkflows/{workflowId}.yaml",
      "agentDir": ".opencode/agents",
      "entrypointFile": "AGENTS.md"
    }
  },
  "hermes": {
    "id": "hermes",
    "name": "Hermes Agent",
    "shortName": "Hermes",
    "description": "Nous Research Hermes Agent using SKILL.md (agentskills.io).",
    "defaultModel": "",
    "defaultEffort": "medium",
    "models": [],
    "efforts": [
      "none",
      "low",
      "medium",
      "high",
      "xhigh",
      "max"
    ],
    "effortNotes": {},
    "effortFallbackMap": {
      "minimal": "low",
      "ultracode": "xhigh"
    },
    "modelTierMap": {},
    "modelAliasMap": {},
    "install": {
      "strategy": "hermes",
      "summary": ".agenticWorkflows/<id>.yaml + .hermes/skills/<id>/SKILL.md",
      "workflowPath": ".agenticWorkflows/{workflowId}.yaml",
      "skillDir": ".hermes/skills/{workflowId}",
      "configPath": ".hermes/workflow-profile.yaml"
    }
  },
  "kiro": {
    "id": "kiro",
    "name": "Kiro",
    "shortName": "Kiro",
    "description": "Kiro spec-driven workspace using .kiro/steering/*.md orchestrator rules.",
    "defaultModel": "",
    "defaultEffort": "medium",
    "models": [],
    "modelNotes": {
      "auto": "Auto-routed"
    },
    "noEffortModels": [
      "auto"
    ],
    "efforts": [
      "low",
      "medium",
      "high",
      "xhigh",
      "max"
    ],
    "effortNotes": {},
    "effortFallbackMap": {
      "none": "low",
      "minimal": "low",
      "ultracode": "xhigh"
    },
    "modelTierMap": {},
    "modelAliasMap": {},
    "install": {
      "strategy": "kiro",
      "summary": ".agenticWorkflows/<id>.yaml + .kiro/steering/<id>.md",
      "workflowPath": ".agenticWorkflows/{workflowId}.yaml",
      "steeringPath": ".kiro/steering/{workflowId}.md",
      "agentDir": ".kiro/agents"
    }
  },
  "openbot": {
    "id": "openbot",
    "name": "Openbot",
    "shortName": "Openbot",
    "description": "Openbot harness using .agenticWorkflows/<id>.yaml and a portable adapter profile.",
    "defaultModel": "",
    "defaultEffort": "medium",
    "models": [],
    "efforts": [
      "none",
      "low",
      "medium",
      "high",
      "xhigh",
      "max"
    ],
    "effortNotes": {},
    "effortFallbackMap": {
      "minimal": "low",
      "ultracode": "xhigh"
    },
    "modelTierMap": {},
    "modelAliasMap": {},
    "install": {
      "strategy": "bot-adapter",
      "summary": ".agenticWorkflows/<id>.yaml + .openbot/workflows/<id>.adapter.yaml",
      "workflowPath": ".agenticWorkflows/{workflowId}.yaml",
      "adapterPath": ".openbot/workflows/{workflowId}.adapter.yaml"
    }
  },
  "grokbot": {
    "id": "grokbot",
    "name": "Grokbot",
    "shortName": "Grokbot",
    "description": "Grokbot harness using Grok model profiles and a portable workflow adapter.",
    "defaultModel": "",
    "defaultEffort": "high",
    "models": [],
    "efforts": [
      "low",
      "medium",
      "high",
      "xhigh"
    ],
    "effortNotes": {},
    "effortFallbackMap": {
      "none": "low",
      "minimal": "low",
      "max": "xhigh",
      "ultracode": "xhigh"
    },
    "modelTierMap": {},
    "modelAliasMap": {},
    "install": {
      "strategy": "bot-adapter",
      "summary": ".agenticWorkflows/<id>.yaml + .grokbot/workflows/<id>.adapter.yaml",
      "workflowPath": ".agenticWorkflows/{workflowId}.yaml",
      "adapterPath": ".grokbot/workflows/{workflowId}.adapter.yaml"
    }
  }
};
export const RUNTIME_REGISTRY = {
  standardEfforts: STANDARD_EFFORTS,
  runtimes: RUNTIME_PROFILES,
};
