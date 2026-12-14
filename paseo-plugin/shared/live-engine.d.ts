// AUTO-GENERATED FROM core/ — DO NOT EDIT DIRECTLY. Run `node scripts/sync-core.mjs`.
export interface EngineArtifact {
  name?: string;
  dir?: string;
  path?: string;
  required?: boolean;
  source?: string;
  mode?: "create" | "update" | string;
}

export type EngineArtifactSpec = string | EngineArtifact;

export interface EngineVerificationGate {
  id?: string;
  type?: "deterministic" | "judge" | "human" | string;
  command?: string;
  expectExitCode?: number;
  rule?: string;
  rubric?: string;
  prompt?: string;
  message?: string;
  show?: string[];
}

export interface EngineExecutor {
  agent?: string;
  role?: string;
  provider?: string;
  runtime?: string;
  model?: string;
  modelPolicy?: string;
  effort?: string;
  budget?: {
    timeoutSec?: number;
    maxTokens?: number;
  };
  [key: string]: unknown;
}

export interface EnginePassEdge {
  id?: string;
  when?: string;
  default?: boolean;
  goto?: string;
  parallel?: string[];
}

export interface EngineFailEdge {
  id?: string;
  when?: string;
  default?: boolean;
  goto?: string;
  bounds?: { min?: number; max?: number; scope?: string };
  inject?: Record<string, string>;
  escalate?: { provider?: string; model?: string; effort?: string };
  invalidate_ephemeral_inputs?: boolean;
  onExhausted?: { goto?: string };
}

export interface EngineExecutionConfig {
  mode?: "single" | "for_each" | string;
  items?: string;
  item_key?: string;
  dependency_field?: string;
  max_concurrency?: number;
}

export interface EngineStepTrigger {
  type?: string;
  from?: string[];
  steps?: string[];
  or_after_step?: string[];
  join?: "all" | "any" | string;
  [key: string]: unknown;
}

export interface EngineStepBounds {
  min?: number;
  max?: number;
  scope?: string;
}

export interface EngineWorkflowStep {
  id: string;
  name?: string;
  uses?: string;
  with?: Record<string, string>;
  trigger?: EngineStepTrigger;
  bounds?: EngineStepBounds;
  instructions?: string;
  custom_instructions?: string;
  retry_instruction?: string;
  inputs?: EngineArtifactSpec[];
  outputs?: EngineArtifactSpec[];
  executor?: EngineExecutor;
  execution?: EngineExecutionConfig;
  verification?: EngineVerificationGate[];
  transitions?: {
    on_pass?: EnginePassEdge | EnginePassEdge[];
    on_fail?: EngineFailEdge | EngineFailEdge[];
  };
}

export interface EngineWorkflowDoc {
  metadata?: {
    id?: string;
    name?: string;
    [key: string]: unknown;
  };
  workspace?: {
    dir?: string;
    variables?: string[];
    artifactRoot?: string;
    [key: string]: unknown;
  };
  steps?: EngineWorkflowStep[];
}

export interface InjectedFileEntry {
  slot: string;
  path: string | null;
  snippet: string;
}

export interface RetryContext {
  attempt?: number;
  max?: number;
  fromStep?: string;
  reason?: string;
  humanComment?: string;
  inject?: string | string[];
  injectedFiles?: InjectedFileEntry[];
  [key: string]: unknown;
}

export interface ForEachItem {
  id: string;
  label: string;
  raw: unknown;
  dependsOn: string[];
}

export interface ForEachPromptItem {
  i?: number;
  position?: number;
  index?: number;
  total?: number;
  n?: number;
  id?: string;
  label?: string;
  raw?: unknown;
}

export type ReadFileFn = (absPath: string) => Promise<string | null> | string | null;
export type ListMatchesFn = (dir: string, pattern: string) => Promise<string[]> | string[];
export type ListCommitsFn = (
  producerStepId: string | null,
) => Promise<string | unknown[] | null> | string | unknown[] | null;

export interface EngineExtraCtx {
  vars?: Record<string, unknown>;
  workspace?: Record<string, unknown>;
  doc?: EngineWorkflowDoc;
  steps?: Record<string, Record<string, unknown>>;
  commits?: string | unknown[];
  git?: { commits?: string | unknown[] };
  listMatches?: ListMatchesFn;
  listCommits?: ListCommitsFn;
  [key: string]: unknown;
}

export interface BuildStepPromptOptions {
  cwd?: string;
  retryContext?: RetryContext | null;
  injectedFiles?: InjectedFileEntry[];
  extraCtx?: EngineExtraCtx;
  forEachItem?: string | ForEachPromptItem | null;
}

export interface StepOutputContext {
  byName: Record<string, unknown>;
  byStem: Record<string, unknown>;
  missingRequired: Array<{ name: string; path: string }>;
}

export interface EdgeSelectionResult<T> {
  edge: T | null;
  matchedBy: "when" | "default" | "unconditional" | "none";
}

export interface RuntimeEffortProfile {
  efforts?: string[];
  defaultEffort?: string;
}

export interface ResolveInjectOptions {
  step?: EngineWorkflowStep | null;
  cwd?: string;
  varValues?: Record<string, string>;
  readFile?: ReadFileFn | null;
  verificationResults?: Record<string, unknown>;
  humanComment?: string;
  extraCtx?: EngineExtraCtx;
}

export interface InjectPayloadResult {
  lines: string[];
  injectedFiles: InjectedFileEntry[];
}

export interface ForEachItemOutcome<T = unknown> {
  id: string;
  label: string;
  item: ForEachItem;
  index: number;
  ok: boolean;
  value?: T;
  error?: unknown;
  skipped?: boolean;
  aborted?: boolean;
  reason?: string;
}

export interface ForEachRunResult<T = unknown> {
  results: Array<ForEachItemOutcome<T>>;
  allPassed: boolean;
  failedItems: Array<ForEachItemOutcome<T>>;
}

export interface RunWithConcurrencyOptions<T = unknown> {
  maxConcurrency?: number;
  runItem?: (item: ForEachItem, index: number, total: number) => Promise<T> | T;
  isAborted?: () => boolean;
}

export interface JudgeVerdict {
  verdict: "PASS" | "FAIL" | "UNKNOWN";
  passed: boolean;
  reason: string;
}

export interface CheckedInputArtifact {
  name: string;
  path: string;
  required: boolean;
}

export interface CheckedOutputArtifact {
  name: string;
  path: string;
  mode: string;
}

export interface ArtifactCheckResult {
  missingInputs: CheckedInputArtifact[];
  presentInputs: CheckedInputArtifact[];
  missingOutputs: CheckedOutputArtifact[];
  presentOutputs: CheckedOutputArtifact[];
}

export interface WorkflowGraphRunStepContext<TRetry = RetryContext> {
  retryContext: TRetry | null;
  epoch: number;
  runToken: number;
}

export interface WorkflowGraphStepResult {
  outcome: "passed" | "failed" | "abort";
  evalCtx?: Record<string, unknown>;
  reason?: string;
  verificationResults?: Record<string, unknown>;
  humanComment?: string;
  outCtx?: StepOutputContext | Record<string, unknown> | null;
}

export interface WorkflowGraphRetryInfo<TStep extends EngineWorkflowStep = EngineWorkflowStep> {
  fromStep: TStep;
  failEdge: EngineFailEdge;
  targetStep: TStep | null;
  attempt: number;
  max: number | null;
  reason: string;
  humanComment: string;
  evalCtx: Record<string, unknown>;
  verificationResults: Record<string, unknown>;
}

export interface WorkflowGraphExhaustedInfo<TStep extends EngineWorkflowStep = EngineWorkflowStep> {
  fromStep: TStep;
  failEdge: EngineFailEdge | null;
  target: string;
  max: number | null;
  reason: string;
}

export type WorkflowGraphExhaustedAction<TRetry = RetryContext> =
  | "continue"
  | "abort"
  | { goto: string; retryContext?: TRetry | null };

export interface WorkflowGraphBoundsInfo<TStep extends EngineWorkflowStep = EngineWorkflowStep> {
  step: TStep;
  max: number;
}

export interface WorkflowGraphResumeSkipResult {
  nextPass?: EdgeSelectionResult<EnginePassEdge> | null;
}

export interface WorkflowGraphHooks<
  TStep extends EngineWorkflowStep = EngineWorkflowStep,
  TRetry = RetryContext,
> {
  startStepId?: string;
  initialCompletedSteps?: Iterable<string>;
  isAborted?: () => boolean;
  onResumeSkip?: (
    step: TStep,
  ) =>
    | Promise<WorkflowGraphResumeSkipResult | null | void>
    | WorkflowGraphResumeSkipResult
    | null
    | void;
  runStep: (
    step: TStep,
    ctx: WorkflowGraphRunStepContext<TRetry>,
  ) => Promise<WorkflowGraphStepResult> | WorkflowGraphStepResult;
  onPassSelect?: (
    step: TStep,
    evalCtx: Record<string, unknown>,
  ) => Promise<EdgeSelectionResult<EnginePassEdge>> | EdgeSelectionResult<EnginePassEdge>;
  onFailSelect?: (
    step: TStep,
    evalCtx: Record<string, unknown>,
  ) => Promise<EdgeSelectionResult<EngineFailEdge>> | EdgeSelectionResult<EngineFailEdge>;
  onRetry?: (
    info: WorkflowGraphRetryInfo<TStep>,
  ) => Promise<TRetry | null | undefined> | TRetry | null | undefined;
  onExhausted?: (
    info: WorkflowGraphExhaustedInfo<TStep>,
  ) => Promise<WorkflowGraphExhaustedAction<TRetry>> | WorkflowGraphExhaustedAction<TRetry>;
  onBoundsExceeded?: (
    info: WorkflowGraphBoundsInfo<TStep>,
  ) => Promise<"continue" | "abort"> | "continue" | "abort";
  onFork?: (fromStep: TStep, targets: string[]) => void | Promise<void>;
  onJoinWait?: (joinStep: TStep, waitingParents: string[]) => void;
  onJoinReady?: (joinStep: TStep, joinMode: "all" | "any", arrivedParents: string[]) => void;
  onResetDownstream?: (targetId: string, downstreamSet: Set<string>) => void;
  initialRetryCounts?: Map<string, number> | Iterable<[string, number]> | Record<string, number>;
  initialStepRunCounts?: Map<string, number> | Iterable<[string, number]> | Record<string, number>;
  maxTotalExecutions?: number;
}

export interface WorkflowGraphResult {
  ok: boolean;
  aborted: boolean;
  terminal: "END" | "ABORT" | "HUMAN_ESCALATION" | string;
  reason: string;
  completedSteps: string[];
  retryCounts: Map<string, number>;
  stepRunCounts: Map<string, number>;
}

export declare const LIVE_TERMINAL_STATES: Set<string>;
export declare function stripExtension(name: string): string;
export declare function stripAnsi(text: string): string;
export declare function resolveDottedSegments(root: unknown, segments: string[]): unknown;

export declare function extractTextFields(
  text: string,
): Record<string, string | number | boolean | null>;
export declare function substituteVars(
  str: string | null | undefined,
  varValues?: Record<string, string>,
  extraCtx?: EngineExtraCtx,
): string;
export declare function joinPath(
  base: string | null | undefined,
  rel: string | null | undefined,
): string;
export declare function resolveArtifactPath(
  artifact: EngineArtifactSpec | null | undefined,
  cwd?: string,
  varValues?: Record<string, string>,
  extraCtx?: EngineExtraCtx,
): string;
export declare function buildStepPrompt(
  step: EngineWorkflowStep | null | undefined,
  doc: EngineWorkflowDoc | null | undefined,
  varValues?: Record<string, string>,
  options?: BuildStepPromptOptions,
): string;
export declare function evaluateCondition(
  expr: string | null | undefined,
  ctx?: Record<string, unknown>,
): Promise<boolean | null>;
export declare function loadStepOutputsContext(
  step: EngineWorkflowStep | null | undefined,
  cwd?: string,
  varValues?: Record<string, string>,
  readFile?: ReadFileFn | null,
  extraCtx?: EngineExtraCtx,
): Promise<StepOutputContext>;
export declare function selectPassEdge(
  step: EngineWorkflowStep | null | undefined,
  ctx?: Record<string, unknown>,
): Promise<EdgeSelectionResult<EnginePassEdge>>;
export declare function selectFailEdge(
  step: EngineWorkflowStep | null | undefined,
  ctx?: Record<string, unknown>,
): Promise<EdgeSelectionResult<EngineFailEdge>>;
export interface ResolvedStepProvider {
  requested: string;
  resolvedId: string;
  explicit: boolean;
  matched: boolean;
}

export declare function getStepExecutorProvider(step: EngineWorkflowStep | null | undefined): string;

export declare function resolveStepProviderId(
  stepOrRaw: EngineWorkflowStep | string | null | undefined,
  fallbackProvider?: string | null,
  candidates?: Array<string | { id: string; name?: string; shortName?: string }>,
): ResolvedStepProvider;

export declare function resolveEscalatedExecutor(
  step: EngineWorkflowStep | null | undefined,
  failEdge: EngineFailEdge | null | undefined,
  runtimeProfile?: RuntimeEffortProfile,
): EngineExecutor;
export declare function resolveInjectPayload(
  failEdge: EngineFailEdge | null | undefined,
  options?: ResolveInjectOptions,
): Promise<InjectPayloadResult>;
export declare function parseForEachItems(
  step: EngineWorkflowStep | null | undefined,
  doc: EngineWorkflowDoc | null | undefined,
  cwd?: string,
  varValues?: Record<string, string>,
  readFile?: ReadFileFn | null,
  extraCtx?: EngineExtraCtx,
): Promise<ForEachItem[]>;
export declare function runWithConcurrencyAndDeps<T = unknown>(
  items: ForEachItem[],
  options?: RunWithConcurrencyOptions<T>,
): Promise<ForEachRunResult<T>>;
export declare function buildJudgePrompt(
  gate: EngineVerificationGate | null | undefined,
  step: EngineWorkflowStep | null | undefined,
  cwd?: string,
  varValues?: Record<string, string>,
  outputsSummary?: unknown,
): string;
export declare function parseJudgeVerdict(text: string | null | undefined): JudgeVerdict;
export declare function checkStepArtifacts(
  step: EngineWorkflowStep | null | undefined,
  cwd?: string,
  varValues?: Record<string, string>,
  readFile?: ReadFileFn | null,
  extraCtx?: EngineExtraCtx,
): Promise<ArtifactCheckResult>;
export declare function formatMinuteBucket(
  date?: Date | number | string,
  timezone?: string | null,
): string | null;
export declare function matchesCron(
  cronExpr: string | null | undefined,
  date?: Date | number | string,
  timezone?: string | null,
): boolean;
export declare function collectDownstreamSteps(
  steps: EngineWorkflowStep[] | Map<string, EngineWorkflowStep> | null | undefined,
  startStepId: string | null | undefined,
): Set<string>;
export declare function executeWorkflowGraph<
  TStep extends EngineWorkflowStep = EngineWorkflowStep,
  TRetry = RetryContext,
>(
  doc: { steps?: TStep[] } | null | undefined,
  hooks: WorkflowGraphHooks<TStep, TRetry>,
): Promise<WorkflowGraphResult>;

export declare const DRY_RUN_MIN_STEP_MS: number;
export declare const DRY_RUN_MIN_SUBSTEP_MS: number;

export declare const RUNNING_BORDER_ANIM: {
  periodMs: number;
  tickMs: number;
  accent: string;
  highlight: string;
  primary: string;
  blocked: string;
};

export declare const DEFAULT_SHELL_GATE_TIMEOUT_MS: number;
export declare const DEFAULT_STEP_TIMEOUT_SEC: number;
export declare const MAX_TOTAL_EXECUTIONS: number;

export declare const CANVAS_ZOOM_BOUNDS: {
  min: number;
  max: number;
  step: number;
  defaultZoom: number;
};

export declare function waitMinimumDuration(
  startedAt: number,
  minMs?: number,
  options?: {
    isAborted?: () => boolean;
    sleepFn?: ((ms: number) => Promise<void>) | null;
    sliceMs?: number;
  },
): Promise<boolean>;

export interface StepCardRunActionMeta {
  label: string;
  kind: "running" | "blocked" | "passed" | "failed" | "idle";
  clickable: boolean;
}

export declare function stepCardRunActionMeta(
  status: string | null | undefined,
): StepCardRunActionMeta;

export interface RerunSeedState<TAgent = unknown, TEsc = unknown> {
  isPartialRerun: boolean;
  downstream: Set<string>;
  completedSteps: string[];
  stepStatus: Record<string, string>;
  stepAgents: Record<string, TAgent>;
  stepEscalation: Record<string, TEsc>;
  stepRunCounts: Record<string, number>;
  retryCounts: Record<string, number>;
}

export declare function buildRerunSeedState<TAgent = unknown, TEsc = unknown>(
  doc: { steps?: EngineWorkflowStep[] } | null | undefined,
  startStepId?: string | null,
  prevState?: {
    completedSteps?: Iterable<string> | null;
    stepStatus?: Record<string, string> | Map<string, string> | null;
    stepAgents?: Record<string, TAgent> | null;
    stepTerminals?: Record<string, TAgent> | null;
    stepEscalation?: Record<string, TEsc> | null;
    stepRunCounts?: Record<string, number> | Map<string, number> | null;
    retryCounts?: Record<string, number> | Map<string, number> | null;
  },
): RerunSeedState<TAgent, TEsc>;

export declare function globToRegExp(pattern: string): RegExp;
export declare function parseGitLogCommits(stdout: string): Array<{ sha: string; subject: string }>;
export declare function resolveSubworkflowCandidates(
  usesValue: string,
  opts?: { baseDir?: string; cwd?: string; repoRoot?: string },
): string[];

export interface ProviderInvocationResult {
  argv: string[];
  postLaunchPrompt: string | null;
  warnings: string[];
  kind: string;
  model: string;
  effort: string;
  agent: string;
}

export declare function buildProviderInvocation(
  runtimeId: string | null | undefined,
  binary: string,
  step: EngineWorkflowStep | null | undefined,
  prompt: string,
  profile?: RuntimeEffortProfile & {
    shortName?: string;
    models?: string[];
    evergreenAliases?: string[];
    modelAliasMap?: Record<string, string>;
  },
  options?: { headlessDirect?: boolean },
): ProviderInvocationResult;

export interface CanonicalCheckpoint {
  version: number;
  runId: string;
  workflowId: string;
  filePath: string | null;
  mode: "dry-run" | "live";
  status: string;
  selectedProvider: string | null;
  varValues: Record<string, string>;
  stepStatus: Record<string, string>;
  stepAgents: Record<string, unknown>;
  stepEscalation: Record<string, unknown>;
  completedSteps: string[];
  stepRunCounts: Record<string, number>;
  retryCounts: Record<string, number>;
  currentStepId: string | null;
  updatedAt: string;
}

export declare function normalizeCheckpoint(
  raw: Record<string, unknown> | null | undefined,
  defaults?: { status?: string; runId?: string; workflowId?: string; filePath?: string | null },
): CanonicalCheckpoint | null;

export declare function createCheckpointPayload(fields?: Record<string, unknown>): CanonicalCheckpoint;
