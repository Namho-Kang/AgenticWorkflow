import { View, div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, EditorState, Editor, ScrollHandle, Popup, Scrollbar } from "gpui-base";
import {
  theme,
  run,
  exec,
  shared,
  setShared,
  readTextFile,
  writeTextFile,
  pickFolder,
  pickFiles,
  notify,
  checking,
} from "herdr";

import { REPO_ROOT, NODE_BIN, SPEC_VERSION } from "./config.js";
import {
  BUILDER_TERMINAL_STATES as TERMINAL_STATES,
  DEFAULT_RETRY_INSTRUCTION as RETRY_LINE,
  slugifyId as slugify,
  asArray as getEdges,
  splitFilenameParts,
  joinFilenameParts,
  generateStructuredStepPrompt as buildAutoPrompt,
  buildFullStepInstructions,
  getDefaultRetryAppendix,
  syncAutoStepInstructions,
  createBlankWorkflow,
  validateBuilderDoc,
  buildBuilderRenderTree,
  BRANCH_TONES,
  compileWorkflowToA2UI,
  compileWorkflowToOpenUI,
  buildRuntimeInstallSummary,
  normalizeAssignees,
  normalizeVariableNames,
  normalizeVariableOptions,
  getWorkflowVariables,
  getWorkflowAssignees,
  getStepAssigneeOptions,
  formatStepAssigneeBadge,
} from "./builder-core.js";

const STATE_KEY = "agenticworkflow.state";

const BASE_ORCH_AGENTS = ["orchestrator"];
const BASE_DASH_AGENTS = [];
const FALLBACK_EFFORTS = ["low", "medium", "high"];

function validateDoc(doc) {
  return validateBuilderDoc(doc).map((d) => d.message);
}

function serializeYaml(doc) {
  const esc = (s) => JSON.stringify(String(s ?? ""));
  const out = [];
  out.push(`specVersion: ${JSON.stringify(doc.specVersion || SPEC_VERSION)}`);
  out.push(`kind: AgenticWorkflow`);
  out.push(`metadata:`);
  out.push(`  id: ${doc.metadata?.id || "workflow"}`);
  out.push(`  name: ${esc(doc.metadata?.name || "Workflow")}`);
  out.push(`  version: ${doc.metadata?.version || "0.1.0"}`);
  if (doc.orchestration && doc.orchestration !== "orchestrator") out.push(`orchestration: ${doc.orchestration}`);
  const normVarOpts = normalizeVariableOptions(doc.workspace?.variableOptions);
  const hasVarOpts = Object.keys(normVarOpts).length > 0;
  if (
    doc.workspace?.dir ||
    (doc.workspace?.variables && doc.workspace.variables.length > 0) ||
    hasVarOpts ||
    (doc.workspace?.assignees && doc.workspace.assignees.length > 0)
  ) {
    out.push(`workspace:`);
    if (doc.workspace.dir) out.push(`  dir: ${esc(doc.workspace.dir)}`);
    if (doc.workspace.variables?.length) {
      out.push(`  variables:`);
      doc.workspace.variables.forEach((v) => out.push(`    - ${v}`));
    }
    if (hasVarOpts) {
      out.push(`  variableOptions:`);
      for (const [vk, vList] of Object.entries(normVarOpts)) {
        out.push(`    ${vk}:`);
        vList.forEach((opt) => out.push(`      - ${esc(opt)}`));
      }
    }
    if (doc.workspace.assignees?.length) {
      out.push(`  assignees:`);
      doc.workspace.assignees.forEach((a) => out.push(`    - ${esc(a)}`));
    }
  }
  out.push(`steps:`);
  for (const s of doc.steps || []) {
    out.push(`  - id: ${s.id}`);
    out.push(`    name: ${esc(s.name || s.id)}`);
    if (s.assignee && String(s.assignee).trim()) {
      out.push(`    assignee: ${esc(String(s.assignee).trim())}`);
    }
    out.push(`    trigger:`);
    out.push(`      type: ${s.trigger?.type || "after_step"}`);
    if (Array.isArray(s.trigger?.from) && s.trigger.from.length > 0) {
      out.push(`      from:`);
      s.trigger.from.forEach((f) => out.push(`        - ${f}`));
    }
    if (s.trigger?.join) out.push(`      join: ${s.trigger.join}`);
    if (s.trigger?.event) out.push(`      event: ${esc(s.trigger.event)}`);
    if (s.trigger?.path) out.push(`      path: ${esc(s.trigger.path)}`);
    if (s.trigger?.cron) out.push(`      cron: ${esc(s.trigger.cron)}`);
    if (s.trigger?.timezone) out.push(`      timezone: ${esc(s.trigger.timezone)}`);
    if (s.inputs?.length) {
      out.push(`    inputs:`);
      for (const inp of s.inputs) {
        out.push(`      - name: ${inp.name}`);
        out.push(`        required: ${inp.required !== false}`);
        if (inp.from) out.push(`        from: ${inp.from}`);
        if (inp.dir) out.push(`        dir: ${esc(inp.dir)}`);
      }
    } else out.push(`    inputs: []`);
    if (s.uses) {
      out.push(`    uses: ${s.uses}`);
      if (s.with && typeof s.with === "object") {
        const entries = Object.entries(s.with).filter(([k]) => String(k).trim());
        if (entries.length > 0) {
          out.push(`    with:`);
          for (const [wk, wv] of entries) {
            out.push(`      ${wk}: ${esc(wv ?? "")}`);
          }
        }
      }
    }
    else if (s.executor) {
      out.push(`    executor:`);
      out.push(`      agent: ${s.executor.agent || "orchestrator"}`);
      out.push(`      model: ${s.executor.model || "orchestrator"}`);
      out.push(`      effort: ${s.executor.effort || "medium"}`);
      const budget = s.executor.budget;
      if (budget && typeof budget === "object") {
        const timeoutSec = Math.floor(Number(budget.timeoutSec));
        const maxTokens = Math.floor(Number(budget.maxTokens));
        const hasTimeout = Number.isFinite(timeoutSec) && timeoutSec > 0;
        const hasMaxTokens = Number.isFinite(maxTokens) && maxTokens > 0;
        if (hasTimeout || hasMaxTokens) {
          out.push(`      budget:`);
          if (hasTimeout) out.push(`        timeoutSec: ${timeoutSec}`);
          if (hasMaxTokens) out.push(`        maxTokens: ${maxTokens}`);
        }
      }
    }
    if (s.bounds?.max > 0) {
      out.push(`    bounds:`);
      out.push(`      max: ${Math.floor(Number(s.bounds.max))}`);
    }
    if (s.execution?.mode === "for_each") {
      out.push(`    execution:`);
      out.push(`      mode: for_each`);
      out.push(`      items: ${s.execution.items || ""}`);
      out.push(`      item_key: ${esc(s.execution.item_key || "commits")}`);
      if (s.execution.dependency_field) out.push(`      dependency_field: ${esc(s.execution.dependency_field)}`);
      out.push(`      max_concurrency: ${s.execution.max_concurrency || 3}`);
    }
    if (s.verification?.length) {
      out.push(`    verification:`);
      for (const v of s.verification) {
        out.push(`      - id: ${v.id || "gate"}`);
        out.push(`        type: ${v.type || "human"}`);
        if (v.type === "deterministic") {
          out.push(`        command: ${esc(v.command || "")}`);
          out.push(`        expectExitCode: ${v.expectExitCode ?? 0}`);
        } else if (v.type === "judge") {
          out.push(`        rubric: ${esc(v.rubric || "")}`);
        } else {
          out.push(`        message: ${esc(v.message || "")}`);
          out.push(`        decisions:`);
          out.push(`          approve:`);
          out.push(`            outcome: pass`);
          out.push(`          reject:`);
          out.push(`            outcome: fail`);
        }
      }
    } else out.push(`    verification: []`);
    if (s.outputs?.length) {
      out.push(`    outputs:`);
      for (const o of s.outputs) {
        out.push(`      - name: ${o.name}`);
        if (o.mode === "update") out.push(`        mode: update`);
        if (o.dir) out.push(`        dir: ${esc(o.dir)}`);
      }
    } else out.push(`    outputs: []`);
    if (s.transitions) {
      out.push(`    transitions:`);
      const passEdges = getEdges(s.transitions.on_pass);
      if (passEdges.length > 1) {
        out.push(`      on_pass:`);
        for (const pe of passEdges) {
          out.push(pe.when ? `        - when: ${esc(pe.when)}` : `        - default: true`);
          if (Array.isArray(pe.parallel) && pe.parallel.length >= 2) {
            out.push(`          parallel:`);
            pe.parallel.forEach((p) => out.push(`            - ${p}`));
          } else if (pe.goto) out.push(`          goto: ${pe.goto}`);
        }
      } else if (passEdges.length === 1) {
        const pe = passEdges[0];
        out.push(`      on_pass:`);
        if (Array.isArray(pe.parallel) && pe.parallel.length >= 2) {
          out.push(`        parallel:`);
          pe.parallel.forEach((p) => out.push(`          - ${p}`));
        } else if (pe.goto) out.push(`        goto: ${pe.goto}`);
      }
      const failEdges = getEdges(s.transitions.on_fail);
      if (failEdges.length === 1) {
        const fe = failEdges[0];
        out.push(`      on_fail:`);
        if (fe.id) out.push(`        id: ${fe.id}`);
        if (fe.when) out.push(`        when: ${esc(fe.when)}`);
        out.push(`        goto: ${fe.goto}`);
        if (!TERMINAL_STATES.has(fe.goto)) {
          out.push(`        bounds:`);
          out.push(`          max: ${fe.bounds?.max ?? 2}`);
          if (fe.inject && Object.keys(fe.inject).length > 0) {
            out.push(`        inject:`);
            for (const [k, val] of Object.entries(fe.inject)) out.push(`          ${k}: ${val}`);
          }
          if (fe.escalate && (fe.escalate.model || fe.escalate.effort)) {
            out.push(`        escalate:`);
            if (fe.escalate.model) out.push(`          model: ${fe.escalate.model}`);
            if (fe.escalate.effort) out.push(`          effort: ${esc(fe.escalate.effort)}`);
          }
          out.push(`        onExhausted:`);
          out.push(`          goto: ${fe.onExhausted?.goto || "HUMAN_ESCALATION"}`);
        }
      } else if (failEdges.length > 1) {
        out.push(`      on_fail:`);
        for (const fe of failEdges) {
          out.push(`        - id: ${fe.id || `${s.id}_retry`}`);
          if (fe.when) out.push(`          when: ${esc(fe.when)}`);
          out.push(`          goto: ${fe.goto}`);
          if (!TERMINAL_STATES.has(fe.goto)) {
            out.push(`          bounds:`);
            out.push(`            max: ${fe.bounds?.max ?? 2}`);
            out.push(`          onExhausted:`);
            out.push(`            goto: ${fe.onExhausted?.goto || "HUMAN_ESCALATION"}`);
          }
        }
      }
    }
    if (s.retry_instruction) out.push(`    retry_instruction: ${esc(s.retry_instruction)}`);
    if (!s.uses) {
      out.push(`    instructions: |-`);
      buildFullStepInstructions(s, doc).split(/\r?\n/).forEach((line) => out.push(`      ${line}`));
    }
  }
  return out.join("\n") + "\n";
}

function getState() {
  return (
    shared(STATE_KEY) || {
      filePath: "",
      doc: { metadata: { id: "new-workflow", name: "Untitled Workflow" }, orchestration: "orchestrator", workspace: { dir: "", variables: [] }, steps: [] },
      selectedStepId: null,
      mode: "dry-run",
      runStatus: "idle",
      stepStatus: {},
      varValues: {},
      logs: [],
      revision: 0,
    }
  );
}

function setState(patch) {
  const prev = getState();
  const next = { ...prev, ...patch, revision: (prev.revision || 0) + 1 };
  setShared(STATE_KEY, next);
  return next;
}

export default class AgenticWorkflowBuilder extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.expanded = new Set();
    this.forkFilter = {};
    this.exportModalOpen = false;
    this.exportTab = "runtime";
    this.viewTab = "builder";
    this.showDiagnostics = false;
    this.installedAgents = [];
    this.detectedModels = [];
    this.detectedEfforts = [];
    this.defaultModel = "";
    this.runtimeProfiles = {};
    this.runtimeOrder = [];
    this.openDropdown = null;
    this.activeEdit = null; // { kind, listKey?, field?, stepId, idx }
    this.pendingDeleteIdx = null;
    this.lastSyncedSelectedStepId = null;
    this.builderScroll = ScrollHandle.new();
    this.yamlDirty = false;
    this.yamlError = "";

    const st = getState();
    const firstStep = (st.doc?.steps || [])[0];
    if (firstStep?.id) this.expanded.add(firstStep.id);

    this.yamlEditor = EditorState.new({
      language: "yaml",
      value: st.doc ? serializeYaml(st.doc) : "",
      font_size: 12,
      line_numbers: true,
      tab_size: 2,
    });
    this.yamlEditor.on("change", (_e, cx) => {
      if (this.viewTab === "yaml") {
        this.yamlDirty = true;
        this.yamlError = "";
        cx.notify();
      }
    });

    this.wfNameInput = InputState.new({ value: st.doc?.metadata?.name || "Untitled Workflow", placeholder: "Workflow title" });
    this.wfNameInput.on("change", (_e, cx) => {
      const val = this.wfNameInput.value();
      this.mutateDoc((doc) => {
        doc.metadata = doc.metadata || {};
        doc.metadata.name = val;
        doc.metadata.id = slugify(val).replace(/_/g, "-");
      }, cx);
    });

    this.varInput = InputState.new({ value: "", placeholder: "ticket_id or env=dev,prod" });
    this.varInput.on("submit", (_e, cx) => this.addVariable(cx));

    this.editingVarOptsName = null;
    this.varOptsInput = InputState.new({ value: "", placeholder: "dev, staging, prod" });
    this.varOptsInput.on("submit", (_e, cx) => this.saveVariableOptions(cx));
    this.workspaceLists = { assignees: [], variables: [], variableOptions: {}, sources: [] };

    this.assigneeInput = InputState.new({ value: "", placeholder: "Alice, QA" });
    this.assigneeInput.on("submit", (_e, cx) => this.addAssignee(cx));

    this.stepNameInput = InputState.new({ value: firstStep?.name || "", placeholder: "e.g. Architecture & Design" });
    this.stepNameInput.on("change", (_e, cx) => {
      const sid = getState().selectedStepId;
      if (!sid) return;
      const val = this.stepNameInput.value();
      this.mutateDoc((d) => {
        const s = (d.steps || []).find((x) => x.id === sid);
        if (s) s.name = val;
      }, cx);
    });

    this.stepCustomInput = InputState.new({ value: firstStep?.custom_instructions || "", placeholder: "Add extra rules, coding conventions, or domain constraints…" });
    this.stepCustomInput.on("change", (_e, cx) => {
      const sid = getState().selectedStepId;
      if (!sid) return;
      const val = this.stepCustomInput.value();
      this.mutateDoc((d) => {
        const s = (d.steps || []).find((x) => x.id === sid);
        if (s) s.custom_instructions = val;
      }, cx);
    });

    this.detailInput = InputState.new({ value: "", placeholder: "Type value…" });
    this.detailInput.on("change", (_e, cx) => {
      if (!this.activeEdit) return;
      const { kind, listKey, field, stepId, idx } = this.activeEdit;
      const val = this.detailInput.value();
      this.mutateDoc((d) => {
        const s = (d.steps || []).find((x) => x.id === stepId);
        if (!s) return;
        if (kind === "stem" && s[listKey]?.[idx]) {
          const item = s[listKey][idx];
          const parts = splitFilenameParts(item.name);
          if (val.includes(".") || val.includes("{")) {
            const reparsed = splitFilenameParts(val);
            item.name = joinFilenameParts(reparsed.stem, reparsed.varName || parts.varName, reparsed.ext || parts.ext);
          } else {
            item.name = joinFilenameParts(val, parts.varName, parts.ext);
          }
        } else if (kind === "ext" && s[listKey]?.[idx]) {
          const item = s[listKey][idx];
          const parts = splitFilenameParts(item.name);
          item.name = joinFilenameParts(parts.stem, parts.varName, val);
        } else if (kind === "gate" && s.verification?.[idx]) {
          const g = s.verification[idx];
          if (g.type === "deterministic") g.command = val;
          else if (g.type === "judge") g.rubric = val;
          else g.message = val;
        } else if (kind === "fe_field" && s.execution) {
          s.execution[field] = val;
        } else if (kind === "trig_field") {
          s.trigger = { ...(s.trigger || {}), [field]: val };
        } else if (kind === "uses") {
          s.uses = val;
        } else if (kind === "with_key") {
          const oldKey = field;
          const newKey = String(val ?? "").trim();
          if (s.with && typeof s.with === "object" && oldKey && newKey && oldKey !== newKey) {
            const next = {};
            for (const [k, v] of Object.entries(s.with)) {
              next[k === oldKey ? newKey : k] = v;
            }
            s.with = next;
            this.activeEdit.field = newKey;
          }
        } else if (kind === "with_val") {
          if (field) {
            s.with = { ...(s.with || {}), [field]: val };
          }
        } else if (kind === "step_bounds_max") {
          const trimmed = String(val ?? "").trim();
          const n = trimmed === "" ? 0 : Math.max(0, Math.floor(Number(trimmed)));
          if (Number.isFinite(n) && n > 0) {
            s.bounds = { ...(s.bounds || {}), max: n };
          } else if (s.bounds) {
            delete s.bounds.max;
            if (Object.keys(s.bounds).length === 0) delete s.bounds;
          }
        } else if (kind === "custom_exec") {
          s.executor = { ...(s.executor || {}), [field]: val };
        } else if (kind === "timeout_sec") {
          const trimmed = String(val ?? "").trim();
          const n = trimmed === "" ? 0 : Math.max(0, Math.floor(Number(trimmed)));
          if (Number.isFinite(n) && n > 0) {
            s.executor = { ...(s.executor || {}) };
            s.executor.budget = { ...(s.executor.budget || {}), timeoutSec: n };
          } else if (s.executor?.budget) {
            delete s.executor.budget.timeoutSec;
            if (Object.keys(s.executor.budget).length === 0) delete s.executor.budget;
          }
        } else if (kind === "pass_when") {
          const edges = getEdges(s.transitions?.on_pass);
          if (edges[idx]) edges[idx].when = val;
        } else if (kind === "fail_when") {
          const edges = getEdges(s.transitions?.on_fail);
          if (edges[idx]) edges[idx].when = val;
        }
      }, cx);
    });

    if (!checking()) {
      this.reloadEnvProfiles(cx);
    }
  }

  reloadEnvProfiles(cx) {
    cx.spawn(async (cx) => {
      try {
        let regRuntimes = {};
        try {
          const regRaw = await readTextFile(`${REPO_ROOT}/spec/runtime-profiles.json`);
          regRuntimes = JSON.parse(regRaw).runtimes || {};
        } catch (_) {}
        let envProf = {};
        try {
          const raw = await readTextFile(`${REPO_ROOT}/env-profile.json`);
          envProf = JSON.parse(raw);
        } catch (_) {}

        const merged = {};
        const allIds = [...new Set([...Object.keys(regRuntimes), ...Object.keys(envProf.runtimes || {})])];
        allIds.forEach((rtId) => {
          const base = regRuntimes[rtId] || {};
          const ov = envProf.runtimes?.[rtId] || {};
          merged[rtId] = {
            id: rtId,
            name: ov.name || base.name || rtId,
            shortName: ov.shortName || base.shortName || base.name || rtId,
            detected: Boolean(ov.detected),
            ready: ov.ready !== undefined ? Boolean(ov.ready) : Boolean(ov.detected),
            binary: ov.resolvedPath || ov.binary || null,
            version: ov.version || null,
            defaultModel: ov.defaultModel || base.defaultModel || "",
            defaultEffort: ov.defaultEffort || base.defaultEffort || "medium",
            models: [...new Set([...(ov.models || []), ...(ov.models?.length ? [] : base.models || [])])],
            agents: [...new Set([...(ov.agents || [])])],
            efforts: [...new Set((ov.efforts?.length ? ov.efforts : base.efforts || FALLBACK_EFFORTS).filter((e) => e && e !== "orchestrator" && e !== "auto"))],
          };
        });
        const order = allIds.sort((a, b) => {
          if (a === "portable" && b !== "portable") return 1;
          if (b === "portable" && a !== "portable") return -1;
          const da = merged[a]?.detected ? 0 : 1;
          const db = merged[b]?.detected ? 0 : 1;
          if (da !== db) return da - db;
          return allIds.indexOf(a) - allIds.indexOf(b);
        });

        this.runtimeProfiles = merged;
        this.runtimeOrder = order;
        const curSt = getState();
        const defaultId = curSt.selectedRuntime && merged[curSt.selectedRuntime]
          ? curSt.selectedRuntime
          : envProf.defaultRuntime && merged[envProf.defaultRuntime]
          ? envProf.defaultRuntime
          : order[0] || "portable";
        if (!curSt.selectedRuntime) setState({ selectedRuntime: defaultId });
        const active = merged[defaultId];
        if (active) {
          this.installedAgents = active.agents || [];
          this.detectedModels = active.models || [];
          this.detectedEfforts = active.efforts || FALLBACK_EFFORTS;
          this.defaultModel = active.defaultModel || active.models?.[0] || "";
        }
        if (envProf?.workspaceLists && typeof envProf.workspaceLists === "object") {
          this.workspaceLists = {
            assignees: normalizeAssignees(envProf.workspaceLists.assignees),
            variables: normalizeVariableNames(envProf.workspaceLists.variables),
            variableOptions: normalizeVariableOptions(envProf.workspaceLists.variableOptions),
            sources: Array.isArray(envProf.workspaceLists.sources) ? envProf.workspaceLists.sources : [],
          };
          setState({ workspaceLists: this.workspaceLists });
        }
        cx.notify();
        const scanDir = curSt.doc?.workspace?.dir || curSt.loadedFolder || "";
        if (scanDir) this.refreshProjectAgents(scanDir, cx);
      } catch (_) {}
    });
  }

  refreshProjectAgents(rawDir, cx) {
    if (checking()) return;
    const dir = String(rawDir || "").trim();
    if (!dir) return;
    const seq = (this.agentScanSeq = (this.agentScanSeq || 0) + 1);
    cx.spawn(async (cx) => {
      try {
        const res = await exec(NODE_BIN, [`${REPO_ROOT}/scripts/detect-env.mjs`, "--agents-only", "--project", dir]);
        if (seq !== this.agentScanSeq || res.code !== 0 || !res.stdout) return;
        const parsed = JSON.parse(res.stdout);
        const rtMap = parsed?.runtimes || {};
        let changed = false;
        Object.entries(rtMap).forEach(([rtId, info]) => {
          const prof = this.runtimeProfiles?.[rtId];
          if (!prof || !info) return;
          const nextAgents = [...new Set(Array.isArray(info.agents) ? info.agents : [])];
          if (JSON.stringify(prof.agents || []) !== JSON.stringify(nextAgents)) {
            prof.agents = nextAgents;
            changed = true;
          }
          if (Array.isArray(info.models) && info.models.length > 0) {
            const mergedModels = [...new Set([...(prof.models || []), ...info.models])];
            if (mergedModels.length !== (prof.models || []).length) {
              prof.models = mergedModels;
              changed = true;
            }
          }
        });
        if (parsed?.workspaceLists && typeof parsed.workspaceLists === "object") {
          const nextLists = {
            assignees: normalizeAssignees(parsed.workspaceLists.assignees),
            variables: normalizeVariableNames(parsed.workspaceLists.variables),
            variableOptions: normalizeVariableOptions(parsed.workspaceLists.variableOptions),
            sources: Array.isArray(parsed.workspaceLists.sources) ? parsed.workspaceLists.sources : [],
          };
          if (JSON.stringify(nextLists) !== JSON.stringify(this.workspaceLists || {})) {
            this.workspaceLists = nextLists;
            setState({ workspaceLists: nextLists });
            changed = true;
          }
        }
        if (changed) {
          const activeId = getState().selectedRuntime || this.runtimeOrder?.[0];
          const active = this.runtimeProfiles?.[activeId];
          if (active) {
            this.installedAgents = active.agents || [];
            this.detectedModels = active.models || [];
          }
          cx.notify();
        }
      } catch (_) {}
    });
  }

  selectStep(step, cx) {
    if (this.expanded.has(step.id)) this.expanded.delete(step.id);
    else this.expanded.add(step.id);
    this.activeEdit = null;
    this.openDropdown = null;
    this.lastSyncedSelectedStepId = step.id;
    setState({ selectedStepId: step.id, focusSource: "builder" });
    this.stepNameInput.set_value(step.name || step.id);
    this.stepCustomInput.set_value(step.custom_instructions || "");
    cx.notify();
  }

  startDetailEdit(kind, stepId, idx, currentVal, cx, { listKey = null, field = null } = {}) {
    this.openDropdown = null;
    this.activeEdit = { kind, listKey, field, stepId, idx };
    this.detailInput.set_value(currentVal || "");
    this.detailInput.focus();
    cx.notify();
  }

  syncAfterStepTriggers(doc) {
    const steps = Array.isArray(doc?.steps) ? doc.steps : [];
    const incoming = new Map();
    steps.forEach((s) => { if (s?.id) incoming.set(s.id, []); });
    steps.forEach((src) => {
      if (!src?.id) return;
      [...getEdges(src.transitions?.on_pass), ...getEdges(src.transitions?.on_fail)].forEach((edge) => {
        if (!edge) return;
        const targets = Array.isArray(edge.parallel) ? edge.parallel : edge.goto ? [edge.goto] : [];
        targets.forEach((tId) => {
          if (!tId || TERMINAL_STATES.has(tId) || tId === src.id) return;
          const list = incoming.get(tId);
          if (list && !list.includes(src.id)) list.push(src.id);
        });
      });
    });
    steps.forEach((step, idx) => {
      if (!step?.id) return;
      const sources = incoming.get(step.id) || [];
      if (step.trigger?.type === "after_step") {
        if (sources.length === 0 && idx === 0) {
          step.trigger = { type: "manual" };
        } else {
          step.trigger.from = sources;
          delete step.trigger.or_after_step;
        }
      } else if (step.trigger && typeof step.trigger === "object") {
        if (sources.length > 0) step.trigger.or_after_step = sources;
        else delete step.trigger.or_after_step;
      }
    });
  }

  mutateDoc(mutator, cx) {
    const st = getState();
    const doc = JSON.parse(JSON.stringify(st.doc || { metadata: { id: "workflow", name: "Workflow" }, workspace: { dir: "", variables: [] }, steps: [] }));
    mutator(doc);
    this.syncAfterStepTriggers(doc);
    (doc.steps || []).forEach((s) => {
      if (!s.uses) s.instructions = buildFullStepInstructions(s, doc);
      const hasRetryTarget = (doc.steps || []).some((src) =>
        getEdges(src?.transitions?.on_fail).some((fe) => fe?.goto === s.id)
      );
      if (hasRetryTarget) s.retry_instruction = getDefaultRetryAppendix(s, doc);
      else delete s.retry_instruction;
    });
    setState({ doc });
    cx.notify();
  }

  async scanFolderIntoState(folderPath) {
    try {
      const res = await exec(NODE_BIN, [`${REPO_ROOT}/scripts/yaml-json.mjs`, "scan", folderPath]);
      if (res.code === 0 && res.stdout) {
        const parsed = JSON.parse(res.stdout);
        return { folder: parsed.folder || folderPath, files: Array.isArray(parsed.files) ? parsed.files : [] };
      }
    } catch (_) {}
    return { folder: folderPath, files: [] };
  }

  async openWorkflowByPath(fp, cx, folderOverride = null) {
    if (!fp) return;
    const res = await exec(NODE_BIN, [`${REPO_ROOT}/scripts/yaml-json.mjs`, "parse", fp]);
    if (res.code !== 0 || !res.stdout) {
      notify({ title: "Open failed", body: res.stderr || "Could not parse YAML." });
      return;
    }
    try {
      const parsed = JSON.parse(res.stdout);
      const first = (parsed.steps || [])[0];
      this.wfNameInput.set_value(parsed.metadata?.name || "Workflow");
      this.stepNameInput.set_value(first?.name || "");
      this.stepCustomInput.set_value(first?.custom_instructions || "");
      this.syncYamlEditorFromDoc(parsed);
      this.expanded = new Set(first?.id ? [first.id] : []);
      this.activeEdit = null;
      this.openDropdown = null;
      const parentDir = fp.slice(0, fp.lastIndexOf("/"));
      const scanned = folderOverride || (parentDir ? await this.scanFolderIntoState(parentDir) : null);
      setState({
        filePath: fp,
        loadedFolder: scanned ? scanned.folder : parentDir,
        folderFiles: scanned ? scanned.files : [],
        doc: parsed,
        selectedStepId: first?.id || null,
        stepStatus: {},
        runStatus: "idle",
        logs: [],
      });
      cx.notify();
      this.refreshProjectAgents(parsed?.workspace?.dir || (scanned ? scanned.folder : parentDir), cx);
    } catch (err) {
      notify({ title: "Open failed", body: String(err) });
    }
  }

  async importYaml(cx) {
    if (checking()) return;
    const picked = await pickFiles({ prompt: "Import AgenticWorkflow YAML", multiple: false });
    const fp = Array.isArray(picked) ? picked[0] : null;
    if (!fp) return;
    await this.openWorkflowByPath(fp, cx);
  }

  async loadFolder(cx) {
    if (checking()) return;
    const folder = await pickFolder({ prompt: "Load workflow folder (or project with .agenticWorkflows)" });
    if (!folder) return;
    const scanned = await this.scanFolderIntoState(folder);
    if (scanned.files.length === 0) {
      setState({ loadedFolder: scanned.folder, folderFiles: [] });
      this.refreshProjectAgents(folder, cx);
      notify({ title: "AgenticWorkflow", body: `No .yaml workflows found in ${scanned.folder}` });
      cx.notify();
      return;
    }
    await this.openWorkflowByPath(scanned.files[0].path, cx, scanned);
  }

  newBlankWorkflow(cx) {
    const doc = createBlankWorkflow(SPEC_VERSION, this.workspaceLists);
    doc.steps[0].instructions = buildFullStepInstructions(doc.steps[0], doc);
    this.expanded = new Set(["step_1"]);
    this.activeEdit = null;
    this.openDropdown = null;
    this.wfNameInput.set_value("Untitled Workflow");
    this.stepNameInput.set_value("Step 1");
    this.stepCustomInput.set_value("");
    this.syncYamlEditorFromDoc(doc);
    setState({ filePath: "", doc, selectedStepId: "step_1", stepStatus: {}, runStatus: "idle", logs: [] });
    cx.notify();
  }

  addVariable(cx) {
    const raw = String(this.varInput.value() || "").trim();
    if (!raw) return;
    const kv = raw.match(/^([a-zA-Z0-9_{}]+)\s*[:=]\s*(.+)$/);
    const v = normalizeVariableNames([kv ? kv[1] : raw])[0];
    if (!v) return;
    const inlineOpts = kv ? normalizeAssignees(kv[2]) : [];
    this.mutateDoc((doc) => {
      doc.workspace = doc.workspace || { dir: "", variables: [] };
      doc.workspace.variables = doc.workspace.variables || [];
      if (!doc.workspace.variables.includes(v)) doc.workspace.variables.push(v);
      if (inlineOpts.length > 0) {
        const nextMap = normalizeVariableOptions(doc.workspace.variableOptions);
        nextMap[v] = normalizeAssignees([...(nextMap[v] || []), ...inlineOpts]);
        doc.workspace.variableOptions = nextMap;
      }
    }, cx);
    this.varInput.set_value("");
    cx.notify();
  }

  openVariableOptionsEditor(v, doc, cx) {
    if (this.editingVarOptsName === v) {
      this.editingVarOptsName = null;
      cx.notify();
      return;
    }
    this.editingVarOptsName = v;
    const opts = normalizeVariableOptions(doc.workspace?.variableOptions)[v] || [];
    this.varOptsInput.set_value(opts.join(", "));
    cx.notify();
  }

  saveVariableOptions(cx) {
    const targetVar = this.editingVarOptsName;
    if (!targetVar) return;
    const parsed = normalizeAssignees(this.varOptsInput.value());
    this.mutateDoc((doc) => {
      doc.workspace = doc.workspace || { dir: "" };
      const nextMap = normalizeVariableOptions(doc.workspace.variableOptions);
      if (parsed.length > 0) nextMap[targetVar] = parsed;
      else delete nextMap[targetVar];
      if (Object.keys(nextMap).length > 0) doc.workspace.variableOptions = nextMap;
      else delete doc.workspace.variableOptions;
    }, cx);
    this.editingVarOptsName = null;
    cx.notify();
  }

  removeVariable(v, cx) {
    if (this.editingVarOptsName === v) this.editingVarOptsName = null;
    this.mutateDoc((doc) => {
      if (doc.workspace?.variables) doc.workspace.variables = doc.workspace.variables.filter((x) => x !== v);
      if (doc.workspace?.variableOptions?.[v]) {
        delete doc.workspace.variableOptions[v];
        if (Object.keys(doc.workspace.variableOptions).length === 0) delete doc.workspace.variableOptions;
      }
    }, cx);
  }

  addAssignee(cx) {
    const incoming = normalizeAssignees(this.assigneeInput.value());
    if (incoming.length === 0) return;
    this.mutateDoc((doc) => {
      doc.workspace = doc.workspace || { dir: "" };
      const existing = getWorkflowAssignees(doc);
      doc.workspace.assignees = normalizeAssignees([...existing, ...incoming]);
    }, cx);
    this.assigneeInput.set_value("");
    cx.notify();
  }

  removeAssignee(member, cx) {
    this.mutateDoc((doc) => {
      if (doc.workspace?.assignees) {
        doc.workspace.assignees = doc.workspace.assignees.filter((x) => x !== member);
        if (doc.workspace.assignees.length === 0) delete doc.workspace.assignees;
      }
    }, cx);
  }

  async browseWorkingDir(cx) {
    if (checking()) return;
    const folder = await pickFolder({ prompt: "Select workflow working directory" });
    if (!folder) return;
    this.mutateDoc((doc) => {
      doc.workspace = doc.workspace || { dir: "", variables: [] };
      doc.workspace.dir = folder;
    }, cx);
    this.refreshProjectAgents(folder, cx);
  }

  async browseArtifactDir(stepIdx, listKey, itemIdx, cx) {
    if (checking()) return;
    const folder = await pickFolder({ prompt: "Select folder for this file" });
    if (!folder) return;
    this.mutateDoc((doc) => {
      const item = doc.steps?.[stepIdx]?.[listKey]?.[itemIdx];
      if (item) item.dir = folder;
    }, cx);
  }

  setOrchestration(mode, cx) {
    this.mutateDoc((doc) => {
      doc.orchestration = mode;
      if (mode === "dashboard") {
        const fallbackAgent = this.installedAgents?.[0] || "";
        const fallbackModel = this.defaultModel || this.detectedModels?.[0] || "";
        (doc.steps || []).forEach((s) => {
          if (s.executor) {
            if (s.executor.agent === "orchestrator") s.executor.agent = fallbackAgent;
            if (s.executor.model === "orchestrator") s.executor.model = fallbackModel;
            if (s.executor.effort === "orchestrator") s.executor.effort = "medium";
          }
          if (Array.isArray(s.verification)) s.verification = s.verification.filter((v) => v.type !== "judge");
        });
      }
    }, cx);
  }

  insertStepAt(insertIdx, cx) {
    this.mutateDoc((doc) => {
      doc.steps = doc.steps || [];
      const steps = doc.steps;
      const existingIds = new Set(steps.map((s) => s?.id).filter(Boolean));
      let n = steps.length + 1;
      let newId = `step_${n}`;
      while (existingIds.has(newId)) { n += 1; newId = `step_${n}`; }

      const isDash = doc.orchestration === "dashboard";
      const prevStep = insertIdx > 0 ? steps[insertIdx - 1] : null;
      const nextStep = insertIdx < steps.length ? steps[insertIdx] : null;

      const prevPassEdges = prevStep ? getEdges(prevStep.transitions?.on_pass) : [];
      const prevIsParallel = prevPassEdges.some((e) => e && Array.isArray(e.parallel) && e.parallel.length > 0);
      const prevDirectToNext = Boolean(prevStep && nextStep && !prevIsParallel && prevPassEdges.some((e) => e && e.goto === nextStep.id));

      const allDirectParentsOfNext = nextStep
        ? steps.filter((s) => {
            if (!s?.id || s.id === nextStep.id) return false;
            const pEdges = getEdges(s.transitions?.on_pass);
            return !pEdges.some((e) => e && Array.isArray(e.parallel) && e.parallel.length > 0) && pEdges.some((e) => e && e.goto === nextStep.id);
          })
        : [];

      const isJoinInsert = Boolean(nextStep && allDirectParentsOfNext.length >= 2);
      const spliceParents = isJoinInsert
        ? allDirectParentsOfNext
        : prevDirectToNext
        ? [prevStep]
        : allDirectParentsOfNext.length === 1
        ? [allDirectParentsOfNext[0]]
        : [];

      const isPrependAtStart = !prevStep && Boolean(nextStep);
      const isAppendAtEnd = Boolean(prevStep) && !nextStep && !prevIsParallel;
      const shouldSplice = spliceParents.length > 0 || isPrependAtStart || isAppendAtEnd;
      const effectiveParents = spliceParents.length > 0 ? spliceParents : isAppendAtEnd ? [prevStep] : [];

      const nextTarget =
        spliceParents.length > 0 && nextStep
          ? nextStep.id
          : isPrependAtStart
          ? nextStep.id
          : "END";

      const newTrigger =
        shouldSplice && effectiveParents.length > 0
          ? {
              type: "after_step",
              from: effectiveParents.map((p) => p.id),
              ...(isJoinInsert && nextStep?.trigger?.join ? { join: nextStep.trigger.join } : {}),
            }
          : { type: "manual" };

      const newStep = {
        id: newId,
        name: "New Step",
        trigger: newTrigger,
        inputs: [],
        executor: {
          agent: isDash ? (this.installedAgents?.[0] || "") : "orchestrator",
          model: isDash ? (this.defaultModel || this.detectedModels?.[0] || "") : "orchestrator",
          effort: "medium",
        },
        verification: [],
        outputs: [],
        transitions: { on_pass: { goto: nextTarget } },
        custom_instructions: "",
        instructions: "",
      };

      if (shouldSplice && effectiveParents.length > 0) {
        effectiveParents.forEach((parent) => {
          if (!parent.transitions) parent.transitions = {};
          if (!parent.transitions.on_pass) {
            parent.transitions.on_pass = { goto: newId };
          } else if (Array.isArray(parent.transitions.on_pass)) {
            const matching = nextStep
              ? parent.transitions.on_pass.find((b) => b && b.goto === nextStep.id)
              : parent.transitions.on_pass.find((b) => b && b.default) || parent.transitions.on_pass[parent.transitions.on_pass.length - 1];
            if (matching) matching.goto = newId;
          } else {
            parent.transitions.on_pass.goto = newId;
          }
        });
      }

      if (shouldSplice && nextStep && (spliceParents.length > 0 || isPrependAtStart)) {
        if (isJoinInsert && nextStep.trigger) delete nextStep.trigger.join;
        if (!nextStep.trigger || nextStep.trigger.type === "manual") {
          nextStep.trigger = { type: "after_step", from: [newId] };
        } else if (nextStep.trigger.type === "after_step") {
          const parentIdSet = new Set(effectiveParents.map((p) => p.id));
          const remaining = (Array.isArray(nextStep.trigger.from) ? nextStep.trigger.from : []).filter((id) => !parentIdSet.has(id));
          nextStep.trigger.from = [newId, ...remaining];
        }
      }

      steps.splice(insertIdx, 0, newStep);
      this.expanded.add(newId);
      this.stepNameInput.set_value("New Step");
      this.stepCustomInput.set_value("");
      setState({ selectedStepId: newId });
    }, cx);
  }

  moveStep(idx, delta, cx) {
    this.mutateDoc((doc) => {
      const target = idx + delta;
      if (target < 0 || target >= doc.steps.length) return;
      const [item] = doc.steps.splice(idx, 1);
      doc.steps.splice(target, 0, item);
    }, cx);
  }

  deleteStep(idx, cx) {
    this.mutateDoc((doc) => {
      const steps = doc.steps || [];
      if (steps.length <= 1 || idx < 0 || idx >= steps.length) return;
      const removed = steps[idx];
      const removedPassEdges = getEdges(removed.transitions?.on_pass);
      const fallbackTarget =
        removedPassEdges.find((e) => e && e.default && e.goto)?.goto ||
        removedPassEdges.find((e) => e && e.goto && e.goto !== removed.id)?.goto ||
        "END";

      steps.splice(idx, 1);
      this.expanded.delete(removed.id);

      // Preserve join mode onto fallbackTarget if removed step was a Join node
      if (removed.trigger?.join && !TERMINAL_STATES.has(fallbackTarget)) {
        const fb = steps.find((s) => s?.id === fallbackTarget);
        if (fb && fb.trigger?.type === "after_step" && !fb.trigger.join) fb.trigger.join = removed.trigger.join;
      }

      // Clean & re-bridge all references across remaining steps
      steps.forEach((s) => {
        if (!s) return;
        if (Array.isArray(s.trigger?.from)) s.trigger.from = s.trigger.from.filter((id) => id !== removed.id);
        if (Array.isArray(s.trigger?.or_after_step)) s.trigger.or_after_step = s.trigger.or_after_step.filter((id) => id !== removed.id);
        if (s.transitions?.on_pass) {
          const fixPass = (e) => {
            if (!e) return e;
            if (Array.isArray(e.parallel)) {
              e.parallel = e.parallel.map((id) => (id === removed.id ? (TERMINAL_STATES.has(fallbackTarget) ? null : fallbackTarget) : id)).filter(Boolean);
              if (e.parallel.length === 1) { e.goto = e.parallel[0]; delete e.parallel; }
              else if (e.parallel.length === 0) { e.goto = "END"; delete e.parallel; }
            } else if (e.goto === removed.id) {
              e.goto = fallbackTarget;
            }
            return e;
          };
          if (Array.isArray(s.transitions.on_pass)) s.transitions.on_pass = s.transitions.on_pass.map(fixPass);
          else s.transitions.on_pass = fixPass(s.transitions.on_pass);
        }
        if (s.transitions?.on_fail) {
          const kept = getEdges(s.transitions.on_fail).filter((e) => e && e.goto !== removed.id);
          if (kept.length === 0) delete s.transitions.on_fail;
          else s.transitions.on_fail = kept.length === 1 ? kept[0] : kept;
        }
      });
    }, cx);
  }

  addInput(idx, cx) {
    this.mutateDoc((doc) => {
      const s = doc.steps[idx];
      if (!s) return;
      s.inputs = s.inputs || [];
      s.inputs.push({ name: "", required: true });
    }, cx);
  }

  addOutput(idx, mode, fileName, cx) {
    this.mutateDoc((doc) => {
      const s = doc.steps[idx];
      if (!s) return;
      s.outputs = s.outputs || [];
      if (mode === "update" && fileName) {
        s.outputs.push({ name: fileName, mode: "update" });
      } else {
        s.outputs.push({ name: "" });
      }
    }, cx);
  }

  addGate(idx, type, cx) {
    this.mutateDoc((doc) => {
      const s = doc.steps[idx];
      if (!s) return;
      s.verification = s.verification || [];
      const n = s.verification.length + 1;
      if (type === "deterministic") s.verification.push({ id: `${s.id}_check_${n}`, type: "deterministic", command: "", expectExitCode: 0 });
      else if (type === "judge") s.verification.push({ id: `${s.id}_review_${n}`, type: "judge", rubric: "" });
      else s.verification.push({ id: `${s.id}_approval_${n}`, type: "human", message: "" });
    }, cx);
  }

  addFailLoop(idx, cx) {
    this.mutateDoc((doc) => {
      const s = doc.steps[idx];
      if (!s) return;
      const cur = getEdges(s.transitions?.on_fail);
      const target = idx > 0 ? doc.steps[idx - 1].id : s.id;
      const newEdge = {
        id: `${s.id}_to_${target}_loop_${cur.length + 1}`,
        goto: target,
        bounds: { max: 2 },
        onExhausted: { goto: "HUMAN_ESCALATION" },
      };
      cur.push(newEdge);
      s.transitions = { ...(s.transitions || {}), on_fail: cur.length === 1 ? cur[0] : cur };
      const tStep = doc.steps.find((x) => x.id === target);
      if (tStep && !tStep.retry_instruction) tStep.retry_instruction = RETRY_LINE;
    }, cx);
  }

  addConditionalBranch(idx, cx) {
    this.mutateDoc((doc) => {
      const s = doc.steps[idx];
      if (!s) return;
      const forwardId = doc.steps[idx + 1]?.id || "END";
      const edges = getEdges(s.transitions?.on_pass);
      const conds = edges.filter((e) => e.when);
      const defEdge = edges.find((e) => e.default || !e.when) || { goto: forwardId };
      conds.push({ when: "condition == true", goto: forwardId });
      s.transitions = { ...(s.transitions || {}), on_pass: [...conds, { default: true, ...(defEdge.parallel ? { parallel: defEdge.parallel } : { goto: defEdge.goto || "END" }) }] };
    }, cx);
  }

  syncYamlEditorFromDoc(doc) {
    if (!this.yamlEditor || !doc) return;
    this.yamlEditor.set_value(serializeYaml(doc));
    this.yamlDirty = false;
    this.yamlError = "";
  }

  async applyYamlEdits(cx) {
    if (checking() || !this.yamlEditor) return true;
    const rawText = this.yamlEditor.value();
    try {
      const res = await exec(NODE_BIN, [`${REPO_ROOT}/scripts/yaml-json.mjs`, "parse-text", rawText]);
      if (res.code !== 0) {
        this.yamlError = (res.stderr || "Invalid YAML syntax.").trim();
        cx.notify();
        return false;
      }
      const parsed = JSON.parse(res.stdout);
      if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.steps)) {
        this.yamlError = "YAML must contain a top-level 'steps' list.";
        cx.notify();
        return false;
      }
      const prevSel = getState().selectedStepId;
      const keepSel = parsed.steps.some((s) => s?.id === prevSel) ? prevSel : parsed.steps[0]?.id || null;
      setState({ doc: parsed, selectedStepId: keepSel });
      this.wfNameInput.set_value(parsed.metadata?.name || "Untitled Workflow");
      const selStep = parsed.steps.find((s) => s?.id === keepSel) || parsed.steps[0];
      this.stepNameInput.set_value(selStep?.name || "");
      this.stepCustomInput.set_value(selStep?.custom_instructions || "");
      this.yamlDirty = false;
      this.yamlError = "";
      cx.notify();
      return true;
    } catch (err) {
      this.yamlError = String(err);
      cx.notify();
      return false;
    }
  }

  async saveYaml(cx) {
    if (checking()) return;
    if (this.viewTab === "yaml" && this.yamlDirty) {
      const ok = await this.applyYamlEdits(cx);
      if (!ok) {
        notify({ title: "Invalid YAML", body: this.yamlError || "Fix YAML syntax before saving." });
        return;
      }
    }
    const st = getState();
    const doc = st.doc;
    if (!doc) return;
    let targetPath = st.filePath || "";
    if (!targetPath) {
      // If Working dir is configured, save into <workingDir>/.agenticWorkflows; otherwise ask user for a folder and save into <picked>/.agenticWorkflows
      let baseDir = String(doc.workspace?.dir || "").trim();
      if (!baseDir) {
        const picked = await pickFolder({ prompt: "Select folder to save workflow into .agenticWorkflows" });
        if (!picked) return;
        baseDir = picked;
      }
      baseDir = baseDir.replace(/\/+$/, "");
      const saveDir = baseDir.endsWith("/.agenticWorkflows") ? baseDir : `${baseDir}/.agenticWorkflows`;
      const slug = slugify(doc.metadata?.id || doc.metadata?.name || "workflow").replace(/_/g, "-");
      targetPath = `${saveDir}/${slug}.yaml`;
    }
    try {
      const yamlText = serializeYaml(doc);
      const res = await exec(NODE_BIN, [`${REPO_ROOT}/scripts/yaml-json.mjs`, "write", targetPath, yamlText]);
      if (res.code !== 0) {
        notify({ title: "Save failed", body: res.stderr || "Could not write YAML file." });
        return;
      }
      const parentDir = targetPath.slice(0, targetPath.lastIndexOf("/"));
      const scanned = await this.scanFolderIntoState(parentDir);
      setState({ filePath: targetPath, loadedFolder: scanned.folder, folderFiles: scanned.files });
      notify({ title: "AgenticWorkflow Builder", body: `Saved ${targetPath}` });
    } catch (err) {
      notify({ title: "Save failed", body: String(err) });
    }
    cx.notify();
  }

  pill(id, label, active, onClick, accent = false) {
    return div().id(id).px(7).py(3).rounded(6).text_size(10.5).cursor_pointer().flex_none()
      .bg(active ? (accent ? "#3b82f633" : "#2c313d") : "#1d2027")
      .text_color(active ? (accent ? "#93c5fd" : "#f3f4f6") : "#848c99")
      .hover((s) => s.bg("#242832"))
      .on_click(onClick)
      .child(label);
  }

  dropdown(ddId, currentVal, options, onSelect, { placeholder = "Select…", minW = 100, disabled = false, fullWidth = false, anchor = "top_left" } = {}) {
    const isOpen = !disabled && this.openDropdown === ddId;
    const matched = options.find((o) => o.value === currentVal);
    const display = matched ? matched.label : currentVal || placeholder;

    const trigger = h_flex().id(`dd-btn-${ddId}`).min_w(minW).when(fullWidth, (el) => el.w_full())
      .px(8).py(5).rounded(6).items_center().justify_between().gap(6).text_size(11)
      .bg(disabled ? "#121418" : "#1d2027")
      .border_1().border_color(isOpen ? "#3b82f6" : "#2d323e")
      .text_color(disabled ? "#64748b" : matched || currentVal ? "#f3f4f6" : "#64748b")
      .when(!disabled, (el) =>
        el.cursor_pointer().hover((s) => s.bg("#242832")).on_click((_, cx) => {
          this.openDropdown = isOpen ? null : ddId;
          cx.notify();
        })
      )
      .child(div().truncate().child(display))
      .child(div().text_size(9.5).text_color("#848c99").flex_none().child(isOpen ? "▴" : "▾"));

    const optionEls = options.map((opt, i) => {
      const isActive = opt.value === currentVal;
      const isOptDisabled = Boolean(opt.disabled);
      return h_flex().id(`dd-opt-${ddId}-${i}`).px(8).py(5).rounded(5).items_center().justify_between().gap(6).text_size(10.5).flex_none()
        .bg(isActive ? "#3b82f62e" : "#181b22")
        .text_color(isOptDisabled ? "#4b5563" : isActive ? "#93c5fd" : "#d1d5db")
        .when(!isOptDisabled, (el) =>
          el.cursor_pointer().hover((s) => s.bg("#252a36")).on_click((_, cx) => {
            this.openDropdown = null;
            onSelect(opt.value, cx);
          })
        )
        .child(div().truncate().child(opt.label))
        .when(isActive && !isOptDisabled, (r) => r.child(div().text_size(10).text_color("#60a5fa").child("✓")));
    });

    const maxVisibleH = 260;
    const needsScroll = options.length > 9;
    const scrollId = `dd-scroll-${ddId}`;
    const listBody = needsScroll
      ? div().relative().w_full().h(maxVisibleH)
          .child(v_flex().id(scrollId).size_full().overflow_y_scroll().gap(1).pr(8).children(optionEls))
          .child(Scrollbar.vertical(scrollId).absolute().inset_0())
      : v_flex().id(scrollId).w_full().gap(1).children(optionEls);

    const menu = div().id(`dd-menu-${ddId}`)
      .min_w(Math.max(minW, 180)).max_w(360)
      .mt(4).rounded(8).bg("#181b22").border_1().border_color("#3b82f688").p(4).shadow_lg()
      .on_mouse_down_out((_, cx) => {
        if (this.openDropdown === ddId) {
          this.openDropdown = null;
          cx.notify();
        }
      })
      .child(listBody);

    return Popup.new(`dd-pop-${ddId}`, trigger)
      .anchor(anchor)
      .when(fullWidth, (el) => el.w_full())
      .when(isOpen, (el) => el.content(menu));
  }

  inlineField(id, kind, stepId, idx, value, placeholder, opts = {}) {
    const isEd =
      this.activeEdit?.kind === kind &&
      this.activeEdit.stepId === stepId &&
      this.activeEdit.idx === idx &&
      (opts.field ? this.activeEdit.field === opts.field : true);
    return isEd
      ? div().w_full().bg("#1d2027").border_1().border_color("#3b82f6").rounded(6).px(7).py(4).child(Input.new(this.detailInput))
      : div().id(id).w_full().px(8).py(5).rounded(6).bg("#1d2027").border_1().border_color("#2d323e").text_size(11)
          .text_color(value ? "#f3f4f6" : "#64748b").cursor_pointer().hover((s) => s.bg("#242832"))
          .on_click((_, cx) => this.startDetailEdit(kind, stepId, idx, value, cx, opts))
          .child(value || placeholder);
  }

  renderThreePartFilename(stepId, stepIdx, listKey, itemIdx, item, vars, locked = false) {
    const parts = splitFilenameParts(item.name);
    const editingStem = !locked && this.activeEdit?.kind === "stem" && this.activeEdit.listKey === listKey && this.activeEdit.stepId === stepId && this.activeEdit.idx === itemIdx;
    const editingExt = !locked && this.activeEdit?.kind === "ext" && this.activeEdit.listKey === listKey && this.activeEdit.stepId === stepId && this.activeEdit.idx === itemIdx;
    const missingExt = Boolean(parts.stem || parts.varName) && !parts.ext;
    const varOptions = [{ value: "", label: "—" }, ...vars.map((v) => ({ value: v, label: `{${v}}` }))];

    return h_flex().gap(5).items_start().w_full()
      .child(
        editingStem
          ? div().flex_1().min_w(90).bg("#1d2027").border_1().border_color("#3b82f6").rounded(6).px(6).py(3).child(Input.new(this.detailInput))
          : div().id(`stem-${listKey}-${stepId}-${itemIdx}`).flex_1().min_w(90).px(7).py(5).rounded(6).text_size(11)
              .bg(locked ? "#121418" : "#1d2027").border_1().border_color("#2d323e")
              .text_color(locked ? "#848c99" : parts.stem ? "#f3f4f6" : "#64748b")
              .when(!locked, (el) => el.cursor_pointer().hover((s) => s.bg("#242832")).on_click((_, cx) => this.startDetailEdit("stem", stepId, itemIdx, parts.stem, cx, { listKey })))
              .child(parts.stem || "filename…")
      )
      .child(div().pt(5).text_size(11).text_color("#64748b").flex_none().child("+"))
      .child(
        this.dropdown(
          `var-${listKey}-${stepId}-${itemIdx}`,
          parts.varName,
          varOptions,
          (chosenVar, cx) => {
            this.mutateDoc((d) => {
              const target = d.steps[stepIdx][listKey][itemIdx];
              const p = splitFilenameParts(target.name);
              target.name = joinFilenameParts(p.stem, chosenVar, p.ext);
            }, cx);
          },
          { placeholder: "—", minW: 86, disabled: locked }
        )
      )
      .child(
        editingExt
          ? div().w(68).bg("#1d2027").border_1().border_color("#3b82f6").rounded(6).px(6).py(3).child(Input.new(this.detailInput))
          : div().id(`ext-${listKey}-${stepId}-${itemIdx}`).w(68).px(7).py(5).rounded(6).text_size(11)
              .bg(locked ? "#121418" : "#1d2027")
              .border_1().border_color(missingExt ? "#f87171" : "#2d323e")
              .text_color(locked ? "#848c99" : parts.ext ? "#93c5fd" : missingExt ? "#fca5a5" : "#64748b")
              .when(!locked, (el) => el.cursor_pointer().hover((s) => s.bg("#242832")).on_click((_, cx) => this.startDetailEdit("ext", stepId, itemIdx, parts.ext, cx, { listKey })))
              .child(parts.ext || ".ext")
      );
  }

  sectionLabel(text) {
    return div().text_size(11.5).text_color("#f3f4f6").child(text);
  }

  subLabel(text) {
    return div().text_size(10.5).text_color("#848c99").child(text);
  }

  render(cx) {
    const t = theme();
    const st = getState();
    const doc = st.doc || { metadata: { id: "workflow", name: "Workflow" }, orchestration: "orchestrator", workspace: { dir: "", variables: [] }, steps: [] };
    const steps = doc.steps || [];

    // Sync Builder inputs & YAML editor ONLY when Canvas opens a different file path (never while typing Workflow Name!)
    const curFileKey = st.filePath || "";
    if (this.lastSyncedFileKey === undefined) {
      this.lastSyncedFileKey = curFileKey;
    } else if (curFileKey !== this.lastSyncedFileKey) {
      this.lastSyncedFileKey = curFileKey;
      const sel = steps.find((s) => s?.id === st.selectedStepId) || steps[0];
      this.wfNameInput.set_value(doc.metadata?.name || "Untitled Workflow");
      this.stepNameInput.set_value(sel?.name || "");
      this.stepCustomInput.set_value(sel?.custom_instructions || "");
      this.syncYamlEditorFromDoc(doc);
    }

    // Sync selection from Canvas clicks: auto-expand, focus, AND scroll Builder right to the top of the clicked step!
    if (st.selectedStepId && st.focusSource === "canvas" && st.selectedStepId !== this.lastSyncedSelectedStepId) {
      const targetIdx = steps.findIndex((s) => s?.id === st.selectedStepId);
      const targetStep = targetIdx >= 0 ? steps[targetIdx] : null;
      if (targetStep) {
        this.lastSyncedSelectedStepId = targetStep.id;
        this.expanded = new Set([targetStep.id]);
        this.activeEdit = null;
        this.openDropdown = null;
        this.stepNameInput.set_value(targetStep.name || targetStep.id);
        this.stepCustomInput.set_value(targetStep.custom_instructions || "");
        // Direct children of b-steps-scroll: [0]=Settings, [1]=Add First Step, [2 + targetIdx*2]=cardRow of targetStep
        try {
          this.builderScroll.scroll_to_item(2 + targetIdx * 2);
        } catch (_) {}
      }
    }
    const activeRuntimeId = st.selectedRuntime || this.runtimeOrder?.[0] || "portable";
    const activeProfile = this.runtimeProfiles?.[activeRuntimeId] || null;
    const providerOpts = (this.runtimeOrder || []).map((id) => {
      const p = this.runtimeProfiles[id];
      return { value: id, label: `${p.shortName}${p.detected ? " · host" : ""}` };
    });

    const isDash = doc.orchestration === "dashboard";
    const activeAgents = activeProfile ? activeProfile.agents || [] : this.installedAgents || [];
    const agentsList = [...new Set([...(isDash ? BASE_DASH_AGENTS : BASE_ORCH_AGENTS), ...activeAgents])];
    const baseDetectedModels = activeProfile ? activeProfile.models || [] : this.detectedModels || [];
    const modelsList = isDash ? [...baseDetectedModels] : ["orchestrator", ...baseDetectedModels];
    const baseDetectedEfforts = activeProfile?.efforts?.length ? activeProfile.efforts : this.detectedEfforts?.length ? this.detectedEfforts : FALLBACK_EFFORTS;
    const effortsList = isDash ? [...baseDetectedEfforts] : ["orchestrator", ...baseDetectedEfforts];
    const issues = validateDoc(doc);
    const vars = doc.workspace?.variables || [];

    // Compute incoming transitions map & parallel peers map (exact match with Web Studio)
    const incomingMap = new Map();
    const parallelPeersMap = new Map();
    steps.forEach((s) => {
      incomingMap.set(s.id, []);
      parallelPeersMap.set(s.id, new Set());
    });
    steps.forEach((s) => {
      getEdges(s.transitions?.on_pass).forEach((e) => {
        if (Array.isArray(e?.parallel) && e.parallel.length >= 2) {
          e.parallel.forEach((tid) => {
            if (incomingMap.has(tid)) incomingMap.get(tid).push({ stepName: s.name || s.id, kind: "pass" });
            e.parallel.forEach((peer) => {
              if (peer !== tid && parallelPeersMap.has(tid)) parallelPeersMap.get(tid).add(peer);
            });
          });
        } else if (e?.goto && incomingMap.has(e.goto)) {
          incomingMap.get(e.goto).push({ stepName: s.name || s.id, kind: "pass" });
        }
      });
      getEdges(s.transitions?.on_fail).forEach((e) => {
        if (e?.goto && incomingMap.has(e.goto)) {
          incomingMap.get(e.goto).push({ stepName: s.name || s.id, kind: "fail" });
        }
      });
    });

    return v_flex().id("awf-builder-root").relative().size_full().bg("#0c0d10").text_color("#f3f4f6").track_focus(this.handle)
      // Top Toolbar (Left: Builder/YAML, +New, Load Folder, Import, count, Valid | Right: Provider, Collapse all, Save, Canvas)
      .child(
        h_flex().min_h(42).px(10).py(5).gap(6).items_center().justify_between().flex_wrap().bg("#121418").border_b_1().border_color(t.border).flex_none()
          .child(
            h_flex().items_center().gap(5).flex_wrap()
              .child(
                h_flex().rounded(7).bg("#1d2027").p(2).gap(2).text_size(10.5)
                  .child(this.pill("tab-b", "Builder", this.viewTab === "builder", (_, cx) => {
                    if (this.viewTab === "yaml" && this.yamlDirty) {
                      cx.spawn(async (cx) => {
                        const ok = await this.applyYamlEdits(cx);
                        if (ok) {
                          this.viewTab = "builder";
                          cx.notify();
                        }
                      });
                    } else {
                      this.viewTab = "builder";
                      cx.notify();
                    }
                  }))
                  .child(this.pill("tab-y", "YAML", this.viewTab === "yaml", (_, cx) => {
                    if (this.viewTab !== "yaml") {
                      this.syncYamlEditorFromDoc(doc);
                      this.viewTab = "yaml";
                      cx.notify();
                    }
                  }))
              )
              .child(this.pill("b-new", "+ New", false, (_, cx) => this.newBlankWorkflow(cx)))
              .child(this.pill("b-folder", "Load Folder…", false, (_, cx) => cx.spawn((cx) => this.loadFolder(cx))))
              .child(this.pill("b-import", "Import…", false, (_, cx) => cx.spawn((cx) => this.importYaml(cx))))
              .child(div().text_size(10.5).text_color("#848c99").child(`${steps.length} steps`))
              .child(
                div().id("b-val-badge").px(7).py(3).rounded(6).text_size(10.5).cursor_pointer()
                  .bg(issues.length === 0 ? "#05966926" : "#dc262626")
                  .text_color(issues.length === 0 ? "#34d399" : "#fca5a5")
                  .on_click((_, cx) => { this.showDiagnostics = !this.showDiagnostics; cx.notify(); })
                  .child(issues.length === 0 ? "✓ Valid" : `⚠ ${issues.length} issues`)
              )
          )
          .child(
            h_flex().items_center().gap(5).flex_wrap()
              .when(providerOpts.length > 0, (r) =>
                r.child(
                  this.dropdown(
                    "b-provider",
                    activeRuntimeId,
                    providerOpts,
                    (val, cx) => {
                      const chosen = this.runtimeProfiles[val];
                      if (chosen) {
                        this.installedAgents = chosen.agents || [];
                        this.detectedModels = chosen.models || [];
                        this.detectedEfforts = chosen.efforts || FALLBACK_EFFORTS;
                        this.defaultModel = chosen.defaultModel || chosen.models?.[0] || "";
                      }
                      setState({ selectedRuntime: val });
                      this.reloadEnvProfiles(cx);
                      cx.notify();
                    },
                    { placeholder: "Provider…", minW: 132, anchor: "top_right" }
                  )
                )
              )
              .child(
                (() => {
                  const allExpanded = steps.length > 0 && steps.every((s) => this.expanded.has(s.id));
                  return this.pill(
                    "b-collapse-all",
                    allExpanded ? "Collapse all" : "Expand all",
                    false,
                    (_, cx) => {
                      if (allExpanded) {
                        this.expanded.clear();
                      } else {
                        steps.forEach((s) => {
                          if (s?.id) this.expanded.add(s.id);
                        });
                      }
                      this.openDropdown = null;
                      cx.notify();
                    }
                  );
                })()
              )
              .child(this.pill("b-reset-wf", "Reset", false, (_, cx) => cx.spawn((cx) => this.resetWorkflow(cx))))
              .child(this.pill("b-export-wf", "Export", false, (_, cx) => {
                this.exportModalOpen = true;
                cx.notify();
              }))
              .child(this.pill("b-save-yaml", "Save", false, (_, cx) => cx.spawn((cx) => this.saveYaml(cx))))
              .child(this.pill("b-open-canvas", "◨ Canvas", true, () => run("pane.split", { direction: "right", mod: "agenticworkflow-canvas" }), true))
          )
      )
      // Loaded Folder Path + Workflow File Switcher Bar
      .child(
        (() => {
          const curPath = st.filePath || "";
          const curFolder = st.loadedFolder || (curPath ? curPath.slice(0, curPath.lastIndexOf("/")) : "");
          const curFileName = curPath ? curPath.slice(curPath.lastIndexOf("/") + 1) : "";
          const files = Array.isArray(st.folderFiles) ? st.folderFiles : [];
          const fileOpts = files.map((f) => ({ value: f.path, label: f.name }));
          const pendingSaveDir = doc.workspace?.dir ? `${String(doc.workspace.dir).replace(/\/+$/, "")}/.agenticWorkflows` : "";

          return h_flex().px(10).py(5).gap(6).items_center().justify_between().bg("#0f1116").border_b_1().border_color(t.border).flex_none()
            .child(
              h_flex().items_center().gap(5).flex_1().min_w(0)
                .child(div().text_size(10.5).text_color("#64748b").flex_none().child("📁"))
                .child(
                  div().text_size(10.5).text_color("#94a3b8").truncate()
                    .child(curFolder ? `${curFolder}/` : pendingSaveDir ? `${pendingSaveDir}/ (unsaved)` : "Unsaved workflow (Save → .agenticWorkflows/)")
                )
            )
            .child(
              fileOpts.length > 0
                ? this.dropdown("b-wf-file", curPath, fileOpts, (val, cx) => cx.spawn((cx) => this.openWorkflowByPath(val, cx, { folder: curFolder, files })), { placeholder: curFileName || "Select workflow…", minW: 190, anchor: "top_right" })
                : div().px(7).py(3).rounded(6).bg("#16181d").border_1().border_color(t.border).text_size(10.5).text_color(curFileName ? "#f3f4f6" : "#64748b").flex_none()
                    .child(curFileName || `${slugify(doc.metadata?.id || doc.metadata?.name || "workflow").replace(/_/g, "-")}.yaml`)
            );
        })()
      )
      // Diagnostics Drawer
      .when(this.showDiagnostics && issues.length > 0, (el) =>
        el.child(
          v_flex().px(12).py(8).gap(3).bg("#dc262618").border_b_1().border_color("#f8717144").flex_none()
            .children(issues.map((msg, i) => div().id(`iss-${i}`).text_size(10.5).text_color("#fca5a5").child(`• ${msg}`)))
        )
      )
      // YAML CODE VIEW (Live Editable Source Editor)
      .when(this.viewTab === "yaml", (el) =>
        el.child(
          v_flex().id("b-yaml-wrap").flex_1().min_h(0).bg("#0f1116")
            .child(
              h_flex().px(10).py(6).gap(6).items_center().justify_between().bg("#121418").border_b_1().border_color(t.border).flex_none()
                .child(
                  div().text_size(10.5).text_color(this.yamlDirty ? "#fbbf24" : "#848c99")
                    .child(this.yamlDirty ? "● Unapplied YAML edits (click Apply, Save, or switch to Builder)" : "Editable YAML — synced with Builder & Canvas")
                )
                .child(
                  h_flex().gap(5).items_center()
                    .child(this.pill("b-yaml-fmt", "Format", false, (_, cx) => cx.spawn((cx) => this.formatYamlTab(cx))))
                    .when(this.yamlDirty, (r) =>
                      r.child(this.pill("b-yaml-reset", "Revert", false, (_, cx) => { this.syncYamlEditorFromDoc(doc); cx.notify(); }))
                    )
                    .child(this.pill("b-yaml-apply", "Apply YAML", this.yamlDirty, (_, cx) => cx.spawn((cx) => this.applyYamlEdits(cx)), true))
                )
            )
            .when(Boolean(this.yamlError), (r) =>
              r.child(
                div().px(12).py(6).bg("#dc262622").border_b_1().border_color("#f8717155").text_size(11).text_color("#fca5a5").flex_none()
                  .child(`YAML Error: ${this.yamlError}`)
              )
            )
            .child(
              div().id("b-yaml-editor").flex_1().min_h(0).w_full().child(Editor.new(this.yamlEditor))
            )
        )
      )
      // VISUAL BUILDER VIEW (Exact 1:1 Web Studio Structure — max-w 500px centered + ScrollHandle + exact OUT/IN ports!)
      .when(this.viewTab === "builder", (el) =>
        el.child(
          v_flex().id("b-steps-scroll").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.builderScroll).p(12).items_center().gap(0)
            // [0] Workflow Settings Card (centered max-w 500px)
            .child(
              v_flex().w_full().max_w(500).mb(10).rounded(12).bg("#16181d").border_1().border_color(t.border).p(11).gap(8)
                .child(
                  h_flex().gap(6).items_center()
                    .child(div().flex_1().min_w(0).bg("#1d2027").rounded(6).px(6).py(3).child(Input.new(this.wfNameInput)))
                    .child(div().px(7).py(4).rounded(6).bg("#0f1116").text_size(10.5).text_color("#848c99").child(doc.metadata?.id || "workflow"))
                )
                .child(
                  h_flex().items_center().justify_between().gap(6)
                    .child(this.subLabel("Run mode"))
                    .child(
                      h_flex().gap(4)
                        .child(this.pill("orch-agent", "Orchestrator Agent", !isDash, (_, cx) => this.setOrchestration("orchestrator", cx), true))
                        .child(this.pill("orch-dash", "Dashboard / Human", isDash, (_, cx) => this.setOrchestration("dashboard", cx), true))
                    )
                )
                .child(
                  h_flex().items_center().justify_between().gap(6)
                    .child(this.subLabel("Working dir"))
                    .child(div().flex_1().min_w(0).truncate().px(7).py(3).rounded(6).bg("#0f1116").text_size(10.5).text_color("#c8ced8").child(doc.workspace?.dir || "Default directory for all steps (optional)"))
                    .child(this.pill("btn-dir", "Browse…", false, (_, cx) => cx.spawn((cx) => this.browseWorkingDir(cx))))
                    .when(Boolean(doc.workspace?.dir), (r) =>
                      r.child(this.pill("btn-dir-clr", "✕", false, (_, cx) => this.mutateDoc((d) => { if (d.workspace) d.workspace.dir = ""; }, cx)))
                    )
                )
                .child(
                  (() => {
                    const wfVarOpts = normalizeVariableOptions(doc.workspace?.variableOptions);
                    const catalogVars = normalizeVariableNames(this.workspaceLists?.variables || []);
                    const catalogVarOpts = normalizeVariableOptions(this.workspaceLists?.variableOptions || {});
                    const missingCatalogVars = catalogVars.filter((v) => !vars.includes(v));
                    const loadVarOptions = catalogVars.length > 0
                      ? [
                          ...(missingCatalogVars.length > 0
                            ? [{ value: "__ALL__", label: `+ Load all missing (${missingCatalogVars.length})` }]
                            : [{ value: "__SYNC_OPTS__", label: "↻ Sync option lists" }]),
                          ...catalogVars.map((v) => ({
                            value: v,
                            label: `${vars.includes(v) ? "✓ " : "+ "}{${v}}${catalogVarOpts[v]?.length ? ` [${catalogVarOpts[v].slice(0, 3).join(", ")}]` : ""}`,
                          })),
                        ]
                      : [];
                    return v_flex().gap(5)
                      .child(
                        h_flex().items_center().gap(5).flex_wrap()
                          .child(this.subLabel("Variables"))
                          .children(
                            vars.map((v) => {
                              const opts = wfVarOpts[v] || [];
                              const optsTag = opts.length > 0 ? ` [${opts.slice(0, 2).join(", ")}${opts.length > 2 ? "…" : ""}]` : "";
                              return h_flex().id(`var-chip-${v}`).items_center().gap(4).px(6).py(2).rounded(5).bg("#3b82f626")
                                .child(
                                  div().id(`var-opts-${v}`).text_color("#93c5fd").text_size(10.5).cursor_pointer()
                                    .on_click((_, cx) => this.openVariableOptionsEditor(v, doc, cx))
                                    .child(`{${v}}${optsTag}`)
                                )
                                .child(
                                  div().id(`var-del-${v}`).text_color("#93c5fd").text_size(10.5).cursor_pointer()
                                    .on_click((_, cx) => this.removeVariable(v, cx))
                                    .child("×")
                                );
                            })
                          )
                          .child(div().w(124).bg("#1d2027").rounded(6).px(5).py(2).child(Input.new(this.varInput)))
                          .child(this.pill("btn-add-var", "+ Add", false, (_, cx) => this.addVariable(cx)))
                          .when(loadVarOptions.length > 0, (r) =>
                            r.child(
                              this.dropdown(
                                "load-var-list",
                                "",
                                loadVarOptions,
                                (picked, cx) => {
                                  if (!picked) return;
                                  const toAdd = picked === "__ALL__" || picked === "__SYNC_OPTS__" ? catalogVars : [picked];
                                  this.mutateDoc((d) => {
                                    d.workspace = d.workspace || { dir: "" };
                                    d.workspace.variables = normalizeVariableNames([...(d.workspace.variables || []), ...toAdd]);
                                    const nextOpts = normalizeVariableOptions(d.workspace.variableOptions);
                                    for (const vn of toAdd) {
                                      if (catalogVarOpts[vn]?.length) {
                                        nextOpts[vn] = normalizeAssignees([...(nextOpts[vn] || []), ...catalogVarOpts[vn]]);
                                      }
                                    }
                                    if (Object.keys(nextOpts).length > 0) d.workspace.variableOptions = nextOpts;
                                  }, cx);
                                },
                                { placeholder: `Load list (${catalogVars.length})…` }
                              )
                            )
                          )
                      )
                      .when(Boolean(this.editingVarOptsName && vars.includes(this.editingVarOptsName)), (el) =>
                        el.child(
                          h_flex().items_center().gap(6).px(6).py(4).rounded(6).bg("#0f1116").border_1().border_color("#242832")
                            .child(div().text_size(10.5).text_color("#93c5fd").child(`{${this.editingVarOptsName}} options:`))
                            .child(div().flex_1().min_w(0).bg("#1d2027").rounded(5).px(6).py(2).child(Input.new(this.varOptsInput)))
                            .child(this.pill("btn-save-var-opts", "Save", true, (_, cx) => this.saveVariableOptions(cx)))
                            .child(this.pill("btn-cancel-var-opts", "✕", false, (_, cx) => { this.editingVarOptsName = null; cx.notify(); }))
                        )
                      );
                  })()
                )
                .child(
                  (() => {
                    const wfAssignees = getWorkflowAssignees(doc);
                    const catalogAssignees = normalizeAssignees(this.workspaceLists?.assignees || []);
                    const missingCatalogAssignees = catalogAssignees.filter((m) => !wfAssignees.includes(m));
                    const loadAsgOptions = catalogAssignees.length > 0
                      ? [
                          ...(missingCatalogAssignees.length > 0
                            ? [{ value: "__ALL__", label: `+ Load all (${missingCatalogAssignees.length})` }]
                            : []),
                          ...catalogAssignees.map((m) => ({
                            value: m,
                            label: `${wfAssignees.includes(m) ? "✓ " : "+ "}${m}`,
                          })),
                        ]
                      : [];
                    return h_flex().items_center().gap(6).flex_wrap()
                      .child(this.subLabel("Assignees"))
                      .children(
                        wfAssignees.map((m, mIdx) =>
                          div().id(`asg-roster-${mIdx}`).px(6).py(2).rounded(5).bg("#1d2027").border_1().border_color("#2d323e").text_color("#cbd5e1").text_size(10.5).cursor_pointer()
                            .on_click((_, cx) => this.removeAssignee(m, cx))
                            .child(`👤 ${m} ×`)
                        )
                      )
                      .child(div().w(104).bg("#1d2027").rounded(6).px(5).py(2).child(Input.new(this.assigneeInput)))
                      .child(this.pill("btn-add-asg", "+ Add", false, (_, cx) => this.addAssignee(cx)))
                      .when(loadAsgOptions.length > 0, (r) =>
                        r.child(
                          this.dropdown(
                            "load-asg-list",
                            "",
                            loadAsgOptions,
                            (picked, cx) => {
                              if (!picked) return;
                              const incoming = picked === "__ALL__" ? catalogAssignees : [picked];
                              this.mutateDoc((d) => {
                                d.workspace = d.workspace || { dir: "" };
                                d.workspace.assignees = normalizeAssignees([...getWorkflowAssignees(d), ...incoming]);
                              }, cx);
                            },
                            { placeholder: `Load list (${catalogAssignees.length})…` }
                          )
                        )
                      );
                  })()
                )
            )
            // [1] Add First Step divider
            .child(
              h_flex().w_full().max_w(500).mb(6).items_center().gap(8).py(1)
                .child(div().flex_1().h(1).bg("#242832"))
                .child(this.pill("ins-first", "+ Add First Step", false, (_, cx) => this.insertStepAt(0, cx)))
                .child(div().flex_1().h(1).bg("#242832"))
            )
            // [2..] Direct step rows (cardRow + betweenRow) so ScrollHandle.scroll_to_item(2 + idx*2) scrolls to the exact top of any step!
            .children(
              (() => {
                // Compute right-gutter retry loops & left-gutter true transitive-path skip/bypass arrows
                // (exact 1:1 match to index.html drawVisualBuilderLoopArrows & computeWorkflowStepRanks)
                const stepIdxMap = new Map(steps.map((s, i) => [s.id, i]));
                const forwardAdj = new Map(steps.map((s) => [s.id, new Set()]));
                steps.forEach((s, idx) => {
                  getEdges(s.transitions?.on_pass).forEach((pe) => {
                    if (!pe) return;
                    if (Array.isArray(pe.parallel) && pe.parallel.length >= 2) {
                      pe.parallel.forEach((tid) => {
                        if (stepIdxMap.has(tid)) forwardAdj.get(s.id).add(tid);
                      });
                    } else if (pe.goto && stepIdxMap.has(pe.goto)) {
                      const dIdx = stepIdxMap.get(pe.goto);
                      if (dIdx > idx) forwardAdj.get(s.id).add(pe.goto);
                    }
                  });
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
                  return steps.some(
                    (mid) =>
                      mid.id !== srcId &&
                      mid.id !== dstId &&
                      canReach(srcId, mid.id, [srcId, dstId]) &&
                      canReach(mid.id, dstId, [srcId, dstId])
                  );
                };

                const renderTree = buildBuilderRenderTree(doc);
                const forkStepIds = new Set();
                const forkSourceIds = new Set();
                renderTree.items.forEach((it) => {
                  if (it.type === "fork") {
                    forkSourceIds.add(it.sourceStepId);
                    it.branches.forEach((b) => b.stepIds.forEach((sid) => forkStepIds.add(sid)));
                  }
                });

                const builderLoops = [];
                const builderSkips = [];
                steps.forEach((s, srcIdx) => {
                  getEdges(s.transitions?.on_fail).forEach((fe) => {
                    if (!fe?.goto || TERMINAL_STATES.has(fe.goto)) return;
                    const dstIdx = stepIdxMap.get(fe.goto);
                    if (typeof dstIdx === "number" && dstIdx <= srcIdx) {
                      if (forkStepIds.has(s.id) || forkStepIds.has(fe.goto)) return;
                      builderLoops.push({ srcIdx, dstIdx, max: fe.bounds?.max ?? 2 });
                    }
                  });
                  getEdges(s.transitions?.on_pass).forEach((pe) => {
                    if (!pe?.goto || TERMINAL_STATES.has(pe.goto)) return;
                    const dstIdx = stepIdxMap.get(pe.goto);
                    if (typeof dstIdx === "number" && dstIdx <= srcIdx) {
                      if (forkStepIds.has(s.id) || forkStepIds.has(pe.goto)) return;
                      builderLoops.push({ srcIdx, dstIdx, max: pe.bounds?.max ?? 1 });
                    } else if (typeof dstIdx === "number" && isTrueBypass(s.id, pe.goto)) {
                      if (forkSourceIds.has(s.id) || forkStepIds.has(s.id)) return;
                      builderSkips.push({ srcIdx, dstIdx });
                    }
                  });
                });
                builderLoops.sort((a, b) => (a.srcIdx - a.dstIdx) - (b.srcIdx - b.dstIdx));
                builderSkips.sort((a, b) => (a.dstIdx - a.srcIdx) - (b.dstIdx - b.srcIdx));
                const laneCount = builderLoops.length;
                const skipLaneCount = builderSkips.length;
                const laneStep = 20;
                const gutterW = laneCount > 0 ? laneCount * laneStep + 14 : 0;
                const leftGutterW = skipLaneCount > 0 ? skipLaneCount * laneStep + 14 : 0;

                const renderLeftSkipGutter = (rowKey, rowIdx, isBetween) => {
                  if (skipLaneCount === 0) return null;
                  const rowStep = steps[rowIdx];
                  const isRowExpanded = rowStep && this.expanded.has(rowStep.id);
                  return div().id(`blgut-${rowKey}`).relative().w(leftGutterW).flex_none()
                    .children(
                      builderSkips.flatMap((sk, si) => {
                        const laneX = leftGutterW - 14 - si * laneStep;
                        const els = [];
                        if (isBetween) {
                          if (sk.srcIdx <= rowIdx && sk.dstIdx > rowIdx) {
                            els.push(
                              div().id(`blgb-${rowKey}-${si}`).absolute().left(laneX).top(0).bottom(0).w(2)
                                .border_l_2().border_dashed().border_color("#38bdf8")
                            );
                          }
                          return els;
                        }
                        if (sk.srcIdx === rowIdx) {
                          // OUT port: separated lower on collapsed card (top 40), or anchored near Next Step section at bottom when expanded!
                          if (isRowExpanded) {
                            els.push(
                              div().id(`blgsrc-${rowKey}-${si}`).absolute().left(laneX).bottom(0).h(52).w(leftGutterW - laneX)
                                .border_l_2().border_t_2().border_dashed().border_color("#38bdf8").rounded_tl(8)
                            );
                            els.push(
                              div().id(`blgdot-${rowKey}-${si}`).absolute().left(leftGutterW - 4).bottom(48).size(8).rounded_full()
                                .bg("#38bdf8").border_2().border_color("#0c0d10")
                            );
                          } else {
                            els.push(
                              div().id(`blgsrc-${rowKey}-${si}`).absolute().left(laneX).top(40).bottom(0).w(leftGutterW - laneX)
                                .border_l_2().border_t_2().border_dashed().border_color("#38bdf8").rounded_tl(8)
                            );
                            els.push(
                              div().id(`blgdot-${rowKey}-${si}`).absolute().left(leftGutterW - 4).top(37).size(8).rounded_full()
                                .bg("#38bdf8").border_2().border_color("#0c0d10")
                            );
                          }
                        } else if (sk.dstIdx === rowIdx) {
                          // IN port: upper edge (top 18) with hollow ring socket + bold ▶ arrowhead
                          els.push(
                            div().id(`blgdst-${rowKey}-${si}`).absolute().left(laneX).top(0).h(22).w(leftGutterW - laneX - 9)
                              .border_l_2().border_b_2().border_dashed().border_color("#38bdf8").rounded_bl(8)
                          );
                          els.push(div().id(`blgarr-${rowKey}-${si}`).absolute().left(leftGutterW - 14).top(13).text_size(13).text_color("#38bdf8").child("▶"));
                          els.push(
                            div().id(`blgin-${rowKey}-${si}`).absolute().left(leftGutterW - 4).top(18).size(7).rounded_full()
                              .bg("#0c0d10").border_2().border_color("#38bdf8")
                          );
                        } else if (sk.srcIdx < rowIdx && rowIdx < sk.dstIdx) {
                          els.push(
                            div().id(`blgmid-${rowKey}-${si}`).absolute().left(laneX).top(0).bottom(0).w(2)
                              .border_l_2().border_dashed().border_color("#38bdf8")
                          );
                        }
                        return els;
                      })
                    );
                };

                const renderGutter = (rowKey, rowIdx, isBetween) => {
                  if (laneCount === 0) return null;
                  const rowStep = steps[rowIdx];
                  const isRowExpanded = rowStep && this.expanded.has(rowStep.id);
                  return div().id(`bgut-${rowKey}`).relative().w(gutterW).flex_none()
                    .children(
                      builderLoops.flatMap((lp, li) => {
                        const laneX = 14 + li * laneStep;
                        const els = [];
                        if (isBetween) {
                          if (lp.dstIdx <= rowIdx && lp.srcIdx > rowIdx) {
                            els.push(
                              div().id(`bgb-${rowKey}-${li}`).absolute().left(laneX).top(0).bottom(0).w(2)
                                .border_l_2().border_dashed().border_color("#f87171")
                            );
                          }
                          return els;
                        }
                        if (lp.srcIdx === rowIdx && lp.dstIdx === rowIdx) {
                          // Self-retry U-loop on right side of card (OUT lower, IN upper)
                          els.push(
                            div().id(`bgs-${rowKey}-${li}`).absolute().left(4).top(18).bottom(16).w(laneX - 2)
                              .border_r_2().border_t_2().border_b_2().border_dashed().border_color("#f87171").rounded_r(8)
                          );
                          els.push(div().id(`bgsa-${rowKey}-${li}`).absolute().left(2).top(10).text_size(13).text_color("#f87171").child("◀"));
                          els.push(div().id(`bgsin-${rowKey}-${li}`).absolute().left(-3).top(15).size(7).rounded_full().bg("#0c0d10").border_2().border_color("#f87171"));
                          els.push(div().id(`bgsdot-${rowKey}-${li}`).absolute().left(-4).bottom(13).size(8).rounded_full().bg("#f87171").border_2().border_color("#0c0d10"));
                        } else if (lp.srcIdx === rowIdx) {
                          // OUT port: exits lower on collapsed card (top 40), or from Retry section near bottom when expanded, curving UP
                          if (isRowExpanded) {
                            els.push(
                              div().id(`bgsrc-${rowKey}-${li}`).absolute().left(0).top(0).bottom(32).w(laneX + 2)
                                .border_r_2().border_b_2().border_dashed().border_color("#f87171").rounded_br(8)
                            );
                            els.push(
                              div().id(`bgdot-${rowKey}-${li}`).absolute().left(-4).bottom(29).size(8).rounded_full()
                                .bg("#f87171").border_2().border_color("#0c0d10")
                            );
                          } else {
                            els.push(
                              div().id(`bgsrc-${rowKey}-${li}`).absolute().left(0).top(0).h(42).w(laneX + 2)
                                .border_r_2().border_b_2().border_dashed().border_color("#f87171").rounded_br(8)
                            );
                            els.push(
                              div().id(`bgdot-${rowKey}-${li}`).absolute().left(-4).top(38).size(8).rounded_full()
                                .bg("#f87171").border_2().border_color("#0c0d10")
                            );
                          }
                        } else if (lp.dstIdx === rowIdx) {
                          // IN port: arrives at upper edge (top 18) with bold ◀ arrowhead + hollow ring socket on card border
                          els.push(
                            div().id(`bgdst-${rowKey}-${li}`).absolute().left(9).top(18).bottom(0).w(laneX - 7)
                              .border_r_2().border_t_2().border_dashed().border_color("#f87171").rounded_tr(8)
                          );
                          els.push(div().id(`bgarr-${rowKey}-${li}`).absolute().left(2).top(10).text_size(13).text_color("#f87171").child("◀"));
                          els.push(
                            div().id(`bgin-${rowKey}-${li}`).absolute().left(-3).top(15).size(7).rounded_full()
                              .bg("#0c0d10").border_2().border_color("#f87171")
                          );
                        } else if (lp.dstIdx < rowIdx && rowIdx < lp.srcIdx) {
                          els.push(
                            div().id(`bgmid-${rowKey}-${li}`).absolute().left(laneX).top(0).bottom(0).w(2)
                              .border_l_2().border_dashed().border_color("#f87171")
                          );
                        }
                        return els;
                      })
                    );
                };

                const buildStepCard = (step, idx, { compact = false } = {}) => {
                const isSel = st.selectedStepId === step.id;
                const isOpen = this.expanded.has(step.id);
                const status = st.stepStatus?.[step.id] || "idle";
                const isSubworkflow = Boolean(step.uses && String(step.uses).trim());
                const isForEach = step.execution?.mode === "for_each";
                const parallelPeers = parallelPeersMap.get(step.id) || new Set();
                const incoming = incomingMap.get(step.id) || [];
                const incomingPassCount = incoming.filter((x) => x.kind === "pass").length;
                const hasRetryIncoming = incoming.some((x) => x.kind === "fail");
                const forwardSteps = steps.filter((s, sIdx) => s && s.id && sIdx > idx && !parallelPeers.has(s.id));
                const prevSteps = steps.filter((s, sIdx) => s && s.id && sIdx <= idx && !parallelPeers.has(s.id));

                const passEdges = getEdges(step.transitions?.on_pass);
                const isPassArray = Array.isArray(step.transitions?.on_pass);
                const failList = getEdges(step.transitions?.on_fail);
                const trigType = step.trigger?.type || (idx === 0 ? "manual" : "after_step");

                // Upstream outputs (excluding parallel peers)
                const upstreamOutputs = [];
                for (let i = 0; i < idx; i++) {
                  const ps = steps[i];
                  if (parallelPeers.has(ps.id)) continue;
                  for (const o of ps.outputs || []) {
                    if (o?.name) {
                      upstreamOutputs.push({
                        value: `steps.${ps.id}.outputs.${o.name}`,
                        label: `${ps.name || ps.id} → ${o.name}`,
                        fileName: o.name,
                      });
                    }
                  }
                }
                const inputSourceOpts = [{ value: "__local__", label: "Local file / Manual Input" }, ...upstreamOutputs.map((u) => ({ value: u.value, label: `From: ${u.label}` }))];

                // Modifiable inputs for "+ Modify input..." dropdown
                const outNameSet = new Set((step.outputs || []).map((o) => o?.name).filter(Boolean));
                const modifiableInputs = (step.inputs || []).filter((i) => i?.name && !outNameSet.has(i.name));
                const modifyInputOpts = modifiableInputs.map((i) => ({ value: i.name, label: i.name }));

                // for_each guided options
                const feItems = String(step.execution?.items || "").trim();
                const commitsMatch = feItems.match(/^steps\.([a-zA-Z0-9_-]+)\.commits$/);
                const matchedOut = upstreamOutputs.find((u) => u.value === feItems);
                const feSourceKind = commitsMatch ? "commits" : matchedOut || (!feItems && upstreamOutputs.length > 0) ? "file" : "custom";
                const hasDepField = Boolean(step.execution?.dependency_field && String(step.execution.dependency_field).trim());
                const prevCommitOpts = steps
                  .filter((s, sIdx) => s && s.id && sIdx < idx && !parallelPeers.has(s.id))
                  .map((ps) => ({ value: `steps.${ps.id}.commits`, label: ps.name || ps.id }));

                // Inject sources for on_fail
                const injectSourceOpts = [
                  { value: "__none__", label: "None (no feedback injected)" },
                  ...(step.outputs || []).filter((o) => o?.name).map((o) => ({ value: `outputs.${o.name}`, label: `Output: ${o.name}` })),
                  ...(step.verification || []).filter((g) => g?.type === "deterministic").map((g) => ({ value: `verification.${g.id}.stderr`, label: `Shell stderr (${g.id})` })),
                ];

                const runAsOpts = [
                  { value: "agent", label: "Run an AI agent" },
                  { value: "subworkflow", label: "Call another workflow" },
                ];
                const execModeOpts = [
                  { value: "single", label: "Single run" },
                  { value: "for_each", label: "Multiple parallel runs" },
                ];
                const feSplitOpts = [
                  { value: "file", label: "File from previous step" },
                  { value: "commits", label: "Git commits from previous step" },
                  { value: "custom", label: "Custom source" },
                ];
                const hasIncomingTrigger = incoming.length > 0;
                const triggerOpts = [
                  { value: "manual", label: "Manual start (Human trigger)" },
                  {
                    value: "after_step",
                    label: hasIncomingTrigger ? "After previous step completes" : "After previous step completes (no incoming step)",
                    disabled: !hasIncomingTrigger && trigType !== "after_step",
                  },
                  { value: "webhook", label: "Webhook event" },
                  { value: "schedule", label: "Scheduled (Cron)" },
                ];
                const joinOpts = [
                  { value: "all", label: "Wait for all (join: all)" },
                  { value: "any", label: "Start on first (join: any)" },
                ];
                const agentOpts = [
                  ...agentsList.map((a) => ({ value: a, label: a === "orchestrator" ? "Auto (orchestrator decides)" : a })),
                  { value: "__custom__", label: "Custom agent…" },
                ];
                const modelOpts = [
                  ...modelsList.map((m) => ({ value: m, label: m === "orchestrator" ? "Auto (orchestrator decides)" : m })),
                  { value: "__custom__", label: "Custom model…" },
                ];
                const effortOpts = effortsList.map((e) => ({ value: e, label: e === "orchestrator" ? "Auto (orchestrator decides)" : e }));
                const nextStepOpts = [...forwardSteps.map((fs) => ({ value: fs.id, label: fs.name || fs.id })), { value: "END", label: "✓ Complete Workflow (END)" }];
                const failTargetOpts = [
                  ...prevSteps.map((ps) => ({ value: ps.id, label: `${ps.name || ps.id}${ps.id === step.id ? " [self retry]" : ""}` })),
                  { value: "HUMAN_ESCALATION", label: "⚠ Escalate to Human" },
                  { value: "ABORT", label: "✕ Abort Workflow" },
                ];
                const exhaustedOpts = [
                  { value: "HUMAN_ESCALATION", label: "Escalate to Human" },
                  { value: "ABORT", label: "Abort Workflow" },
                ];
                const escModelOpts = [{ value: "", label: "Keep same model" }, ...baseDetectedModels.map((m) => ({ value: m, label: m }))];
                const escEffortOpts = [{ value: "", label: "Keep same effort" }, { value: "+1", label: "+1 level (auto step-up)" }, ...baseDetectedEfforts.map((e) => ({ value: e, label: e }))];

                const renderPassBranchBox = (br, bIdx, showCond) => {
                  const isPar = Array.isArray(br?.parallel);
                  const parList = isPar ? br.parallel : [];
                  return v_flex().id(`pass-br-${step.id}-${bIdx}`).gap(6).p(8).rounded(8).bg(isPassArray ? "#05966918" : "#0f1116")
                    .when(isPassArray, (el) =>
                      el.child(
                        br.default
                          ? div().text_size(10.5).text_color("#34d399").child("Default pass path")
                          : v_flex().gap(3)
                              .child(
                                h_flex().justify_between().items_center()
                                  .child(div().text_size(10.5).text_color("#34d399").child("If condition"))
                                  .child(
                                    div().id(`del-cond-${step.id}-${bIdx}`).text_color("#f87171").cursor_pointer().px(4)
                                      .on_click((_, cx) => {
                                        this.mutateDoc((d) => {
                                          const arr = getEdges(d.steps[idx].transitions?.on_pass);
                                          arr.splice(bIdx, 1);
                                          d.steps[idx].transitions.on_pass = arr.length === 1 ? arr[0] : arr;
                                        }, cx);
                                      })
                                      .child("✕")
                                  )
                              )
                              .child(this.inlineField(`pw-${step.id}-${bIdx}`, "pass_when", step.id, bIdx, br.when || "", "e.g. design has no issues (test only)"))
                      )
                    )
                    .when(forwardSteps.length >= 2, (el) =>
                      el.child(
                        h_flex().gap(5)
                          .child(
                            this.pill(`pm-ser-${step.id}-${bIdx}`, "Run in series", !isPar, (_, cx) => {
                              this.mutateDoc((d) => {
                                const target = isPassArray ? d.steps[idx].transitions.on_pass[bIdx] : (d.steps[idx].transitions.on_pass = d.steps[idx].transitions.on_pass || {});
                                const first = Array.isArray(target.parallel) ? target.parallel[0] : target.goto;
                                delete target.parallel;
                                target.goto = first || forwardSteps[0]?.id || "END";
                              }, cx);
                            }, true)
                          )
                          .child(
                            this.pill(`pm-par-${step.id}-${bIdx}`, "Run in parallel", isPar, (_, cx) => {
                              this.mutateDoc((d) => {
                                const target = isPassArray ? d.steps[idx].transitions.on_pass[bIdx] : (d.steps[idx].transitions.on_pass = d.steps[idx].transitions.on_pass || {});
                                const seed = target.goto && target.goto !== "END" ? [target.goto] : [];
                                forwardSteps.forEach((fs) => { if (seed.length < 2 && !seed.includes(fs.id)) seed.push(fs.id); });
                                delete target.goto;
                                target.parallel = seed;
                              }, cx);
                            }, true)
                          )
                      )
                    )
                    .when(isPar, (el) =>
                      el.child(
                        v_flex().gap(5).p(7).rounded(7).bg("#3b82f61a")
                          .child(div().text_size(10.5).text_color("#93c5fd").child("Run these steps in parallel (pick 2+):"))
                          .child(
                            h_flex().gap(5).flex_wrap()
                              .children(
                                forwardSteps.map((fs) => {
                                  const checked = parList.includes(fs.id);
                                  return this.pill(`pcb-${step.id}-${bIdx}-${fs.id}`, `${checked ? "☑ " : "☐ "}${fs.name || fs.id}`, checked, (_, cx) => {
                                    this.mutateDoc((d) => {
                                      const target = isPassArray ? d.steps[idx].transitions.on_pass[bIdx] : d.steps[idx].transitions.on_pass;
                                      const arr = Array.isArray(target.parallel) ? [...target.parallel] : [];
                                      const pos = arr.indexOf(fs.id);
                                      if (pos >= 0) arr.splice(pos, 1);
                                      else arr.push(fs.id);
                                      target.parallel = arr;
                                    }, cx);
                                  }, true);
                                })
                              )
                          )
                      )
                    )
                    .when(!isPar, (el) =>
                      el.child(
                        this.dropdown(`pgoto-${step.id}-${bIdx}`, br?.goto || "END", nextStepOpts, (val, cx) => {
                          this.mutateDoc((d) => {
                            if (isPassArray) d.steps[idx].transitions.on_pass[bIdx].goto = val;
                            else d.steps[idx].transitions = { ...(d.steps[idx].transitions || {}), on_pass: { goto: val } };
                          }, cx);
                        }, { fullWidth: true })
                      )
                    );
                };

                const stepCard = v_flex().id(`b-step-${step.id}`).w_full().when(!compact, (el) => el.max_w(500)).rounded(compact ? 10 : 12).bg("#16181d").border_1()
                  .border_color(isSel ? "#3b82f6" : t.border).p(compact ? 8 : 11).gap(compact ? 6 : 9)
                  // Step Header
                  .child(
                    h_flex().items_center().justify_between().gap(6).cursor_pointer()
                      .on_click((_, cx) => this.selectStep(step, cx))
                      .child(
                        v_flex().gap(2).min_w(0).flex_1()
                          .child(
                            h_flex().items_center().gap(5).flex_wrap()
                              .child(div().size(7).rounded_full().bg(status === "running" ? "#60a5fa" : status === "passed" ? "#34d399" : status === "waiting_human" ? "#fbbf24" : status === "failed" ? "#f87171" : "#4b5563"))
                              .child(div().text_size(compact ? 12 : 13).text_color("#f3f4f6").truncate().child(step.name || step.id))
                              .child(div().px(5).py(1).rounded(5).bg("#3b82f622").text_size(9.5).text_color("#93c5fd").child(isSubworkflow ? "Sub-workflow" : `${step.executor?.agent || "orchestrator"} · ${step.executor?.effort || "medium"}`))
                              .when(!compact && !isSubworkflow && step.executor?.budget?.timeoutSec > 0, (r) => r.child(div().px(6).py(1).rounded_full().bg("#f59e0b22").text_size(10).text_color("#fbbf24").child(`⏱ ${step.executor.budget.timeoutSec}s`)))
                              .when(isForEach, (r) => r.child(div().px(5).py(1).rounded_full().bg("#3b82f622").text_size(9.5).text_color("#93c5fd").child("⚡ for_each")))
                              .when(!compact && parallelPeers.size > 0, (r) => r.child(div().px(6).py(1).rounded_full().bg("#3b82f622").text_size(10).text_color("#93c5fd").child("∥ Parallel")))
                              .when(failList.length > 0, (r) => r.child(div().px(5).py(1).rounded_full().bg("#dc262626").text_size(9.5).text_color("#fca5a5").child(`↺ ${failList.length} loop`)))
                              .when(Boolean(formatStepAssigneeBadge(step)), (r) => r.child(div().px(6).py(1).rounded(5).bg("#1d2027").border_1().border_color("#2d323e").text_size(9.5).text_color("#cbd5e1").child(`👤 ${formatStepAssigneeBadge(step)}`)))
                          )
                          .child(div().text_size(compact ? 10 : 10.5).text_color("#848c99").truncate().child(`In: ${(step.inputs || []).filter((i) => i && i.required !== false && i.name).map((i) => i.name).join(", ") || "None"}`))
                      )
                      .child(
                        h_flex().items_center().gap(3).flex_none()
                          .when(!compact, (el) =>
                            el
                              .child(
                                div().id(`up-${step.id}`).px(6).py(3).rounded(6).bg("#1d2027").text_size(10.5)
                                  .text_color(idx === 0 ? "#3f4654" : "#848c99")
                                  .when(idx > 0, (b) => b.cursor_pointer().hover((s) => s.bg("#242832")).on_click((_, cx) => this.moveStep(idx, -1, cx)))
                                  .child("↑")
                              )
                              .child(
                                div().id(`dn-${step.id}`).px(6).py(3).rounded(6).bg("#1d2027").text_size(10.5)
                                  .text_color(idx === steps.length - 1 ? "#3f4654" : "#848c99")
                                  .when(idx < steps.length - 1, (b) => b.cursor_pointer().hover((s) => s.bg("#242832")).on_click((_, cx) => this.moveStep(idx, 1, cx)))
                                  .child("↓")
                              )
                              .child(
                                div().id(`del-${step.id}`).px(6).py(3).rounded(6).bg("#1d2027").text_size(10.5)
                                  .text_color(steps.length <= 1 ? "#3f4654" : "#f87171")
                                  .when(steps.length > 1, (b) =>
                                    b.cursor_pointer().hover((s) => s.bg("#242832")).on_click((_, cx) => {
                                      this.pendingDeleteIdx = idx;
                                      cx.notify();
                                    })
                                  )
                                  .child("✕")
                              )
                          )
                          .child(div().id(`tog-${step.id}`).px(5).py(3).rounded(6).text_size(10.5).text_color("#848c99").cursor_pointer().on_click((_, cx) => this.selectStep(step, cx)).child(isOpen ? "⌃" : "⌄"))
                      )
                  )
                  // EXPANDED BODY — EXACT 1:1 ORDER & STRUCTURE AS index.html!
                  .when(isOpen, (el) =>
                    el.child(
                      v_flex().gap(12).pt(10).border_t_1().border_color(t.border).text_size(11)
                        // A. Step name + Assignee dropdown (2-column, matching Web Studio)
                        .child(
                          h_flex().gap(8).items_start().w_full()
                            .child(
                              v_flex().flex_1().min_w(0).gap(4)
                                .child(
                                  h_flex().justify_between().items_center()
                                    .child(this.subLabel("Step name"))
                                    .child(div().px(6).py(2).rounded(4).bg("#1d2027").text_size(10).text_color("#848c99").child(`ID: ${step.id}`))
                                )
                                .when(isSel, (r) => r.child(div().w_full().bg("#1d2027").rounded(6).px(7).py(4).child(Input.new(this.stepNameInput))))
                                .when(!isSel, (r) => r.child(div().w_full().px(8).py(5).rounded(6).bg("#1d2027").text_color("#f3f4f6").cursor_pointer().on_click((_, cx) => this.selectStep(step, cx)).child(step.name || step.id)))
                            )
                            .child(
                              v_flex().w(148).flex_none().gap(4)
                                .child(this.subLabel("Assignee"))
                                .child(
                                  this.dropdown(
                                    `asg-${step.id}`,
                                    formatStepAssigneeBadge(step),
                                    getStepAssigneeOptions(doc, step, this.workspaceLists?.assignees),
                                    (val, cx) => {
                                      this.mutateDoc((d) => {
                                        const clean = String(val || "").trim();
                                        if (clean) {
                                          d.steps[idx].assignee = clean;
                                          d.workspace = d.workspace || { dir: "" };
                                          const roster = getWorkflowAssignees(d);
                                          if (!roster.includes(clean)) {
                                            d.workspace.assignees = normalizeAssignees([...roster, clean]);
                                          }
                                        } else {
                                          delete d.steps[idx].assignee;
                                        }
                                      }, cx);
                                    },
                                    { placeholder: "Unassigned", fullWidth: true, anchor: "top_right" }
                                  )
                                )
                            )
                        )
                        // B. Run as + Execution mode (2-column dropdowns, exact Web Studio match!)
                        .child(
                          h_flex().gap(8).items_start().w_full()
                            .child(
                              v_flex().flex_1().min_w(0).gap(4)
                                .child(this.subLabel("Run as"))
                                .child(
                                  this.dropdown(`runas-${step.id}`, isSubworkflow ? "subworkflow" : "agent", runAsOpts, (val, cx) => {
                                    this.mutateDoc((d) => {
                                      if (val === "subworkflow") d.steps[idx].uses = d.steps[idx].uses || "";
                                      else delete d.steps[idx].uses;
                                    }, cx);
                                  }, { fullWidth: true })
                                )
                            )
                            .child(
                              v_flex().flex_1().min_w(0).gap(4)
                                .child(this.subLabel("Execution mode"))
                                .child(
                                  this.dropdown(`exmode-${step.id}`, isForEach ? "for_each" : "single", execModeOpts, (val, cx) => {
                                    this.mutateDoc((d) => {
                                      if (val === "for_each") {
                                        d.steps[idx].execution = { mode: "for_each", items: upstreamOutputs[0]?.value || prevCommitOpts[0]?.value || "", item_key: "", dependency_field: "", max_concurrency: 3 };
                                      } else {
                                        delete d.steps[idx].execution;
                                      }
                                    }, cx);
                                  }, { fullWidth: true })
                                )
                            )
                        )
                        // C. ⚡ Parallel runs per item (when Execution mode == for_each)
                        .when(isForEach, (box) =>
                          box.child(
                            v_flex().gap(7).p(9).rounded(9).bg("#3b82f61a").border_1().border_color("#3b82f644")
                              .child(div().text_size(11).text_color("#93c5fd").child("⚡ Parallel runs per item"))
                              .child(
                                h_flex().gap(6).items_start().w_full()
                                  .child(
                                    v_flex().flex_1().min_w(0).gap(3)
                                      .child(this.subLabel("Split work by"))
                                      .child(
                                        this.dropdown(`fesplit-${step.id}`, feSourceKind, feSplitOpts, (val, cx) => {
                                          this.mutateDoc((d) => {
                                            if (val === "commits") {
                                              d.steps[idx].execution.items = prevCommitOpts[0]?.value || "";
                                              d.steps[idx].execution.item_key = "commits";
                                            } else if (val === "file") {
                                              d.steps[idx].execution.items = upstreamOutputs[0]?.value || "";
                                              d.steps[idx].execution.item_key = "";
                                            } else {
                                              d.steps[idx].execution.items = d.steps[idx].execution.items || "";
                                            }
                                          }, cx);
                                        }, { fullWidth: true })
                                      )
                                  )
                                  .child(
                                    v_flex().flex_1().min_w(0).gap(3)
                                      .child(this.subLabel(feSourceKind === "commits" ? "Which step's commits?" : feSourceKind === "file" ? "Which file?" : "Source expression"))
                                      .child(
                                        feSourceKind === "commits"
                                          ? this.dropdown(`fesrc-${step.id}`, feItems, prevCommitOpts, (val, cx) => this.mutateDoc((d) => { d.steps[idx].execution.items = val; }, cx), { placeholder: "Select step…", fullWidth: true })
                                          : feSourceKind === "file"
                                          ? this.dropdown(`fesrc-${step.id}`, feItems, upstreamOutputs, (val, cx) => this.mutateDoc((d) => { d.steps[idx].execution.items = val; }, cx), { placeholder: "Select file…", fullWidth: true })
                                          : this.inlineField(`fesrc-i-${step.id}`, "fe_field", step.id, 0, feItems, "steps.plan.outputs.use_cases.md", { field: "items" })
                                      )
                                  )
                              )
                              .when(feSourceKind !== "commits", (r) =>
                                r.child(
                                  v_flex().gap(3)
                                    .child(this.subLabel("Section or list inside file"))
                                    .child(this.inlineField(`fekey-${step.id}`, "fe_field", step.id, 0, step.execution?.item_key || "", "e.g. ### Use Cases, ### TEST Use Case, tasks", { field: "item_key" }))
                                )
                              )
                              .child(
                                h_flex().justify_between().items_center().flex_wrap().gap(6)
                                  .child(
                                    this.pill(`fedep-${step.id}`, `${hasDepField ? "☑ " : "☐ "}Wait for item dependencies`, hasDepField, (_, cx) => {
                                      this.mutateDoc((d) => { d.steps[idx].execution.dependency_field = hasDepField ? "" : "depends_on"; }, cx);
                                    }, true)
                                  )
                                  .child(
                                    h_flex().items_center().gap(4)
                                      .child(this.subLabel("Max parallel:"))
                                      .child(this.pill(`fcm-${step.id}`, "−", false, (_, cx) => this.mutateDoc((d) => { d.steps[idx].execution.max_concurrency = Math.max(1, (d.steps[idx].execution.max_concurrency || 3) - 1); }, cx)))
                                      .child(div().px(6).text_size(11).text_color("#f3f4f6").child(String(step.execution?.max_concurrency ?? 3)))
                                      .child(this.pill(`fcp-${step.id}`, "+", false, (_, cx) => this.mutateDoc((d) => { d.steps[idx].execution.max_concurrency = Math.min(32, (d.steps[idx].execution.max_concurrency || 3) + 1); }, cx)))
                                  )
                              )
                              .when(hasDepField, (r) =>
                                r.child(
                                  v_flex().gap(3)
                                    .child(this.subLabel("Dependency field name"))
                                    .child(this.inlineField(`fedepf-${step.id}`, "fe_field", step.id, 0, step.execution?.dependency_field || "", "depends_on", { field: "dependency_field" }))
                                )
                              )
                          )
                        )
                        // D. Workflow to call (when Run as == Call another workflow)
                        .when(isSubworkflow, (box) => {
                          const withEntries = step.with && typeof step.with === "object" ? Object.entries(step.with) : [];
                          return box.child(
                            v_flex().gap(6).p(8).rounded(8).bg("#0f1116")
                              .child(this.sectionLabel("Workflow to call"))
                              .child(this.inlineField(`uses-${step.id}`, "uses", step.id, 0, step.uses || "", "./.agenticWorkflows/qa-pipeline.yaml"))
                              .child(
                                v_flex().gap(4).pt(4).border_t_1().border_color(t.border)
                                  .child(
                                    h_flex().items_center().justify_between()
                                      .child(this.subLabel("Parameters (with)"))
                                      .child(
                                        this.pill(`with-add-${step.id}`, "+ Param", false, (_, cx) => {
                                          this.mutateDoc((d) => {
                                            const stp = d.steps[idx];
                                            stp.with = stp.with && typeof stp.with === "object" ? { ...stp.with } : {};
                                            let n = Object.keys(stp.with).length + 1;
                                            while (`param_${n}` in stp.with) n++;
                                            stp.with[`param_${n}`] = "";
                                          }, cx);
                                        })
                                      )
                                  )
                                  .when(withEntries.length === 0, (r) =>
                                    r.child(div().text_size(10.5).text_color("#64748b").child("No input parameters passed"))
                                  )
                                  .children(
                                    withEntries.map(([wk, wv], wIdx) =>
                                      h_flex().id(`with-row-${step.id}-${wIdx}`).gap(5).items_center()
                                        .child(
                                          div().flex_1().min_w(0).child(
                                            this.inlineField(`with-k-${step.id}-${wIdx}`, "with_key", step.id, wIdx, wk, "param_key", { field: wk })
                                          )
                                        )
                                        .child(
                                          div().flex_1().min_w(0).child(
                                            this.inlineField(`with-v-${step.id}-${wIdx}`, "with_val", step.id, wIdx, String(wv ?? ""), "value or {var}", { field: wk })
                                          )
                                        )
                                        .child(
                                          this.pill(`with-del-${step.id}-${wIdx}`, "✕", false, (_, cx) => {
                                            this.mutateDoc((d) => {
                                              const stp = d.steps[idx];
                                              if (stp?.with) {
                                                delete stp.with[wk];
                                                if (Object.keys(stp.with).length === 0) delete stp.with;
                                              }
                                            }, cx);
                                          })
                                        )
                                    )
                                  )
                              )
                          );
                        })
                        // 1. Start trigger
                        .child(
                          v_flex().gap(5)
                            .child(this.sectionLabel("1. Start trigger"))
                            .child(
                              this.dropdown(`trig-${step.id}`, trigType, triggerOpts, (val, cx) => {
                                this.mutateDoc((d) => { d.steps[idx].trigger = { ...(d.steps[idx].trigger || {}), type: val }; }, cx);
                              }, { fullWidth: true })
                            )
                            .when(trigType === "after_step", (r) =>
                              r.child(
                                v_flex().gap(5)
                                  .child(
                                    h_flex().gap(4).flex_wrap()
                                      .children(
                                        incoming.length > 0
                                          ? incoming.map((inc, ii) =>
                                              div().id(`inc-${step.id}-${ii}`).px(6).py(2).rounded(5).text_size(10)
                                                .bg(inc.kind === "fail" ? "#dc262626" : "#3b82f622")
                                                .text_color(inc.kind === "fail" ? "#fca5a5" : "#93c5fd")
                                                .child(`← ${inc.stepName} (${inc.kind === "fail" ? "retry" : "pass"})`)
                                            )
                                          : [div().text_size(10.5).text_color("#64748b").child("No step transitions here yet")]
                                      )
                                  )
                                  .when(incomingPassCount >= 2, (jr) =>
                                    jr.child(
                                      h_flex().gap(6).items_center()
                                        .child(this.subLabel("Join branches:"))
                                        .child(
                                          this.dropdown(`join-${step.id}`, step.trigger?.join || "all", joinOpts, (val, cx) => {
                                            this.mutateDoc((d) => { d.steps[idx].trigger = { ...(d.steps[idx].trigger || {}), join: val }; }, cx);
                                          }, { minW: 165 })
                                        )
                                    )
                                  )
                              )
                            )
                            .when(trigType === "webhook", (r) =>
                              r.child(
                                h_flex().gap(6).w_full()
                                  .child(v_flex().flex_1().gap(3).child(this.subLabel("Event name")).child(this.inlineField(`wh-ev-${step.id}`, "trig_field", step.id, 0, step.trigger?.event || "", "github.pull_request.opened", { field: "event" })))
                                  .child(v_flex().flex_1().gap(3).child(this.subLabel("Endpoint path (optional)")).child(this.inlineField(`wh-pt-${step.id}`, "trig_field", step.id, 0, step.trigger?.path || "", "/webhooks/workflow", { field: "path" })))
                              )
                            )
                            .when(trigType === "schedule", (r) =>
                              r.child(
                                h_flex().gap(6).w_full()
                                  .child(v_flex().flex_1().gap(3).child(this.subLabel("Cron expression (5 fields)")).child(this.inlineField(`sc-cr-${step.id}`, "trig_field", step.id, 0, step.trigger?.cron || "", "0 9 * * 1-5", { field: "cron" })))
                                  .child(v_flex().flex_1().gap(3).child(this.subLabel("Timezone (optional)")).child(this.inlineField(`sc-tz-${step.id}`, "trig_field", step.id, 0, step.trigger?.timezone || "", "Asia/Seoul", { field: "timezone" })))
                              )
                            )
                        )
                        // 2. Inputs (first run)
                        .child(
                          v_flex().gap(5)
                            .child(
                              h_flex().justify_between().items_center()
                                .child(this.sectionLabel("2. Inputs (first run)"))
                                .child(this.pill(`in-add-${step.id}`, "+ Add input", false, (_, cx) => this.addInput(idx, cx)))
                            )
                            .children(
                              (step.inputs || []).length === 0
                                ? [div().text_size(10.5).text_color("#64748b").child("No required inputs on first run")]
                                : (step.inputs || []).map((inp, iIdx) => {
                                    const isLinked = Boolean(inp.from);
                                    const isReq = inp.required !== false;
                                    return v_flex().id(`in-${step.id}-${iIdx}`).gap(6).p(8).rounded(8).bg("#0f1116")
                                      .when(!isLinked, (r) => r.child(this.renderThreePartFilename(step.id, idx, "inputs", iIdx, inp, vars, false)))
                                      .child(
                                        h_flex().justify_between().items_start().gap(6)
                                          .child(
                                            div().flex_1().min_w(0).child(
                                              this.dropdown(`insrc-${step.id}-${iIdx}`, inp.from || "__local__", inputSourceOpts, (val, cx) => {
                                                this.mutateDoc((d) => {
                                                  const item = d.steps[idx].inputs[iIdx];
                                                  if (val === "__local__") delete item.from;
                                                  else {
                                                    item.from = val;
                                                    const found = upstreamOutputs.find((u) => u.value === val);
                                                    if (found) item.name = found.fileName;
                                                  }
                                                }, cx);
                                              }, { fullWidth: true })
                                            )
                                          )
                                          .child(
                                            this.pill(`in-req-${step.id}-${iIdx}`, `${isReq ? "☑ " : "☐ "}Always required`, isReq, (_, cx) => {
                                              this.mutateDoc((d) => { d.steps[idx].inputs[iIdx].required = !isReq; }, cx);
                                            })
                                          )
                                          .child(div().id(`rm-in-${step.id}-${iIdx}`).text_color("#f87171").cursor_pointer().px(4).pt(3).on_click((_, cx) => this.mutateDoc((d) => { d.steps[idx].inputs.splice(iIdx, 1); }, cx)).child("✕"))
                                      )
                                      .when(isLinked, (r) =>
                                        r.child(div().px(7).py(3).rounded(5).bg("#16181d").text_size(10.5).text_color("#f3f4f6").child(inp.name || ""))
                                      )
                                      .when(!isLinked, (r) =>
                                        r.child(
                                          h_flex().gap(5).items_center()
                                            .child(
                                              div().id(`in-dir-${step.id}-${iIdx}`).flex_1().min_w(0).truncate().px(7).py(3).rounded(5).bg("#16181d").text_size(10).text_color(inp.dir ? "#f3f4f6" : "#848c99").cursor_pointer()
                                                .on_click((_, cx) => cx.spawn((cx) => this.browseArtifactDir(idx, "inputs", iIdx, cx)))
                                                .child(`Dir: ${inp.dir || doc.workspace?.dir || "Workflow default — click to pick folder"}`)
                                            )
                                            .when(Boolean(inp.dir), (c) => c.child(this.pill(`in-dc-${step.id}-${iIdx}`, "✕", false, (_, cx) => this.mutateDoc((d) => { delete d.steps[idx].inputs[iIdx].dir; }, cx))))
                                        )
                                      );
                                  })
                            )
                            // Auto-injected retry inputs from other steps' on_fail.inject (exact match to index.html line 6967)
                            .children(
                              (() => {
                                const retryInjects = [];
                                steps.forEach((src) => {
                                  getEdges(src.transitions?.on_fail).forEach((fe) => {
                                    if (fe?.goto === step.id && fe.inject && typeof fe.inject === "object") {
                                      Object.entries(fe.inject).forEach(([slot, expr]) => {
                                        retryInjects.push({ slot, expr, fromName: src.name || src.id });
                                      });
                                    }
                                  });
                                });
                                if (retryInjects.length === 0) return [];
                                return [
                                  v_flex().id(`rinj-${step.id}`).gap(4).p(8).rounded(8).bg("#dc262614").border_1().border_color("#f8717133")
                                    .child(div().text_size(10).text_color("#fca5a5").child("On retry loop (auto-injected)"))
                                    .children(
                                      retryInjects.map((ri, rii) =>
                                        h_flex().id(`rinj-i-${step.id}-${rii}`).justify_between().items_center().gap(6).text_size(10.5)
                                          .child(div().px(6).py(2).rounded(5).bg("#16181d").text_color("#fca5a5").child(ri.slot))
                                          .child(div().text_color("#848c99").truncate().child(`← ${ri.fromName} (${ri.expr})`))
                                      )
                                    ),
                                ];
                              })()
                            )
                        )
                        // 3. Agent, model & effort + 3b. Auto-generated prompt
                        .when(!isSubworkflow, (box) =>
                          box
                            .child(
                              v_flex().gap(5)
                                .child(
                                  h_flex().justify_between().items_center().gap(6)
                                    .child(this.sectionLabel("3. Agent, model & effort"))
                                    .when(Boolean(activeProfile), (r) =>
                                      r.child(
                                        div().px(6).py(2).rounded(4).bg("#0f1116").border_1().border_color(t.border).text_size(9.5).text_color("#848c99")
                                          .child(`${activeProfile.shortName}${activeProfile.detected ? " · host" : ""}`)
                                      )
                                    )
                                )
                                .child(
                                  h_flex().gap(6).items_start().w_full()
                                    .child(
                                      v_flex().flex_1().min_w(0).gap(3)
                                        .child(this.subLabel("Agent"))
                                        .child(
                                          this.dropdown(`ag-${step.id}`, agentsList.includes(step.executor?.agent) ? step.executor.agent : "__custom__", agentOpts, (val, cx) => {
                                            if (val === "__custom__") this.startDetailEdit("custom_exec", step.id, 0, step.executor?.agent === "orchestrator" ? "" : step.executor?.agent || "", cx, { field: "agent" });
                                            else this.mutateDoc((d) => { d.steps[idx].executor = { ...(d.steps[idx].executor || {}), agent: val }; }, cx);
                                          }, { fullWidth: true })
                                        )
                                        .when(!agentsList.includes(step.executor?.agent || "orchestrator") || (this.activeEdit?.kind === "custom_exec" && this.activeEdit.field === "agent" && this.activeEdit.stepId === step.id), (r) =>
                                          r.child(this.inlineField(`cag-${step.id}`, "custom_exec", step.id, 0, step.executor?.agent || "", "Custom agent name", { field: "agent" }))
                                        )
                                    )
                                    .child(
                                      v_flex().flex_1().min_w(0).gap(3)
                                        .child(this.subLabel("Model"))
                                        .child(
                                          this.dropdown(`md-${step.id}`, modelsList.includes(step.executor?.model) ? step.executor.model : "__custom__", modelOpts, (val, cx) => {
                                            if (val === "__custom__") this.startDetailEdit("custom_exec", step.id, 0, step.executor?.model === "orchestrator" ? "" : step.executor?.model || "", cx, { field: "model" });
                                            else this.mutateDoc((d) => { d.steps[idx].executor = { ...(d.steps[idx].executor || {}), model: val }; }, cx);
                                          }, { fullWidth: true })
                                        )
                                        .when(!modelsList.includes(step.executor?.model || "orchestrator") || (this.activeEdit?.kind === "custom_exec" && this.activeEdit.field === "model" && this.activeEdit.stepId === step.id), (r) =>
                                          r.child(this.inlineField(`cmd-${step.id}`, "custom_exec", step.id, 0, step.executor?.model || "", "Custom model name", { field: "model" }))
                                        )
                                    )
                                    .child(
                                      v_flex().flex_1().min_w(0).gap(3)
                                        .child(this.subLabel("Effort"))
                                        .child(
                                          this.dropdown(`ef-${step.id}`, step.executor?.effort || "medium", effortOpts, (val, cx) => {
                                            this.mutateDoc((d) => { d.steps[idx].executor = { ...(d.steps[idx].executor || {}), effort: val }; }, cx);
                                          }, { fullWidth: true })
                                        )
                                    )
                                )
                                .child(
                                  h_flex().gap(8).items_start()
                                    .child(
                                      v_flex().flex_1().min_w(0).gap(3)
                                        .child(this.subLabel("Timeout (sec)"))
                                        .child(
                                          h_flex().gap(4).items_center()
                                            .child(
                                              div().flex_1().min_w(0).child(
                                                this.inlineField(
                                                  `tout-${step.id}`,
                                                  "timeout_sec",
                                                  step.id,
                                                  0,
                                                  step.executor?.budget?.timeoutSec > 0 ? String(step.executor.budget.timeoutSec) : "",
                                                  "none (default)"
                                                )
                                              )
                                            )
                                            .when(step.executor?.budget?.timeoutSec > 0, (r) =>
                                              r.child(
                                                this.pill(`tout-clr-${step.id}`, "✕", false, (_, cx) => {
                                                  if (this.activeEdit?.kind === "timeout_sec" && this.activeEdit.stepId === step.id) {
                                                    this.activeEdit = null;
                                                  }
                                                  this.mutateDoc((d) => {
                                                    const b = d.steps[idx]?.executor?.budget;
                                                    if (b) {
                                                      delete b.timeoutSec;
                                                      if (Object.keys(b).length === 0) delete d.steps[idx].executor.budget;
                                                    }
                                                  }, cx);
                                                })
                                              )
                                            )
                                        )
                                    )
                                    .child(
                                      v_flex().flex_1().min_w(0).gap(3)
                                        .child(this.subLabel("Max total runs (bounds.max)"))
                                        .child(
                                          h_flex().gap(4).items_center()
                                            .child(
                                              div().flex_1().min_w(0).child(
                                                this.inlineField(
                                                  `bmax-${step.id}`,
                                                  "step_bounds_max",
                                                  step.id,
                                                  0,
                                                  step.bounds?.max > 0 ? String(step.bounds.max) : "",
                                                  "unlimited"
                                                )
                                              )
                                            )
                                            .when(step.bounds?.max > 0, (r) =>
                                              r.child(
                                                this.pill(`bmax-clr-${step.id}`, "✕", false, (_, cx) => {
                                                  if (this.activeEdit?.kind === "step_bounds_max" && this.activeEdit.stepId === step.id) {
                                                    this.activeEdit = null;
                                                  }
                                                  this.mutateDoc((d) => {
                                                    if (d.steps[idx]?.bounds) {
                                                      delete d.steps[idx].bounds.max;
                                                      if (Object.keys(d.steps[idx].bounds).length === 0) delete d.steps[idx].bounds;
                                                    }
                                                  }, cx);
                                                })
                                              )
                                            )
                                        )
                                    )
                                )
                            )
                            // 3b. Auto-generated prompt + Retry appendix + Additional instructions
                            .child(
                              v_flex().gap(6)
                                .child(
                                  h_flex().justify_between().items_center()
                                    .child(this.sectionLabel("3b. Auto-generated prompt"))
                                    .child(div().px(6).py(2).rounded(4).bg("#1d2027").text_size(9.5).text_color("#848c99").child("Auto-synced · Read-only"))
                                )
                                .child(div().p(8).rounded(7).bg("#0f1116").border_1().border_color(t.border).text_size(10.5).text_color("#94a3b8").child(buildAutoPrompt(step, doc)))
                                .when(hasRetryIncoming || Boolean(step.retry_instruction), (r) =>
                                  r.child(
                                    v_flex().gap(3)
                                      .child(
                                        h_flex().justify_between().items_center()
                                          .child(div().text_size(10.5).text_color("#fca5a5").child("Appended as last line on retry loop"))
                                          .child(div().px(6).py(2).rounded(4).bg("#dc262622").text_size(9.5).text_color("#fca5a5").child("Auto-synced · Read-only"))
                                      )
                                      .child(div().p(7).rounded(7).bg("#dc262618").text_size(10.5).text_color("#fca5a5").child(getDefaultRetryAppendix(step, doc)))
                                  )
                                )
                                .child(
                                  v_flex().gap(3)
                                    .child(this.sectionLabel("Additional instructions (optional)"))
                                    .when(isSel, (r) => r.child(div().w_full().bg("#1d2027").rounded(6).px(7).py(5).child(Input.new(this.stepCustomInput))))
                                    .when(!isSel, (r) => r.child(div().w_full().px(8).py(5).rounded(6).bg("#1d2027").text_color(step.custom_instructions ? "#f3f4f6" : "#64748b").cursor_pointer().on_click((_, cx) => this.selectStep(step, cx)).child(step.custom_instructions || "Add extra rules, coding conventions, or domain constraints…")))
                                )
                            )
                        )
                        // 4. Verification gates
                        .child(
                          v_flex().gap(5)
                            .child(
                              h_flex().justify_between().items_center().flex_wrap().gap(4)
                                .child(this.sectionLabel(`4. Verification gates${isSubworkflow ? " (optional)" : ""}`))
                                .child(
                                  h_flex().gap(4)
                                    .child(this.pill(`g-sh-${step.id}`, "+ Shell Command", false, (_, cx) => this.addGate(idx, "deterministic", cx)))
                                    .when(!isDash, (r) => r.child(this.pill(`g-ai-${step.id}`, "+ AI Review", false, (_, cx) => this.addGate(idx, "judge", cx))))
                                    .child(this.pill(`g-hu-${step.id}`, "+ Human Approval", false, (_, cx) => this.addGate(idx, "human", cx)))
                                )
                            )
                            .children(
                              (step.verification || []).length === 0
                                ? [div().text_size(10.5).text_color("#64748b").child("No verification gates (optional)")]
                                : (step.verification || []).map((g, gIdx) => {
                                    const curVal = g.type === "deterministic" ? g.command : g.type === "judge" ? g.rubric : g.message;
                                    const headerText = g.type === "deterministic" ? "Shell Command" : g.type === "judge" ? "AI Review (Rubric)" : "Human Approval";
                                    const headerCol = g.type === "deterministic" ? "#34d399" : g.type === "judge" ? "#60a5fa" : "#fbbf24";
                                    return v_flex().id(`gt-${step.id}-${gIdx}`).gap(4).p(8).rounded(8).bg("#0f1116")
                                      .child(
                                        h_flex().justify_between().items_center()
                                          .child(div().text_size(11).text_color(headerCol).child(headerText))
                                          .child(div().id(`rm-g-${step.id}-${gIdx}`).text_color("#f87171").cursor_pointer().px(4).on_click((_, cx) => this.mutateDoc((d) => { d.steps[idx].verification.splice(gIdx, 1); }, cx)).child("✕"))
                                      )
                                      .child(this.inlineField(`g-in-${step.id}-${gIdx}`, "gate", step.id, gIdx, curVal || "", g.type === "deterministic" ? "e.g. npm run build && npm test" : g.type === "judge" ? "Criteria for AI reviewer…" : "Message shown to human reviewer…"));
                                  })
                            )
                        )
                        // 5. Outputs
                        .child(
                          v_flex().gap(5)
                            .child(
                              h_flex().justify_between().items_center().flex_wrap().gap(4)
                                .child(this.sectionLabel("5. Outputs"))
                                .child(
                                  h_flex().gap(5).items_start()
                                    .when(modifiableInputs.length > 0, (r) =>
                                      r.child(
                                        this.dropdown(`modin-${step.id}`, "", modifyInputOpts, (val, cx) => this.addOutput(idx, "update", val, cx), { placeholder: "+ Modify input…", minW: 130 })
                                      )
                                    )
                                    .child(this.pill(`out-n-${step.id}`, "+ New file", false, (_, cx) => this.addOutput(idx, "create", "", cx)))
                                )
                            )
                            .children(
                              (step.outputs || []).length === 0
                                ? [div().text_size(10.5).text_color("#64748b").child("No named output files (produces workspace/git changes)")]
                                : (step.outputs || []).map((o, oIdx) => {
                                    const isUpdate = o.mode === "update";
                                    return v_flex().id(`out-${step.id}-${oIdx}`).gap(5).p(8).rounded(8).bg("#0f1116")
                                      .child(
                                        h_flex().justify_between().items_center().gap(6)
                                          .child(div().px(6).py(2).rounded(5).bg(isUpdate ? "#3b82f622" : "#16181d").text_size(10).text_color(isUpdate ? "#93c5fd" : "#848c99").child(isUpdate ? "Updates input (locked)" : "New output file"))
                                          .child(div().id(`rm-o-${step.id}-${oIdx}`).text_color("#f87171").cursor_pointer().px(4).on_click((_, cx) => this.mutateDoc((d) => { d.steps[idx].outputs.splice(oIdx, 1); }, cx)).child("✕"))
                                      )
                                      .child(this.renderThreePartFilename(step.id, idx, "outputs", oIdx, o, vars, isUpdate))
                                      .when(!isUpdate, (r) =>
                                        r.child(
                                          h_flex().gap(5).items_center()
                                            .child(
                                              div().id(`out-dir-${step.id}-${oIdx}`).flex_1().min_w(0).truncate().px(7).py(3).rounded(5).bg("#16181d").text_size(10).text_color(o.dir ? "#f3f4f6" : "#848c99").cursor_pointer()
                                                .on_click((_, cx) => cx.spawn((cx) => this.browseArtifactDir(idx, "outputs", oIdx, cx)))
                                                .child(`Save dir: ${o.dir || doc.workspace?.dir || "Workflow default — click to pick save folder"}`)
                                            )
                                            .when(Boolean(o.dir), (c) => c.child(this.pill(`out-dc-${step.id}-${oIdx}`, "✕", false, (_, cx) => this.mutateDoc((d) => { delete d.steps[idx].outputs[oIdx].dir; }, cx))))
                                        )
                                      );
                                  })
                            )
                        )
                        // Next step (on pass) + Retry loops unified footer (exact 1:1 match to index.html lines 7145-7155!)
                        .child(
                          v_flex().gap(6).pt(6).border_t_1().border_color(t.border)
                            .child(
                              h_flex().justify_between().items_center().flex_wrap().gap(4)
                                .child(div().text_size(11.5).text_color("#34d399").child("Next step (on pass)"))
                                .child(
                                  h_flex().gap(5)
                                    .child(
                                      div().id(`add-cond-${step.id}`).px(7).py(3).rounded(6).bg("#05966922").border_1().border_color("#34d39966").text_size(10.5).text_color("#34d399").cursor_pointer()
                                        .on_click((_, cx) => this.addConditionalBranch(idx, cx))
                                        .child("+ Add condition")
                                    )
                                    .child(
                                      div().id(`add-fail-${step.id}`).px(7).py(3).rounded(6).bg("#dc262622").border_1().border_color("#f8717166").text_size(10.5).text_color("#fca5a5").cursor_pointer()
                                        .on_click((_, cx) => this.addFailLoop(idx, cx))
                                        .child("↺ Add retry loop")
                                    )
                                )
                            )
                            .children(
                              isPassArray
                                ? passEdges.map((br, bIdx) => renderPassBranchBox(br, bIdx, true))
                                : [renderPassBranchBox(passEdges[0] || { goto: "END" }, 0, false)]
                            )
                            .when(failList.length > 0, (fr) =>
                              fr.children(
                                failList.map((fe, fIdx) => {
                                    const isTerm = TERMINAL_STATES.has(fe.goto);
                                    const injectEntries = fe.inject ? Object.entries(fe.inject) : [];
                                    const curInject = injectEntries[0]?.[1] || "__none__";
                                    return v_flex().id(`fail-${step.id}-${fIdx}`).gap(7).p(9).rounded(9).bg("#dc262618").border_1().border_color("#f8717133")
                                      .child(
                                        h_flex().justify_between().items_center()
                                          .child(div().text_size(11).text_color("#fca5a5").child(`↺ ${isTerm ? "Fail transition" : "Retry loop"}`))
                                          .child(
                                            div().id(`rm-f-${step.id}-${fIdx}`).text_size(10.5).text_color("#fca5a5").cursor_pointer()
                                              .on_click((_, cx) => {
                                                this.mutateDoc((d) => {
                                                  const arr = getEdges(d.steps[idx].transitions?.on_fail);
                                                  arr.splice(fIdx, 1);
                                                  if (arr.length === 0) delete d.steps[idx].transitions.on_fail;
                                                  else d.steps[idx].transitions.on_fail = arr.length === 1 ? arr[0] : arr;
                                                }, cx);
                                              })
                                              .child("Remove")
                                          )
                                      )
                                      .child(
                                        h_flex().gap(6).items_start().w_full()
                                          .child(
                                            v_flex().flex_1().min_w(0).gap(3)
                                              .child(this.subLabel("Loop back to"))
                                              .child(
                                                this.dropdown(`fgoto-${step.id}-${fIdx}`, fe.goto || "HUMAN_ESCALATION", failTargetOpts, (val, cx) => {
                                                  this.mutateDoc((d) => {
                                                    const arr = getEdges(d.steps[idx].transitions?.on_fail);
                                                    arr[fIdx].goto = val;
                                                    if (!TERMINAL_STATES.has(val)) {
                                                      arr[fIdx].bounds = arr[fIdx].bounds || { max: 2 };
                                                      arr[fIdx].onExhausted = arr[fIdx].onExhausted || { goto: "HUMAN_ESCALATION" };
                                                      const ts = d.steps.find((x) => x.id === val);
                                                      if (ts && !ts.retry_instruction) ts.retry_instruction = RETRY_LINE;
                                                    }
                                                  }, cx);
                                                }, { fullWidth: true })
                                              )
                                          )
                                          .when(!isTerm, (r) =>
                                            r.child(
                                              v_flex().w(110).gap(3)
                                                .child(this.subLabel("Max retries"))
                                                .child(
                                                  h_flex().items_center().gap(4)
                                                    .child(this.pill(`fmm-${step.id}-${fIdx}`, "−", false, (_, cx) => this.mutateDoc((d) => { const arr = getEdges(d.steps[idx].transitions.on_fail); arr[fIdx].bounds = { max: Math.max(1, (arr[fIdx].bounds?.max ?? 2) - 1) }; }, cx)))
                                                    .child(div().flex_1().text_size(11).text_color("#fca5a5").child(`${fe.bounds?.max ?? 2}x`))
                                                    .child(this.pill(`fmp-${step.id}-${fIdx}`, "+", false, (_, cx) => this.mutateDoc((d) => { const arr = getEdges(d.steps[idx].transitions.on_fail); arr[fIdx].bounds = { max: Math.min(10, (arr[fIdx].bounds?.max ?? 2) + 1) }; }, cx)))
                                                )
                                            )
                                          )
                                      )
                                      .when(!isTerm, (r) =>
                                        r
                                          .child(
                                            h_flex().gap(6).items_start().w_full()
                                              .child(
                                                v_flex().flex_1().min_w(0).gap(3)
                                                  .child(this.subLabel("Inject on retry"))
                                                  .child(
                                                    this.dropdown(`finj-${step.id}-${fIdx}`, curInject, injectSourceOpts, (val, cx) => {
                                                      this.mutateDoc((d) => {
                                                        const arr = getEdges(d.steps[idx].transitions.on_fail);
                                                        if (val === "__none__") delete arr[fIdx].inject;
                                                        else {
                                                          const slot = val.startsWith("outputs.") ? val.slice(8) : "error.log";
                                                          arr[fIdx].inject = { [slot]: val };
                                                        }
                                                      }, cx);
                                                    }, { fullWidth: true })
                                                  )
                                              )
                                              .child(
                                                v_flex().flex_1().min_w(0).gap(3)
                                                  .child(this.subLabel("On limit reached"))
                                                  .child(
                                                    this.dropdown(`fexh-${step.id}-${fIdx}`, fe.onExhausted?.goto || "HUMAN_ESCALATION", exhaustedOpts, (val, cx) => {
                                                      this.mutateDoc((d) => { getEdges(d.steps[idx].transitions.on_fail)[fIdx].onExhausted = { goto: val }; }, cx);
                                                    }, { fullWidth: true })
                                                  )
                                              )
                                          )
                                          .child(
                                            h_flex().gap(6).items_start().w_full()
                                              .child(
                                                v_flex().flex_1().min_w(0).gap(3)
                                                  .child(this.subLabel("↑ Escalate model on retry"))
                                                  .child(
                                                    this.dropdown(`fesm-${step.id}-${fIdx}`, fe.escalate?.model || "", escModelOpts, (val, cx) => {
                                                      this.mutateDoc((d) => {
                                                        const e = getEdges(d.steps[idx].transitions.on_fail)[fIdx];
                                                        e.escalate = { ...(e.escalate || {}), model: val || undefined };
                                                      }, cx);
                                                    }, { fullWidth: true })
                                                  )
                                              )
                                              .child(
                                                v_flex().flex_1().min_w(0).gap(3)
                                                  .child(this.subLabel("↑ Escalate effort on retry"))
                                                  .child(
                                                    this.dropdown(`fese-${step.id}-${fIdx}`, fe.escalate?.effort || "", escEffortOpts, (val, cx) => {
                                                      this.mutateDoc((d) => {
                                                        const e = getEdges(d.steps[idx].transitions.on_fail)[fIdx];
                                                        e.escalate = { ...(e.escalate || {}), effort: val || undefined };
                                                      }, cx);
                                                    }, { fullWidth: true })
                                                  )
                                              )
                                          )
                                      )
                                      .when(failList.length > 1 || Boolean(fe.when), (r) =>
                                        r.child(
                                          v_flex().gap(3)
                                            .child(this.subLabel("Condition (when)"))
                                            .child(this.inlineField(`fwh-${step.id}-${fIdx}`, "fail_when", step.id, fIdx, fe.when || "", "e.g. outputs.test_report.root_cause == 'implementation_bug'"))
                                        )
                                      );
                                  })
                              )
                            )
                        )
                    )
                  );

                  return stepCard;
                };

                return renderTree.items.flatMap((item, itemIdx) => {
                  const nextItem = renderTree.items[itemIdx + 1] || null;
                  if (item.type === "step") {
                    const step = steps[item.stepIndex];
                    if (!step) return [];
                    const idx = item.stepIndex;
                    const outRows = [];

                    if (item.joinBanner) {
                      const jb = item.joinBanner;
                      outRows.push(
                        h_flex().id(`b-join-${step.id}`).w_full().max_w(500).items_center().gap(8).pt(8).pb(4)
                          .child(div().flex_1().h(1).bg("#242832"))
                          .child(div().text_size(11).text_color("#94a3b8").child(`Join (${jb.joinMode}) · ${jb.fromStepNames.join(", ")}`))
                          .child(div().flex_1().h(1).bg("#242832"))
                      );
                    }

                    const stepCard = buildStepCard(step, idx, { compact: false });
                    const cardRow = h_flex().id(`b-row-${step.id}`).w_full().max_w(500 + leftGutterW + gutterW).items_stretch().justify_center()
                      .when(leftGutterW > 0, (r) => r.child(renderLeftSkipGutter(`c-${idx}`, idx, false)))
                      .child(stepCard)
                      .when(gutterW > 0, (r) => r.child(renderGutter(`c-${idx}`, idx, false)));
                    outRows.push(cardRow);

                    const nextIsForkFromHere = nextItem && nextItem.type === "fork" && nextItem.sourceStepId === step.id;
                    if (nextIsForkFromHere) {
                      outRows.push(
                        h_flex().id(`b-fstem-${step.id}`).w_full().max_w(500).justify_center().py(1)
                          .child(div().w(1).h(12).bg("#242832"))
                      );
                    } else {
                      const nextStep = nextItem && nextItem.type === "step" ? steps[nextItem.stepIndex] : null;
                      const curPassEdges = getEdges(step.transitions?.on_pass);
                      const linksDirectlyToNext = Boolean(nextStep && curPassEdges.some((e) => e && e.goto === nextStep.id));
                      const nextLabel = itemIdx < renderTree.items.length - 1 ? (linksDirectlyToNext ? "+ Insert Step" : "+ Add Step") : "+ Add Next Step";
                      const betweenInner = h_flex().id(`b-conn-${step.id}`).w_full().max_w(500).items_center().gap(8).py(5)
                        .child(div().flex_1().h(1).bg("#242832"))
                        .child(this.pill(`ins-mid-${idx}`, nextLabel, false, (_, cx) => this.insertStepAt(idx + 1, cx)))
                        .child(div().flex_1().h(1).bg("#242832"));
                      const betweenRow = h_flex().id(`b-brow-${step.id}`).w_full().max_w(500 + leftGutterW + gutterW).items_stretch().justify_center()
                        .when(leftGutterW > 0, (r) => r.child(renderLeftSkipGutter(`b-${idx}`, idx, true)))
                        .child(betweenInner)
                        .when(gutterW > 0, (r) => r.child(renderGutter(`b-${idx}`, idx, true)));
                      outRows.push(betweenRow);
                    }
                    return outRows;
                  }

                  // Fork Card + per-Branch Cards with uniform tinted 1px border & soft tint from core/builder-core.js
                  const rawFilter = this.forkFilter[item.id];
                  const activeFilter =
                    typeof rawFilter === "number" && rawFilter >= 0 && rawFilter < item.branches.length
                      ? rawFilter
                      : "all";
                  const visibleBranches =
                    activeFilter === "all" ? item.branches : [item.branches[activeFilter]].filter(Boolean);

                  const renderBranchSection = (br) => {
                    const tone = BRANCH_TONES[br.index % BRANCH_TONES.length];
                    const branchCards = [];
                    if (br.isDirectBypass) {
                      branchCards.push(
                        v_flex().id(`b-byp-${item.id}-${br.index}`).py(6).gap(2)
                          .child(div().text_size(11.5).text_color("#cbd5e1").child(`Direct to ${br.exitTargetName}`))
                          .when(Boolean(br.condition), (el) => el.child(div().text_size(10.5).text_color("#848c99").child(`when: ${br.condition}`)))
                      );
                    } else {
                      br.stepIndices.forEach((sIdx, pos) => {
                        const s = steps[sIdx];
                        if (!s) return;
                        branchCards.push(buildStepCard(s, sIdx, { compact: false }));
                        if (pos < br.stepIndices.length - 1) {
                          branchCards.push(
                            h_flex().id(`b-bins-${item.id}-${br.index}-${pos}`).w_full().items_center().gap(6).py(4)
                              .child(div().flex_1().h(1).bg("#242832"))
                              .child(this.pill(`ins-br-${sIdx}`, "+ Insert Step", false, (_, cx) => this.insertStepAt(sIdx + 1, cx)))
                              .child(div().flex_1().h(1).bg("#242832"))
                          );
                        } else {
                          branchCards.push(
                            h_flex().id(`b-badd-${item.id}-${br.index}`).w_full().items_center().gap(6).py(4)
                              .child(div().flex_1().h(1).bg("#242832"))
                              .child(this.pill(`ins-brend-${sIdx}`, "+ Add Step to Branch", false, (_, cx) => this.insertStepAt(sIdx + 1, cx)))
                              .child(div().flex_1().h(1).bg("#242832"))
                          );
                        }
                      });
                    }

                    return v_flex().id(`b-br-${item.id}-${br.index}`).w_full().rounded(10).bg(tone.bgHex).border_1().border_color(tone.borderHex).p(9).gap(7)
                      .child(
                        h_flex().items_center().justify_between().gap(6).px(2)
                          .child(
                            h_flex().items_center().gap(6).min_w(0).flex_1()
                              .child(div().size(6).rounded_full().bg(tone.dot).flex_none())
                              .child(div().text_size(11).text_color("#848c99").flex_none().child(`Branch ${br.index + 1} ·`))
                              .child(div().text_size(11.5).text_color("#e5e7eb").truncate().child(br.label))
                          )
                          .when(Boolean(br.condition), (el) => el.child(div().text_size(10.5).text_color("#848c99").truncate().child(br.condition)))
                      )
                      .child(v_flex().w_full().gap(4).children(branchCards))
                      .child(
                        h_flex().justify_end().px(2)
                          .child(
                            div().text_size(10.5).text_color("#848c99")
                              .child(item.joinStepId ? `→ ${item.joinStepName || item.joinStepId}` : `→ ${br.exitTargetName || "END"}`)
                          )
                      );
                  };

                  const forkBox = v_flex().id(`b-fork-${item.id}`).w_full().max_w(524).rounded(12).bg("#0f1117").border_1().border_color(t.border).p(11).gap(10).my(4)
                    .child(
                      v_flex().gap(7)
                        .child(
                          div().px(2).text_size(11.5).text_color("#94a3b8")
                            .child(`${item.kind === "parallel" ? "Parallel" : "Conditional"} from ${item.sourceStepName} · ${item.branches.length} branches`)
                        )
                        .child(
                          h_flex().w_full().items_center().gap(5).flex_wrap()
                            .child(
                              this.pill(`ftab-${item.id}-all`, `All (${item.totalStepCount})`, activeFilter === "all", (_, cx) => {
                                this.forkFilter[item.id] = "all";
                                cx.notify();
                              }, true)
                            )
                            .children(
                              item.branches.map((br) => {
                                const tone = BRANCH_TONES[br.index % BRANCH_TONES.length];
                                const isSelTab = activeFilter === br.index;
                                return h_flex().id(`ftab-${item.id}-${br.index}`).items_center().gap(5).px(8).py(3).rounded(6).cursor_pointer()
                                  .bg(isSelTab ? "#1d222c" : "#14171e")
                                  .border_1().border_color(isSelTab ? "#475569" : t.border)
                                  .on_click((_, cx) => {
                                    this.forkFilter[item.id] = br.index;
                                    cx.notify();
                                  })
                                  .child(div().size(6).rounded_full().bg(tone.dot))
                                  .child(div().text_size(10.5).text_color(isSelTab ? "#f3f4f6" : "#94a3b8").child(`${br.label} (${br.stepIds.length})`));
                              })
                            )
                        )
                    )
                    .child(
                      v_flex().id(`b-frows-${item.id}`).w_full().gap(10).children(visibleBranches.map(renderBranchSection))
                    );

                  return [forkBox];
                });
              })()
            )
        )
      )
      // Delete Step Confirmation Modal (exact 1:1 with index.html window.confirm!)
      .when(this.pendingDeleteIdx !== null && steps[this.pendingDeleteIdx], (el) => {
        const delIdx = this.pendingDeleteIdx;
        const delStep = steps[delIdx];
        const delLabel = delStep?.name || delStep?.id || `Step ${delIdx + 1}`;
        return el.child(
          div().id("b-del-backdrop").absolute().inset_0().bg("#00000088").flex().items_center().justify_center().p(16)
            .child(
              v_flex().id("b-del-modal").w(360).rounded(12).bg("#16181d").border_1().border_color("#f8717166").p(16).gap(12).shadow_lg()
                .child(div().text_size(13).text_color("#f3f4f6").child(`Delete "${delLabel}" (${delStep?.id})?`))
                    .child(div().text_size(11.5).text_color("#94a3b8").child("Connected transitions and retry loops will be updated."))
                    .child(
                      h_flex().justify_end().gap(8).pt(4)
                        .child(
                          div().id("b-del-cancel").px(12).py(6).rounded(7).bg("#1d2027").border_1().border_color(t.border).text_size(11).text_color("#d1d5db").cursor_pointer()
                            .hover((s) => s.bg("#242832"))
                            .on_click((_, cx) => {
                              this.pendingDeleteIdx = null;
                              cx.notify();
                            })
                            .child("Cancel")
                        )
                        .child(
                          div().id("b-del-confirm").px(12).py(6).rounded(7).bg("#dc2626").text_size(11).text_color("#ffffff").cursor_pointer()
                            .hover((s) => s.bg("#ef4444"))
                            .on_click((_, cx) => {
                              this.pendingDeleteIdx = null;
                              this.deleteStep(delIdx, cx);
                            })
                            .child("Delete")
                        )
                    )
                )
            );
          })
          // Export Modal (Runtime / A2UI / OpenUI from shared core/builder-core.js)
          .when(this.exportModalOpen, (el) => {
            const tab = this.exportTab || "runtime";
            const exportContent =
              tab === "a2ui"
                ? compileWorkflowToA2UI(doc)
                : tab === "openui"
                ? compileWorkflowToOpenUI(doc)
                : buildRuntimeInstallSummary(doc, activeRuntimeId);
            return el.child(
              div().id("b-exp-backdrop").absolute().inset_0().bg("#00000088").flex().items_center().justify_center().p(16)
                .child(
                  v_flex().id("b-exp-modal").w(540).max_h(520).rounded(12).bg("#16181d").border_1().border_color(t.border).p(16).gap(10).shadow_lg()
                    .child(
                      h_flex().justify_between().items_center()
                        .child(div().text_size(13).text_color("#f3f4f6").child("Export Workflow"))
                        .child(
                          div().id("b-exp-close").px(8).py(3).rounded(6).bg("#1d2027").text_size(11).text_color("#94a3b8").cursor_pointer()
                            .on_click((_, cx) => {
                              this.exportModalOpen = false;
                              cx.notify();
                            })
                            .child("✕")
                        )
                    )
                    .child(
                      h_flex().gap(6)
                        .child(this.pill("b-exp-rt", "Runtime", tab === "runtime", (_, cx) => { this.exportTab = "runtime"; cx.notify(); }, true))
                        .child(this.pill("b-exp-a2ui", "A2UI", tab === "a2ui", (_, cx) => { this.exportTab = "a2ui"; cx.notify(); }, true))
                        .child(this.pill("b-exp-openui", "OpenUI", tab === "openui", (_, cx) => { this.exportTab = "openui"; cx.notify(); }, true))
                    )
                    .child(
                      div().id("b-exp-scroll").flex_1().min_h(220).max_h(340).rounded(8).bg("#0f1116").border_1().border_color(t.border).p(10).overflow_y_scroll()
                        .child(div().text_size(10.5).text_color("#cbd5e1").child(exportContent))
                    )
                    .child(
                      h_flex().justify_end().gap(8)
                        .when(tab === "runtime", (r) =>
                          r.child(
                            div().id("b-exp-install").px(12).py(6).rounded(7).bg("#10b981").text_size(11).text_color("#ffffff").cursor_pointer()
                              .on_click((_, cx) => cx.spawn((cx) => this.installToProject(doc, activeRuntimeId, cx)))
                              .child("Install to Project")
                          )
                        )
                        .child(
                          div().id("b-exp-save").px(12).py(6).rounded(7).bg("#3b82f6").text_size(11).text_color("#ffffff").cursor_pointer()
                            .on_click((_, cx) => cx.spawn((cx) => this.exportToFile(doc, activeRuntimeId, cx)))
                            .child("Save to File…")
                        )
                    )
                )
            );
          });
      }

  async resetWorkflow(cx) {
    const st = getState();
    if (st.filePath) {
      await this.openWorkflowByPath(st.filePath, cx, { folder: st.loadedFolder, files: st.folderFiles });
      notify({ title: "AgenticWorkflow", body: "Restored workflow from disk." });
      return;
    }
    this.newBlankWorkflow(cx);
  }

  async formatYamlTab(cx) {
    const ok = await this.applyYamlEdits(cx);
    if (ok !== false) {
      const st = getState();
      if (st.doc) this.syncYamlEditorFromDoc(st.doc);
      notify({ title: "AgenticWorkflow", body: "YAML formatted." });
      cx.notify();
    }
  }

  async installToProject(doc, runtimeId, cx) {
    if (checking()) return;
    const st = getState();
    let targetDir = String(doc?.workspace?.dir || st.loadedFolder || "").trim();
    if (!targetDir) {
      targetDir = String((await pickFolder({ prompt: "Choose project directory to install workflow & per-step commands" })) || "").trim();
    }
    if (!targetDir) return;
    targetDir = targetDir.replace(/\/+$/, "");
    if (targetDir.endsWith("/.agenticWorkflows") || targetDir.endsWith("/local-workflows")) {
      targetDir = targetDir.replace(/\/(\.agenticWorkflows|local-workflows)$/, "");
    }
    const wfId = slugify(doc?.metadata?.id || "workflow").replace(/_/g, "-");
    const yamlText = serializeYaml(doc);
    const wfPath = `${targetDir}/.agenticWorkflows/${wfId}.yaml`;
    const wr = await exec(NODE_BIN, [`${REPO_ROOT}/scripts/yaml-json.mjs`, "write", wfPath, yamlText]);
    if (wr.code !== 0) {
      notify({ title: "AgenticWorkflow", body: `Failed to write ${wfPath}: ${wr.stderr || wr.stdout}` });
      return;
    }
    const rt = runtimeId && runtimeId !== "portable" ? runtimeId : "claude-code";
    const inst = await exec(NODE_BIN, [
      `${REPO_ROOT}/scripts/install-workflow.mjs`,
      "--runtime", rt,
      "--workflow", wfPath,
      "--target", targetDir,
      "--skip-validate",
    ]);
    if (inst.code !== 0) {
      notify({ title: "AgenticWorkflow", body: `Install failed: ${inst.stderr || inst.stdout}` });
      return;
    }
    if (["claude-code", "codex", "antigravity", "opencode", "hermes", "kiro"].includes(rt)) {
      await exec(NODE_BIN, [`${REPO_ROOT}/scripts/install-skill.mjs`, "--provider", rt, "--target", targetDir]);
    }
    notify({ title: "AgenticWorkflow", body: `Installed "${doc?.metadata?.name || wfId}" + per-step commands for ${rt} into ${targetDir}` });
    this.exportModalOpen = false;
    cx.notify();
  }

  async exportToFile(doc, runtimeId, cx) {
    const folder = await pickFolder({ prompt: "Choose folder to export workflow" });
    if (!folder) return;
    const wfId = slugify(doc?.metadata?.id || "workflow").replace(/_/g, "-");
    const tab = this.exportTab || "runtime";
    const ext = tab === "a2ui" ? ".a2ui.json" : tab === "openui" ? ".openui" : ".install.md";
    const content =
      tab === "a2ui"
        ? compileWorkflowToA2UI(doc)
        : tab === "openui"
        ? compileWorkflowToOpenUI(doc)
        : buildRuntimeInstallSummary(doc, runtimeId);
    const outPath = `${String(folder).replace(/\/+$/, "")}/${wfId}${ext}`;
    await writeTextFile(outPath, `${content}\n`);
    notify({ title: "AgenticWorkflow", body: `Exported to ${outPath}` });
    this.exportModalOpen = false;
    cx.notify();
  }
}
