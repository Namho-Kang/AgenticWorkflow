/// <reference types="node" />
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import {
  spawnProcess,
  terminateProcess,
  type PluginHandlerContext,
} from "@getpaseo/plugin/server";
import type {
  ProviderSummary,
  RunLogEntry,
  RunLogLevel,
  RunMode,
  RunSnapshot,
  WorkflowDoc,
  WorkflowStep,
  WorkspaceLists,
} from "../shared/contracts";

type PaseoApi = PluginHandlerContext["paseo"];
type PaseoAgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
type PaseoAgentMetadata = NonNullable<Parameters<PaseoApi["agents"]["create"]>[0]["metadata"]>;

interface ProviderModelOption {
  id: string;
  isDefault?: boolean;
  isSelectable?: boolean;
  thinkingOptions?: Array<{ id: string }>;
}

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ActiveAgentCall {
  callId: string;
  handle?: PaseoAgentHandle;
  cancelled: boolean;
  sawTurnCompleted: boolean;
  turnCanceledReason: string | null;
  turnFailedError: string | null;
  manualDone?: { outcome: "passed" | "failed" };
  wake?: () => void;
}

interface EnvScanResponse {
  workspaceLists?: WorkspaceLists;
  runtimes?: Record<string, { agents?: string[]; models?: string[] }>;
  localKiro?: {
    installed?: boolean;
    bin?: string | null;
    models?: string[];
    defaultModel?: string | null;
  };
}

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
      // fall through
    }
  }
  return process.cwd();
}

export function resolveAwfBinary(): string {
  const envBin = process.env.AWF_BIN;
  if (envBin && fs.existsSync(envBin)) return envBin;
  const exe = process.platform === "win32" ? "awf.exe" : "awf";
  const candidates = [
    path.join(os.homedir(), ".local", "bin", exe),
    path.resolve(__dirname, "../../rust/target/release", exe),
    path.resolve(__dirname, "../../../rust/target/release", exe),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return exe;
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

function normalizeLogLevel(raw: unknown): RunLogLevel {
  const s = String(raw || "info").toLowerCase();
  if (s === "ok" || s === "success") return "success";
  if (s === "warn" || s === "warning") return "warn";
  if (s === "error" || s === "err") return "error";
  return "info";
}

function normalizeSnapshot(raw: Record<string, unknown>): RunSnapshot {
  const rawLogs = Array.isArray(raw.logs) ? raw.logs : [];
  const logs: RunLogEntry[] = rawLogs.map((item) => {
    const rec = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    return {
      ts: String(rec.ts || new Date().toISOString()),
      stepId: typeof rec.stepId === "string" ? rec.stepId : null,
      msg: String(rec.msg ?? rec.message ?? ""),
      level: normalizeLogLevel(rec.level),
    };
  });
  return {
    ...(raw as unknown as RunSnapshot),
    logs,
  };
}

function hasMaterialStateChange(prev: RunSnapshot | undefined, next: RunSnapshot): boolean {
  if (!prev) return true;
  if (prev.runId !== next.runId) return true;
  if (prev.status !== next.status) return true;
  if (prev.resumable !== next.resumable) return true;
  if (prev.selectedProvider !== next.selectedProvider) return true;
  if (JSON.stringify(prev.stepStatus) !== JSON.stringify(next.stepStatus)) return true;
  if (JSON.stringify(prev.stepAgents) !== JSON.stringify(next.stepAgents)) return true;
  if (JSON.stringify(prev.stepEscalation) !== JSON.stringify(next.stepEscalation)) return true;
  if (JSON.stringify(prev.humanPrompts || {}) !== JSON.stringify(next.humanPrompts || {})) {
    return true;
  }
  return false;
}

function matchProviderByRequest(
  requestedRaw: string | null | undefined,
  providers: ProviderSummary[],
): ProviderSummary | undefined {
  const req = String(requestedRaw || "").trim().toLowerCase();
  if (!req || req === "orchestrator" || req === "auto" || req === "default") return undefined;
  return (
    providers.find((p) => p.id.toLowerCase() === req || p.name.toLowerCase() === req) ??
    providers.find((p) => {
      const idLow = p.id.toLowerCase();
      return (
        (req === "claude-code" || req === "claude") && idLow.includes("claude")
      ) || ((req === "antigravity" || req === "gemini" || req === "agy") && (idLow.includes("gemini") || idLow.includes("antigravity")))
        || (req === "codex" && idLow.includes("codex"))
        || (req === "opencode" && idLow.includes("opencode"))
        || (req === "kiro" && idLow.includes("kiro"))
        || (req === "hermes" && idLow.includes("hermes"));
    })
  );
}

export function buildProviderCatalogPayload(providers: ProviderSummary[]): Record<string, unknown> {
  const runtimes: Record<string, Record<string, unknown>> = {};
  for (const p of providers) {
    runtimes[p.id] = {
      id: p.id,
      name: p.name,
      detected: p.available,
      available: p.available,
      binary: p.available ? p.id : null,
      models: p.models,
      efforts: p.efforts,
      agents: p.agents || [],
      defaultModel: p.defaultModel ?? null,
    };
  }
  const defRt = providers.find((p) => p.available)?.id ?? providers[0]?.id ?? "claude-code";
  return {
    defaultRuntime: defRt,
    runtimes,
    providers,
  };
}

function sleepAbortable(ms: number): { promise: Promise<void>; wake: () => void } {
  let wakeFn: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    const timer = setTimeout(() => resolve(), ms);
    wakeFn = () => {
      clearTimeout(timer);
      resolve();
    };
  });
  return { promise, wake: wakeFn };
}

export class AwfBridgeManager {
  private child: ChildProcess | null = null;
  private disposed = false;
  private rpcSeq = 1;
  private readonly pending = new Map<string, PendingRpc>();
  private readonly paseoByWorkspace = new Map<string, PaseoApi>();
  private fallbackPaseo: PaseoApi | null = null;
  private readonly snapshots = new Map<string, RunSnapshot>();
  private readonly emittedSnapshots = new Map<string, RunSnapshot>();
  private readonly flushTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly subscribers = new Map<string, Set<(snap: RunSnapshot) => void>>();
  private readonly activeAgentCalls = new Map<string, ActiveAgentCall>();
  private webhookBaseUrl: string | null = null;
  private lineBuf = "";

  trackPaseo(workspaceKey: string, paseo: PaseoApi): void {
    if (!paseo) return;
    this.fallbackPaseo = paseo;
    if (workspaceKey) this.paseoByWorkspace.set(workspaceKey, paseo);
  }

  private getPaseo(workspaceKey?: string): PaseoApi | null {
    if (workspaceKey && this.paseoByWorkspace.has(workspaceKey)) {
      return this.paseoByWorkspace.get(workspaceKey) || null;
    }
    return this.fallbackPaseo;
  }

  getWebhookBaseUrl(): string | null {
    return this.webhookBaseUrl;
  }

  getSnapshot(workspaceKey: string): RunSnapshot | null {
    return this.snapshots.get(workspaceKey) ?? null;
  }

  subscribe(
    workspaceKey: string,
    push: (snapshot: RunSnapshot) => void,
    signal: AbortSignal,
  ): void {
    let set = this.subscribers.get(workspaceKey);
    if (!set) {
      set = new Set();
      this.subscribers.set(workspaceKey, set);
    }
    set.add(push);

    const existing = this.snapshots.get(workspaceKey);
    if (existing) {
      push(existing);
    } else {
      void this.call<{ snapshot: RunSnapshot | null }>("run.state", { workspaceKey })
        .then((res) => {
          if (res?.snapshot && !signal.aborted) {
            const norm = normalizeSnapshot(res.snapshot as unknown as Record<string, unknown>);
            this.snapshots.set(workspaceKey, norm);
            push(norm);
          }
        })
        .catch(() => undefined);
    }

    signal.addEventListener(
      "abort",
      () => {
        const s = this.subscribers.get(workspaceKey);
        if (s) {
          s.delete(push);
          if (s.size === 0) this.subscribers.delete(workspaceKey);
        }
      },
      { once: true },
    );
  }

  private deliverSnapshotNow(workspaceKey: string, snap: RunSnapshot): void {
    const timer = this.flushTimers.get(workspaceKey);
    if (timer) {
      clearTimeout(timer);
      this.flushTimers.delete(workspaceKey);
    }
    this.emittedSnapshots.set(workspaceKey, snap);
    const subs = this.subscribers.get(workspaceKey);
    if (!subs) return;
    for (const fn of subs) {
      try {
        fn(snap);
      } catch {
        // ignore subscriber errors
      }
    }
  }

  private handleSnapshotNotification(workspaceKey: string, rawSnap: Record<string, unknown>): void {
    const snap = normalizeSnapshot(rawSnap);
    const prev = this.emittedSnapshots.get(workspaceKey);
    this.snapshots.set(workspaceKey, snap);

    if (hasMaterialStateChange(prev, snap)) {
      this.deliverSnapshotNow(workspaceKey, snap);
      return;
    }

    if (!this.flushTimers.has(workspaceKey)) {
      const timer = setTimeout(() => {
        this.flushTimers.delete(workspaceKey);
        const latest = this.snapshots.get(workspaceKey);
        if (latest) this.deliverSnapshotNow(workspaceKey, latest);
      }, 75);
      this.flushTimers.set(workspaceKey, timer);
    }
  }

  private ensureStarted(): ChildProcess {
    if (this.disposed) {
      throw new Error("AwfBridgeManager has been disposed");
    }
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child;
    }

    const bin = resolveAwfBinary();
    const child = spawnProcess(bin, ["bridge", "--stdio"], {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });
    this.child = child;
    this.lineBuf = "";

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      this.lineBuf += chunk;
      let idx = this.lineBuf.indexOf("\n");
      while (idx >= 0) {
        const line = this.lineBuf.slice(0, idx).trim();
        this.lineBuf = this.lineBuf.slice(idx + 1);
        if (line) this.handleStdoutLine(line);
        idx = this.lineBuf.indexOf("\n");
      }
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", () => {
      // ignore noisy stderr lines from spawned CLIs
    });

    child.on("exit", (code) => {
      if (this.child === child) {
        this.child = null;
      }
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`awf bridge exited (code=${code ?? "null"}) before answering ${entry.method}`));
        this.pending.delete(id);
      }
    });

    child.on("error", (err) => {
      if (this.child === child) {
        this.child = null;
      }
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(err instanceof Error ? err : new Error(String(err)));
        this.pending.delete(id);
      }
    });

    return child;
  }

  private writeFrame(msg: Record<string, unknown>): void {
    const child = this.ensureStarted();
    if (!child.stdin || !child.stdin.writable) {
      throw new Error("awf bridge stdin is not writable");
    }
    child.stdin.write(`${JSON.stringify(msg)}\n`, "utf8");
  }

  private notify(method: string, params: Record<string, unknown>): void {
    try {
      this.writeFrame({ jsonrpc: "2.0", method, params });
    } catch {
      // ignore if bridge closed
    }
  }

  private reply(id: string | number, result: unknown): void {
    try {
      this.writeFrame({ jsonrpc: "2.0", id, result });
    } catch {
      // ignore if bridge closed
    }
  }

  private replyError(id: string | number, message: string): void {
    try {
      this.writeFrame({ jsonrpc: "2.0", id, error: { code: -32000, message } });
    } catch {
      // ignore if bridge closed
    }
  }

  async call<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 30_000,
  ): Promise<T> {
    const id = `rpc_${this.rpcSeq++}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`awf bridge timeout (${timeoutMs}ms) on ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      try {
        this.writeFrame({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private handleStdoutLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    // Response to our outbound RPC call
    if (
      msg.id !== undefined &&
      msg.method === undefined &&
      (Object.prototype.hasOwnProperty.call(msg, "result") ||
        Object.prototype.hasOwnProperty.call(msg, "error"))
    ) {
      const key = String(msg.id);
      const pending = this.pending.get(key);
      if (!pending) return;
      this.pending.delete(key);
      clearTimeout(pending.timer);
      const errObj = msg.error as { message?: string } | undefined;
      if (errObj) {
        pending.reject(new Error(errObj.message || `Bridge RPC ${pending.method} failed`));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    const method = typeof msg.method === "string" ? msg.method : "";
    const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<string, unknown>;

    // Notification from Rust
    if (msg.id === undefined) {
      if (method === "webhook.ready") {
        if (typeof params.baseUrl === "string") {
          this.webhookBaseUrl = params.baseUrl;
        }
      } else if (method === "run.snapshot") {
        const wsKey = typeof params.workspaceKey === "string" ? params.workspaceKey : "default";
        if (params.snapshot && typeof params.snapshot === "object") {
          this.handleSnapshotNotification(wsKey, params.snapshot as Record<string, unknown>);
        }
      } else if (method === "executor.cancel_call") {
        const callId = typeof params.callId === "string" ? params.callId : "";
        const entry = this.activeAgentCalls.get(callId);
        if (entry) {
          entry.cancelled = true;
          if (entry.handle) {
            void entry.handle.reload().catch(() => undefined);
          }
          entry.wake?.();
        }
      } else if (method === "executor.manual_done") {
        const callId = typeof params.callId === "string" ? params.callId : "";
        const outcome = params.outcome === "failed" ? "failed" : "passed";
        const entry = this.activeAgentCalls.get(callId);
        if (entry) {
          entry.manualDone = { outcome };
          if (entry.handle) {
            void entry.handle.reload().catch(() => undefined);
          }
          entry.wake?.();
        }
      }
      return;
    }

    // Reverse-RPC request from Rust
    const reqId = msg.id as string | number;
    void this.handleReverseRpc(method, params)
      .then((res) => this.reply(reqId, res))
      .catch((err) => this.replyError(reqId, err instanceof Error ? err.message : String(err)));
  }

  private async handleReverseRpc(
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    if (method === "executor.resolve_providers") {
      const wsKey = typeof params.workspaceKey === "string" ? params.workspaceKey : undefined;
      const cwd = typeof params.cwd === "string" ? params.cwd : undefined;
      const paseo = this.getPaseo(wsKey);
      if (!paseo) return { defaultRuntime: "claude-code", runtimes: {}, providers: [] };
      const { providers } = await this.getProvidersAndLists(paseo, cwd);
      return buildProviderCatalogPayload(providers);
    }

    if (method === "executor.run_agent") {
      return this.executePaseoAgent(params);
    }

    throw new Error(`Unsupported reverse RPC method: ${method}`);
  }

  async getProvidersAndLists(
    paseo: PaseoApi,
    cwd?: string,
  ): Promise<{ providers: ProviderSummary[]; workspaceLists?: WorkspaceLists }> {
    const scanPromise = this.call<EnvScanResponse>("env.scan", { cwd }, 12_000).catch(
      () => ({} as EnvScanResponse),
    );

    const paseoEntries: ProviderSummary[] = [];
    try {
      let snap = await paseo.providers.snapshot(cwd ? { cwd } : undefined);
      if (snap.entries.some((e) => e.status === "loading")) {
        try {
          snap = await paseo.providers.waitForReady({
            ...(cwd ? { cwd } : {}),
            timeoutMs: 2500,
          });
        } catch {
          // keep partial snapshot
        }
      }
      for (const entry of snap.entries) {
        const available = Boolean(entry.enabled && entry.status === "ready");
        let rawModels: ProviderModelOption[] = Array.isArray(entry.models) ? entry.models : [];
        if (available && rawModels.length === 0) {
          try {
            const listed = await paseo.providers.listModels(entry.provider, cwd ? { cwd } : undefined);
            if (Array.isArray(listed.models)) rawModels = listed.models;
          } catch {
            // keep empty
          }
        }
        const selectable = rawModels.filter((m) => m && m.id && m.isSelectable !== false);
        const modelIds = selectable.map((m) => m.id);
        const defaultModel = selectable.find((m) => m.isDefault)?.id ?? modelIds[0] ?? null;
        paseoEntries.push({
          id: entry.provider,
          name: entry.label || entry.provider,
          available,
          models: modelIds,
          efforts: extractEffortsFromModels(selectable),
          agents: [],
          defaultModel,
        });
      }
    } catch {
      try {
        const avail = await paseo.providers.listAvailable();
        for (const p of avail.providers) {
          let rawModels: ProviderModelOption[] = [];
          if (p.available) {
            try {
              const listed = await paseo.providers.listModels(p.provider, cwd ? { cwd } : undefined);
              if (Array.isArray(listed.models)) rawModels = listed.models;
            } catch {}
          }
          const selectable = rawModels.filter((m) => m && m.id && m.isSelectable !== false);
          const modelIds = selectable.map((m) => m.id);
          const defaultModel = selectable.find((m) => m.isDefault)?.id ?? modelIds[0] ?? null;
          paseoEntries.push({
            id: p.provider,
            name: p.provider,
            available: p.available,
            models: modelIds,
            efforts: extractEffortsFromModels(selectable),
            agents: [],
            defaultModel,
          });
        }
      } catch {
        // leave empty
      }
    }

    const scan = await scanPromise;
    const rtMap = scan.runtimes || {};
    for (const p of paseoEntries) {
      const low = p.id.toLowerCase();
      const matchedKey =
        (low.includes("claude") && "claude-code") ||
        (low.includes("codex") && "codex") ||
        ((low.includes("gemini") || low.includes("antigravity")) && "antigravity") ||
        (low.includes("opencode") && "opencode") ||
        (low.includes("kiro") && "kiro") ||
        (low.includes("hermes") && "hermes") ||
        p.id;
      const agents = rtMap[matchedKey]?.agents;
      if (Array.isArray(agents)) {
        p.agents = agents;
      }
    }

    const kiroLocalModels = Array.isArray(scan.localKiro?.models) ? scan.localKiro.models : [];
    const kiroScanAgents = Array.isArray(rtMap.kiro?.agents) ? rtMap.kiro.agents : [];
    const kiroDefault = scan.localKiro?.defaultModel || null;
    const mergedKiroModels = Array.from(
      new Set(
        [...kiroLocalModels, ...(kiroDefault ? [kiroDefault] : [])]
          .map((m) => String(m || "").trim())
          .filter(Boolean),
      ),
    );
    const existingKiro = paseoEntries.find((p) => p.id.toLowerCase().includes("kiro"));
    if (existingKiro) {
      if (existingKiro.models.length === 0 && mergedKiroModels.length > 0) {
        existingKiro.models = mergedKiroModels;
        if (!existingKiro.defaultModel) {
          existingKiro.defaultModel = kiroDefault || existingKiro.models[0] || null;
        }
      }
      if (kiroScanAgents.length > 0) {
        existingKiro.agents = Array.from(new Set([...(existingKiro.agents ?? []), ...kiroScanAgents]));
      }
    } else if (scan.localKiro?.installed || mergedKiroModels.length > 0) {
      paseoEntries.push({
        id: "kiro",
        name: "Kiro CLI (local)",
        available: Boolean(scan.localKiro?.installed || mergedKiroModels.length > 0),
        models: mergedKiroModels,
        efforts: ["low", "medium", "high", "xhigh", "max"],
        agents: kiroScanAgents,
        defaultModel: kiroDefault || mergedKiroModels[0] || "auto",
      });
    }

    return {
      providers: paseoEntries,
      workspaceLists: scan.workspaceLists,
    };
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

  private async executePaseoAgent(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const callId = String(params.callId || "");
    const wsKey = String(params.workspaceKey || "default");
    const wsId = typeof params.workspaceId === "string" ? params.workspaceId : undefined;
    const cwd = String(params.workingDir || process.cwd());
    const stepId = String(params.stepId || "");
    const recordOnStepCard = params.recordOnStepCard !== false;
    const title = String(params.title || stepId || "Step");
    const prompt = String(params.prompt || "");
    const reqProvider = typeof params.provider === "string" ? params.provider : null;
    const reqModel = typeof params.model === "string" ? params.model : "";
    const reqEffort = typeof params.effort === "string" ? params.effort : "";
    const rawTimeout = Number(params.timeoutSec);
    const timeoutSec = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.max(10, Math.floor(rawTimeout)) : 0;
    const labels = (params.labels && typeof params.labels === "object"
      ? params.labels
      : {}) as Record<string, string>;
    const metadata = (params.metadata && typeof params.metadata === "object" && !Array.isArray(params.metadata)
      ? params.metadata
      : {}) as PaseoAgentMetadata;

    const paseo = this.getPaseo(wsKey);
    if (!paseo) {
      return { ok: false, outputText: "", error: "No Paseo API handle bound to workspace" };
    }

    // Register callState BEFORE awaiting provider discovery or agent creation so an early Stop is never lost.
    const callState: ActiveAgentCall = {
      callId,
      cancelled: false,
      sawTurnCompleted: false,
      turnCanceledReason: null,
      turnFailedError: null,
    };
    this.activeAgentCalls.set(callId, callState);

    let unsubscribeTimeline: (() => void) | null = null;
    let unsubscribeAgent: (() => void) | null = null;
    let agentListSub: { release: () => Promise<void> } | null = null;

    try {
      const { providers } = await this.getProvidersAndLists(paseo, cwd);
      if (callState.cancelled) {
        return { ok: false, outputText: "", error: "Run aborted" };
      }
      const avail = providers.filter((p) => p.available && p.models.length > 0);
      const fallbackPool = avail.length > 0 ? avail : providers;
      const chosenProvider =
        matchProviderByRequest(reqProvider, fallbackPool) ??
        avail[0] ??
        fallbackPool[0];
      if (!chosenProvider) {
        return {
          ok: false,
          outputText: "",
          error: "No Paseo agent provider is available. Configure and enable a provider in Paseo settings.",
        };
      }

      const isGenericModel = !reqModel || /^(orchestrator|auto|default)$/i.test(reqModel);
      let chosenModel = chosenProvider.defaultModel || chosenProvider.models[0] || "";
      if (!isGenericModel && chosenProvider.models.length > 0) {
        chosenModel =
          chosenProvider.models.find((m) => m === reqModel) ??
          chosenProvider.models.find((m) => m.toLowerCase() === reqModel.toLowerCase()) ??
          chosenProvider.models.find((m) => m.toLowerCase().startsWith(reqModel.toLowerCase())) ??
          chosenProvider.models.find((m) => m.toLowerCase().includes(reqModel.toLowerCase())) ??
          chosenModel;
      } else if (!isGenericModel && !chosenModel) {
        chosenModel = reqModel;
      }

      let thinkingOptionId: string | undefined;
      if (reqEffort && !/^(orchestrator|auto)$/i.test(reqEffort) && chosenProvider.efforts.length > 0) {
        thinkingOptionId = chosenProvider.efforts.find(
          (e) => e.toLowerCase() === reqEffort.toLowerCase(),
        );
      }

      const agentConfig = {
        provider: chosenModel ? `${chosenProvider.id}/${chosenModel}` : chosenProvider.id,
        ...(thinkingOptionId ? { thinkingOptionId } : {}),
      };

      // Create the Paseo agent WITHOUT initialPrompt first so timeline & agent-update subscriptions
      // are established (`tlSub.ready`) BEFORE `handle.send(prompt)` starts the turn.
      let handle: PaseoAgentHandle;
      if (wsId) {
        try {
          handle = await paseo.workspaces.ref(wsId).agents.create({
            config: agentConfig,
            title,
            labels,
            metadata,
          });
        } catch {
          handle = await paseo.agents.create({
            cwd,
            config: agentConfig,
            title,
            labels,
            metadata,
          });
        }
      } else {
        handle = await paseo.agents.create({
          cwd,
          config: agentConfig,
          title,
          labels,
          metadata,
        });
      }

      callState.handle = handle;
      if (callState.cancelled) {
        void handle.reload().catch(() => undefined);
        return { ok: false, outputText: "", error: "Run aborted", agentId: handle.id };
      }

      this.notify("executor.agent_attached", {
        workspaceKey: wsKey,
        stepId,
        recordOnStepCard,
        agent: {
          agentId: handle.id,
          title,
          provider: chosenProvider.id,
          model: chosenModel || null,
        },
      });

      // Observe live turn & agent lifecycle events so user Stop / cancel / error in Paseo UI is caught immediately.
      let timelineReadyPromise: Promise<void> = Promise.resolve();
      try {
        const tlSub = handle.timeline.subscribe((ev) => {
          const inner = (ev as { event?: { type?: string; reason?: string; error?: string } })?.event;
          if (!inner || typeof inner.type !== "string") return;
          if (inner.type === "turn_canceled") {
            callState.turnCanceledReason = inner.reason || "Agent stopped by user";
            callState.wake?.();
          } else if (inner.type === "turn_failed") {
            callState.turnFailedError = inner.error || "Agent turn failed";
            callState.wake?.();
          } else if (inner.type === "turn_completed") {
            callState.sawTurnCompleted = true;
            callState.wake?.();
          }
        });
        unsubscribeTimeline = typeof tlSub === "function" ? tlSub : null;
        if (tlSub && typeof (tlSub as { ready?: Promise<void> }).ready?.then === "function") {
          timelineReadyPromise = (tlSub as { ready: Promise<void> }).ready.catch(() => undefined);
        }
      } catch {
        // fallback to waitForFinish + refresh polling
      }

      try {
        // Activate `agent_update` stream for `handle.subscribe(...)` on this Paseo client instance.
        agentListSub = await paseo.agents
          .list({
            ...(wsId ? { workspaceId: wsId } : { cwd }),
            subscribe: {},
          })
          .then((r) => r.subscription ?? null)
          .catch(() => null);
        unsubscribeAgent = handle.subscribe((upd) => {
          if (upd.kind === "remove") {
            callState.turnCanceledReason = "Agent was closed";
            callState.wake?.();
          } else if (upd.kind === "upsert") {
            if (upd.agent.status === "closed" || upd.agent.archivedAt) {
              callState.turnCanceledReason = "Agent was closed";
              callState.wake?.();
            } else if (upd.agent.status === "error") {
              callState.turnFailedError = upd.agent.lastError || "Paseo agent reported an error";
              callState.wake?.();
            }
          }
        });
      } catch {
        // ignore if unsupported
      }

      await Promise.race([
        timelineReadyPromise,
        new Promise<void>((resolve) => setTimeout(resolve, 1500)),
      ]);
      if (callState.cancelled) {
        void handle.reload().catch(() => undefined);
        return { ok: false, outputText: "", error: "Run aborted", agentId: handle.id };
      }

      await handle.send(prompt);

      const deadline = timeoutSec > 0 ? Date.now() + timeoutSec * 1000 : null;

      const isDone = () =>
        Boolean(
          callState.cancelled ||
            callState.manualDone ||
            callState.turnCanceledReason ||
            callState.turnFailedError,
        );

      while (!isDone()) {
        let sliceMs = 10_000;
        if (deadline !== null) {
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) {
            void handle.reload().catch(() => undefined);
            return {
              ok: false,
              outputText: "",
              error: `Step "${stepId}" timed out after ${timeoutSec}s`,
              agentId: handle.id,
            };
          }
          sliceMs = Math.min(remainingMs, 10_000);
        }
        const waitPromise = handle.waitForFinish(sliceMs).catch((err) => ({
          status: "error" as const,
          final: null,
          error: err instanceof Error ? err.message : String(err),
          lastMessage: null,
        }));

        const signalRace = new Promise<"signal">((resolve) => {
          callState.wake = () => resolve("signal");
        });

        const raced = await Promise.race([
          waitPromise.then((res) => ({ kind: "agent" as const, res })),
          signalRace.then(() => ({ kind: "signal" as const })),
        ]);
        callState.wake = undefined;

        const manualDone = (callState as ActiveAgentCall).manualDone;
        if (manualDone) {
          const passed = manualDone.outcome === "passed";
          return {
            ok: passed,
            outputText: "",
            error: passed ? null : `Step "${stepId}" manually marked failed`,
            agentId: handle.id,
            manualOverride: true,
          };
        }
        if ((callState as ActiveAgentCall).cancelled) {
          return { ok: false, outputText: "", error: "Run aborted", agentId: handle.id };
        }
        if (callState.turnCanceledReason) {
          return {
            ok: false,
            canceledByUser: true,
            outputText: "",
            error: `Agent session stopped (${callState.turnCanceledReason})`,
            agentId: handle.id,
          };
        }
        if (callState.turnFailedError) {
          return {
            ok: false,
            outputText: "",
            error: callState.turnFailedError,
            agentId: handle.id,
          };
        }
        if (raced.kind !== "agent") {
          if (callState.sawTurnCompleted) {
            const outputText = await this.extractAssistantOutput(handle, null);
            return { ok: true, outputText, error: null, agentId: handle.id };
          }
          continue;
        }

        const res = raced.res;
        if (res.status === "idle") {
          // Give any queued `turn_canceled` / `turn_failed` / `turn_completed` stream frame up to 150ms to arrive.
          if (
            !callState.sawTurnCompleted &&
            !callState.turnCanceledReason &&
            !callState.turnFailedError &&
            !callState.cancelled
          ) {
            const settleWait = sleepAbortable(150);
            callState.wake = settleWait.wake;
            await settleWait.promise;
            callState.wake = undefined;
          }
          if (callState.cancelled) {
            return { ok: false, outputText: "", error: "Run aborted", agentId: handle.id };
          }
          if (callState.turnCanceledReason) {
            return {
              ok: false,
              canceledByUser: true,
              outputText: "",
              error: `Agent session stopped (${callState.turnCanceledReason})`,
              agentId: handle.id,
            };
          }
          if (callState.turnFailedError) {
            return {
              ok: false,
              outputText: "",
              error: callState.turnFailedError,
              agentId: handle.id,
            };
          }
          if (res.final?.status === "closed" || res.final?.archivedAt) {
            return {
              ok: false,
              canceledByUser: true,
              outputText: "",
              error: "Agent session was closed",
              agentId: handle.id,
            };
          }
          if (res.final?.status === "error") {
            return {
              ok: false,
              outputText: "",
              error: res.final.lastError || res.error || "Paseo agent reported an error",
              agentId: handle.id,
            };
          }
          const outputText = await this.extractAssistantOutput(handle, res.lastMessage);
          return { ok: true, outputText, error: null, agentId: handle.id };
        }
        if (res.status === "error") {
          return {
            ok: false,
            outputText: "",
            error: res.error || "Paseo agent reported an error",
            agentId: handle.id,
          };
        }
        if (res.status === "permission") {
          this.notify("executor.agent_status", {
            workspaceKey: wsKey,
            stepId,
            status: "blocked",
            message: `Agent "${title}" is waiting for permission approval in Paseo.`,
          });
          while (!isDone() && (deadline === null || Date.now() < deadline)) {
            const sleeper = sleepAbortable(1000);
            callState.wake = sleeper.wake;
            await sleeper.promise;
            callState.wake = undefined;
            if (isDone()) break;
            try {
              const refreshed = await handle.refresh();
              const agent = refreshed?.agent;
              if (!agent) break;
              const stillBlocked =
                agent.attentionReason === "permission" ||
                (Array.isArray(agent.pendingPermissions) && agent.pendingPermissions.length > 0);
              if (!stillBlocked) {
                if (callState.turnCanceledReason) break;
                if (callState.turnFailedError) break;
                if (agent.status === "idle" && callState.sawTurnCompleted) {
                  const outputText = await this.extractAssistantOutput(handle, null);
                  return { ok: true, outputText, error: null, agentId: handle.id };
                }
                if (agent.status === "error" || agent.status === "closed" || agent.archivedAt) {
                  return {
                    ok: false,
                    canceledByUser: Boolean(agent.status === "closed" || agent.archivedAt),
                    outputText: "",
                    error: agent.lastError || `Agent ended with status "${agent.status}"`,
                    agentId: handle.id,
                  };
                }
                this.notify("executor.agent_status", {
                  workspaceKey: wsKey,
                  stepId,
                  status: "running",
                  message: `Permission resolved; agent "${title}" resumed.`,
                });
                break;
              }
            } catch {
              // keep polling
            }
          }
          continue;
        }

        // Timeout slice elapsed: check refreshed status (only treat idle as done if turn actually completed!)
        try {
          const refreshed = await handle.refresh();
          const agent = refreshed?.agent;
          if (callState.turnCanceledReason || callState.turnFailedError) {
            continue;
          }
          if (agent?.status === "idle" && callState.sawTurnCompleted) {
            const outputText = await this.extractAssistantOutput(handle, null);
            return { ok: true, outputText, error: null, agentId: handle.id };
          }
          if (agent?.status === "error" || agent?.status === "closed" || agent?.archivedAt) {
            return {
              ok: false,
              canceledByUser: Boolean(agent.status === "closed" || agent.archivedAt),
              outputText: "",
              error: agent.lastError || `Agent ended with status "${agent.status}"`,
              agentId: handle.id,
            };
          }
        } catch {
          // keep polling
        }
      }

      if (callState.manualDone) {
        const passed = callState.manualDone.outcome === "passed";
        return {
          ok: passed,
          outputText: "",
          error: passed ? null : `Step "${stepId}" manually marked failed`,
          agentId: handle.id,
          manualOverride: true,
        };
      }
      if (callState.turnCanceledReason && !callState.cancelled) {
        return {
          ok: false,
          canceledByUser: true,
          outputText: "",
          error: `Agent session stopped (${callState.turnCanceledReason})`,
          agentId: handle.id,
        };
      }
      if (callState.turnFailedError) {
        return {
          ok: false,
          outputText: "",
          error: callState.turnFailedError,
          agentId: handle.id,
        };
      }
      return { ok: false, outputText: "", error: "Run aborted", agentId: handle.id };
    } finally {
      try {
        unsubscribeTimeline?.();
      } catch {}
      try {
        unsubscribeAgent?.();
      } catch {}
      if (agentListSub) {
        void agentListSub.release().catch(() => undefined);
      }
      this.activeAgentCalls.delete(callId);
    }
  }

  async startRun(params: {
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
  }): Promise<{ runId: string; snapshot: RunSnapshot }> {
    this.trackPaseo(params.workspaceKey, params.paseo);
    let providersCatalog: Record<string, unknown> | undefined;
    if (params.mode === "live") {
      const { providers } = await this.getProvidersAndLists(params.paseo, params.cwd);
      providersCatalog = buildProviderCatalogPayload(providers);
    }
    const res = await this.call<{ runId: string; snapshot: Record<string, unknown> }>(
      "run.start",
      {
        workspaceKey: params.workspaceKey,
        workspaceId: params.workspaceId,
        workspaceCwd: params.cwd,
        filePath: params.filePath,
        doc: params.doc,
        mode: params.mode,
        provider: params.provider,
        varValues: params.varValues,
        startStepId: params.startStepId,
        resume: params.resume,
        providersCatalog,
      },
      30_000,
    );
    const snap = normalizeSnapshot(res.snapshot);
    this.snapshots.set(params.workspaceKey, snap);
    return { runId: res.runId, snapshot: snap };
  }

  async stopRun(params: {
    workspaceKey: string;
    runId?: string;
  }): Promise<{ ok: boolean; snapshot: RunSnapshot | null }> {
    const res = await this.call<{ ok: boolean; snapshot?: Record<string, unknown> | null }>(
      "run.stop",
      {
        workspaceKey: params.workspaceKey,
        runId: params.runId,
      },
    );
    const snap = res.snapshot ? normalizeSnapshot(res.snapshot) : null;
    if (snap) {
      this.snapshots.set(params.workspaceKey, snap);
      this.deliverSnapshotNow(params.workspaceKey, snap);
      for (const [key, prev] of this.snapshots.entries()) {
        if (key !== params.workspaceKey && snap.runId && prev.runId === snap.runId) {
          this.snapshots.set(key, snap);
          this.deliverSnapshotNow(key, snap);
        }
      }
    }
    return { ok: Boolean(res.ok), snapshot: snap };
  }

  async resetRun(workspaceKey: string): Promise<{ ok: boolean; snapshot: RunSnapshot | null }> {
    const res = await this.call<{ ok: boolean; snapshot?: Record<string, unknown> | null }>(
      "run.reset",
      { workspaceKey },
    );
    const snap = res.snapshot ? normalizeSnapshot(res.snapshot) : null;
    if (snap) {
      this.snapshots.set(workspaceKey, snap);
      this.deliverSnapshotNow(workspaceKey, snap);
    } else {
      this.snapshots.delete(workspaceKey);
      this.emittedSnapshots.delete(workspaceKey);
    }
    return { ok: Boolean(res.ok), snapshot: snap };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const t of this.flushTimers.values()) clearTimeout(t);
    this.flushTimers.clear();
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("AwfBridgeManager disposed"));
      this.pending.delete(id);
    }
    for (const entry of this.activeAgentCalls.values()) {
      entry.cancelled = true;
      if (entry.handle) {
        void entry.handle.reload().catch(() => undefined);
      }
      entry.wake?.();
    }
    this.activeAgentCalls.clear();
    this.subscribers.clear();
    const child = this.child;
    this.child = null;
    if (child) {
      try {
        child.stdin?.end();
      } catch {}
      await Promise.race([
        new Promise<void>((resolve) => {
          if (child.exitCode !== null) resolve();
          else child.once("exit", () => resolve());
        }),
        new Promise<void>((resolve) => setTimeout(resolve, 1500)),
      ]);
      if (child.exitCode === null) {
        await terminateProcess(child).catch(() => undefined);
      }
    }
  }
}
