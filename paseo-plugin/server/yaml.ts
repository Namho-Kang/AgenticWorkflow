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

const TERMINAL_STATES = new Set(["END", "ABORT", "HUMAN_ESCALATION"]);
const ALLOWED_TOP_KEYS = new Set([
  "specVersion",
  "kind",
  "orchestration",
  "metadata",
  "workspace",
  "steps",
]);
const ALLOWED_STEP_KEYS = new Set([
  "id",
  "name",
  "assignee",
  "uses",
  "with",
  "bounds",
  "trigger",
  "execution",
  "instructions",
  "custom_instructions",
  "retry_instruction",
  "inputs",
  "executor",
  "verification",
  "outputs",
  "transitions",
]);
const ALLOWED_TRIGGER_TYPES = new Set(["manual", "after_step", "webhook", "schedule"]);
const ALLOWED_VER_TYPES = new Set(["deterministic", "judge", "human"]);
const ALLOWED_MODEL_POLICIES = new Set(["fast", "balanced", "reasoning"]);
const STANDARD_EFFORTS = new Set([
  "orchestrator",
  "auto",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultracode",
]);
const SPEC_VERSION_PATTERN = /^\d+\.\d+$/;

const TOP_KEY_ORDER = [
  "specVersion",
  "kind",
  "orchestration",
  "metadata",
  "workspace",
  "steps",
];
const METADATA_KEY_ORDER = ["id", "name", "version", "description"];
const WORKSPACE_KEY_ORDER = ["dir", "variables", "variableOptions", "assignees", "artifactRoot"];
const STEP_KEY_ORDER = [
  "id",
  "name",
  "assignee",
  "uses",
  "with",
  "bounds",
  "trigger",
  "execution",
  "inputs",
  "executor",
  "instructions",
  "custom_instructions",
  "retry_instruction",
  "verification",
  "outputs",
  "transitions",
];

let cachedDefaultSpecVersion: string | null = null;

/**
 * Reads default `specVersion` dynamically from `spec/workflow.schema.json`
 * if reachable, falling back to `"0.4"`.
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

  return cachedDefaultSpecVersion ?? "0.4";
}

// ---------------------------------------------------------------------------
// Zero-Dependency YAML Parser (AgenticWorkflow subset + block scalars)
// ---------------------------------------------------------------------------

function stripInlineComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && raw[i - 1] !== "\\") {
      inDouble = !inDouble;
    } else if (ch === "#" && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(raw[i - 1])) {
        return raw.slice(0, i).trimEnd();
      }
    }
  }
  return raw.trimEnd();
}

function splitTopLevel(str: string, delimiter = ","): string[] {
  const parts: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let depthBracket = 0;
  let depthBrace = 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && str[i - 1] !== "\\") inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === "[") depthBracket += 1;
      else if (ch === "]") depthBracket -= 1;
      else if (ch === "{") depthBrace += 1;
      else if (ch === "}") depthBrace -= 1;
      else if (ch === delimiter && depthBracket === 0 && depthBrace === 0) {
        parts.push(cur.trim());
        cur = "";
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim().length > 0) parts.push(cur.trim());
  return parts;
}

function findUnquotedColon(str: string): number {
  let inSingle = false;
  let inDouble = false;
  let depthBracket = 0;
  let depthBrace = 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && str[i - 1] !== "\\") inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === "[") depthBracket += 1;
      else if (ch === "]") depthBracket -= 1;
      else if (ch === "{") depthBrace += 1;
      else if (ch === "}") depthBrace -= 1;
      else if (ch === ":" && depthBracket === 0 && depthBrace === 0) {
        const next = str[i + 1];
        if (next === undefined || /\s/.test(next)) return i;
      }
    }
  }
  return -1;
}

function parseKey(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function parseScalar(raw: string): unknown {
  const s = raw.trim();
  if (s === "" || s === "null" || s === "~") return null;
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    const inner = s.slice(1, -1);
    return s.startsWith('"')
      ? inner.replace(/\\"/g, '"').replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\\\/g, "\\")
      : inner.replace(/''/g, "'");
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner, ",").map(parseScalar);
  }
  if (s.startsWith("{") && s.endsWith("}")) {
    const inner = s.slice(1, -1).trim();
    const obj: Record<string, unknown> = {};
    if (!inner) return obj;
    for (const pair of splitTopLevel(inner, ",")) {
      const idx = findUnquotedColon(pair);
      if (idx !== -1) {
        const k = parseKey(pair.slice(0, idx));
        const v = parseScalar(pair.slice(idx + 1));
        obj[k] = v;
      }
    }
    return obj;
  }
  return s;
}

interface ParsedLine {
  indent: number;
  text: string;
  raw: string;
  rawIndex: number;
}

export function parseYaml(text: string): unknown {
  const rawLines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  const lines: ParsedLine[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const cleaned = stripInlineComment(rawLines[i]);
    if (!cleaned.trim()) continue;
    const indent = cleaned.length - cleaned.trimStart().length;
    lines.push({ indent, text: cleaned.trim(), raw: rawLines[i], rawIndex: i });
  }

  let pos = 0;

  function readBlockScalar(minIndent: number, style: string, headerRawIndex: number): string {
    const fold = style.startsWith(">");
    const chomp = style.endsWith("-") ? "strip" : style.endsWith("+") ? "keep" : "clip";

    let baseIndent: number | null = null;
    let lastRawIndex = headerRawIndex;
    const rawBlock: string[] = [];

    // Walk rawLines directly after headerRawIndex so blank lines inside the block scalar are preserved
    let idx = headerRawIndex + 1;
    while (idx < rawLines.length) {
      const rLine = rawLines[idx];
      if (!rLine.trim()) {
        rawBlock.push("");
        lastRawIndex = idx;
        idx += 1;
        continue;
      }
      const lineIndent = rLine.length - rLine.trimStart().length;
      if (lineIndent < minIndent) {
        break;
      }
      if (baseIndent === null) {
        baseIndent = lineIndent;
      } else if (lineIndent < baseIndent) {
        break;
      }
      rawBlock.push(rLine.slice(baseIndent));
      lastRawIndex = idx;
      idx += 1;
    }

    // Advance parsed `lines` cursor past every line consumed from rawLines
    while (pos < lines.length && lines[pos].rawIndex <= lastRawIndex) {
      pos += 1;
    }

    // Trim trailing empty lines according to chomp indicator
    let trailingCount = 0;
    while (rawBlock.length > 0 && rawBlock[rawBlock.length - 1] === "") {
      rawBlock.pop();
      trailingCount += 1;
    }

    let body = fold ? rawBlock.join(" ").replace(/\s{2,}/g, "\n").trim() : rawBlock.join("\n");
    if (chomp === "keep" && trailingCount > 0) {
      body += "\n".repeat(trailingCount);
    }
    return body;
  }

  function parseBlock(minIndent: number): unknown {
    if (pos >= lines.length) return null;
    const first = lines[pos];
    if (first.indent < minIndent) return null;
    if (first.text === "-" || first.text.startsWith("- ")) {
      return parseSequence(first.indent);
    }
    return parseMapping(first.indent);
  }

  function parseSequence(seqIndent: number): unknown[] {
    const arr: unknown[] = [];
    while (pos < lines.length) {
      const line = lines[pos];
      if (line.indent !== seqIndent) break;
      if (!(line.text === "-" || line.text.startsWith("- "))) break;

      const rest = line.text === "-" ? "" : line.text.slice(2).trim();
      const headerRawIdx = line.rawIndex;
      pos += 1;

      if (!rest) {
        if (pos < lines.length && lines[pos].indent > seqIndent) {
          arr.push(parseBlock(lines[pos].indent));
        } else {
          arr.push(null);
        }
        continue;
      }

      const colonIdx = findUnquotedColon(rest);
      if (colonIdx !== -1 && !rest.startsWith("{") && !rest.startsWith("[")) {
        const item: Record<string, unknown> = {};
        const key = parseKey(rest.slice(0, colonIdx));
        const valStr = rest.slice(colonIdx + 1).trim();
        if (/^[|>][+-]?$/.test(valStr)) {
          item[key] = readBlockScalar(seqIndent + 2, valStr, headerRawIdx);
        } else if (valStr === "") {
          if (pos < lines.length && lines[pos].indent > seqIndent + 1) {
            item[key] = parseBlock(lines[pos].indent);
          } else {
            item[key] = null;
          }
        } else {
          item[key] = parseScalar(valStr);
        }

        if (pos < lines.length && lines[pos].indent > seqIndent) {
          const nestedIndent = lines[pos].indent;
          const extra = parseMapping(nestedIndent);
          Object.assign(item, extra);
        }
        arr.push(item);
      } else {
        arr.push(parseScalar(rest));
      }
    }
    return arr;
  }

  function parseMapping(mapIndent: number): Record<string, unknown> {
    const obj: Record<string, unknown> = {};
    while (pos < lines.length) {
      const line = lines[pos];
      if (line.indent !== mapIndent) break;
      if (line.text === "-" || line.text.startsWith("- ")) break;

      const colonIdx = findUnquotedColon(line.text);
      if (colonIdx === -1) {
        pos += 1;
        continue;
      }
      const key = parseKey(line.text.slice(0, colonIdx));
      const valStr = line.text.slice(colonIdx + 1).trim();
      const headerRawIdx = line.rawIndex;
      pos += 1;

      if (/^[|>][+-]?$/.test(valStr)) {
        obj[key] = readBlockScalar(mapIndent + 1, valStr, headerRawIdx);
      } else if (valStr === "") {
        if (pos < lines.length && lines[pos].indent > mapIndent) {
          obj[key] = parseBlock(lines[pos].indent);
        } else {
          obj[key] = null;
        }
      } else {
        obj[key] = parseScalar(valStr);
      }
    }
    return obj;
  }

  return parseBlock(0);
}

// ---------------------------------------------------------------------------
// Zero-Dependency YAML Serializer (Clean AgenticWorkflow field ordering)
// ---------------------------------------------------------------------------

function yamlScalar(v: unknown): string {
  if (v === null || v === undefined) return '""';
  if (typeof v === "boolean" || typeof v === "number") return String(v);
  const s = String(v);
  if (
    s === "" ||
    /^[\s:#{}\[\],&*?|<>=!%@`'"-]|[\s:]$/.test(s) ||
    /^(true|false|null|yes|no|on|off|\d+(\.\d+)?)$/i.test(s) ||
    /:\s/.test(s) ||
    /\s#/.test(s)
  ) {
    return JSON.stringify(s);
  }
  return s;
}

function orderEntries(
  obj: Record<string, unknown>,
  preferredOrder?: string[],
): Array<[string, unknown]> {
  const entries = Object.entries(obj).filter(([, v]) => v !== undefined);
  if (!preferredOrder || preferredOrder.length === 0) return entries;
  const rank = new Map(preferredOrder.map((k, idx) => [k, idx]));
  return entries.sort(([a], [b]) => {
    const ra = rank.has(a) ? rank.get(a)! : 1000;
    const rb = rank.has(b) ? rank.get(b)! : 1000;
    if (ra !== rb) return ra - rb;
    return 0;
  });
}

function formatKeyVal(
  k: string,
  v: unknown,
  indent: number,
  prefix: string,
  childOrder?: string[],
): string {
  if (typeof v === "string" && v.includes("\n")) {
    const body = v
      .split(/\r?\n/)
      .map((line) => (line === "" ? "" : `${" ".repeat(indent + 2)}${line}`))
      .join("\n");
    return `${prefix}${k}: |-\n${body}`;
  }
  if (v !== null && typeof v === "object") {
    if (Array.isArray(v) && v.length === 0) return `${prefix}${k}: []`;
    if (!Array.isArray(v) && Object.keys(v).length === 0) return `${prefix}${k}: {}`;
    const itemOrder = k === "steps" ? STEP_KEY_ORDER : undefined;
    return `${prefix}${k}:\n${dumpYamlValue(v, indent + 2, childOrder, itemOrder)}`;
  }
  return `${prefix}${k}: ${yamlScalar(v)}`;
}

function dumpYamlValue(
  val: unknown,
  indent = 0,
  objectOrder?: string[],
  arrayItemOrder?: string[],
): string {
  const pad = " ".repeat(indent);
  if (val === null || val === undefined) return "null";
  if (typeof val !== "object") return yamlScalar(val);

  if (Array.isArray(val)) {
    if (val.length === 0) return "[]";
    return val
      .map((item) => {
        if (item !== null && typeof item === "object" && !Array.isArray(item)) {
          const entries = orderEntries(item as Record<string, unknown>, arrayItemOrder);
          if (entries.length === 0) return `${pad}- {}`;
          const [firstK, firstV] = entries[0];
          const rest = entries.slice(1);
          const firstLine = formatKeyVal(firstK, firstV, indent + 2, `${pad}- `);
          const restLines = rest.map(([k, v]) =>
            formatKeyVal(k, v, indent + 2, " ".repeat(indent + 2)),
          );
          return [firstLine, ...restLines].join("\n");
        }
        return `${pad}- ${dumpYamlValue(item, indent + 2)}`;
      })
      .join("\n");
  }

  const entries = orderEntries(val as Record<string, unknown>, objectOrder);
  if (entries.length === 0) return "{}";
  return entries
    .map(([k, v]) => {
      const nextOrder =
        indent === 0 && k === "metadata"
          ? METADATA_KEY_ORDER
          : indent === 0 && k === "workspace"
            ? WORKSPACE_KEY_ORDER
            : undefined;
      return formatKeyVal(k, v, indent, pad, nextOrder);
    })
    .join("\n");
}

export function stringifyYaml(doc: unknown): string {
  return `${dumpYamlValue(doc, 0, TOP_KEY_ORDER)}\n`;
}

// ---------------------------------------------------------------------------
// Static & Semantic Graph Validator
// ---------------------------------------------------------------------------

function toArr<T>(v: T | T[] | null | undefined): T[] {
  if (!v) return [];
  return Array.isArray(v) ? v : [v];
}

export function validateWorkflowDoc(doc: unknown, cwd?: string): WorkflowDiagnostic[] {
  const diagnostics: WorkflowDiagnostic[] = [];
  const add = (severity: "error" | "warning", loc: string, message: string) => {
    diagnostics.push({ severity, path: loc, message });
  };

  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    add("error", "root", "Workflow document must be a valid YAML mapping object.");
    return diagnostics;
  }

  const d = doc as Record<string, unknown>;
  const defaultSpecVer = getDefaultSpecVersion(cwd);

  Object.keys(d).forEach((k) => {
    if (!ALLOWED_TOP_KEYS.has(k)) {
      add("warning", k, `Unknown top-level key "${k}".`);
    }
  });

  const specVer = String(d.specVersion ?? "");
  if (!SPEC_VERSION_PATTERN.test(specVer)) {
    add(
      "error",
      "specVersion",
      `Expected semantic specVersion (e.g. "${defaultSpecVer}"), got "${d.specVersion ?? "missing"}".`,
    );
  }
  if (d.kind !== "AgenticWorkflow") {
    add("error", "kind", `Expected kind "AgenticWorkflow", got "${String(d.kind ?? "missing")}".`);
  }

  const metadata = d.metadata as Record<string, unknown> | undefined;
  if (!metadata || typeof metadata !== "object" || !metadata.id) {
    add("error", "metadata.id", "Missing required metadata.id field.");
  }

  const rawSteps = d.steps;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    add("error", "steps", "Workflow must define at least one step.");
    return diagnostics;
  }

  const isDashboardMode = d.orchestration === "dashboard";
  if (
    d.orchestration !== undefined &&
    d.orchestration !== "orchestrator" &&
    d.orchestration !== "dashboard"
  ) {
    add(
      "error",
      "orchestration",
      `Invalid orchestration "${String(d.orchestration)}". Allowed: orchestrator, dashboard.`,
    );
  }

  const stepMap = new Map<string, WorkflowStep>();
  const stepIndexMap = new Map<string, number>();

  const wsObj =
    d.workspace && typeof d.workspace === "object" && !Array.isArray(d.workspace)
      ? (d.workspace as Record<string, unknown>)
      : null;
  const declaredVars = new Set<string>(
    Array.isArray(wsObj?.variables)
      ? wsObj.variables.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim())
      : [],
  );
  if (wsObj && wsObj.variableOptions !== undefined) {
    const vo = wsObj.variableOptions;
    if (!vo || typeof vo !== "object" || Array.isArray(vo)) {
      add("error", "workspace.variableOptions", "workspace.variableOptions must be a mapping of variable names to string arrays.");
    } else {
      for (const [vKey, vList] of Object.entries(vo as Record<string, unknown>)) {
        if (!Array.isArray(vList)) {
          add("error", `workspace.variableOptions.${vKey}`, `workspace.variableOptions.${vKey} must be an array of non-empty strings.`);
          continue;
        }
        vList.forEach((opt, idx) => {
          if (typeof opt !== "string" || !opt.trim()) {
            add("error", `workspace.variableOptions.${vKey}[${idx}]`, "Variable option entries must be non-empty strings.");
          }
        });
        if (declaredVars.size > 0 && !declaredVars.has(vKey)) {
          add("warning", `workspace.variableOptions.${vKey}`, `Variable "${vKey}" in variableOptions is not declared in workspace.variables.`);
        }
      }
    }
  }

  const declaredAssignees = new Set<string>();
  if (wsObj && wsObj.assignees !== undefined) {
    if (!Array.isArray(wsObj.assignees)) {
      add("error", "workspace.assignees", "workspace.assignees must be an array of non-empty strings.");
    } else {
      wsObj.assignees.forEach((a, idx) => {
        const s = typeof a === "string" ? a.trim() : "";
        if (!s) {
          add("error", `workspace.assignees[${idx}]`, "Assignee entries must be non-empty strings.");
        } else {
          declaredAssignees.add(s);
        }
      });
    }
  }

  rawSteps.forEach((rawStep, idx) => {
    const prefix = `steps[${idx}]`;
    if (!rawStep || typeof rawStep !== "object" || Array.isArray(rawStep)) {
      add("error", prefix, "Step must be a YAML mapping object.");
      return;
    }
    const step = rawStep as WorkflowStep & Record<string, unknown>;

    Object.keys(step).forEach((k) => {
      if (!ALLOWED_STEP_KEYS.has(k)) {
        add("warning", `${step.id || prefix}.${k}`, `Unknown step key "${k}".`);
      }
    });

    if (!step.id || typeof step.id !== "string") {
      add("error", `${prefix}.id`, 'Step is missing required string "id".');
      return;
    }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(step.id)) {
      add(
        "error",
        `${step.id}.id`,
        `Step ID "${step.id}" must match ^[a-zA-Z0-9][a-zA-Z0-9_-]*$.`,
      );
    }
    if (TERMINAL_STATES.has(step.id)) {
      add("error", `${step.id}.id`, `Step ID "${step.id}" is a reserved terminal keyword.`);
    }
    if (stepMap.has(step.id)) {
      add("error", `${step.id}.id`, `Duplicate step ID "${step.id}".`);
    } else {
      stepMap.set(step.id, step);
      stepIndexMap.set(step.id, idx);
    }

    if (step.assignee !== undefined && step.assignee !== null) {
      const asg = typeof step.assignee === "string" ? step.assignee.trim() : "";
      if (!asg) {
        add("error", `${step.id}.assignee`, "Step assignee must be a non-empty string when specified.");
      } else if (declaredAssignees.size > 0 && !declaredAssignees.has(asg)) {
        add("warning", `${step.id}.assignee`, `Assignee "${asg}" is not listed in workspace.assignees.`);
      }
    }

    if (step.bounds) {
      if (typeof step.bounds.max !== "number" || step.bounds.max < 1) {
        add("error", `${step.id}.bounds.max`, "Step bounds.max must be an integer >= 1.");
      }
      if (
        typeof step.bounds.min === "number" &&
        typeof step.bounds.max === "number" &&
        step.bounds.min > step.bounds.max
      ) {
        add(
          "error",
          `${step.id}.bounds`,
          `bounds.min (${step.bounds.min}) cannot exceed bounds.max (${step.bounds.max}).`,
        );
      }
    }

    if (step.trigger) {
      if (!ALLOWED_TRIGGER_TYPES.has(step.trigger.type)) {
        add(
          "error",
          `${step.id}.trigger.type`,
          `Invalid trigger type "${String(step.trigger.type)}". Allowed: manual, after_step, webhook, schedule.`,
        );
      }
      if (
        step.trigger.type === "after_step" &&
        (!Array.isArray(step.trigger.from) || step.trigger.from.length === 0)
      ) {
        add(
          "warning",
          `${step.id}.trigger.from`,
          'trigger.type is "after_step" but trigger.from is empty.',
        );
      }
      if (step.trigger.type === "webhook" && !step.trigger.event && !step.trigger.path) {
        add("warning", `${step.id}.trigger`, 'Webhook trigger should declare "event" or "path".');
      }
      if (step.trigger.type === "schedule") {
        const cronExpr = String(step.trigger.cron || "").trim();
        if (!cronExpr) {
          add(
            "error",
            `${step.id}.trigger.cron`,
            'Schedule trigger requires a 5-field "cron" expression.',
          );
        } else if (cronExpr.split(/\s+/).length !== 5) {
          add(
            "warning",
            `${step.id}.trigger.cron`,
            `Cron expression "${cronExpr}" should have 5 whitespace-separated fields.`,
          );
        }
      }
      if (step.trigger.join && step.trigger.join !== "all" && step.trigger.join !== "any") {
        add(
          "error",
          `${step.id}.trigger.join`,
          `Invalid trigger.join "${String(step.trigger.join)}". Allowed: all, any.`,
        );
      }
    }

    if (step.execution && typeof step.execution === "object") {
      const mode = step.execution.mode || "single";
      if (mode !== "single" && mode !== "for_each") {
        add(
          "error",
          `${step.id}.execution.mode`,
          `Invalid execution.mode "${String(mode)}". Allowed: single, for_each.`,
        );
      }
      if (mode === "for_each" && (!step.execution.items || !String(step.execution.items).trim())) {
        add(
          "error",
          `${step.id}.execution.items`,
          'execution.mode "for_each" must specify "items" source.',
        );
      }
      if (
        step.execution.max_concurrency !== undefined &&
        (typeof step.execution.max_concurrency !== "number" || step.execution.max_concurrency < 1)
      ) {
        add(
          "error",
          `${step.id}.execution.max_concurrency`,
          "execution.max_concurrency must be an integer >= 1.",
        );
      }
    }

    const isSubworkflow = Boolean(step.uses && String(step.uses).trim());
    if (!isSubworkflow) {
      if (!step.executor || typeof step.executor !== "object") {
        add(
          "error",
          `${step.id}.executor`,
          'Missing required executor block (or declare "uses" for a sub-workflow).',
        );
      } else {
        if (!step.executor.agent && !step.executor.role) {
          add("warning", `${step.id}.executor`, 'Executor should declare "agent" or "role".');
        }
        if (step.executor.modelPolicy && !ALLOWED_MODEL_POLICIES.has(step.executor.modelPolicy)) {
          add(
            "error",
            `${step.id}.executor.modelPolicy`,
            `Invalid modelPolicy "${String(step.executor.modelPolicy)}".`,
          );
        }
        if (isDashboardMode) {
          if (step.executor.agent === "orchestrator" || step.executor.agent === "auto") {
            add(
              "error",
              `${step.id}.executor.agent`,
              'Dashboard mode requires an explicit agent (cannot use "orchestrator").',
            );
          }
          if (step.executor.model === "orchestrator") {
            add(
              "error",
              `${step.id}.executor.model`,
              'Dashboard mode requires an explicit model (cannot use "orchestrator").',
            );
          }
          if (step.executor.effort === "orchestrator" || step.executor.effort === "auto") {
            add(
              "error",
              `${step.id}.executor.effort`,
              'Dashboard mode requires an explicit effort (cannot use "orchestrator").',
            );
          }
        }
        if (!step.executor.effort) {
          add("error", `${step.id}.executor.effort`, "executor.effort is required.");
        } else if (!STANDARD_EFFORTS.has(step.executor.effort)) {
          add(
            "warning",
            `${step.id}.executor.effort`,
            `Non-standard effort "${step.executor.effort}".`,
          );
        }
      }
      if (!step.instructions || !String(step.instructions).trim()) {
        add(
          "error",
          `${step.id}.instructions`,
          `Step "${step.id}" is missing step instructions (prompt).`,
        );
      }
    }

    const inputNames = new Set<string>();
    if (Array.isArray(step.inputs)) {
      step.inputs.forEach((inp, iIdx) => {
        if (!inp || !inp.name) {
          add("error", `${step.id}.inputs[${iIdx}]`, 'Input artifact is missing required "name".');
          return;
        }
        if (!/\.[a-zA-Z0-9]+$/.test(String(inp.name))) {
          add(
            "error",
            `${step.id}.inputs.${inp.name}`,
            `Input "${inp.name}" must include a file extension.`,
          );
        }
        if (inputNames.has(inp.name)) {
          add(
            "error",
            `${step.id}.inputs.${inp.name}`,
            `Duplicate input name "${inp.name}" in step "${step.id}".`,
          );
        }
        inputNames.add(inp.name);
      });
    }

    if (Array.isArray(step.verification)) {
      const verIds = new Set<string>();
      step.verification.forEach((v, vIdx) => {
        const vPath = `${step.id}.verification[${vIdx}]`;
        if (!v || typeof v !== "object") {
          add("error", vPath, "Verification gate must be an object.");
          return;
        }
        if (!v.id) {
          add("error", `${vPath}.id`, 'Verification gate is missing required "id".');
        } else if (verIds.has(v.id)) {
          add("error", `${step.id}.verification.${v.id}`, `Duplicate verification ID "${v.id}".`);
        } else {
          verIds.add(v.id);
        }
        if (!ALLOWED_VER_TYPES.has(v.type)) {
          add(
            "error",
            `${vPath}.type`,
            `Invalid verification type "${String(v.type)}". Allowed: deterministic, judge, human.`,
          );
        } else if (v.type === "deterministic" && !v.command && !v.rule) {
          add("error", vPath, 'Deterministic verification must declare "command" or "rule".');
        } else if (v.type === "judge") {
          if (isDashboardMode) {
            add("error", vPath, "AI Review (judge) gate is not supported in Dashboard mode.");
          } else if (!v.rubric && !v.rule) {
            add("error", vPath, 'Judge verification must declare "rubric" or "rule".');
          }
        } else if (v.type === "human" && !v.message && !v.prompt) {
          add("warning", vPath, 'Human verification should declare a "message" prompt.');
        }
      });
    }

    if (Array.isArray(step.outputs)) {
      const outNames = new Set<string>();
      step.outputs.forEach((out, oIdx) => {
        if (!out || !out.name) {
          add("error", `${step.id}.outputs[${oIdx}]`, 'Output artifact is missing required "name".');
          return;
        }
        if (!/\.[a-zA-Z0-9]+$/.test(String(out.name))) {
          add(
            "error",
            `${step.id}.outputs.${out.name}`,
            `Output "${out.name}" must include a file extension.`,
          );
        }
        if (outNames.has(out.name)) {
          add(
            "error",
            `${step.id}.outputs.${out.name}`,
            `Duplicate output name "${out.name}" in step "${step.id}".`,
          );
        }
        outNames.add(out.name);
      });
    }

    if (!step.transitions || !step.transitions.on_pass) {
      add("error", `${step.id}.transitions.on_pass`, "Step must define transitions.on_pass.");
    }
  });

  const injectedSlotsByStep = new Map<string, Set<string>>();
  const graphAdj = new Map<string, Set<string>>();
  let canReachEnd = false;

  rawSteps.forEach((rawStep, idx) => {
    const step = rawStep as WorkflowStep;
    if (!step || !step.id) return;
    graphAdj.set(step.id, new Set());

    for (const trigField of ["from", "or_after_step"] as const) {
      const refs = step.trigger?.[trigField];
      if (Array.isArray(refs)) {
        refs.forEach((refId) => {
          if (refId === step.id) {
            add(
              "error",
              `${step.id}.trigger.${trigField}`,
              `Step "${step.id}" cannot reference itself in trigger.${trigField}.`,
            );
          } else if (!stepMap.has(refId)) {
            add(
              "error",
              `${step.id}.trigger.${trigField}`,
              `Referenced trigger step "${refId}" does not exist.`,
            );
          }
        });
      }
    }

    if (Array.isArray(step.inputs)) {
      step.inputs.forEach((inp) => {
        if (!inp?.from) return;
        const match = String(inp.from).match(
          /^steps\.([a-zA-Z0-9_-]+)\.outputs\.([a-zA-Z0-9._\-{}*]+)$/,
        );
        if (!match) {
          add(
            "error",
            `${step.id}.inputs.${inp.name}.from`,
            `Invalid "from" reference "${inp.from}".`,
          );
          return;
        }
        const [, prodStepId, prodOutName] = match;
        if (prodStepId === step.id) {
          add(
            "error",
            `${step.id}.inputs.${inp.name}.from`,
            `Step "${step.id}" cannot consume its own output "${prodOutName}".`,
          );
          return;
        }
        const prodStep = stepMap.get(prodStepId);
        if (!prodStep) {
          add(
            "error",
            `${step.id}.inputs.${inp.name}.from`,
            `Referenced producer step "${prodStepId}" does not exist.`,
          );
          return;
        }
        const prodOut = (prodStep.outputs || []).find((o) => o && o.name === prodOutName);
        if (!prodOut) {
          add(
            "error",
            `${step.id}.inputs.${inp.name}.from`,
            `Step "${prodStepId}" does not declare output "${prodOutName}".`,
          );
          return;
        }
        const prodIdx = stepIndexMap.get(prodStepId);
        if (typeof prodIdx === "number" && prodIdx > idx && inp.required !== false) {
          add(
            "warning",
            `${step.id}.inputs.${inp.name}.from`,
            `Required input references downstream step "${prodStepId}".`,
          );
        }
      });
    }

    const checkEdge = (
      edge: Record<string, unknown> | undefined,
      edgePath: string,
      isFailEdge: boolean,
    ) => {
      if (!edge || typeof edge !== "object") {
        add("error", edgePath, "Transition edge must be an object.");
        return;
      }

      if (!isFailEdge && Array.isArray(edge.parallel)) {
        if (edge.parallel.length < 2) {
          add("error", `${edgePath}.parallel`, "Parallel fork must list at least 2 target steps.");
        }
        const seenTargets = new Set<string>();
        edge.parallel.forEach((pTarget, pIdx) => {
          const target = String(pTarget);
          if (target === step.id) {
            add("error", `${edgePath}.parallel[${pIdx}]`, `Step "${step.id}" cannot fork to itself.`);
          } else if (TERMINAL_STATES.has(target)) {
            add(
              "error",
              `${edgePath}.parallel[${pIdx}]`,
              `Parallel fork target "${target}" cannot be a terminal state.`,
            );
          } else if (!stepMap.has(target)) {
            add(
              "error",
              `${edgePath}.parallel[${pIdx}]`,
              `Parallel target step "${target}" does not exist.`,
            );
          } else if (seenTargets.has(target)) {
            add("warning", `${edgePath}.parallel[${pIdx}]`, `Duplicate parallel target "${target}".`);
          } else {
            seenTargets.add(target);
            graphAdj.get(step.id)?.add(target);
          }
        });
        return;
      }

      const goto = typeof edge.goto === "string" ? edge.goto : "";
      if (!goto) {
        add("error", `${edgePath}.goto`, 'Transition edge is missing required "goto".');
        return;
      }

      const isTerminal = TERMINAL_STATES.has(goto);
      const targetStep = stepMap.get(goto);
      if (goto === "END") canReachEnd = true;
      if (!isTerminal && targetStep) graphAdj.get(step.id)?.add(goto);
      if (!isTerminal && !targetStep) {
        add("error", `${edgePath}.goto`, `Target step "${goto}" does not exist.`);
      }
      if (!isFailEdge && goto === step.id) {
        add(
          "error",
          `${edgePath}.goto`,
          `Step "${step.id}" cannot transition to itself on_pass.`,
        );
      }

      const bounds = edge.bounds as { min?: number; max?: number } | undefined;
      if (isFailEdge && !isTerminal) {
        if (!bounds || typeof bounds.max !== "number" || bounds.max < 1) {
          add(
            "error",
            `${edgePath}.bounds.max`,
            `Loop edge "${step.id} -> ${goto}" must specify bounds.max >= 1.`,
          );
        }
        const onExh = edge.onExhausted as { goto?: string } | undefined;
        if (!onExh?.goto) {
          add(
            "warning",
            `${edgePath}.onExhausted`,
            `Loop edge "${step.id} -> ${goto}" should define onExhausted.goto.`,
          );
        }
      }

      const onExh = edge.onExhausted as { goto?: string } | undefined;
      if (onExh?.goto) {
        if (onExh.goto === "END") canReachEnd = true;
        if (!TERMINAL_STATES.has(onExh.goto) && !stepMap.has(onExh.goto)) {
          add(
            "error",
            `${edgePath}.onExhausted.goto`,
            `onExhausted target "${onExh.goto}" does not exist.`,
          );
        } else if (!TERMINAL_STATES.has(onExh.goto)) {
          graphAdj.get(step.id)?.add(onExh.goto);
        }
      }

      const inject = edge.inject as Record<string, string> | undefined;
      if (inject && typeof inject === "object" && !isTerminal && targetStep) {
        if (!injectedSlotsByStep.has(targetStep.id)) {
          injectedSlotsByStep.set(targetStep.id, new Set());
        }
        const targetInputs = Array.isArray(targetStep.inputs) ? targetStep.inputs : [];
        for (const [slotName, exprRaw] of Object.entries(inject)) {
          injectedSlotsByStep.get(targetStep.id)!.add(slotName);
          const targetInp = targetInputs.find((i) => i && i.name === slotName);
          if (!targetInp) {
            add(
              "error",
              `${edgePath}.inject.${slotName}`,
              `Target step "${goto}" has no input slot named "${slotName}".`,
            );
          }
          const expr = String(exprRaw ?? "");
          const outMatch = expr.match(/^outputs\.([a-zA-Z0-9._\-{}*]+)$/);
          const verMatch = expr.match(/^verification\.([a-zA-Z0-9_-]+)(?:\..+)?$/);
          if (outMatch) {
            const outName = outMatch[1];
            if (!(step.outputs || []).some((o) => o && o.name === outName)) {
              add(
                "error",
                `${edgePath}.inject.${slotName}`,
                `Inject expression "${expr}" references non-existent output "${outName}" on step "${step.id}".`,
              );
            }
          } else if (verMatch) {
            const verId = verMatch[1];
            if (!(step.verification || []).some((v) => v && v.id === verId)) {
              add(
                "error",
                `${edgePath}.inject.${slotName}`,
                `Inject expression "${expr}" references non-existent verification gate "${verId}" on step "${step.id}".`,
              );
            }
          }
        }
      }
    };

    const passEdges = toArr(step.transitions?.on_pass);
    passEdges.forEach((e, i) =>
      checkEdge(
        e as Record<string, unknown>,
        Array.isArray(step.transitions?.on_pass)
          ? `${step.id}.transitions.on_pass[${i}]`
          : `${step.id}.transitions.on_pass`,
        false,
      ),
    );
    const failEdges = toArr(step.transitions?.on_fail);
    failEdges.forEach((e, i) =>
      checkEdge(
        e as Record<string, unknown>,
        Array.isArray(step.transitions?.on_fail)
          ? `${step.id}.transitions.on_fail[${i}]`
          : `${step.id}.transitions.on_fail`,
        true,
      ),
    );
  });

  // Reachability & orphan retry slots
  const visited = new Set<string>();
  const queue: string[] = [];
  (rawSteps as WorkflowStep[]).forEach((s, i) => {
    if (!s?.id) return;
    if (i === 0 || (s.trigger && ["manual", "webhook", "schedule"].includes(s.trigger.type))) {
      if (!visited.has(s.id)) {
        visited.add(s.id);
        queue.push(s.id);
      }
    }
  });
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const next of graphAdj.get(cur) || []) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }

  for (const step of rawSteps as WorkflowStep[]) {
    if (!step?.id) continue;
    if (!visited.has(step.id)) {
      add("warning", step.id, `Step "${step.id}" is unreachable from any entry step.`);
    }
    const activeInjects = injectedSlotsByStep.get(step.id) || new Set<string>();
    for (const inp of step.inputs || []) {
      if (
        inp?.name &&
        inp.required === false &&
        !inp.from &&
        !inp.source &&
        !activeInjects.has(inp.name)
      ) {
        add(
          "warning",
          `${step.id}.inputs.${inp.name}`,
          `Optional input "${inp.name}" has no source/from and is not injected by any on_fail loop.`,
        );
      }
    }
  }

  if (!canReachEnd) {
    add("warning", "steps", 'No step transitions to terminal state "END".');
  }

  return diagnostics;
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
