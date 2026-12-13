// AUTO-GENERATED FROM core/ — DO NOT EDIT DIRECTLY. Run `node scripts/sync-core.mjs`.
import type { WorkflowDiagnostic, WorkflowDoc } from "./contracts";

export declare const TOP_KEY_ORDER: string[];
export declare const METADATA_KEY_ORDER: string[];
export declare const WORKSPACE_KEY_ORDER: string[];
export declare const STEP_KEY_ORDER: string[];

export interface ValidateWorkflowOptions {
  registry?: {
    standardEfforts?: string[];
    runtimes?: Record<
      string,
      {
        name?: string;
        defaultEffort?: string;
        efforts?: string[];
        effortFallbackMap?: Record<string, string>;
      }
    >;
  } | null;
  runtimeId?: string | null;
  defaultSpecVersion?: string;
  specVersionPattern?: RegExp;
  stepIdPattern?: RegExp;
  terminalStates?: Set<string> | string[];
  allowedTopKeys?: Set<string> | string[];
  allowedStepKeys?: Set<string> | string[];
  allowedTriggerTypes?: Set<string> | string[];
  allowedVerTypes?: Set<string> | string[];
  allowedModelPolicies?: Set<string> | string[];
  allowedEfforts?: Set<string> | string[];
  escalateEfforts?: Set<string> | string[];
}

export declare function parseYaml(text: string): unknown;
export declare function stringifyYaml(doc: unknown): string;
export declare function validateWorkflowDoc(
  doc: WorkflowDoc | Record<string, unknown> | unknown,
  options?: ValidateWorkflowOptions,
): WorkflowDiagnostic[];
