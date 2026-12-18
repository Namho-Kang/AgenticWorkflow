// AUTO-GENERATED FROM core/ — DO NOT EDIT DIRECTLY. Run `node scripts/sync-core.mjs`.
/**
 * AgenticWorkflow YAML Core & Canonical Schema/Graph Validator (Pure ESM, Zero Imports)
 *
 * SINGLE SOURCE OF TRUTH for:
 *   - Dependency-free YAML parsing (block scalars, chomp indicators, inline flow collections)
 *   - Key-ordered lossless YAML serialization (AgenticWorkflow canonical field ordering)
 *   - Canonical static, semantic & graph validation across CLI, Studio, Herdr, and Paseo
 *
 * Edit ONLY this file, then run `node scripts/sync-core.mjs`.
 */

export const TOP_KEY_ORDER = [
  "specVersion",
  "kind",
  "orchestration",
  "metadata",
  "workspace",
  "steps",
];

export const METADATA_KEY_ORDER = ["id", "name", "version", "description"];

export const WORKSPACE_KEY_ORDER = [
  "dir",
  "variables",
  "variableOptions",
  "variableSources",
  "assignees",
  "artifactRoot",
];

export const STEP_KEY_ORDER = [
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

const DEFAULT_TERMINAL_STATES = ["END", "ABORT", "HUMAN_ESCALATION"];
const DEFAULT_ALLOWED_TOP_KEYS = [
  "specVersion",
  "kind",
  "orchestration",
  "metadata",
  "workspace",
  "steps",
];
const DEFAULT_ALLOWED_STEP_KEYS = [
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
];
const DEFAULT_TRIGGER_TYPES = ["manual", "after_step", "webhook", "schedule"];
const DEFAULT_VER_TYPES = ["deterministic", "judge", "human"];
const DEFAULT_MODEL_POLICIES = ["fast", "balanced", "reasoning"];
const DEFAULT_STANDARD_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const DEFAULT_ALLOWED_EFFORTS = [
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
];

// ---------------------------------------------------------------------------
// Zero-Dependency YAML Parser (AgenticWorkflow subset + block scalars)
// ---------------------------------------------------------------------------

function stripInlineComment(raw) {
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

function splitTopLevel(str, delimiter = ",") {
  const parts = [];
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

function findUnquotedColon(str) {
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

function parseKey(raw) {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function parseScalar(raw) {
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
    const obj = {};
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

export function parseYaml(text) {
  const rawLines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  const lines = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const cleaned = stripInlineComment(rawLines[i]);
    if (!cleaned.trim()) continue;
    const indent = cleaned.length - cleaned.trimStart().length;
    lines.push({ indent, text: cleaned.trim(), raw: rawLines[i], rawIndex: i });
  }

  let pos = 0;

  function readBlockScalar(minIndent, style, headerRawIndex) {
    const fold = style.startsWith(">");
    const chomp = style.endsWith("-") ? "strip" : style.endsWith("+") ? "keep" : "clip";

    let baseIndent = null;
    let lastRawIndex = headerRawIndex;
    const rawBlock = [];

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

    while (pos < lines.length && lines[pos].rawIndex <= lastRawIndex) {
      pos += 1;
    }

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

  function parseBlock(minIndent) {
    if (pos >= lines.length) return null;
    const first = lines[pos];
    if (first.indent < minIndent) return null;
    if (first.text === "-" || first.text.startsWith("- ")) {
      return parseSequence(first.indent);
    }
    return parseMapping(first.indent);
  }

  function parseSequence(seqIndent) {
    const arr = [];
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
        const item = {};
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

  function parseMapping(mapIndent) {
    const obj = {};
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

function yamlScalar(v) {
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

function orderEntries(obj, preferredOrder) {
  const entries = Object.entries(obj).filter(([, v]) => v !== undefined);
  if (!preferredOrder || preferredOrder.length === 0) return entries;
  const rank = new Map(preferredOrder.map((k, idx) => [k, idx]));
  return entries.sort(([a], [b]) => {
    const ra = rank.has(a) ? rank.get(a) : 1000;
    const rb = rank.has(b) ? rank.get(b) : 1000;
    if (ra !== rb) return ra - rb;
    return 0;
  });
}

function formatKeyVal(k, v, indent, prefix, childOrder) {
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

function dumpYamlValue(val, indent = 0, objectOrder, arrayItemOrder) {
  const pad = " ".repeat(indent);
  if (val === null || val === undefined) return "null";
  if (typeof val !== "object") return yamlScalar(val);

  if (Array.isArray(val)) {
    if (val.length === 0) return "[]";
    return val
      .map((item) => {
        if (item !== null && typeof item === "object" && !Array.isArray(item)) {
          const entries = orderEntries(item, arrayItemOrder);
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

  const entries = orderEntries(val, objectOrder);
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

export function stringifyYaml(doc) {
  return `${dumpYamlValue(doc, 0, TOP_KEY_ORDER)}\n`;
}

// ---------------------------------------------------------------------------
// Canonical Static, Semantic & Graph Workflow Validator
// ---------------------------------------------------------------------------

function toArr(v) {
  if (!v) return [];
  return Array.isArray(v) ? v : [v];
}

function toSet(val, fallback) {
  if (val instanceof Set) return val;
  if (Array.isArray(val)) return new Set(val);
  return new Set(fallback);
}

function extractSingleBraceVars(text) {
  const s = String(text || "");
  const out = [];
  const re = /\{([a-zA-Z0-9_]+)\}/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const idx = m.index;
    const prev = idx > 0 ? s[idx - 1] : "";
    const next = s[idx + m[0].length] || "";
    if (prev !== "{" && next !== "}") {
      out.push(m[1]);
    }
  }
  return out;
}

function resolveEffortFallbackValue(step, profile) {
  if (!profile) return step?.executor?.effort || "medium";
  if (step?.executor?.effort && profile.effortFallbackMap?.[step.executor.effort]) {
    return profile.effortFallbackMap[step.executor.effort];
  }
  return profile.defaultEffort || "medium";
}

const YAML_PROVIDER_ALIAS_GROUPS = [
  ["claude", "claude-code", "claude code", "claude_code"],
  ["antigravity", "agy", "antigravity (agy)"],
  ["kiro", "kiro-cli", "kiro cli"],
  ["codex", "openai-codex", "openai codex"],
  ["opencode", "open-code", "open code"],
  ["hermes", "hermes-agent", "hermes agent"],
  ["gemini", "gemini-cli", "gemini cli"],
  ["openbot", "open-bot"],
  ["grokbot", "grok", "grok-bot"],
];

function yamlCanonProviderKey(raw) {
  const norm = String(raw ?? "").trim().toLowerCase();
  if (!norm) return "";
  for (const grp of YAML_PROVIDER_ALIAS_GROUPS) {
    if (grp.includes(norm)) return grp[0];
  }
  return norm;
}

function resolveStepValidationRuntimeProfile(step, fallbackProfile, registry) {
  const raw = String(step?.executor?.provider ?? step?.executor?.runtime ?? "").trim();
  if (!raw || /^(default|inherit|auto|orchestrator|portable)$/i.test(raw)) {
    return fallbackProfile;
  }
  const runtimes = registry?.runtimes;
  if (!runtimes || typeof runtimes !== "object") return null;
  if (runtimes[raw]) return runtimes[raw];
  const reqLower = raw.toLowerCase();
  const reqCanon = yamlCanonProviderKey(raw);
  const list = Object.values(runtimes);
  return (
    list.find((rt) => rt && [rt.id, rt.name, rt.shortName].some((v) => v && String(v).trim().toLowerCase() === reqLower)) ||
    list.find((rt) => rt && [rt.id, rt.name, rt.shortName].some((v) => v && yamlCanonProviderKey(v) === reqCanon)) ||
    null
  );
}

function collectAllowedEfforts(registry, baseAllowed) {
  const set = new Set(baseAllowed);
  for (const e of registry?.standardEfforts || DEFAULT_STANDARD_EFFORTS) {
    set.add(e);
  }
  for (const rt of Object.values(registry?.runtimes || {})) {
    for (const e of rt?.efforts || []) set.add(e);
  }
  return set;
}

export function validateWorkflowDoc(doc, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const registry = opts.registry || null;
  const runtimeId = opts.runtimeId || null;
  const defaultSpecVersion = String(opts.defaultSpecVersion || "0.4");
  const specVersionPattern = opts.specVersionPattern || /^\d+\.\d+$/;
  const stepIdPattern = opts.stepIdPattern || /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
  const terminalStates = toSet(opts.terminalStates, DEFAULT_TERMINAL_STATES);
  const allowedTopKeys = toSet(opts.allowedTopKeys, DEFAULT_ALLOWED_TOP_KEYS);
  const allowedStepKeys = toSet(opts.allowedStepKeys, DEFAULT_ALLOWED_STEP_KEYS);
  const allowedTriggerTypes = toSet(opts.allowedTriggerTypes, DEFAULT_TRIGGER_TYPES);
  const allowedVerTypes = toSet(opts.allowedVerTypes, DEFAULT_VER_TYPES);
  const allowedModelPolicies = toSet(opts.allowedModelPolicies, DEFAULT_MODEL_POLICIES);
  const baseEfforts = toSet(opts.allowedEfforts, DEFAULT_ALLOWED_EFFORTS);
  const escalateEfforts = toSet(opts.escalateEfforts, DEFAULT_ALLOWED_EFFORTS);

  const diagnostics = [];
  const add = (severity, code, loc, message) => {
    diagnostics.push({ severity, code, path: loc, message });
  };

  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    add("error", "E_ROOT_OBJECT", "root", "Workflow document must be a valid YAML mapping object.");
    return diagnostics;
  }

  Object.keys(doc).forEach((k) => {
    if (!allowedTopKeys.has(k)) {
      add("warning", "W_UNKNOWN_TOP_KEY", k, `Unknown top-level key "${k}".`);
    }
  });

  const specVer = String(doc.specVersion ?? "");
  if (!specVersionPattern.test(specVer)) {
    add(
      "error",
      "E_SPEC_VERSION",
      "specVersion",
      `Expected semantic specVersion (e.g. "${defaultSpecVersion}"), got "${doc.specVersion ?? "missing"}".`,
    );
  }
  if (doc.kind !== "AgenticWorkflow") {
    add("error", "E_KIND", "kind", `Expected kind "AgenticWorkflow", got "${doc.kind ?? "missing"}".`);
  }
  if (!doc.metadata || typeof doc.metadata !== "object" || !doc.metadata.id) {
    add("error", "E_METADATA_ID", "metadata.id", "Missing required metadata.id field.");
  }
  if (
    doc.orchestration !== undefined &&
    doc.orchestration !== "orchestrator" &&
    doc.orchestration !== "dashboard"
  ) {
    add(
      "error",
      "E_ORCHESTRATION_INVALID",
      "orchestration",
      `Invalid orchestration "${doc.orchestration}". Allowed: orchestrator, dashboard.`,
    );
  }
  if (!Array.isArray(doc.steps) || doc.steps.length === 0) {
    add("error", "E_NO_STEPS", "steps", "Workflow must define at least one step.");
    return diagnostics;
  }

  const allowedEfforts = collectAllowedEfforts(registry, baseEfforts);
  const allowedEscEfforts = collectAllowedEfforts(registry, escalateEfforts);
  const runtimeProfile =
    runtimeId && registry?.runtimes?.[runtimeId] ? registry.runtimes[runtimeId] : null;
  const stepMap = new Map();
  const stepIndexMap = new Map();
  const isDashboardMode = doc.orchestration === "dashboard";

  const wsObj =
    doc.workspace && typeof doc.workspace === "object" && !Array.isArray(doc.workspace)
      ? doc.workspace
      : null;

  const declaredAssignees = new Set();
  if (wsObj && wsObj.assignees !== undefined) {
    if (!Array.isArray(wsObj.assignees)) {
      add(
        "error",
        "E_WORKSPACE_ASSIGNEES",
        "workspace.assignees",
        "workspace.assignees must be an array of non-empty strings.",
      );
    } else {
      wsObj.assignees.forEach((a, idx) => {
        const s = typeof a === "string" ? a.trim() : "";
        if (!s) {
          add(
            "error",
            "E_WORKSPACE_ASSIGNEE_EMPTY",
            `workspace.assignees[${idx}]`,
            "Assignee entries must be non-empty strings.",
          );
        } else {
          declaredAssignees.add(s);
        }
      });
    }
  }

  const declaredVarSet = new Set(
    Array.isArray(wsObj?.variables)
      ? wsObj.variables.filter((v) => typeof v === "string" && v.trim()).map((v) => v.trim())
      : [],
  );
  if (wsObj && typeof wsObj.dir === "string" && wsObj.dir.trim()) {
    for (const vn of extractSingleBraceVars(wsObj.dir)) {
      if (!declaredVarSet.has(vn)) {
        add(
          "warning",
          "W_UNDECLARED_VAR",
          "workspace.dir",
          `Undeclared variable {${vn}} in workspace.dir "${wsObj.dir}".`,
        );
      }
    }
  }

  if (wsObj && wsObj.variableOptions !== undefined) {
    const vo = wsObj.variableOptions;
    if (!vo || typeof vo !== "object" || Array.isArray(vo)) {
      add(
        "error",
        "E_WORKSPACE_VARIABLE_OPTIONS",
        "workspace.variableOptions",
        "workspace.variableOptions must be a mapping of variable names to string arrays.",
      );
    } else {
      for (const [vKey, vList] of Object.entries(vo)) {
        if (!Array.isArray(vList)) {
          add(
            "error",
            "E_WORKSPACE_VARIABLE_OPTIONS",
            `workspace.variableOptions.${vKey}`,
            `workspace.variableOptions.${vKey} must be an array of non-empty strings.`,
          );
          continue;
        }
        vList.forEach((opt, idx) => {
          const s = typeof opt === "string" ? opt.trim() : "";
          if (!s) {
            add(
              "error",
              "E_WORKSPACE_VARIABLE_OPTION_EMPTY",
              `workspace.variableOptions.${vKey}[${idx}]`,
              "Variable option entries must be non-empty strings.",
            );
          }
        });
        if (declaredVarSet.size > 0 && !declaredVarSet.has(vKey)) {
          add(
            "warning",
            "W_VARIABLE_OPTION_UNDECLARED",
            `workspace.variableOptions.${vKey}`,
            `Variable "${vKey}" in variableOptions is not declared in workspace.variables.`,
          );
        }
      }
    }
  }

  if (wsObj && wsObj.variableSources !== undefined) {
    const vs = wsObj.variableSources;
    if (!vs || typeof vs !== "object" || Array.isArray(vs)) {
      add(
        "error",
        "E_WORKSPACE_VARIABLE_SOURCES",
        "workspace.variableSources",
        "workspace.variableSources must be a mapping of variable names to directory source objects.",
      );
    } else {
      const allowedSrcTypes = new Set(["dirs", "files", "entries"]);
      for (const [vKey, vSrc] of Object.entries(vs)) {
        if (!vSrc || typeof vSrc !== "object" || Array.isArray(vSrc)) {
          add(
            "error",
            "E_WORKSPACE_VARIABLE_SOURCES",
            `workspace.variableSources.${vKey}`,
            `workspace.variableSources.${vKey} must be an object with { dir, type }.`,
          );
          continue;
        }
        if (vSrc.type !== undefined && !allowedSrcTypes.has(String(vSrc.type))) {
          add(
            "error",
            "E_VARIABLE_SOURCE_TYPE",
            `workspace.variableSources.${vKey}.type`,
            `Invalid variable source type "${vSrc.type}". Use "dirs", "files", or "entries".`,
          );
        }
        if (declaredVarSet.size > 0 && !declaredVarSet.has(vKey)) {
          add(
            "warning",
            "W_VARIABLE_SOURCE_UNDECLARED",
            `workspace.variableSources.${vKey}`,
            `Variable "${vKey}" in variableSources is not declared in workspace.variables.`,
          );
        }
      }
    }
  }

  // First pass: step structure, duplicates, executor, verification, outputs
  doc.steps.forEach((step, idx) => {
    const prefix = `steps[${idx}]`;
    if (!step || typeof step !== "object" || Array.isArray(step)) {
      add("error", "E_STEP_OBJECT", prefix, "Step must be a YAML mapping object.");
      return;
    }

    Object.keys(step).forEach((k) => {
      if (!allowedStepKeys.has(k)) {
        add("warning", "W_UNKNOWN_STEP_KEY", `${step.id || prefix}.${k}`, `Unknown step key "${k}".`);
      }
    });

    if (!step.id || typeof step.id !== "string") {
      add("error", "E_STEP_ID_MISSING", `${prefix}.id`, 'Step is missing required string "id".');
      return;
    }
    if (!stepIdPattern.test(step.id)) {
      add(
        "error",
        "E_STEP_ID_FORMAT",
        `${step.id}.id`,
        `Step ID "${step.id}" must match ${stepIdPattern.source}.`,
      );
    }
    if (terminalStates.has(step.id)) {
      add(
        "error",
        "E_STEP_ID_RESERVED",
        `${step.id}.id`,
        `Step ID "${step.id}" is a reserved terminal keyword.`,
      );
    }
    if (stepMap.has(step.id)) {
      add("error", "E_STEP_ID_DUPLICATE", `${step.id}.id`, `Duplicate step ID "${step.id}".`);
    } else {
      stepMap.set(step.id, step);
      stepIndexMap.set(step.id, idx);
    }

    if (step.assignee !== undefined && step.assignee !== null) {
      const asg = typeof step.assignee === "string" ? step.assignee.trim() : "";
      if (!asg) {
        add(
          "error",
          "E_STEP_ASSIGNEE_EMPTY",
          `${step.id}.assignee`,
          "Step assignee must be a non-empty string when specified.",
        );
      } else if (declaredAssignees.size > 0 && !declaredAssignees.has(asg)) {
        add(
          "warning",
          "W_STEP_ASSIGNEE_UNLISTED",
          `${step.id}.assignee`,
          `Assignee "${asg}" is not listed in workspace.assignees.`,
        );
      }
    }

    if (step.bounds) {
      if (typeof step.bounds.max !== "number" || step.bounds.max < 1) {
        add(
          "error",
          "E_STEP_BOUNDS",
          `${step.id}.bounds.max`,
          "Step bounds.max must be an integer >= 1.",
        );
      }
      if (
        typeof step.bounds.min === "number" &&
        typeof step.bounds.max === "number" &&
        step.bounds.min > step.bounds.max
      ) {
        add(
          "error",
          "E_STEP_BOUNDS_RANGE",
          `${step.id}.bounds`,
          `bounds.min (${step.bounds.min}) cannot exceed bounds.max (${step.bounds.max}).`,
        );
      }
    }

    if (step.trigger) {
      if (!allowedTriggerTypes.has(step.trigger.type)) {
        add(
          "error",
          "E_TRIGGER_TYPE",
          `${step.id}.trigger.type`,
          `Invalid trigger type "${step.trigger.type}". Allowed: manual, after_step, webhook, schedule.`,
        );
      }
      if (
        step.trigger.type === "after_step" &&
        (!Array.isArray(step.trigger.from) || step.trigger.from.length === 0)
      ) {
        add(
          "warning",
          "W_TRIGGER_FROM_EMPTY",
          `${step.id}.trigger.from`,
          'trigger.type is "after_step" but trigger.from is empty.',
        );
      }
      if (step.trigger.type === "webhook" && !step.trigger.event && !step.trigger.path) {
        add(
          "warning",
          "W_WEBHOOK_EMPTY",
          `${step.id}.trigger`,
          'Webhook trigger should declare "event" (e.g., github.pull_request.opened) or "path".',
        );
      }
      if (step.trigger.type === "schedule") {
        const cronExpr = String(step.trigger.cron || "").trim();
        if (!cronExpr) {
          add(
            "error",
            "E_SCHEDULE_CRON_MISSING",
            `${step.id}.trigger.cron`,
            'Schedule trigger requires a 5-field "cron" expression (e.g., "0 9 * * 1-5").',
          );
        } else if (cronExpr.split(/\s+/).length !== 5) {
          add(
            "warning",
            "W_SCHEDULE_CRON_FORMAT",
            `${step.id}.trigger.cron`,
            `Cron expression "${cronExpr}" should have 5 whitespace-separated fields (min hour dom mon dow).`,
          );
        }
      }
    }

    if (step.execution && typeof step.execution === "object") {
      const mode = step.execution.mode || "single";
      if (mode !== "single" && mode !== "for_each") {
        add(
          "error",
          "E_EXEC_MODE",
          `${step.id}.execution.mode`,
          `Invalid execution.mode "${mode}". Allowed: single, for_each.`,
        );
      }
      if (mode === "for_each" && (!step.execution.items || !String(step.execution.items).trim())) {
        add(
          "error",
          "E_FOREACH_ITEMS",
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
          "E_FOREACH_CONCURRENCY",
          `${step.id}.execution.max_concurrency`,
          "execution.max_concurrency must be an integer >= 1.",
        );
      }
      if (
        step.execution.min_items !== undefined &&
        (!Number.isInteger(step.execution.min_items) || step.execution.min_items < 0)
      ) {
        add(
          "error",
          "E_FOREACH_BOUNDS",
          `${step.id}.execution.min_items`,
          "execution.min_items must be an integer >= 0.",
        );
      }
      if (
        step.execution.max_items !== undefined &&
        (!Number.isInteger(step.execution.max_items) || step.execution.max_items < 1)
      ) {
        add(
          "error",
          "E_FOREACH_BOUNDS",
          `${step.id}.execution.max_items`,
          "execution.max_items must be an integer >= 1.",
        );
      }
      if (
        Number.isInteger(step.execution.min_items) &&
        Number.isInteger(step.execution.max_items) &&
        step.execution.min_items > step.execution.max_items
      ) {
        add(
          "error",
          "E_FOREACH_BOUNDS",
          `${step.id}.execution`,
          `execution.min_items (${step.execution.min_items}) cannot exceed execution.max_items (${step.execution.max_items}).`,
        );
      }
    }

    if (step.trigger?.join && step.trigger.join !== "all" && step.trigger.join !== "any") {
      add(
        "error",
        "E_TRIGGER_JOIN",
        `${step.id}.trigger.join`,
        `Invalid trigger.join "${step.trigger.join}". Allowed: all, any.`,
      );
    }

    const isSubworkflow = Boolean(step.uses && String(step.uses).trim());
    if (!isSubworkflow) {
      if (!step.executor || typeof step.executor !== "object") {
        add(
          "error",
          "E_EXECUTOR_MISSING",
          `${step.id}.executor`,
          'Missing required executor block (or declare "uses" for a sub-workflow).',
        );
      } else {
        for (const pField of ["provider", "runtime"]) {
          if (step.executor[pField] !== undefined) {
            if (typeof step.executor[pField] !== "string" || !step.executor[pField].trim()) {
              add(
                "error",
                "E_EXECUTOR_PROVIDER",
                `${step.id}.executor.${pField}`,
                `executor.${pField} must be a non-empty string when specified.`,
              );
            }
          }
        }
        const stepRuntimeProfile = resolveStepValidationRuntimeProfile(step, runtimeProfile, registry);
        if (!step.executor.agent && !step.executor.role) {
          add("warning", "W_EXECUTOR_AGENT", `${step.id}.executor`, 'Executor should declare "agent" or "role".');
        }
        if (step.executor.modelPolicy && !allowedModelPolicies.has(step.executor.modelPolicy)) {
          add(
            "error",
            "E_MODEL_POLICY",
            `${step.id}.executor.modelPolicy`,
            `Invalid modelPolicy "${step.executor.modelPolicy}". Allowed: fast, balanced, reasoning.`,
          );
        }
        if (isDashboardMode) {
          if (step.executor.agent === "orchestrator" || step.executor.agent === "auto") {
            add(
              "error",
              "E_DASHBOARD_AGENT",
              `${step.id}.executor.agent`,
              'Dashboard mode requires an explicit agent (cannot use "orchestrator").',
            );
          }
          if (step.executor.model === "orchestrator") {
            add(
              "error",
              "E_DASHBOARD_MODEL",
              `${step.id}.executor.model`,
              'Dashboard mode requires an explicit model (cannot use "orchestrator").',
            );
          }
          if (step.executor.effort === "orchestrator" || step.executor.effort === "auto") {
            add(
              "error",
              "E_DASHBOARD_EFFORT",
              `${step.id}.executor.effort`,
              'Dashboard mode requires an explicit effort (cannot use "orchestrator").',
            );
          }
        }
        if (!step.executor.effort) {
          add("error", "E_EFFORT_MISSING", `${step.id}.executor.effort`, "executor.effort is required.");
        } else if (!allowedEfforts.has(step.executor.effort)) {
          add(
            "error",
            "E_EFFORT_INVALID",
            `${step.id}.executor.effort`,
            `Invalid effort "${step.executor.effort}". Allowed: ${Array.from(allowedEfforts).join(", ")}.`,
          );
        } else if (
          stepRuntimeProfile &&
          step.executor.effort !== "orchestrator" &&
          step.executor.effort !== "auto" &&
          !(stepRuntimeProfile.efforts || []).includes(step.executor.effort)
        ) {
          const fb = resolveEffortFallbackValue(step, stepRuntimeProfile);
          add(
            "warning",
            "W_RUNTIME_EFFORT_FALLBACK",
            `${step.id}.executor.effort`,
            `"${step.executor.effort}" is not native to ${stepRuntimeProfile.name}; installs as "${fb}".`,
          );
        }
      }
      if (!step.instructions || !String(step.instructions).trim()) {
        add(
          "error",
          "E_INSTRUCTIONS_MISSING",
          `${step.id}.instructions`,
          `Step "${step.id}" is missing step instructions (prompt).`,
        );
      }
    }

    const inputNames = new Set();
    if (Array.isArray(step.inputs)) {
      step.inputs.forEach((inp, iIdx) => {
        if (!inp || !inp.name) {
          add(
            "error",
            "E_INPUT_NAME",
            `${step.id}.inputs[${iIdx}]`,
            'Input artifact is missing required "name".',
          );
          return;
        }
        if (String(inp.name).includes("/") || String(inp.name).includes("\\")) {
          add(
            "error",
            "E_INPUT_PATH_IN_NAME",
            `${step.id}.inputs.${inp.name}`,
            `Input "${inp.name}" must be a filename without "/" (put folder paths or {var} directories in "dir", "path", or "workspace.dir").`,
          );
        }
        if (!/\.[a-zA-Z0-9]+$/.test(String(inp.name))) {
          add(
            "error",
            "E_INPUT_EXT",
            `${step.id}.inputs.${inp.name}`,
            `Input "${inp.name}" must include a file extension (e.g. .md, .json, .diff).`,
          );
        }
        if (inputNames.has(inp.name)) {
          add(
            "error",
            "E_INPUT_DUPLICATE",
            `${step.id}.inputs.${inp.name}`,
            `Duplicate input name "${inp.name}" in step "${step.id}".`,
          );
        }
        inputNames.add(inp.name);
        const seenInpVars = new Set();
        for (const [fKey, fVal] of [
          ["name", inp.name],
          ["dir", inp.dir],
          ["path", inp.path],
        ]) {
          if (typeof fVal !== "string" || !fVal) continue;
          for (const vn of extractSingleBraceVars(fVal)) {
            if (!declaredVarSet.has(vn) && !seenInpVars.has(vn)) {
              seenInpVars.add(vn);
              add(
                "warning",
                "W_UNDECLARED_VAR",
                fKey === "name" ? `${step.id}.inputs.${inp.name}` : `${step.id}.inputs.${inp.name}.${fKey}`,
                `Undeclared variable {${vn}} in "${fVal}" (step "${step.id}").`,
              );
            }
          }
        }
      });
    }

    if (Array.isArray(step.verification) && step.verification.length > 0) {
      const verIds = new Set();
      step.verification.forEach((v, vIdx) => {
        const vPath = `${step.id}.verification[${vIdx}]`;
        if (!v || typeof v !== "object") {
          add("error", "E_VERIFICATION_OBJECT", vPath, "Verification gate must be an object.");
          return;
        }
        if (!v.id) {
          add("error", "E_VERIFICATION_ID", `${vPath}.id`, 'Verification gate is missing required "id".');
        } else if (verIds.has(v.id)) {
          add(
            "error",
            "E_VERIFICATION_DUPLICATE",
            `${step.id}.verification.${v.id}`,
            `Duplicate verification ID "${v.id}".`,
          );
        } else {
          verIds.add(v.id);
        }
        if (!allowedVerTypes.has(v.type)) {
          add(
            "error",
            "E_VERIFICATION_TYPE",
            `${vPath}.type`,
            `Invalid verification type "${v.type}". Allowed: deterministic, judge, human.`,
          );
        } else if (v.type === "deterministic" && !v.command && !v.rule) {
          add(
            "error",
            "E_VERIFICATION_DET",
            vPath,
            'Deterministic verification must declare "command" or "rule".',
          );
        } else if (v.type === "judge") {
          if (isDashboardMode) {
            add(
              "error",
              "E_DASHBOARD_JUDGE",
              vPath,
              "AI Review (judge) gate is not supported in Dashboard mode.",
            );
          } else if (!v.rubric && !v.rule) {
            add(
              "error",
              "E_VERIFICATION_JUDGE",
              vPath,
              'Judge verification must declare "rubric" or "rule".',
            );
          }
        } else if (v.type === "human" && !v.message && !v.prompt) {
          add(
            "warning",
            "W_VERIFICATION_HUMAN",
            vPath,
            'Human verification should declare a "message" prompt.',
          );
        }
      });
    }

    if (Array.isArray(step.outputs) && step.outputs.length > 0) {
      const outNames = new Set();
      step.outputs.forEach((out, oIdx) => {
        if (!out || !out.name) {
          add(
            "error",
            "E_OUTPUT_NAME",
            `${step.id}.outputs[${oIdx}]`,
            'Output artifact is missing required "name".',
          );
          return;
        }
        if (String(out.name).includes("/") || String(out.name).includes("\\")) {
          add(
            "error",
            "E_OUTPUT_PATH_IN_NAME",
            `${step.id}.outputs.${out.name}`,
            `Output "${out.name}" must be a filename without "/" (put folder paths or {var} directories in "dir", "path", or "workspace.dir").`,
          );
        }
        if (!/\.[a-zA-Z0-9]+$/.test(String(out.name))) {
          add(
            "error",
            "E_OUTPUT_EXT",
            `${step.id}.outputs.${out.name}`,
            `Output "${out.name}" must include a file extension (e.g. .md, .json, .diff).`,
          );
        }
        if (outNames.has(out.name)) {
          add(
            "error",
            "E_OUTPUT_DUPLICATE",
            `${step.id}.outputs.${out.name}`,
            `Duplicate output name "${out.name}" in step "${step.id}".`,
          );
        }
        if (
          out.minBytes !== undefined &&
          (!Number.isInteger(out.minBytes) || out.minBytes < 0)
        ) {
          add(
            "error",
            "E_OUTPUT_CONTRACT",
            `${step.id}.outputs.${out.name}.minBytes`,
            "Output minBytes must be an integer >= 0.",
          );
        }
        if (
          out.minItems !== undefined &&
          (!Number.isInteger(out.minItems) || out.minItems < 0)
        ) {
          add(
            "error",
            "E_OUTPUT_CONTRACT",
            `${step.id}.outputs.${out.name}.minItems`,
            "Output minItems must be an integer >= 0.",
          );
        }
        if (
          out.maxItems !== undefined &&
          (!Number.isInteger(out.maxItems) || out.maxItems < 1)
        ) {
          add(
            "error",
            "E_OUTPUT_CONTRACT",
            `${step.id}.outputs.${out.name}.maxItems`,
            "Output maxItems must be an integer >= 1.",
          );
        }
        if (
          Number.isInteger(out.minItems) &&
          Number.isInteger(out.maxItems) &&
          out.minItems > out.maxItems
        ) {
          add(
            "error",
            "E_OUTPUT_CONTRACT",
            `${step.id}.outputs.${out.name}`,
            `Output minItems (${out.minItems}) cannot exceed maxItems (${out.maxItems}).`,
          );
        }
        outNames.add(out.name);
        const isForEachStep = step.execution?.mode === "for_each";
        const isItemBuiltin = (v) =>
          v === "item" || v.startsWith("item.") || ["item_id", "item_label", "item_index", "item_total"].includes(v);
        const seenOutVars = new Set();
        for (const [fKey, fVal] of [
          ["name", out.name],
          ["dir", out.dir],
          ["path", out.path],
        ]) {
          if (typeof fVal !== "string" || !fVal) continue;
          for (const vn of extractSingleBraceVars(fVal)) {
            if (isForEachStep && isItemBuiltin(vn)) continue;
            if (!declaredVarSet.has(vn) && !seenOutVars.has(vn)) {
              seenOutVars.add(vn);
              add(
                "warning",
                "W_UNDECLARED_VAR",
                fKey === "name" ? `${step.id}.outputs.${out.name}` : `${step.id}.outputs.${out.name}.${fKey}`,
                `Undeclared variable {${vn}} in "${fVal}" (step "${step.id}").`,
              );
            }
          }
        }
      });
    }

    if (!step.transitions || !step.transitions.on_pass) {
      add("error", "E_ON_PASS_MISSING", `${step.id}.transitions.on_pass`, "Step must define transitions.on_pass.");
    }
  });

  // Second pass: cross-step references, type consistency, loop bounds, inject integrity
  const injectedSlotsByStep = new Map();
  const graphAdj = new Map();
  let canReachEnd = false;

  doc.steps.forEach((step, idx) => {
    if (!step || !step.id) return;
    graphAdj.set(step.id, new Set());

    for (const trigField of ["from", "or_after_step"]) {
      if (Array.isArray(step.trigger?.[trigField])) {
        step.trigger[trigField].forEach((refId) => {
          if (refId === step.id) {
            add(
              "error",
              "E_TRIGGER_SELF",
              `${step.id}.trigger.${trigField}`,
              `Step "${step.id}" cannot reference itself in trigger.${trigField}.`,
            );
          } else if (!stepMap.has(refId)) {
            add(
              "error",
              "E_TRIGGER_REF",
              `${step.id}.trigger.${trigField}`,
              `Referenced trigger step "${refId}" does not exist.`,
            );
          }
        });
      }
    }

    if (Array.isArray(step.inputs)) {
      step.inputs.forEach((inp) => {
        if (!inp || !inp.from) return;
        const match = String(inp.from).match(/^steps\.([a-zA-Z0-9_-]+)\.outputs\.([a-zA-Z0-9._\-{}*]+)$/);
        if (!match) {
          add(
            "error",
            "E_INPUT_FROM_SYNTAX",
            `${step.id}.inputs.${inp.name}.from`,
            `Invalid "from" reference "${inp.from}". Expected "steps.<step_id>.outputs.<output_name>".`,
          );
          return;
        }
        const [, prodStepId, prodOutName] = match;
        if (prodStepId === step.id) {
          add(
            "error",
            "E_INPUT_SELF",
            `${step.id}.inputs.${inp.name}.from`,
            `Step "${step.id}" cannot consume its own output "${prodOutName}" as a 1st-run input.`,
          );
          return;
        }
        const prodStep = stepMap.get(prodStepId);
        if (!prodStep) {
          add(
            "error",
            "E_INPUT_STEP_REF",
            `${step.id}.inputs.${inp.name}.from`,
            `Referenced producer step "${prodStepId}" does not exist.`,
          );
          return;
        }
        const prodOut = (prodStep.outputs || []).find((o) => o && o.name === prodOutName);
        if (!prodOut) {
          add(
            "error",
            "E_INPUT_OUT_REF",
            `${step.id}.inputs.${inp.name}.from`,
            `Step "${prodStepId}" does not declare output "${prodOutName}".`,
          );
          return;
        }
        if (inp.type && prodOut.type && inp.type !== prodOut.type) {
          add(
            "warning",
            "W_INPUT_TYPE_MISMATCH",
            `${step.id}.inputs.${inp.name}.type`,
            `Input type "${inp.type}" differs from producer "${prodStepId}.outputs.${prodOutName}" type "${prodOut.type}".`,
          );
        }
        const prodIdx = stepIndexMap.get(prodStepId);
        if (typeof prodIdx === "number" && prodIdx > idx && inp.required !== false) {
          add(
            "warning",
            "W_INPUT_DOWNSTREAM",
            `${step.id}.inputs.${inp.name}.from`,
            `Required input references downstream step "${prodStepId}" (#${prodIdx + 1} > #${idx + 1}).`,
          );
        }
      });
    }

    if (step.with && typeof step.with === "object") {
      Object.entries(step.with).forEach(([paramKey, expr]) => {
        const match = String(expr ?? "").match(/^steps\.([a-zA-Z0-9_-]+)\.outputs\.([a-zA-Z0-9._\-{}*]+)$/);
        if (!match) return;
        const [, prodStepId, prodOutName] = match;
        const prodStep = stepMap.get(prodStepId);
        if (!prodStep) {
          add(
            "error",
            "E_WITH_STEP_REF",
            `${step.id}.with.${paramKey}`,
            `Referenced producer step "${prodStepId}" does not exist.`,
          );
        } else if (!(prodStep.outputs || []).some((o) => o && o.name === prodOutName)) {
          add(
            "error",
            "E_WITH_OUT_REF",
            `${step.id}.with.${paramKey}`,
            `Step "${prodStepId}" does not declare output "${prodOutName}".`,
          );
        }
      });
    }

    if (step.execution?.mode === "for_each" && step.execution.items) {
      const match = String(step.execution.items).match(/^steps\.([a-zA-Z0-9_-]+)\.outputs\.([a-zA-Z0-9._\-{}*]+)/);
      if (match) {
        const [, prodStepId, prodOutName] = match;
        const prodStep = stepMap.get(prodStepId);
        if (!prodStep) {
          add(
            "error",
            "E_FOREACH_STEP_REF",
            `${step.id}.execution.items`,
            `Referenced step "${prodStepId}" does not exist.`,
          );
        } else if (!(prodStep.outputs || []).some((o) => o && o.name === prodOutName)) {
          add(
            "error",
            "E_FOREACH_OUT_REF",
            `${step.id}.execution.items`,
            `Step "${prodStepId}" does not declare output "${prodOutName}".`,
          );
        }
      }
    }

    const checkEdge = (edge, edgePath, isFailEdge) => {
      if (!edge || typeof edge !== "object") {
        add("error", "E_EDGE_OBJECT", edgePath, "Transition edge must be an object.");
        return;
      }

      if (!isFailEdge && Array.isArray(edge.parallel)) {
        if (edge.parallel.length < 2) {
          add(
            "error",
            "E_PARALLEL_MIN",
            `${edgePath}.parallel`,
            "Parallel fork must list at least 2 target steps.",
          );
        }
        const seenTargets = new Set();
        edge.parallel.forEach((pTarget, pIdx) => {
          if (pTarget === step.id) {
            add(
              "error",
              "E_PASS_SELF_LOOP",
              `${edgePath}.parallel[${pIdx}]`,
              `Step "${step.id}" cannot fork to itself.`,
            );
          } else if (terminalStates.has(pTarget)) {
            add(
              "error",
              "E_PARALLEL_TERMINAL",
              `${edgePath}.parallel[${pIdx}]`,
              `Parallel fork target "${pTarget}" cannot be a terminal state.`,
            );
          } else if (!stepMap.has(pTarget)) {
            add(
              "error",
              "E_EDGE_TARGET",
              `${edgePath}.parallel[${pIdx}]`,
              `Parallel target step "${pTarget}" does not exist.`,
            );
          } else if (seenTargets.has(pTarget)) {
            add(
              "warning",
              "W_PARALLEL_DUP",
              `${edgePath}.parallel[${pIdx}]`,
              `Duplicate parallel target "${pTarget}".`,
            );
          } else {
            seenTargets.add(pTarget);
            graphAdj.get(step.id).add(pTarget);
          }
        });
        return;
      }

      if (!edge.goto) {
        add("error", "E_EDGE_GOTO", `${edgePath}.goto`, 'Transition edge is missing required "goto".');
        return;
      }

      const isTerminal = terminalStates.has(edge.goto);
      const targetStep = stepMap.get(edge.goto);

      if (edge.goto === "END") canReachEnd = true;
      if (!isTerminal && targetStep) graphAdj.get(step.id).add(edge.goto);

      if (!isTerminal && !targetStep) {
        add("error", "E_EDGE_TARGET", `${edgePath}.goto`, `Target step "${edge.goto}" does not exist.`);
      }

      if (!isFailEdge && edge.goto === step.id) {
        add(
          "error",
          "E_PASS_SELF_LOOP",
          `${edgePath}.goto`,
          `Step "${step.id}" cannot transition to itself on_pass (creates an unbounded loop).`,
        );
      }

      if (isFailEdge && !isTerminal) {
        if (!edge.bounds || typeof edge.bounds.max !== "number" || edge.bounds.max < 1) {
          add(
            "error",
            "E_LOOP_UNBOUNDED",
            `${edgePath}.bounds.max`,
            `Loop edge "${step.id} -> ${edge.goto}" must specify bounds.max >= 1 to prevent infinite loops.`,
          );
        }
        if (!edge.onExhausted || !edge.onExhausted.goto) {
          add(
            "warning",
            "W_LOOP_NO_EXHAUSTED",
            `${edgePath}.onExhausted`,
            `Loop edge "${step.id} -> ${edge.goto}" should define onExhausted.goto (e.g., HUMAN_ESCALATION or ABORT).`,
          );
        }
      }

      if (
        edge.bounds &&
        typeof edge.bounds.min === "number" &&
        typeof edge.bounds.max === "number" &&
        edge.bounds.min > edge.bounds.max
      ) {
        add(
          "error",
          "E_EDGE_BOUNDS_RANGE",
          `${edgePath}.bounds`,
          `bounds.min (${edge.bounds.min}) cannot exceed bounds.max (${edge.bounds.max}).`,
        );
      }

      if (edge.escalate && typeof edge.escalate === "object") {
        if (isTerminal) {
          add(
            "warning",
            "W_TERMINAL_ESCALATE",
            `${edgePath}.escalate`,
            `Escalation has no effect on terminal transition "${edge.goto}".`,
          );
        }
        if (
          edge.escalate.effort &&
          edge.escalate.effort !== "+1" &&
          !allowedEscEfforts.has(edge.escalate.effort)
        ) {
          add(
            "error",
            "E_ESCALATE_EFFORT",
            `${edgePath}.escalate.effort`,
            `Invalid escalation effort "${edge.escalate.effort}". Allowed: +1, ${Array.from(allowedEscEfforts).join(", ")}.`,
          );
        }
      }

      if (edge.onExhausted?.goto) {
        const exTarget = edge.onExhausted.goto;
        if (exTarget === "END") canReachEnd = true;
        if (!terminalStates.has(exTarget) && !stepMap.has(exTarget)) {
          add(
            "error",
            "E_EXHAUSTED_TARGET",
            `${edgePath}.onExhausted.goto`,
            `onExhausted target "${exTarget}" does not exist.`,
          );
        } else if (!terminalStates.has(exTarget)) {
          graphAdj.get(step.id).add(exTarget);
        }
      }

      if (edge.inject && typeof edge.inject === "object") {
        if (isTerminal) {
          add(
            "warning",
            "W_TERMINAL_INJECT",
            `${edgePath}.inject`,
            `Inject block has no effect on terminal transition "${edge.goto}".`,
          );
        } else if (targetStep) {
          if (!injectedSlotsByStep.has(targetStep.id)) injectedSlotsByStep.set(targetStep.id, new Set());
          const targetInputs = Array.isArray(targetStep.inputs) ? targetStep.inputs : [];

          Object.entries(edge.inject).forEach(([slotName, exprRaw]) => {
            injectedSlotsByStep.get(targetStep.id).add(slotName);
            const expr = String(exprRaw ?? "");
            const targetInp = targetInputs.find((i) => i && i.name === slotName);

            if (!targetInp) {
              add(
                "error",
                "E_INJECT_TARGET_MISSING",
                `${edgePath}.inject.${slotName}`,
                `Target step "${edge.goto}" has no input slot named "${slotName}".`,
              );
            } else if (targetInp.required !== false && !targetInp.from && !targetInp.source) {
              add(
                "warning",
                "W_INJECT_SLOT_REQUIRED",
                `${edgePath}.inject.${slotName}`,
                `Retry inject slot "${edge.goto}.inputs.${slotName}" should set "required: false".`,
              );
            }

            const outMatch = expr.match(/^outputs\.([a-zA-Z0-9._\-{}*]+)$/);
            const verMatch = expr.match(/^verification\.([a-zA-Z0-9_-]+)(?:\..+)?$/);
            if (outMatch) {
              const outName = outMatch[1];
              const srcOut = (step.outputs || []).find((o) => o && o.name === outName);
              if (!srcOut) {
                add(
                  "error",
                  "E_INJECT_SRC_OUTPUT",
                  `${edgePath}.inject.${slotName}`,
                  `Inject expression "${expr}" references non-existent output "${outName}" on step "${step.id}".`,
                );
              } else if (
                targetInp &&
                targetInp.type &&
                srcOut.type &&
                expr === `outputs.${outName}` &&
                targetInp.type !== srcOut.type
              ) {
                add(
                  "warning",
                  "W_INJECT_TYPE_MISMATCH",
                  `${edgePath}.inject.${slotName}`,
                  `Injected output "${step.id}.outputs.${outName}" (${srcOut.type}) differs from target slot "${edge.goto}.inputs.${slotName}" (${targetInp.type}).`,
                );
              }
            } else if (verMatch) {
              const verId = verMatch[1];
              const srcVer = (step.verification || []).find((v) => v && v.id === verId);
              if (!srcVer) {
                add(
                  "error",
                  "E_INJECT_SRC_VER",
                  `${edgePath}.inject.${slotName}`,
                  `Inject expression "${expr}" references non-existent verification gate "${verId}" on step "${step.id}".`,
                );
              }
            }
          });
        }
      }
    };

    const passEdges = toArr(step.transitions?.on_pass);
    passEdges.forEach((e, i) =>
      checkEdge(
        e,
        Array.isArray(step.transitions?.on_pass)
          ? `${step.id}.transitions.on_pass[${i}]`
          : `${step.id}.transitions.on_pass`,
        false,
      ),
    );
    if (passEdges.length > 1) {
      const unguarded = passEdges.filter((e) => e && !e.when && !e.default);
      if (unguarded.length > 0) {
        add(
          "warning",
          "W_PASS_BRANCH_UNGUARDED",
          `${step.id}.transitions.on_pass`,
          'Multiple on_pass branches should each declare "when" or "default: true".',
        );
      }
    }

    const failEdges = toArr(step.transitions?.on_fail);
    failEdges.forEach((e, i) =>
      checkEdge(
        e,
        Array.isArray(step.transitions?.on_fail)
          ? `${step.id}.transitions.on_fail[${i}]`
          : `${step.id}.transitions.on_fail`,
        true,
      ),
    );
    if (failEdges.length > 1) {
      const unguarded = failEdges.filter((e) => e && !e.when && !e.default);
      if (unguarded.length > 0) {
        add(
          "warning",
          "W_FAIL_BRANCH_UNGUARDED",
          `${step.id}.transitions.on_fail`,
          'Multiple on_fail branches should each declare "when" or "default: true".',
        );
      }
    }
  });

  // Reachability & orphan retry-only slots & END transition reachability
  const visited = new Set();
  const queue = [];
  doc.steps.forEach((s, i) => {
    if (!s || !s.id) return;
    if (i === 0 || (s.trigger && ["manual", "webhook", "schedule"].includes(s.trigger.type))) {
      if (!visited.has(s.id)) {
        visited.add(s.id);
        queue.push(s.id);
      }
    }
  });
  while (queue.length > 0) {
    const cur = queue.shift();
    const neighbors = graphAdj.get(cur) || new Set();
    neighbors.forEach((n) => {
      if (!visited.has(n)) {
        visited.add(n);
        queue.push(n);
      }
    });
  }

  doc.steps.forEach((step) => {
    if (!step || !step.id) return;
    if (!visited.has(step.id)) {
      add("warning", "W_STEP_UNREACHABLE", step.id, `Step "${step.id}" is unreachable from any entry step.`);
    }

    const activeInjects = injectedSlotsByStep.get(step.id) || new Set();
    if (Array.isArray(step.inputs)) {
      step.inputs.forEach((inp) => {
        if (
          inp &&
          inp.name &&
          inp.required === false &&
          !inp.from &&
          !inp.source &&
          !activeInjects.has(inp.name)
        ) {
          add(
            "warning",
            "W_ORPHAN_INJECT_SLOT",
            `${step.id}.inputs.${inp.name}`,
            `Optional input "${inp.name}" has no source/from and is not injected by any on_fail loop.`,
          );
        }
      });
    }
  });

  if (!canReachEnd) {
    add("warning", "W_NO_END_TRANSITION", "steps", 'No step transitions to terminal state "END".');
  }

  return diagnostics;
}
