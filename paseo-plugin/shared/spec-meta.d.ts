// AUTO-GENERATED FROM spec/*.json BY scripts/sync-core.mjs — DO NOT EDIT DIRECTLY.

export interface RuntimeInstallSpec {
  strategy: string;
  summary: string;
  workflowPath?: string;
  agentDir?: string;
  entrypointFile?: string;
  commandsDir?: string;
  promptsDir?: string;
  skillDir?: string;
  skillsDir?: string;
  adapterPath?: string;
}

export interface RuntimeProfileSpec {
  id: string;
  name: string;
  shortName: string;
  description: string;
  defaultModel: string;
  defaultEffort: string;
  models: string[];
  evergreenAliases?: string[];
  noEffortModels?: string[];
  modelNotes?: Record<string, string>;
  efforts: string[];
  effortNotes: Record<string, string>;
  effortFallbackMap: Record<string, string>;
  modelTierMap: Record<string, string>;
  modelAliasMap: Record<string, string>;
  install: RuntimeInstallSpec;
}

export declare const SPEC_VERSION: string;
export declare const SPEC_VERSION_PATTERN: RegExp;
export declare const STEP_ID_PATTERN: RegExp;
export declare const ARTIFACT_NAME_PATTERN: RegExp;
export declare const TERMINAL_STATES: string[];
export declare const STANDARD_EFFORTS: string[];
export declare const ALLOWED_EFFORTS: string[];
export declare const ESCALATE_EFFORTS: string[];
export declare const ALLOWED_TOP_KEYS: string[];
export declare const ALLOWED_STEP_KEYS: string[];
export declare const ALLOWED_TRIGGER_TYPES: string[];
export declare const ALLOWED_VER_TYPES: string[];
export declare const ALLOWED_MODEL_POLICIES: string[];
export declare const VALID_EVENT_TYPES: string[];
export declare const RUNTIME_PROFILES: Record<string, RuntimeProfileSpec>;
export declare const RUNTIME_REGISTRY: {
  standardEfforts: string[];
  runtimes: Record<string, RuntimeProfileSpec>;
};
