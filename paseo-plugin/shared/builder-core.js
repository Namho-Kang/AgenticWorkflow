// AUTO-GENERATED FROM core/ — DO NOT EDIT DIRECTLY. Run `node scripts/sync-core.mjs`.
/**
 * AgenticWorkflow Builder Core (Pure ESM, Zero Imports)
 *
 * SINGLE SOURCE OF TRUTH for ALL Builder domain rules shared across:
 *   - Web Studio (index.html, auto-synced via scripts/sync-core.mjs)
 *   - Herdr Desktop App GPUI Builder (herdr-mods/agenticworkflow-builder/builder-core.js)
 *   - Paseo Cross-Platform Plugin (paseo-plugin/shared/builder-core.js)
 *
 * Edit ONLY this file, then run `node scripts/sync-core.mjs`.
 */

export const DEFAULT_SPEC_VERSION = "0.4";

export const BUILDER_TERMINAL_STATES = new Set(["END", "ABORT", "HUMAN_ESCALATION"]);

export const DEFAULT_RETRY_INSTRUCTION =
  "On retry: inspect the previous failure feedback, fix the root cause without regressions, and re-verify all gates before finishing.";

export function slugifyId(raw) {
  return (
    String(raw || "step")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || "step"
  );
}

export function normalizeAssignees(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[\r\n,]+/)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = String(item ?? "").trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function normalizeVariableNames(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[\r\n,]+/)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = String(item ?? "")
      .trim()
      .replace(/^\{+|\}+$/g, "")
      .replace(/[^a-zA-Z0-9_]+/g, "_")
      .replace(/^_+|_+$/g, "");
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function normalizeVariableOptions(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [rawKey, rawVals] of Object.entries(raw)) {
    const key = normalizeVariableNames([rawKey])[0];
    if (!key) continue;
    const vals = normalizeAssignees(rawVals);
    if (vals.length > 0) out[key] = vals;
  }
  return out;
}

export function getWorkflowVariables(doc) {
  return normalizeVariableNames(doc?.workspace?.variables);
}

export function getWorkflowVariableOptions(doc, catalogOptions = null) {
  const merged = {};
  const addMap = (src) => {
    const norm = normalizeVariableOptions(src);
    for (const [k, vals] of Object.entries(norm)) {
      merged[k] = normalizeAssignees([...(merged[k] || []), ...vals]);
    }
  };
  addMap(doc?.workspace?.variableOptions);
  addMap(doc?.workspace?.variable_options);
  addMap(catalogOptions);
  return merged;
}

export function getVariableValueOptions(doc, varName, catalogOptions = null) {
  const key = normalizeVariableNames([varName])[0];
  if (!key) return [];
  const map = getWorkflowVariableOptions(doc, catalogOptions);
  return map[key] || [];
}

export function getWorkflowAssignees(doc) {
  return normalizeAssignees(doc?.workspace?.assignees);
}

export function getMergedAssigneeCatalog(doc, catalogAssignees = null) {
  return normalizeAssignees([
    ...getWorkflowAssignees(doc),
    ...normalizeAssignees(catalogAssignees),
  ]);
}

export function getStepAssigneeOptions(doc, step, catalogAssignees = null) {
  const roster = getMergedAssigneeCatalog(doc, catalogAssignees);
  const current = String(step?.assignee || "").trim();
  const options = [{ value: "", label: "Unassigned" }];
  for (const member of roster) {
    options.push({ value: member, label: member });
  }
  if (current && !roster.includes(current)) {
    options.push({ value: current, label: `${current} (unlisted)` });
  }
  return options;
}

export function formatStepAssigneeBadge(step) {
  return String(step?.assignee || "").trim();
}

export function asArray(val) {
  if (!val) return [];
  return Array.isArray(val) ? val : [val];
}

export function splitFilenameParts(rawName) {
  const s = String(rawName || "").trim();
  const extMatch = s.match(/(\.[a-zA-Z0-9]{1,10})$/);
  const ext = extMatch ? extMatch[1] : "";
  const withoutExt = ext ? s.slice(0, -ext.length) : s;
  const varMatch = withoutExt.match(/\{([a-zA-Z0-9_]+)\}/);
  const varName = varMatch ? varMatch[1] : "";
  const stem = varName
    ? withoutExt.replace(new RegExp(`[_-]?\\{${varName}\\}[_-]?`), "").trim()
    : withoutExt.trim();
  return { stem, varName, ext };
}

export function joinFilenameParts(stem, varName, ext) {
  const cleanStem = String(stem || "").trim();
  const cleanVar = varName ? `{${varName}}` : "";
  let cleanExt = String(ext || "").trim();
  if (cleanExt && !cleanExt.startsWith(".")) cleanExt = `.${cleanExt}`;
  return `${cleanStem}${cleanVar}${cleanExt}`;
}

export function toTitleCase(str) {
  return String(str ?? "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\b\w/g, (ch) => ch.toUpperCase())
    .trim();
}

export function humanizeIdentifier(id) {
  if (!id) return "";
  return toTitleCase(id);
}

export function humanizeAgentName(agentId) {
  if (!agentId) return "Agent";
  const norm = String(agentId).trim().toLowerCase();
  if (norm === "orchestrator" || norm === "auto") return "Auto (Orchestrator)";
  return toTitleCase(agentId);
}

export function buildWorkflowDictionary(doc) {
  const steps = new Map();
  const outputs = new Map();
  const verifications = new Map();
  if (doc && Array.isArray(doc.steps)) {
    for (const step of doc.steps) {
      if (!step || !step.id) continue;
      steps.set(step.id, step.name || humanizeIdentifier(step.id));
      if (Array.isArray(step.outputs)) {
        for (const o of step.outputs) {
          if (o && o.name) {
            outputs.set(`${step.id}.${o.name}`, o.name);
            outputs.set(o.name, o.name);
          }
        }
      }
      if (Array.isArray(step.verification)) {
        for (const v of step.verification) {
          if (v && v.id) verifications.set(v.id, humanizeIdentifier(v.id));
        }
      }
    }
  }
  return { steps, outputs, verifications };
}

export function humanizeReferencePath(pathExpr, dict) {
  if (!pathExpr) return "";
  const clean = String(pathExpr).replace(/^\$\{\{\s*|\s*\}\}$/g, "").trim();

  const stepOutMatch = clean.match(/^steps\.([a-zA-Z0-9_-]+)\.outputs\.([a-zA-Z0-9._\-{}*]+)$/);
  if (stepOutMatch) {
    const [, sid, outName] = stepOutMatch;
    const stepTitle = dict.steps.get(sid) || humanizeIdentifier(sid);
    const outTitle = dict.outputs.get(`${sid}.${outName}`) || outName;
    return `${outTitle} (from ${stepTitle})`;
  }

  const verInputMatch = clean.match(/^verification\.([a-zA-Z0-9_-]+)\.input\.([a-zA-Z0-9_]+)$/);
  if (verInputMatch) {
    const [, vid, field] = verInputMatch;
    const verTitle = dict.verifications.get(vid) || humanizeIdentifier(vid);
    const fieldTitle = humanizeIdentifier(field);
    return `Reviewer ${fieldTitle} (${verTitle})`;
  }

  const verStderrMatch = clean.match(/^verification\.([a-zA-Z0-9_-]+)\.stderr$/);
  if (verStderrMatch) {
    const [, vid] = verStderrMatch;
    const verTitle = dict.verifications.get(vid) || humanizeIdentifier(vid);
    return `${verTitle} Error Log`;
  }

  const localOutMatch = clean.match(/^outputs\.([a-zA-Z0-9._\-{}*]+)$/);
  if (localOutMatch) {
    const [, outName] = localOutMatch;
    return dict.outputs.get(outName) || outName;
  }

  return dict.steps.get(clean) || humanizeIdentifier(clean.split(".").pop() || clean);
}

export function getIncomingInjectMap(doc) {
  const map = new Map();
  const steps = Array.isArray(doc?.steps) ? doc.steps : [];
  for (const srcStep of steps) {
    if (!srcStep || !srcStep.id) continue;
    for (const edge of asArray(srcStep.transitions?.on_fail)) {
      if (
        !edge ||
        !edge.goto ||
        BUILDER_TERMINAL_STATES.has(edge.goto) ||
        !edge.inject ||
        typeof edge.inject !== "object"
      ) {
        continue;
      }
      if (!map.has(edge.goto)) map.set(edge.goto, new Map());
      const targetSlots = map.get(edge.goto);
      for (const [slotName, expr] of Object.entries(edge.inject)) {
        if (!targetSlots.has(slotName)) targetSlots.set(slotName, []);
        targetSlots.get(slotName).push({
          srcStepId: srcStep.id,
          srcStepName: srcStep.name || humanizeIdentifier(srcStep.id),
          edgeId: edge.id || "",
          expr: String(expr || ""),
        });
      }
    }
  }
  return map;
}

export function getDownstreamForEachRequirements(step, doc) {
  if (!step || !step.id || !Array.isArray(doc?.steps)) return [];
  const reqs = [];
  const outPrefix = `steps.${step.id}.outputs.`;
  const commitsRef = `steps.${step.id}.commits`;
  for (const ds of doc.steps) {
    if (!ds || !ds.id || ds.id === step.id || ds.execution?.mode !== "for_each") continue;
    const items = String(ds.execution.items || "").trim();
    if (!items) continue;
    const dsName = ds.name || humanizeIdentifier(ds.id);
    if (items.startsWith(outPrefix)) {
      reqs.push({
        kind: "output",
        outputName: items.slice(outPrefix.length),
        targetStepId: ds.id,
        targetStepName: dsName,
        itemKey: String(ds.execution.item_key || "").trim(),
        depField: String(ds.execution.dependency_field || "").trim(),
      });
    } else if (items === commitsRef) {
      reqs.push({
        kind: "commits",
        targetStepId: ds.id,
        targetStepName: dsName,
      });
    }
  }
  return reqs;
}

export function getDefaultRetryAppendix(step, doc) {
  const injectedMap = doc && step?.id ? getIncomingInjectMap(doc).get(step.id) : null;
  const retrySlotNames = injectedMap ? Array.from(injectedMap.keys()) : [];
  if (retrySlotNames.length > 0) {
    const names = retrySlotNames.map((n) => `\`${n}\``).join(", ");
    return `On retry: inspect the injected feedback (${names}), fix the root cause without regressions, and re-verify all gates before finishing.`;
  }
  return DEFAULT_RETRY_INSTRUCTION;
}

export function generateStructuredStepPrompt(step, doc) {
  if (!step) return "";
  if (step.uses) return `Invoke reusable sub-workflow: ${step.uses}`;
  const wfDoc = Array.isArray(doc) ? { steps: doc } : doc || { steps: [] };
  const dict = buildWorkflowDictionary(wfDoc);
  const stepTitle = step.name || humanizeIdentifier(step.id);
  const rawAgent = String(step.executor?.agent || step.executor?.role || "").trim();
  const isAutoAgent =
    !rawAgent || rawAgent.toLowerCase() === "orchestrator" || rawAgent.toLowerCase() === "auto";
  const roleName = isAutoAgent ? "" : humanizeAgentName(rawAgent);
  const article = /^[aeiou]/i.test(roleName) ? "an" : "a";
  const inputs = Array.isArray(step.inputs) ? step.inputs.filter((i) => i && i.name) : [];
  const reqInputs = inputs.filter((i) => i.required !== false || i.from || i.source);
  const outputs = Array.isArray(step.outputs) ? step.outputs.filter((o) => o && o.name) : [];
  const vers = Array.isArray(step.verification) ? step.verification.filter(Boolean) : [];

  const sections = [];
  sections.push(
    isAutoAgent
      ? `Your role is the specialist assigned by the orchestrator for the "${stepTitle}" step.`
      : `Your role is ${article} ${roleName} responsible for the "${stepTitle}" step.`,
  );
  sections.push("");
  sections.push("1. Objective");
  sections.push(`   - Execute the "${stepTitle}" step accurately using the inputs below.`);
  if (step.execution?.mode === "for_each") {
    const itemSrc = step.execution.items || "upstream list";
    const fieldNote = step.execution.item_key ? ` (field: \`${step.execution.item_key}\`)` : "";
    sections.push(`   - Process each assigned item from \`${itemSrc}\`${fieldNote} independently.`);
  }
  sections.push("   - Produce every required deliverable and verify all criteria before finishing.");

  const wfDir = wfDoc?.workspace?.dir || "";
  const injectedSlotsForPrompt = getIncomingInjectMap(wfDoc).get(step.id) || new Map();
  const optInputs = (Array.isArray(step.inputs) ? step.inputs : []).filter(
    (i) => i && i.name && i.required === false && !injectedSlotsForPrompt.has(i.name),
  );
  sections.push("");
  sections.push("2. Inputs to Read");
  if (reqInputs.length > 0 || optInputs.length > 0) {
    for (const inp of reqInputs) {
      const origin = inp.from
        ? humanizeReferencePath(inp.from, dict)
        : inp.source
          ? `source: ${inp.source}`
          : "provided at start";
      const loc = inp.path
        ? `, file: \`${inp.path}\``
        : inp.dir || wfDir
          ? `, dir: \`${inp.dir || wfDir}\``
          : "";
      sections.push(`   - Read \`${inp.name}\` (${origin}${loc}).`);
    }
    for (const inp of optInputs) {
      const origin = inp.from
        ? humanizeReferencePath(inp.from, dict)
        : inp.source
          ? `source: ${inp.source}`
          : "optional";
      const loc = inp.path
        ? `, file: \`${inp.path}\``
        : inp.dir || wfDir
          ? `, dir: \`${inp.dir || wfDir}\``
          : "";
      sections.push(
        `   - Optional: read \`${inp.name}\` if present, skip if missing (${origin}${loc}).`,
      );
    }
  } else {
    sections.push("   - Read the trigger payload and workflow context.");
  }

  const downstreamFeReqs = getDownstreamForEachRequirements(step, wfDoc);
  const commitReqs = downstreamFeReqs.filter((r) => r.kind === "commits");
  sections.push("");
  sections.push("3. Required Outputs");
  if (outputs.length > 0 || commitReqs.length > 0) {
    for (const o of outputs) {
      const loc = o.path
        ? ` at \`${o.path}\``
        : o.dir || wfDir
          ? ` in \`${o.dir || wfDir}\``
          : "";
      const verb = o.mode === "update" ? "Update and save" : "Produce";
      const outReqs = downstreamFeReqs.filter((r) => r.kind === "output" && r.outputName === o.name);
      sections.push(`   - ${verb} \`${o.name}\`${loc}.`);
      for (const req of outReqs) {
        const parts = [];
        if (req.itemKey) parts.push(`list items under \`${req.itemKey}\``);
        if (req.depField) {
          parts.push(`include \`${req.depField}\` on each item for execution ordering`);
        }
        if (parts.length > 0) {
          sections.push(
            `     - Formatting for parallel "${req.targetStepName}": ${parts.join(" and ")}.`,
          );
        } else {
          sections.push(
            `     - Structure clearly as discrete items for parallel "${req.targetStepName}".`,
          );
        }
      }
    }
    for (const req of commitReqs) {
      sections.push(
        `   - Create clean, atomic git commits (each commit will be processed in parallel by "${req.targetStepName}").`,
      );
    }
  } else {
    sections.push("   - Write a clear summary of your results for the next step.");
  }

  if (vers.length > 0) {
    sections.push("");
    sections.push("4. Verification Criteria (must pass before handing off)");
    for (const v of vers) {
      if (v.type === "deterministic") {
        sections.push(
          `   - Run \`${v.command || v.rule || ""}\` and verify it exits with code ${v.expectExitCode ?? 0}.`,
        );
      } else if (v.type === "judge") {
        sections.push(
          `   - Ensure your output satisfies the AI Review criteria: ${v.rubric || v.rule || "meets quality rubric"}`,
        );
      } else if (v.type === "human") {
        sections.push(
          `   - Prepare the output clearly for Human Approval: ${v.message || "ready for sign-off"}`,
        );
      }
    }
  }

  return sections.join("\n");
}

export function buildFullStepInstructions(step, doc) {
  const basePrompt = generateStructuredStepPrompt(step, doc);
  const extra = String(step?.custom_instructions || "").trim();
  const hasVers = Array.isArray(step?.verification) && step.verification.length > 0;
  const nextNum = hasVers ? 5 : 4;
  return extra ? `${basePrompt}\n\n${nextNum}. Additional Instructions\n${extra}` : basePrompt;
}

export function syncAfterStepTriggers(doc) {
  if (!doc || !Array.isArray(doc.steps)) return new Map();
  const incoming = new Map();
  for (const s of doc.steps) {
    if (s?.id) incoming.set(s.id, []);
  }
  for (const src of doc.steps) {
    if (!src?.id) continue;
    const allTargets = [
      ...asArray(src.transitions?.on_pass),
      ...asArray(src.transitions?.on_fail),
    ];
    for (const edge of allTargets) {
      if (!edge) continue;
      const targets = Array.isArray(edge.parallel)
        ? edge.parallel
        : edge.goto
          ? [edge.goto]
          : [];
      for (const tId of targets) {
        if (!tId || BUILDER_TERMINAL_STATES.has(tId) || tId === src.id) continue;
        const list = incoming.get(tId);
        if (list && !list.includes(src.id)) list.push(src.id);
      }
    }
  }
  doc.steps.forEach((step, idx) => {
    if (!step?.id || !step.trigger || typeof step.trigger !== "object") return;
    const sources = incoming.get(step.id) || [];
    if (step.trigger.type === "after_step") {
      if (sources.length === 0 && idx === 0) {
        step.trigger = { type: "manual" };
      } else {
        step.trigger.from = sources;
        delete step.trigger.or_after_step;
      }
    } else if (sources.length > 0) {
      step.trigger.or_after_step = sources;
    } else {
      delete step.trigger.or_after_step;
    }
  });
  return incoming;
}

export function syncAutoStepInstructions(doc) {
  if (!doc || !Array.isArray(doc.steps)) return doc;
  const retryTargets = new Set();
  for (const src of doc.steps) {
    for (const fe of asArray(src?.transitions?.on_fail)) {
      if (fe?.goto && !BUILDER_TERMINAL_STATES.has(fe.goto)) {
        retryTargets.add(fe.goto);
      }
    }
  }
  const steps = doc.steps.map((step) => {
    if (!step || typeof step !== "object") return step;
    if (step.uses && String(step.uses).trim()) return step;
    const next = {
      ...step,
      instructions: buildFullStepInstructions(step, doc),
    };
    if (retryTargets.has(step.id)) {
      next.retry_instruction = getDefaultRetryAppendix(step, doc);
    } else {
      delete next.retry_instruction;
    }
    return next;
  });
  return { ...doc, steps };
}

export function createEmptyStep(index, prevStepId) {
  const id = `step_${index + 1}`;
  return {
    id,
    name: `Step ${index + 1}`,
    trigger:
      index === 0
        ? { type: "manual" }
        : {
            type: "after_step",
            from: prevStepId ? [prevStepId] : [],
            join: "all",
          },
    inputs: [],
    executor: {
      agent: "orchestrator",
      model: "orchestrator",
      effort: "medium",
    },
    instructions: "",
    verification: [],
    outputs: [],
    transitions: {
      on_pass: { goto: "END" },
    },
  };
}

export function createBlankWorkflow(specVersion = DEFAULT_SPEC_VERSION, workspaceLists = null) {
  const step1 = createEmptyStep(0);
  const seedVars = normalizeVariableNames(workspaceLists?.variables);
  const seedVarOpts = normalizeVariableOptions(workspaceLists?.variableOptions);
  const seedAssignees = normalizeAssignees(workspaceLists?.assignees);
  const workspace = {
    dir: "",
    variables: seedVars,
  };
  if (Object.keys(seedVarOpts).length > 0) {
    workspace.variableOptions = seedVarOpts;
  }
  if (seedAssignees.length > 0) {
    workspace.assignees = seedAssignees;
  }
  const doc = {
    specVersion: String(specVersion || DEFAULT_SPEC_VERSION),
    kind: "AgenticWorkflow",
    orchestration: "orchestrator",
    metadata: {
      id: "new-workflow",
      name: "Untitled Workflow",
      version: "0.1.0",
    },
    workspace,
    steps: [step1],
  };
  return syncAutoStepInstructions(doc);
}

export function computeBuilderGraph(steps = [], options = {}) {
  const list = Array.isArray(steps) ? steps : [];
  const opts = options && typeof options === "object" ? options : {};
  const excludeForkLanes = Boolean(opts.excludeForkLanes);

  let forkStepIds = opts.forkStepIds instanceof Set ? opts.forkStepIds : null;
  let forkSourceIds = opts.forkSourceIds instanceof Set ? opts.forkSourceIds : null;
  if (!forkStepIds || !forkSourceIds) {
    forkStepIds = new Set();
    forkSourceIds = new Set();
    const tree = buildBuilderRenderTree({ steps: list });
    for (const it of tree.items) {
      if (it.type === "fork") {
        forkSourceIds.add(it.sourceStepId);
        for (const br of it.branches || []) {
          for (const sid of br.stepIds || []) forkStepIds.add(sid);
        }
      }
    }
  }

  const idxById = new Map();
  list.forEach((s, i) => {
    if (s?.id) idxById.set(s.id, i);
  });

  const incomingByStep = new Map();
  const parallelPeersByStep = new Map();
  const forwardAdj = new Map();
  const retryTargetIds = new Set();

  for (const s of list) {
    if (!s?.id) continue;
    incomingByStep.set(s.id, []);
    parallelPeersByStep.set(s.id, new Set());
    forwardAdj.set(s.id, new Set());
  }

  list.forEach((s, srcIdx) => {
    if (!s?.id) return;
    const srcName = s.name || s.id;
    for (const pe of asArray(s.transitions?.on_pass)) {
      if (pe?.goto && pe.goto !== s.id && incomingByStep.has(pe.goto)) {
        incomingByStep.get(pe.goto).push({ stepId: s.id, stepName: srcName, kind: "pass" });
        const dstIdx = idxById.get(pe.goto);
        if (typeof dstIdx === "number" && dstIdx > srcIdx) {
          forwardAdj.get(s.id).add(pe.goto);
        }
      }
      if (Array.isArray(pe?.parallel)) {
        for (const target of pe.parallel) {
          if (target && target !== s.id && incomingByStep.has(target)) {
            incomingByStep.get(target).push({ stepId: s.id, stepName: srcName, kind: "pass" });
            const dstIdx = idxById.get(target);
            if (typeof dstIdx === "number" && dstIdx > srcIdx) {
              forwardAdj.get(s.id).add(target);
            }
          }
          if (target && parallelPeersByStep.has(target)) {
            for (const peer of pe.parallel) {
              if (peer && peer !== target) parallelPeersByStep.get(target).add(peer);
            }
          }
        }
      }
    }
    for (const fe of asArray(s.transitions?.on_fail)) {
      if (fe?.goto && !BUILDER_TERMINAL_STATES.has(fe.goto)) {
        retryTargetIds.add(fe.goto);
        if (incomingByStep.has(fe.goto)) {
          incomingByStep.get(fe.goto).push({ stepId: s.id, stepName: srcName, kind: "fail" });
        }
      }
    }
  });

  const canReach = (start, target, blockedEdge = null) => {
    const visited = new Set([start]);
    const queue = [start];
    while (queue.length > 0) {
      const cur = queue.shift();
      for (const nxt of forwardAdj.get(cur) || []) {
        if (blockedEdge && cur === blockedEdge[0] && nxt === blockedEdge[1]) continue;
        if (nxt === target) return true;
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    return false;
  };

  const isTrueBypass = (srcId, dstId) => {
    if (!canReach(srcId, dstId, [srcId, dstId])) return false;
    return list.some(
      (mid) =>
        mid?.id &&
        mid.id !== srcId &&
        mid.id !== dstId &&
        canReach(srcId, mid.id, [srcId, dstId]) &&
        canReach(mid.id, dstId, [srcId, dstId]),
    );
  };

  const bypassByStep = new Map();
  const retryByStep = new Map();
  const skipLanes = [];
  const retryLanes = [];

  list.forEach((s, srcIdx) => {
    if (!s?.id) return;
    const skips = [];
    for (const pe of asArray(s.transitions?.on_pass)) {
      if (pe?.goto && !BUILDER_TERMINAL_STATES.has(pe.goto)) {
        const dstIdx = idxById.get(pe.goto);
        if (typeof dstIdx === "number" && dstIdx <= srcIdx) {
          if (!excludeForkLanes || (!forkStepIds.has(s.id) && !forkStepIds.has(pe.goto))) {
            retryLanes.push({ srcIdx, dstIdx, max: pe.bounds?.max ?? 1 });
          }
        } else if (isTrueBypass(s.id, pe.goto)) {
          if (!forkSourceIds.has(s.id)) {
            skips.push(pe.when ? `↳ ${pe.goto} (${pe.when})` : `↳ skip → ${pe.goto}`);
          }
          if (
            typeof dstIdx === "number" &&
            dstIdx > srcIdx &&
            (!excludeForkLanes || (!forkSourceIds.has(s.id) && !forkStepIds.has(s.id)))
          ) {
            skipLanes.push({ srcIdx, dstIdx });
          }
        }
      }
    }
    if (skips.length > 0) bypassByStep.set(s.id, skips);

    const retries = [];
    for (const fe of asArray(s.transitions?.on_fail)) {
      if (fe?.goto && !BUILDER_TERMINAL_STATES.has(fe.goto)) {
        retries.push(`↺ ${fe.goto} (max ${fe.bounds?.max ?? 1})`);
        const dstIdx = idxById.get(fe.goto);
        if (typeof dstIdx === "number" && dstIdx <= srcIdx) {
          if (!excludeForkLanes || (!forkStepIds.has(s.id) && !forkStepIds.has(fe.goto))) {
            retryLanes.push({ srcIdx, dstIdx, max: fe.bounds?.max ?? 2 });
          }
        }
      }
    }
    if (retries.length > 0) retryByStep.set(s.id, retries);
  });

  skipLanes.sort((a, b) => a.dstIdx - a.srcIdx - (b.dstIdx - b.srcIdx));
  retryLanes.sort((a, b) => a.srcIdx - a.dstIdx - (b.srcIdx - b.dstIdx));

  return {
    incomingByStep,
    parallelPeersByStep,
    retryTargetIds,
    bypassByStep,
    retryByStep,
    skipLanes,
    retryLanes,
    isTrueBypass,
    forkStepIds,
    forkSourceIds,
  };
}

export function deleteStepAndRewire(doc, idx) {
  const steps = Array.isArray(doc?.steps) ? doc.steps : [];
  if (steps.length <= 1 || idx < 0 || idx >= steps.length) return doc;
  const removed = steps[idx];
  const deletedId = removed?.id;
  if (!deletedId) return doc;

  const removedPassEdges = asArray(removed.transitions?.on_pass);
  const replacementTarget =
    removedPassEdges.find((e) => e && e.default && e.goto)?.goto ||
    removedPassEdges.find((e) => e && e.goto && e.goto !== deletedId)?.goto ||
    "END";

  const remaining = steps
    .filter((_, i) => i !== idx)
    .map((s) => JSON.parse(JSON.stringify(s)));

  if (removed.trigger?.join && !BUILDER_TERMINAL_STATES.has(replacementTarget)) {
    const fbStep = remaining.find((s) => s?.id === replacementTarget);
    if (fbStep && fbStep.trigger?.type === "after_step" && !fbStep.trigger.join) {
      fbStep.trigger.join = removed.trigger.join;
    }
  }

  remaining.forEach((nextStep, newIdx) => {
    if (!nextStep || typeof nextStep !== "object") return;
    if (nextStep.transitions?.on_pass) {
      const fixPassEdge = (pe) => {
        if (!pe || typeof pe !== "object") return pe;
        if (Array.isArray(pe.parallel)) {
          const mapped = [];
          for (const target of pe.parallel) {
            const candidate =
              target === deletedId
                ? !BUILDER_TERMINAL_STATES.has(replacementTarget)
                  ? replacementTarget
                  : null
                : target;
            if (candidate && !mapped.includes(candidate)) mapped.push(candidate);
          }
          if (mapped.length >= 2) {
            return { ...pe, parallel: mapped };
          }
          const single = mapped[0] || replacementTarget;
          const next = { ...pe, goto: single };
          delete next.parallel;
          return next;
        }
        if (pe.goto === deletedId) {
          return { ...pe, goto: replacementTarget };
        }
        return pe;
      };
      if (Array.isArray(nextStep.transitions.on_pass)) {
        nextStep.transitions.on_pass = nextStep.transitions.on_pass.map(fixPassEdge);
      } else {
        nextStep.transitions.on_pass = fixPassEdge(nextStep.transitions.on_pass);
      }
    }
    if (nextStep.transitions?.on_fail) {
      const failArr = asArray(nextStep.transitions.on_fail).filter(
        (fe) => fe && fe.goto !== deletedId,
      );
      if (failArr.length === 0) {
        delete nextStep.transitions.on_fail;
      } else {
        nextStep.transitions.on_fail = failArr.length === 1 ? failArr[0] : failArr;
      }
    }
    if (Array.isArray(nextStep.inputs)) {
      nextStep.inputs = nextStep.inputs.map((inp) => {
        if (
          inp &&
          (inp.from === deletedId ||
            (typeof inp.from === "string" && inp.from.startsWith(`steps.${deletedId}.outputs.`)))
        ) {
          const rest = { ...inp };
          delete rest.from;
          return rest;
        }
        return inp;
      });
    }
    if (
      nextStep.execution &&
      typeof nextStep.execution.items === "string" &&
      nextStep.execution.items.startsWith(`steps.${deletedId}.`)
    ) {
      nextStep.execution = { ...nextStep.execution, items: "" };
    }
    if (nextStep.trigger && typeof nextStep.trigger === "object") {
      if (Array.isArray(nextStep.trigger.from)) {
        nextStep.trigger.from = nextStep.trigger.from.filter((id) => id !== deletedId);
      }
      if (Array.isArray(nextStep.trigger.or_after_step)) {
        const filtered = nextStep.trigger.or_after_step.filter((id) => id !== deletedId);
        if (filtered.length > 0) nextStep.trigger.or_after_step = filtered;
        else delete nextStep.trigger.or_after_step;
      }
      if (
        newIdx === 0 &&
        nextStep.trigger.type === "after_step" &&
        (!Array.isArray(nextStep.trigger.from) || nextStep.trigger.from.length === 0)
      ) {
        nextStep.trigger.type = "manual";
      }
    }
  });

  return syncAutoStepInstructions({ ...doc, steps: remaining });
}

export function insertStepAndRewire(doc, afterIdx, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const steps = Array.isArray(doc?.steps)
    ? doc.steps.map((s) => JSON.parse(JSON.stringify(s)))
    : [];
  const insertIdx = Math.max(0, Math.min(steps.length, (afterIdx ?? steps.length - 1) + 1));

  const existingIds = new Set(steps.map((s) => s?.id).filter(Boolean));
  let n = steps.length + 1;
  while (existingIds.has(`step_${n}`)) n += 1;
  const newId = `step_${n}`;

  const isDash = doc?.orchestration === "dashboard";
  const prevStep = insertIdx > 0 ? steps[insertIdx - 1] : null;
  const nextStep = insertIdx < steps.length ? steps[insertIdx] : null;

  const prevPassEdges = prevStep ? asArray(prevStep.transitions?.on_pass) : [];
  const prevIsParallel = prevPassEdges.some(
    (e) => e && Array.isArray(e.parallel) && e.parallel.length > 0,
  );
  const prevDirectToNext = Boolean(
    prevStep &&
      nextStep &&
      !prevIsParallel &&
      prevPassEdges.some((e) => e && e.goto === nextStep.id),
  );

  // When inserting inside a branch (e.g. Paseo branch add-step), splice prevStep -> newStep -> prevStep's own pass target
  const prevOwnGoto =
    opts.inBranch && prevStep && !prevIsParallel
      ? prevPassEdges.find((e) => e && e.default && e.goto)?.goto ||
        prevPassEdges.find((e) => e && e.goto && e.goto !== prevStep.id)?.goto ||
        ""
      : "";

  let spliceParents = [];
  let isJoinInsert = false;
  let isPrependAtStart = false;
  let isAppendAtEnd = false;
  let branchTargetStep = null;

  if (opts.inBranch && prevStep && !prevDirectToNext && prevOwnGoto) {
    spliceParents = [prevStep];
    branchTargetStep = !BUILDER_TERMINAL_STATES.has(prevOwnGoto)
      ? steps.find((s) => s?.id === prevOwnGoto) || null
      : null;
  } else {
    const allDirectParentsOfNext = nextStep
      ? steps.filter((s) => {
          if (!s?.id || s.id === nextStep.id) return false;
          const pEdges = asArray(s.transitions?.on_pass);
          return (
            !pEdges.some((e) => e && Array.isArray(e.parallel) && e.parallel.length > 0) &&
            pEdges.some((e) => e && e.goto === nextStep.id)
          );
        })
      : [];

    isJoinInsert = Boolean(nextStep && allDirectParentsOfNext.length >= 2);
    spliceParents = isJoinInsert
      ? allDirectParentsOfNext
      : prevDirectToNext
        ? [prevStep]
        : allDirectParentsOfNext.length === 1
          ? [allDirectParentsOfNext[0]]
          : [];

    isPrependAtStart = !prevStep && Boolean(nextStep);
    isAppendAtEnd = Boolean(prevStep) && !nextStep && !prevIsParallel;
  }

  const effectiveNextStep = branchTargetStep || nextStep;
  const shouldSplice =
    spliceParents.length > 0 || isPrependAtStart || isAppendAtEnd;
  const effectiveParents =
    spliceParents.length > 0 ? spliceParents : isAppendAtEnd && prevStep ? [prevStep] : [];

  const nextTarget = branchTargetStep
    ? branchTargetStep.id
    : prevOwnGoto && BUILDER_TERMINAL_STATES.has(prevOwnGoto)
      ? prevOwnGoto
      : spliceParents.length > 0 && nextStep
        ? nextStep.id
        : isPrependAtStart && nextStep
          ? nextStep.id
          : "END";

  const newStep = createEmptyStep(n - 1, effectiveParents[0]?.id);
  newStep.id = newId;
  newStep.name = opts.stepName || `Step ${n}`;
  newStep.trigger =
    shouldSplice && effectiveParents.length > 0
      ? {
          type: "after_step",
          from: effectiveParents.map((p) => p.id),
          ...(isJoinInsert && nextStep?.trigger?.join ? { join: nextStep.trigger.join } : {}),
        }
      : { type: "manual" };
  newStep.executor = {
    agent: isDash ? opts.defaultAgent || "" : "orchestrator",
    model: isDash ? opts.defaultModel || "" : "orchestrator",
    effort: opts.defaultEffort || "medium",
  };
  newStep.transitions = { on_pass: { goto: nextTarget } };

  if (shouldSplice && effectiveParents.length > 0) {
    effectiveParents.forEach((parent) => {
      if (!parent.transitions) parent.transitions = {};
      if (!parent.transitions.on_pass) {
        parent.transitions.on_pass = { goto: newId };
      } else if (Array.isArray(parent.transitions.on_pass)) {
        const targetIdForMatch = effectiveNextStep?.id;
        const matching = targetIdForMatch
          ? parent.transitions.on_pass.find((b) => b && b.goto === targetIdForMatch)
          : parent.transitions.on_pass.find((b) => b && b.default) ||
            parent.transitions.on_pass[parent.transitions.on_pass.length - 1];
        if (matching) matching.goto = newId;
      } else {
        parent.transitions.on_pass.goto = newId;
      }
    });
  }

  if (shouldSplice && effectiveNextStep && (spliceParents.length > 0 || isPrependAtStart)) {
    if (isJoinInsert && effectiveNextStep.trigger) {
      delete effectiveNextStep.trigger.join;
    }
    if (!effectiveNextStep.trigger || effectiveNextStep.trigger.type === "manual") {
      effectiveNextStep.trigger = { type: "after_step", from: [newId] };
    } else if (effectiveNextStep.trigger.type === "after_step") {
      const parentIdSet = new Set(effectiveParents.map((p) => p.id));
      const remainingFrom = (
        Array.isArray(effectiveNextStep.trigger.from) ? effectiveNextStep.trigger.from : []
      ).filter((id) => !parentIdSet.has(id));
      if (branchTargetStep && remainingFrom.length > 0) {
        effectiveNextStep.trigger.from = [...remainingFrom, newId];
      } else {
        effectiveNextStep.trigger.from = [newId, ...remainingFrom];
      }
    }
  }

  steps.splice(insertIdx, 0, newStep);
  return { doc: syncAutoStepInstructions({ ...doc, steps }), newStep };
}

export function validateBuilderDoc(doc) {
  if (!doc) return [];
  const diags = [];
  const steps = Array.isArray(doc.steps) ? doc.steps : [];
  if (steps.length === 0) {
    diags.push({ severity: "error", path: "steps", message: "Workflow must have at least one step." });
  }
  const declaredVars = new Set(doc.workspace?.variables || []);
  const ids = new Set();
  const isDash = doc.orchestration === "dashboard";

  for (const s of steps) {
    if (!s?.id || !String(s.id).trim()) {
      diags.push({ severity: "error", path: "steps", message: "A step is missing an id." });
      continue;
    }
    if (ids.has(s.id)) {
      diags.push({ severity: "error", path: `steps.${s.id}`, message: `Duplicate step id "${s.id}".` });
    }
    ids.add(s.id);
    if (!s.uses) {
      if (!String(s.instructions || "").trim()) {
        diags.push({
          severity: "warning",
          path: `steps.${s.id}.instructions`,
          message: `Step "${s.name || s.id}" has empty instructions.`,
        });
      }
      if (
        isDash &&
        (!s.executor?.agent ||
          s.executor.agent === "orchestrator" ||
          !s.executor?.model ||
          s.executor.model === "orchestrator")
      ) {
        diags.push({
          severity: "warning",
          path: `steps.${s.id}.executor`,
          message: `Dashboard mode: "${s.name || s.id}" should specify explicit agent and model.`,
        });
      }
    }
    if (s.execution?.mode === "for_each" && !String(s.execution.items || "").trim()) {
      diags.push({
        severity: "error",
        path: `steps.${s.id}.execution.items`,
        message: `Step "${s.name || s.id}" uses for_each without an items source.`,
      });
    }
    for (const art of [...(s.inputs || []), ...(s.outputs || [])]) {
      const m = String(art?.name || "").match(/\{([a-zA-Z0-9_]+)\}/g) || [];
      for (const tok of m) {
        const vn = tok.slice(1, -1);
        if (!declaredVars.has(vn)) {
          diags.push({
            severity: "warning",
            path: `steps.${s.id}`,
            message: `Undeclared variable {${vn}} in "${art.name}" (step "${s.name || s.id}").`,
          });
        }
      }
    }
    const rosterAssignees = getWorkflowAssignees(doc);
    const stepAssignee = String(s.assignee || "").trim();
    if (stepAssignee && rosterAssignees.length > 0 && !rosterAssignees.includes(stepAssignee)) {
      diags.push({
        severity: "warning",
        path: `steps.${s.id}.assignee`,
        message: `Step "${s.name || s.id}" assignee "${stepAssignee}" is not in workspace.assignees.`,
      });
    }
    for (const fe of asArray(s.transitions?.on_fail)) {
      if (fe?.goto && !BUILDER_TERMINAL_STATES.has(fe.goto) && !(fe.bounds?.max >= 1)) {
        diags.push({
          severity: "error",
          path: `steps.${s.id}.transitions.on_fail`,
          message: `Step "${s.name || s.id}": retry loop to "${fe.goto}" requires bounds.max >= 1.`,
        });
      }
    }
  }

  for (const s of steps) {
    if (!s?.id) continue;
    for (const pe of asArray(s.transitions?.on_pass)) {
      if (pe?.goto && !BUILDER_TERMINAL_STATES.has(pe.goto) && !ids.has(pe.goto)) {
        diags.push({
          severity: "error",
          path: `steps.${s.id}.transitions.on_pass`,
          message: `Step "${s.name || s.id}" references unknown on_pass target "${pe.goto}".`,
        });
      }
      if (Array.isArray(pe?.parallel)) {
        for (const t of pe.parallel) {
          if (!BUILDER_TERMINAL_STATES.has(t) && !ids.has(t)) {
            diags.push({
              severity: "error",
              path: `steps.${s.id}.transitions.on_pass`,
              message: `Step "${s.name || s.id}" references unknown parallel target "${t}".`,
            });
          }
        }
      }
    }
    for (const fe of asArray(s.transitions?.on_fail)) {
      if (fe?.goto && !BUILDER_TERMINAL_STATES.has(fe.goto) && !ids.has(fe.goto)) {
        diags.push({
          severity: "error",
          path: `steps.${s.id}.transitions.on_fail`,
          message: `Step "${s.name || s.id}" references unknown on_fail target "${fe.goto}".`,
        });
      }
    }
  }

  return diags;
}

/**
 * Compute a structured render tree for the Visual Builder so parallel & conditional
 * branches are grouped cleanly into Fork -> Branches -> Join blocks while guaranteeing
 * every step in doc.steps appears exactly once (zero drops, zero duplicates).
 */
export function buildBuilderRenderTree(doc) {
  const steps = Array.isArray(doc?.steps) ? doc.steps : [];
  const stepById = new Map();
  const indexById = new Map();
  steps.forEach((s, idx) => {
    if (s && s.id && !stepById.has(s.id)) {
      stepById.set(s.id, s);
      indexById.set(s.id, idx);
    }
  });

  const getStepLabel = (id) => {
    const s = stepById.get(id);
    return s?.name || humanizeIdentifier(id);
  };

  // Extract ordered forward non-terminal branch specs from a step's on_pass
  const getForwardBranchSpecs = (step) => {
    if (!step?.id) return { kind: "linear", specs: [] };
    const srcIdx = indexById.get(step.id) ?? -1;
    const specs = [];
    const seen = new Set();
    let hasParallel = false;
    let hasConditional = false;

    for (const pe of asArray(step.transitions?.on_pass)) {
      if (!pe || typeof pe !== "object") continue;
      if (Array.isArray(pe.parallel) && pe.parallel.length > 0) {
        if (pe.parallel.length >= 2) hasParallel = true;
        for (const t of pe.parallel) {
          if (!t || BUILDER_TERMINAL_STATES.has(t) || !stepById.has(t)) continue;
          if ((indexById.get(t) ?? -1) <= srcIdx) continue;
          if (seen.has(t)) continue;
          seen.add(t);
          specs.push({ target: t, condition: String(pe.when || "").trim() });
        }
      } else if (pe.goto) {
        const t = pe.goto;
        if (pe.when) hasConditional = true;
        if (BUILDER_TERMINAL_STATES.has(t) || !stepById.has(t)) continue;
        if ((indexById.get(t) ?? -1) <= srcIdx) continue;
        if (seen.has(t)) continue;
        seen.add(t);
        specs.push({
          target: t,
          condition: String(pe.when || (pe.default ? "default" : "")).trim(),
        });
      }
    }

    const kind = hasParallel ? "parallel" : hasConditional || specs.length >= 2 ? "conditional" : "linear";
    return { kind, specs };
  };

  // Build forward DAG adjacency (on_pass forward edges + fallback trigger.from forward edges)
  const forwardAdj = new Map();
  for (const s of steps) {
    if (!s?.id) continue;
    const { specs } = getForwardBranchSpecs(s);
    forwardAdj.set(
      s.id,
      specs.map((sp) => sp.target),
    );
  }
  for (const s of steps) {
    if (!s?.id) continue;
    const sIdx = indexById.get(s.id) ?? -1;
    if (s.trigger?.type === "after_step" && Array.isArray(s.trigger.from)) {
      for (const prevId of s.trigger.from) {
        if (!stepById.has(prevId)) continue;
        const pIdx = indexById.get(prevId) ?? -1;
        if (pIdx >= sIdx) continue;
        const list = forwardAdj.get(prevId) || [];
        if (!list.includes(s.id)) {
          list.push(s.id);
          forwardAdj.set(prevId, list);
        }
      }
    }
  }

  const reachCache = new Map();
  const computeReachable = (startId) => {
    if (reachCache.has(startId)) return reachCache.get(startId);
    const vis = new Set();
    const queue = [startId];
    while (queue.length > 0) {
      const cur = queue.shift();
      if (!cur || vis.has(cur) || !stepById.has(cur)) continue;
      vis.add(cur);
      for (const nxt of forwardAdj.get(cur) || []) {
        if (!vis.has(nxt)) queue.push(nxt);
      }
    }
    reachCache.set(startId, vis);
    return vis;
  };

  const findMergeStepId = (roots) => {
    const reachSets = roots.map((r) => computeReachable(r));
    const counts = new Map();
    for (const set of reachSets) {
      for (const id of set) {
        counts.set(id, (counts.get(id) || 0) + 1);
      }
    }
    const candidates = [];
    for (const [id, cnt] of counts.entries()) {
      if (cnt >= 2) candidates.push(id);
    }
    if (candidates.length === 0) return null;

    // Earliest merge node: not strictly reachable from any other candidate
    const earliest = candidates.filter((cand) => {
      for (const other of candidates) {
        if (other === cand) continue;
        if (computeReachable(other).has(cand)) return false;
      }
      return true;
    });
    const pool = earliest.length > 0 ? earliest : candidates;
    pool.sort((a, b) => (indexById.get(a) ?? 0) - (indexById.get(b) ?? 0));
    return pool[0] || null;
  };

  const collectBranchSteps = (rootId, stopAtId, blockedSet) => {
    const collected = [];
    const localVisited = new Set();
    const queue = [rootId];
    while (queue.length > 0) {
      const cur = queue.shift();
      if (!cur || cur === stopAtId || blockedSet.has(cur) || localVisited.has(cur)) continue;
      if (!stepById.has(cur)) continue;
      localVisited.add(cur);
      collected.push(cur);
      const nexts = forwardAdj.get(cur) || [];
      for (const nxt of nexts) {
        if (nxt !== stopAtId && !blockedSet.has(nxt) && !localVisited.has(nxt)) {
          queue.push(nxt);
        }
      }
    }
    collected.sort((a, b) => (indexById.get(a) ?? 0) - (indexById.get(b) ?? 0));
    return collected;
  };

  const getStepExitTarget = (stepId, fallbackTarget) => {
    const s = stepById.get(stepId);
    if (!s) return fallbackTarget || "END";
    for (const pe of asArray(s.transitions?.on_pass)) {
      if (pe?.goto) return pe.goto;
      if (Array.isArray(pe?.parallel) && pe.parallel.length > 0) return pe.parallel[0];
    }
    return fallbackTarget || "END";
  };

  const items = [];
  const emitted = new Set();
  const pendingJoinBanners = new Map();

  const emitStep = (stepId) => {
    if (!stepId || emitted.has(stepId) || !stepById.has(stepId)) return;
    emitted.add(stepId);
    const step = stepById.get(stepId);
    const stepIndex = indexById.get(stepId);
    const joinBanner = pendingJoinBanners.get(stepId) || null;
    if (joinBanner) pendingJoinBanners.delete(stepId);

    items.push({
      type: "step",
      stepId,
      stepIndex,
      joinBanner,
    });

    const { kind, specs } = getForwardBranchSpecs(step);
    const unemittedSpecs = specs.filter((sp) => !emitted.has(sp.target));
    if (specs.length >= 2 && unemittedSpecs.length >= 1) {
      const roots = specs.map((sp) => sp.target);
      const joinStepId = findMergeStepId(roots);

      // Reserve other branch roots & their exclusive subtrees so branches don't steal each other's steps
      const branches = [];
      const claimedByFork = new Set(emitted);
      if (joinStepId) claimedByFork.add(joinStepId);

      // Compute nodes reachable from each branch (excluding joinStepId and downstream of joinStepId)
      const joinDownstream = joinStepId ? computeReachable(joinStepId) : new Set();

      specs.forEach((sp, bIdx) => {
        if (sp.target === joinStepId) {
          branches.push({
            id: `${stepId}_b${bIdx}`,
            index: bIdx,
            label: sp.condition ? `Skip (${sp.condition})` : `Direct → ${getStepLabel(joinStepId)}`,
            condition: sp.condition,
            rootTargetId: sp.target,
            stepIds: [],
            stepIndices: [],
            exitTarget: joinStepId,
            exitTargetName: getStepLabel(joinStepId),
            isDirectBypass: true,
          });
          return;
        }
        const blocked = new Set(claimedByFork);
        for (const d of joinDownstream) blocked.add(d);
        // Prevent stealing another branch's root
        for (let j = 0; j < specs.length; j++) {
          if (j !== bIdx && specs[j].target !== joinStepId) {
            blocked.add(specs[j].target);
          }
        }
        const branchStepIds = collectBranchSteps(sp.target, joinStepId, blocked);
        for (const bid of branchStepIds) {
          claimedByFork.add(bid);
          emitted.add(bid);
        }
        const lastId = branchStepIds.length > 0 ? branchStepIds[branchStepIds.length - 1] : sp.target;
        const exitTarget = joinStepId || getStepExitTarget(lastId, "END");
        const exitTargetName = BUILDER_TERMINAL_STATES.has(exitTarget)
          ? exitTarget
          : getStepLabel(exitTarget);

        branches.push({
          id: `${stepId}_b${bIdx}`,
          index: bIdx,
          label:
            branchStepIds.length > 0
              ? getStepLabel(branchStepIds[0])
              : sp.condition || getStepLabel(sp.target),
          condition: sp.condition,
          rootTargetId: sp.target,
          stepIds: branchStepIds,
          stepIndices: branchStepIds.map((id) => indexById.get(id)),
          exitTarget,
          exitTargetName,
          isDirectBypass: branchStepIds.length === 0,
        });
      });

      const totalStepCount = branches.reduce((acc, b) => acc + b.stepIds.length, 0);
      if (totalStepCount > 0) {
        const joinStep = joinStepId ? stepById.get(joinStepId) : null;
        const joinMode = joinStep?.trigger?.join || (kind === "parallel" ? "all" : "any");
        const fromStepIds = branches.map((b) =>
          b.stepIds.length > 0 ? b.stepIds[b.stepIds.length - 1] : stepId,
        );
        const fromStepNames = fromStepIds.map((id) => getStepLabel(id));

        items.push({
          type: "fork",
          id: `fork_${stepId}`,
          kind: kind === "parallel" ? "parallel" : "conditional",
          sourceStepId: stepId,
          sourceStepName: getStepLabel(stepId),
          joinStepId: joinStepId || null,
          joinStepName: joinStepId ? getStepLabel(joinStepId) : null,
          joinMode,
          totalStepCount,
          branches,
        });

        if (joinStepId && !emitted.has(joinStepId)) {
          pendingJoinBanners.set(joinStepId, {
            fromStepIds,
            fromStepNames,
            joinMode,
            forkKind: kind === "parallel" ? "parallel" : "conditional",
          });
          emitStep(joinStepId);
        }
      }
    }
  };

  for (const s of steps) {
    if (!s?.id || emitted.has(s.id)) continue;
    emitStep(s.id);
  }

  // Fallback for any malformed steps without valid ids
  steps.forEach((s, idx) => {
    if (!s?.id) {
      items.push({ type: "step", stepId: `__idx_${idx}`, stepIndex: idx, joinBanner: null });
    }
  });

  return { items };
}

// ---------------------------------------------------------------------------
// Shared Branch Palette & Cross-Platform Export Generators (A2UI / OpenUI / Runtime)
// ---------------------------------------------------------------------------

export const BRANCH_TONES = [
  { dot: "#3b82f6", border: "rgba(59, 130, 246, 0.28)", borderHex: "#3b82f644", bg: "rgba(59, 130, 246, 0.04)", bgHex: "#3b82f60d" },
  { dot: "#14b8a6", border: "rgba(20, 184, 166, 0.28)", borderHex: "#14b8a644", bg: "rgba(20, 184, 166, 0.04)", bgHex: "#14b8a60d" },
  { dot: "#d97706", border: "rgba(217, 119, 6, 0.28)", borderHex: "#d9770644", bg: "rgba(217, 119, 6, 0.04)", bgHex: "#d977060d" },
  { dot: "#e11d48", border: "rgba(225, 29, 72, 0.28)", borderHex: "#e11d4844", bg: "rgba(225, 29, 72, 0.04)", bgHex: "#e11d480d" },
];

export function compileWorkflowToA2UI(doc) {
  const wfId = String(doc?.metadata?.id || "workflow").trim();
  const wfName = String(doc?.metadata?.name || humanizeIdentifier(wfId)).trim();
  const steps = Array.isArray(doc?.steps) ? doc.steps.filter((s) => s && s.id) : [];
  const components = [
    { id: "wf_title", component: "Text", text: wfName, variant: "h1" },
    {
      id: "wf_summary",
      component: "Text",
      text: `${steps.length} step${steps.length === 1 ? "" : "s"} · orchestration: ${doc?.orchestration || "orchestrator"}`,
      variant: "caption",
    },
  ];
  const cardIds = [];

  for (const step of steps) {
    const sid = slugifyId(step.id);
    const title = step.name || humanizeIdentifier(step.id);
    const childIds = [`s_${sid}_title`, `s_${sid}_meta`];
    components.push({ id: `s_${sid}_title`, component: "Text", text: title, variant: "h3" });
    components.push({
      id: `s_${sid}_meta`,
      component: "Text",
      text: step.uses
        ? `Sub-workflow: ${step.uses}`
        : `${humanizeAgentName(step.executor?.agent || "orchestrator")} · ${step.executor?.model || "orchestrator"} · ${step.executor?.effort || "medium"}`,
      variant: "caption",
    });

    const humanGates = asArray(step.verification).filter((v) => v?.type === "human");
    if (humanGates.length > 0) {
      const gate = humanGates[0];
      const msgId = `s_${sid}_gate_msg`;
      const approveId = `s_${sid}_approve`;
      const rejectId = `s_${sid}_reject`;
      components.push({ id: msgId, component: "Text", text: gate.message || "Approve step output?" });
      components.push({
        id: approveId,
        component: "Button",
        label: "Approve",
        action: { name: "approveStep", context: { stepId: step.id } },
      });
      components.push({
        id: rejectId,
        component: "Button",
        label: "Reject",
        action: { name: "rejectStep", context: { stepId: step.id } },
      });
      childIds.push(msgId, approveId, rejectId);
    }

    const runBtnId = `s_${sid}_run`;
    components.push({
      id: runBtnId,
      component: "Button",
      label: `Run from ${title}`,
      action: { name: "runWorkflowFromStep", context: { stepId: step.id } },
    });
    childIds.push(runBtnId);

    const cardId = `card_${sid}`;
    components.push({ id: cardId, component: "Card", children: childIds });
    cardIds.push(cardId);
  }

  components.unshift({
    id: "root",
    component: "Column",
    children: ["wf_title", "wf_summary", ...cardIds],
  });

  return JSON.stringify(
    {
      version: "0.9",
      surfaceId: `agenticworkflow_${slugifyId(wfId)}`,
      dataModel: {
        workflowId: wfId,
        workflowName: wfName,
        specVersion: doc?.specVersion || DEFAULT_SPEC_VERSION,
        variables: Array.isArray(doc?.workspace?.variables) ? doc.workspace.variables : [],
      },
      components,
    },
    null,
    2,
  );
}

export function compileWorkflowToOpenUI(doc) {
  const wfId = String(doc?.metadata?.id || "workflow").trim();
  const wfName = String(doc?.metadata?.name || humanizeIdentifier(wfId)).trim();
  const steps = Array.isArray(doc?.steps) ? doc.steps.filter((s) => s && s.id) : [];
  const q = (v) => JSON.stringify(String(v ?? ""));
  const lines = [
    `// OpenUI Lang representation for AgenticWorkflow "${wfName}" (${wfId})`,
    `title = Heading(${q(wfName)}, 1)`,
    `meta = Text(${q(`${steps.length} steps · ${doc?.orchestration || "orchestrator"}`)})`,
  ];
  const cardVars = [];
  for (const step of steps) {
    const key = `step_${slugifyId(step.id)}`;
    const title = step.name || humanizeIdentifier(step.id);
    const sub = step.uses
      ? `Sub-workflow: ${step.uses}`
      : `${humanizeAgentName(step.executor?.agent || "orchestrator")} · ${step.executor?.model || "orchestrator"} · ${step.executor?.effort || "medium"}`;
    const parts = [`${key}_h = Heading(${q(title)}, 3)`, `${key}_m = Text(${q(sub)})`];
    const children = [`${key}_h`, `${key}_m`];
    const hasHuman = asArray(step.verification).some((v) => v?.type === "human");
    if (hasHuman) {
      parts.push(`${key}_ok = Button("Approve", @Run("approveStep", ${q(step.id)}))`);
      parts.push(`${key}_no = Button("Reject", @Run("rejectStep", ${q(step.id)}))`);
      children.push(`${key}_ok`, `${key}_no`);
    }
    parts.push(`${key}_run = Button(${q(`Run from ${title}`)}, @Run("runWorkflowFromStep", ${q(step.id)}))`);
    children.push(`${key}_run`);
    lines.push(...parts);
    lines.push(`${key}_card = Card([${children.join(", ")}])`);
    cardVars.push(`${key}_card`);
  }
  lines.push(`root = Stack([title, meta, ${cardVars.join(", ")}])`);
  return lines.join("\n");
}

export function getStepChatCommand(wfId, stepId, runtimeId = "claude-code") {
  const safeWf = String(wfId || "workflow").replace(/[^a-zA-Z0-9_-]/g, "-");
  const safeStep = String(stepId || "").replace(/[^a-zA-Z0-9_-]/g, "-");
  const slug = safeStep ? `wf-${safeWf}-${safeStep}` : `wf-${safeWf}`;
  const rt = String(runtimeId || "claude-code").toLowerCase();
  if (rt === "kiro") {
    return { command: `@${slug}`, filePath: `.kiro/prompts/${slug}.md` };
  }
  if (rt === "opencode") {
    return { command: `/${slug}`, filePath: `.opencode/commands/${slug}.md` };
  }
  if (rt === "antigravity") {
    return { command: `/${slug}`, filePath: `.agents/workflows/${slug}.md` };
  }
  if (rt === "codex") {
    return { command: `/prompts:${slug}`, filePath: `.codex/prompts/${slug}.md` };
  }
  if (rt === "hermes") {
    return {
      command: safeStep ? `Run step ${stepId} of ${safeWf}` : `Run workflow ${safeWf}`,
      filePath: safeStep ? `.hermes/skills/${safeWf}/steps/${safeStep}.md` : `.hermes/skills/${safeWf}/SKILL.md`,
    };
  }
  return { command: `/${slug}`, filePath: `.claude/commands/${slug}.md` };
}

export function buildRuntimeInstallSummary(doc, runtimeId = "claude-code") {
  const wfId = String(doc?.metadata?.id || "workflow").trim();
  const wfName = String(doc?.metadata?.name || humanizeIdentifier(wfId)).trim();
  const rt = String(runtimeId || "claude-code").trim();
  const relPath = `.agenticWorkflows/${wfId}.yaml`;
  const steps = Array.isArray(doc?.steps) ? doc.steps.filter((s) => s && s.id) : [];
  const fullCmd = getStepChatCommand(wfId, "", rt);
  const stepCmdLines = steps.map((s) => {
    const info = getStepChatCommand(wfId, s.id, rt);
    return `   - ${info.command}  (${s.name || s.id})`;
  });
  return [
    `# Install "${wfName}" for ${rt}`,
    ``,
    `1. Save workflow YAML to:`,
    `   ${relPath}`,
    ``,
    `2. Install into a target project via CLI (generates per-step chat commands):`,
    `   node scripts/install-workflow.mjs --runtime ${rt} --workflow ${relPath} --target /path/to/project`,
    ``,
    `3. Validate strictly before running:`,
    `   node scripts/validate-workflow.mjs ${relPath} --strict`,
    ``,
    `4. Run in agent chat (full workflow or single step):`,
    `   - ${fullCmd.command}  (Full workflow)`,
    ...stepCmdLines,
  ].join("\n");
}
