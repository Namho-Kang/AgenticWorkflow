// AUTO-GENERATED FROM core/ — DO NOT EDIT DIRECTLY. Run `node scripts/sync-core.mjs`.
/**
 * Pure Zero-Import Environment & Agent Catalog Parsers (Single Source of Truth)
 *
 * Shared by:
 *   - scripts/detect-env.mjs
 *   - paseo-plugin/server/runner.ts
 */

export function dedupeStringList(items) {
  const seen = new Set();
  const out = [];
  if (!Array.isArray(items)) return out;
  for (const item of items) {
    const s = String(item ?? "").trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

export function parseKiroListModelsOutput(rawOutput) {
  const models = [];
  let defaultModel = null;
  if (!rawOutput || typeof rawOutput !== "string") {
    return { models: [], defaultModel: null };
  }

  const clean = rawOutput
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/\r/g, "\n")
    .trim();
  if (!clean) return { models: [], defaultModel: null };

  if (clean.startsWith("[") || clean.startsWith("{")) {
    try {
      const parsed = JSON.parse(clean);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.models)
          ? parsed.models
          : Array.isArray(parsed?.data)
            ? parsed.data
            : null;
      if (list) {
        for (const item of list) {
          if (typeof item === "string" && item.trim()) {
            models.push(item.trim());
          } else if (item && typeof item === "object") {
            const id = String(item.id || item.model || item.name || item.slug || "").trim();
            if (id) {
              models.push(id);
              if ((item.isDefault || item.default || item.current) && !defaultModel) {
                defaultModel = id;
              }
            }
          }
        }
        return { models: dedupeStringList(models), defaultModel };
      }
    } catch {
      // fall through to plain text parser
    }
  }

  const nonModelTokens = new Set([
    "available",
    "model",
    "models",
    "name",
    "id",
    "credits",
    "description",
    "default",
    "current",
    "error",
    "warning",
    "note",
    "tip",
    "usage",
    "none",
  ]);
  for (const rawLine of clean.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^[-=─━_*•.\s]+$/.test(line)) continue;
    if (/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(line)) continue;
    if (/^(available\s+models|fetching|loading|usage:|error:|warning:|note:|tip:)/i.test(line)) continue;
    if (line.endsWith(":")) continue;

    const isDefault =
      /^\*\s+/.test(line) ||
      /\(\s*(default|current)\s*\)/i.test(line) ||
      /\[\s*(default|current)\s*\]/i.test(line);
    const stripped = line.replace(/^[*•\-–—>]\s+/, "").trim();
    if (!stripped) continue;

    const tokMatch = stripped.match(/^([a-z0-9][a-z0-9._:/-]*)(?:\s|$)/i);
    if (!tokMatch) continue;
    const candidate = tokMatch[1].trim();
    if (!candidate || nonModelTokens.has(candidate.toLowerCase())) continue;
    if (/^\d+(\.\d+)?x?$/i.test(candidate)) continue;

    models.push(candidate);
    if (isDefault && !defaultModel) defaultModel = candidate;
  }

  return { models: dedupeStringList(models), defaultModel };
}

export function parseFrontmatter(mdText) {
  if (!mdText || typeof mdText !== "string") return {};
  const match = mdText.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return {};
  const result = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = line.match(/^\s*([a-zA-Z0-9_-]+)\s*:\s*(.+?)\s*$/);
    if (!kv) continue;
    let val = kv[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    result[kv[1]] = val;
  }
  return result;
}

export function parseAgentFileMeta(content, filename) {
  const lower = String(filename || "").toLowerCase();
  if (!lower || /^readme\.(md|ya?ml|json|toml|txt)$/i.test(lower)) {
    return { name: null, description: null, model: null };
  }
  const stem = String(filename || "").replace(/\.(md|ya?ml|json|toml)$/i, "").trim();
  let parsedName = "";
  let parsedDesc = "";
  let parsedModel = "";

  if (lower.endsWith(".json")) {
    try {
      const data = JSON.parse(String(content || ""));
      if (typeof data?.name === "string" && data.name.trim()) parsedName = data.name.trim();
      if (typeof data?.description === "string" && data.description.trim()) parsedDesc = data.description.trim();
      if (typeof data?.model === "string" && data.model.trim()) parsedModel = data.model.trim();
    } catch {
      // fallback to filename stem
    }
  } else if (lower.endsWith(".md")) {
    const fm = parseFrontmatter(String(content || ""));
    if (typeof fm.name === "string" && fm.name.trim()) parsedName = fm.name.trim();
    if (typeof fm.description === "string" && fm.description.trim()) parsedDesc = fm.description.trim();
    if (typeof fm.model === "string" && fm.model.trim()) parsedModel = fm.model.trim();
  } else if (/\.(ya?ml|toml)$/i.test(lower)) {
    const raw = String(content || "");
    const nameMatch = raw.match(/^\s*name\s*[:=]\s*["']?([^"'\r\n#]+)["']?/m);
    const descMatch = raw.match(/^\s*description\s*[:=]\s*["']?([^"'\r\n#]+)["']?/m);
    const modelMatch = raw.match(/^\s*model\s*[:=]\s*["']?([^"'\r\n#]+)["']?/m);
    if (nameMatch?.[1]?.trim()) parsedName = nameMatch[1].trim();
    if (descMatch?.[1]?.trim()) parsedDesc = descMatch[1].trim();
    if (modelMatch?.[1]?.trim()) parsedModel = modelMatch[1].trim();
  } else {
    return { name: null, description: null, model: null };
  }

  const finalName = parsedName || stem || null;
  if (finalName && finalName.toLowerCase() === "readme") {
    return { name: null, description: null, model: null };
  }
  return {
    name: finalName,
    description: parsedDesc || null,
    model: parsedModel || null,
  };
}

export function cleanWorkspaceVarName(raw) {
  return String(raw ?? "")
    .trim()
    .replace(/^\{+|\}+$/g, "")
    .replace(/[^a-zA-Z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export function parseWorkspaceListFile(rawText, filePathOrExt, kind, acc) {
  if (!rawText || typeof rawText !== "string") return false;
  const target = acc || { assignees: [], variables: [], variableOptions: {} };
  const isJson = String(filePathOrExt || "").toLowerCase().endsWith(".json");

  const addAssignee = (raw) => {
    const s = String(raw ?? "").trim();
    if (s) target.assignees.push(s);
  };

  const addVar = (rawName, rawOpts = null) => {
    const k = cleanWorkspaceVarName(rawName);
    if (!k) return;
    target.variables.push(k);
    if (rawOpts) {
      const list = Array.isArray(rawOpts)
        ? rawOpts.map((v) => String(v ?? ""))
        : typeof rawOpts === "string"
          ? rawOpts.split(",")
          : [];
      const cleaned = dedupeStringList(list);
      if (cleaned.length > 0) {
        target.variableOptions[k] = dedupeStringList([...(target.variableOptions[k] || []), ...cleaned]);
      }
    }
  };

  const mergeVarMap = (mapObj) => {
    if (!mapObj || typeof mapObj !== "object" || Array.isArray(mapObj)) return;
    for (const [k, v] of Object.entries(mapObj)) {
      addVar(k, v);
    }
  };

  if (kind === "config") {
    try {
      const data = JSON.parse(rawText);
      if (!data || typeof data !== "object" || Array.isArray(data)) return false;
      let touched = false;
      if (Array.isArray(data.assignees)) {
        data.assignees.forEach(addAssignee);
        touched = true;
      }
      if (Array.isArray(data.variables)) {
        data.variables.forEach((v) => addVar(v));
        touched = true;
      } else if (data.variables && typeof data.variables === "object") {
        mergeVarMap(data.variables);
        touched = true;
      }
      if (data.variableOptions && typeof data.variableOptions === "object") {
        mergeVarMap(data.variableOptions);
        touched = true;
      }
      if (data.variable_options && typeof data.variable_options === "object") {
        mergeVarMap(data.variable_options);
        touched = true;
      }
      return touched;
    } catch {
      return false;
    }
  }

  if (kind === "assignees") {
    if (isJson) {
      try {
        const data = JSON.parse(rawText);
        const list = Array.isArray(data)
          ? data
          : data && typeof data === "object" && Array.isArray(data.assignees)
            ? data.assignees
            : null;
        if (!list) return false;
        list.forEach(addAssignee);
        return true;
      } catch {
        return false;
      }
    }
    let found = false;
    for (const rawLine of rawText.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, "").trim();
      if (!line) continue;
      for (const part of line.split(",")) {
        const s = part.trim();
        if (s) {
          addAssignee(s);
          found = true;
        }
      }
    }
    return found;
  }

  if (kind === "variables") {
    if (isJson) {
      try {
        const data = JSON.parse(rawText);
        if (!data) return false;
        if (Array.isArray(data)) {
          data.forEach((v) => addVar(v));
          return true;
        }
        if (typeof data === "object") {
          if (Array.isArray(data.variables) || data.variableOptions || data.variable_options) {
            if (Array.isArray(data.variables)) data.variables.forEach((v) => addVar(v));
            if (data.variableOptions) mergeVarMap(data.variableOptions);
            if (data.variable_options) mergeVarMap(data.variable_options);
          } else {
            mergeVarMap(data);
          }
          return true;
        }
        return false;
      } catch {
        return false;
      }
    }
    let found = false;
    for (const rawLine of rawText.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, "").trim();
      if (!line) continue;
      const kv = line.match(/^([a-zA-Z0-9_{}]+)\s*[:=]\s*(.+)$/);
      if (kv) {
        addVar(kv[1], kv[2]);
        found = true;
      } else {
        for (const part of line.split(",")) {
          if (part.trim()) {
            addVar(part.trim());
            found = true;
          }
        }
      }
    }
    return found;
  }

  return false;
}
