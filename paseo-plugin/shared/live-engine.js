// AUTO-GENERATED FROM core/ — DO NOT EDIT DIRECTLY. Run `node scripts/sync-core.mjs`.
/**
 * AgenticWorkflow Live Execution Engine (Pure ESM, Zero Imports)
 *
 * Shared pure-JavaScript workflow execution primitives imported by BOTH:
 *   - Herdr Desktop App GPUI JS engine (browser/embedded JS runtime, zero Node built-ins)
 *   - Node.js CLI / headless runner (scripts/workflow-runner.mjs, scripts/test-live-engine.mjs)
 *
 * All filesystem / I/O operations are injected via callbacks:
 *   readFile(absPath) -> Promise<string | null>
 *   listMatches?(dir, pattern) -> Promise<string[]>
 */

const DEFAULT_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const MAX_SNIPPET_CHARS = 2000;
const TERMINAL_STATES = new Set(["END", "ABORT", "HUMAN_ESCALATION"]);
export const LIVE_TERMINAL_STATES = TERMINAL_STATES;
export const DEFAULT_SHELL_GATE_TIMEOUT_MS = 60000;
export const DEFAULT_STEP_TIMEOUT_SEC = 300;
export const MAX_TOTAL_EXECUTIONS = 200;

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

export function stripExtension(name) {
  if (!name || typeof name !== "string") return "";
  const base = getBaseName(name);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

function getBaseName(p) {
  if (!p || typeof p !== "string") return "";
  const clean = p.replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function getDirName(p) {
  if (!p || typeof p !== "string") return ".";
  const clean = p.replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  if (idx < 0) return ".";
  if (idx === 0) return "/";
  return clean.slice(0, idx);
}

function truncateSnippet(text, maxChars = MAX_SNIPPET_CHARS) {
  if (typeof text !== "string") return "";
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n... (truncated)`;
}

export function stripAnsi(text) {
  if (typeof text !== "string") return "";
  // Strip CSI and OSC escape sequences from terminal buffers
  return text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
}

function normalizeHeadingKey(s) {
  return String(s || "")
    .replace(/^#+\s*/, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function slugifyId(s, fallback) {
  const slug = String(s || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || fallback;
}

function buildEffectiveCtx(doc, varValues = {}, extraCtx = {}) {
  const merged = { ...(extraCtx || {}) };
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

function lookupRaw(container, key) {
  if (container == null) return { found: false, value: undefined };
  if (container instanceof Map) {
    if (container.has(key)) return { found: true, value: container.get(key) };
    return { found: false, value: undefined };
  }
  if (typeof container === "object" && Object.prototype.hasOwnProperty.call(container, key)) {
    return { found: true, value: container[key] };
  }
  return { found: false, value: undefined };
}

function lookupStemInContainer(container, stem) {
  if (container == null) return { found: false, value: undefined };
  const keys = container instanceof Map
    ? Array.from(container.keys())
    : typeof container === "object"
    ? Object.keys(container)
    : [];

  // Prefer .json match when multiple files share a stem
  let fallbackKey = null;
  for (const k of keys) {
    if (stripExtension(k) === stem) {
      if (k.toLowerCase().endsWith(".json")) {
        const val = container instanceof Map ? container.get(k) : container[k];
        return { found: true, value: val };
      }
      if (fallbackKey === null) fallbackKey = k;
    }
  }
  if (fallbackKey !== null) {
    const val = container instanceof Map ? container.get(fallbackKey) : container[fallbackKey];
    return { found: true, value: val };
  }
  return { found: false, value: undefined };
}

export function resolveDottedSegments(root, segments) {
  let cur = root;
  let i = 0;
  while (i < segments.length) {
    if (cur == null) return undefined;
    const seg = segments[i];

    // If current value is a raw string (e.g. markdown/text output), extract key:value fields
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

    // Try greedy multi-segment filename match first when next segment looks like an extension
    // e.g. ["design_meta", "json"] -> key "design_meta.json"
    if (i + 1 < segments.length) {
      const joined2 = `${seg}.${segments[i + 1]}`;
      const hit2 = lookupRaw(cur, joined2);
      if (hit2.found) {
        cur = hit2.value;
        i += 2;
        continue;
      }
    }

    // Direct property / Map key lookup
    const hit = lookupRaw(cur, seg);
    if (hit.found) {
      cur = hit.value;
      i += 1;
      continue;
    }

    // Support loadStepOutputsContext shape ({ byName, byStem, missingRequired })
    if (typeof cur === "object" && !(cur instanceof Map) && (cur.byName || cur.byStem)) {
      if (i + 1 < segments.length) {
        const joined2 = `${seg}.${segments[i + 1]}`;
        const hitName2 = lookupRaw(cur.byName, joined2);
        if (hitName2.found) {
          cur = hitName2.value;
          i += 2;
          continue;
        }
      }
      const hitStem = lookupRaw(cur.byStem, seg);
      if (hitStem.found) {
        cur = hitStem.value;
        i += 1;
        continue;
      }
      const hitName = lookupRaw(cur.byName, seg);
      if (hitName.found) {
        cur = hitName.value;
        i += 1;
        continue;
      }
    }

    // Stem fallback (e.g. outputs.design_meta -> outputs["design_meta.json"])
    const stemHit = lookupStemInContainer(cur, seg);
    if (stemHit.found) {
      cur = stemHit.value;
      i += 1;
      continue;
    }

    // Case-insensitive fallback on plain objects
    if (typeof cur === "object" && !(cur instanceof Map) && !Array.isArray(cur)) {
      const lowerSeg = String(seg).toLowerCase();
      const matchedKey = Object.keys(cur).find((k) => k.toLowerCase() === lowerSeg);
      if (matchedKey !== undefined) {
        cur = cur[matchedKey];
        i += 1;
        continue;
      }
    }

    // Array numeric index
    if (Array.isArray(cur) && /^\d+$/.test(String(seg))) {
      cur = cur[Number(seg)];
      i += 1;
      continue;
    }

    return undefined;
  }
  return cur;
}

function parseScalarValue(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    return s.slice(1, -1);
  }
  // Strip wrapping markdown bold/code markers
  const cleaned = s.replace(/^\*\*(.*)\*\*$/, "$1").replace(/^`(.*)`$/, "$1").trim();
  if (cleaned === "true") return true;
  if (cleaned === "false") return false;
  if (cleaned === "null") return null;
  if (/^-?\d+(\.\d+)?$/.test(cleaned)) return Number(cleaned);
  return cleaned;
}

/**
 * Extracts simple `key: value` fields and `PASS`/`FAIL` status markers from
 * Markdown or plain-text artifacts so condition expressions like
 * `outputs.review_doc.status == 'PASS'` work seamlessly on non-JSON outputs.
 */
export function extractTextFields(text) {
  const fields = {};
  if (typeof text !== "string" || !text.trim()) return fields;

  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // Match markdown list / bold / heading / plain key: value
    const kv = line.match(
      /^(?:[-*+>]\s+)?(?:#+\s+)?(?:\*\*|__)?([A-Za-z][A-Za-z0-9 _-]{0,48})(?:\*\*|__)?\s*:\s*(.+)$/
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

  // Mirror verdict -> status if status is absent
  if (fields.status === undefined && fields.verdict !== undefined) {
    fields.status = fields.verdict;
  }

  // Fallback scan for explicit PASS/FAIL verdict lines if status still absent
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
 * `steps.<id>.outputs.<name>`, etc.) from `extraCtx`. Runs up to 4 passes
 * so nested expressions like `${{ workspace.artifactRoot }}/design.md` where
 * `artifactRoot` contains `${{ run.id }}` resolve completely.
 */
export function substituteVars(str, varValues = {}, extraCtx = {}) {
  if (str == null || typeof str !== "string") return "";
  const vars = varValues && typeof varValues === "object" ? varValues : {};
  const ctx = extraCtx && typeof extraCtx === "object" ? extraCtx : {};

  let out = str;
  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    const next = out.replace(/\$\{\{\s*([^}]+?)\s*\}\}|\{([a-zA-Z0-9_.-]+)\}/g, (full, exprPath, varKey) => {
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
        let val = vars[varKey];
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
    });
    out = next;
    if (!changed) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 2. joinPath
// ---------------------------------------------------------------------------

function normalizePosixPath(raw) {
  if (!raw || typeof raw !== "string") return ".";
  const isAbs = raw.startsWith("/");
  const parts = raw.split("/");
  const stack = [];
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
 * Pure-JS POSIX path join (handles absolute paths, trailing slashes, `./`, `..`).
 */
export function joinPath(base, rel) {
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
 * Handles both string paths and `{ name, dir, path }` objects:
 * - Uses substituted `artifact.path` when present.
 * - Otherwise joins substituted `artifact.dir || cwd` with substituted `artifact.name`.
 * - Never drops `name` when `path` is absent.
 */
export function resolveArtifactPath(artifact, cwd = ".", varValues = {}, extraCtx = {}) {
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

  const name = typeof artifact.name === "string"
    ? substituteVars(artifact.name, varValues, extraCtx).trim()
    : "";
  const dirRaw = typeof artifact.dir === "string" && artifact.dir.trim() !== ""
    ? substituteVars(artifact.dir, varValues, extraCtx).trim()
    : "";

  const baseDir = dirRaw ? joinPath(cwd || ".", dirRaw) : (cwd || ".");
  if (!name) return baseDir;
  return joinPath(baseDir, name);
}

// ---------------------------------------------------------------------------
// 4. buildStepPrompt
// ---------------------------------------------------------------------------

/**
 * Builds the complete agent prompt for a workflow step, including:
 * - Header (`[AgenticWorkflow: ... | Step: ...]` + optional `[Item i/n: ...]`)
 * - Retry context (`attempt/max`, `fromStep`, `reason`, `humanComment`, `injectedFiles`, `step.retry_instruction`)
 * - `step.instructions` and `step.custom_instructions` (substituted)
 * - `inputs` via `resolveArtifactPath` (required vs optional)
 * - `outputs` via `resolveArtifactPath` (noting `mode: "update"`)
 * - `verification` criteria (`deterministic` commands + `expectExitCode`, `judge` `rule`/`rubric`)
 */
export function buildStepPrompt(
  step,
  doc,
  varValues = {},
  {
    cwd = ".",
    retryContext = null,
    injectedFiles = [],
    extraCtx = {},
    forEachItem = null,
  } = {}
) {
  const effCtx = buildEffectiveCtx(doc, varValues, extraCtx);
  const sub = (s) => substituteVars(s, varValues, effCtx);
  const wfName = doc?.metadata?.name || doc?.metadata?.id || "Workflow";
  const stepLabel = step?.name || step?.id || "Step";

  const lines = [
    `[AgenticWorkflow: ${wfName} | Step: ${stepLabel} (${step?.id || ""})]`,
  ];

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

  // Optional for_each item detail block
  if (forEachItem && typeof forEachItem === "object") {
    const rawDetail = forEachItem.raw;
    if (rawDetail !== undefined && rawDetail !== null) {
      const detailStr =
        typeof rawDetail === "string"
          ? rawDetail.trim()
          : JSON.stringify(rawDetail, null, 2);
      if (detailStr && detailStr !== forEachItem.label) {
        lines.push("Work Item:");
        lines.push(sub(detailStr));
        lines.push("");
      }
    }
  }

  // Retry context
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

    const mergedInjected = [];
    const seenSlots = new Set();
    const renderInjectedContext = (list) => {
      lines.push("Injected Context:");
      for (const f of list) {
        if (!f) continue;
        const header = f.path ? `- ${f.slot} (${f.path})` : `- ${f.slot}`;
        lines.push(header);
        if (f.snippet) {
          lines.push(
            String(f.snippet)
              .split(/\r?\n/)
              .map((l) => `  ${l}`)
              .join("\n")
          );
        }
      }
      lines.push("");
    };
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
      renderInjectedContext(mergedInjected);
    }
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
            .join("\n")
        );
      }
    }
    lines.push("");
  }

  // Primary & custom instructions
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

  // Inputs
  const inputs = Array.isArray(step?.inputs) ? step.inputs : [];
  if (inputs.length > 0) {
    const inputLines = [];
    for (const inp of inputs) {
      const p = resolveArtifactPath(inp, cwd, varValues, effCtx);
      if (!p) continue;
      const opt = inp && typeof inp === "object" && inp.required === false;
      const srcNote =
        inp && typeof inp === "object" && inp.source
          ? ` [source: ${sub(inp.source)}]`
          : "";
      inputLines.push(
        `- ${p}${opt ? " (optional — read if present, skip if missing)" : " (required)"}${srcNote}`
      );
    }
    if (inputLines.length > 0) {
      lines.push("Inputs:", ...inputLines, "");
    }
  }

  // Outputs
  const outputs = Array.isArray(step?.outputs) ? step.outputs : [];
  if (outputs.length > 0) {
    const outputLines = [];
    for (const out of outputs) {
      const p = resolveArtifactPath(out, cwd, varValues, effCtx);
      if (!p) continue;
      const isUpdate = out && typeof out === "object" && out.mode === "update";
      outputLines.push(
        `- ${p}${isUpdate ? " (mode: update — modify existing file in place)" : ""}`
      );
    }
    if (outputLines.length > 0) {
      lines.push("Expected Outputs:", ...outputLines, "");
    }
  }

  // Verification criteria
  const checks = Array.isArray(step?.verification) ? step.verification : [];
  const detChecks = checks.filter((v) => v?.type === "deterministic" && v.command);
  const judgeChecks = checks.filter((v) => v?.type === "judge" && (v.rule || v.rubric));
  if (detChecks.length > 0 || judgeChecks.length > 0) {
    lines.push("Verification checks that will run after this step:");
    for (const v of detChecks) {
      const code = v.expectExitCode ?? 0;
      lines.push(`- [deterministic:${v.id || "check"}] ${sub(v.command)} (expectExitCode: ${code})`);
    }
    for (const v of judgeChecks) {
      const parts = [];
      if (v.rule) parts.push(`rule: ${sub(v.rule)}`);
      if (v.rubric) parts.push(`rubric: ${sub(v.rubric)}`);
      lines.push(`- [judge:${v.id || "review"}] ${parts.join(" | ")}`);
    }
    lines.push("");
  }

  // Append retry_instruction on retry runs
  if (retryContext && step?.retry_instruction && String(step.retry_instruction).trim()) {
    lines.push("Retry Instruction:");
    lines.push(sub(step.retry_instruction).trim());
    lines.push("");
  }

  return lines.join("\n").trim();
}

// ---------------------------------------------------------------------------
// 5. evaluateCondition (safe pure-JS tokenizer + recursive-descent parser)
// ---------------------------------------------------------------------------

function tokenizeCondition(expr) {
  const tokens = [];
  let i = 0;
  const len = expr.length;

  while (i < len) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    // 3-char operators
    const three = expr.slice(i, i + 3);
    if (three === "===" || three === "!==") {
      tokens.push({ type: "OP", value: three });
      i += 3;
      continue;
    }

    // 2-char operators
    const two = expr.slice(i, i + 2);
    if (two === "&&" || two === "||" || two === "==" || two === "!=" || two === ">=" || two === "<=") {
      tokens.push({ type: "OP", value: two });
      i += 2;
      continue;
    }

    // 1-char punctuation / operators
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

    // String literals '...' or "..."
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

    // Numbers (including negative numbers when at start or after operator/open-bracket/comma)
    const prev = tokens[tokens.length - 1];
    const allowNeg =
      !prev ||
      prev.type === "OP" ||
      (prev.type === "PUNCT" && (prev.value === "(" || prev.value === "[" || prev.value === ","));
    if (
      /[0-9]/.test(ch) ||
      (ch === "-" && allowNeg && i + 1 < len && /[0-9]/.test(expr[i + 1]))
    ) {
      let start = i;
      if (ch === "-") i += 1;
      while (i < len && /[0-9]/.test(expr[i])) i += 1;
      if (i < len && expr[i] === "." && i + 1 < len && /[0-9]/.test(expr[i + 1])) {
        i += 1;
        while (i < len && /[0-9]/.test(expr[i])) i += 1;
      }
      tokens.push({ type: "NUM", value: Number(expr.slice(start, i)) });
      continue;
    }

    // Identifiers & keywords (allow hyphens inside path segments after dot, or standard id chars)
    if (/[a-zA-Z_$]/.test(ch)) {
      let start = i;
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

    // Unrecognized character
    return null;
  }

  return tokens;
}

function evalContains(left, right) {
  if (left == null) return false;
  if (Array.isArray(left)) return left.some((x) => x === right || x == right);
  if (typeof left === "string") return left.includes(String(right ?? ""));
  if (left instanceof Map) return left.has(right);
  if (typeof left === "object") {
    if (typeof left._raw === "string") return left._raw.includes(String(right ?? ""));
    if (typeof left.text === "string") return left.text.includes(String(right ?? ""));
    return Object.prototype.hasOwnProperty.call(left, String(right));
  }
  return false;
}

function evalIn(left, right) {
  if (right == null) return false;
  if (Array.isArray(right)) return right.some((x) => x === left || x == left);
  if (typeof right === "string") return right.includes(String(left ?? ""));
  if (right instanceof Map) return right.has(left);
  if (typeof right === "object") {
    return Object.prototype.hasOwnProperty.call(right, String(left));
  }
  return false;
}

function compareOrdered(left, right, op) {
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
export async function evaluateCondition(expr, ctx = {}) {
  if (typeof expr !== "string" || !expr.trim()) return false;
  const tokens = tokenizeCondition(expr.trim());
  if (!tokens || tokens.length === 0) return null;

  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  function parseOr() {
    let left = parseAnd();
    while (peek()?.type === "OP" && peek().value === "||") {
      consume();
      const right = parseAnd();
      left = Boolean(left) || Boolean(right);
    }
    return left;
  }

  function parseAnd() {
    let left = parseNot();
    while (peek()?.type === "OP" && peek().value === "&&") {
      consume();
      const right = parseNot();
      left = Boolean(left) && Boolean(right);
    }
    return left;
  }

  function parseNot() {
    if (peek()?.type === "OP" && peek().value === "!") {
      consume();
      return !Boolean(parseNot());
    }
    return parseComparison();
  }

  function parseComparison() {
    const left = parsePrimary();
    const tok = peek();
    if (!tok || tok.type !== "OP") return left;

    const op = tok.value;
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

  function parsePrimary() {
    const tok = peek();
    if (!tok) throw new Error("Unexpected end of expression");

    if (tok.type === "PUNCT" && tok.value === "(") {
      consume();
      const val = parseOr();
      if (peek()?.type !== "PUNCT" || peek().value !== ")") {
        throw new Error("Missing closing parenthesis");
      }
      consume();
      return val;
    }

    if (tok.type === "PUNCT" && tok.value === "[") {
      consume();
      const arr = [];
      while (peek() && !(peek().type === "PUNCT" && peek().value === "]")) {
        arr.push(parseOr());
        if (peek()?.type === "PUNCT" && peek().value === ",") {
          consume();
        } else {
          break;
        }
      }
      if (peek()?.type !== "PUNCT" || peek().value !== "]") {
        throw new Error("Missing closing bracket");
      }
      consume();
      return arr;
    }

    if (tok.type === "STR" || tok.type === "NUM" || tok.type === "BOOL" || tok.type === "NULL" || tok.type === "UNDEF") {
      consume();
      return tok.value;
    }

    if (tok.type === "IDENT") {
      const segs = [consume().value];
      while (peek()) {
        if (peek().type === "PUNCT" && peek().value === ".") {
          consume();
          const next = peek();
          if (!next || (next.type !== "IDENT" && next.type !== "NUM" && next.type !== "OP")) {
            throw new Error("Expected property name after '.'");
          }
          segs.push(String(consume().value));
        } else if (peek().type === "PUNCT" && peek().value === "[") {
          consume();
          const keyVal = parseOr();
          if (peek()?.type !== "PUNCT" || peek().value !== "]") {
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

    throw new Error(`Unexpected token: ${tok.value}`);
  }

  try {
    const value = parseOr();
    if (pos !== tokens.length) {
      // Trailing unparsed tokens -> not a valid deterministic expression
      return null;
    }
    return Boolean(value);
  } catch (_) {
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
export async function loadStepOutputsContext(step, cwd = ".", varValues = {}, readFile, extraCtx = {}) {
  const byName = {};
  const byStem = {};
  const missingRequired = [];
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
      } catch (_) {
        // fall through to resolvedPath
      }
    }

    let content = null;
    try {
      content = await readFile(actualPath);
    } catch (_) {
      content = null;
    }

    if (content === null || content === undefined) {
      missingRequired.push({ name: rawName, path: resolvedPath });
      continue;
    }

    const text = String(content);
    let parsedValue = null;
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
      } catch (_) {
        parsedValue = null;
      }
    }

    if (parsedValue === null) {
      const fields = extractTextFields(text);
      const record = { ...fields, text };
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

async function selectTransitionEdge(rawEdges, ctx = {}) {
  if (!rawEdges) return { edge: null, matchedBy: "none" };
  const edges = Array.isArray(rawEdges) ? rawEdges : [rawEdges];
  if (edges.length === 0) return { edge: null, matchedBy: "none" };

  // 1. Evaluate `when` edges in order
  for (const edge of edges) {
    if (edge && typeof edge.when === "string" && edge.when.trim()) {
      const matched = await evaluateCondition(edge.when, ctx);
      if (matched === true) {
        return { edge, matchedBy: "when" };
      }
    }
  }

  // 2. Check explicit `default: true` edge
  for (const edge of edges) {
    if (edge && edge.default === true) {
      return { edge, matchedBy: "default" };
    }
  }

  // 3. Fallback to first unconditional edge (no `when`)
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
export async function selectPassEdge(step, ctx = {}) {
  return selectTransitionEdge(step?.transitions?.on_pass, ctx);
}

/**
 * Selects the matching `transitions.on_fail` edge.
 */
export async function selectFailEdge(step, ctx = {}) {
  return selectTransitionEdge(step?.transitions?.on_fail, ctx);
}

// ---------------------------------------------------------------------------
// 9. resolveEscalatedExecutor
// ---------------------------------------------------------------------------

const PROVIDER_ALIAS_GROUPS = [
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

function canonicalProviderKey(raw) {
  const norm = String(raw ?? "").trim().toLowerCase();
  if (!norm) return "";
  for (const grp of PROVIDER_ALIAS_GROUPS) {
    if (grp.includes(norm)) return grp[0];
  }
  return norm;
}

export function getStepExecutorProvider(step) {
  const raw = String(step?.executor?.provider ?? step?.executor?.runtime ?? "").trim();
  if (!raw || /^(default|inherit|auto|orchestrator|portable)$/i.test(raw)) return "";
  return raw;
}

export function resolveStepProviderId(stepOrRaw, fallbackProvider = null, candidates = []) {
  const raw =
    stepOrRaw && typeof stepOrRaw === "object"
      ? getStepExecutorProvider(stepOrRaw)
      : (() => {
          const s = String(stepOrRaw ?? "").trim();
          return !s || /^(default|inherit|auto|orchestrator|portable)$/i.test(s) ? "" : s;
        })();

  const explicit = Boolean(raw);
  const requested = explicit ? raw : String(fallbackProvider ?? "").trim();
  if (!requested) {
    return { requested: "", resolvedId: "", explicit: false, matched: false };
  }

  const list = Array.isArray(candidates) ? candidates : [];
  const normList = list
    .map((item) => {
      if (typeof item === "string") {
        const s = item.trim();
        return s ? { id: s, names: [s] } : null;
      }
      if (item && typeof item === "object") {
        const id = String(item.id ?? "").trim();
        if (!id) return null;
        return {
          id,
          names: [id, item.name, item.shortName].map((v) => String(v ?? "").trim()).filter(Boolean),
        };
      }
      return null;
    })
    .filter(Boolean);

  const reqLower = requested.toLowerCase();
  const reqCanon = canonicalProviderKey(requested);

  const idMatch = normList.find((c) => c.id.toLowerCase() === reqLower);
  if (idMatch) return { requested, resolvedId: idMatch.id, explicit, matched: true };

  const nameMatch = normList.find((c) => c.names.some((n) => n.toLowerCase() === reqLower));
  if (nameMatch) return { requested, resolvedId: nameMatch.id, explicit, matched: true };

  const aliasMatch = normList.find((c) => c.names.some((n) => canonicalProviderKey(n) === reqCanon));
  if (aliasMatch) return { requested, resolvedId: aliasMatch.id, explicit, matched: true };

  return { requested, resolvedId: requested, explicit, matched: false };
}

/**
 * Returns a new `executor` object applying `failEdge?.escalate`:
 * - Overrides `provider` and/or `model` if set on `escalate`.
 * - Applies `escalate.effort`: if `"+1"`, bumps one step higher in
 *   `runtimeProfile.efforts` (or `DEFAULT_EFFORTS`); otherwise sets explicit effort.
 */
export function resolveEscalatedExecutor(step, failEdge, runtimeProfile = {}) {
  const next = { ...(step?.executor || {}) };
  const esc = failEdge?.escalate;
  if (!esc || typeof esc !== "object") return next;

  if (typeof esc.provider === "string" && esc.provider.trim()) {
    next.provider = esc.provider.trim();
    delete next.runtime;
  }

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
      let idx = scale.indexOf(curRaw);

      if (idx >= 0) {
        next.effort = scale[Math.min(idx + 1, scale.length - 1)];
      } else {
        // Check if current effort is in DEFAULT_EFFORTS and find next higher level in `scale`
        const stdIdx = DEFAULT_EFFORTS.indexOf(curRaw);
        if (stdIdx >= 0) {
          let bumped = null;
          for (let j = stdIdx + 1; j < DEFAULT_EFFORTS.length; j++) {
            if (scale.includes(DEFAULT_EFFORTS[j])) {
              bumped = DEFAULT_EFFORTS[j];
              break;
            }
          }
          next.effort = bumped || scale[scale.length - 1];
        } else {
          // Unknown / orchestrator / auto -> step above defaultEffort or upper half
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
 * Supports `outputs.<file>`, `verification.<id>.stderr`,
 * `verification.<id>.input.comment`, `steps.<id>.outputs.<file>`, etc.
 */
export async function resolveInjectPayload(
  failEdge,
  {
    step = null,
    cwd = ".",
    varValues = {},
    readFile = null,
    verificationResults = {},
    humanComment = "",
    extraCtx = {},
  } = {}
) {
  const lines = [];
  const injectedFiles = [];
  const injectMap = failEdge?.inject;
  if (!injectMap || typeof injectMap !== "object") {
    return { lines, injectedFiles };
  }

  const sub = (s) =>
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

      let content = null;
      if (typeof readFile === "function") {
        try {
          content = await readFile(resolvedPath);
        } catch (_) {
          content = null;
        }
      }
      const snippet = content != null ? truncateSnippet(String(content)) : "";
      injectedFiles.push({ slot, path: resolvedPath, snippet });
      lines.push(
        snippet
          ? `Injected ${slot} from ${resolvedPath}`
          : `Injected ${slot} from ${resolvedPath} (not found on disk)`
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
      if ((val === undefined || val === null || val === "") && fieldSegs[fieldSegs.length - 1] === "comment" && humanComment) {
        val = humanComment;
      }
      const text = val != null ? truncateSnippet(typeof val === "object" ? JSON.stringify(val, null, 2) : String(val)) : "";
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
      let content = null;
      if (typeof readFile === "function") {
        try {
          content = await readFile(resolvedPath);
        } catch (_) {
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
    let filePath = null;
    if (typeof readFile === "function" && evaluated && !evaluated.includes("\n")) {
      const candidate = resolveArtifactPath(evaluated, cwd, varValues, extraCtx);
      try {
        const content = await readFile(candidate);
        if (content != null) {
          filePath = candidate;
          snippet = truncateSnippet(String(content));
        }
      } catch (_) {}
    }
    injectedFiles.push({ slot, path: filePath, snippet });
    lines.push(filePath ? `Injected ${slot} from ${filePath}` : `Injected ${slot}: ${snippet}`);
  }

  return { lines, injectedFiles };
}

// ---------------------------------------------------------------------------
// 11. parseForEachItems
// ---------------------------------------------------------------------------

function parseDependencyList(raw) {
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

function extractDepsFromText(text, depField) {
  if (!text) return [];
  const fieldPatterns = [];
  if (depField) {
    const escaped = depField.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    fieldPatterns.push(escaped);
    fieldPatterns.push(escaped.replace(/_/g, "[_\\s-]"));
  } else {
    fieldPatterns.push("depends[_\\s-]?on", "dependencies");
  }
  const pat = new RegExp(
    `(?:${fieldPatterns.join("|")})(?:\\*\\*|__)?\\s*[:=]\\s*([^\\n)]+)`,
    "i"
  );
  const m = text.match(pat);
  if (!m) return [];
  return parseDependencyList(m[1]);
}

function parseItemHeadingOrBullet(text, idx, depField, bodyText = "") {
  const cleanTitle = text
    .replace(/^#+\s*/, "")
    .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
    .trim();

  // Extract ID prefix patterns like "UC-1: Login", "**UC-1**: Login", "[task-1] Build API"
  let id = "";
  const bracketMatch = cleanTitle.match(/^\[([A-Za-z0-9_.-]+)\]\s*(.*)$/);
  const colonMatch = cleanTitle.match(/^(?:\*\*|__)?([A-Za-z0-9][A-Za-z0-9_.-]{0,40})(?:\*\*|__)?\s*[:–—-]\s+(.+)$/);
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

function parseMarkdownForEach(content, itemKey, depField) {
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

  // 1. Try sub-headings inside the section (e.g., #### UC-1: ...)
  const subHeadingIndices = [];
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
      const nextIdx =
        idx + 1 < topSubHeadings.length ? topSubHeadings[idx + 1].index : sectionLines.length;
      const body = sectionLines
        .slice(h.index + 1, nextIdx)
        .join("\n")
        .trim();
      return parseItemHeadingOrBullet(h.title, idx, depField, body);
    });
  }

  // 2. Try top-level bullets or numbered list items inside the section
  const listItems = [];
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
      parseItemHeadingOrBullet(it.title, idx, depField, it.bodyLines.join("\n"))
    );
  }

  // 3. Fallback to non-empty non-heading lines
  const nonEmpty = sectionLines
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && !/^[-*_]{3,}$/.test(l));
  return nonEmpty.map((line, idx) => parseItemHeadingOrBullet(line, idx, depField, ""));
}

function normalizeCommitEntry(entry, idx) {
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
    sha = String(entry.sha ?? entry.hash ?? entry.commit ?? entry.id ?? "").trim();
    const rawMsg = entry.subject ?? entry.message ?? entry.title ?? "";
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

function normalizeCommitItems(rawCommits) {
  const list =
    typeof rawCommits === "string"
      ? rawCommits.split(/\r?\n/).filter((l) => l.trim())
      : Array.isArray(rawCommits)
      ? rawCommits
      : [];
  const items = [];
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
export async function parseForEachItems(step, doc, cwd = ".", varValues = {}, readFile, extraCtx = {}) {
  const execCfg = step?.execution;
  if (!execCfg || typeof execCfg.items !== "string" || !execCfg.items.trim()) {
    return [];
  }

  const effCtx = buildEffectiveCtx(doc, varValues, extraCtx);
  const itemsExpr = substituteVars(execCfg.items, varValues, effCtx).trim();
  const itemKey = typeof execCfg.item_key === "string" ? execCfg.item_key.trim() : "";
  const depField = typeof execCfg.dependency_field === "string" ? execCfg.dependency_field.trim() : "";

  // Special source: git commits produced by an upstream step or current git context
  const stepCommitsMatch = itemsExpr.match(/^steps\.([a-zA-Z0-9_-]+)\.commits$/);
  const isDirectCommits = itemsExpr === "commits" || itemsExpr === "git.commits";
  if (stepCommitsMatch || isDirectCommits) {
    const producerId = stepCommitsMatch ? stepCommitsMatch[1] : null;
    let rawCommits = null;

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
      } catch (_) {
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
    } catch (_) {
      // keep resolvedPath
    }
  }

  let content = null;
  if (typeof readFile === "function" && resolvedPath) {
    try {
      content = await readFile(resolvedPath);
    } catch (_) {
      content = null;
    }
  }

  // Fallback to in-memory extraCtx (e.g. trigger.payload.items) when no file found
  let parsedJson = null;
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
      } catch (_) {
        parsedJson = null;
      }
    }
  }

  // JSON array or object
  if (parsedJson !== null) {
    let arr = null;
    if (Array.isArray(parsedJson)) {
      arr = parsedJson;
    } else if (typeof parsedJson === "object") {
      if (itemKey) {
        const candidate = itemKey.includes(".")
          ? resolveDottedSegments(parsedJson, itemKey.split("."))
          : parsedJson[itemKey];
        if (Array.isArray(candidate)) arr = candidate;
      } else {
        const firstArrKey = Object.keys(parsedJson).find((k) => Array.isArray(parsedJson[k]));
        if (firstArrKey) arr = parsedJson[firstArrKey];
      }
    }
    if (!Array.isArray(arr)) return [];

    return arr.map((entry, idx) => {
      if (entry == null || typeof entry !== "object") {
        const s = String(entry ?? `item-${idx + 1}`);
        return { id: s, label: s, raw: entry, dependsOn: [] };
      }
      const id = String(entry.id ?? entry.key ?? entry.slug ?? entry.name ?? entry.title ?? `item-${idx + 1}`);
      const label = String(entry.label ?? entry.title ?? entry.name ?? entry.description ?? id);
      const rawDeps = depField
        ? entry[depField]
        : entry.depends_on !== undefined
        ? entry.depends_on
        : entry.dependsOn;
      return {
        id,
        label,
        raw: entry,
        dependsOn: parseDependencyList(rawDeps),
      };
    });
  }

  // Markdown / plain text
  return parseMarkdownForEach(String(content), itemKey, depField);
}

// ---------------------------------------------------------------------------
// 12. runWithConcurrencyAndDeps
// ---------------------------------------------------------------------------

/**
 * Async DAG fan-out scheduler honoring `item.dependsOn` prerequisites and
 * `maxConcurrency` limit. Returns `{ results, allPassed, failedItems }`.
 */
export async function runWithConcurrencyAndDeps(
  items,
  { maxConcurrency = 3, runItem, isAborted = () => false } = {}
) {
  if (!Array.isArray(items) || items.length === 0) {
    return { results: [], allPassed: true, failedItems: [] };
  }
  if (typeof runItem !== "function") {
    throw new Error("runWithConcurrencyAndDeps requires a runItem function");
  }

  const limit = Math.max(1, Number(maxConcurrency) || 3);
  const total = items.length;
  const knownIds = new Set(items.map((it, i) => String(it?.id ?? `item-${i + 1}`)));

  const results = new Array(total);
  const state = new Array(total).fill("pending"); // pending | running | passed | failed
  const statusById = new Map();
  let inFlight = 0;

  return new Promise((resolve) => {
    const finishIfDone = () => {
      if (inFlight > 0) return;

      // Check if any pending items remain (abort or cycle)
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
      // First propagate dependency failures to dependent pending items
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

      // Launch ready items up to `limit`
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
              const failed =
                val === false ||
                (val &&
                  typeof val === "object" &&
                  (val.ok === false ||
                    val.outcome === "failed" ||
                    val.outcome === "fail" ||
                    val.outcome === "abort" ||
                    val.outcome === "error"));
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
                reason: !ok && val && typeof val === "object" ? val.reason || val.error || "Item failed" : undefined,
              };
            },
            (err) => {
              state[i] = "failed";
              statusById.set(id, "failed");
              results[i] = {
                id,
                label: item?.label ?? id,
                item,
                index: i,
                ok: false,
                error: err,
                reason: err?.message || String(err),
              };
            }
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
export function buildJudgePrompt(gate, step, cwd = ".", varValues = {}, outputsSummary = "") {
  const sub = (s) => substituteVars(s, varValues, {});
  const stepLabel = step?.name || step?.id || "step";
  const gateId = gate?.id || "judge";

  const lines = [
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
    lines.push("Review Guidance:", sub(gate.prompt || gate.message).trim(), "");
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
    "REASON: <concise one-line justification>"
  );

  return lines.join("\n").trim();
}

/**
 * Parses `VERDICT: PASS` / `VERDICT: FAIL` + reason from judge model output
 * (ANSI-safe, ignores echoed prompt template lines).
 */
export function parseJudgeVerdict(text) {
  if (typeof text !== "string" || !text.trim()) {
    return { verdict: "UNKNOWN", passed: false, reason: "Empty judge output" };
  }

  const clean = stripAnsi(text);
  const lines = clean.split(/\r?\n/);

  let verdict = "UNKNOWN";
  let verdictLineIdx = -1;
  let inlineReason = "";

  const isTemplateEcho = (line) =>
    /\(or\s+(?:VERDICT:\s*)?FAIL\)/i.test(line) ||
    /PASS\s*[|/]\s*FAIL/i.test(line) ||
    /<concise/i.test(line);

  // Scan all lines and take the LAST real verdict match
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || isTemplateEcho(line)) continue;

    const m = line.match(
      /^(?:[-*#>\s]*)(?:\*\*|__)?(?:VERDICT|RESULT|STATUS)(?:\*\*|__)?\s*[:=-]\s*(?:\*\*|__)?(PASS|FAIL)(?:\*\*|__)?(?:\s*[-–—:|]\s*(.+))?$/i
    );
    if (m) {
      verdict = m[1].toUpperCase();
      verdictLineIdx = i;
      inlineReason = (m[2] || "").trim();
    }
  }

  let reason = inlineReason;
  // Look for REASON: line after (or anywhere if none after) the verdict line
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

async function artifactExists(resolvedPath, readFile, listMatches) {
  if (!resolvedPath) return false;
  if (resolvedPath.includes("*") && typeof listMatches === "function") {
    try {
      const matches = await listMatches(getDirName(resolvedPath), getBaseName(resolvedPath));
      return Array.isArray(matches) && matches.length > 0;
    } catch (_) {
      return false;
    }
  }
  if (typeof readFile !== "function") return false;
  try {
    const content = await readFile(resolvedPath);
    return content !== null && content !== undefined;
  } catch (_) {
    return false;
  }
}

/**
 * Checks step `inputs` (`required !== false`) and `outputs` on disk via `readFile`
 * (and optional `extraCtx.listMatches` for wildcard patterns).
 * Returns `{ missingInputs, presentInputs, missingOutputs, presentOutputs }`.
 */
export async function checkStepArtifacts(step, cwd = ".", varValues = {}, readFile, extraCtx = {}) {
  const missingInputs = [];
  const presentInputs = [];
  const missingOutputs = [];
  const presentOutputs = [];
  const listMatches = typeof extraCtx?.listMatches === "function" ? extraCtx.listMatches : null;

  const inputs = Array.isArray(step?.inputs) ? step.inputs : [];
  for (const inp of inputs) {
    const resolvedPath = resolveArtifactPath(inp, cwd, varValues, extraCtx);
    if (!resolvedPath) continue;
    const name =
      typeof inp === "string"
        ? getBaseName(resolvedPath)
        : substituteVars(inp.name || "", varValues, extraCtx).trim() || getBaseName(resolvedPath);
    const required = !(inp && typeof inp === "object" && inp.required === false);
    const exists = await artifactExists(resolvedPath, readFile, listMatches);
    const entry = { name, path: resolvedPath, required };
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
    const mode = out && typeof out === "object" && out.mode ? out.mode : "create";
    const exists = await artifactExists(resolvedPath, readFile, listMatches);
    const entry = { name, path: resolvedPath, mode };
    if (exists) {
      presentOutputs.push(entry);
    } else {
      missingOutputs.push(entry);
    }
  }

  return { missingInputs, presentInputs, missingOutputs, presentOutputs };
}

// ---------------------------------------------------------------------------
// Bonus pure-JS helper: 5-field cron matcher (usable by Canvas & daemon)
// ---------------------------------------------------------------------------
// 5-field Vixie cron matcher (with shorthands, names, wrap, OR semantics & TZ)
// ---------------------------------------------------------------------------

const CRON_SHORTHANDS = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};

const CRON_MONTH_NAMES = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

const CRON_DOW_NAMES = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

const CRON_WEEKDAY_SHORT = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function parseCronTokenValue(raw, { min, max, aliases = null, isDow = false }) {
  const cleaned = String(raw || "").trim().toLowerCase();
  if (!cleaned) return null;
  if (aliases && Object.prototype.hasOwnProperty.call(aliases, cleaned)) {
    return aliases[cleaned];
  }
  if (!/^\d+$/.test(cleaned)) return null;
  const num = Number(cleaned);
  if (!Number.isInteger(num)) return null;
  const upper = isDow ? 7 : max;
  if (num < min || num > upper) return null;
  return num;
}

function parseCronField(fieldExpr, opts) {
  const { min, max, isDow = false } = opts;
  const trimmed = String(fieldExpr || "").trim();
  if (!trimmed) return null;

  const isWildcard = trimmed === "*";
  const values = new Set();

  const segments = trimmed.split(",");
  for (const segRaw of segments) {
    const seg = segRaw.trim();
    if (!seg) return null;

    const slashParts = seg.split("/");
    if (slashParts.length > 2) return null;

    const rangePart = slashParts[0];
    let step = 1;
    if (slashParts.length === 2) {
      if (!/^\d+$/.test(slashParts[1])) return null;
      step = Number(slashParts[1]);
      if (!Number.isInteger(step) || step <= 0) return null;
    }

    let start;
    let end;
    if (rangePart === "*") {
      start = min;
      end = isDow ? 6 : max;
    } else if (rangePart.includes("-")) {
      const dashParts = rangePart.split("-");
      if (dashParts.length !== 2) return null;
      start = parseCronTokenValue(dashParts[0], opts);
      end = parseCronTokenValue(dashParts[1], opts);
      if (start === null || end === null) return null;
      if (start > end) {
        if (isDow && end === 0) {
          end = 7;
        } else {
          return null;
        }
      }
    } else {
      const single = parseCronTokenValue(rangePart, opts);
      if (single === null) return null;
      start = single;
      end = slashParts.length === 2 ? (isDow ? 7 : max) : single;
    }

    for (let v = start; v <= end; v += step) {
      const normalized = isDow && v === 7 ? 0 : v;
      if (normalized >= min && normalized <= max) {
        values.add(normalized);
      }
    }
  }

  return values.size > 0 ? { values, isWildcard } : null;
}

function extractDatePartsInTimezone(date, timezone = null) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return null;

  const options = {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  };
  if (timezone) {
    options.timeZone = timezone;
  }

  let parts;
  try {
    parts = new Intl.DateTimeFormat("en-US", options).formatToParts(d);
  } catch {
    return null;
  }

  const map = {};
  for (const p of parts) {
    if (p.type !== "literal") map[p.type] = p.value;
  }

  const year = Number(map.year);
  const month = Number(map.month);
  const day = Number(map.day);
  const hour = Number(map.hour) % 24;
  const minute = Number(map.minute);
  const dow = CRON_WEEKDAY_SHORT[map.weekday];

  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    !Number.isInteger(hour) ||
    !Number.isInteger(minute) ||
    dow === undefined
  ) {
    return null;
  }

  return { year, month, day, hour, minute, dow };
}

export function formatMinuteBucket(date = new Date(), timezone = null) {
  const p = extractDatePartsInTimezone(date, timezone || null);
  if (!p) return null;
  const pad = (n) => String(n).padStart(2, "0");
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}

/**
 * Pure-JS Vixie 5-field cron matcher (`min hour dom mon dow`) + shorthands with optional IANA timezone.
 */
export function matchesCron(cronExpr, date = new Date(), timezone = null) {
  if (typeof cronExpr !== "string") return false;
  const raw = cronExpr.trim();
  if (!raw) return false;

  const expanded = CRON_SHORTHANDS[raw.toLowerCase()] || raw;
  const fields = expanded.split(/\s+/);
  if (fields.length !== 5) return false;

  const minSpec = parseCronField(fields[0], { min: 0, max: 59 });
  const hourSpec = parseCronField(fields[1], { min: 0, max: 23 });
  const domSpec = parseCronField(fields[2], { min: 1, max: 31 });
  const monSpec = parseCronField(fields[3], { min: 1, max: 12, aliases: CRON_MONTH_NAMES });
  const dowSpec = parseCronField(fields[4], { min: 0, max: 6, aliases: CRON_DOW_NAMES, isDow: true });

  if (!minSpec || !hourSpec || !domSpec || !monSpec || !dowSpec) return false;

  const parts = extractDatePartsInTimezone(date, timezone || null);
  if (!parts) return false;

  if (!minSpec.values.has(parts.minute)) return false;
  if (!hourSpec.values.has(parts.hour)) return false;
  if (!monSpec.values.has(parts.month)) return false;

  const domMatches = domSpec.values.has(parts.day);
  const dowMatches = dowSpec.values.has(parts.dow);

  if (!domSpec.isWildcard && !dowSpec.isWildcard) {
    return domMatches || dowMatches;
  }
  return domMatches && dowMatches;
}

// ---------------------------------------------------------------------------
// 15. collectDownstreamSteps
// ---------------------------------------------------------------------------

/**
 * Traverses `transitions.on_pass` (`goto` and `parallel`) forward from
 * `startStepId`, returning a `Set<string>` of all step IDs reachable from
 * `startStepId` (including `startStepId` itself, excluding terminal states
 * like `END`, `ABORT`, `HUMAN_ESCALATION`).
 *
 * Used when an `on_fail` retry loop jumps back to an earlier step so callers
 * can clear `completedSteps` and `startedSteps` for every downstream step.
 */
export function collectDownstreamSteps(steps, startStepId) {
  const visited = new Set();
  if (!startStepId || typeof startStepId !== "string" || TERMINAL_STATES.has(startStepId)) {
    return visited;
  }

  const stepMap = new Map();
  if (steps instanceof Map) {
    for (const [k, v] of steps.entries()) {
      if (v && (v.id || k)) stepMap.set(v.id || k, v);
    }
  } else if (Array.isArray(steps)) {
    for (const s of steps) {
      if (s && s.id) stepMap.set(s.id, s);
    }
  }

  const stack = [startStepId];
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
// 16. executeWorkflowGraph (active-token, reachability-aware DAG scheduler)
// ---------------------------------------------------------------------------

function toCountMap(source) {
  const out = new Map();
  if (!source) return out;
  if (source instanceof Map) {
    for (const [k, v] of source.entries()) {
      out.set(String(k), Number(v) || 0);
    }
    return out;
  }
  if (typeof source[Symbol.iterator] === "function") {
    for (const entry of source) {
      if (Array.isArray(entry) && entry.length >= 2) {
        out.set(String(entry[0]), Number(entry[1]) || 0);
      }
    }
    return out;
  }
  if (typeof source === "object") {
    for (const [k, v] of Object.entries(source)) {
      out.set(String(k), Number(v) || 0);
    }
  }
  return out;
}

function normalizeTransitionList(raw) {
  if (!raw) return [];
  return Array.isArray(raw) ? raw.filter((e) => e && typeof e === "object") : typeof raw === "object" ? [raw] : [];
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
export async function executeWorkflowGraph(doc, hooks = {}) {
  const steps = Array.isArray(doc?.steps) ? doc.steps.filter((s) => s && typeof s.id === "string" && s.id) : [];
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

  const stepMap = new Map();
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
  const incomingPassParents = new Map();
  for (const s of steps) {
    incomingPassParents.set(s.id, []);
  }
  for (const s of steps) {
    const passEdges = normalizeTransitionList(s.transitions?.on_pass);
    for (const edge of passEdges) {
      const targets = [];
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
  const downstreamCache = new Map();
  const getDownstream = (id) => {
    let cached = downstreamCache.get(id);
    if (!cached) {
      cached = collectDownstreamSteps(stepMap, id);
      downstreamCache.set(id, cached);
    }
    return cached;
  };

  // 2. Scheduler runtime state
  const completedSteps = new Set();
  if (hooks?.initialCompletedSteps && typeof hooks.initialCompletedSteps[Symbol.iterator] === "function") {
    for (const id of hooks.initialCompletedSteps) {
      if (typeof id === "string" && stepMap.has(id)) {
        completedSteps.add(id);
      }
    }
  }
  const resumeSkipSet = new Set(completedSteps);
  const activeTokens = new Set();
  const waitingJoins = new Map(); // joinStepId -> { arrived: Set<string>, waiting: boolean }
  const firedJoins = new Set();

  let currentEpoch = 0;
  let tokenSeq = 0;
  let totalExecutions = 0;
  const maxTotalExecutions =
    Number.isFinite(Number(hooks?.maxTotalExecutions)) && Number(hooks.maxTotalExecutions) > 0
      ? Number(hooks.maxTotalExecutions)
      : MAX_TOTAL_EXECUTIONS;

  let fatalOutcome = null;
  const isAborted = () => {
    try {
      return typeof hooks?.isAborted === "function" ? Boolean(hooks.isAborted()) : false;
    } catch (_) {
      return false;
    }
  };

  const setFatal = (info) => {
    if (!fatalOutcome) {
      fatalOutcome = {
        ok: false,
        aborted: Boolean(info.aborted),
        terminal: info.terminal || "ABORT",
        reason: info.reason || "",
      };
    }
  };

  const selectPass = async (step, evalCtx) => {
    if (typeof hooks?.onPassSelect === "function") {
      return (await hooks.onPassSelect(step, evalCtx)) || { edge: null, matchedBy: "none" };
    }
    return selectPassEdge(step, evalCtx);
  };

  const selectFail = async (step, evalCtx) => {
    if (typeof hooks?.onFailSelect === "function") {
      return (await hooks.onFailSelect(step, evalCtx)) || { edge: null, matchedBy: "none" };
    }
    return selectFailEdge(step, evalCtx);
  };

  // Reachability-aware parent check for `join: all`
  const computeStillReachableParents = (joinId, arrivedSet, excludeToken = null) => {
    const parents = incomingPassParents.get(joinId) || [];
    const unarrived = parents.filter((p) => !arrivedSet.has(p));
    if (unarrived.length === 0) return [];

    const stillReachable = [];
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
  const deliverPassArrival = (srcId, targetId, retiringToken) => {
    const parents = incomingPassParents.get(targetId) || [];
    if (parents.length <= 1) {
      return { action: "schedule", stepId: targetId };
    }

    if (firedJoins.has(targetId)) {
      return { action: "retire" };
    }

    let entry = waitingJoins.get(targetId);
    if (!entry) {
      entry = { arrived: new Set(), waiting: false };
    }
    entry.arrived.add(srcId);

    const joinStep = stepMap.get(targetId);
    const joinMode = joinStep?.trigger?.join === "any" ? "any" : "all";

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
  const applyDownstreamReset = (targetId, initiatorToken) => {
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

  const inFlight = new Set();
  let settled = false;
  let resolveGraph;
  let rejectGraph;
  const donePromise = new Promise((resolve, reject) => {
    resolveGraph = resolve;
    rejectGraph = reject;
  });

  const recheckWaitingJoins = () => {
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
          const joinMode = joinStep?.trigger?.join === "any" ? "any" : "all";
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

  const maybeFinish = () => {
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

  const scheduleTokenRun = (item) => {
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
  };

  const launchTokens = (specs, retiringToken = null) => {
    const created = [];
    for (const spec of specs) {
      const tok = {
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
      scheduleTokenRun(item);
    }
  };

  const retireTokenSync = (token) => {
    const wasActive = activeTokens.delete(token);
    if (wasActive && !fatalOutcome && !isAborted() && token.epoch === currentEpoch) {
      recheckWaitingJoins();
    }
  };

  const clearPerAttemptRetries = (step) => {
    for (const fe of normalizeTransitionList(step.transitions?.on_fail)) {
      if (fe?.bounds?.scope === "per_attempt") {
        const key = fe.id || `${step.id}->${fe.goto || ""}`;
        retryCounts.delete(key);
      }
    }
  };

  const handlePassTransition = async (token, step, passSel) => {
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
        new Set(passEdge.parallel.filter((t) => typeof t === "string" && t))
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

      // Validate all fork targets before mutating activeTokens
      const singleTargets = [];
      const joinTargets = [];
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

      // Register all single-parent targets first so join targets see them as active
      const specsToLaunch = singleTargets.map((tid) => ({ stepId: tid, retryContext: null }));
      const pendingTokens = [];
      for (const spec of specsToLaunch) {
        const tok = {
          id: ++tokenSeq,
          currentStepId: spec.stepId,
          epoch: currentEpoch,
        };
        activeTokens.add(tok);
        pendingTokens.push({ token: tok, retryContext: null });
      }

      // Now evaluate any multi-parent targets atomically
      for (const tid of joinTargets) {
        const arrival = deliverPassArrival(step.id, tid, token);
        if (arrival.action === "schedule") {
          const tok = {
            id: ++tokenSeq,
            currentStepId: tid,
            epoch: currentEpoch,
          };
          activeTokens.add(tok);
          pendingTokens.push({ token: tok, retryContext: null });
        }
      }

      // Retire parent token synchronously, launch all child tokens, and recheck waiting joins
      activeTokens.delete(token);
      for (const item of pendingTokens) {
        scheduleTokenRun(item);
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

  const handleExhausted = async (token, step, failEdge, target, max, reason, evalCtx) => {
    let action = null;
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

  async function runTokenLoop(token, initialRetryContext) {
    let retryContext = initialRetryContext ?? null;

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
        let passSel = null;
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
        let decision = "abort";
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

      const outcome = typeof stepRes === "string" ? stepRes : stepRes?.outcome || "failed";
      const reason = typeof stepRes === "object" && stepRes?.reason ? String(stepRes.reason) : "";
      const humanComment =
        typeof stepRes === "object" && stepRes?.humanComment ? String(stepRes.humanComment) : "";
      const verificationResults =
        typeof stepRes === "object" && stepRes?.verificationResults && typeof stepRes.verificationResults === "object"
          ? stepRes.verificationResults
          : {};
      const outCtx = typeof stepRes === "object" ? stepRes?.outCtx ?? null : null;
      const evalCtx =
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
          evalCtx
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
        const rawExh = failEdge.onExhausted;
        const exhTarget =
          (typeof rawExh === "string" ? rawExh : rawExh?.goto) || "ABORT";
        const exhRes = await handleExhausted(
          token,
          step,
          failEdge,
          exhTarget,
          maxRetries,
          reason,
          evalCtx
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

      let nextRetryCtx = null;
      if (typeof hooks?.onRetry === "function") {
        nextRetryCtx = await hooks.onRetry({
          fromStep: step,
          failEdge,
          targetStep,
          attempt,
          max: maxRetries,
          reason,
          humanComment,
          evalCtx,
          verificationResults,
        });
      } else {
        nextRetryCtx = {
          attempt,
          max: maxRetries ?? undefined,
          fromStep: step.id,
          reason,
          humanComment,
        };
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

// ---------------------------------------------------------------------------
// Shared Dry-Run Timing & Canvas Visual/Zoom Constants (Single Source of Truth)
// ---------------------------------------------------------------------------

export const DRY_RUN_MIN_STEP_MS = 3000;
export const DRY_RUN_MIN_SUBSTEP_MS = 1000;

export const RUNNING_BORDER_ANIM = {
  periodMs: 1800,
  tickMs: 60,
  accent: "#38bdf8",
  highlight: "#f8fafc",
  primary: "#3b82f6",
  blocked: "#f59e0b",
};

export const CANVAS_ZOOM_BOUNDS = {
  min: 0.5,
  max: 1.6,
  step: 0.15,
  defaultZoom: 1.0,
};

/**
 * Ensure a step (e.g. Dry Run simulation) stays visibly active for at least `minMs`,
 * polling `isAborted()` every `sliceMs` so Stop/Abort cancels immediately.
 * Returns `true` if aborted while waiting, `false` otherwise.
 */
export async function waitMinimumDuration(
  startedAt,
  minMs = DRY_RUN_MIN_STEP_MS,
  { isAborted = () => false, sleepFn = null, sliceMs = 150 } = {},
) {
  const targetMs = Math.max(0, Number(minMs) || 0);
  const start = Number(startedAt) || Date.now();
  const waiter =
    typeof sleepFn === "function"
      ? sleepFn
      : (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  while (!isAborted()) {
    const remaining = targetMs - (Date.now() - start);
    if (remaining <= 0) return false;
    await waiter(Math.min(sliceMs, remaining));
  }
  return true;
}

/**
 * Canonical step card action button label & state across Web, Herdr, and Paseo.
 */
export function stepCardRunActionMeta(status) {
  switch (status) {
    case "running":
      return { label: "Running…", kind: "running", clickable: false };
    case "blocked":
      return { label: "⚠ Input · Waiting", kind: "blocked", clickable: false };
    case "passed":
      return { label: "✓ Passed · Re-run ▷", kind: "passed", clickable: true };
    case "failed":
      return { label: "✕ Failed · Retry ▷", kind: "failed", clickable: true };
    default:
      return { label: "Run step ▷", kind: "idle", clickable: true };
  }
}

/**
 * Compute the seeded run state when starting or re-running a workflow from `startStepId`.
 *
 * - If `startStepId` is omitted/unknown (full workflow run from start): resets all steps to `idle`.
 * - If `startStepId` is a valid step: resets `startStepId` and every step reachable from it via
 *   `on_pass` (`collectDownstreamSteps`) back to `idle`, while preserving previously `passed`
 *   upstream / sibling-branch steps (along with their agent/terminal references and run counts)
 *   so Kanban/Flow cards and downstream `steps.<upstream>.outputs.*` references stay intact.
 */
export function buildRerunSeedState(doc, startStepId = null, prevState = {}) {
  const steps = Array.isArray(doc?.steps)
    ? doc.steps.filter((s) => s && typeof s.id === "string" && s.id)
    : [];
  const stepIds = new Set(steps.map((s) => s.id));

  const stepStatus = {};
  for (const s of steps) {
    stepStatus[s.id] = "idle";
  }

  const hasValidStart =
    typeof startStepId === "string" && startStepId.length > 0 && stepIds.has(startStepId);
  if (!hasValidStart) {
    return {
      isPartialRerun: false,
      downstream: new Set(stepIds),
      completedSteps: [],
      stepStatus,
      stepAgents: {},
      stepEscalation: {},
      stepRunCounts: {},
      retryCounts: {},
    };
  }

  const downstream = collectDownstreamSteps(steps, startStepId);
  const prevPassed = new Set();

  if (prevState?.completedSteps && typeof prevState.completedSteps[Symbol.iterator] === "function") {
    for (const id of prevState.completedSteps) {
      if (typeof id === "string" && stepIds.has(id)) prevPassed.add(id);
    }
  }
  const rawPrevStatus = prevState?.stepStatus;
  if (rawPrevStatus instanceof Map) {
    for (const [id, st] of rawPrevStatus.entries()) {
      if (st === "passed" && stepIds.has(id)) prevPassed.add(id);
    }
  } else if (rawPrevStatus && typeof rawPrevStatus === "object") {
    for (const [id, st] of Object.entries(rawPrevStatus)) {
      if (st === "passed" && stepIds.has(id)) prevPassed.add(id);
    }
  }

  const completedSteps = [];
  const stepAgents = {};
  const stepEscalation = {};
  const stepRunCounts = {};
  const prevAgents =
    prevState?.stepAgents && typeof prevState.stepAgents === "object"
      ? prevState.stepAgents
      : prevState?.stepTerminals && typeof prevState.stepTerminals === "object"
        ? prevState.stepTerminals
        : {};
  const prevEscalation =
    prevState?.stepEscalation && typeof prevState.stepEscalation === "object"
      ? prevState.stepEscalation
      : {};
  const prevRunCountsMap = toCountMap(prevState?.stepRunCounts);

  for (const s of steps) {
    if (!downstream.has(s.id) && prevPassed.has(s.id)) {
      stepStatus[s.id] = "passed";
      completedSteps.push(s.id);
      if (prevAgents[s.id] !== undefined) stepAgents[s.id] = prevAgents[s.id];
      if (prevEscalation[s.id] !== undefined) stepEscalation[s.id] = prevEscalation[s.id];
      const cnt = prevRunCountsMap.get(s.id);
      if (cnt) stepRunCounts[s.id] = cnt;
    }
  }

  // Map fail-edge ids to their owning step so we only drop retries originating in downstream steps
  const failEdgeOwner = new Map();
  for (const s of steps) {
    for (const fe of normalizeTransitionList(s.transitions?.on_fail)) {
      if (fe?.id) failEdgeOwner.set(fe.id, s.id);
    }
  }
  const retryCounts = {};
  const prevRetryMap = toCountMap(prevState?.retryCounts);
  for (const [k, v] of prevRetryMap.entries()) {
    if (!v) continue;
    const arrowIdx = k.indexOf("->");
    const ownerId = arrowIdx > 0 ? k.slice(0, arrowIdx) : failEdgeOwner.get(k);
    if (ownerId && !downstream.has(ownerId)) {
      retryCounts[k] = v;
    }
  }

  return {
    isPartialRerun: completedSteps.length > 0,
    downstream,
    completedSteps,
    stepStatus,
    stepAgents,
    stepEscalation,
    stepRunCounts,
    retryCounts,
  };
}

// ---------------------------------------------------------------------------
// 19. Pure Runtime Helpers: Glob, Git Commits, Sub-workflows, CLI Invocation & Checkpoints
// ---------------------------------------------------------------------------

export function globToRegExp(pattern) {
  const escaped = String(pattern || "")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

export function parseGitLogCommits(stdout) {
  if (!stdout || typeof stdout !== "string") return [];
  const commits = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const tabIdx = line.indexOf("\t");
    if (tabIdx > 0) {
      const sha = line.slice(0, tabIdx).trim();
      const subject = line.slice(tabIdx + 1).trim();
      if (sha) commits.push({ sha, subject });
    } else {
      const spaceIdx = line.indexOf(" ");
      const sha = spaceIdx > 0 ? line.slice(0, spaceIdx).trim() : line;
      const subject = spaceIdx > 0 ? line.slice(spaceIdx + 1).trim() : "";
      if (sha) commits.push({ sha, subject });
    }
  }
  return commits;
}

export function resolveSubworkflowCandidates(
  usesValue,
  { baseDir = "", cwd = "", repoRoot = "" } = {},
) {
  const raw = String(usesValue || "").trim();
  if (!raw) return [];

  const candidates = [];
  const seen = new Set();
  const pushWithExts = (p) => {
    if (!p) return;
    const forms = /\.(ya?ml)$/i.test(p) ? [p] : [p, `${p}.yaml`, `${p}.yml`];
    for (const item of forms) {
      if (!seen.has(item)) {
        seen.add(item);
        candidates.push(item);
      }
    }
  };

  if (raw.startsWith("/") || /^[A-Za-z]:[\\/]/.test(raw)) {
    pushWithExts(raw);
    return candidates;
  }

  for (const rootDir of [baseDir, cwd, repoRoot].filter(Boolean)) {
    pushWithExts(joinPath(rootDir, raw));
  }
  for (const rootDir of [baseDir, cwd, repoRoot].filter(Boolean)) {
    for (const sub of [".agenticWorkflows", "local-workflows", "examples"]) {
      pushWithExts(joinPath(rootDir, joinPath(sub, raw)));
    }
  }
  return candidates;
}

export function buildProviderInvocation(
  runtimeId,
  binary,
  step,
  prompt,
  profile = {},
  { headlessDirect = false } = {},
) {
  const warnings = [];
  const rtName = profile?.shortName || runtimeId || "provider";
  const binLower = String(binary || "").toLowerCase();
  const kind =
    runtimeId === "claude-code" || binLower.endsWith("/claude") || binLower === "claude"
      ? "claude"
      : runtimeId === "antigravity" || binLower.endsWith("/agy") || binLower === "agy"
        ? "agy"
        : runtimeId === "codex" || binLower.endsWith("/codex") || binLower === "codex"
          ? "codex"
          : runtimeId === "opencode" || binLower.endsWith("/opencode") || binLower === "opencode"
            ? "opencode"
            : runtimeId === "kiro" ||
                binLower.endsWith("/kiro-cli") ||
                binLower.endsWith("/kiro") ||
                binLower === "kiro-cli" ||
                binLower === "kiro"
              ? "kiro"
              : runtimeId === "hermes" || binLower.endsWith("/hermes") || binLower === "hermes"
                ? "hermes"
                : runtimeId === "openbot" || binLower.endsWith("/openbot") || binLower === "openbot"
                  ? "openbot"
                  : runtimeId === "grokbot" ||
                      binLower.endsWith("/grokbot") ||
                      binLower.endsWith("/grok") ||
                      binLower === "grokbot" ||
                      binLower === "grok"
                    ? "grokbot"
                    : runtimeId === "gemini" || binLower.endsWith("/gemini") || binLower === "gemini"
                      ? "gemini"
                      : runtimeId === "pi" || binLower.endsWith("/pi") || binLower === "pi"
                        ? "pi"
                        : "generic";

  const rawModel = String(step?.executor?.model || "").trim();
  const isGenericModel = !rawModel || /^(orchestrator|auto|default)$/i.test(rawModel);
  let model = isGenericModel ? "" : rawModel;
  if (model && profile?.modelAliasMap?.[model]) {
    model = profile.modelAliasMap[model];
  }
  if (model && Array.isArray(profile?.models) && profile.models.length > 0 && !profile.models.includes(model)) {
    const evergreen = Array.isArray(profile?.evergreenAliases) ? profile.evergreenAliases : [];
    if (!evergreen.includes(model)) {
      warnings.push(`Model "${model}" is not in ${rtName}'s detected catalog; using ${rtName} default.`);
      model = "";
    }
  }

  const rawEffort = String(step?.executor?.effort || "").trim().toLowerCase();
  const validEfforts =
    Array.isArray(profile?.efforts) && profile.efforts.length > 0
      ? profile.efforts
      : ["low", "medium", "high", "xhigh", "max"];
  const effort = rawEffort && validEfforts.includes(rawEffort) ? rawEffort : "";

  const rawAgent = String(step?.executor?.agent || "").trim();
  const agent = rawAgent && !/^(orchestrator|default|auto)$/i.test(rawAgent) ? rawAgent : "";

  const argv = [binary];
  let postLaunchPrompt = null;

  if (kind === "claude") {
    if (headlessDirect) argv.push("-p");
    if (model) argv.push("--model", model);
    if (effort) argv.push("--effort", effort);
    if (agent) argv.push("--agent", agent);
    argv.push(prompt);
  } else if (kind === "agy") {
    if (model) argv.push("--model", model);
    if (effort) argv.push("--effort", effort);
    if (agent) argv.push("--agent", agent);
    argv.push(headlessDirect ? "-p" : "-i", prompt);
  } else if (kind === "codex") {
    if (headlessDirect) argv.push("exec");
    if (model) argv.push("-m", model);
    if (effort) argv.push("-c", `model_reasoning_effort=${effort}`);
    argv.push(prompt);
  } else if (kind === "opencode") {
    if (headlessDirect) argv.push("run");
    if (model) argv.push("-m", model);
    if (agent) argv.push("--agent", agent);
    if (headlessDirect) argv.push(prompt);
    else argv.push("--prompt", prompt);
  } else if (kind === "kiro") {
    argv.push("chat");
    if (headlessDirect) argv.push("--no-interactive", "--trust-all-tools");
    if (model) argv.push("--model", model);
    if (effort) argv.push("--effort", effort);
    if (agent) argv.push("--agent", agent);
    argv.push(prompt);
  } else if (kind === "hermes") {
    argv.push("chat");
    if (model) argv.push("--model", model);
    if (headlessDirect) {
      argv.push("-q", prompt);
    } else {
      postLaunchPrompt = prompt;
    }
  } else if (kind === "openbot" || kind === "grokbot") {
    if (model) argv.push("--model", model);
    argv.push(prompt);
  } else if (kind === "gemini") {
    if (model) argv.push("-m", model);
    argv.push(headlessDirect ? "-p" : "-i", prompt);
  } else if (kind === "pi") {
    if (headlessDirect) argv.push("-p");
    if (model) argv.push("--model", model);
    if (effort) argv.push("--thinking", effort);
    argv.push(prompt);
  } else {
    argv.push(prompt);
  }

  return { argv, postLaunchPrompt, warnings, kind, model, effort, agent };
}

function normalizeNumericCountRecord(rawObj) {
  const out = {};
  if (!rawObj || typeof rawObj !== "object") return out;
  for (const [k, v] of Object.entries(rawObj)) {
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0) out[String(k)] = n;
  }
  return out;
}

export function normalizeCheckpoint(raw, defaults = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rawStatus = typeof raw.status === "string" && raw.status.trim() ? raw.status.trim() : defaults.status || "failed";
  const status = rawStatus === "done" ? "completed" : rawStatus;

  const mergedRetries = {
    ...normalizeNumericCountRecord(raw.edgeRetryCounts),
    ...normalizeNumericCountRecord(raw.retryCounts),
  };

  return {
    version: 1,
    runId: String(raw.runId || defaults.runId || ""),
    workflowId: String(raw.workflowId || defaults.workflowId || ""),
    filePath: typeof raw.filePath === "string" ? raw.filePath : defaults.filePath ?? null,
    mode: raw.mode === "live" ? "live" : "dry-run",
    status,
    selectedProvider: typeof raw.selectedProvider === "string" ? raw.selectedProvider : null,
    varValues: raw.varValues && typeof raw.varValues === "object" ? { ...raw.varValues } : {},
    stepStatus: raw.stepStatus && typeof raw.stepStatus === "object" ? { ...raw.stepStatus } : {},
    stepAgents:
      raw.stepAgents && typeof raw.stepAgents === "object"
        ? { ...raw.stepAgents }
        : raw.stepTerminals && typeof raw.stepTerminals === "object"
          ? { ...raw.stepTerminals }
          : {},
    stepEscalation:
      raw.stepEscalation && typeof raw.stepEscalation === "object" ? { ...raw.stepEscalation } : {},
    completedSteps: Array.isArray(raw.completedSteps) ? raw.completedSteps.map(String) : [],
    stepRunCounts: normalizeNumericCountRecord(raw.stepRunCounts),
    retryCounts: mergedRetries,
    currentStepId: typeof raw.currentStepId === "string" ? raw.currentStepId : null,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
  };
}

export function createCheckpointPayload(fields = {}) {
  const retrySource =
    fields.retryCounts instanceof Map
      ? Object.fromEntries(fields.retryCounts.entries())
      : fields.retryCounts && typeof fields.retryCounts === "object"
        ? fields.retryCounts
        : fields.edgeRetryCounts && typeof fields.edgeRetryCounts === "object"
          ? fields.edgeRetryCounts
          : {};
  const runCountsSource =
    fields.stepRunCounts instanceof Map
      ? Object.fromEntries(fields.stepRunCounts.entries())
      : fields.stepRunCounts && typeof fields.stepRunCounts === "object"
        ? fields.stepRunCounts
        : {};
  const completedSource = Array.isArray(fields.completedSteps)
    ? fields.completedSteps
    : fields.completedSteps && typeof fields.completedSteps[Symbol.iterator] === "function"
      ? Array.from(fields.completedSteps)
      : [];

  return normalizeCheckpoint({
    ...fields,
    completedSteps: completedSource,
    stepRunCounts: runCountsSource,
    retryCounts: retrySource,
    status: fields.status === "done" ? "completed" : fields.status || "running",
    updatedAt: fields.updatedAt || new Date().toISOString(),
  });
}
