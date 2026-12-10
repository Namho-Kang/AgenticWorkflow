/**
 * AgenticWorkflow Live Execution Engine (Pure TypeScript, Zero Imports)
 *
 * Shared pure-TS workflow execution primitives used across the Paseo plugin
 * (zero Node built-ins, zero React/React Native imports).
 *
 * All filesystem / I/O operations are injected via callbacks:
 *   readFile(absPath) -> Promise<string | null>
 *   listMatches?(dir, pattern) -> Promise<string[]>
 *   listCommits?(producerStepId) -> Promise<string | unknown[] | null>
 */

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
  escalate?: { model?: string; effort?: string };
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
export type ListCommitsFn = (producerStepId: string | null) => Promise<string | unknown[] | null> | string | unknown[] | null;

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

const DEFAULT_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const MAX_SNIPPET_CHARS = 2000;
const TERMINAL_STATES = new Set(["END", "ABORT", "HUMAN_ESCALATION"]);

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function getBaseName(p: string): string {
  if (!p || typeof p !== "string") return "";
  const clean = p.replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function stripExtension(name: string): string {
  if (!name || typeof name !== "string") return "";
  const base = getBaseName(name);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

function getDirName(p: string): string {
  if (!p || typeof p !== "string") return ".";
  const clean = p.replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  if (idx < 0) return ".";
  if (idx === 0) return "/";
  return clean.slice(0, idx);
}

function truncateSnippet(text: string, maxChars = MAX_SNIPPET_CHARS): string {
  if (typeof text !== "string") return "";
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n... (truncated)`;
}

function stripAnsi(text: string): string {
  if (typeof text !== "string") return "";
  return text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
}

function normalizeHeadingKey(s: string): string {
  return String(s || "")
    .replace(/^#+\s*/, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function slugifyId(s: string, fallback: string): string {
  const slug = String(s || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || fallback;
}

function buildEffectiveCtx(
  doc: EngineWorkflowDoc | null | undefined,
  varValues: Record<string, string> = {},
  extraCtx: EngineExtraCtx = {},
): EngineExtraCtx {
  const merged: EngineExtraCtx = { ...(extraCtx || {}) };
  if (doc?.workspace) {
    merged.workspace = { ...doc.workspace, ...(merged.workspace || {}) };
  }
  if (!merged.vars) {
    merged.vars = { ...(varValues || {}) };
  } else {
    merged.vars = { ...(varValues || {}), ...merged.vars };
  }
  return merged;
}

function lookupRaw(container: unknown, key: string): { found: boolean; value: unknown } {
  if (container == null) return { found: false, value: undefined };
  if (container instanceof Map) {
    if (container.has(key)) return { found: true, value: container.get(key) };
    return { found: false, value: undefined };
  }
  if (typeof container === "object" && Object.prototype.hasOwnProperty.call(container, key)) {
    return { found: true, value: (container as Record<string, unknown>)[key] };
  }
  return { found: false, value: undefined };
}

function lookupStemInContainer(container: unknown, stem: string): { found: boolean; value: unknown } {
  if (container == null) return { found: false, value: undefined };
  const keys =
    container instanceof Map
      ? Array.from(container.keys()).map(String)
      : typeof container === "object"
        ? Object.keys(container as Record<string, unknown>)
        : [];

  let fallbackKey: string | null = null;
  for (const k of keys) {
    if (stripExtension(k) === stem) {
      if (k.toLowerCase().endsWith(".json")) {
        const val =
          container instanceof Map ? container.get(k) : (container as Record<string, unknown>)[k];
        return { found: true, value: val };
      }
      if (fallbackKey === null) fallbackKey = k;
    }
  }
  if (fallbackKey !== null) {
    const val =
      container instanceof Map
        ? container.get(fallbackKey)
        : (container as Record<string, unknown>)[fallbackKey];
    return { found: true, value: val };
  }
  return { found: false, value: undefined };
}

function resolveDottedSegments(root: unknown, segments: string[]): unknown {
  let cur: unknown = root;
  let i = 0;
  while (i < segments.length) {
    if (cur == null) return undefined;
    const seg = segments[i];

    if (typeof cur === "string") {
      const fields = extractTextFields(cur);
      const exact = lookupRaw(fields, seg);
      if (exact.found) {
        cur = exact.value;
        i += 1;
        continue;
      }
      const lower = lookupRaw(fields, String(seg).toLowerCase());
      if (lower.found) {
        cur = lower.value;
        i += 1;
        continue;
      }
      return undefined;
    }

    if (i + 1 < segments.length) {
      const joined2 = `${seg}.${segments[i + 1]}`;
      const hit2 = lookupRaw(cur, joined2);
      if (hit2.found) {
        cur = hit2.value;
        i += 2;
        continue;
      }
    }

    const hit = lookupRaw(cur, seg);
    if (hit.found) {
      cur = hit.value;
      i += 1;
      continue;
    }

    if (typeof cur === "object" && !(cur instanceof Map)) {
      const obj = cur as Record<string, unknown>;
      if (obj.byName || obj.byStem) {
        if (i + 1 < segments.length) {
          const joined2 = `${seg}.${segments[i + 1]}`;
          const hitName2 = lookupRaw(obj.byName, joined2);
          if (hitName2.found) {
            cur = hitName2.value;
            i += 2;
            continue;
          }
        }
        const hitStem = lookupRaw(obj.byStem, seg);
        if (hitStem.found) {
          cur = hitStem.value;
          i += 1;
          continue;
        }
        const hitName = lookupRaw(obj.byName, seg);
        if (hitName.found) {
          cur = hitName.value;
          i += 1;
          continue;
        }
      }
    }

    const stemHit = lookupStemInContainer(cur, seg);
    if (stemHit.found) {
      cur = stemHit.value;
      i += 1;
      continue;
    }

    if (typeof cur === "object" && !(cur instanceof Map) && !Array.isArray(cur)) {
      const obj = cur as Record<string, unknown>;
      const lowerSeg = String(seg).toLowerCase();
      const matchedKey = Object.keys(obj).find((k) => k.toLowerCase() === lowerSeg);
      if (matchedKey !== undefined) {
        cur = obj[matchedKey];
        i += 1;
        continue;
      }
    }

    if (Array.isArray(cur) && /^\d+$/.test(String(seg))) {
      cur = cur[Number(seg)];
      i += 1;
      continue;
    }

    return undefined;
  }
  return cur;
}

function parseScalarValue(raw: string): string | number | boolean | null {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    return s.slice(1, -1);
  }
  const cleaned = s
    .replace(/^\*\*(.*)\*\*$/, "$1")
    .replace(/^`(.*)`$/, "$1")
    .trim();
  if (cleaned === "true") return true;
  if (cleaned === "false") return false;
  if (cleaned === "null") return null;
  if (/^-?\d+(\.\d+)?$/.test(cleaned)) return Number(cleaned);
  return cleaned;
}

// ---------------------------------------------------------------------------
// 0. extractTextFields
// ---------------------------------------------------------------------------

/**
 * Extracts simple `key: value` fields and `PASS`/`FAIL` status markers from
 * Markdown or plain-text artifacts so condition expressions like
 * `outputs.review_doc.status == 'PASS'` work seamlessly on non-JSON outputs.
 */
export function extractTextFields(text: string): Record<string, string | number | boolean | null> {
  const fields: Record<string, string | number | boolean | null> = {};
  if (typeof text !== "string" || !text.trim()) return fields;

  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const kv = line.match(
      /^(?:[-*+>]\s+)?(?:#+\s+)?(?:\*\*|__)?([A-Za-z][A-Za-z0-9 _-]{0,48})(?:\*\*|__)?\s*:\s*(.+)$/,
    );
    if (kv) {
      const rawKey = kv[1].trim();
      const normKey = rawKey.toLowerCase().replace(/[\s-]+/g, "_");
      const val = parseScalarValue(kv[2]);
      if (normKey && val !== "") {
        fields[normKey] = val;
        if (rawKey !== normKey) fields[rawKey.toLowerCase()] = val;
      }
    }
  }

  if (fields.status === undefined && fields.verdict !== undefined) {
    fields.status = fields.verdict;
  }

  if (fields.status === undefined) {
    const verdictMatch = text.match(/\b(?:VERDICT|STATUS|RESULT)\s*[:=-]\s*(?:\*\*)?(PASS|FAIL)(?:\*\*)?\b/i);
    if (verdictMatch) {
      fields.status = verdictMatch[1].toUpperCase();
    } else {
      const standalone = text.match(/^\s*(?:#+\s*)?(?:\*\*)?(PASS|FAIL)(?:\*\*)?\s*$/im);
      if (standalone) {
        fields.status = standalone[1].toUpperCase();
      }
    }
  }

  return fields;
}

// ---------------------------------------------------------------------------
// 1. substituteVars
// ---------------------------------------------------------------------------

/**
 * Replaces `{var}` placeholders from `varValues` and `${{ ... }}` template
 * expressions (`workspace.artifactRoot`, `trigger.payload.<k>`, `run.id`,
 * `steps.<id>.outputs.<name>`, etc.) from `extraCtx`. Runs up to 4 passes.
 */
export function substituteVars(
  str: string | null | undefined,
  varValues: Record<string, string> = {},
  extraCtx: EngineExtraCtx = {},
): string {
  if (str == null || typeof str !== "string") return "";
  const vars = varValues && typeof varValues === "object" ? varValues : {};
  const ctx = extraCtx && typeof extraCtx === "object" ? extraCtx : {};

  let out = str;
  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    const next = out.replace(
      /\$\{\{\s*([^}]+?)\s*\}\}|\{([a-zA-Z0-9_.-]+)\}/g,
      (full: string, exprPath: string | undefined, varKey: string | undefined) => {
        if (exprPath !== undefined) {
          const trimmed = exprPath.trim();
          const segs = trimmed.split(".").filter(Boolean);
          let val = resolveDottedSegments(ctx, segs);
          if (val === undefined && ctx.doc) {
            val = resolveDottedSegments(ctx.doc, segs);
          }
          if (val === undefined) {
            val = resolveDottedSegments(vars, segs);
          }
          if (val !== undefined && val !== null) {
            const replacement = typeof val === "object" ? JSON.stringify(val) : String(val);
            if (replacement !== full) changed = true;
            return replacement;
          }
          return full;
        }

        if (varKey !== undefined) {
          let val: unknown = vars[varKey];
          if ((val === undefined || val === "") && ctx.vars && typeof ctx.vars === "object") {
            val = ctx.vars[varKey];
          }
          if (val === undefined && varKey.includes(".")) {
            val = resolveDottedSegments(vars, varKey.split("."));
          }
          if (val !== undefined && val !== null && val !== "") {
            const replacement = String(val);
            if (replacement !== full) changed = true;
            return replacement;
          }
          return full;
        }
        return full;
      },
    );
    out = next;
    if (!changed) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 2. joinPath
// ---------------------------------------------------------------------------

function normalizePosixPath(raw: string): string {
  if (!raw || typeof raw !== "string") return ".";
  const isAbs = raw.startsWith("/");
  const parts = raw.split("/");
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!isAbs) {
        stack.push("..");
      }
    } else {
      stack.push(part);
    }
  }
  if (isAbs) {
    return "/" + stack.join("/");
  }
  return stack.length > 0 ? stack.join("/") : ".";
}

/**
 * Pure-TS POSIX path join (handles absolute paths, trailing slashes, `./`, `..`).
 */
export function joinPath(base: string | null | undefined, rel: string | null | undefined): string {
  const b = typeof base === "string" ? base.trim() : "";
  const r = typeof rel === "string" ? rel.trim() : "";

  if (!r) return b ? normalizePosixPath(b) : ".";
  if (r.startsWith("/") || r.startsWith("~/") || /^[a-zA-Z]:[\\/]/.test(r)) {
    return normalizePosixPath(r);
  }
  if (!b || b === "." || b === "./") {
    return normalizePosixPath(r);
  }
  const combined = `${b.replace(/\/+$/, "")}/${r.replace(/^\/+/, "")}`;
  return normalizePosixPath(combined);
}

// ---------------------------------------------------------------------------
// 3. resolveArtifactPath
// ---------------------------------------------------------------------------

/**
 * Resolves an input or output artifact specification to a concrete path.
 */
export function resolveArtifactPath(
  artifact: EngineArtifactSpec | null | undefined,
  cwd = ".",
  varValues: Record<string, string> = {},
  extraCtx: EngineExtraCtx = {},
): string {
  if (!artifact) return "";
  if (typeof artifact === "string") {
    const sub = substituteVars(artifact, varValues, extraCtx).trim();
    return sub ? joinPath(cwd || ".", sub) : "";
  }
  if (typeof artifact !== "object") return "";

  if (typeof artifact.path === "string" && artifact.path.trim() !== "") {
    const subPath = substituteVars(artifact.path, varValues, extraCtx).trim();
    return subPath ? joinPath(cwd || ".", subPath) : "";
  }

  const name =
    typeof artifact.name === "string" ? substituteVars(artifact.name, varValues, extraCtx).trim() : "";
  const dirRaw =
    typeof artifact.dir === "string" && artifact.dir.trim() !== ""
      ? substituteVars(artifact.dir, varValues, extraCtx).trim()
      : "";

  const baseDir = dirRaw ? joinPath(cwd || ".", dirRaw) : cwd || ".";
  if (!name) return baseDir;
  return joinPath(baseDir, name);
}

// ---------------------------------------------------------------------------
// 4. buildStepPrompt
// ---------------------------------------------------------------------------

/**
 * Builds the complete agent prompt for a workflow step.
 */
export function buildStepPrompt(
  step: EngineWorkflowStep | null | undefined,
  doc: EngineWorkflowDoc | null | undefined,
  varValues: Record<string, string> = {},
  options: BuildStepPromptOptions = {},
): string {
  const {
    cwd = ".",
    retryContext = null,
    injectedFiles = [],
    extraCtx = {},
    forEachItem = null,
  } = options;

  const effCtx = buildEffectiveCtx(doc, varValues, extraCtx);
  const sub = (s: string) => substituteVars(s, varValues, effCtx);
  const wfName = doc?.metadata?.name || doc?.metadata?.id || "Workflow";
  const stepLabel = step?.name || step?.id || "Step";

  const lines: string[] = [`[AgenticWorkflow: ${wfName} | Step: ${stepLabel} (${step?.id || ""})]`];

  if (forEachItem != null) {
    if (typeof forEachItem === "string") {
      lines.push(`[Item 1/1: ${forEachItem}]`);
    } else {
      const pos =
        forEachItem.i != null
          ? forEachItem.i
          : forEachItem.position != null
            ? forEachItem.position
            : typeof forEachItem.index === "number"
              ? forEachItem.index + 1
              : 1;
      const total = forEachItem.total ?? forEachItem.n ?? "?";
      const label = forEachItem.label || forEachItem.id || JSON.stringify(forEachItem.raw ?? forEachItem);
      lines.push(`[Item ${pos}/${total}: ${label}]`);
    }
  }
  lines.push("");

  if (forEachItem && typeof forEachItem === "object") {
    const rawDetail = forEachItem.raw;
    if (rawDetail !== undefined && rawDetail !== null) {
      const detailStr =
        typeof rawDetail === "string" ? rawDetail.trim() : JSON.stringify(rawDetail, null, 2);
      if (detailStr && detailStr !== forEachItem.label) {
        lines.push("Work Item:");
        lines.push(sub(detailStr));
        lines.push("");
      }
    }
  }

  if (retryContext) {
    const attempt = retryContext.attempt ?? 1;
    const max = retryContext.max ?? "?";
    const fromStep = retryContext.fromStep || "previous verification";
    lines.push(`Retry Attempt ${attempt}/${max} (triggered from ${fromStep}):`);
    if (retryContext.reason) {
      lines.push(`Failure detail: ${sub(String(retryContext.reason))}`);
    }
    if (retryContext.humanComment) {
      lines.push(`Reviewer comment: ${sub(String(retryContext.humanComment))}`);
    }
    if (retryContext.inject) {
      if (Array.isArray(retryContext.inject)) {
        for (const l of retryContext.inject) {
          if (l) lines.push(sub(String(l)));
        }
      } else {
        lines.push(sub(String(retryContext.inject)));
      }
    }

    const mergedInjected: InjectedFileEntry[] = [];
    const seenSlots = new Set<string>();
    const allInjected = [
      ...(Array.isArray(retryContext.injectedFiles) ? retryContext.injectedFiles : []),
      ...(Array.isArray(injectedFiles) ? injectedFiles : []),
    ];
    for (const item of allInjected) {
      if (!item) continue;
      const key = `${item.slot || ""}::${item.path || ""}`;
      if (seenSlots.has(key)) continue;
      seenSlots.add(key);
      mergedInjected.push(item);
    }

    if (mergedInjected.length > 0) {
      lines.push("Injected Context:");
      for (const f of mergedInjected) {
        const header = f.path ? `- ${f.slot} (${f.path})` : `- ${f.slot}`;
        lines.push(header);
        if (f.snippet) {
          const indented = String(f.snippet)
            .split(/\r?\n/)
            .map((l) => `  ${l}`)
            .join("\n");
          lines.push(indented);
        }
      }
    }
    lines.push("");
  } else if (Array.isArray(injectedFiles) && injectedFiles.length > 0) {
    lines.push("Injected Context:");
    for (const f of injectedFiles) {
      if (!f) continue;
      const header = f.path ? `- ${f.slot} (${f.path})` : `- ${f.slot}`;
      lines.push(header);
      if (f.snippet) {
        lines.push(
          String(f.snippet)
            .split(/\r?\n/)
            .map((l) => `  ${l}`)
            .join("\n"),
        );
      }
    }
    lines.push("");
  }

  if (step?.instructions) {
    lines.push("Instructions:");
    lines.push(sub(step.instructions).trim());
    lines.push("");
  } else {
    lines.push(`Execute workflow step "${stepLabel}".`, "");
  }

  if (step?.custom_instructions && String(step.custom_instructions).trim()) {
    lines.push("Additional Instructions:");
    lines.push(sub(step.custom_instructions).trim());
    lines.push("");
  }

  const inputs = Array.isArray(step?.inputs) ? step.inputs : [];
  if (inputs.length > 0) {
    const inputLines: string[] = [];
    for (const inp of inputs) {
      const p = resolveArtifactPath(inp, cwd, varValues, effCtx);
      if (!p) continue;
      const opt = typeof inp === "object" && inp !== null && inp.required === false;
      const srcNote =
        typeof inp === "object" && inp !== null && inp.source ? ` [source: ${sub(inp.source)}]` : "";
      inputLines.push(
        `- ${p}${opt ? " (optional — read if present, skip if missing)" : " (required)"}${srcNote}`,
      );
    }
    if (inputLines.length > 0) {
      lines.push("Inputs:", ...inputLines, "");
    }
  }

  const outputs = Array.isArray(step?.outputs) ? step.outputs : [];
  if (outputs.length > 0) {
    const outputLines: string[] = [];
    for (const out of outputs) {
      const p = resolveArtifactPath(out, cwd, varValues, effCtx);
      if (!p) continue;
      const isUpdate = typeof out === "object" && out !== null && out.mode === "update";
      outputLines.push(`- ${p}${isUpdate ? " (mode: update — modify existing file in place)" : ""}`);
    }
    if (outputLines.length > 0) {
      lines.push("Expected Outputs:", ...outputLines, "");
    }
  }

  const checks = Array.isArray(step?.verification) ? step.verification : [];
  const detChecks = checks.filter((v) => v?.type === "deterministic" && v.command);
  const judgeChecks = checks.filter((v) => v?.type === "judge" && (v.rule || v.rubric));
  if (detChecks.length > 0 || judgeChecks.length > 0) {
    lines.push("Verification checks that will run after this step:");
    for (const v of detChecks) {
      const code = v.expectExitCode ?? 0;
      lines.push(`- [deterministic:${v.id || "check"}] ${sub(v.command || "")} (expectExitCode: ${code})`);
    }
    for (const v of judgeChecks) {
      const parts: string[] = [];
      if (v.rule) parts.push(`rule: ${sub(v.rule)}`);
      if (v.rubric) parts.push(`rubric: ${sub(v.rubric)}`);
      lines.push(`- [judge:${v.id || "review"}] ${parts.join(" | ")}`);
    }
    lines.push("");
  }

  if (retryContext && step?.retry_instruction && String(step.retry_instruction).trim()) {
    lines.push("Retry Instruction:");
    lines.push(sub(step.retry_instruction).trim());
    lines.push("");
  }

  return lines.join("\n").trim();
}

// ---------------------------------------------------------------------------
// 5. evaluateCondition (safe pure-TS tokenizer + recursive-descent parser)
// ---------------------------------------------------------------------------

interface ConditionToken {
  type: "OP" | "PUNCT" | "STR" | "NUM" | "BOOL" | "NULL" | "UNDEF" | "IDENT";
  value: string | number | boolean | null | undefined;
}

function tokenizeCondition(expr: string): ConditionToken[] | null {
  const tokens: ConditionToken[] = [];
  let i = 0;
  const len = expr.length;

  while (i < len) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    const three = expr.slice(i, i + 3);
    if (three === "===" || three === "!==") {
      tokens.push({ type: "OP", value: three });
      i += 3;
      continue;
    }

    const two = expr.slice(i, i + 2);
    if (two === "&&" || two === "||" || two === "==" || two === "!=" || two === ">=" || two === "<=") {
      tokens.push({ type: "OP", value: two });
      i += 2;
      continue;
    }

    if (ch === "(" || ch === ")" || ch === "[" || ch === "]" || ch === "," || ch === ".") {
      tokens.push({ type: "PUNCT", value: ch });
      i += 1;
      continue;
    }
    if (ch === "!" || ch === ">" || ch === "<") {
      tokens.push({ type: "OP", value: ch });
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1;
      let val = "";
      let closed = false;
      while (i < len) {
        const c = expr[i];
        if (c === "\\" && i + 1 < len) {
          const next = expr[i + 1];
          if (next === "n") val += "\n";
          else if (next === "t") val += "\t";
          else if (next === "r") val += "\r";
          else val += next;
          i += 2;
          continue;
        }
        if (c === quote) {
          i += 1;
          closed = true;
          break;
        }
        val += c;
        i += 1;
      }
      if (!closed) return null;
      tokens.push({ type: "STR", value: val });
      continue;
    }

    const prev = tokens[tokens.length - 1];
    const allowNeg =
      !prev ||
      prev.type === "OP" ||
      (prev.type === "PUNCT" && (prev.value === "(" || prev.value === "[" || prev.value === ","));
    if (/[0-9]/.test(ch) || (ch === "-" && allowNeg && i + 1 < len && /[0-9]/.test(expr[i + 1]))) {
      const start = i;
      if (ch === "-") i += 1;
      while (i < len && /[0-9]/.test(expr[i])) i += 1;
      if (i < len && expr[i] === "." && i + 1 < len && /[0-9]/.test(expr[i + 1])) {
        i += 1;
        while (i < len && /[0-9]/.test(expr[i])) i += 1;
      }
      tokens.push({ type: "NUM", value: Number(expr.slice(start, i)) });
      continue;
    }

    if (/[a-zA-Z_$]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[a-zA-Z0-9_$-]/.test(expr[i])) i += 1;
      const word = expr.slice(start, i);
      if (word === "true") tokens.push({ type: "BOOL", value: true });
      else if (word === "false") tokens.push({ type: "BOOL", value: false });
      else if (word === "null") tokens.push({ type: "NULL", value: null });
      else if (word === "undefined") tokens.push({ type: "UNDEF", value: undefined });
      else if (word === "contains" || word === "in") tokens.push({ type: "OP", value: word });
      else if (word === "and") tokens.push({ type: "OP", value: "&&" });
      else if (word === "or") tokens.push({ type: "OP", value: "||" });
      else if (word === "not") tokens.push({ type: "OP", value: "!" });
      else tokens.push({ type: "IDENT", value: word });
      continue;
    }

    return null;
  }

  return tokens;
}

function evalContains(left: unknown, right: unknown): boolean {
  if (left == null) return false;
  if (Array.isArray(left)) return left.some((x) => x === right || x == right);
  if (typeof left === "string") return left.includes(String(right ?? ""));
  if (left instanceof Map) return left.has(right);
  if (typeof left === "object") {
    const obj = left as Record<string, unknown>;
    if (typeof obj._raw === "string") return obj._raw.includes(String(right ?? ""));
    if (typeof obj.text === "string") return obj.text.includes(String(right ?? ""));
    return Object.prototype.hasOwnProperty.call(obj, String(right));
  }
  return false;
}

function evalIn(left: unknown, right: unknown): boolean {
  if (right == null) return false;
  if (Array.isArray(right)) return right.some((x) => x === left || x == left);
  if (typeof right === "string") return right.includes(String(left ?? ""));
  if (right instanceof Map) return right.has(left);
  if (typeof right === "object") {
    return Object.prototype.hasOwnProperty.call(right, String(left));
  }
  return false;
}

function compareOrdered(left: unknown, right: unknown, op: string): boolean {
  if (left == null || right == null) return false;
  const ln = typeof left === "number" ? left : Number(left);
  const rn = typeof right === "number" ? right : Number(right);
  const bothNum =
    !Number.isNaN(ln) &&
    !Number.isNaN(rn) &&
    String(left).trim() !== "" &&
    String(right).trim() !== "";
  const a = bothNum ? ln : String(left);
  const b = bothNum ? rn : String(right);
  if (op === ">") return a > b;
  if (op === "<") return a < b;
  if (op === ">=") return a >= b;
  if (op === "<=") return a <= b;
  return false;
}

/**
 * Evaluates a workflow condition expression (`when` or `judge.rule`) against `ctx`.
 * Returns `true` / `false` for valid expressions, or `null` if `expr` is not
 * a parseable deterministic expression (e.g. a natural-language judge rubric).
 */
export async function evaluateCondition(
  expr: string | null | undefined,
  ctx: Record<string, unknown> = {},
): Promise<boolean | null> {
  if (typeof expr !== "string" || !expr.trim()) return false;
  const tokens = tokenizeCondition(expr.trim());
  if (!tokens || tokens.length === 0) return null;

  let pos = 0;
  const peek = (): ConditionToken | undefined => tokens[pos];
  const consume = (): ConditionToken => tokens[pos++];

  function parseOr(): unknown {
    let left = parseAnd();
    while (peek()?.type === "OP" && peek()?.value === "||") {
      consume();
      const right = parseAnd();
      left = Boolean(left) || Boolean(right);
    }
    return left;
  }

  function parseAnd(): unknown {
    let left = parseNot();
    while (peek()?.type === "OP" && peek()?.value === "&&") {
      consume();
      const right = parseNot();
      left = Boolean(left) && Boolean(right);
    }
    return left;
  }

  function parseNot(): unknown {
    if (peek()?.type === "OP" && peek()?.value === "!") {
      consume();
      return !Boolean(parseNot());
    }
    return parseComparison();
  }

  function parseComparison(): unknown {
    const left = parsePrimary();
    const tok = peek();
    if (!tok || tok.type !== "OP") return left;

    const op = String(tok.value);
    if (
      op === "==" ||
      op === "!=" ||
      op === "===" ||
      op === "!==" ||
      op === ">" ||
      op === "<" ||
      op === ">=" ||
      op === "<=" ||
      op === "contains" ||
      op === "in"
    ) {
      consume();
      const right = parsePrimary();
      if (op === "==") return left == right;
      if (op === "!=") return left != right;
      if (op === "===") return left === right;
      if (op === "!==") return left !== right;
      if (op === "contains") return evalContains(left, right);
      if (op === "in") return evalIn(left, right);
      return compareOrdered(left, right, op);
    }
    return left;
  }

  function parsePrimary(): unknown {
    const tok = peek();
    if (!tok) throw new Error("Unexpected end of expression");

    if (tok.type === "PUNCT" && tok.value === "(") {
      consume();
      const val = parseOr();
      if (peek()?.type !== "PUNCT" || peek()?.value !== ")") {
        throw new Error("Missing closing parenthesis");
      }
      consume();
      return val;
    }

    if (tok.type === "PUNCT" && tok.value === "[") {
      consume();
      const arr: unknown[] = [];
      while (peek() && !(peek()?.type === "PUNCT" && peek()?.value === "]")) {
        arr.push(parseOr());
        if (peek()?.type === "PUNCT" && peek()?.value === ",") {
          consume();
        } else {
          break;
        }
      }
      if (peek()?.type !== "PUNCT" || peek()?.value !== "]") {
        throw new Error("Missing closing bracket");
      }
      consume();
      return arr;
    }

    if (
      tok.type === "STR" ||
      tok.type === "NUM" ||
      tok.type === "BOOL" ||
      tok.type === "NULL" ||
      tok.type === "UNDEF"
    ) {
      consume();
      return tok.value;
    }

    if (tok.type === "IDENT") {
      const segs = [String(consume().value)];
      while (peek()) {
        if (peek()?.type === "PUNCT" && peek()?.value === ".") {
          consume();
          const next = peek();
          if (!next || (next.type !== "IDENT" && next.type !== "NUM" && next.type !== "OP")) {
            throw new Error("Expected property name after '.'");
          }
          segs.push(String(consume().value));
        } else if (peek()?.type === "PUNCT" && peek()?.value === "[") {
          consume();
          const keyVal = parseOr();
          if (peek()?.type !== "PUNCT" || peek()?.value !== "]") {
            throw new Error("Missing closing ']' in path index");
          }
          consume();
          segs.push(String(keyVal));
        } else {
          break;
        }
      }
      let resolved = resolveDottedSegments(ctx, segs);
      if (resolved === undefined && ctx?.vars) {
        resolved = resolveDottedSegments(ctx.vars, segs);
      }
      return resolved;
    }

    throw new Error(`Unexpected token: ${String(tok.value)}`);
  }

  try {
    const value = parseOr();
    if (pos !== tokens.length) {
      return null;
    }
    return Boolean(value);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 6. loadStepOutputsContext
// ---------------------------------------------------------------------------

/**
 * Reads each declared output of `step` via `readFile(resolvedPath)`, parses JSON
 * if `.json` or valid JSON, otherwise keeps text + extracts `key: value` / `PASS|FAIL`
 * fields, and returns `{ byName, byStem, missingRequired }`.
 */
export async function loadStepOutputsContext(
  step: EngineWorkflowStep | null | undefined,
  cwd = ".",
  varValues: Record<string, string> = {},
  readFile?: ReadFileFn | null,
  extraCtx: EngineExtraCtx = {},
): Promise<StepOutputContext> {
  const byName: Record<string, unknown> = {};
  const byStem: Record<string, unknown> = {};
  const missingRequired: Array<{ name: string; path: string }> = [];
  const listMatches = typeof extraCtx?.listMatches === "function" ? extraCtx.listMatches : null;

  const outputs = Array.isArray(step?.outputs) ? step.outputs : [];
  if (outputs.length === 0 || typeof readFile !== "function") {
    return { byName, byStem, missingRequired };
  }

  for (const out of outputs) {
    const resolvedPath = resolveArtifactPath(out, cwd, varValues, extraCtx);
    const rawName =
      typeof out === "string"
        ? getBaseName(resolvedPath)
        : substituteVars(out.name || "", varValues, extraCtx).trim() || getBaseName(resolvedPath);
    const stem = stripExtension(rawName);
    const pathBase = getBaseName(resolvedPath);
    const pathStem = stripExtension(pathBase);

    let actualPath = resolvedPath;
    if (resolvedPath.includes("*") && listMatches) {
      try {
        const matches = await listMatches(getDirName(resolvedPath), getBaseName(resolvedPath));
        if (Array.isArray(matches) && matches.length > 0) {
          const first = String(matches[0]);
          actualPath = first.includes("/") ? first : joinPath(getDirName(resolvedPath), first);
        }
      } catch {
        // fall through to resolvedPath
      }
    }

    let content: string | null = null;
    try {
      content = await readFile(actualPath);
    } catch {
      content = null;
    }

    if (content === null || content === undefined) {
      missingRequired.push({ name: rawName, path: resolvedPath });
      continue;
    }

    const text = String(content);
    let parsedValue: unknown = null;
    const trimmed = text.trim();
    const actualBase = getBaseName(actualPath);
    const actualStem = stripExtension(actualBase);
    const looksJson =
      rawName.toLowerCase().endsWith(".json") ||
      pathBase.toLowerCase().endsWith(".json") ||
      actualBase.toLowerCase().endsWith(".json") ||
      trimmed.startsWith("{") ||
      trimmed.startsWith("[");

    if (looksJson && trimmed) {
      try {
        parsedValue = JSON.parse(trimmed);
      } catch {
        parsedValue = null;
      }
    }

    if (parsedValue === null) {
      const fields = extractTextFields(text);
      const record: Record<string, unknown> = { ...fields, text };
      Object.defineProperty(record, "_raw", { value: text, enumerable: false });
      Object.defineProperty(record, "toString", { value: () => text, enumerable: false });
      parsedValue = record;
    }

    byName[rawName] = parsedValue;
    if (stem) byStem[stem] = parsedValue;
    if (pathBase && !Object.prototype.hasOwnProperty.call(byName, pathBase)) {
      byName[pathBase] = parsedValue;
    }
    if (pathStem && !Object.prototype.hasOwnProperty.call(byStem, pathStem)) {
      byStem[pathStem] = parsedValue;
    }
    if (actualBase && !Object.prototype.hasOwnProperty.call(byName, actualBase)) {
      byName[actualBase] = parsedValue;
    }
    if (actualStem && !Object.prototype.hasOwnProperty.call(byStem, actualStem)) {
      byStem[actualStem] = parsedValue;
    }
  }

  return { byName, byStem, missingRequired };
}

// ---------------------------------------------------------------------------
// 7 & 8. selectPassEdge / selectFailEdge
// ---------------------------------------------------------------------------

async function selectTransitionEdge<T extends { when?: string; default?: boolean }>(
  rawEdges: T | T[] | undefined | null,
  ctx: Record<string, unknown> = {},
): Promise<EdgeSelectionResult<T>> {
  if (!rawEdges) return { edge: null, matchedBy: "none" };
  const edges = Array.isArray(rawEdges) ? rawEdges : [rawEdges];
  if (edges.length === 0) return { edge: null, matchedBy: "none" };

  for (const edge of edges) {
    if (edge && typeof edge.when === "string" && edge.when.trim()) {
      const matched = await evaluateCondition(edge.when, ctx);
      if (matched === true) {
        return { edge, matchedBy: "when" };
      }
    }
  }

  for (const edge of edges) {
    if (edge && edge.default === true) {
      return { edge, matchedBy: "default" };
    }
  }

  for (const edge of edges) {
    if (edge && (!edge.when || !String(edge.when).trim())) {
      return { edge, matchedBy: "unconditional" };
    }
  }

  return { edge: null, matchedBy: "none" };
}

/**
 * Selects the matching `transitions.on_pass` edge (supports `goto` and `parallel`).
 */
export async function selectPassEdge(
  step: EngineWorkflowStep | null | undefined,
  ctx: Record<string, unknown> = {},
): Promise<EdgeSelectionResult<EnginePassEdge>> {
  return selectTransitionEdge(step?.transitions?.on_pass, ctx);
}

/**
 * Selects the matching `transitions.on_fail` edge.
 */
export async function selectFailEdge(
  step: EngineWorkflowStep | null | undefined,
  ctx: Record<string, unknown> = {},
): Promise<EdgeSelectionResult<EngineFailEdge>> {
  return selectTransitionEdge(step?.transitions?.on_fail, ctx);
}

// ---------------------------------------------------------------------------
// 9. resolveEscalatedExecutor
// ---------------------------------------------------------------------------

/**
 * Returns a new `executor` object applying `failEdge?.escalate`:
 * - Overrides `model` if `escalate.model` is set.
 * - Applies `escalate.effort`: if `"+1"`, bumps one step higher in
 *   `runtimeProfile.efforts` (or `DEFAULT_EFFORTS`); otherwise sets explicit effort.
 */
export function resolveEscalatedExecutor(
  step: EngineWorkflowStep | null | undefined,
  failEdge: EngineFailEdge | null | undefined,
  runtimeProfile: RuntimeEffortProfile = {},
): EngineExecutor {
  const next: EngineExecutor = { ...(step?.executor || {}) };
  const esc = failEdge?.escalate;
  if (!esc || typeof esc !== "object") return next;

  if (typeof esc.model === "string" && esc.model.trim()) {
    next.model = esc.model.trim();
  }

  if (typeof esc.effort === "string" && esc.effort.trim()) {
    const requested = esc.effort.trim();
    if (requested === "+1") {
      const scale =
        Array.isArray(runtimeProfile?.efforts) && runtimeProfile.efforts.length > 0
          ? runtimeProfile.efforts
          : DEFAULT_EFFORTS;
      const curRaw = String(next.effort || "").trim().toLowerCase();
      const idx = scale.indexOf(curRaw);

      if (idx >= 0) {
        next.effort = scale[Math.min(idx + 1, scale.length - 1)];
      } else {
        const stdIdx = DEFAULT_EFFORTS.indexOf(curRaw);
        if (stdIdx >= 0) {
          let bumped: string | null = null;
          for (let j = stdIdx + 1; j < DEFAULT_EFFORTS.length; j++) {
            if (scale.includes(DEFAULT_EFFORTS[j])) {
              bumped = DEFAULT_EFFORTS[j];
              break;
            }
          }
          next.effort = bumped || scale[scale.length - 1];
        } else {
          const defEff = String(runtimeProfile?.defaultEffort || "medium").toLowerCase();
          const defIdx = scale.indexOf(defEff);
          next.effort =
            defIdx >= 0
              ? scale[Math.min(defIdx + 1, scale.length - 1)]
              : scale[Math.min(Math.floor(scale.length / 2) + 1, scale.length - 1)];
        }
      }
    } else {
      next.effort = requested;
    }
  }

  return next;
}

// ---------------------------------------------------------------------------
// 10. resolveInjectPayload
// ---------------------------------------------------------------------------

/**
 * Resolves `failEdge.inject` (`{ targetSlot: sourceExpr }`) into:
 *   `{ lines: string[], injectedFiles: { slot, path, snippet }[] }`
 */
export async function resolveInjectPayload(
  failEdge: EngineFailEdge | null | undefined,
  options: ResolveInjectOptions = {},
): Promise<InjectPayloadResult> {
  const {
    step = null,
    cwd = ".",
    varValues = {},
    readFile = null,
    verificationResults = {},
    humanComment = "",
    extraCtx = {},
  } = options;

  const lines: string[] = [];
  const injectedFiles: InjectedFileEntry[] = [];
  const injectMap = failEdge?.inject;
  if (!injectMap || typeof injectMap !== "object") {
    return { lines, injectedFiles };
  }

  const sub = (s: string) =>
    substituteVars(s, varValues, {
      ...extraCtx,
      verification: verificationResults,
      decision: { input: { comment: humanComment } },
    });

  for (const [slot, rawExpr] of Object.entries(injectMap)) {
    const expr = typeof rawExpr === "string" ? rawExpr.trim() : "";
    if (!expr) continue;

    // 1. outputs.<file>
    const outMatch = expr.match(/^outputs\.(.+)$/);
    if (outMatch) {
      const targetName = sub(outMatch[1]);
      const targetStem = stripExtension(targetName);
      const stepOutputs = Array.isArray(step?.outputs) ? step.outputs : [];
      const matched = stepOutputs.find((o) => {
        if (typeof o === "string") return getBaseName(o) === targetName || stripExtension(o) === targetStem;
        const n = sub(o?.name || "");
        return n === targetName || stripExtension(n) === targetStem;
      });
      const resolvedPath = matched
        ? resolveArtifactPath(matched, cwd, varValues, extraCtx)
        : resolveArtifactPath(targetName, cwd, varValues, extraCtx);

      let content: string | null = null;
      if (typeof readFile === "function") {
        try {
          content = await readFile(resolvedPath);
        } catch {
          content = null;
        }
      }
      const snippet = content != null ? truncateSnippet(String(content)) : "";
      injectedFiles.push({ slot, path: resolvedPath, snippet });
      lines.push(
        snippet
          ? `Injected ${slot} from ${resolvedPath}`
          : `Injected ${slot} from ${resolvedPath} (not found on disk)`,
      );
      continue;
    }

    // 2. verification.<gateId>.<field...>
    const verMatch = expr.match(/^verification\.([a-zA-Z0-9_-]+)\.(.+)$/);
    if (verMatch) {
      const gateId = verMatch[1];
      const fieldSegs = verMatch[2].split(".").filter(Boolean);
      const gateRes = verificationResults?.[gateId];
      let val = resolveDottedSegments(gateRes, fieldSegs);
      if (
        (val === undefined || val === null || val === "") &&
        fieldSegs[fieldSegs.length - 1] === "comment" &&
        humanComment
      ) {
        val = humanComment;
      }
      const text =
        val != null
          ? truncateSnippet(typeof val === "object" ? JSON.stringify(val, null, 2) : String(val))
          : "";
      injectedFiles.push({ slot, path: null, snippet: text });
      if (text) {
        lines.push(`Injected ${slot} (${expr}): ${text}`);
      } else {
        lines.push(`Injected ${slot} (${expr}): (empty)`);
      }
      continue;
    }

    // 3. steps.<stepId>.outputs.<file>
    const stepOutMatch = expr.match(/^steps\.([a-zA-Z0-9_-]+)\.outputs\.(.+)$/);
    if (stepOutMatch) {
      const targetName = sub(stepOutMatch[2]);
      const resolvedPath = resolveArtifactPath(targetName, cwd, varValues, extraCtx);
      let content: string | null = null;
      if (typeof readFile === "function") {
        try {
          content = await readFile(resolvedPath);
        } catch {
          content = null;
        }
      }
      const snippet = content != null ? truncateSnippet(String(content)) : "";
      injectedFiles.push({ slot, path: resolvedPath, snippet });
      lines.push(`Injected ${slot} from ${resolvedPath}`);
      continue;
    }

    // 4. Generic template / literal / file path
    const evaluated = sub(expr);
    let snippet = evaluated;
    let filePath: string | null = null;
    if (typeof readFile === "function" && evaluated && !evaluated.includes("\n")) {
      const candidate = resolveArtifactPath(evaluated, cwd, varValues, extraCtx);
      try {
        const content = await readFile(candidate);
        if (content != null) {
          filePath = candidate;
          snippet = truncateSnippet(String(content));
        }
      } catch {
        // ignore
      }
    }
    injectedFiles.push({ slot, path: filePath, snippet });
    lines.push(filePath ? `Injected ${slot} from ${filePath}` : `Injected ${slot}: ${snippet}`);
  }

  return { lines, injectedFiles };
}

// ---------------------------------------------------------------------------
// 11. parseForEachItems
// ---------------------------------------------------------------------------

function parseDependencyList(raw: unknown): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x).trim()).filter((x) => x && !/^(none|n\/a|-)$/i.test(x));
  }
  const str = String(raw).trim().replace(/^\[/, "").replace(/\]$/, "");
  if (!str || /^(none|n\/a|-)$/i.test(str)) return [];
  return str
    .split(/[,\s]+/)
    .map((s) => s.trim().replace(/^['"`]|['"`]$/g, ""))
    .filter((s) => s && !/^(none|n\/a|-)$/i.test(s));
}

function extractDepsFromText(text: string, depField: string): string[] {
  if (!text) return [];
  const fieldPatterns: string[] = [];
  if (depField) {
    const escaped = depField.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    fieldPatterns.push(escaped);
    fieldPatterns.push(escaped.replace(/_/g, "[_\\s-]"));
  } else {
    fieldPatterns.push("depends[_\\s-]?on", "dependencies");
  }
  const pat = new RegExp(`(?:${fieldPatterns.join("|")})(?:\\*\\*|__)?\\s*[:=]\\s*([^\\n)]+)`, "i");
  const m = text.match(pat);
  if (!m) return [];
  return parseDependencyList(m[1]);
}

function parseItemHeadingOrBullet(text: string, idx: number, depField: string, bodyText = ""): ForEachItem {
  const cleanTitle = text
    .replace(/^#+\s*/, "")
    .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
    .trim();

  let id = "";
  const bracketMatch = cleanTitle.match(/^\[([A-Za-z0-9_.-]+)\]\s*(.*)$/);
  const colonMatch = cleanTitle.match(
    /^(?:\*\*|__)?([A-Za-z0-9][A-Za-z0-9_.-]{0,40})(?:\*\*|__)?\s*[:–—-]\s+(.+)$/,
  );
  if (bracketMatch) {
    id = bracketMatch[1];
  } else if (colonMatch) {
    id = colonMatch[1];
  } else {
    id = slugifyId(cleanTitle, `item-${idx + 1}`);
  }

  const fullRaw = bodyText ? `${cleanTitle}\n${bodyText}`.trim() : cleanTitle;
  const dependsOn = extractDepsFromText(`${cleanTitle}\n${bodyText}`, depField);

  return {
    id,
    label: cleanTitle,
    raw: fullRaw,
    dependsOn,
  };
}

function parseMarkdownForEach(content: string, itemKey: string, depField: string): ForEachItem[] {
  const lines = content.split(/\r?\n/);
  let sectionLines = lines;
  let sectionLevel = 0;

  if (itemKey) {
    const targetNorm = normalizeHeadingKey(itemKey);
    let foundStart = -1;
    let foundLevel = 0;
    for (let i = 0; i < lines.length; i++) {
      const hm = lines[i].match(/^(#{1,6})\s+(.+)$/);
      if (!hm) continue;
      const lvl = hm[1].length;
      const headingNorm = normalizeHeadingKey(hm[2]);
      if (headingNorm === targetNorm || headingNorm.includes(targetNorm)) {
        foundStart = i + 1;
        foundLevel = lvl;
        break;
      }
    }
    if (foundStart >= 0) {
      let foundEnd = lines.length;
      for (let j = foundStart; j < lines.length; j++) {
        const hm = lines[j].match(/^(#{1,6})\s+/);
        if (hm && hm[1].length <= foundLevel) {
          foundEnd = j;
          break;
        }
      }
      sectionLines = lines.slice(foundStart, foundEnd);
      sectionLevel = foundLevel;
    }
  }

  const subHeadingIndices: Array<{ index: number; level: number; title: string }> = [];
  let minSubLevel = 7;
  for (let i = 0; i < sectionLines.length; i++) {
    const hm = sectionLines[i].match(/^(#{1,6})\s+(.+)$/);
    if (hm && hm[1].length > sectionLevel) {
      const lvl = hm[1].length;
      if (lvl < minSubLevel) minSubLevel = lvl;
      subHeadingIndices.push({ index: i, level: lvl, title: hm[2].trim() });
    }
  }
  const topSubHeadings = subHeadingIndices.filter((h) => h.level === minSubLevel);
  if (topSubHeadings.length > 0) {
    return topSubHeadings.map((h, idx) => {
      const nextIdx = idx + 1 < topSubHeadings.length ? topSubHeadings[idx + 1].index : sectionLines.length;
      const body = sectionLines.slice(h.index + 1, nextIdx).join("\n").trim();
      return parseItemHeadingOrBullet(h.title, idx, depField, body);
    });
  }

  const listItems: Array<{ title: string; bodyLines: string[] }> = [];
  for (let i = 0; i < sectionLines.length; i++) {
    const line = sectionLines[i];
    const bm = line.match(/^(\s*)(?:[-*+]|\d+[.)])\s+(.+)$/);
    if (bm && bm[1].length < 2) {
      listItems.push({ title: bm[2].trim(), bodyLines: [] });
    } else if (listItems.length > 0 && /^\s{2,}\S/.test(line)) {
      listItems[listItems.length - 1].bodyLines.push(line.trim());
    }
  }
  if (listItems.length > 0) {
    return listItems.map((it, idx) =>
      parseItemHeadingOrBullet(it.title, idx, depField, it.bodyLines.join("\n")),
    );
  }

  const nonEmpty = sectionLines
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && !/^[-*_]{3,}$/.test(l));
  return nonEmpty.map((line, idx) => parseItemHeadingOrBullet(line, idx, depField, ""));
}

function normalizeCommitEntry(entry: unknown, idx: number): ForEachItem | null {
  let sha = "";
  let subject = "";

  if (typeof entry === "string") {
    const trimmed = entry.trim();
    if (!trimmed) return null;
    const m = trimmed.match(/^([0-9a-fA-F]{6,40})(?:[\t\s]+(.*))?$/);
    if (m) {
      sha = m[1];
      subject = (m[2] || "").trim();
    } else {
      sha = slugifyId(trimmed, `commit-${idx + 1}`);
      subject = trimmed;
    }
  } else if (entry && typeof entry === "object") {
    const obj = entry as Record<string, unknown>;
    sha = String(obj.sha ?? obj.hash ?? obj.commit ?? obj.id ?? "").trim();
    const rawMsg = obj.subject ?? obj.message ?? obj.title ?? "";
    subject = String(rawMsg).split(/\r?\n/)[0].trim();
    if (!sha) {
      sha = slugifyId(subject, `commit-${idx + 1}`);
    }
  } else {
    return null;
  }

  const shortSha = sha.length > 7 && /^[0-9a-fA-F]+$/.test(sha) ? sha.slice(0, 7) : sha;
  const label = subject ? `${shortSha} ${subject}` : shortSha;

  return {
    id: shortSha,
    label,
    raw: { sha, subject },
    dependsOn: [],
  };
}

function normalizeCommitItems(rawCommits: string | unknown[] | null | undefined): ForEachItem[] {
  const list: unknown[] =
    typeof rawCommits === "string"
      ? rawCommits.split(/\r?\n/).filter((l) => l.trim())
      : Array.isArray(rawCommits)
        ? rawCommits
        : [];
  const items: ForEachItem[] = [];
  for (let i = 0; i < list.length; i++) {
    const normalized = normalizeCommitEntry(list[i], i);
    if (normalized) items.push(normalized);
  }
  return items;
}

/**
 * Resolves `step.execution.items` (e.g. `steps.plan.outputs.use_cases.md`,
 * `steps.implement.commits`, or file path), reads it via `readFile` (or
 * `extraCtx.steps[id].commits` / `extraCtx.listCommits`), and extracts work
 * items (`{ id, label, raw, dependsOn }`).
 */
export async function parseForEachItems(
  step: EngineWorkflowStep | null | undefined,
  doc: EngineWorkflowDoc | null | undefined,
  cwd = ".",
  varValues: Record<string, string> = {},
  readFile?: ReadFileFn | null,
  extraCtx: EngineExtraCtx = {},
): Promise<ForEachItem[]> {
  const execCfg = step?.execution;
  if (!execCfg || typeof execCfg.items !== "string" || !execCfg.items.trim()) {
    return [];
  }

  const effCtx = buildEffectiveCtx(doc, varValues, extraCtx);
  const itemsExpr = substituteVars(execCfg.items, varValues, effCtx).trim();
  const itemKey = typeof execCfg.item_key === "string" ? execCfg.item_key.trim() : "";
  const depField = typeof execCfg.dependency_field === "string" ? execCfg.dependency_field.trim() : "";

  const stepCommitsMatch = itemsExpr.match(/^steps\.([a-zA-Z0-9_-]+)\.commits$/);
  const isDirectCommits = itemsExpr === "commits" || itemsExpr === "git.commits";
  if (stepCommitsMatch || isDirectCommits) {
    const producerId = stepCommitsMatch ? stepCommitsMatch[1] : null;
    let rawCommits: string | unknown[] | null = null;

    if (producerId) {
      const stored = effCtx?.steps?.[producerId]?.commits;
      if (Array.isArray(stored) || typeof stored === "string") {
        rawCommits = stored;
      }
    } else {
      if (Array.isArray(effCtx?.commits) || typeof effCtx?.commits === "string") {
        rawCommits = effCtx.commits;
      } else if (Array.isArray(effCtx?.git?.commits) || typeof effCtx?.git?.commits === "string") {
        rawCommits = effCtx.git.commits;
      }
    }

    const isEmpty =
      rawCommits == null ||
      (Array.isArray(rawCommits) && rawCommits.length === 0) ||
      (typeof rawCommits === "string" && !rawCommits.trim());

    if (isEmpty && typeof extraCtx?.listCommits === "function") {
      try {
        const fetched = await extraCtx.listCommits(producerId);
        if (Array.isArray(fetched) || typeof fetched === "string") {
          rawCommits = fetched;
        }
      } catch {
        // ignore listCommits failure
      }
    }

    return normalizeCommitItems(rawCommits);
  }

  let resolvedPath = "";
  const stepOutMatch = itemsExpr.match(/^steps\.([a-zA-Z0-9_-]+)\.outputs\.(.+)$/);
  if (stepOutMatch) {
    const upStepId = stepOutMatch[1];
    const outName = stepOutMatch[2];
    const outStem = stripExtension(outName);
    const upStep = (doc?.steps || []).find((s) => s.id === upStepId);
    const matchedOut = (upStep?.outputs || []).find((o) => {
      if (typeof o === "string") return getBaseName(o) === outName || stripExtension(o) === outStem;
      const n = substituteVars(o?.name || "", varValues, effCtx);
      return n === outName || stripExtension(n) === outStem;
    });
    resolvedPath = matchedOut
      ? resolveArtifactPath(matchedOut, cwd, varValues, effCtx)
      : resolveArtifactPath(outName, cwd, varValues, effCtx);
  } else if (itemsExpr.startsWith("outputs.")) {
    const outName = itemsExpr.slice("outputs.".length);
    const outStem = stripExtension(outName);
    const matchedInp = (step?.inputs || []).find((inp) => {
      if (typeof inp === "string") return getBaseName(inp) === outName || stripExtension(inp) === outStem;
      const n = substituteVars(inp?.name || "", varValues, effCtx);
      return n === outName || stripExtension(n) === outStem;
    });
    resolvedPath = matchedInp
      ? resolveArtifactPath(matchedInp, cwd, varValues, effCtx)
      : resolveArtifactPath(outName, cwd, varValues, effCtx);
  } else {
    resolvedPath = resolveArtifactPath(itemsExpr, cwd, varValues, effCtx);
  }

  if (resolvedPath && resolvedPath.includes("*") && typeof extraCtx?.listMatches === "function") {
    try {
      const matches = await extraCtx.listMatches(getDirName(resolvedPath), getBaseName(resolvedPath));
      if (Array.isArray(matches) && matches.length > 0) {
        const first = String(matches[0]);
        resolvedPath = first.includes("/") ? first : joinPath(getDirName(resolvedPath), first);
      }
    } catch {
      // keep resolvedPath
    }
  }

  let content: string | null = null;
  if (typeof readFile === "function" && resolvedPath) {
    try {
      content = await readFile(resolvedPath);
    } catch {
      content = null;
    }
  }

  let parsedJson: unknown = null;
  if (content === null || content === undefined) {
    const inMem = resolveDottedSegments(effCtx, itemsExpr.split("."));
    if (inMem !== undefined && inMem !== null) {
      if (typeof inMem === "string") {
        content = inMem;
      } else {
        parsedJson = inMem;
      }
    } else {
      return [];
    }
  }

  if (parsedJson === null && typeof content === "string") {
    const trimmed = content.trim();
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      try {
        parsedJson = JSON.parse(trimmed);
      } catch {
        parsedJson = null;
      }
    }
  }

  if (parsedJson !== null) {
    let arr: unknown[] | null = null;
    if (Array.isArray(parsedJson)) {
      arr = parsedJson;
    } else if (typeof parsedJson === "object") {
      const obj = parsedJson as Record<string, unknown>;
      if (itemKey) {
        const candidate = itemKey.includes(".")
          ? resolveDottedSegments(obj, itemKey.split("."))
          : obj[itemKey];
        if (Array.isArray(candidate)) arr = candidate;
      } else {
        const firstArrKey = Object.keys(obj).find((k) => Array.isArray(obj[k]));
        if (firstArrKey) arr = obj[firstArrKey] as unknown[];
      }
    }
    if (!Array.isArray(arr)) return [];

    return arr.map((entry, idx) => {
      if (entry == null || typeof entry !== "object") {
        const s = String(entry ?? `item-${idx + 1}`);
        return { id: s, label: s, raw: entry, dependsOn: [] };
      }
      const obj = entry as Record<string, unknown>;
      const id = String(obj.id ?? obj.key ?? obj.slug ?? obj.name ?? obj.title ?? `item-${idx + 1}`);
      const label = String(obj.label ?? obj.title ?? obj.name ?? obj.description ?? id);
      const rawDeps = depField
        ? obj[depField]
        : obj.depends_on !== undefined
          ? obj.depends_on
          : obj.dependsOn;
      return {
        id,
        label,
        raw: entry,
        dependsOn: parseDependencyList(rawDeps),
      };
    });
  }

  return parseMarkdownForEach(String(content), itemKey, depField);
}

// ---------------------------------------------------------------------------
// 12. runWithConcurrencyAndDeps
// ---------------------------------------------------------------------------

/**
 * Async DAG fan-out scheduler honoring `item.dependsOn` prerequisites and
 * `maxConcurrency` limit. Returns `{ results, allPassed, failedItems }`.
 */
export async function runWithConcurrencyAndDeps<T = unknown>(
  items: ForEachItem[],
  options: RunWithConcurrencyOptions<T> = {},
): Promise<ForEachRunResult<T>> {
  const { maxConcurrency = 3, runItem, isAborted = () => false } = options;
  if (!Array.isArray(items) || items.length === 0) {
    return { results: [], allPassed: true, failedItems: [] };
  }
  if (typeof runItem !== "function") {
    throw new Error("runWithConcurrencyAndDeps requires a runItem function");
  }

  const limit = Math.max(1, Number(maxConcurrency) || 3);
  const total = items.length;
  const knownIds = new Set(items.map((it, i) => String(it?.id ?? `item-${i + 1}`)));

  const results: Array<ForEachItemOutcome<T>> = new Array(total);
  const state: Array<"pending" | "running" | "passed" | "failed"> = new Array(total).fill("pending");
  const statusById = new Map<string, "pending" | "running" | "passed" | "failed">();
  let inFlight = 0;

  return new Promise((resolve) => {
    const finishIfDone = () => {
      if (inFlight > 0) return;

      for (let i = 0; i < total; i++) {
        if (state[i] === "pending") {
          const item = items[i];
          const id = String(item?.id ?? `item-${i + 1}`);
          const aborted = Boolean(isAborted());
          const reason = aborted ? "Aborted" : "Cyclic or unsatisfied dependency";
          state[i] = "failed";
          statusById.set(id, "failed");
          results[i] = {
            id,
            label: item?.label ?? id,
            item,
            index: i,
            ok: false,
            skipped: true,
            aborted,
            reason,
          };
        }
      }

      const failedItems = results.filter((r) => !r || !r.ok);
      resolve({
        results,
        allPassed: failedItems.length === 0 && !Boolean(isAborted()),
        failedItems,
      });
    };

    const schedule = () => {
      let propagated = true;
      while (propagated) {
        propagated = false;
        for (let i = 0; i < total; i++) {
          if (state[i] !== "pending") continue;
          const item = items[i];
          const id = String(item?.id ?? `item-${i + 1}`);
          const deps = Array.isArray(item?.dependsOn) ? item.dependsOn : [];
          const failedDep = deps.find((d) => knownIds.has(d) && statusById.get(d) === "failed");
          if (failedDep) {
            state[i] = "failed";
            statusById.set(id, "failed");
            results[i] = {
              id,
              label: item?.label ?? id,
              item,
              index: i,
              ok: false,
              skipped: true,
              reason: `Dependency failed: ${failedDep}`,
            };
            propagated = true;
          }
        }
      }

      if (isAborted()) {
        if (inFlight === 0) finishIfDone();
        return;
      }

      for (let i = 0; i < total && inFlight < limit; i++) {
        if (state[i] !== "pending") continue;
        const item = items[i];
        const id = String(item?.id ?? `item-${i + 1}`);
        const deps = Array.isArray(item?.dependsOn) ? item.dependsOn : [];
        const ready = deps.every((d) => !knownIds.has(d) || statusById.get(d) === "passed");
        if (!ready) continue;

        state[i] = "running";
        statusById.set(id, "running");
        inFlight += 1;

        Promise.resolve()
          .then(() => runItem(item, i, total))
          .then(
            (val) => {
              const obj = val && typeof val === "object" ? (val as Record<string, unknown>) : null;
              const failed =
                (val as unknown) === false ||
                (obj !== null &&
                  (obj.ok === false ||
                    obj.outcome === "failed" ||
                    obj.outcome === "fail" ||
                    obj.outcome === "abort" ||
                    obj.outcome === "error"));
              const ok = !failed;
              state[i] = ok ? "passed" : "failed";
              statusById.set(id, state[i]);
              results[i] = {
                id,
                label: item?.label ?? id,
                item,
                index: i,
                ok,
                value: val,
                reason:
                  !ok && obj
                    ? String(obj.reason || obj.error || "Item failed")
                    : undefined,
              };
            },
            (err: unknown) => {
              state[i] = "failed";
              statusById.set(id, "failed");
              results[i] = {
                id,
                label: item?.label ?? id,
                item,
                index: i,
                ok: false,
                error: err,
                reason: err instanceof Error ? err.message : String(err),
              };
            },
          )
          .finally(() => {
            inFlight -= 1;
            schedule();
          });
      }

      if (inFlight === 0) {
        finishIfDone();
      }
    };

    schedule();
  });
}

// ---------------------------------------------------------------------------
// 13. buildJudgePrompt & parseJudgeVerdict
// ---------------------------------------------------------------------------

/**
 * Builds an objective judge evaluation prompt from `gate.rubric` / `gate.rule`.
 */
export function buildJudgePrompt(
  gate: EngineVerificationGate | null | undefined,
  step: EngineWorkflowStep | null | undefined,
  cwd = ".",
  varValues: Record<string, string> = {},
  outputsSummary: unknown = "",
): string {
  const sub = (s: string) => substituteVars(s, varValues, {});
  const stepLabel = step?.name || step?.id || "step";
  const gateId = gate?.id || "judge";

  const lines: string[] = [
    `[AgenticWorkflow Judge Verification | Step: ${stepLabel} (${step?.id || ""}) | Gate: ${gateId}]`,
    `Working directory: ${cwd}`,
    "",
    "You are an objective AI reviewer verifying whether the step outputs satisfy the required criteria.",
    "",
  ];

  if (gate?.rule) {
    lines.push("Rule:", sub(gate.rule).trim(), "");
  }
  if (gate?.rubric) {
    lines.push("Rubric:", sub(gate.rubric).trim(), "");
  }
  if (gate?.prompt || gate?.message) {
    lines.push("Review Guidance:", sub(gate.prompt || gate.message || "").trim(), "");
  }

  const outputs = Array.isArray(step?.outputs) ? step.outputs : [];
  if (outputs.length > 0) {
    lines.push("Step Outputs to Inspect:");
    for (const out of outputs) {
      const p = resolveArtifactPath(out, cwd, varValues, {});
      if (p) lines.push(`- ${p}`);
    }
    lines.push("");
  }

  if (outputsSummary) {
    const summaryStr =
      typeof outputsSummary === "string"
        ? outputsSummary.trim()
        : JSON.stringify(outputsSummary, null, 2);
    if (summaryStr) {
      lines.push("Outputs Summary:", truncateSnippet(summaryStr, 4000), "");
    }
  }

  lines.push(
    "Response Format (required):",
    "Evaluate strictly against the rule and rubric above, then end your reply with two lines:",
    "VERDICT: PASS  (or FAIL)",
    "REASON: <concise one-line justification>",
  );

  return lines.join("\n").trim();
}

/**
 * Parses `VERDICT: PASS` / `VERDICT: FAIL` + reason from judge model output
 * (ANSI-safe, ignores echoed prompt template lines).
 */
export function parseJudgeVerdict(text: string | null | undefined): JudgeVerdict {
  if (typeof text !== "string" || !text.trim()) {
    return { verdict: "UNKNOWN", passed: false, reason: "Empty judge output" };
  }

  const clean = stripAnsi(text);
  const lines = clean.split(/\r?\n/);

  let verdict: "PASS" | "FAIL" | "UNKNOWN" = "UNKNOWN";
  let verdictLineIdx = -1;
  let inlineReason = "";

  const isTemplateEcho = (line: string) =>
    /\(or\s+(?:VERDICT:\s*)?FAIL\)/i.test(line) ||
    /PASS\s*[|/]\s*FAIL/i.test(line) ||
    /<concise/i.test(line);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || isTemplateEcho(line)) continue;

    const m = line.match(
      /^(?:[-*#>\s]*)(?:\*\*|__)?(?:VERDICT|RESULT|STATUS)(?:\*\*|__)?\s*[:=-]\s*(?:\*\*|__)?(PASS|FAIL)(?:\*\*|__)?(?:\s*[-–—:|]\s*(.+))?$/i,
    );
    if (m) {
      verdict = m[1].toUpperCase() as "PASS" | "FAIL";
      verdictLineIdx = i;
      inlineReason = (m[2] || "").trim();
    }
  }

  let reason = inlineReason;
  for (let i = Math.max(0, verdictLineIdx); i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || isTemplateEcho(line)) continue;
    const rm = line.match(/^(?:[-*#>\s]*)(?:\*\*|__)?REASON(?:\*\*|__)?\s*[:=-]\s*(.+)$/i);
    if (rm) {
      reason = rm[1].trim();
    }
  }

  if (!reason && verdictLineIdx > 0) {
    for (let i = 0; i < verdictLineIdx; i++) {
      const line = lines[i].trim();
      if (!line || isTemplateEcho(line)) continue;
      const rm = line.match(/^(?:[-*#>\s]*)(?:\*\*|__)?REASON(?:\*\*|__)?\s*[:=-]\s*(.+)$/i);
      if (rm) reason = rm[1].trim();
    }
  }

  return {
    verdict,
    passed: verdict === "PASS",
    reason: reason || (verdict === "UNKNOWN" ? "No VERDICT line found" : ""),
  };
}

// ---------------------------------------------------------------------------
// 14. checkStepArtifacts
// ---------------------------------------------------------------------------

async function artifactExists(
  resolvedPath: string,
  readFile?: ReadFileFn | null,
  listMatches?: ListMatchesFn | null,
): Promise<boolean> {
  if (!resolvedPath) return false;
  if (resolvedPath.includes("*") && typeof listMatches === "function") {
    try {
      const matches = await listMatches(getDirName(resolvedPath), getBaseName(resolvedPath));
      return Array.isArray(matches) && matches.length > 0;
    } catch {
      return false;
    }
  }
  if (typeof readFile !== "function") return false;
  try {
    const content = await readFile(resolvedPath);
    return content !== null && content !== undefined;
  } catch {
    return false;
  }
}

/**
 * Checks step `inputs` (`required !== false`) and `outputs` on disk via `readFile`
 * (and optional `extraCtx.listMatches` for wildcard patterns).
 */
export async function checkStepArtifacts(
  step: EngineWorkflowStep | null | undefined,
  cwd = ".",
  varValues: Record<string, string> = {},
  readFile?: ReadFileFn | null,
  extraCtx: EngineExtraCtx = {},
): Promise<ArtifactCheckResult> {
  const missingInputs: CheckedInputArtifact[] = [];
  const presentInputs: CheckedInputArtifact[] = [];
  const missingOutputs: CheckedOutputArtifact[] = [];
  const presentOutputs: CheckedOutputArtifact[] = [];
  const listMatches = typeof extraCtx?.listMatches === "function" ? extraCtx.listMatches : null;

  const inputs = Array.isArray(step?.inputs) ? step.inputs : [];
  for (const inp of inputs) {
    const resolvedPath = resolveArtifactPath(inp, cwd, varValues, extraCtx);
    if (!resolvedPath) continue;
    const name =
      typeof inp === "string"
        ? getBaseName(resolvedPath)
        : substituteVars(inp.name || "", varValues, extraCtx).trim() || getBaseName(resolvedPath);
    const required = !(typeof inp === "object" && inp !== null && inp.required === false);
    const exists = await artifactExists(resolvedPath, readFile, listMatches);
    const entry: CheckedInputArtifact = { name, path: resolvedPath, required };
    if (exists) {
      presentInputs.push(entry);
    } else if (required) {
      missingInputs.push(entry);
    }
  }

  const outputs = Array.isArray(step?.outputs) ? step.outputs : [];
  for (const out of outputs) {
    const resolvedPath = resolveArtifactPath(out, cwd, varValues, extraCtx);
    if (!resolvedPath) continue;
    const name =
      typeof out === "string"
        ? getBaseName(resolvedPath)
        : substituteVars(out.name || "", varValues, extraCtx).trim() || getBaseName(resolvedPath);
    const mode = typeof out === "object" && out !== null && out.mode ? out.mode : "create";
    const exists = await artifactExists(resolvedPath, readFile, listMatches);
    const entry: CheckedOutputArtifact = { name, path: resolvedPath, mode };
    if (exists) {
      presentOutputs.push(entry);
    } else {
      missingOutputs.push(entry);
    }
  }

  return { missingInputs, presentInputs, missingOutputs, presentOutputs };
}

// ---------------------------------------------------------------------------
// 15. matchesCron
// ---------------------------------------------------------------------------

function matchCronField(
  field: string,
  value: number,
  min: number,
  max: number,
  isDow = false,
): boolean {
  const parts = String(field).trim().split(",");
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) continue;
    const [rangePart, stepPart] = part.split("/");
    const step = stepPart !== undefined ? Number(stepPart) : 1;
    if (!Number.isInteger(step) || step <= 0) return false;

    let start = min;
    let end = max;
    if (rangePart !== "*") {
      if (rangePart.includes("-")) {
        const [a, b] = rangePart.split("-").map(Number);
        if (!Number.isInteger(a) || !Number.isInteger(b)) return false;
        start = a;
        end = b;
      } else {
        const n = Number(rangePart);
        if (!Number.isInteger(n)) return false;
        start = n;
        end = stepPart !== undefined ? max : n;
      }
    }

    for (let v = start; v <= end; v += step) {
      const normalized = isDow && v === 7 ? 0 : v;
      if (normalized === value) return true;
    }
  }
  return false;
}

/**
 * Pure-TS 5-field cron matcher (`min hour dom mon dow`) with optional IANA timezone.
 */
export function matchesCron(
  cronExpr: string | null | undefined,
  date: Date | number | string = new Date(),
  timezone: string | null = null,
): boolean {
  if (typeof cronExpr !== "string") return false;
  const fields = cronExpr.trim().split(/\s+/);
  if (fields.length !== 5) return false;

  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return false;

  let minute = d.getMinutes();
  let hour = d.getHours();
  let dom = d.getDate();
  let month = d.getMonth() + 1;
  let dow = d.getDay();

  if (timezone) {
    try {
      const fmt = new Intl.DateTimeFormat("en-US", {
        timeZone: timezone,
        hour12: false,
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        weekday: "short",
      });
      const map: Record<string, string> = {};
      for (const p of fmt.formatToParts(d)) {
        map[p.type] = p.value;
      }
      minute = Number(map.minute);
      hour = Number(map.hour) % 24;
      dom = Number(map.day);
      month = Number(map.month);
      const dowMap: Record<string, number> = {
        Sun: 0,
        Mon: 1,
        Tue: 2,
        Wed: 3,
        Thu: 4,
        Fri: 5,
        Sat: 6,
      };
      dow = dowMap[map.weekday] ?? dow;
    } catch {
      return false;
    }
  }

  return (
    matchCronField(fields[0], minute, 0, 59, false) &&
    matchCronField(fields[1], hour, 0, 23, false) &&
    matchCronField(fields[2], dom, 1, 31, false) &&
    matchCronField(fields[3], month, 1, 12, false) &&
    matchCronField(fields[4], dow, 0, 7, true)
  );
}

// ---------------------------------------------------------------------------
// 16. collectDownstreamSteps
// ---------------------------------------------------------------------------

/**
 * Traverses `transitions.on_pass` (`goto` and `parallel`) forward from
 * `startStepId`, returning a `Set<string>` of all step IDs reachable from
 * `startStepId` (including `startStepId` itself, excluding terminal states).
 */
export function collectDownstreamSteps(
  steps: EngineWorkflowStep[] | Map<string, EngineWorkflowStep> | null | undefined,
  startStepId: string | null | undefined,
): Set<string> {
  const visited = new Set<string>();
  if (!startStepId || typeof startStepId !== "string" || TERMINAL_STATES.has(startStepId)) {
    return visited;
  }

  const stepMap = new Map<string, EngineWorkflowStep>();
  if (steps instanceof Map) {
    for (const [k, v] of steps.entries()) {
      if (v && (v.id || k)) stepMap.set(v.id || k, v);
    }
  } else if (Array.isArray(steps)) {
    for (const s of steps) {
      if (s && s.id) stepMap.set(s.id, s);
    }
  }

  const stack: string[] = [startStepId];
  while (stack.length > 0) {
    const id = stack.pop();
    if (!id || typeof id !== "string" || TERMINAL_STATES.has(id) || visited.has(id)) {
      continue;
    }
    visited.add(id);

    const step = stepMap.get(id);
    if (!step) continue;

    const rawPass = step.transitions?.on_pass;
    const passEdges = Array.isArray(rawPass) ? rawPass : rawPass ? [rawPass] : [];
    for (const edge of passEdges) {
      if (!edge || typeof edge !== "object") continue;
      if (Array.isArray(edge.parallel)) {
        for (const target of edge.parallel) {
          if (typeof target === "string" && target && !TERMINAL_STATES.has(target) && !visited.has(target)) {
            stack.push(target);
          }
        }
      }
      if (typeof edge.goto === "string" && edge.goto && !TERMINAL_STATES.has(edge.goto) && !visited.has(edge.goto)) {
        stack.push(edge.goto);
      }
    }
  }

  return visited;
}

// ---------------------------------------------------------------------------
// 17. executeWorkflowGraph (active-token, reachability-aware DAG scheduler)
// ---------------------------------------------------------------------------

function toCountMap(
  source: Map<string, number> | Iterable<[string, number]> | Record<string, number> | null | undefined,
): Map<string, number> {
  const out = new Map<string, number>();
  if (!source) return out;
  if (source instanceof Map) {
    for (const [k, v] of source.entries()) {
      out.set(String(k), Number(v) || 0);
    }
    return out;
  }
  if (Symbol.iterator in Object(source)) {
    for (const entry of source as Iterable<[string, number]>) {
      if (Array.isArray(entry) && entry.length >= 2) {
        out.set(String(entry[0]), Number(entry[1]) || 0);
      }
    }
    return out;
  }
  if (typeof source === "object") {
    for (const [k, v] of Object.entries(source as Record<string, number>)) {
      out.set(String(k), Number(v) || 0);
    }
  }
  return out;
}

function normalizeTransitionList<T extends object>(raw: T | T[] | null | undefined): T[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.filter((e): e is T => Boolean(e && typeof e === "object"));
  return typeof raw === "object" ? [raw] : [];
}

interface ActiveBranchToken {
  id: number;
  currentStepId: string;
  epoch: number;
}

interface WaitingJoinEntry {
  arrived: Set<string>;
  waiting: boolean;
}

interface FatalGraphOutcome {
  ok: false;
  aborted: boolean;
  terminal: string;
  reason: string;
}

/**
 * General-purpose, active-token / reachability-aware workflow DAG scheduler.
 *
 * Handles linear chains, conditional bypass/skip merges (zero false deadlocks),
 * parallel forks with `join: all | any`, 3-way partial joins, nested forks,
 * intra-branch retries, ancestor rollbacks above forks (via epoch supersession),
 * asymmetric conditional exits inside forks, self-retry loops, `step.bounds.max`,
 * and checkpoint resume fast-forwarding.
 */
export async function executeWorkflowGraph<
  TStep extends EngineWorkflowStep = EngineWorkflowStep,
  TRetry = RetryContext,
>(
  doc: { steps?: TStep[] } | null | undefined,
  hooks: WorkflowGraphHooks<TStep, TRetry>,
): Promise<WorkflowGraphResult> {
  const steps: TStep[] = Array.isArray(doc?.steps)
    ? doc.steps.filter((s): s is TStep => Boolean(s && typeof s.id === "string" && s.id))
    : [];
  const retryCounts = toCountMap(hooks?.initialRetryCounts);
  const stepRunCounts = toCountMap(hooks?.initialStepRunCounts);

  if (steps.length === 0) {
    return {
      ok: true,
      aborted: false,
      terminal: "END",
      reason: "",
      completedSteps: [],
      retryCounts,
      stepRunCounts,
    };
  }

  const stepMap = new Map<string, TStep>();
  for (const s of steps) {
    stepMap.set(s.id, s);
  }

  const startStepId =
    typeof hooks?.startStepId === "string" && hooks.startStepId ? hooks.startStepId : steps[0].id;
  if (!stepMap.has(startStepId)) {
    return {
      ok: false,
      aborted: false,
      terminal: "ABORT",
      reason: `Start step not found: ${startStepId}`,
      completedSteps: [],
      retryCounts,
      stepRunCounts,
    };
  }

  // 1. Build incomingPassParents strictly from transitions.on_pass (goto + parallel), never on_fail
  const incomingPassParents = new Map<string, string[]>();
  for (const s of steps) {
    incomingPassParents.set(s.id, []);
  }
  for (const s of steps) {
    const passEdges = normalizeTransitionList(s.transitions?.on_pass);
    for (const edge of passEdges) {
      const targets: string[] = [];
      if (Array.isArray(edge.parallel)) {
        for (const t of edge.parallel) {
          if (typeof t === "string" && t) targets.push(t);
        }
      }
      if (typeof edge.goto === "string" && edge.goto) {
        targets.push(edge.goto);
      }
      for (const tid of targets) {
        const list = incomingPassParents.get(tid);
        if (list && !list.includes(s.id)) {
          list.push(s.id);
        }
      }
    }
  }

  // Cached on_pass reachability (includes the node itself, excludes terminals)
  const downstreamCache = new Map<string, Set<string>>();
  const getDownstream = (id: string): Set<string> => {
    let cached = downstreamCache.get(id);
    if (!cached) {
      cached = collectDownstreamSteps(stepMap, id);
      downstreamCache.set(id, cached);
    }
    return cached;
  };

  // 2. Scheduler runtime state
  const completedSteps = new Set<string>();
  if (hooks?.initialCompletedSteps) {
    for (const id of hooks.initialCompletedSteps) {
      if (typeof id === "string" && stepMap.has(id)) {
        completedSteps.add(id);
      }
    }
  }
  const resumeSkipSet = new Set<string>(completedSteps);
  const activeTokens = new Set<ActiveBranchToken>();
  const waitingJoins = new Map<string, WaitingJoinEntry>();
  const firedJoins = new Set<string>();

  let currentEpoch = 0;
  let tokenSeq = 0;
  let totalExecutions = 0;
  const maxTotalExecutions =
    Number.isFinite(Number(hooks?.maxTotalExecutions)) && Number(hooks.maxTotalExecutions) > 0
      ? Number(hooks.maxTotalExecutions)
      : 200;

  let fatalOutcome: FatalGraphOutcome | null = null;
  const isAborted = (): boolean => {
    try {
      return typeof hooks?.isAborted === "function" ? Boolean(hooks.isAborted()) : false;
    } catch {
      return false;
    }
  };

  const setFatal = (info: FatalGraphOutcome): void => {
    if (!fatalOutcome) {
      fatalOutcome = {
        ok: false,
        aborted: Boolean(info.aborted),
        terminal: info.terminal || "ABORT",
        reason: info.reason || "",
      };
    }
  };

  const selectPass = async (
    step: TStep,
    evalCtx: Record<string, unknown>,
  ): Promise<EdgeSelectionResult<EnginePassEdge>> => {
    if (typeof hooks?.onPassSelect === "function") {
      return (await hooks.onPassSelect(step, evalCtx)) || { edge: null, matchedBy: "none" };
    }
    return selectPassEdge(step, evalCtx);
  };

  const selectFail = async (
    step: TStep,
    evalCtx: Record<string, unknown>,
  ): Promise<EdgeSelectionResult<EngineFailEdge>> => {
    if (typeof hooks?.onFailSelect === "function") {
      return (await hooks.onFailSelect(step, evalCtx)) || { edge: null, matchedBy: "none" };
    }
    return selectFailEdge(step, evalCtx);
  };

  // Reachability-aware parent check for `join: all`
  const computeStillReachableParents = (
    joinId: string,
    arrivedSet: Set<string>,
    excludeToken: ActiveBranchToken | null = null,
  ): string[] => {
    const parents = incomingPassParents.get(joinId) || [];
    const unarrived = parents.filter((p) => !arrivedSet.has(p));
    if (unarrived.length === 0) return [];

    const stillReachable: string[] = [];
    for (const parentId of unarrived) {
      let reachable = false;
      for (const tok of activeTokens) {
        if (tok === excludeToken || tok.epoch !== currentEpoch) continue;
        if (getDownstream(tok.currentStepId).has(parentId)) {
          reachable = true;
          break;
        }
      }
      if (!reachable) {
        for (const [otherJoinId, otherEntry] of waitingJoins.entries()) {
          if (otherJoinId === joinId) continue;
          if (firedJoins.has(otherJoinId) || otherEntry.arrived.size === 0) continue;
          if (getDownstream(otherJoinId).has(parentId)) {
            reachable = true;
            break;
          }
        }
      }
      if (reachable) stillReachable.push(parentId);
    }
    return stillReachable;
  };

  // Synchronous atomic join evaluation on pass arrival
  const deliverPassArrival = (
    srcId: string,
    targetId: string,
    retiringToken: ActiveBranchToken,
  ): { action: "schedule"; stepId: string } | { action: "park" } | { action: "retire" } => {
    const parents = incomingPassParents.get(targetId) || [];
    if (parents.length <= 1) {
      return { action: "schedule", stepId: targetId };
    }

    if (firedJoins.has(targetId)) {
      return { action: "retire" };
    }

    let entry = waitingJoins.get(targetId);
    if (!entry) {
      entry = { arrived: new Set<string>(), waiting: false };
    }
    entry.arrived.add(srcId);

    const joinStep = stepMap.get(targetId);
    const joinMode: "all" | "any" = joinStep?.trigger?.join === "any" ? "any" : "all";

    if (joinMode === "any") {
      waitingJoins.delete(targetId);
      firedJoins.add(targetId);
      if (joinStep && typeof hooks?.onJoinReady === "function") {
        hooks.onJoinReady(joinStep, "any", Array.from(entry.arrived));
      }
      return { action: "schedule", stepId: targetId };
    }

    const stillReachable = computeStillReachableParents(targetId, entry.arrived, retiringToken);
    if (stillReachable.length === 0) {
      waitingJoins.delete(targetId);
      firedJoins.add(targetId);
      if (joinStep && typeof hooks?.onJoinReady === "function") {
        hooks.onJoinReady(joinStep, "all", Array.from(entry.arrived));
      }
      return { action: "schedule", stepId: targetId };
    }

    entry.waiting = true;
    waitingJoins.set(targetId, entry);
    if (joinStep && typeof hooks?.onJoinWait === "function") {
      hooks.onJoinWait(joinStep, stillReachable);
    }
    return { action: "park" };
  };

  // Downstream reset + ancestor rollback epoch bump on retry/goto-rollback
  const applyDownstreamReset = (targetId: string, initiatorToken: ActiveBranchToken): void => {
    const downstream = getDownstream(targetId);
    let hasOtherActiveInDownstream = false;
    for (const tok of activeTokens) {
      if (tok === initiatorToken || tok.epoch !== currentEpoch) continue;
      if (downstream.has(tok.currentStepId)) {
        hasOtherActiveInDownstream = true;
        break;
      }
    }

    if (hasOtherActiveInDownstream) {
      currentEpoch += 1;
      initiatorToken.epoch = currentEpoch;
    }

    for (const id of downstream) {
      completedSteps.delete(id);
      resumeSkipSet.delete(id);
      firedJoins.delete(id);
      if (hasOtherActiveInDownstream) {
        waitingJoins.delete(id);
      } else {
        const w = waitingJoins.get(id);
        if (w) {
          for (const p of Array.from(w.arrived)) {
            if (downstream.has(p)) w.arrived.delete(p);
          }
          if (w.arrived.size === 0) {
            waitingJoins.delete(id);
          }
        }
      }
    }

    if (typeof hooks?.onResetDownstream === "function") {
      hooks.onResetDownstream(targetId, new Set(downstream));
    }
  };

  const inFlight = new Set<Promise<void>>();
  let settled = false;
  let resolveGraph!: (result: WorkflowGraphResult) => void;
  let rejectGraph!: (err: unknown) => void;
  const donePromise = new Promise<WorkflowGraphResult>((resolve, reject) => {
    resolveGraph = resolve;
    rejectGraph = reject;
  });

  const recheckWaitingJoins = (): void => {
    if (fatalOutcome || isAborted()) return;
    let progress = true;
    while (progress) {
      progress = false;
      for (const [joinId, entry] of Array.from(waitingJoins.entries())) {
        if (firedJoins.has(joinId) || entry.arrived.size === 0) {
          waitingJoins.delete(joinId);
          continue;
        }
        const stillReachable = computeStillReachableParents(joinId, entry.arrived, null);
        if (stillReachable.length === 0) {
          const joinStep = stepMap.get(joinId);
          const joinMode: "all" | "any" = joinStep?.trigger?.join === "any" ? "any" : "all";
          const arrivedList = Array.from(entry.arrived);
          waitingJoins.delete(joinId);
          firedJoins.add(joinId);
          if (joinStep && typeof hooks?.onJoinReady === "function") {
            hooks.onJoinReady(joinStep, joinMode, arrivedList);
          }
          launchTokens([{ stepId: joinId, retryContext: null }]);
          progress = true;
        }
      }
    }
  };

  const maybeFinish = (): void => {
    if (settled) return;
    if (inFlight.size > 0) return;

    if (!fatalOutcome && !isAborted()) {
      recheckWaitingJoins();
      if (inFlight.size > 0) return;
      if (waitingJoins.size > 0) {
        const stuckIds = Array.from(waitingJoins.keys()).join(", ");
        setFatal({
          ok: false,
          aborted: false,
          terminal: "ABORT",
          reason: `Deadlocked waiting join(s): ${stuckIds}`,
        });
      }
    }

    settled = true;
    if (fatalOutcome) {
      resolveGraph({
        ok: false,
        aborted: Boolean(fatalOutcome.aborted),
        terminal: fatalOutcome.terminal,
        reason: fatalOutcome.reason,
        completedSteps: Array.from(completedSteps),
        retryCounts,
        stepRunCounts,
      });
    } else if (isAborted()) {
      resolveGraph({
        ok: false,
        aborted: true,
        terminal: "ABORT",
        reason: "Aborted",
        completedSteps: Array.from(completedSteps),
        retryCounts,
        stepRunCounts,
      });
    } else {
      resolveGraph({
        ok: true,
        aborted: false,
        terminal: "END",
        reason: "",
        completedSteps: Array.from(completedSteps),
        retryCounts,
        stepRunCounts,
      });
    }
  };

  const launchTokens = (
    specs: Array<{ stepId: string; retryContext: TRetry | null }>,
    retiringToken: ActiveBranchToken | null = null,
  ): void => {
    const created: Array<{ token: ActiveBranchToken; retryContext: TRetry | null }> = [];
    for (const spec of specs) {
      const tok: ActiveBranchToken = {
        id: ++tokenSeq,
        currentStepId: spec.stepId,
        epoch: currentEpoch,
      };
      activeTokens.add(tok);
      created.push({ token: tok, retryContext: spec.retryContext ?? null });
    }
    if (retiringToken) {
      activeTokens.delete(retiringToken);
    }
    for (const item of created) {
      const p = runTokenLoop(item.token, item.retryContext).then(
        () => {
          inFlight.delete(p);
          const wasActive = activeTokens.delete(item.token);
          if (wasActive && !fatalOutcome && !isAborted() && item.token.epoch === currentEpoch) {
            recheckWaitingJoins();
          }
          maybeFinish();
        },
        (err) => {
          inFlight.delete(p);
          activeTokens.delete(item.token);
          if (!settled) {
            settled = true;
            rejectGraph(err);
          }
        },
      );
      inFlight.add(p);
    }
  };

  const retireTokenSync = (token: ActiveBranchToken): void => {
    const wasActive = activeTokens.delete(token);
    if (wasActive && !fatalOutcome && !isAborted() && token.epoch === currentEpoch) {
      recheckWaitingJoins();
    }
  };

  const clearPerAttemptRetries = (step: TStep): void => {
    for (const fe of normalizeTransitionList(step.transitions?.on_fail)) {
      if (fe?.bounds?.scope === "per_attempt") {
        const key = fe.id || `${step.id}->${fe.goto || ""}`;
        retryCounts.delete(key);
      }
    }
  };

  const handlePassTransition = async (
    token: ActiveBranchToken,
    step: TStep,
    passSel: EdgeSelectionResult<EnginePassEdge>,
  ): Promise<{ done: true } | { done: false; retryContext: TRetry | null }> => {
    if (token.epoch !== currentEpoch || fatalOutcome || isAborted()) {
      retireTokenSync(token);
      return { done: true };
    }

    const passEdge = passSel?.edge || null;
    if (!passEdge) {
      retireTokenSync(token);
      return { done: true };
    }

    if (Array.isArray(passEdge.parallel) && passEdge.parallel.length > 0) {
      const targets = Array.from(
        new Set(passEdge.parallel.filter((t): t is string => typeof t === "string" && Boolean(t))),
      );
      if (targets.length === 0) {
        retireTokenSync(token);
        return { done: true };
      }

      if (typeof hooks?.onFork === "function") {
        await hooks.onFork(step, targets);
      }
      if (token.epoch !== currentEpoch || fatalOutcome || isAborted()) {
        retireTokenSync(token);
        return { done: true };
      }

      const singleTargets: string[] = [];
      const joinTargets: string[] = [];
      for (const tid of targets) {
        if (tid === "END") continue;
        if (TERMINAL_STATES.has(tid)) {
          setFatal({
            ok: false,
            aborted: false,
            terminal: tid,
            reason: `Step "${step.id}" forked into terminal state ${tid}`,
          });
          retireTokenSync(token);
          return { done: true };
        }
        if (!stepMap.has(tid)) {
          setFatal({
            ok: false,
            aborted: false,
            terminal: "ABORT",
            reason: `Target step not found: ${tid}`,
          });
          retireTokenSync(token);
          return { done: true };
        }
        const parents = incomingPassParents.get(tid) || [];
        if (parents.length <= 1) {
          singleTargets.push(tid);
        } else {
          joinTargets.push(tid);
        }
      }

      const pendingTokens: Array<{ token: ActiveBranchToken; retryContext: TRetry | null }> = [];
      for (const tid of singleTargets) {
        const tok: ActiveBranchToken = {
          id: ++tokenSeq,
          currentStepId: tid,
          epoch: currentEpoch,
        };
        activeTokens.add(tok);
        pendingTokens.push({ token: tok, retryContext: null });
      }

      for (const tid of joinTargets) {
        const arrival = deliverPassArrival(step.id, tid, token);
        if (arrival.action === "schedule") {
          const tok: ActiveBranchToken = {
            id: ++tokenSeq,
            currentStepId: tid,
            epoch: currentEpoch,
          };
          activeTokens.add(tok);
          pendingTokens.push({ token: tok, retryContext: null });
        }
      }

      activeTokens.delete(token);
      for (const item of pendingTokens) {
        const p = runTokenLoop(item.token, item.retryContext).then(
          () => {
            inFlight.delete(p);
            const wasActive = activeTokens.delete(item.token);
            if (wasActive && !fatalOutcome && !isAborted() && item.token.epoch === currentEpoch) {
              recheckWaitingJoins();
            }
            maybeFinish();
          },
          (err) => {
            inFlight.delete(p);
            activeTokens.delete(item.token);
            if (!settled) {
              settled = true;
              rejectGraph(err);
            }
          },
        );
        inFlight.add(p);
      }
      recheckWaitingJoins();
      return { done: true };
    }

    const nextId = passEdge.goto;
    if (!nextId || nextId === "END") {
      retireTokenSync(token);
      return { done: true };
    }

    if (TERMINAL_STATES.has(nextId)) {
      setFatal({
        ok: false,
        aborted: false,
        terminal: nextId,
        reason: `Step "${step.id}" transitioned to ${nextId}`,
      });
      retireTokenSync(token);
      return { done: true };
    }

    if (!stepMap.has(nextId)) {
      setFatal({
        ok: false,
        aborted: false,
        terminal: "ABORT",
        reason: `Target step not found: ${nextId}`,
      });
      retireTokenSync(token);
      return { done: true };
    }

    const arrival = deliverPassArrival(step.id, nextId, token);
    if (arrival.action === "schedule") {
      token.currentStepId = nextId;
      recheckWaitingJoins();
      return { done: false, retryContext: null };
    }

    retireTokenSync(token);
    return { done: true };
  };

  const handleExhausted = async (
    token: ActiveBranchToken,
    step: TStep,
    failEdge: EngineFailEdge | null,
    target: string,
    max: number | null,
    reason: string,
    evalCtx: Record<string, unknown>,
  ): Promise<{ done: true } | { done: false; retryContext: TRetry | null }> => {
    let action: WorkflowGraphExhaustedAction<TRetry>;
    if (typeof hooks?.onExhausted === "function") {
      action = await hooks.onExhausted({
        fromStep: step,
        failEdge,
        target,
        max,
        reason,
      });
      if (token.epoch !== currentEpoch || fatalOutcome || isAborted()) {
        if (isAborted()) {
          setFatal({ ok: false, aborted: true, terminal: "ABORT", reason: "Aborted" });
        }
        retireTokenSync(token);
        return { done: true };
      }
    } else if (target === "END") {
      action = { goto: "END" };
    } else if (TERMINAL_STATES.has(target)) {
      action = "abort";
    } else if (stepMap.has(target)) {
      action = { goto: target };
    } else {
      action = "abort";
    }

    if (action === "continue") {
      completedSteps.add(step.id);
      clearPerAttemptRetries(step);
      const passSel = await selectPass(step, evalCtx);
      return handlePassTransition(token, step, passSel);
    }

    if (action && typeof action === "object" && typeof action.goto === "string") {
      const gotoTarget = action.goto;
      if (gotoTarget === "END") {
        retireTokenSync(token);
        return { done: true };
      }
      if (TERMINAL_STATES.has(gotoTarget)) {
        setFatal({
          ok: false,
          aborted: false,
          terminal: gotoTarget,
          reason: reason || `Retry limit (${max ?? 0}) exhausted -> ${gotoTarget}`,
        });
        retireTokenSync(token);
        return { done: true };
      }
      if (!stepMap.has(gotoTarget)) {
        setFatal({
          ok: false,
          aborted: false,
          terminal: "ABORT",
          reason: `Unknown onExhausted target: ${gotoTarget}`,
        });
        retireTokenSync(token);
        return { done: true };
      }
      applyDownstreamReset(gotoTarget, token);
      token.currentStepId = gotoTarget;
      recheckWaitingJoins();
      return { done: false, retryContext: action.retryContext ?? null };
    }

    const terminal = TERMINAL_STATES.has(target) ? target : "ABORT";
    setFatal({
      ok: false,
      aborted: false,
      terminal,
      reason: reason || `Retry limit (${max ?? 0}) exhausted -> ${terminal}`,
    });
    retireTokenSync(token);
    return { done: true };
  };

  async function runTokenLoop(
    token: ActiveBranchToken,
    initialRetryContext: TRetry | null,
  ): Promise<void> {
    let retryContext: TRetry | null = initialRetryContext ?? null;

    while (true) {
      if (token.epoch !== currentEpoch || fatalOutcome) {
        retireTokenSync(token);
        return;
      }
      if (isAborted()) {
        setFatal({ ok: false, aborted: true, terminal: "ABORT", reason: "Aborted" });
        retireTokenSync(token);
        return;
      }

      const step = stepMap.get(token.currentStepId);
      if (!step) {
        setFatal({
          ok: false,
          aborted: false,
          terminal: "ABORT",
          reason: `Step not found: ${token.currentStepId}`,
        });
        retireTokenSync(token);
        return;
      }

      // Resume fast-forward for already-completed steps
      if (resumeSkipSet.has(step.id) && !retryContext) {
        resumeSkipSet.delete(step.id);
        let passSel: EdgeSelectionResult<EnginePassEdge> | null = null;
        if (typeof hooks?.onResumeSkip === "function") {
          const skipRes = await hooks.onResumeSkip(step);
          if (token.epoch !== currentEpoch || fatalOutcome || isAborted()) {
            if (isAborted()) {
              setFatal({ ok: false, aborted: true, terminal: "ABORT", reason: "Aborted" });
            }
            retireTokenSync(token);
            return;
          }
          if (skipRes && skipRes.nextPass) {
            passSel = skipRes.nextPass;
          }
        }
        if (!passSel) {
          passSel = await selectPass(step, {});
        }
        const passRes = await handlePassTransition(token, step, passSel);
        if (passRes.done) return;
        retryContext = passRes.retryContext ?? null;
        continue;
      }

      // Enforce per-step bounds.max
      const maxStepRuns = Number(step.bounds?.max) || 0;
      const usedRuns = stepRunCounts.get(step.id) || 0;
      if (maxStepRuns > 0 && usedRuns >= maxStepRuns) {
        let decision: "continue" | "abort" = "abort";
        if (typeof hooks?.onBoundsExceeded === "function") {
          decision = await hooks.onBoundsExceeded({ step, max: maxStepRuns });
        }
        if (token.epoch !== currentEpoch || fatalOutcome || isAborted()) {
          if (isAborted()) {
            setFatal({ ok: false, aborted: true, terminal: "ABORT", reason: "Aborted" });
          }
          retireTokenSync(token);
          return;
        }
        if (decision !== "continue") {
          setFatal({
            ok: false,
            aborted: false,
            terminal: "ABORT",
            reason: `Step "${step.id}" exceeded bounds.max (${maxStepRuns})`,
          });
          retireTokenSync(token);
          return;
        }
      }

      // Global execution guard
      totalExecutions += 1;
      if (totalExecutions > maxTotalExecutions) {
        setFatal({
          ok: false,
          aborted: false,
          terminal: "ABORT",
          reason: `Max total step executions (${maxTotalExecutions}) exceeded`,
        });
        retireTokenSync(token);
        return;
      }

      stepRunCounts.set(step.id, usedRuns + 1);

      const stepRes = await hooks.runStep(step, {
        retryContext,
        epoch: token.epoch,
        runToken: token.id,
      });
      retryContext = null;

      if (token.epoch !== currentEpoch || fatalOutcome) {
        retireTokenSync(token);
        return;
      }

      const outcome =
        typeof stepRes === "string"
          ? stepRes
          : stepRes?.outcome || "failed";
      const reason = typeof stepRes === "object" && stepRes?.reason ? String(stepRes.reason) : "";
      const humanComment =
        typeof stepRes === "object" && stepRes?.humanComment ? String(stepRes.humanComment) : "";
      const verificationResults =
        typeof stepRes === "object" &&
        stepRes?.verificationResults &&
        typeof stepRes.verificationResults === "object"
          ? stepRes.verificationResults
          : {};
      const outCtx = typeof stepRes === "object" ? stepRes?.outCtx ?? null : null;
      const evalCtx: Record<string, unknown> =
        typeof stepRes === "object" && stepRes?.evalCtx && typeof stepRes.evalCtx === "object"
          ? stepRes.evalCtx
          : { outputs: outCtx || {}, verification: verificationResults };

      if (outcome === "abort" || isAborted()) {
        setFatal({
          ok: false,
          aborted: true,
          terminal: "ABORT",
          reason: reason || "Aborted",
        });
        retireTokenSync(token);
        return;
      }

      if (outcome === "passed") {
        completedSteps.add(step.id);
        clearPerAttemptRetries(step);
        const passSel = await selectPass(step, evalCtx);
        const passRes = await handlePassTransition(token, step, passSel);
        if (passRes.done) return;
        retryContext = passRes.retryContext ?? null;
        continue;
      }

      // Step failed -> evaluate on_fail transitions
      const failSel = await selectFail(step, evalCtx);
      if (token.epoch !== currentEpoch || fatalOutcome || isAborted()) {
        if (isAborted()) {
          setFatal({ ok: false, aborted: true, terminal: "ABORT", reason: "Aborted" });
        }
        retireTokenSync(token);
        return;
      }

      const failEdge = failSel?.edge || null;
      if (!failEdge) {
        setFatal({
          ok: false,
          aborted: false,
          terminal: "ABORT",
          reason: reason || `Step "${step.id}" failed`,
        });
        retireTokenSync(token);
        return;
      }

      if (!failEdge.goto || failEdge.goto === "END") {
        retireTokenSync(token);
        return;
      }

      if (failEdge.goto === "ABORT") {
        setFatal({
          ok: false,
          aborted: false,
          terminal: "ABORT",
          reason: reason || `Step "${step.id}" failed -> ABORT`,
        });
        retireTokenSync(token);
        return;
      }

      if (failEdge.goto === "HUMAN_ESCALATION") {
        const exhRes = await handleExhausted(
          token,
          step,
          failEdge,
          "HUMAN_ESCALATION",
          null,
          reason,
          evalCtx,
        );
        if (exhRes.done) return;
        retryContext = exhRes.retryContext ?? null;
        continue;
      }

      const edgeKey = failEdge.id || `${step.id}->${failEdge.goto}`;
      const used = retryCounts.get(edgeKey) || 0;
      const attempt = used + 1;
      const maxRetries =
        failEdge.bounds?.max !== undefined && failEdge.bounds?.max !== null
          ? Number(failEdge.bounds.max)
          : null;

      if (maxRetries !== null && attempt > maxRetries) {
        const rawExh: unknown = failEdge.onExhausted;
        const exhTarget =
          (typeof rawExh === "string"
            ? rawExh
            : rawExh && typeof rawExh === "object"
              ? (rawExh as { goto?: string }).goto
              : undefined) || "ABORT";
        const exhRes = await handleExhausted(
          token,
          step,
          failEdge,
          exhTarget,
          maxRetries,
          reason,
          evalCtx,
        );
        if (exhRes.done) return;
        retryContext = exhRes.retryContext ?? null;
        continue;
      }

      const targetStep = stepMap.get(failEdge.goto) || null;
      if (!targetStep) {
        setFatal({
          ok: false,
          aborted: false,
          terminal: "ABORT",
          reason: `Retry target step not found: ${failEdge.goto}`,
        });
        retireTokenSync(token);
        return;
      }

      retryCounts.set(edgeKey, attempt);

      let nextRetryCtx: TRetry | null = null;
      if (typeof hooks?.onRetry === "function") {
        nextRetryCtx =
          (await hooks.onRetry({
            fromStep: step,
            failEdge,
            targetStep,
            attempt,
            max: maxRetries,
            reason,
            humanComment,
            evalCtx,
            verificationResults,
          })) ?? null;
      } else {
        nextRetryCtx = {
          attempt,
          max: maxRetries ?? undefined,
          fromStep: step.id,
          reason,
          humanComment,
        } as TRetry;
      }

      if (token.epoch !== currentEpoch || fatalOutcome || isAborted()) {
        if (isAborted()) {
          setFatal({ ok: false, aborted: true, terminal: "ABORT", reason: "Aborted" });
        }
        retireTokenSync(token);
        return;
      }

      applyDownstreamReset(failEdge.goto, token);
      token.currentStepId = failEdge.goto;
      retryContext = nextRetryCtx ?? null;
      recheckWaitingJoins();
    }
  }

  launchTokens([{ stepId: startStepId, retryContext: null }]);
  return donePromise;
}
