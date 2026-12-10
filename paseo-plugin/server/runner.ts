/// <reference types="node" />
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execCommand, type PluginHandlerContext } from "@getpaseo/plugin/server";

type PaseoApi = PluginHandlerContext["paseo"];
type PaseoAgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
import type {
  HumanPromptInfo,
  ProviderSummary,
  RunLifecycleStatus,
  RunLogEntry,
  RunLogLevel,
  RunMode,
  RunSnapshot,
  StepEscalationInfo,
  StepStatus,
  StepTerminalRef,
  WorkflowDoc,
  WorkflowStep,
} from "../shared/contracts";
import {
  buildJudgePrompt,
  buildStepPrompt,
  checkStepArtifacts,
  collectDownstreamSteps,
  evaluateCondition,
  loadStepOutputsContext,
  matchesCron,
  parseForEachItems,
  parseJudgeVerdict,
  resolveEscalatedExecutor,
  resolveInjectPayload,
  runWithConcurrencyAndDeps,
  selectFailEdge,
  selectPassEdge,
  substituteVars,
  type EngineExtraCtx,
  type EngineWorkflowDoc,
  type EngineWorkflowStep,
  type InjectedFileEntry,
  type RetryContext,
} from "../shared/live-engine";
import {
  discoverTriggers,
  loadCheckpoint,
  loadWorkflowFile,
  saveCheckpoint,
  type RunCheckpoint,
} from "./yaml";

const MAX_SUBWORKFLOW_DEPTH = 6;
const MAX_STEPS_PER_RUN = 200;
const MAX_LOGS = 400;
const TERMINAL_STATES = new Set(["END", "ABORT", "HUMAN_ESCALATION"]);

export function deriveWorkspaceKey(params: { workspaceId?: string; cwd?: string }): string {
  return params.workspaceId || params.cwd || "default";
}

export async function resolveWorkspaceCwd(
  paseo: PaseoApi,
  params: { workspaceId?: string; cwd?: string },
): Promise<string> {
  if (params.cwd && params.cwd.trim()) {
    return path.resolve(params.cwd.trim());
  }
  if (params.workspaceId && params.workspaceId.trim()) {
    try {
      const ws = await paseo.workspaces.ref(params.workspaceId.trim()).refresh();
      const dir = ws?.workspaceDirectory || ws?.projectRootPath;
      if (dir) return path.resolve(dir);
    } catch {
      // fall through to process.cwd()
    }
  }
  return process.cwd();
}

// ---------------------------------------------------------------------------
// Dynamic Paseo Providers Discovery (ZERO hardcoded model lists)
// ---------------------------------------------------------------------------

interface ProviderModelOption {
  id: string;
  isDefault?: boolean;
  isSelectable?: boolean;
  thinkingOptions?: Array<{ id: string }>;
}

function extractEffortsFromModels(models: ProviderModelOption[]): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const m of models) {
    if (!Array.isArray(m.thinkingOptions)) continue;
    for (const opt of m.thinkingOptions) {
      if (opt?.id && !seen.has(opt.id)) {
        seen.add(opt.id);
        ordered.push(opt.id);
      }
    }
  }
  return ordered;
}

export async function listProviders(paseo: PaseoApi, cwd?: string): Promise<ProviderSummary[]> {
  try {
    let snap = await paseo.providers.snapshot(cwd ? { cwd } : undefined);
    if (snap.entries.some((e) => e.status === "loading")) {
      try {
        snap = await paseo.providers.waitForReady({
          ...(cwd ? { cwd } : {}),
          timeoutMs: 2500,
        });
      } catch {
        // use whatever snapshot we already have
      }
    }

    const results: ProviderSummary[] = [];
    for (const entry of snap.entries) {
      const available = Boolean(entry.enabled && entry.status === "ready");
      let rawModels: ProviderModelOption[] = Array.isArray(entry.models) ? entry.models : [];

      if (available && rawModels.length === 0) {
        try {
          const listed = await paseo.providers.listModels(
            entry.provider,
            cwd ? { cwd } : undefined,
          );
          if (Array.isArray(listed.models)) {
            rawModels = listed.models;
          }
        } catch {
          // keep empty if provider failed model listing
        }
      }

      const selectable = rawModels.filter((m) => m && m.id && m.isSelectable !== false);
      const modelIds = selectable.map((m) => m.id);
      const defaultModel =
        selectable.find((m) => m.isDefault)?.id ?? modelIds[0] ?? null;
      const efforts = extractEffortsFromModels(selectable);

      results.push({
        id: entry.provider,
        name: entry.label || entry.provider,
        available,
        models: modelIds,
        efforts,
        defaultModel,
      });
    }

    return results;
  } catch {
    // Fallback to listAvailable + listModels if snapshot is unavailable
    try {
      const avail = await paseo.providers.listAvailable();
      const results: ProviderSummary[] = [];
      for (const p of avail.providers) {
        let rawModels: ProviderModelOption[] = [];
        if (p.available) {
          try {
            const listed = await paseo.providers.listModels(
              p.provider,
              cwd ? { cwd } : undefined,
            );
            if (Array.isArray(listed.models)) {
              rawModels = listed.models;
            }
          } catch {
            // ignore
          }
        }
        const selectable = rawModels.filter((m) => m && m.id && m.isSelectable !== false);
        const modelIds = selectable.map((m) => m.id);
        const defaultModel = selectable.find((m) => m.isDefault)?.id ?? modelIds[0] ?? null;
        results.push({
          id: p.provider,
          name: p.provider,
          available: p.available,
          models: modelIds,
          efforts: extractEffortsFromModels(selectable),
          defaultModel,
        });
      }
      return results;
    } catch {
      return [];
    }
  }
}

// ---------------------------------------------------------------------------
// Local I/O, Wildcards, Git Commits & Deterministic Shell Helpers
// ---------------------------------------------------------------------------

function normalizeArray<T>(val: T | T[] | null | undefined): T[] {
  if (!val) return [];
  return Array.isArray(val) ? val : [val];
}

function globToRegExp(pattern: string): RegExp {
  const escaped = String(pattern || "")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

async function listMatches(dir: string, pattern: string): Promise<string[]> {
  try {
    if (!dir || !fs.existsSync(dir)) return [];
    const re = globToRegExp(pattern);
    return fs
      .readdirSync(dir)
      .filter((f) => re.test(f))
      .sort()
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

async function readFileAsync(absPath: string): Promise<string | null> {
  try {
    if (!absPath || !fs.existsSync(absPath)) return null;
    const st = fs.statSync(absPath);
    if (!st.isFile()) return null;
    return fs.readFileSync(absPath, "utf8");
  } catch {
    return null;
  }
}

async function getGitHeadSha(cwd: string, signal?: AbortSignal): Promise<string | null> {
  try {
    const res = await execCommand("git", ["rev-parse", "HEAD"], {
      cwd,
      shell: false,
      timeout: 10_000,
      signal,
    });
    const sha = (res.stdout || "").trim();
    return sha || null;
  } catch {
    return null;
  }
}

async function getGitCommitsSince(
  cwd: string,
  beforeSha: string | null,
  signal?: AbortSignal,
): Promise<Array<{ sha: string; subject: string }>> {
  if (!beforeSha) return [];
  try {
    const res = await execCommand("git", ["log", "--format=%H%x09%s", `${beforeSha}..HEAD`], {
      cwd,
      shell: false,
      timeout: 10_000,
      signal,
    });
    const commits: Array<{ sha: string; subject: string }> = [];
    for (const rawLine of (res.stdout || "").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const tabIdx = line.indexOf("\t");
      if (tabIdx > 0) {
        commits.push({
          sha: line.slice(0, tabIdx).trim(),
          subject: line.slice(tabIdx + 1).trim(),
        });
      } else {
        const spaceIdx = line.indexOf(" ");
        if (spaceIdx > 0) {
          commits.push({
            sha: line.slice(0, spaceIdx).trim(),
            subject: line.slice(spaceIdx + 1).trim(),
          });
        } else {
          commits.push({ sha: line, subject: "" });
        }
      }
    }
    return commits;
  } catch {
    return [];
  }
}

async function runDeterministicCommand(
  cmd: string,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  try {
    const res = await execCommand(cmd, [], {
      cwd,
      shell: true,
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      signal,
    });
    return {
      exitCode: 0,
      stdout: (res.stdout || "").slice(0, 4000),
      stderr: (res.stderr || "").slice(0, 4000),
      timedOut: false,
    };
  } catch (err) {
    const e = err as {
      code?: number | string;
      killed?: boolean;
      signal?: string;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    const exitCode = typeof e.code === "number" ? e.code : 1;
    const timedOut = Boolean(e.killed && (e.signal === "SIGTERM" || e.signal === "SIGKILL"));
    return {
      exitCode,
      stdout: typeof e.stdout === "string" ? e.stdout.slice(0, 4000) : "",
      stderr:
        typeof e.stderr === "string" && e.stderr.length > 0
          ? e.stderr.slice(0, 4000)
          : String(e.message || "").slice(0, 4000),
      timedOut,
    };
  }
}

function resolveSubWorkflowPath(
  usesValue: string,
  opts: { baseDir: string; cwd: string },
): string | null {
  const raw = String(usesValue || "").trim();
  if (!raw) return null;

  const candidates: string[] = [];
  if (path.isAbsolute(raw)) {
    candidates.push(raw);
  } else {
    candidates.push(path.resolve(opts.baseDir, raw));
    candidates.push(path.resolve(opts.cwd, raw));
    const exts = /\.ya?ml$/i.test(raw) ? [""] : [".yaml", ".yml"];
    for (const rootDir of [opts.baseDir, opts.cwd]) {
      for (const sub of [".agenticWorkflows", "local-workflows", "examples"]) {
        for (const ext of exts) {
          candidates.push(path.resolve(rootDir, sub, `${raw}${ext}`));
        }
      }
    }
  }

  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
    } catch {
      // ignore
    }
  }
  return null;
}

function findForkJoinNodes(parallelTargets: string[], steps: WorkflowStep[]): Set<string> {
  const reachSets = parallelTargets.map((t) =>
    collectDownstreamSteps(steps as unknown as EngineWorkflowStep[], t),
  );
  const counts = new Map<string, number>();
  for (const set of reachSets) {
    for (const id of set) {
      counts.set(id, (counts.get(id) || 0) + 1);
    }
  }
  const joinNodes = new Set<string>();
  for (const [id, count] of counts.entries()) {
    if (count >= 2) joinNodes.add(id);
  }
  return joinNodes;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// ---------------------------------------------------------------------------
// Provider/Model/Effort Resolution for Real Paseo Agents
// ---------------------------------------------------------------------------

interface ResolvedAgentSelection {
  provider: string;
  model: string;
  providerModel: string;
  thinkingOptionId?: string;
  efforts: string[];
}

function resolveProviderSelection(
  step: WorkflowStep,
  selectedProvider: string | null,
  providers: ProviderSummary[],
): ResolvedAgentSelection {
  const availableProviders = providers.filter((p) => p.available && p.models.length > 0);
  const fallbackProviders = availableProviders.length > 0 ? availableProviders : providers;

  const findProviderById = (candidate?: string | null): ProviderSummary | undefined => {
    if (!candidate) return undefined;
    const norm = candidate.trim().toLowerCase();
    if (!norm || norm === "orchestrator" || norm === "auto" || norm === "default") {
      return undefined;
    }
    return fallbackProviders.find(
      (p) => p.id.toLowerCase() === norm || p.name.toLowerCase() === norm,
    );
  };

  const chosenProvider =
    findProviderById(step.executor?.agent) ??
    findProviderById(selectedProvider) ??
    availableProviders[0] ??
    fallbackProviders[0];

  if (!chosenProvider) {
    throw new Error(
      "No Paseo agent provider is available. Configure and enable a provider in Paseo settings.",
    );
  }

  const rawModel = String(step.executor?.model || "").trim();
  const isGenericModel =
    !rawModel || /^(orchestrator|auto|default)$/i.test(rawModel);

  let chosenModel = chosenProvider.defaultModel || chosenProvider.models[0] || "";
  if (!isGenericModel && chosenProvider.models.length > 0) {
    const exact = chosenProvider.models.find((m) => m === rawModel);
    const ciExact = chosenProvider.models.find(
      (m) => m.toLowerCase() === rawModel.toLowerCase(),
    );
    const prefixMatch = chosenProvider.models.find((m) =>
      m.toLowerCase().startsWith(rawModel.toLowerCase()),
    );
    const substrMatch = chosenProvider.models.find((m) =>
      m.toLowerCase().includes(rawModel.toLowerCase()),
    );
    chosenModel = exact ?? ciExact ?? prefixMatch ?? substrMatch ?? chosenModel;
  } else if (!isGenericModel && !chosenModel) {
    chosenModel = rawModel;
  }

  if (!chosenModel) {
    throw new Error(
      `Provider "${chosenProvider.id}" reported no selectable models in Paseo.`,
    );
  }

  const rawEffort = String(step.executor?.effort || "").trim();
  let thinkingOptionId: string | undefined;
  if (rawEffort && !/^(orchestrator|auto)$/i.test(rawEffort) && chosenProvider.efforts.length > 0) {
    const match = chosenProvider.efforts.find(
      (e) => e.toLowerCase() === rawEffort.toLowerCase(),
    );
    if (match) thinkingOptionId = match;
  }

  return {
    provider: chosenProvider.id,
    model: chosenModel,
    providerModel: `${chosenProvider.id}/${chosenModel}`,
    thinkingOptionId,
    efforts: chosenProvider.efforts,
  };
}

// ---------------------------------------------------------------------------
// Per-Workspace Run Controller
// ---------------------------------------------------------------------------

interface PendingRetryState {
  retryContext: RetryContext;
  escalatedExecutor: WorkflowStep["executor"] | null;
  injectedFiles: InjectedFileEntry[];
}

interface HumanDecisionResult {
  decision: "approve" | "reject";
  comment: string;
}

interface ManualStepDoneResult {
  outcome: "passed" | "failed";
}

type RunChainResult =
  | { status: "terminal"; terminal: string; error?: string }
  | { status: "joined_wait"; joinId: string }
  | { status: "joined_skip"; joinId: string };

type SingleStepResult =
  | { outcome: "goto"; target: string }
  | { outcome: "parallel"; targets: string[]; fromStep: string }
  | { outcome: "terminal"; terminal: string; error?: string };

export interface StartRunParams {
  paseo: PaseoApi;
  workspaceKey: string;
  workspaceId?: string;
  cwd: string;
  filePath?: string;
  doc: WorkflowDoc;
  mode: RunMode;
  provider?: string;
  varValues?: Record<string, string>;
  startStepId?: string;
  resume?: boolean;
}

class WorkspaceRunController {
  readonly workspaceKey: string;
  readonly runId: string;
  private readonly paseo: PaseoApi;
  private readonly workspaceId?: string;
  private readonly workspaceCwd: string;
  private readonly workingDir: string;
  private readonly baseDir: string;
  private readonly filePath: string | null;
  private readonly doc: WorkflowDoc;
  private readonly mode: RunMode;
  private readonly selectedProvider: string | null;
  private readonly abortController = new AbortController();
  private readonly onSnapshot: (snapshot: RunSnapshot) => void;

  private snapshot: RunSnapshot;
  private readonly stepRunCounts = new Map<string, number>();
  private readonly edgeRetryCounts = new Map<string, number>();
  private readonly pendingRetries = new Map<string, PendingRetryState>();
  private readonly completedSteps = new Set<string>();
  private readonly startedSteps = new Set<string>();
  private readonly humanWaiters = new Map<string, (res: HumanDecisionResult) => void>();
  private readonly manualDoneWaiters = new Map<string, (res: ManualStepDoneResult) => void>();
  private currentStepId: string | null = null;
  private totalStepsExecuted = 0;
  private cachedProviders: ProviderSummary[] | null = null;

  constructor(
    params: StartRunParams,
    checkpoint: RunCheckpoint | null,
    onSnapshot: (snapshot: RunSnapshot) => void,
  ) {
    this.workspaceKey = params.workspaceKey;
    this.paseo = params.paseo;
    this.workspaceId = params.workspaceId;
    this.filePath = params.filePath ? path.resolve(params.filePath) : checkpoint?.filePath ?? null;
    this.baseDir = this.filePath ? path.dirname(this.filePath) : params.cwd;

    this.workspaceCwd = path.resolve(params.cwd);
    let resolvedDir = this.workspaceCwd;
    if (params.doc.workspace?.dir) {
      const rawDir = String(params.doc.workspace.dir).trim();
      if (rawDir && rawDir !== ".") {
        resolvedDir = path.isAbsolute(rawDir)
          ? rawDir
          : path.resolve(this.workspaceCwd, rawDir);
      }
    }
    this.workingDir = resolvedDir;
    this.doc = params.doc;
    this.mode = params.mode;
    this.selectedProvider = params.provider ?? checkpoint?.selectedProvider ?? null;
    this.onSnapshot = onSnapshot;
    this.runId =
      params.resume && checkpoint?.runId
        ? checkpoint.runId
        : `run_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;

    const initialStepStatus: Record<string, StepStatus> = {};
    for (const s of params.doc.steps || []) {
      if (s?.id) initialStepStatus[s.id] = "idle";
    }

    const mergedVars: Record<string, string> = {
      ...(checkpoint?.varValues || {}),
      ...(params.varValues || {}),
    };

    const initialAgents: Record<string, StepTerminalRef> = {};
    const initialEscalation: Record<string, StepEscalationInfo> = {};

    if (params.resume && checkpoint) {
      for (const [k, v] of Object.entries(checkpoint.stepStatus || {})) {
        if (k in initialStepStatus) {
          initialStepStatus[k] = v === "running" || v === "blocked" ? "idle" : v;
        }
      }
      Object.assign(initialAgents, checkpoint.stepAgents || {});
      Object.assign(initialEscalation, checkpoint.stepEscalation || {});
      for (const id of checkpoint.completedSteps || []) {
        this.completedSteps.add(id);
      }
      for (const [k, v] of Object.entries(checkpoint.stepRunCounts || {})) {
        this.stepRunCounts.set(k, v);
      }
      for (const [k, v] of Object.entries(checkpoint.edgeRetryCounts || {})) {
        this.edgeRetryCounts.set(k, v);
      }
    }

    this.snapshot = {
      runId: this.runId,
      workflowId: params.doc.metadata?.id || "workflow",
      filePath: this.filePath,
      mode: this.mode,
      status: "running",
      selectedProvider: this.selectedProvider,
      stepStatus: initialStepStatus,
      stepAgents: initialAgents,
      stepEscalation: initialEscalation,
      humanPrompts: {},
      logs: [],
      varValues: mergedVars,
      resumable: false,
      updatedAt: new Date().toISOString(),
    };
  }

  getSnapshot(): RunSnapshot {
    return {
      ...this.snapshot,
      stepStatus: { ...this.snapshot.stepStatus },
      stepAgents: { ...this.snapshot.stepAgents },
      stepEscalation: { ...this.snapshot.stepEscalation },
      humanPrompts: { ...(this.snapshot.humanPrompts || {}) },
      logs: [...this.snapshot.logs],
      varValues: { ...this.snapshot.varValues },
    };
  }

  isRunning(): boolean {
    return this.snapshot.status === "running" || this.snapshot.status === "waiting_human";
  }

  stop(): void {
    if (this.abortController.signal.aborted) return;
    this.abortController.abort();
    for (const [, resolve] of this.humanWaiters) {
      resolve({ decision: "reject", comment: "Run stopped by user" });
    }
    this.humanWaiters.clear();
    for (const [, resolve] of this.manualDoneWaiters) {
      resolve({ outcome: "failed" });
    }
    this.manualDoneWaiters.clear();

    if (this.snapshot.status === "running" || this.snapshot.status === "waiting_human") {
      this.snapshot.status = "aborted";
      this.snapshot.humanPrompts = {};
      this.snapshot.resumable = true;
      this.log(null, "Run stopped by user.", "warn");
      this.persistCheckpoint();
      this.emit();
    }
  }

  markStepDone(stepId: string, outcome: "passed" | "failed"): boolean {
    const waiter = this.manualDoneWaiters.get(stepId);
    if (!waiter) return false;
    this.manualDoneWaiters.delete(stepId);
    this.log(stepId, `User marked step "${stepId}" as ${outcome}.`, outcome === "passed" ? "success" : "warn");
    waiter({ outcome });
    return true;
  }

  submitHumanDecision(stepId: string, decision: "approve" | "reject", comment?: string): boolean {
    const waiter = this.humanWaiters.get(stepId);
    if (!waiter) return false;
    this.humanWaiters.delete(stepId);
    if (this.snapshot.humanPrompts) {
      delete this.snapshot.humanPrompts[stepId];
    }
    this.snapshot.status = "running";
    this.log(
      stepId,
      `Human decision on "${stepId}": ${decision}${comment ? ` — ${comment}` : ""}`,
      decision === "approve" ? "success" : "warn",
    );
    this.emit();
    waiter({ decision, comment: comment || "" });
    return true;
  }

  private log(stepId: string | null, msg: string, level: RunLogLevel = "info"): void {
    const entry: RunLogEntry = {
      ts: new Date().toISOString(),
      stepId,
      msg,
      level,
    };
    this.snapshot.logs.push(entry);
    if (this.snapshot.logs.length > MAX_LOGS) {
      this.snapshot.logs.splice(0, this.snapshot.logs.length - MAX_LOGS);
    }
    this.emit();
  }

  private emit(): void {
    this.snapshot.updatedAt = new Date().toISOString();
    this.onSnapshot(this.getSnapshot());
  }

  private persistCheckpoint(): void {
    const stepRunCountsObj: Record<string, number> = {};
    for (const [k, v] of this.stepRunCounts.entries()) stepRunCountsObj[k] = v;
    const edgeRetryCountsObj: Record<string, number> = {};
    for (const [k, v] of this.edgeRetryCounts.entries()) edgeRetryCountsObj[k] = v;

    saveCheckpoint(this.workspaceCwd, {
      runId: this.runId,
      workflowId: this.snapshot.workflowId,
      filePath: this.filePath,
      mode: this.mode,
      status: this.snapshot.status,
      selectedProvider: this.selectedProvider,
      varValues: { ...this.snapshot.varValues },
      stepStatus: { ...this.snapshot.stepStatus },
      stepAgents: { ...this.snapshot.stepAgents },
      stepEscalation: { ...this.snapshot.stepEscalation },
      completedSteps: Array.from(this.completedSteps),
      stepRunCounts: stepRunCountsObj,
      edgeRetryCounts: edgeRetryCountsObj,
      currentStepId: this.currentStepId,
      updatedAt: new Date().toISOString(),
    });
  }

  private async ensureProviders(): Promise<ProviderSummary[]> {
    if (!this.cachedProviders) {
      this.cachedProviders = await listProviders(this.paseo, this.workingDir);
    }
    return this.cachedProviders;
  }

  private async extractAssistantOutput(
    handle: PaseoAgentHandle,
    lastMessage: string | null,
  ): Promise<string> {
    if (lastMessage && lastMessage.trim()) return lastMessage;
    try {
      const page = await handle.timeline.refetch({
        direction: "tail",
        limit: 1,
        wholeTurns: true,
      });
      const texts: string[] = [];
      for (const row of page.entries || []) {
        const item = row.item;
        if (item && item.type === "assistant_message" && typeof item.text === "string") {
          texts.push(item.text);
        }
      }
      return texts.join("\n").trim();
    } catch {
      return "";
    }
  }

  private async runLivePaseoAgent(params: {
    step: WorkflowStep;
    stepIdForTracking: string;
    title: string;
    prompt: string;
    timeoutSec: number;
    recordOnStepCard: boolean;
  }): Promise<{ ok: boolean; outputText: string; error: string | null }> {
    const providers = await this.ensureProviders();
    const sel = resolveProviderSelection(params.step, this.selectedProvider, providers);

    this.log(
      params.stepIdForTracking,
      `Launching Paseo agent "${params.title}" (${sel.providerModel}${sel.thinkingOptionId ? ` · effort=${sel.thinkingOptionId}` : ""})`,
      "info",
    );

    const agentConfig = {
      provider: sel.providerModel,
      ...(sel.thinkingOptionId ? { thinkingOptionId: sel.thinkingOptionId } : {}),
    };
    const labels = {
      awf_workflow: this.snapshot.workflowId,
      awf_step: params.stepIdForTracking,
      awf_run: this.runId,
    };
    const metadata = {
      agenticworkflow: {
        runId: this.runId,
        workflowId: this.snapshot.workflowId,
        stepId: params.stepIdForTracking,
      },
    };

    let handle: PaseoAgentHandle;
    if (this.workspaceId) {
      try {
        handle = await this.paseo.workspaces.ref(this.workspaceId).agents.create({
          config: agentConfig,
          title: params.title,
          prompt: params.prompt,
          labels,
          metadata,
        });
      } catch {
        handle = await this.paseo.agents.create({
          cwd: this.workingDir,
          config: agentConfig,
          title: params.title,
          prompt: params.prompt,
          labels,
          metadata,
        });
      }
    } else {
      handle = await this.paseo.agents.create({
        cwd: this.workingDir,
        config: agentConfig,
        title: params.title,
        prompt: params.prompt,
        labels,
        metadata,
      });
    }

    // Keep the agent alive & linked to the step card so user can jump into chat anytime
    if (params.recordOnStepCard) {
      this.snapshot.stepAgents[params.stepIdForTracking] = {
        agentId: handle.id,
        title: params.title,
        provider: sel.provider,
        model: sel.model,
      };
      this.persistCheckpoint();
      this.emit();
    }

    // Race agent completion against manual "✓ Done" button, abort, and timeoutSec
    let manualPromise: Promise<ManualStepDoneResult> | null = null;
    if (params.recordOnStepCard) {
      manualPromise = new Promise<ManualStepDoneResult>((resolve) => {
        this.manualDoneWaiters.set(params.stepIdForTracking, resolve);
      });
    }

    const deadline = Date.now() + params.timeoutSec * 1000;
    const manualBox: { value: ManualStepDoneResult | null } = { value: null };
    if (manualPromise) {
      void manualPromise.then((res) => {
        manualBox.value = res;
      });
    }

    try {
      while (!this.abortController.signal.aborted) {
        if (manualBox.value) {
          return {
            ok: manualBox.value.outcome === "passed",
            outputText: "",
            error:
              manualBox.value.outcome === "failed"
                ? `Step "${params.stepIdForTracking}" manually marked failed`
                : null,
          };
        }

        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          return {
            ok: false,
            outputText: "",
            error: `Step "${params.stepIdForTracking}" timed out after ${params.timeoutSec}s`,
          };
        }

        const sliceMs = Math.min(remainingMs, 10_000);
        const waitPromise = handle.waitForFinish(sliceMs).catch((err) => ({
          status: "error" as const,
          final: null,
          error: err instanceof Error ? err.message : String(err),
          lastMessage: null,
        }));

        const raced = manualPromise
          ? await Promise.race([
              waitPromise.then((res) => ({ kind: "agent" as const, res })),
              manualPromise.then((res) => ({ kind: "manual" as const, res })),
            ])
          : { kind: "agent" as const, res: await waitPromise };

        if (raced.kind === "manual") {
          return {
            ok: raced.res.outcome === "passed",
            outputText: "",
            error:
              raced.res.outcome === "failed"
                ? `Step "${params.stepIdForTracking}" manually marked failed`
                : null,
          };
        }

        const res = raced.res;
        if (this.abortController.signal.aborted) {
          return { ok: false, outputText: "", error: "Run aborted" };
        }

        if (res.status === "idle") {
          if (params.recordOnStepCard && this.snapshot.stepStatus[params.stepIdForTracking] === "blocked") {
            this.snapshot.stepStatus[params.stepIdForTracking] = "running";
            this.emit();
          }
          const outputText = await this.extractAssistantOutput(handle, res.lastMessage);
          return { ok: true, outputText, error: null };
        }

        if (res.status === "error") {
          return {
            ok: false,
            outputText: "",
            error: res.error || "Paseo agent reported an error",
          };
        }

        if (res.status === "permission") {
          if (params.recordOnStepCard) {
            this.snapshot.stepStatus[params.stepIdForTracking] = "blocked";
            this.log(
              params.stepIdForTracking,
              `Agent "${params.title}" is waiting for permission approval in Paseo.`,
              "warn",
            );
            this.persistCheckpoint();
          }

          // Poll until user resolves permission in Paseo, or manual done / abort / timeout
          while (!this.abortController.signal.aborted && !manualBox.value && Date.now() < deadline) {
            await sleep(1000, this.abortController.signal);
            if (this.abortController.signal.aborted || manualBox.value) break;
            try {
              const refreshed = await handle.refresh();
              const agent = refreshed?.agent;
              if (!agent) break;
              const stillBlocked =
                agent.attentionReason === "permission" ||
                (Array.isArray(agent.pendingPermissions) && agent.pendingPermissions.length > 0);
              if (!stillBlocked) {
                if (agent.status === "idle") {
                  const outputText = await this.extractAssistantOutput(handle, null);
                  return { ok: true, outputText, error: null };
                }
                if (agent.status === "error" || agent.status === "closed") {
                  return {
                    ok: false,
                    outputText: "",
                    error: agent.lastError || `Agent ended with status "${agent.status}"`,
                  };
                }
                if (params.recordOnStepCard) {
                  this.snapshot.stepStatus[params.stepIdForTracking] = "running";
                  this.log(
                    params.stepIdForTracking,
                    `Permission resolved; agent "${params.title}" resumed.`,
                    "info",
                  );
                }
                break;
              }
            } catch {
              // ignore transient refresh error and keep polling
            }
          }
          continue;
        }

        // res.status === "timeout" for our 10s slice: check refresh & continue until overall deadline
        try {
          const refreshed = await handle.refresh();
          const agent = refreshed?.agent;
          if (agent?.status === "idle") {
            const outputText = await this.extractAssistantOutput(handle, null);
            return { ok: true, outputText, error: null };
          }
          if (agent?.status === "error" || agent?.status === "closed") {
            return {
              ok: false,
              outputText: "",
              error: agent.lastError || `Agent ended with status "${agent.status}"`,
            };
          }
        } catch {
          // continue loop
        }
      }

      return { ok: false, outputText: "", error: "Run aborted" };
    } finally {
      if (params.recordOnStepCard) {
        this.manualDoneWaiters.delete(params.stepIdForTracking);
      }
    }
  }

  private waitForHumanGate(stepId: string, promptInfo: HumanPromptInfo): Promise<HumanDecisionResult> {
    this.snapshot.stepStatus[stepId] = "waiting_human";
    this.snapshot.status = "waiting_human";
    this.snapshot.humanPrompts = {
      ...(this.snapshot.humanPrompts || {}),
      [stepId]: promptInfo,
    };
    this.snapshot.resumable = true;
    this.log(stepId, `Paused at human gate "${promptInfo.gateId || stepId}": ${promptInfo.message}`, "warn");
    this.persistCheckpoint();
    this.emit();

    return new Promise<HumanDecisionResult>((resolve) => {
      if (this.abortController.signal.aborted) {
        resolve({ decision: "reject", comment: "Run aborted" });
        return;
      }
      this.humanWaiters.set(stepId, resolve);
    });
  }

  async start(startStepId?: string, resume = false, checkpoint: RunCheckpoint | null = null): Promise<void> {
    const steps = this.doc.steps || [];
    if (steps.length === 0) {
      this.snapshot.status = "failed";
      this.log(null, "Workflow has no steps to run.", "error");
      this.emit();
      return;
    }

    const stepMap = new Map(steps.map((s) => [s.id, s]));

    let entryStep: WorkflowStep | undefined = startStepId ? stepMap.get(startStepId) : undefined;
    if (!entryStep && resume && checkpoint) {
      if (checkpoint.currentStepId && stepMap.has(checkpoint.currentStepId) && !this.completedSteps.has(checkpoint.currentStepId)) {
        entryStep = stepMap.get(checkpoint.currentStepId);
      } else {
        entryStep = steps.find((s) => !this.completedSteps.has(s.id));
      }
    }
    if (!entryStep) {
      entryStep =
        steps.find((s) =>
          s.trigger?.type && ["manual", "schedule", "webhook"].includes(s.trigger.type),
        ) ?? steps[0];
    }

    const rawArtifactRoot = this.doc.workspace?.artifactRoot || ".wf/artifacts/${{ run.id }}";
    const baseExtraCtx: EngineExtraCtx = {
      run: { id: this.runId },
      workspace: { dir: this.workingDir, artifactRoot: rawArtifactRoot },
      trigger: { payload: {} },
      doc: this.doc as unknown as EngineWorkflowDoc,
      steps: {},
      listMatches,
      listCommits: async (producerId) => {
        if (producerId && Array.isArray(baseExtraCtx.steps?.[producerId]?.commits)) {
          return baseExtraCtx.steps![producerId].commits as unknown[];
        }
        return [];
      },
    };
    baseExtraCtx.workspace = {
      dir: this.workingDir,
      artifactRoot: substituteVars(rawArtifactRoot, this.snapshot.varValues, baseExtraCtx),
    };

    this.log(
      null,
      `${resume ? "Resuming" : "Starting"} "${this.doc.metadata?.name || this.snapshot.workflowId}" in ${this.mode} mode from step "${entryStep.id}"`,
      "info",
    );
    this.persistCheckpoint();

    try {
      const result = await this.runChain(
        this.doc,
        stepMap,
        entryStep.id,
        this.workingDir,
        this.baseDir,
        baseExtraCtx,
        0,
        true,
      );

      if (this.abortController.signal.aborted) {
        this.snapshot.status = "aborted";
        this.snapshot.resumable = true;
      } else if (result.status === "terminal") {
        const term = result.terminal || "END";
        if (term === "END") {
          this.snapshot.status = "completed";
          this.snapshot.resumable = false;
          this.log(null, "Workflow completed cleanly (END).", "success");
        } else if (term === "HUMAN_ESCALATION") {
          this.snapshot.status = "failed";
          this.snapshot.resumable = true;
          this.log(
            null,
            `Workflow escalated to human: ${result.error || "Retry budget exhausted"}`,
            "warn",
          );
        } else {
          this.snapshot.status = "failed";
          this.snapshot.resumable = true;
          this.log(null, `Workflow ended with ${term}: ${result.error || "Step failed"}`, "error");
        }
      } else {
        this.snapshot.status = "completed";
        this.snapshot.resumable = false;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.snapshot.status = this.abortController.signal.aborted ? "aborted" : "failed";
      this.snapshot.resumable = true;
      this.log(null, `Workflow execution error: ${message}`, "error");
    } finally {
      this.persistCheckpoint();
      this.emit();
    }
  }

  private clearDownstreamStepState(steps: WorkflowStep[], targetId: string, trackOnSnapshot: boolean): void {
    if (!targetId || TERMINAL_STATES.has(targetId)) return;
    const downstream = collectDownstreamSteps(
      steps as unknown as EngineWorkflowStep[],
      targetId,
    );
    for (const dsId of downstream) {
      this.completedSteps.delete(dsId);
      this.startedSteps.delete(dsId);
      if (trackOnSnapshot && dsId in this.snapshot.stepStatus) {
        this.snapshot.stepStatus[dsId] = "idle";
      }
    }
  }

  private async executeSubWorkflow(
    subPath: string,
    subVars: Record<string, string>,
    depth: number,
  ): Promise<{ ok: boolean; error?: string }> {
    if (depth > MAX_SUBWORKFLOW_DEPTH) {
      return {
        ok: false,
        error: `Maximum sub-workflow recursion depth (${MAX_SUBWORKFLOW_DEPTH}) exceeded`,
      };
    }

    const loaded = loadWorkflowFile(subPath);
    const subDoc = loaded.doc;
    if (!subDoc.steps || subDoc.steps.length === 0) {
      return { ok: false, error: `Sub-workflow "${subPath}" has no steps.` };
    }

    const subStepMap = new Map(subDoc.steps.map((s) => [s.id, s]));
    const subEntry =
      subDoc.steps.find((s) =>
        s.trigger?.type && ["manual", "schedule", "webhook"].includes(s.trigger.type),
      ) ?? subDoc.steps[0];

    const subExtraCtx: EngineExtraCtx = {
      run: { id: this.runId },
      workspace: {
        dir: this.workingDir,
        artifactRoot: substituteVars(
          subDoc.workspace?.artifactRoot || ".wf/artifacts/${{ run.id }}",
          subVars,
          { run: { id: this.runId } },
        ),
      },
      trigger: { payload: {} },
      doc: subDoc as unknown as EngineWorkflowDoc,
      steps: {},
      listMatches,
      listCommits: async (producerId) => {
        if (producerId && Array.isArray(subExtraCtx.steps?.[producerId]?.commits)) {
          return subExtraCtx.steps![producerId].commits as unknown[];
        }
        return [];
      },
    };

    // Temporarily overlay subVars onto varValues for sub-workflow run
    const prevVars = this.snapshot.varValues;
    this.snapshot.varValues = { ...prevVars, ...subVars };
    try {
      const res = await this.runChain(
        subDoc,
        subStepMap,
        subEntry.id,
        this.workingDir,
        path.dirname(subPath),
        subExtraCtx,
        depth,
        false,
      );
      if (res.status === "terminal" && res.terminal !== "END") {
        return { ok: false, error: res.error || `Sub-workflow ended with ${res.terminal}` };
      }
      return { ok: true };
    } finally {
      this.snapshot.varValues = prevVars;
    }
  }

  private async executeSingleStep(
    doc: WorkflowDoc,
    stepMap: Map<string, WorkflowStep>,
    step: WorkflowStep,
    cwd: string,
    baseDir: string,
    extraCtx: EngineExtraCtx,
    depth: number,
    trackOnSnapshot: boolean,
  ): Promise<SingleStepResult> {
    if (this.abortController.signal.aborted) {
      return { outcome: "terminal", terminal: "ABORT", error: "Run stopped by user" };
    }

    this.totalStepsExecuted += 1;
    if (this.totalStepsExecuted > MAX_STEPS_PER_RUN) {
      return {
        outcome: "terminal",
        terminal: "ABORT",
        error: `Workflow max steps (${MAX_STEPS_PER_RUN}) exceeded`,
      };
    }

    const prevCount = this.stepRunCounts.get(step.id) || 0;
    const nextCount = prevCount + 1;
    this.stepRunCounts.set(step.id, nextCount);

    if (step.bounds?.max && nextCount > step.bounds.max) {
      const msg = `Step "${step.id}" exceeded bounds.max (${step.bounds.max})`;
      this.log(step.id, msg, "error");
      if (trackOnSnapshot) this.snapshot.stepStatus[step.id] = "failed";
      return { outcome: "terminal", terminal: "ABORT", error: msg };
    }

    const retryState = this.pendingRetries.get(step.id) || null;
    if (retryState) this.pendingRetries.delete(step.id);

    const effectiveStep: WorkflowStep = retryState?.escalatedExecutor
      ? { ...step, executor: retryState.escalatedExecutor }
      : step;

    const timeoutSec = Math.max(1, Number(effectiveStep.executor?.budget?.timeoutSec) || 300);
    this.startedSteps.add(step.id);
    if (trackOnSnapshot) {
      this.currentStepId = step.id;
      this.snapshot.stepStatus[step.id] = "running";
      this.persistCheckpoint();
      this.emit();
    }

    const varValues = this.snapshot.varValues;
    const engineStep = effectiveStep as unknown as EngineWorkflowStep;
    const engineDoc = doc as unknown as EngineWorkflowDoc;

    // Pre-step artifact check (with wildcard listMatches)
    const preCheck = await checkStepArtifacts(
      engineStep,
      cwd,
      varValues,
      readFileAsync,
      extraCtx,
    );
    if (preCheck.missingInputs.length > 0) {
      this.log(
        step.id,
        `Pre-check: ${preCheck.missingInputs.length} required input(s) missing (${preCheck.missingInputs.map((i) => i.name).join(", ")})`,
        this.mode === "dry-run" ? "info" : "warn",
      );
    }

    const beforeSha = await getGitHeadSha(cwd, this.abortController.signal);
    let stepOk = true;
    let failureReason = "";

    // 1. Sub-workflow (`uses` / `with`)
    if (effectiveStep.uses) {
      const resolvedUses = substituteVars(effectiveStep.uses, varValues, extraCtx);
      const subPath = resolveSubWorkflowPath(resolvedUses, { baseDir, cwd });
      if (!subPath) {
        stepOk = false;
        failureReason = `Sub-workflow not found: ${resolvedUses}`;
        this.log(step.id, failureReason, "error");
      } else {
        const subVars: Record<string, string> = { ...varValues };
        if (effectiveStep.with) {
          for (const [k, v] of Object.entries(effectiveStep.with)) {
            subVars[k] = substituteVars(String(v), varValues, extraCtx);
          }
        }
        this.log(step.id, `Invoking sub-workflow "${resolvedUses}" (depth ${depth + 1})`, "info");
        const subRes = await this.executeSubWorkflow(subPath, subVars, depth + 1);
        if (!subRes.ok) {
          stepOk = false;
          failureReason = subRes.error || `Sub-workflow "${resolvedUses}" failed`;
          this.log(step.id, failureReason, "error");
        }
      }
    } else if (effectiveStep.execution?.mode === "for_each") {
      // 2. `for_each` parallel fan-out honoring `items`, `item_key`, `dependency_field`, `max_concurrency`
      const maxConcurrency = Math.max(1, Number(effectiveStep.execution.max_concurrency) || 3);
      let items = [] as Awaited<ReturnType<typeof parseForEachItems>>;
      try {
        items = await parseForEachItems(
          engineStep,
          engineDoc,
          cwd,
          varValues,
          readFileAsync,
          extraCtx,
        );
      } catch (err) {
        this.log(
          step.id,
          `for_each item parsing warning: ${err instanceof Error ? err.message : String(err)}`,
          "warn",
        );
      }

      if (items.length === 0) {
        this.log(
          step.id,
          this.mode === "dry-run"
            ? `[Dry-run] for_each "${effectiveStep.execution.items || ""}" simulated (0 items on disk yet, max_concurrency=${maxConcurrency}).`
            : `for_each "${effectiveStep.execution.items || ""}" yielded 0 items.`,
          this.mode === "dry-run" ? "info" : "warn",
        );
      } else {
        this.log(
          step.id,
          `for_each fan-out: ${items.length} item(s), max_concurrency=${maxConcurrency}${effectiveStep.execution.dependency_field ? `, dependency_field=${effectiveStep.execution.dependency_field}` : ""}`,
          "info",
        );
        const fanRes = await runWithConcurrencyAndDeps(items, {
          maxConcurrency,
          isAborted: () => this.abortController.signal.aborted,
          runItem: async (item, index, total) => {
            const itemPrompt = buildStepPrompt(engineStep, engineDoc, varValues, {
              cwd,
              retryContext: retryState?.retryContext || null,
              injectedFiles: retryState?.injectedFiles || [],
              extraCtx,
              forEachItem: {
                id: item.id,
                label: item.label,
                raw: item.raw,
                index,
                total,
              },
            });
            if (this.mode === "dry-run") {
              await sleep(150, this.abortController.signal);
              this.log(
                step.id,
                `[Dry-run] Item ${index + 1}/${total} (${item.label || item.id}) simulated.`,
                "info",
              );
              return { ok: true };
            }
            const res = await this.runLivePaseoAgent({
              step: effectiveStep,
              stepIdForTracking: step.id,
              title: `${effectiveStep.name || step.id} [${item.label || item.id}]`,
              prompt: itemPrompt,
              timeoutSec,
              recordOnStepCard: trackOnSnapshot && index === 0,
            });
            if (!res.ok) {
              throw new Error(res.error || `Item "${item.id}" failed`);
            }
            return { ok: true };
          },
        });

        if (!fanRes.allPassed) {
          stepOk = false;
          const failedLabels = fanRes.failedItems.map((f) => f.label || f.id).join(", ");
          failureReason = `for_each failed for item(s): ${failedLabels}`;
          this.log(step.id, failureReason, "error");
        }
      }
    } else {
      // 3. Single step execution
      const prompt = buildStepPrompt(engineStep, engineDoc, varValues, {
        cwd,
        retryContext: retryState?.retryContext || null,
        injectedFiles: retryState?.injectedFiles || [],
        extraCtx,
      });

      if (this.mode === "dry-run") {
        await sleep(250, this.abortController.signal);
        this.log(
          step.id,
          `[Dry-run] Simulated step "${effectiveStep.name || step.id}" (inputs present=${preCheck.presentInputs.length}, missing=${preCheck.missingInputs.length})`,
          "info",
        );
      } else {
        const res = await this.runLivePaseoAgent({
          step: effectiveStep,
          stepIdForTracking: step.id,
          title: effectiveStep.name || step.id,
          prompt,
          timeoutSec,
          recordOnStepCard: trackOnSnapshot,
        });
        if (!res.ok) {
          stepOk = false;
          failureReason = res.error || "Agent execution failed";
          this.log(step.id, failureReason, "error");
        }
      }
    }

    if (this.abortController.signal.aborted) {
      return { outcome: "terminal", terminal: "ABORT", error: "Run stopped by user" };
    }

    // 4. Capture git commits since step start & check post-step artifacts + load outputs
    const stepCommits = beforeSha
      ? await getGitCommitsSince(cwd, beforeSha, this.abortController.signal)
      : [];
    const postCheck = await checkStepArtifacts(
      engineStep,
      cwd,
      varValues,
      readFileAsync,
      extraCtx,
    );
    if (this.mode === "live" && postCheck.missingOutputs.length > 0) {
      this.log(
        step.id,
        `Post-check: ${postCheck.missingOutputs.length} expected output(s) missing (${postCheck.missingOutputs.map((o) => o.name).join(", ")})`,
        "warn",
      );
    }

    const outCtx = await loadStepOutputsContext(
      engineStep,
      cwd,
      varValues,
      readFileAsync,
      extraCtx,
    );
    const mergedOutputs: Record<string, unknown> = {
      ...(outCtx.byName || {}),
      ...(outCtx.byStem || {}),
    };
    if (!extraCtx.steps) extraCtx.steps = {};
    extraCtx.steps[step.id] = { outputs: mergedOutputs, commits: stepCommits };

    // 5. Verification gates (deterministic, judge, human)
    const verificationCtx: Record<string, unknown> = {};
    let lastHumanDecision: Record<string, unknown> = {};
    let humanComment = "";

    const gates = normalizeArray(effectiveStep.verification);
    if (stepOk) {
      for (const gate of gates) {
        if (!gate?.type) continue;
        const gateId = gate.id || `${step.id}_${gate.type}`;

        if (gate.type === "deterministic") {
          const cmd = substituteVars(gate.command || "", varValues, extraCtx);
          const expected =
            gate.expectExitCode !== undefined && gate.expectExitCode !== null
              ? Number(gate.expectExitCode)
              : 0;

          if (this.mode === "dry-run") {
            this.log(
              step.id,
              `[Dry-run] Deterministic gate "${gateId}" simulated: $ ${cmd} (expect exit ${expected})`,
              "info",
            );
            verificationCtx[gateId] = {
              exitCode: expected,
              outcome: "pass",
              stdout: "",
              stderr: "",
            };
          } else {
            this.log(step.id, `Running deterministic gate "${gateId}": $ ${cmd}`, "info");
            const res = await runDeterministicCommand(
              cmd,
              cwd,
              Math.min(timeoutSec, 300) * 1000,
              this.abortController.signal,
            );
            const ok = !res.timedOut && res.exitCode === expected;
            verificationCtx[gateId] = {
              exitCode: res.exitCode,
              outcome: ok ? "pass" : "fail",
              stdout: res.stdout,
              stderr: res.stderr,
            };
            if (!ok) {
              stepOk = false;
              failureReason = `Deterministic gate "${gateId}" failed (exit ${res.exitCode}, expected ${expected})`;
              this.log(step.id, failureReason, "error");
              break;
            }
            this.log(step.id, `Deterministic gate "${gateId}" passed (exit ${res.exitCode}).`, "success");
          }
        } else if (gate.type === "judge") {
          const evalCtx = {
            outputs: mergedOutputs,
            steps: extraCtx.steps,
            verification: verificationCtx,
            vars: varValues,
            decision: lastHumanDecision,
            trigger: extraCtx.trigger,
          };

          let ok = true;
          let reason = "";
          const hasOutputs = Object.keys(mergedOutputs).length > 0;

          if (this.mode === "dry-run" && !hasOutputs) {
            this.log(
              step.id,
              `[Dry-run] Judge gate "${gateId}" simulated PASS (${gate.rule || gate.rubric || "criteria"})`,
              "info",
            );
            ok = true;
            reason = "simulated in dry-run";
          } else {
            let exprResult: boolean | null = null;
            if (gate.rule) {
              exprResult = await evaluateCondition(gate.rule, evalCtx);
            }

            if (exprResult !== null && exprResult !== undefined) {
              ok = Boolean(exprResult);
              reason = ok ? `rule matched: ${gate.rule}` : `rule evaluated false: ${gate.rule}`;
              this.log(
                step.id,
                `Judge gate "${gateId}" rule check -> ${ok ? "PASS" : "FAIL"} (${gate.rule})`,
                ok ? "success" : "warn",
              );
            } else if (gate.rubric || gate.rule) {
              if (this.mode === "dry-run") {
                ok = true;
                reason = "rubric simulated in dry-run";
              } else {
                const outputsSummary = Object.entries(outCtx.byName || {})
                  .map(
                    ([k, v]) =>
                      `### ${k}\n${typeof v === "string" ? v.slice(0, 2000) : JSON.stringify(v, null, 2).slice(0, 2000)}`,
                  )
                  .join("\n\n");
                const judgePrompt = buildJudgePrompt(
                  gate,
                  engineStep,
                  cwd,
                  varValues,
                  outputsSummary,
                );
                const judgeRun = await this.runLivePaseoAgent({
                  step: effectiveStep,
                  stepIdForTracking: step.id,
                  title: `Judge: ${gateId}`,
                  prompt: judgePrompt,
                  timeoutSec: Math.min(timeoutSec, 180),
                  recordOnStepCard: false,
                });
                if (!judgeRun.ok) {
                  ok = false;
                  reason = judgeRun.error || "Judge agent failed";
                } else {
                  const verdict = parseJudgeVerdict(judgeRun.outputText);
                  ok = verdict.passed;
                  reason = verdict.reason;
                }
                this.log(
                  step.id,
                  `Judge gate "${gateId}" verdict -> ${ok ? "PASS" : "FAIL"}${reason ? ` (${reason})` : ""}`,
                  ok ? "success" : "warn",
                );
              }
            }
          }

          verificationCtx[gateId] = { outcome: ok ? "pass" : "fail", reason };
          if (!ok) {
            stepOk = false;
            failureReason = `Judge gate "${gateId}" failed${reason ? `: ${reason}` : ""}`;
            break;
          }
        } else if (gate.type === "human") {
          const message = substituteVars(
            gate.message || gate.prompt || "Approve this step output?",
            varValues,
            extraCtx,
          );
          const decisionRes = await this.waitForHumanGate(step.id, {
            gateId,
            message,
            show: Array.isArray(gate.show) ? gate.show : undefined,
          });
          if (this.abortController.signal.aborted) {
            return { outcome: "terminal", terminal: "ABORT", error: "Run stopped by user" };
          }
          const decName = decisionRes.decision;
          const decDef = gate.decisions?.[decName];
          const outcome = decDef?.outcome || (decName === "reject" ? "fail" : "pass");
          humanComment = decisionRes.comment || "";
          const input = humanComment ? { comment: humanComment } : {};
          lastHumanDecision = { decision: decName, outcome, input };
          verificationCtx[gateId] = { outcome, decision: decName, input };

          if (outcome === "fail") {
            stepOk = false;
            failureReason = humanComment
              ? `Human rejected: ${humanComment}`
              : `Human gate "${gateId}" rejected`;
            break;
          }
        }
      }
    }

    const evalCtx = {
      outputs: mergedOutputs,
      steps: extraCtx.steps,
      verification: verificationCtx,
      vars: varValues,
      decision: lastHumanDecision,
      trigger: extraCtx.trigger,
    };

    if (stepOk) {
      this.completedSteps.add(step.id);
      if (trackOnSnapshot) {
        this.snapshot.stepStatus[step.id] = "passed";
        this.persistCheckpoint();
        this.emit();
      }

      // Reset per_attempt retry counters for this step
      for (const failEdge of normalizeArray(step.transitions?.on_fail)) {
        if (failEdge?.bounds?.scope === "per_attempt") {
          const edgeKey = `${step.id}:${failEdge.id || failEdge.goto}`;
          this.edgeRetryCounts.delete(edgeKey);
        }
      }

      const passSel = await selectPassEdge(engineStep, evalCtx);
      const edge = passSel.edge;
      if (!edge) {
        return { outcome: "terminal", terminal: "END" };
      }
      if (Array.isArray(edge.parallel) && edge.parallel.length > 0) {
        return { outcome: "parallel", targets: edge.parallel, fromStep: step.id };
      }
      if (!edge.goto || TERMINAL_STATES.has(edge.goto)) {
        return { outcome: "terminal", terminal: edge.goto || "END" };
      }
      return { outcome: "goto", target: edge.goto };
    }

    // Step failed -> evaluate on_fail transitions
    if (trackOnSnapshot) {
      this.snapshot.stepStatus[step.id] = "failed";
      this.persistCheckpoint();
      this.emit();
    }

    const failSel = await selectFailEdge(engineStep, evalCtx);
    const failEdge = failSel.edge;
    if (!failEdge || !failEdge.goto) {
      return {
        outcome: "terminal",
        terminal: "ABORT",
        error: failureReason || `Step "${step.id}" failed`,
      };
    }

    const edgeKey = `${step.id}:${failEdge.id || failEdge.goto}`;
    const retryAttempt = (this.edgeRetryCounts.get(edgeKey) || 0) + 1;
    this.edgeRetryCounts.set(edgeKey, retryAttempt);

    const maxRetries = failEdge.bounds?.max ? Number(failEdge.bounds.max) : null;
    if (maxRetries && retryAttempt > maxRetries) {
      const exhTarget = failEdge.onExhausted?.goto || "ABORT";
      this.log(
        step.id,
        `Retry loop "${failEdge.id || failEdge.goto}" exhausted (${maxRetries}) -> ${exhTarget}`,
        "warn",
      );

      if (exhTarget === "HUMAN_ESCALATION") {
        // Pause for human decision on escalation (Approve = retry target once more or Abort)
        const decisionRes = await this.waitForHumanGate(step.id, {
          gateId: "human_escalation",
          message: `Retry loop "${failEdge.id || failEdge.goto}" exhausted (${maxRetries} attempts). Approve to retry "${failEdge.goto}" once more, or Reject to halt.`,
        });
        if (this.abortController.signal.aborted) {
          return { outcome: "terminal", terminal: "ABORT", error: "Run stopped by user" };
        }
        if (decisionRes.decision === "approve" && !TERMINAL_STATES.has(failEdge.goto)) {
          this.edgeRetryCounts.set(edgeKey, maxRetries);
          this.clearDownstreamStepState(doc.steps, failEdge.goto, trackOnSnapshot);
          return { outcome: "goto", target: failEdge.goto };
        }
        return {
          outcome: "terminal",
          terminal: "HUMAN_ESCALATION",
          error: decisionRes.comment || `Retry loop exhausted (${maxRetries})`,
        };
      }

      if (TERMINAL_STATES.has(exhTarget)) {
        return {
          outcome: "terminal",
          terminal: exhTarget,
          error: `Retry loop "${failEdge.id || failEdge.goto}" exhausted (${maxRetries})`,
        };
      }

      this.clearDownstreamStepState(doc.steps, exhTarget, trackOnSnapshot);
      return { outcome: "goto", target: exhTarget };
    }

    // Resolve escalation (`model` + `effort: "+1"`) using live provider efforts if available
    const targetStep = stepMap.get(failEdge.goto);
    let escalatedExecutor: WorkflowStep["executor"] | null = null;
    if (targetStep && failEdge.escalate) {
      let efforts: string[] | undefined;
      try {
        const providers = await this.ensureProviders();
        const sel = resolveProviderSelection(targetStep, this.selectedProvider, providers);
        if (sel.efforts.length > 0) efforts = sel.efforts;
      } catch {
        // fallback to live-engine default effort ladder
      }
      escalatedExecutor = resolveEscalatedExecutor(
        targetStep as unknown as EngineWorkflowStep,
        failEdge,
        efforts ? { efforts } : {},
      ) as WorkflowStep["executor"];

      if (trackOnSnapshot && escalatedExecutor) {
        this.snapshot.stepEscalation[targetStep.id] = {
          model: escalatedExecutor.model,
          effort: escalatedExecutor.effort,
          attempt: retryAttempt,
        };
      }
    }

    let injected = { lines: [] as string[], injectedFiles: [] as InjectedFileEntry[] };
    if (failEdge.inject) {
      injected = await resolveInjectPayload(failEdge, {
        step: engineStep,
        cwd,
        varValues,
        readFile: readFileAsync,
        verificationResults: verificationCtx,
        humanComment,
        extraCtx,
      });
    }

    this.log(
      step.id,
      `Retrying ${step.id} -> ${failEdge.goto} (attempt ${retryAttempt}${maxRetries ? `/${maxRetries}` : ""})`,
      "warn",
    );

    if (targetStep) {
      this.pendingRetries.set(targetStep.id, {
        retryContext: {
          attempt: retryAttempt,
          max: maxRetries ?? undefined,
          fromStep: step.id,
          reason: failureReason,
          humanComment,
          inject: injected.lines,
        },
        escalatedExecutor,
        injectedFiles: injected.injectedFiles,
      });
    }

    if (TERMINAL_STATES.has(failEdge.goto)) {
      return { outcome: "terminal", terminal: failEdge.goto, error: failureReason };
    }

    // Rollback downstream step statuses & completion flags
    this.clearDownstreamStepState(doc.steps, failEdge.goto, trackOnSnapshot);
    if (trackOnSnapshot) {
      this.persistCheckpoint();
      this.emit();
    }
    return { outcome: "goto", target: failEdge.goto };
  }

  private async runChain(
    doc: WorkflowDoc,
    stepMap: Map<string, WorkflowStep>,
    startId: string,
    cwd: string,
    baseDir: string,
    extraCtx: EngineExtraCtx,
    depth: number,
    trackOnSnapshot: boolean,
    opts: { stopAtJoins?: Set<string> | null; anyJoinFired?: Set<string> | null } = {},
  ): Promise<RunChainResult> {
    let currentId: string | null = startId;
    let stopAtJoins = opts.stopAtJoins || null;
    const anyJoinFired = opts.anyJoinFired || null;

    while (currentId) {
      if (this.abortController.signal.aborted) {
        return { status: "terminal", terminal: "ABORT", error: "Run stopped by user" };
      }

      if (TERMINAL_STATES.has(currentId)) {
        return { status: "terminal", terminal: currentId };
      }

      if (stopAtJoins && stopAtJoins.has(currentId)) {
        const joinStep = stepMap.get(currentId);
        const joinMode = joinStep?.trigger?.join || "all";
        if (joinMode === "any") {
          if (anyJoinFired?.has(currentId)) {
            return { status: "joined_skip", joinId: currentId };
          }
          anyJoinFired?.add(currentId);
          this.log(currentId, `Parallel join (any) triggered at "${currentId}".`, "info");
          stopAtJoins = null;
        } else {
          return { status: "joined_wait", joinId: currentId };
        }
      }

      const step = stepMap.get(currentId);
      if (!step) {
        return {
          status: "terminal",
          terminal: "ABORT",
          error: `Target step not found: ${currentId}`,
        };
      }

      const res = await this.executeSingleStep(
        doc,
        stepMap,
        step,
        cwd,
        baseDir,
        extraCtx,
        depth,
        trackOnSnapshot,
      );

      if (res.outcome === "terminal") {
        return { status: "terminal", terminal: res.terminal, error: res.error };
      }
      if (res.outcome === "goto") {
        currentId = res.target;
        continue;
      }
      if (res.outcome === "parallel") {
        const targets = res.targets;
        this.log(step.id, `Forking parallel branches: ${targets.join(", ")}`, "info");

        const joinNodes = findForkJoinNodes(targets, doc.steps);
        const localAnyFired = new Set<string>();

        const branchResults = await Promise.all(
          targets.map((targetId) =>
            this.runChain(doc, stepMap, targetId, cwd, baseDir, extraCtx, depth, trackOnSnapshot, {
              stopAtJoins: joinNodes.size > 0 ? joinNodes : null,
              anyJoinFired: localAnyFired,
            }),
          ),
        );

        const failed = branchResults.find(
          (r) => r.status === "terminal" && r.terminal !== "END",
        );
        if (failed) return failed;

        const waitedJoins = branchResults
          .filter((r): r is { status: "joined_wait"; joinId: string } => r.status === "joined_wait")
          .map((r) => r.joinId);

        if (waitedJoins.length > 0) {
          const nextJoinId = waitedJoins[0];
          this.log(nextJoinId, `Parallel join (all) converged at "${nextJoinId}".`, "info");
          currentId = nextJoinId;
          continue;
        }

        return { status: "terminal", terminal: "END" };
      }
    }

    return { status: "terminal", terminal: "END" };
  }
}

// ---------------------------------------------------------------------------
// Workspace Run Manager & Cron Scheduler
// ---------------------------------------------------------------------------

interface SubscriberEntry {
  push: (snapshot: RunSnapshot) => Promise<void>;
  signal: AbortSignal;
}

export class WorkflowRunnerManager {
  private readonly controllers = new Map<string, WorkspaceRunController>();
  private readonly lastSnapshots = new Map<string, RunSnapshot>();
  private readonly subscribers = new Map<string, Set<SubscriberEntry>>();
  private readonly trackedWorkspaces = new Map<string, { workspaceId?: string; cwd: string; paseo?: PaseoApi }>();
  private readonly cronFiredBuckets = new Map<string, number>();
  private cronTimer: ReturnType<typeof setInterval> | null = null;

  trackWorkspace(workspaceKey: string, cwd: string, workspaceId?: string, paseo?: PaseoApi): void {
    const existing = this.trackedWorkspaces.get(workspaceKey);
    this.trackedWorkspaces.set(workspaceKey, {
      workspaceId: workspaceId ?? existing?.workspaceId,
      cwd: path.resolve(cwd),
      paseo: paseo ?? existing?.paseo,
    });
  }

  getSnapshot(workspaceKey: string): RunSnapshot | null {
    const ctrl = this.controllers.get(workspaceKey);
    if (ctrl) return ctrl.getSnapshot();
    return this.lastSnapshots.get(workspaceKey) ?? null;
  }

  subscribe(
    workspaceKey: string,
    push: (snapshot: RunSnapshot) => Promise<void>,
    signal: AbortSignal,
  ): void {
    if (signal.aborted) return;
    let set = this.subscribers.get(workspaceKey);
    if (!set) {
      set = new Set();
      this.subscribers.set(workspaceKey, set);
    }
    const entry: SubscriberEntry = { push, signal };
    set.add(entry);

    const cleanup = () => {
      const current = this.subscribers.get(workspaceKey);
      if (current) {
        current.delete(entry);
        if (current.size === 0) this.subscribers.delete(workspaceKey);
      }
    };
    signal.addEventListener("abort", cleanup, { once: true });

    const existing = this.getSnapshot(workspaceKey);
    if (existing) {
      void push(existing).catch(() => {});
    }
  }

  private broadcast(workspaceKey: string, snapshot: RunSnapshot): void {
    this.lastSnapshots.set(workspaceKey, snapshot);
    const set = this.subscribers.get(workspaceKey);
    if (!set || set.size === 0) return;
    for (const entry of Array.from(set)) {
      if (entry.signal.aborted) {
        set.delete(entry);
        continue;
      }
      void entry.push(snapshot).catch(() => {});
    }
  }

  startRun(params: StartRunParams): { runId: string; snapshot: RunSnapshot } {
    this.trackWorkspace(params.workspaceKey, params.cwd, params.workspaceId, params.paseo);

    const prev = this.controllers.get(params.workspaceKey);
    if (prev && prev.isRunning()) {
      prev.stop();
    }

    const checkpoint = params.resume ? loadCheckpoint(params.cwd) : null;
    const ctrl = new WorkspaceRunController(params, checkpoint, (snap) => {
      this.broadcast(params.workspaceKey, snap);
    });
    this.controllers.set(params.workspaceKey, ctrl);

    const initialSnapshot = ctrl.getSnapshot();
    this.broadcast(params.workspaceKey, initialSnapshot);

    // Run asynchronously; live updates stream to workflow.events subscribers
    void ctrl.start(params.startStepId, Boolean(params.resume), checkpoint);

    return {
      runId: ctrl.runId,
      snapshot: initialSnapshot,
    };
  }

  stopRun(workspaceKey: string, runId?: string): boolean {
    const ctrl = this.controllers.get(workspaceKey);
    if (!ctrl) return false;
    if (runId && ctrl.runId !== runId) return false;
    ctrl.stop();
    return true;
  }

  markStepDone(workspaceKey: string, stepId: string, outcome: "passed" | "failed"): boolean {
    const ctrl = this.controllers.get(workspaceKey);
    if (!ctrl) return false;
    return ctrl.markStepDone(stepId, outcome);
  }

  submitHumanDecision(
    workspaceKey: string,
    stepId: string,
    decision: "approve" | "reject",
    comment?: string,
  ): boolean {
    const ctrl = this.controllers.get(workspaceKey);
    if (!ctrl) return false;
    return ctrl.submitHumanDecision(stepId, decision, comment);
  }

  startCronScheduler(tickMs = 20_000): void {
    if (this.cronTimer) return;
    this.cronTimer = setInterval(() => {
      this.tickCronScheduler();
    }, tickMs);
    const unrefFn = (this.cronTimer as unknown as { unref?: () => void } | null)?.unref;
    if (typeof unrefFn === "function") {
      unrefFn.call(this.cronTimer);
    }
  }

  private tickCronScheduler(): void {
    const now = new Date();
    const minuteBucket = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-${String(now.getUTCDate()).padStart(2, "0")} ${String(now.getUTCHours()).padStart(2, "0")}:${String(now.getUTCMinutes()).padStart(2, "0")}`;

    // Prune dedup buckets older than 10 minutes
    const cutoff = Date.now() - 10 * 60_000;
    for (const [k, ts] of this.cronFiredBuckets.entries()) {
      if (ts < cutoff) this.cronFiredBuckets.delete(k);
    }

    for (const [workspaceKey, ws] of this.trackedWorkspaces.entries()) {
      if (!ws.paseo) continue;
      const existing = this.controllers.get(workspaceKey);
      if (existing && existing.isRunning()) continue;

      const { schedules } = discoverTriggers(ws.cwd);
      for (const sched of schedules) {
        if (!matchesCron(sched.cron, now, sched.timezone ?? null)) continue;
        const dedupKey = `${workspaceKey}:${sched.workflowId}:${sched.stepId}:${minuteBucket}`;
        if (this.cronFiredBuckets.has(dedupKey)) continue;
        this.cronFiredBuckets.set(dedupKey, Date.now());

        try {
          const loaded = loadWorkflowFile(sched.filePath);
          this.startRun({
            paseo: ws.paseo,
            workspaceKey,
            workspaceId: ws.workspaceId,
            cwd: ws.cwd,
            filePath: sched.filePath,
            doc: loaded.doc,
            mode: "live",
            startStepId: sched.stepId,
          });
        } catch {
          // ignore broken scheduled yaml
        }
      }
    }
  }

  async dispose(): Promise<void> {
    if (this.cronTimer) {
      clearInterval(this.cronTimer);
      this.cronTimer = null;
    }
    for (const ctrl of this.controllers.values()) {
      if (ctrl.isRunning()) ctrl.stop();
    }
    this.controllers.clear();
    this.subscribers.clear();
    this.trackedWorkspaces.clear();
  }
}
