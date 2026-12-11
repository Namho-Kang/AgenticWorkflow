/// <reference types="node" />
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execCommand, type PluginHandlerContext } from "@getpaseo/plugin/server";

type PaseoApi = PluginHandlerContext["paseo"];
type PaseoAgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
import type {
  HumanPromptInfo,
  ProviderSummary,
  RunLogEntry,
  RunLogLevel,
  RunMode,
  RunSnapshot,
  StepEscalationInfo,
  StepStatus,
  StepTerminalRef,
  WorkflowDoc,
  WorkflowStep,
  WorkspaceLists,
} from "../shared/contracts";
import {
  buildJudgePrompt,
  buildStepPrompt,
  checkStepArtifacts,
  evaluateCondition,
  executeWorkflowGraph,
  loadStepOutputsContext,
  matchesCron,
  parseForEachItems,
  parseJudgeVerdict,
  resolveEscalatedExecutor,
  resolveInjectPayload,
  runWithConcurrencyAndDeps,
  selectPassEdge,
  substituteVars,
  DRY_RUN_MIN_STEP_MS,
  DRY_RUN_MIN_SUBSTEP_MS,
  waitMinimumDuration,
  buildRerunSeedState,
  type EngineExtraCtx,
  type EngineWorkflowDoc,
  type EngineWorkflowStep,
  type InjectedFileEntry,
  type RetryContext,
  type WorkflowGraphResult,
  type WorkflowGraphRunStepContext,
  type WorkflowGraphStepResult,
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

function isReadableAgentFile(dir: string, entry: fs.Dirent): boolean {
  if (entry.isFile()) return true;
  if (entry.isSymbolicLink()) {
    try {
      return fs.statSync(path.join(dir, entry.name)).isFile();
    } catch {
      return false;
    }
  }
  return false;
}

function parseMarkdownFrontmatterField(text: string, field: string): string | null {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return null;
  const re = new RegExp(`^\\s*${field}\\s*:\\s*["']?([^"'\\r\\n#]+)["']?`, "m");
  const hit = m[1].match(re);
  return hit?.[1]?.trim() || null;
}

function scanProviderAgentFiles(dirs: string[]): { agents: string[]; models: string[] } {
  const agents = new Set<string>();
  const models = new Set<string>();
  for (const dir of dirs) {
    try {
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!isReadableAgentFile(dir, entry)) continue;
        const lower = entry.name.toLowerCase();
        if (!/\.(md|ya?ml|json|toml)$/i.test(lower)) continue;
        if (/^readme\.(md|ya?ml|json|toml)$/i.test(lower)) continue;
        const fullPath = path.join(dir, entry.name);
        let parsedName = "";
        let parsedModel = "";
        try {
          const text = fs.readFileSync(fullPath, "utf8");
          if (lower.endsWith(".json")) {
            const data = JSON.parse(text) as { name?: unknown; model?: unknown };
            if (typeof data?.name === "string" && data.name.trim()) parsedName = data.name.trim();
            if (typeof data?.model === "string" && data.model.trim()) parsedModel = data.model.trim();
          } else if (lower.endsWith(".md")) {
            parsedName = parseMarkdownFrontmatterField(text, "name") || "";
            parsedModel = parseMarkdownFrontmatterField(text, "model") || "";
          } else {
            const nm = text.match(/^\s*name\s*[:=]\s*["']?([^"'\r\n#]+)["']?/m);
            const mm = text.match(/^\s*model\s*[:=]\s*["']?([^"'\r\n#]+)["']?/m);
            if (nm?.[1]) parsedName = nm[1].trim();
            if (mm?.[1]) parsedModel = mm[1].trim();
          }
        } catch {
          // fallback to filename stem
        }
        const fallbackName = entry.name.replace(/\.(md|ya?ml|json|toml)$/i, "").trim();
        const finalName = parsedName || fallbackName;
        if (finalName && finalName.toLowerCase() !== "readme") agents.add(finalName);
        if (parsedModel) models.add(parsedModel);
      }
    } catch {
      // ignore unreadable dirs
    }
  }
  return {
    agents: Array.from(agents).sort((a, b) => a.localeCompare(b)),
    models: Array.from(models),
  };
}

function getProviderAgentDirs(providerId: string, cwd?: string): string[] {
  const pid = String(providerId || "").toLowerCase();
  const home = os.homedir();
  const projectDirs: string[] = [];
  if (cwd) {
    const resolved = path.resolve(cwd);
    const base = path.basename(resolved);
    if (base === ".agenticWorkflows" || base === "local-workflows") {
      projectDirs.push(path.dirname(resolved), resolved);
    } else {
      projectDirs.push(resolved);
    }
  }
  const dirs: string[] = [];
  if (pid.includes("claude")) {
    for (const p of projectDirs) dirs.push(path.join(p, ".claude", "agents"));
    dirs.push(path.join(home, ".claude", "agents"));
  } else if (pid.includes("codex")) {
    for (const p of projectDirs) dirs.push(path.join(p, ".codex", "agents"));
    dirs.push(path.join(home, ".codex", "agents"));
  } else if (pid.includes("gemini") || pid.includes("antigravity") || pid === "agy") {
    for (const p of projectDirs) {
      dirs.push(path.join(p, ".gemini", "agents"), path.join(p, ".agents"));
    }
    dirs.push(path.join(home, ".gemini", "agents"));
  } else if (pid.includes("opencode")) {
    for (const p of projectDirs) dirs.push(path.join(p, ".opencode", "agents"));
    dirs.push(path.join(home, ".config", "opencode", "agents"));
  } else if (pid.includes("kiro")) {
    for (const p of projectDirs) dirs.push(path.join(p, ".kiro", "agents"));
    dirs.push(path.join(home, ".kiro", "agents"));
  } else if (pid.includes("hermes")) {
    for (const p of projectDirs) dirs.push(path.join(p, ".hermes", "agents"));
    dirs.push(path.join(home, ".hermes", "agents"));
  } else if (pid.includes("copilot")) {
    for (const p of projectDirs) dirs.push(path.join(p, ".github", "agents"));
    dirs.push(path.join(home, ".copilot", "agents"));
  } else if (pid.includes("openbot")) {
    for (const p of projectDirs) dirs.push(path.join(p, ".openbot", "agents"));
    dirs.push(path.join(home, ".openbot", "agents"));
  } else if (pid.includes("grokbot") || pid === "grok") {
    for (const p of projectDirs) dirs.push(path.join(p, ".grokbot", "agents"));
    dirs.push(path.join(home, ".grokbot", "agents"));
  }
  return dirs;
}

function detectProviderAgents(providerId: string, cwd?: string): string[] {
  const pid = String(providerId || "").toLowerCase();
  const home = os.homedir();
  const agents = new Set<string>(scanProviderAgentFiles(getProviderAgentDirs(providerId, cwd)).agents);

  const projectDirs: string[] = [];
  if (cwd) {
    const resolved = path.resolve(cwd);
    const base = path.basename(resolved);
    if (base === ".agenticWorkflows" || base === "local-workflows") {
      projectDirs.push(path.dirname(resolved), resolved);
    } else {
      projectDirs.push(resolved);
    }
  }

  if (pid.includes("codex")) {
    for (const cp of [
      ...projectDirs.map((p) => path.join(p, ".codex", "config.toml")),
      path.join(home, ".codex", "config.toml"),
    ]) {
      try {
        if (!fs.existsSync(cp)) continue;
        const text = fs.readFileSync(cp, "utf8");
        for (const rawLine of text.split(/\r?\n/)) {
          const m = rawLine.replace(/#.*$/, "").trim().match(/^\[agents\.([a-zA-Z0-9_.-]+)\]$/);
          if (m?.[1]) agents.add(m[1]);
        }
      } catch {
        // ignore
      }
    }
  } else if (pid.includes("opencode")) {
    for (const cp of [
      ...projectDirs.map((p) => path.join(p, "opencode.json")),
      path.join(home, ".config", "opencode", "opencode.json"),
    ]) {
      try {
        if (!fs.existsSync(cp)) continue;
        const cfg = JSON.parse(fs.readFileSync(cp, "utf8")) as { agent?: Record<string, unknown> };
        if (cfg?.agent && typeof cfg.agent === "object") {
          for (const k of Object.keys(cfg.agent)) {
            if (k.trim()) agents.add(k.trim());
          }
        }
      } catch {
        // ignore
      }
    }
  }

  return Array.from(agents).sort((a, b) => a.localeCompare(b));
}

let cachedKiroProbe: { ts: number; binPath: string | null; models: string[]; defaultModel: string | null } | null = null;
const KIRO_PROBE_TTL_MS = 60_000;

function findKiroCliBinary(): string | null {
  const home = os.homedir();
  const extraDirs =
    process.platform === "win32"
      ? [path.join(home, ".local", "bin"), path.join(home, ".kiro", "bin"), path.join(home, ".cargo", "bin")]
      : [
          path.join(home, ".local", "bin"),
          path.join(home, ".kiro", "bin"),
          "/Applications/Kiro.app/Contents/Resources/app/bin",
          "/opt/homebrew/bin",
          "/usr/local/bin",
          path.join(home, ".cargo", "bin"),
        ];
  const dirs = Array.from(new Set([...(process.env.PATH || "").split(path.delimiter), ...extraDirs].filter(Boolean)));
  const exts = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = path.join(dir, `kiro-cli${ext}`);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
      } catch {
        // ignore
      }
    }
  }
  return null;
}

function parseKiroListModelsOutput(rawOutput: string): { models: string[]; defaultModel: string | null } {
  const models: string[] = [];
  let defaultModel: string | null = null;
  const clean = String(rawOutput || "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/\r/g, "\n").trim();
  if (!clean) return { models: [], defaultModel: null };

  if (clean.startsWith("[") || clean.startsWith("{")) {
    try {
      const parsed = JSON.parse(clean) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { models?: unknown }).models)
          ? (parsed as { models: unknown[] }).models
          : parsed && typeof parsed === "object" && Array.isArray((parsed as { data?: unknown }).data)
            ? (parsed as { data: unknown[] }).data
            : null;
      if (list) {
        for (const item of list) {
          if (typeof item === "string" && item.trim()) {
            models.push(item.trim());
          } else if (item && typeof item === "object") {
            const obj = item as Record<string, unknown>;
            const id = String(obj.id || obj.model || obj.name || obj.slug || "").trim();
            if (id) {
              models.push(id);
              if ((obj.isDefault || obj.default || obj.current) && !defaultModel) {
                defaultModel = id;
              }
            }
          }
        }
        return { models: Array.from(new Set(models)), defaultModel };
      }
    } catch {
      // fall through
    }
  }

  const nonModelTokens = new Set([
    "available", "model", "models", "name", "id", "credits", "description",
    "default", "current", "error", "warning", "note", "tip", "usage", "none",
  ]);
  for (const rawLine of clean.split("\n")) {
    const line = rawLine.trim();
    if (!line || /^[-=─━_*•.\s]+$/.test(line) || /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(line)) continue;
    if (/^(available\s+models|fetching|loading|usage:|error:|warning:|note:|tip:)/i.test(line)) continue;
    if (line.endsWith(":")) continue;

    const isDefault = /^\*\s+/.test(line) || /\(\s*(default|current)\s*\)/i.test(line) || /\[\s*(default|current)\s*\]/i.test(line);
    const stripped = line.replace(/^[*•\-–—>]\s+/, "").trim();
    const tokMatch = stripped.match(/^([a-z0-9][a-z0-9._:/-]*)(?:\s|$)/i);
    if (!tokMatch) continue;
    const candidate = tokMatch[1].trim();
    if (!candidate || nonModelTokens.has(candidate.toLowerCase()) || /^\d+(\.\d+)?x?$/i.test(candidate)) continue;

    models.push(candidate);
    if (isDefault && !defaultModel) defaultModel = candidate;
  }

  return { models: Array.from(new Set(models)), defaultModel };
}

function probeKiroCliModelsCached(): { binPath: string | null; models: string[]; defaultModel: string | null } {
  const now = Date.now();
  if (cachedKiroProbe && now - cachedKiroProbe.ts < KIRO_PROBE_TTL_MS) {
    return {
      binPath: cachedKiroProbe.binPath,
      models: cachedKiroProbe.models,
      defaultModel: cachedKiroProbe.defaultModel,
    };
  }
  const binPath = findKiroCliBinary();
  let models: string[] = [];
  let defaultModel: string | null = null;
  if (binPath) {
    for (const args of [
      ["chat", "--list-models", "--format", "json"],
      ["chat", "--list-models"],
    ]) {
      try {
        const out = execFileSync(binPath, args, {
          encoding: "utf8",
          timeout: 5000,
          stdio: ["ignore", "pipe", "ignore"],
        });
        const parsed = parseKiroListModelsOutput(out);
        if (parsed.models.length > 0) {
          models = parsed.models;
          defaultModel = parsed.defaultModel;
          break;
        }
      } catch {
        // try next form
      }
    }
  }
  cachedKiroProbe = { ts: now, binPath, models, defaultModel };
  return { binPath, models, defaultModel };
}

function appendLocalKiroProviderIfPresent(results: ProviderSummary[], cwd?: string): void {
  const home = os.homedir();
  const dirs = getProviderAgentDirs("kiro", cwd);
  const scan = scanProviderAgentFiles(dirs);
  const cliCfgPath = path.join(home, ".kiro", "settings", "cli.json");
  let cliDefaultModel: string | null = null;
  try {
    if (fs.existsSync(cliCfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cliCfgPath, "utf8")) as { model?: unknown };
      if (typeof cfg?.model === "string" && cfg.model.trim()) {
        cliDefaultModel = cfg.model.trim();
      }
    }
  } catch {
    // ignore
  }

  const existing = results.find((p) => p.id.toLowerCase().includes("kiro"));
  if (existing) {
    if (existing.models.length === 0) {
      const live = probeKiroCliModelsCached();
      const merged = Array.from(
        new Set([...live.models, ...(cliDefaultModel ? [cliDefaultModel] : []), ...scan.models]),
      );
      if (merged.length > 0) {
        existing.models = merged;
        if (!existing.defaultModel) {
          existing.defaultModel = cliDefaultModel ?? live.defaultModel ?? merged[0] ?? null;
        }
      }
    }
    return;
  }

  const live = probeKiroCliModelsCached();
  const hasKiroDir =
    Boolean(live.binPath) ||
    fs.existsSync(path.join(home, ".kiro")) ||
    dirs.some((d) => fs.existsSync(d)) ||
    scan.agents.length > 0;
  if (!hasKiroDir) return;
  const models = Array.from(
    new Set([...live.models, ...(cliDefaultModel ? [cliDefaultModel] : []), ...scan.models]),
  );
  results.push({
    id: "kiro",
    name: "Kiro",
    available: Boolean(live.binPath),
    models,
    efforts: ["low", "medium", "high"],
    agents: scan.agents,
    defaultModel: cliDefaultModel ?? live.defaultModel ?? models[0] ?? null,
  });
}

export function scanWorkspaceLists(cwd?: string): WorkspaceLists {
  const home = os.homedir();
  const rawProject = cwd ? path.resolve(cwd) : process.cwd();
  const baseName = path.basename(rawProject);
  const rootDir =
    baseName === ".agenticWorkflows" || baseName === "local-workflows"
      ? path.dirname(rawProject)
      : rawProject;

  const assignees: string[] = [];
  const variables: string[] = [];
  const variableOptions: Record<string, string[]> = {};
  const sources: string[] = [];

  const uniq = (list: string[]): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of list) {
      const s = item.trim();
      if (!s || seen.has(s)) continue;
      seen.add(s);
      out.push(s);
    }
    return out;
  };

  const cleanVarName = (raw: unknown): string =>
    String(raw ?? "")
      .trim()
      .replace(/^\{+|\}+$/g, "")
      .replace(/[^a-zA-Z0-9_]+/g, "_")
      .replace(/^_+|_+$/g, "");

  const addAssignee = (raw: unknown) => {
    const s = String(raw ?? "").trim();
    if (s) assignees.push(s);
  };

  const addVar = (rawName: unknown, rawOpts?: unknown) => {
    const k = cleanVarName(rawName);
    if (!k) return;
    variables.push(k);
    if (rawOpts) {
      const list = Array.isArray(rawOpts)
        ? rawOpts.map((v) => String(v ?? ""))
        : typeof rawOpts === "string"
          ? rawOpts.split(",")
          : [];
      const cleaned = uniq(list);
      if (cleaned.length > 0) {
        variableOptions[k] = uniq([...(variableOptions[k] || []), ...cleaned]);
      }
    }
  };

  const mergeVarMap = (mapObj: unknown) => {
    if (!mapObj || typeof mapObj !== "object" || Array.isArray(mapObj)) return;
    for (const [k, v] of Object.entries(mapObj as Record<string, unknown>)) {
      addVar(k, v);
    }
  };

  const readJson = (fp: string): Record<string, unknown> | unknown[] | null => {
    try {
      if (!fs.existsSync(fp)) return null;
      return JSON.parse(fs.readFileSync(fp, "utf8")) as Record<string, unknown> | unknown[];
    } catch {
      return null;
    }
  };

  const readText = (fp: string): string | null => {
    try {
      if (!fs.existsSync(fp)) return null;
      return fs.readFileSync(fp, "utf8");
    } catch {
      return null;
    }
  };

  const ingestConfigJson = (fp: string) => {
    const data = readJson(fp);
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    const obj = data as Record<string, unknown>;
    let touched = false;
    if (Array.isArray(obj.assignees)) {
      obj.assignees.forEach(addAssignee);
      touched = true;
    }
    if (Array.isArray(obj.variables)) {
      obj.variables.forEach((v) => addVar(v));
      touched = true;
    } else if (obj.variables && typeof obj.variables === "object") {
      mergeVarMap(obj.variables);
      touched = true;
    }
    if (obj.variableOptions && typeof obj.variableOptions === "object") {
      mergeVarMap(obj.variableOptions);
      touched = true;
    }
    if (obj.variable_options && typeof obj.variable_options === "object") {
      mergeVarMap(obj.variable_options);
      touched = true;
    }
    if (touched) sources.push(fp);
  };

  const ingestAssigneesFile = (fp: string) => {
    if (!fs.existsSync(fp)) return;
    if (fp.endsWith(".json")) {
      const data = readJson(fp);
      const list = Array.isArray(data)
        ? data
        : data && typeof data === "object" && Array.isArray((data as { assignees?: unknown }).assignees)
          ? ((data as { assignees: unknown[] }).assignees)
          : null;
      if (list) {
        list.forEach(addAssignee);
        sources.push(fp);
      }
      return;
    }
    const text = readText(fp);
    if (!text) return;
    let found = false;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, "").trim();
      if (!line) continue;
      for (const part of line.split(",")) {
        if (part.trim()) {
          addAssignee(part);
          found = true;
        }
      }
    }
    if (found) sources.push(fp);
  };

  const ingestVariablesFile = (fp: string) => {
    if (!fs.existsSync(fp)) return;
    if (fp.endsWith(".json")) {
      const data = readJson(fp);
      if (!data) return;
      let touched = false;
      if (Array.isArray(data)) {
        data.forEach((v) => addVar(v));
        touched = true;
      } else if (typeof data === "object") {
        const obj = data as Record<string, unknown>;
        if (Array.isArray(obj.variables) || obj.variableOptions || obj.variable_options) {
          if (Array.isArray(obj.variables)) obj.variables.forEach((v) => addVar(v));
          if (obj.variableOptions) mergeVarMap(obj.variableOptions);
          if (obj.variable_options) mergeVarMap(obj.variable_options);
          touched = true;
        } else {
          mergeVarMap(obj);
          touched = true;
        }
      }
      if (touched) sources.push(fp);
      return;
    }
    const text = readText(fp);
    if (!text) return;
    let found = false;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, "").trim();
      if (!line) continue;
      const kv = line.match(/^([a-zA-Z0-9_{}]+)\s*[:=]\s*(.+)$/);
      if (kv) {
        addVar(kv[1], kv[2]);
        found = true;
      } else {
        for (const part of line.split(",")) {
          if (part.trim()) {
            addVar(part);
            found = true;
          }
        }
      }
    }
    if (found) sources.push(fp);
  };

  ingestConfigJson(path.join(rootDir, "agenticworkflow.config.json"));
  ingestConfigJson(path.join(rootDir, ".agenticWorkflows", "config.json"));
  ingestAssigneesFile(path.join(rootDir, ".agenticWorkflows", "assignees.json"));
  ingestAssigneesFile(path.join(rootDir, ".agenticWorkflows", "assignees.txt"));
  ingestVariablesFile(path.join(rootDir, ".agenticWorkflows", "variables.json"));
  ingestVariablesFile(path.join(rootDir, ".agenticWorkflows", "variables.txt"));

  const globalDir = path.join(home, ".agenticworkflow");
  ingestConfigJson(path.join(globalDir, "config.json"));
  ingestAssigneesFile(path.join(globalDir, "assignees.json"));
  ingestAssigneesFile(path.join(globalDir, "assignees.txt"));
  ingestVariablesFile(path.join(globalDir, "variables.json"));
  ingestVariablesFile(path.join(globalDir, "variables.txt"));

  return {
    projectDir: rootDir,
    assignees: uniq(assignees),
    variables: uniq(variables),
    variableOptions,
    sources: uniq(sources),
  };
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
        agents: detectProviderAgents(entry.provider, cwd),
        defaultModel,
      });
    }

    appendLocalKiroProviderIfPresent(results, cwd);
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
          agents: detectProviderAgents(p.provider, cwd),
          defaultModel,
        });
      }
      appendLocalKiroProviderIfPresent(results, cwd);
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
  triggerPayload?: Record<string, unknown>;
}

export interface TestTriggerParams {
  paseo: PaseoApi;
  workspaceKey: string;
  workspaceId?: string;
  cwd: string;
  filePath?: string;
  doc?: WorkflowDoc;
  mode?: RunMode;
  provider?: string;
}

export interface TriggerActionResult {
  ok: boolean;
  autoScheduleEnabled: boolean;
  runId?: string;
  message?: string;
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
  private readonly triggerPayload: Record<string, unknown>;
  private readonly abortController = new AbortController();
  private readonly onSnapshot: (snapshot: RunSnapshot) => void;

  private snapshot: RunSnapshot;
  private readonly stepRunCounts = new Map<string, number>();
  private readonly edgeRetryCounts = new Map<string, number>();
  private readonly completedSteps = new Set<string>();
  private readonly humanWaiters = new Map<string, (res: HumanDecisionResult) => void>();
  private readonly manualDoneWaiters = new Map<string, (res: ManualStepDoneResult) => void>();
  private currentStepId: string | null = null;
  private cachedProviders: ProviderSummary[] | null = null;
  private superseded = false;

  constructor(
    params: StartRunParams,
    checkpoint: RunCheckpoint | null,
    onSnapshot: (snapshot: RunSnapshot) => void,
    prevSnapshot: RunSnapshot | null = null,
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
    this.triggerPayload = params.triggerPayload ? { ...params.triggerPayload } : {};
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
    } else if (!params.resume && params.startStepId && prevSnapshot) {
      const wfId = params.doc.metadata?.id || "workflow";
      const sameWorkflow =
        (prevSnapshot.workflowId && prevSnapshot.workflowId === wfId) ||
        Boolean(this.filePath && prevSnapshot.filePath && path.resolve(prevSnapshot.filePath) === this.filePath);
      if (sameWorkflow) {
        const seed = buildRerunSeedState<StepTerminalRef, StepEscalationInfo>(
          params.doc as unknown as EngineWorkflowDoc,
          params.startStepId,
          {
            stepStatus: prevSnapshot.stepStatus,
            stepAgents: prevSnapshot.stepAgents,
            stepEscalation: prevSnapshot.stepEscalation,
          },
        );
        for (const [k, v] of Object.entries(seed.stepStatus)) {
          if (k in initialStepStatus) {
            initialStepStatus[k] = v as StepStatus;
          }
        }
        Object.assign(initialAgents, seed.stepAgents);
        Object.assign(initialEscalation, seed.stepEscalation);
        for (const id of seed.completedSteps) {
          this.completedSteps.add(id);
        }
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

  detach(): void {
    this.superseded = true;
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
    this.snapshot.status = this.humanWaiters.size > 0 ? "waiting_human" : "running";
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
    if (this.superseded) return;
    this.snapshot.updatedAt = new Date().toISOString();
    this.onSnapshot(this.getSnapshot());
  }

  private persistCheckpoint(): void {
    if (this.superseded) return;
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
    if (!entryStep && resume && checkpoint && this.completedSteps.size === 0) {
      if (checkpoint.currentStepId && stepMap.has(checkpoint.currentStepId)) {
        entryStep = stepMap.get(checkpoint.currentStepId);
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
      trigger: { payload: this.triggerPayload },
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

    if (this.triggerPayload.test === true) {
      this.log(
        entryStep.id,
        `Test ${String(this.triggerPayload.trigger || "schedule")} trigger payload injected (firedAt=${String(this.triggerPayload.firedAt || "")}).`,
        "info",
      );
    }

    this.log(
      null,
      `${resume ? "Resuming" : "Starting"} "${this.doc.metadata?.name || this.snapshot.workflowId}" in ${this.mode} mode from step "${entryStep.id}"`,
      "info",
    );
    this.persistCheckpoint();

    try {
      // Preload outputs of preserved upstream/sibling completed steps so downstream `when:` expressions work
      if (this.completedSteps.size > 0) {
        if (!baseExtraCtx.steps) baseExtraCtx.steps = {};
        for (const completedId of this.completedSteps) {
          if (completedId === entryStep.id) continue;
          const prevStep = stepMap.get(completedId);
          if (!prevStep) continue;
          try {
            const outCtx = await loadStepOutputsContext(
              prevStep as unknown as EngineWorkflowStep,
              this.workingDir,
              this.snapshot.varValues,
              readFileAsync,
              baseExtraCtx,
            );
            baseExtraCtx.steps[completedId] = {
              outputs: { ...(outCtx.byName || {}), ...(outCtx.byStem || {}) },
              commits: [],
            };
          } catch {
            // ignore optional preload failure
          }
        }
      }

      const initialCompleted =
        this.completedSteps.size > 0 ? new Set(this.completedSteps) : undefined;
      if (initialCompleted && startStepId) {
        initialCompleted.delete(startStepId);
      }

      const result = await this.runWorkflowGraph(
        this.doc,
        entryStep.id,
        this.workingDir,
        this.baseDir,
        this.snapshot.varValues,
        baseExtraCtx,
        0,
        true,
        initialCompleted,
      );

      this.completedSteps.clear();
      for (const id of result.completedSteps) this.completedSteps.add(id);
      this.stepRunCounts.clear();
      for (const [k, v] of result.stepRunCounts.entries()) this.stepRunCounts.set(k, v);
      this.edgeRetryCounts.clear();
      for (const [k, v] of result.retryCounts.entries()) this.edgeRetryCounts.set(k, v);

      if (this.abortController.signal.aborted || result.aborted) {
        this.snapshot.status = "aborted";
        this.snapshot.resumable = true;
      } else if (result.ok && result.terminal === "END") {
        this.snapshot.status = "completed";
        this.snapshot.resumable = false;
        this.log(null, "Workflow completed cleanly (END).", "success");
      } else if (result.terminal === "HUMAN_ESCALATION") {
        this.snapshot.status = "failed";
        this.snapshot.resumable = true;
        this.log(
          null,
          `Workflow escalated to human: ${result.reason || "Retry budget exhausted"}`,
          "warn",
        );
      } else {
        this.snapshot.status = "failed";
        this.snapshot.resumable = true;
        this.log(
          null,
          `Workflow ended with ${result.terminal || "ABORT"}: ${result.reason || "Step failed"}`,
          "error",
        );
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

    const res = await this.runWorkflowGraph(
      subDoc,
      subEntry.id,
      this.workingDir,
      path.dirname(subPath),
      subVars,
      subExtraCtx,
      depth,
      false,
    );
    if (!res.ok || (res.terminal && res.terminal !== "END")) {
      return { ok: false, error: res.reason || `Sub-workflow ended with ${res.terminal}` };
    }
    return { ok: true };
  }

  private async executeSingleStep(
    doc: WorkflowDoc,
    step: WorkflowStep,
    ctx: WorkflowGraphRunStepContext<PendingRetryState>,
    cwd: string,
    baseDir: string,
    varValues: Record<string, string>,
    extraCtx: EngineExtraCtx,
    depth: number,
    trackOnSnapshot: boolean,
    activeRunTokenByStep: Map<string, number>,
  ): Promise<WorkflowGraphStepResult> {
    if (this.abortController.signal.aborted) {
      return { outcome: "abort", reason: "Run stopped by user" };
    }

    const stepStartMs = Date.now();
    activeRunTokenByStep.set(step.id, ctx.runToken);

    const retryState = ctx.retryContext;
    const effectiveStep: WorkflowStep = retryState?.escalatedExecutor
      ? { ...step, executor: retryState.escalatedExecutor }
      : step;

    const timeoutSec = Math.max(1, Number(effectiveStep.executor?.budget?.timeoutSec) || 300);
    if (trackOnSnapshot) {
      this.stepRunCounts.set(step.id, (this.stepRunCounts.get(step.id) || 0) + 1);
      this.currentStepId = step.id;
      this.snapshot.stepStatus[step.id] = "running";
      this.persistCheckpoint();
      this.emit();
    }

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
      if (this.mode === "dry-run") {
        const minMs = depth > 0 ? DRY_RUN_MIN_SUBSTEP_MS : DRY_RUN_MIN_STEP_MS;
        const aborted = await waitMinimumDuration(stepStartMs, minMs, {
          isAborted: () => this.abortController.signal.aborted,
          sleepFn: (ms) => sleep(ms, this.abortController.signal),
        });
        if (aborted) return { outcome: "abort", reason: "Run stopped by user" };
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
        const minMs = depth > 0 ? DRY_RUN_MIN_SUBSTEP_MS : DRY_RUN_MIN_STEP_MS;
        const aborted = await waitMinimumDuration(stepStartMs, minMs, {
          isAborted: () => this.abortController.signal.aborted,
          sleepFn: (ms) => sleep(ms, this.abortController.signal),
        });
        if (aborted) return { outcome: "abort", reason: "Run stopped by user" };
        this.log(
          step.id,
          `[Dry-run] Simulated step "${effectiveStep.name || step.id}" (${(minMs / 1000).toFixed(1)}s · inputs present=${preCheck.presentInputs.length}, missing=${preCheck.missingInputs.length})`,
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
      return { outcome: "abort", reason: "Run stopped by user" };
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
            return { outcome: "abort", reason: "Run stopped by user" };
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

    const isCurrentForStep = activeRunTokenByStep.get(step.id) === ctx.runToken;

    if (stepOk) {
      if (trackOnSnapshot && isCurrentForStep) {
        this.completedSteps.add(step.id);
        for (const failEdge of normalizeArray(step.transitions?.on_fail)) {
          if (failEdge?.bounds?.scope === "per_attempt") {
            const edgeKey = failEdge.id || `${step.id}->${failEdge.goto || ""}`;
            this.edgeRetryCounts.delete(edgeKey);
          }
        }
        this.snapshot.stepStatus[step.id] = "passed";
        this.persistCheckpoint();
        this.emit();
      }
      return {
        outcome: "passed",
        evalCtx,
        verificationResults: verificationCtx,
        humanComment,
        outCtx,
      };
    }

    if (trackOnSnapshot && isCurrentForStep) {
      this.snapshot.stepStatus[step.id] = "failed";
      this.persistCheckpoint();
      this.emit();
    }
    return {
      outcome: "failed",
      evalCtx,
      reason: failureReason || `Step "${step.id}" failed`,
      verificationResults: verificationCtx,
      humanComment,
      outCtx,
    };
  }

  private async runWorkflowGraph(
    doc: WorkflowDoc,
    startStepId: string,
    cwd: string,
    baseDir: string,
    varValues: Record<string, string>,
    extraCtx: EngineExtraCtx,
    depth: number,
    trackOnSnapshot: boolean,
    initialCompletedSteps?: Iterable<string>,
  ): Promise<WorkflowGraphResult> {
    const activeRunTokenByStep = new Map<string, number>();

    return executeWorkflowGraph<WorkflowStep, PendingRetryState>(doc, {
      startStepId,
      initialCompletedSteps: trackOnSnapshot ? initialCompletedSteps : undefined,
      initialRetryCounts: trackOnSnapshot ? this.edgeRetryCounts : undefined,
      initialStepRunCounts: trackOnSnapshot ? this.stepRunCounts : undefined,
      maxTotalExecutions: MAX_STEPS_PER_RUN,
      isAborted: () => this.abortController.signal.aborted,

      onResumeSkip: async (step) => {
        this.log(step.id, `Resuming: skipping already-completed step "${step.id}".`, "info");
        const outCtx = await loadStepOutputsContext(
          step as unknown as EngineWorkflowStep,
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
        if (!extraCtx.steps[step.id]) {
          extraCtx.steps[step.id] = { outputs: mergedOutputs, commits: [] };
        }
        const evalCtx = {
          outputs: mergedOutputs,
          steps: extraCtx.steps,
          verification: {},
          vars: varValues,
          decision: {},
          trigger: extraCtx.trigger,
        };
        const nextPass = await selectPassEdge(step as unknown as EngineWorkflowStep, evalCtx);
        return { nextPass };
      },

      runStep: (step, ctx) =>
        this.executeSingleStep(
          doc,
          step,
          ctx,
          cwd,
          baseDir,
          varValues,
          extraCtx,
          depth,
          trackOnSnapshot,
          activeRunTokenByStep,
        ),

      onRetry: async ({
        fromStep,
        failEdge,
        targetStep,
        attempt,
        max,
        reason,
        humanComment,
        verificationResults,
      }) => {
        if (trackOnSnapshot) {
          const edgeKey = failEdge.id || `${fromStep.id}->${failEdge.goto || ""}`;
          this.edgeRetryCounts.set(edgeKey, attempt);
        }

        // Resolve escalation (`model` + `effort: "+1"`) using live provider efforts if available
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
              attempt,
            };
          }
        }

        let injected = { lines: [] as string[], injectedFiles: [] as InjectedFileEntry[] };
        if (failEdge.inject) {
          injected = await resolveInjectPayload(failEdge, {
            step: fromStep as unknown as EngineWorkflowStep,
            cwd,
            varValues,
            readFile: readFileAsync,
            verificationResults,
            humanComment,
            extraCtx,
          });
        }

        this.log(
          fromStep.id,
          `Retrying ${fromStep.id} -> ${failEdge.goto} (attempt ${attempt}${max ? `/${max}` : ""})`,
          "warn",
        );

        return {
          retryContext: {
            attempt,
            max: max ?? undefined,
            fromStep: fromStep.id,
            reason,
            humanComment,
            inject: injected.lines,
          },
          escalatedExecutor,
          injectedFiles: injected.injectedFiles,
        };
      },

      onExhausted: async ({ fromStep, failEdge, target, max, reason }) => {
        const edgeLabel = failEdge?.id || failEdge?.goto || fromStep.id;
        if (max !== null) {
          this.log(
            fromStep.id,
            `Retry loop "${edgeLabel}" exhausted (${max}) -> ${target}`,
            "warn",
          );
        } else {
          this.log(
            fromStep.id,
            `Step "${fromStep.id}" escalated -> ${target}${reason ? `: ${reason}` : ""}`,
            "warn",
          );
        }

        if (target === "HUMAN_ESCALATION") {
          const retryTarget =
            failEdge?.goto && !TERMINAL_STATES.has(failEdge.goto) ? failEdge.goto : null;
          const message =
            max !== null && retryTarget
              ? `Retry loop "${edgeLabel}" exhausted (${max} attempts). Approve to retry "${retryTarget}" once more, or Reject to halt.`
              : `Step "${fromStep.id}" requested human escalation${reason ? `: ${reason}` : ""}. Approve to continue, or Reject to halt.`;

          const decisionRes = await this.waitForHumanGate(fromStep.id, {
            gateId: "human_escalation",
            message,
          });
          if (this.abortController.signal.aborted) {
            return "abort";
          }
          if (decisionRes.decision === "approve") {
            if (retryTarget) {
              return {
                goto: retryTarget,
                retryContext: {
                  retryContext: {
                    attempt: (max ?? 0) + 1,
                    max: max ?? undefined,
                    fromStep: fromStep.id,
                    reason,
                    humanComment: decisionRes.comment || "",
                  },
                  escalatedExecutor: null,
                  injectedFiles: [],
                },
              };
            }
            if (trackOnSnapshot) {
              this.completedSteps.add(fromStep.id);
              this.snapshot.stepStatus[fromStep.id] = "passed";
              this.persistCheckpoint();
              this.emit();
            }
            return "continue";
          }
          return "abort";
        }

        if (target === "END") {
          return { goto: "END" };
        }
        if (TERMINAL_STATES.has(target)) {
          return "abort";
        }
        return { goto: target };
      },

      onBoundsExceeded: ({ step, max }) => {
        const msg = `Step "${step.id}" exceeded bounds.max (${max})`;
        this.log(step.id, msg, "error");
        if (trackOnSnapshot && step.id in this.snapshot.stepStatus) {
          this.snapshot.stepStatus[step.id] = "failed";
          this.persistCheckpoint();
          this.emit();
        }
        return "abort";
      },

      onFork: (fromStep, targets) => {
        this.log(fromStep.id, `Forking parallel branches: ${targets.join(", ")}`, "info");
      },

      onJoinWait: (joinStep, waitingParents) => {
        this.log(
          joinStep.id,
          `Waiting at parallel join "${joinStep.id}" for: ${waitingParents.join(", ")}`,
          "info",
        );
      },

      onJoinReady: (joinStep, joinMode, arrivedParents) => {
        this.log(
          joinStep.id,
          `Parallel join (${joinMode}) converged at "${joinStep.id}" (${arrivedParents.join(", ")}).`,
          "info",
        );
      },

      onResetDownstream: (_targetId, downstreamSet) => {
        for (const dsId of downstreamSet) {
          activeRunTokenByStep.delete(dsId);
          if (trackOnSnapshot) {
            this.completedSteps.delete(dsId);
            if (dsId in this.snapshot.stepStatus) {
              this.snapshot.stepStatus[dsId] = "idle";
            }
          }
        }
        if (trackOnSnapshot) {
          this.persistCheckpoint();
          this.emit();
        }
      },
    });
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
  private readonly autoScheduleEnabledByWorkspace = new Map<string, boolean>();
  private readonly cronFiredBuckets = new Map<string, number>();
  private cronTimer: ReturnType<typeof setInterval> | null = null;
  private webhookServer: http.Server | null = null;
  private webhookPort: number | null = null;

  trackWorkspace(workspaceKey: string, cwd: string, workspaceId?: string, paseo?: PaseoApi): void {
    const existing = this.trackedWorkspaces.get(workspaceKey);
    this.trackedWorkspaces.set(workspaceKey, {
      workspaceId: workspaceId ?? existing?.workspaceId,
      cwd: path.resolve(cwd),
      paseo: paseo ?? existing?.paseo,
    });
  }

  isAutoScheduleEnabled(workspaceKey: string, cwd?: string): boolean {
    const direct = this.autoScheduleEnabledByWorkspace.get(workspaceKey);
    if (typeof direct === "boolean") return direct;

    const resolvedCwd = cwd
      ? path.resolve(cwd)
      : this.trackedWorkspaces.get(workspaceKey)?.cwd;
    if (resolvedCwd) {
      const byCwd = this.autoScheduleEnabledByWorkspace.get(resolvedCwd);
      if (typeof byCwd === "boolean") return byCwd;
      for (const [k, ws] of this.trackedWorkspaces.entries()) {
        if (ws.cwd === resolvedCwd && this.autoScheduleEnabledByWorkspace.has(k)) {
          return this.autoScheduleEnabledByWorkspace.get(k)!;
        }
      }
    }

    return true;
  }

  toggleAutoSchedule(workspaceKey: string, enabled?: boolean, cwd?: string): boolean {
    const current = this.isAutoScheduleEnabled(workspaceKey, cwd);
    const next = typeof enabled === "boolean" ? enabled : !current;
    this.autoScheduleEnabledByWorkspace.set(workspaceKey, next);

    const resolvedCwd = cwd
      ? path.resolve(cwd)
      : this.trackedWorkspaces.get(workspaceKey)?.cwd;
    if (resolvedCwd) {
      if (this.autoScheduleEnabledByWorkspace.has(resolvedCwd)) {
        this.autoScheduleEnabledByWorkspace.set(resolvedCwd, next);
      }
      for (const [k, ws] of this.trackedWorkspaces.entries()) {
        if (ws.cwd === resolvedCwd) {
          this.autoScheduleEnabledByWorkspace.set(k, next);
        }
      }
    }

    return next;
  }

  testTrigger(params: TestTriggerParams): TriggerActionResult {
    const resolvedCwd = path.resolve(params.cwd);
    this.trackWorkspace(params.workspaceKey, resolvedCwd, params.workspaceId, params.paseo);
    const autoScheduleEnabled = this.isAutoScheduleEnabled(params.workspaceKey, resolvedCwd);

    let resolvedDoc: WorkflowDoc | null = params.doc ?? null;
    let resolvedFilePath: string | undefined = params.filePath
      ? path.resolve(params.filePath)
      : undefined;

    if (!resolvedDoc && resolvedFilePath) {
      try {
        resolvedDoc = loadWorkflowFile(resolvedFilePath).doc;
      } catch (err) {
        return {
          ok: false,
          autoScheduleEnabled,
          message: `Failed to load workflow file: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    if (!resolvedDoc) {
      const discovered = discoverTriggers(resolvedCwd);
      const firstPath =
        discovered.schedules[0]?.filePath ?? discovered.webhooks[0]?.filePath;
      if (firstPath) {
        try {
          resolvedFilePath = path.resolve(firstPath);
          resolvedDoc = loadWorkflowFile(resolvedFilePath).doc;
        } catch (err) {
          return {
            ok: false,
            autoScheduleEnabled,
            message: `Failed to load triggered workflow: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }
    }

    if (!resolvedDoc || !Array.isArray(resolvedDoc.steps) || resolvedDoc.steps.length === 0) {
      return {
        ok: false,
        autoScheduleEnabled,
        message: "No workflow document with steps was found for test trigger.",
      };
    }

    const triggerStep =
      resolvedDoc.steps.find(
        (s) => s.trigger?.type === "schedule" || s.trigger?.type === "webhook",
      ) ?? resolvedDoc.steps[0];
    const triggerKind: "schedule" | "webhook" =
      triggerStep?.trigger?.type === "webhook" ? "webhook" : "schedule";
    const firedAt = new Date().toISOString();
    const syntheticPayload: Record<string, unknown> = {
      trigger: triggerKind,
      test: true,
      firedAt,
      ...(triggerStep?.trigger?.cron ? { cron: triggerStep.trigger.cron } : {}),
      ...(triggerStep?.trigger?.path ? { path: triggerStep.trigger.path } : {}),
      ...(triggerStep?.trigger?.event ? { event: triggerStep.trigger.event } : {}),
    };
    const mode: RunMode = params.mode ?? "dry-run";

    const started = this.startRun({
      paseo: params.paseo,
      workspaceKey: params.workspaceKey,
      workspaceId: params.workspaceId,
      cwd: resolvedCwd,
      filePath: resolvedFilePath,
      doc: resolvedDoc,
      mode,
      provider: params.provider,
      startStepId: triggerStep?.id,
      triggerPayload: syntheticPayload,
    });

    return {
      ok: true,
      autoScheduleEnabled,
      runId: started.runId,
      message: `Test ${triggerKind} trigger fired (${mode}) at ${firedAt}.`,
    };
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

    const prevSnapshot = this.lastSnapshots.get(params.workspaceKey) ?? null;
    const prev = this.controllers.get(params.workspaceKey);
    if (prev) {
      prev.detach();
      if (prev.isRunning()) {
        prev.stop();
      }
    }

    const checkpoint = params.resume ? loadCheckpoint(params.cwd) : null;
    const ctrl = new WorkspaceRunController(
      params,
      checkpoint,
      (snap) => {
        if (this.controllers.get(params.workspaceKey) !== ctrl) return;
        this.broadcast(params.workspaceKey, snap);
      },
      prevSnapshot,
    );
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

  resetRun(workspaceKey: string): RunSnapshot {
    const ctrl = this.controllers.get(workspaceKey);
    if (ctrl) {
      ctrl.detach();
      if (ctrl.isRunning()) ctrl.stop();
      this.controllers.delete(workspaceKey);
    }
    const prev = this.lastSnapshots.get(workspaceKey);
    const cleared: RunSnapshot = {
      runId: `idle_${Date.now()}`,
      workflowId: prev?.workflowId || "",
      filePath: prev?.filePath,
      mode: prev?.mode || "dry-run",
      status: "idle",
      stepStatus: {},
      stepAgents: {},
      stepEscalation: {},
      humanPrompts: {},
      logs: [],
      varValues: prev?.varValues ? { ...prev.varValues } : {},
      resumable: false,
      updatedAt: new Date().toISOString(),
    };
    this.broadcast(workspaceKey, cleared);
    return cleared;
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

    // Prefer entries with an explicit workspaceId so duplicate cwd registrations don't double-fire.
    const orderedWorkspaces = Array.from(this.trackedWorkspaces.entries()).sort((a, b) => {
      const aHasId = a[1].workspaceId ? 1 : 0;
      const bHasId = b[1].workspaceId ? 1 : 0;
      return bHasId - aHasId;
    });
    const processedCwds = new Set<string>();

    for (const [workspaceKey, ws] of orderedWorkspaces) {
      if (!ws.paseo) continue;
      if (processedCwds.has(ws.cwd)) continue;
      processedCwds.add(ws.cwd);
      if (!this.isAutoScheduleEnabled(workspaceKey, ws.cwd)) continue;
      const existing = this.controllers.get(workspaceKey);
      if (existing && existing.isRunning()) continue;

      const { schedules } = discoverTriggers(ws.cwd);
      for (const sched of schedules) {
        if (!matchesCron(sched.cron, now, sched.timezone ?? null)) continue;
        const dedupKey = `${ws.cwd}:${sched.workflowId}:${sched.stepId}:${minuteBucket}`;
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
            triggerPayload: {
              trigger: "schedule",
              test: false,
              firedAt: now.toISOString(),
              cron: sched.cron,
            },
          });
        } catch {
          // ignore broken scheduled yaml
        }
      }
    }
  }

  getWebhookBaseUrl(): string | null {
    return this.webhookPort ? `http://127.0.0.1:${this.webhookPort}` : null;
  }

  startWebhookServer(preferredPort = 0): void {
    if (this.webhookServer) return;
    const server = http.createServer((req, res) => {
      void this.handleWebhookHttpRequest(req, res);
    });
    server.on("error", () => {
      this.webhookPort = null;
      this.webhookServer = null;
    });
    server.listen(preferredPort, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr === "object" && typeof addr.port === "number") {
        this.webhookPort = addr.port;
      }
    });
    const unrefFn = (server as unknown as { unref?: () => void } | null)?.unref;
    if (typeof unrefFn === "function") {
      unrefFn.call(server);
    }
    this.webhookServer = server;
  }

  private async handleWebhookHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const sendJson = (status: number, body: Record<string, unknown>) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(body));
    };

    const method = (req.method || "GET").toUpperCase();
    const rawUrl = req.url || "/";
    let reqPath = "/";
    try {
      reqPath = new URL(rawUrl, "http://127.0.0.1").pathname;
    } catch {
      reqPath = rawUrl.split("?")[0] || "/";
    }
    const normPath = (p: string) => {
      const s = String(p || "").trim();
      if (!s) return "/";
      const withLeading = s.startsWith("/") ? s : `/${s}`;
      return withLeading.length > 1 ? withLeading.replace(/\/+$/, "") : withLeading;
    };
    const targetPath = normPath(reqPath);

    if (method === "GET" && targetPath === "/health") {
      sendJson(200, { ok: true, webhookBaseUrl: this.getWebhookBaseUrl() });
      return;
    }

    if (method !== "POST") {
      sendJson(405, { ok: false, error: "Only POST requests are supported for webhook triggers." });
      return;
    }

    const MAX_BODY_BYTES = 1024 * 1024;
    let bodyText = "";
    try {
      bodyText = await new Promise<string>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let tooLarge = false;
        req.on("data", (chunk: Buffer | string) => {
          if (tooLarge) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.length;
          if (total > MAX_BODY_BYTES) {
            tooLarge = true;
            reject(new Error("PAYLOAD_TOO_LARGE"));
            return;
          }
          chunks.push(buf);
        });
        req.on("end", () => {
          if (!tooLarge) resolve(Buffer.concat(chunks).toString("utf8"));
        });
        req.on("error", reject);
      });
    } catch (err) {
      if (err instanceof Error && err.message === "PAYLOAD_TOO_LARGE") {
        sendJson(413, { ok: false, error: "Webhook payload exceeds 1MB limit." });
        return;
      }
      sendJson(400, { ok: false, error: "Failed to read webhook request body." });
      return;
    }

    let parsedPayload: unknown = {};
    if (bodyText.trim()) {
      try {
        parsedPayload = JSON.parse(bodyText);
      } catch {
        parsedPayload = { rawBody: bodyText };
      }
    }

    const orderedWorkspaces = Array.from(this.trackedWorkspaces.entries()).sort((a, b) => {
      const aHasId = a[1].workspaceId ? 1 : 0;
      const bHasId = b[1].workspaceId ? 1 : 0;
      return bHasId - aHasId;
    });
    const checkedCwds = new Set<string>();

    for (const [workspaceKey, ws] of orderedWorkspaces) {
      if (!ws.paseo) continue;
      if (checkedCwds.has(ws.cwd)) continue;
      checkedCwds.add(ws.cwd);

      const { webhooks } = discoverTriggers(ws.cwd);
      const match = webhooks.find((wh) => normPath(wh.path) === targetPath);
      if (!match) continue;

      try {
        const loaded = loadWorkflowFile(match.filePath);
        const started = this.startRun({
          paseo: ws.paseo,
          workspaceKey,
          workspaceId: ws.workspaceId,
          cwd: ws.cwd,
          filePath: match.filePath,
          doc: loaded.doc,
          mode: "live",
          startStepId: match.stepId,
          triggerPayload: {
            trigger: "webhook",
            test: false,
            firedAt: new Date().toISOString(),
            path: match.path,
            ...(match.event ? { event: match.event } : {}),
            payload: parsedPayload,
          },
        });
        sendJson(202, {
          ok: true,
          runId: started.runId,
          workflowId: match.workflowId,
          stepId: match.stepId,
          path: match.path,
        });
        return;
      } catch (err) {
        sendJson(500, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
    }

    sendJson(404, {
      ok: false,
      error: `No webhook trigger registered for path "${targetPath}".`,
    });
  }

  async dispose(): Promise<void> {
    if (this.cronTimer) {
      clearInterval(this.cronTimer);
      this.cronTimer = null;
    }
    if (this.webhookServer) {
      const srv = this.webhookServer;
      this.webhookServer = null;
      this.webhookPort = null;
      await new Promise<void>((resolve) => {
        try {
          srv.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
    for (const ctrl of this.controllers.values()) {
      if (ctrl.isRunning()) ctrl.stop();
    }
    this.controllers.clear();
    this.subscribers.clear();
    this.trackedWorkspaces.clear();
    this.autoScheduleEnabledByWorkspace.clear();
  }
}
