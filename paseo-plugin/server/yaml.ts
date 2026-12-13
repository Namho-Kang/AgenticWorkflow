/// <reference types="node" />
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ResumableRun,
  RunLifecycleStatus,
  RunMode,
  ScheduleTriggerInfo,
  StepEscalationInfo,
  StepStatus,
  StepTerminalRef,
  WebhookTriggerInfo,
  WorkflowDiagnostic,
  WorkflowDoc,
  WorkflowStep,
  WorkflowSummary,
} from "../shared/contracts";
import {
  ALLOWED_EFFORTS,
  ALLOWED_MODEL_POLICIES,
  ALLOWED_STEP_KEYS,
  ALLOWED_TOP_KEYS,
  ALLOWED_TRIGGER_TYPES,
  ALLOWED_VER_TYPES,
  ESCALATE_EFFORTS,
  RUNTIME_REGISTRY,
  SPEC_VERSION,
  SPEC_VERSION_PATTERN,
  STEP_ID_PATTERN,
  TERMINAL_STATES,
} from "../shared/spec-meta.js";
import {
  parseYaml as coreParseYaml,
  stringifyYaml as coreStringifyYaml,
  validateWorkflowDoc as coreValidateWorkflowDoc,
} from "../shared/yaml-core.js";

let cachedDefaultSpecVersion: string | null = null;

/**
 * Reads default `specVersion` dynamically from `spec/workflow.schema.json`
 * if reachable, falling back to `SPEC_VERSION` from shared `spec-meta`.
 */
export function getDefaultSpecVersion(cwd?: string): string {
  if (cachedDefaultSpecVersion && !cwd) return cachedDefaultSpecVersion;

  const candidates: string[] = [];
  if (cwd) {
    candidates.push(path.resolve(cwd, "spec", "workflow.schema.json"));
  }
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(path.resolve(here, "..", "..", "spec", "workflow.schema.json"));
  } catch {
    // ignore if import.meta.url is non-file in a bundled host
  }
  candidates.push(path.resolve(process.cwd(), "spec", "workflow.schema.json"));

  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const parsed = JSON.parse(fs.readFileSync(candidate, "utf8")) as {
        properties?: { specVersion?: { default?: unknown; const?: unknown } };
      };
      const ver = parsed?.properties?.specVersion?.default ?? parsed?.properties?.specVersion?.const;
      if (typeof ver === "string" && SPEC_VERSION_PATTERN.test(ver)) {
        cachedDefaultSpecVersion = ver;
        return ver;
      }
    } catch {
      // keep trying
    }
  }

  return cachedDefaultSpecVersion ?? SPEC_VERSION;
}

export function parseYaml(text: string): unknown {
  return coreParseYaml(text);
}

export function stringifyYaml(doc: unknown): string {
  return coreStringifyYaml(doc);
}

export function validateWorkflowDoc(doc: unknown, cwd?: string): WorkflowDiagnostic[] {
  return coreValidateWorkflowDoc(doc, {
    registry: RUNTIME_REGISTRY,
    defaultSpecVersion: getDefaultSpecVersion(cwd),
    specVersionPattern: SPEC_VERSION_PATTERN,
    stepIdPattern: STEP_ID_PATTERN,
    terminalStates: TERMINAL_STATES,
    allowedTopKeys: ALLOWED_TOP_KEYS,
    allowedStepKeys: ALLOWED_STEP_KEYS,
    allowedTriggerTypes: ALLOWED_TRIGGER_TYPES,
    allowedVerTypes: ALLOWED_VER_TYPES,
    allowedModelPolicies: ALLOWED_MODEL_POLICIES,
    allowedEfforts: ALLOWED_EFFORTS,
    escalateEfforts: ESCALATE_EFFORTS,
  });
}

// ---------------------------------------------------------------------------
// Workflow Discovery, Atomic Save & Trigger Scanning
// ---------------------------------------------------------------------------

export function slugifyWorkflowId(raw: string): string {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "workflow";
}

function normalizeDocDefaults(raw: unknown, cwd?: string): WorkflowDoc {
  const obj = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<
    string,
    unknown
  >;
  const meta = (
    obj.metadata && typeof obj.metadata === "object" && !Array.isArray(obj.metadata)
      ? obj.metadata
      : {}
  ) as Record<string, unknown>;
  const steps = Array.isArray(obj.steps) ? obj.steps : [];

  return {
    ...(obj as Partial<WorkflowDoc>),
    specVersion:
      typeof obj.specVersion === "string" && obj.specVersion.trim()
        ? obj.specVersion.trim()
        : getDefaultSpecVersion(cwd),
    kind: typeof obj.kind === "string" && obj.kind.trim() ? obj.kind.trim() : "AgenticWorkflow",
    metadata: {
      ...meta,
      id: typeof meta.id === "string" && meta.id.trim() ? meta.id.trim() : "untitled-workflow",
    },
    steps: steps as WorkflowStep[],
  };
}

function listYamlFilesInDir(dir: string): string[] {
  try {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [];
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.ya?ml$/i.test(e.name))
      .map((e) => path.join(dir, e.name))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

export interface DiscoveredWorkflowEntry {
  summary: WorkflowSummary;
  doc: WorkflowDoc;
}

export function discoverWorkflows(cwd: string): {
  cwd: string;
  folder: string;
  files: WorkflowSummary[];
  entries: DiscoveredWorkflowEntry[];
} {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const folder = path.join(resolvedCwd, ".agenticWorkflows");

  const candidatePaths: string[] = [];
  const seen = new Set<string>();
  const addPath = (p: string) => {
    const abs = path.resolve(p);
    if (!seen.has(abs)) {
      seen.add(abs);
      candidatePaths.push(abs);
    }
  };

  for (const p of listYamlFilesInDir(folder)) addPath(p);
  for (const p of listYamlFilesInDir(path.join(resolvedCwd, "local-workflows"))) addPath(p);
  const exampleFile = path.join(resolvedCwd, "examples", "workflow.yaml");
  if (fs.existsSync(exampleFile)) {
    try {
      if (fs.statSync(exampleFile).isFile()) addPath(exampleFile);
    } catch {
      // ignore
    }
  }

  const entries: DiscoveredWorkflowEntry[] = [];
  for (const filePath of candidatePaths) {
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = parseYaml(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const rec = parsed as Record<string, unknown>;
      if (rec.kind && rec.kind !== "AgenticWorkflow") continue;
      if (!Array.isArray(rec.steps)) continue;

      const doc = normalizeDocDefaults(rec, resolvedCwd);
      const fileName = path.basename(filePath);
      const stem = fileName.replace(/\.ya?ml$/i, "");
      const id = String(doc.metadata?.id || stem).trim() || stem;
      const name = String(doc.metadata?.name || id).trim();
      const firstEntry =
        doc.steps.find(
          (s) => s?.trigger?.type && ["manual", "schedule", "webhook"].includes(s.trigger.type),
        ) ?? doc.steps[0];
      const triggerType = firstEntry?.trigger?.type || "manual";

      entries.push({
        doc,
        summary: {
          id,
          name,
          filePath,
          fileName,
          triggerType,
          stepCount: doc.steps.length,
        },
      });
    } catch {
      // skip unreadable/non-workflow yaml
    }
  }

  return {
    cwd: resolvedCwd,
    folder,
    files: entries.map((e) => e.summary),
    entries,
  };
}

export function normalizeWebhookPath(rawPath: string): string {
  let p = String(rawPath || "").trim();
  if (!p) return "";
  if (!p.startsWith("/")) p = `/${p}`;
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return p;
}

export function discoverTriggers(cwd: string): {
  schedules: ScheduleTriggerInfo[];
  webhooks: WebhookTriggerInfo[];
} {
  const { entries } = discoverWorkflows(cwd);
  const schedules: ScheduleTriggerInfo[] = [];
  const webhooks: WebhookTriggerInfo[] = [];

  for (const { summary, doc } of entries) {
    for (const step of doc.steps || []) {
      if (!step?.id || !step.trigger) continue;
      if (step.trigger.type === "schedule" && step.trigger.cron) {
        schedules.push({
          workflowId: summary.id,
          workflowName: summary.name,
          filePath: summary.filePath,
          stepId: step.id,
          cron: String(step.trigger.cron).trim(),
          timezone: step.trigger.timezone ? String(step.trigger.timezone).trim() : null,
        });
      } else if (step.trigger.type === "webhook") {
        webhooks.push({
          workflowId: summary.id,
          workflowName: summary.name,
          filePath: summary.filePath,
          stepId: step.id,
          path: normalizeWebhookPath(step.trigger.path || `/api/webhooks/${summary.id}`),
          event: step.trigger.event ? String(step.trigger.event).trim() : null,
        });
      }
    }
  }

  return { schedules, webhooks };
}

export function loadWorkflowFile(filePath: string): {
  filePath: string;
  yaml: string;
  doc: WorkflowDoc;
  diagnostics: WorkflowDiagnostic[];
} {
  const resolved = path.resolve(filePath);
  const yaml = fs.readFileSync(resolved, "utf8");
  const parsed = parseYaml(yaml);
  const doc = normalizeDocDefaults(parsed, path.dirname(resolved));
  const diagnostics = validateWorkflowDoc(parsed, path.dirname(resolved));
  return { filePath: resolved, yaml, doc, diagnostics };
}

export function writeFileAtomic(filePath: string, content: string): void {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(resolved)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`,
  );
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, resolved);
}

export function saveWorkflowAtomic(params: {
  filePath?: string;
  cwd?: string;
  doc?: WorkflowDoc;
  yaml?: string;
}): {
  filePath: string;
  yaml: string;
  doc: WorkflowDoc;
  diagnostics: WorkflowDiagnostic[];
} {
  const baseCwd = path.resolve(params.cwd || process.cwd());
  let doc: WorkflowDoc;
  let yamlText: string;

  if (typeof params.yaml === "string" && !params.doc) {
    const parsed = parseYaml(params.yaml);
    doc = normalizeDocDefaults(parsed, baseCwd);
    yamlText = params.yaml.endsWith("\n") ? params.yaml : `${params.yaml}\n`;
  } else if (params.doc) {
    doc = normalizeDocDefaults(params.doc, baseCwd);
    yamlText = stringifyYaml(doc);
  } else {
    throw new Error("saveWorkflowAtomic requires either `doc` or `yaml`.");
  }

  const slug = slugifyWorkflowId(doc.metadata?.id || doc.metadata?.name || "workflow");
  const targetPath = params.filePath
    ? path.resolve(params.filePath)
    : path.join(baseCwd, ".agenticWorkflows", `${slug}.yaml`);

  writeFileAtomic(targetPath, yamlText);
  const diagnostics = validateWorkflowDoc(doc, baseCwd);
  return { filePath: targetPath, yaml: yamlText, doc, diagnostics };
}

// ---------------------------------------------------------------------------
// Checkpoint Persistence (<cwd>/.agenticWorkflows/.runs/latest.json)
// ---------------------------------------------------------------------------

export interface RunCheckpoint {
  runId: string;
  workflowId: string;
  filePath: string | null;
  mode: RunMode;
  status: RunLifecycleStatus;
  selectedProvider: string | null;
  varValues: Record<string, string>;
  stepStatus: Record<string, StepStatus>;
  stepAgents: Record<string, StepTerminalRef>;
  stepEscalation: Record<string, StepEscalationInfo>;
  completedSteps: string[];
  stepRunCounts: Record<string, number>;
  edgeRetryCounts: Record<string, number>;
  currentStepId: string | null;
  updatedAt: string;
}

export function getCheckpointPath(cwd: string): string {
  return path.join(path.resolve(cwd || process.cwd()), ".agenticWorkflows", ".runs", "latest.json");
}

export function loadCheckpoint(cwd: string): RunCheckpoint | null {
  try {
    const file = getCheckpointPath(cwd);
    if (!fs.existsSync(file)) return null;
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<RunCheckpoint>;
    if (!raw || typeof raw !== "object" || !raw.runId || !raw.workflowId) return null;
    return {
      runId: String(raw.runId),
      workflowId: String(raw.workflowId),
      filePath: typeof raw.filePath === "string" ? raw.filePath : null,
      mode: raw.mode === "live" ? "live" : "dry-run",
      status: raw.status || "failed",
      selectedProvider: typeof raw.selectedProvider === "string" ? raw.selectedProvider : null,
      varValues: raw.varValues && typeof raw.varValues === "object" ? raw.varValues : {},
      stepStatus: raw.stepStatus && typeof raw.stepStatus === "object" ? raw.stepStatus : {},
      stepAgents: raw.stepAgents && typeof raw.stepAgents === "object" ? raw.stepAgents : {},
      stepEscalation:
        raw.stepEscalation && typeof raw.stepEscalation === "object" ? raw.stepEscalation : {},
      completedSteps: Array.isArray(raw.completedSteps) ? raw.completedSteps : [],
      stepRunCounts:
        raw.stepRunCounts && typeof raw.stepRunCounts === "object" ? raw.stepRunCounts : {},
      edgeRetryCounts:
        raw.edgeRetryCounts && typeof raw.edgeRetryCounts === "object" ? raw.edgeRetryCounts : {},
      currentStepId: typeof raw.currentStepId === "string" ? raw.currentStepId : null,
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function loadResumableRun(cwd: string): ResumableRun | null {
  const cp = loadCheckpoint(cwd);
  if (!cp) return null;
  if (cp.status === "completed") return null;
  return {
    workflowId: cp.workflowId,
    filePath: cp.filePath || "",
    runId: cp.runId,
    updatedAt: cp.updatedAt,
  };
}

export function saveCheckpoint(cwd: string, checkpoint: RunCheckpoint): void {
  try {
    const file = getCheckpointPath(cwd);
    writeFileAtomic(file, `${JSON.stringify(checkpoint, null, 2)}\n`);
  } catch {
    // non-fatal checkpoint write failure
  }
}
