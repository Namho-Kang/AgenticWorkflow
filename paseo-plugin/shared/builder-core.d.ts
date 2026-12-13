// AUTO-GENERATED FROM core/ — DO NOT EDIT DIRECTLY. Run `node scripts/sync-core.mjs`.
import type { WorkflowDiagnostic, WorkflowDoc, WorkflowStep } from "./contracts";

export declare const DEFAULT_SPEC_VERSION: string;
export declare const BUILDER_TERMINAL_STATES: Set<string>;
export declare const DEFAULT_RETRY_INSTRUCTION: string;

export declare function slugifyId(raw: string): string;
export declare function normalizeAssignees(raw: string[] | string | null | undefined): string[];
export declare function normalizeVariableNames(raw: string[] | string | null | undefined): string[];
export declare function normalizeVariableOptions(
  raw: Record<string, string[] | string> | null | undefined,
): Record<string, string[]>;
export declare function getWorkflowVariables(doc: WorkflowDoc | null | undefined): string[];
export declare function getWorkflowVariableOptions(
  doc: WorkflowDoc | null | undefined,
  catalogOptions?: Record<string, string[] | string> | null,
): Record<string, string[]>;
export declare function getVariableValueOptions(
  doc: WorkflowDoc | null | undefined,
  varName: string,
  catalogOptions?: Record<string, string[] | string> | null,
): string[];
export declare function getWorkflowAssignees(doc: WorkflowDoc | null | undefined): string[];
export declare function getMergedAssigneeCatalog(
  doc: WorkflowDoc | null | undefined,
  catalogAssignees?: string[] | string | null,
): string[];
export declare function getStepAssigneeOptions(
  doc: WorkflowDoc | null | undefined,
  step: WorkflowStep | null | undefined,
  catalogAssignees?: string[] | string | null,
): Array<{ value: string; label: string }>;
export declare function formatStepAssigneeBadge(step: WorkflowStep | null | undefined): string;
export declare function asArray<T>(val: T | T[] | undefined | null): T[];
export declare function splitFilenameParts(rawName: string): {
  stem: string;
  varName: string;
  ext: string;
};
export declare function joinFilenameParts(stem: string, varName: string, ext: string): string;
export declare function toTitleCase(str: string): string;
export declare function humanizeIdentifier(id: string): string;
export declare function humanizeAgentName(agentId: string): string;
export declare function buildWorkflowDictionary(doc: WorkflowDoc | null | undefined): {
  steps: Map<string, string>;
  outputs: Map<string, string>;
  verifications: Map<string, string>;
};
export declare function humanizeReferencePath(
  pathExpr: string,
  dict: ReturnType<typeof buildWorkflowDictionary>,
): string;
export declare function getIncomingInjectMap(
  doc: WorkflowDoc | null | undefined,
): Map<
  string,
  Map<string, Array<{ srcStepId: string; srcStepName: string; edgeId: string; expr: string }>>
>;
export declare function getDownstreamForEachRequirements(
  step: WorkflowStep,
  doc: WorkflowDoc | null | undefined,
): Array<
  | {
      kind: "output";
      outputName: string;
      targetStepId: string;
      targetStepName: string;
      itemKey: string;
      depField: string;
    }
  | {
      kind: "commits";
      targetStepId: string;
      targetStepName: string;
    }
>;
export declare function getDefaultRetryAppendix(
  step: WorkflowStep,
  doc: WorkflowDoc | null | undefined,
): string;
export declare function generateStructuredStepPrompt(
  step: WorkflowStep,
  doc: WorkflowDoc | WorkflowStep[] | null | undefined,
): string;
export declare function buildFullStepInstructions(step: WorkflowStep, doc: WorkflowDoc): string;
export declare function syncAfterStepTriggers(doc: WorkflowDoc): Map<string, string[]>;
export declare function syncAutoStepInstructions(doc: WorkflowDoc): WorkflowDoc;
export declare function createEmptyStep(index: number, prevStepId?: string): WorkflowStep;
export declare function createBlankWorkflow(
  specVersion?: string,
  workspaceLists?: {
    assignees?: string[];
    variables?: string[];
    variableOptions?: Record<string, string[]>;
  } | null,
): WorkflowDoc;
export declare function computeBuilderGraph(
  steps?: WorkflowStep[],
  options?: {
    excludeForkLanes?: boolean;
    forkStepIds?: Set<string>;
    forkSourceIds?: Set<string>;
  },
): {
  incomingByStep: Map<string, Array<{ stepId: string; stepName: string; kind: "pass" | "fail" }>>;
  parallelPeersByStep: Map<string, Set<string>>;
  retryTargetIds: Set<string>;
  bypassByStep: Map<string, string[]>;
  retryByStep: Map<string, string[]>;
  skipLanes: Array<{ srcIdx: number; dstIdx: number }>;
  retryLanes: Array<{ srcIdx: number; dstIdx: number; max: number }>;
  isTrueBypass: (srcId: string, dstId: string) => boolean;
  forkStepIds: Set<string>;
  forkSourceIds: Set<string>;
};
export declare function deleteStepAndRewire(doc: WorkflowDoc, idx: number): WorkflowDoc;
export declare function insertStepAndRewire(
  doc: WorkflowDoc,
  afterIdx: number,
  options?: {
    stepName?: string;
    defaultAgent?: string;
    defaultModel?: string;
    defaultEffort?: string;
    inBranch?: boolean;
  },
): { doc: WorkflowDoc; newStep: WorkflowStep };
export interface BuilderJoinBanner {
  fromStepIds: string[];
  fromStepNames: string[];
  joinMode: string;
  forkKind: "parallel" | "conditional";
}

export interface BuilderForkBranch {
  id: string;
  index: number;
  label: string;
  condition: string;
  rootTargetId: string;
  stepIds: string[];
  stepIndices: number[];
  exitTarget: string;
  exitTargetName: string;
  isDirectBypass: boolean;
}

export interface BuilderRenderStepItem {
  type: "step";
  stepId: string;
  stepIndex: number;
  joinBanner: BuilderJoinBanner | null;
}

export interface BuilderRenderForkItem {
  type: "fork";
  id: string;
  kind: "parallel" | "conditional";
  sourceStepId: string;
  sourceStepName: string;
  joinStepId: string | null;
  joinStepName: string | null;
  joinMode: string;
  totalStepCount: number;
  branches: BuilderForkBranch[];
}

export type BuilderRenderItem = BuilderRenderStepItem | BuilderRenderForkItem;

export declare function validateBuilderDoc(doc: WorkflowDoc | null | undefined): WorkflowDiagnostic[];
export declare function buildBuilderRenderTree(
  doc: WorkflowDoc | null | undefined,
): { items: BuilderRenderItem[] };

export interface BranchTone {
  dot: string;
  border: string;
  borderHex: string;
  bg: string;
  bgHex: string;
}

export declare const BRANCH_TONES: BranchTone[];
export declare function compileWorkflowToA2UI(doc: WorkflowDoc | null | undefined): string;
export declare function compileWorkflowToOpenUI(doc: WorkflowDoc | null | undefined): string;
export declare function getStepChatCommand(
  wfId: string,
  stepId: string,
  runtimeId?: string,
): { command: string; filePath: string };
export declare function buildRuntimeInstallSummary(
  doc: WorkflowDoc | null | undefined,
  runtimeId?: string,
): string;
