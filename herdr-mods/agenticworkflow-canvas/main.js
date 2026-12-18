import { View, div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, Popup, TextView, Scrollbar } from "gpui-base";
import {
  theme,
  spaces,
  panes,
  terminals,
  focused,
  home,
  run,
  hc,
  exec,
  readTextFile,
  pickFiles,
  pickFolder,
  shared,
  setShared,
  checking,
  notify,
} from "herdr";
import {
  buildFlowLayout,
  CARD_W,
  CARD_H,
  RUNNING_BORDER_ANIM,
  CANVAS_ZOOM_BOUNDS,
  stepCardRunActionMeta,
} from "./flow-layout.js";
import { getHerdrPalette, getFlowToneColors, getFlowPillStyles, getStepStatusStyle } from "./shared-ui.js";
import { REPO_ROOT, AWF_BIN, SHELL_BIN, SPEC_VERSION } from "./config.js";

const STATE_KEY = "agenticworkflow.state";

function joinPosix(base, rel) {
  const r = String(rel || "").trim();
  if (!r) return String(base || ".");
  if (r.startsWith("/")) return r;
  const b = String(base || ".").replace(/\/+$/, "");
  const parts = [];
  if (b && b !== ".") parts.push(...b.split("/").filter(Boolean));
  for (const seg of r.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return (b.startsWith("/") ? "/" : "") + parts.join("/");
}

function getStepProviderBadgeLabel(step, runtimeProfiles) {
  const raw = String(step?.executor?.provider || step?.executor?.runtime || "").trim();
  if (!raw) return "";
  const low = raw.toLowerCase();
  const matched = Object.values(runtimeProfiles || {}).find((p) => {
    const id = String(p?.id || "").toLowerCase();
    const name = String(p?.name || "").toLowerCase();
    const sn = String(p?.shortName || "").toLowerCase();
    return id === low || name === low || sn === low;
  });
  return matched?.shortName || matched?.name || matched?.id || raw;
}

async function safeReadFile(absPath) {
  if (!absPath) return null;
  try {
    return await readTextFile(absPath);
  } catch (_) {
    return null;
  }
}

function makeRunId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `run_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function summarizeOutputsContext(outCtx) {
  const byName = outCtx?.byName || {};
  const entries = Object.entries(byName);
  if (entries.length === 0) return "";
  const seen = new Set();
  const parts = [];
  for (const [name, val] of entries) {
    if (seen.has(val)) continue;
    seen.add(val);
    let body = "";
    if (typeof val === "string") body = val;
    else if (val && typeof val === "object" && typeof val.text === "string") body = val.text;
    else {
      try {
        body = JSON.stringify(val, null, 2);
      } catch (_) {
        body = String(val);
      }
    }
    parts.push(`### ${name}\n${body.slice(0, 1500)}`);
  }
  return parts.join("\n\n");
}

const DEFAULT_DEMO_WORKFLOW = {
  specVersion: SPEC_VERSION,
  kind: "AgenticWorkflow",
  metadata: { id: "new-workflow", name: "Untitled Workflow", version: "0.1.0" },
  workspace: { dir: "", variables: [] },
  steps: [
    {
      id: "step_1",
      name: "Step 1",
      trigger: { type: "manual" },
      executor: { agent: "orchestrator", model: "orchestrator", effort: "medium" },
      verification: [],
      outputs: [],
      transitions: { on_pass: { goto: "END" } },
      instructions: "",
    },
  ],
};

function getEdges(val) {
  if (!val) return [];
  return Array.isArray(val) ? val : [val];
}

function computeLayers(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return [];
  const stepMap = new Map(steps.map((s) => [s.id, s]));
  const rank = new Map();
  steps.forEach((s) => rank.set(s.id, 0));

  for (let pass = 0; pass < steps.length + 2; pass++) {
    let changed = false;
    for (const s of steps) {
      const r = rank.get(s.id) ?? 0;
      for (const e of getEdges(s.transitions?.on_pass)) {
        const targets = Array.isArray(e?.parallel) ? e.parallel : e?.goto ? [e.goto] : [];
        for (const t of targets) {
          if (!stepMap.has(t)) continue;
          if ((rank.get(t) ?? 0) < r + 1) {
            rank.set(t, r + 1);
            changed = true;
          }
        }
      }
    }
    if (!changed) break;
  }

  const maxR = Math.max(0, ...Array.from(rank.values()));
  const layers = [];
  for (let r = 0; r <= maxR; r++) {
    const group = steps.filter((s) => (rank.get(s.id) ?? 0) === r);
    if (group.length > 0) layers.push(group);
  }
  return layers;
}

function getOrInitSharedState() {
  let st = shared(STATE_KEY);
  if (!st || !st.doc) {
    st = {
      filePath: "",
      doc: DEFAULT_DEMO_WORKFLOW,
      selectedStepId: DEFAULT_DEMO_WORKFLOW.steps[0]?.id || null,
      mode: "dry-run", // dry-run | live
      runStatus: "idle", // idle | running | paused | done
      stepStatus: {}, // stepId -> idle | running | blocked | passed | waiting_human | failed
      stepTerminals: {}, // stepId -> { address, name, runtime, label, tabs?: [...] }
      stepEscalation: {}, // stepId -> escalation reason string when paused on HUMAN_ESCALATION
      varValues: {},
      logs: [],
      revision: 1,
    };
    setShared(STATE_KEY, st);
  }
  return st;
}

function updateSharedState(patch) {
  const prev = getOrInitSharedState();
  const next = { ...prev, ...patch, revision: (prev.revision || 0) + 1 };
  setShared(STATE_KEY, next);
  return next;
}

function appendLog(stepId, msg, level = "info") {
  const prev = getOrInitSharedState();
  const ts = new Date().toTimeString().slice(0, 8);
  const logs = [...(prev.logs || []).slice(-40), { ts, stepId, msg, level }];
  updateSharedState({ logs });
}

export default class AgenticWorkflowCanvas extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.pendingHumans = new Map();
    this.liveResolvers = new Map();
    this.liveResolverSeq = 0;
    this.abortRequested = false;
    this.varInputs = new Map();
    this.varSyncPending = false;
    this.syncingInputs = false;
    this.dynamicVariableOptions = {};
    this.dynamicVariableDirs = {};
    this.dynamicVarResolveSig = "";
    this.filesDrawerOpen = false;
    this.filesStepId = null;
    this.filesData = null;
    this.filesLoading = false;
    this.filesSeq = 0;
    this.previewArtifact = null;
    this.previewSeq = 0;
    this.rejectInput = InputState.new({ value: "", placeholder: "Reject comment (optional)…" });
    this.resumableCheckpoint = null;
    this.activeDetachedRun = null;
    this.runSeq = 0;
    this.autoScheduleEnabled = false;
    this.scheduleLoopSeq = 0;
    this.lastCronFireKey = "";
    this.direction = "TD";
    this.viewMode = "flow";
    this.zoom = CANVAS_ZOOM_BOUNDS.defaultZoom;
    this.panX = 0;
    this.panY = 0;
    this.viewW = 760;
    this.viewH = 680;
    this.liveCliBinary = "";
    this.runtimeBinaries = {};
    this.runtimeProfiles = {};
    this.runtimeOrder = [];
    this.fileMenuOpen = false;
    this.providerMenuOpen = false;
    this.triggersMenuOpen = false;
    this.discoveredTriggers = { schedules: [], webhooks: [] };
    this.borderPhase = 0;
    this.borderTickerRunning = false;
    this.logHeight = 136;
    this.dragLogResize = null;
    this.dragScroll = null;
    this.lastCenteredStepId = null;
    this.flowLayout = null;
    this.lastLayoutKey = "";
    this.layoutInFlight = false;
    this.svgSeq = 0;
    const initSt = getOrInitSharedState();
    this.syncVarInputs(initSt.doc, initSt.varValues || {}, cx, { syncValues: true });

    if (checking()) return;

    // Load runtime provider catalog + host env-profile.json for Provider switcher & Live CLI binary
    cx.spawn(async (cx) => {
      try {
        let regRuntimes = {};
        try {
          const regRaw = await readTextFile(`${REPO_ROOT}/spec/runtime-profiles.json`);
          regRuntimes = JSON.parse(regRaw).runtimes || {};
        } catch (_) {}
        let prof = {};
        try {
          const raw = await readTextFile(`${REPO_ROOT}/env-profile.json`);
          prof = JSON.parse(raw);
        } catch (_) {}

        const merged = {};
        const bins = {};
        const allIds = [...new Set([...Object.keys(regRuntimes), ...Object.keys(prof.runtimes || {})])];
        allIds.forEach((id) => {
          const base = regRuntimes[id] || {};
          const ov = prof.runtimes?.[id] || {};
          const bin = ov.resolvedPath || ov.binary || null;
          if (bin) bins[id] = bin;
          merged[id] = {
            id,
            shortName: ov.shortName || base.shortName || base.name || id,
            detected: Boolean(ov.detected),
            binary: bin,
            models: Array.isArray(ov.models) ? ov.models : Array.isArray(base.models) ? base.models : [],
            efforts: Array.isArray(ov.efforts) ? ov.efforts : Array.isArray(base.efforts) ? base.efforts : [],
            agents: Array.isArray(ov.agents) ? ov.agents : [],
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
        this.runtimeBinaries = bins;
        const defRt = prof.runtimes?.[prof.defaultRuntime];
        if (defRt?.resolvedPath || defRt?.binary) this.liveCliBinary = defRt.resolvedPath || defRt.binary;
        else {
          const firstWithBin = Object.values(prof.runtimes || {}).find((rt) => rt?.detected && (rt?.resolvedPath || rt?.binary));
          if (firstWithBin?.resolvedPath || firstWithBin?.binary) this.liveCliBinary = firstWithBin.resolvedPath || firstWithBin.binary;
        }
        const cur = getOrInitSharedState();
        if (!cur.selectedRuntime) {
          const defaultId = prof.defaultRuntime && merged[prof.defaultRuntime] ? prof.defaultRuntime : order[0] || "portable";
          updateSharedState({ selectedRuntime: defaultId });
        }
        cx.notify();
      } catch (_) {}
    });

    // Auto-discover workflow YAML using awf yaml scan
    cx.spawn(async (cx) => {
      const st = getOrInitSharedState();
      if (st.filePath) {
        this.syncVarInputs(st.doc, st.varValues || {}, cx, { syncValues: true });
        await this.checkResumableCheckpoint(st.doc, st.filePath, this.resolveWorkingDir(st), cx);
        return;
      }
      const space = spaces().find((s) => s.active);
      const cwd = panes().find((p) => p.focused)?.cwd || space?.folder || "";
      // Auto-discover workflows: <cwd>/.agenticWorkflows -> local-workflows -> workflow.yaml -> examples
      const scanDirs = [
        cwd ? `${cwd}/.agenticWorkflows` : null,
        cwd ? `${cwd}/local-workflows` : null,
        `${REPO_ROOT}/.agenticWorkflows`,
        `${REPO_ROOT}/local-workflows`,
      ].filter(Boolean);
      const localCandidates = [];
      for (const dir of scanDirs) {
        const scanned = await this.scanFolder(dir);
        if (scanned.files.length > 0) {
          localCandidates.push(...scanned.files.map((f) => f.path));
        }
      }
      const candidates = [
        ...localCandidates,
        cwd ? `${cwd}/workflow.yaml` : null,
        cwd ? `${cwd}/examples/workflow.yaml` : null,
        `${REPO_ROOT}/examples/workflow.yaml`,
      ].filter(Boolean);
      for (const fp of candidates) {
        try {
          const res = await exec(AWF_BIN, ["yaml", "parse", fp]);
          if (res.code === 0 && res.stdout) {
            const parsed = JSON.parse(res.stdout);
            if (parsed?.steps?.length) {
              const parentDir = fp.slice(0, fp.lastIndexOf("/"));
              const scanned = parentDir ? await this.scanFolder(parentDir) : { folder: "", files: [] };
              const nextSt = updateSharedState({
                filePath: fp,
                loadedFolder: scanned.folder,
                folderFiles: scanned.files,
                doc: parsed,
                selectedStepId: parsed.steps[0]?.id || null,
              });
              this.syncVarInputs(parsed, nextSt.varValues || {}, cx, { syncValues: true, prune: true });
              await this.checkResumableCheckpoint(parsed, fp, this.resolveWorkingDir(nextSt), cx);
              cx.notify();
              break;
            }
          }
        } catch (_) {}
      }
    });
  }

  async scanFolder(folderPath) {
    try {
      const res = await exec(AWF_BIN, ["yaml", "scan", folderPath]);
      if (res.code === 0 && res.stdout) {
        const parsed = JSON.parse(res.stdout);
        return { folder: parsed.folder || folderPath, files: Array.isArray(parsed.files) ? parsed.files : [] };
      }
    } catch (_) {}
    return { folder: folderPath, files: [] };
  }

  async openWorkflowByPath(fp, cx, folderOverride = null) {
    if (!fp) return;
    const res = await exec(AWF_BIN, ["yaml", "parse", fp]);
    if (res.code !== 0 || !res.stdout) {
      notify({ title: "AgenticWorkflow", body: res.stderr || "Could not parse workflow YAML." });
      return;
    }
    try {
      const parsed = JSON.parse(res.stdout);
      const prevSt = getOrInitSharedState();
      const sameFile = prevSt.filePath === fp;
      const nextVarValues = sameFile ? { ...(prevSt.varValues || {}) } : {};
      const parentDir = fp.slice(0, fp.lastIndexOf("/"));
      const scanned = folderOverride || (parentDir ? await this.scanFolder(parentDir) : { folder: "", files: [] });
      this.fileMenuOpen = false;
      this.panX = 0;
      this.panY = 0;
      this.clearRejectInput();
      this.resumableCheckpoint = null;
      const nextSt = updateSharedState({
        filePath: fp,
        loadedFolder: scanned.folder,
        folderFiles: scanned.files,
        doc: parsed,
        selectedStepId: parsed.steps?.[0]?.id || null,
        stepStatus: {},
        stepTerminals: {},
        stepEscalation: {},
        varValues: nextVarValues,
        runStatus: "idle",
        logs: [],
      });
      this.syncVarInputs(parsed, nextVarValues, cx, { syncValues: true, prune: true });
      this.refreshWorkspaceLists(this.resolveWorkingDir(nextSt), cx);
      await this.checkResumableCheckpoint(parsed, fp, this.resolveWorkingDir(nextSt), cx);
      cx.notify();
    } catch (err) {
      notify({ title: "AgenticWorkflow", body: String(err) });
    }
  }

  refreshWorkspaceLists(rawDir, cx) {
    if (checking()) return;
    const dir = String(rawDir || "").trim();
    if (!dir) return;
    const seq = (this.listScanSeq = (this.listScanSeq || 0) + 1);
    cx.spawn(async (cx) => {
      try {
        const res = await exec(AWF_BIN, ["env", "--agents-only", "--project", dir]);
        if (seq !== this.listScanSeq || res.code !== 0 || !res.stdout) return;
        const parsed = JSON.parse(res.stdout);
        if (parsed?.workspaceLists && typeof parsed.workspaceLists === "object") {
          updateSharedState({ workspaceLists: parsed.workspaceLists });
          cx.notify();
        }
      } catch (_) {}
    });
  }

  async openYamlFile(cx) {
    const picked = await pickFiles({ prompt: "Select AgenticWorkflow YAML", multiple: false });
    const fp = Array.isArray(picked) ? picked[0] : null;
    if (!fp) return;
    await this.openWorkflowByPath(fp, cx);
  }

  async loadFolder(cx) {
    const folder = await pickFolder({ prompt: "Load workflow folder (or project with .agenticWorkflows)" });
    if (!folder) return;
    const scanned = await this.scanFolder(folder);
    if (scanned.files.length === 0) {
      updateSharedState({ loadedFolder: scanned.folder, folderFiles: [] });
      notify({ title: "AgenticWorkflow", body: `No .yaml workflows found in ${scanned.folder}` });
      cx.notify();
      return;
    }
    await this.openWorkflowByPath(scanned.files[0].path, cx, scanned);
  }

  clearRejectInput() {
    if (!this.rejectInput) return;
    try {
      if (this.rejectInput.value()) this.rejectInput.set_value("");
    } catch (_) {}
  }

  async refreshDynamicVariableSources(doc, cx, force = false) {
    if (checking()) return;
    const sources =
      (doc?.workspace?.variableSources && typeof doc.workspace.variableSources === "object"
        ? doc.workspace.variableSources
        : doc?.workspace?.variable_sources && typeof doc.workspace.variable_sources === "object"
          ? doc.workspace.variable_sources
          : null);
    if (!sources || Object.keys(sources).length === 0) {
      const had = Object.keys(this.dynamicVariableOptions || {}).length > 0;
      this.dynamicVariableOptions = {};
      this.dynamicVariableDirs = {};
      this.dynamicVarResolveSig = "";
      if (had && cx) cx.notify();
      return;
    }
    const baseDir = this.resolveWorkingDir(getOrInitSharedState()) || REPO_ROOT;
    const sig = `${baseDir}::${JSON.stringify(sources)}`;
    if (!force && this.dynamicVarResolveSig === sig) return;
    this.dynamicVarResolveSig = sig;
    try {
      const res = await exec(AWF_BIN, [
        "yaml",
        "resolve-vars",
        "--sources-json",
        JSON.stringify(sources),
        "--base-dir",
        baseDir,
      ]);
      if (res.code === 0 && res.stdout) {
        const parsed = JSON.parse(res.stdout);
        if (this.dynamicVarResolveSig === sig) {
          this.dynamicVariableOptions = parsed?.options && typeof parsed.options === "object" ? parsed.options : {};
          this.dynamicVariableDirs = parsed?.resolvedDirs && typeof parsed.resolvedDirs === "object" ? parsed.resolvedDirs : {};
          if (cx) cx.notify();
        }
      }
    } catch (_) {}
  }

  async browseVariableFolder(varName, cx) {
    if (checking() || !varName) return;
    const folder = await pickFolder({ prompt: `Pick folder for {${varName}} (folder name will be used)` });
    if (!folder) return;
    const cleaned = String(folder).trim().replace(/[\\/]+$/, "");
    const parts = cleaned.split(/[\\/]/).filter(Boolean);
    const name = parts[parts.length - 1] || "";
    if (!name) return;
    const inp = this.varInputs.get(varName);
    if (inp) {
      try { inp.set_value(name); } catch (_) {}
    }
    updateSharedState({ varValues: { ...(getOrInitSharedState().varValues || {}), [varName]: name } });
    if (cx) cx.notify();
  }

  syncVarInputs(doc, varValues = {}, cx = null, { syncValues = false, prune = false, notifyOnChange = false } = {}) {
    if (cx && !checking()) {
      cx.spawn((spawnCx) => this.refreshDynamicVariableSources(doc, spawnCx, false));
    }
    const vars = Array.isArray(doc?.workspace?.variables) ? doc.workspace.variables : [];
    const varSet = new Set(vars);
    let changed = false;

    if (prune) {
      for (const existingKey of Array.from(this.varInputs.keys())) {
        if (!varSet.has(existingKey)) {
          this.varInputs.delete(existingKey);
          changed = true;
        }
      }
    }

    for (const varName of vars) {
      if (!varName) continue;
      const desired = String(varValues?.[varName] ?? "");
      let inp = this.varInputs.get(varName);
      if (!inp) {
        inp = InputState.new({ value: desired, placeholder: "value…" });
        inp.on("change", (_e, changeCx) => {
          if (this.syncingInputs) return;
          const cur = getOrInitSharedState();
          updateSharedState({ varValues: { ...(cur.varValues || {}), [varName]: inp.value().trim() } });
          changeCx.notify();
        });
        this.varInputs.set(varName, inp);
        changed = true;
      } else if (syncValues) {
        try {
          if (String(inp.value() ?? "") !== desired) {
            this.syncingInputs = true;
            try {
              inp.set_value(desired);
            } finally {
              this.syncingInputs = false;
            }
            changed = true;
          }
        } catch (_) {}
      }
    }

    if (notifyOnChange && changed && cx) {
      cx.notify();
    }
    return changed;
  }

  async checkResumableCheckpoint(doc, filePath, cwd, cx = null) {
    if (!doc || !Array.isArray(doc.steps) || doc.steps.length === 0 || !cwd || checking()) {
      this.resumableCheckpoint = null;
      return null;
    }
    try {
      const wfId = doc?.metadata?.id || "";
      const res = await exec(AWF_BIN, [
        "checkpoint",
        "active",
        "--cwd",
        cwd,
        ...(wfId ? ["--workflow", wfId] : []),
      ]);
      const parsed = res.code === 0 && res.stdout ? JSON.parse(res.stdout) : null;
      const activeRun = parsed?.activeRun || null;
      const cp = parsed?.checkpoint || null;

      // 1. Auto-reattach to a still-running detached awf worker after Herdr restart / tab reopen
      if (activeRun?.runId && activeRun?.stateFile && this.activeDetachedRun?.runId !== activeRun.runId && cx) {
        const myRunSeq = ++this.runSeq;
        this.abortRequested = false;
        const det = {
          seq: myRunSeq,
          runId: activeRun.runId,
          stateFile: activeRun.stateFile,
          cwd,
          seenTerminals: new Set(),
          notifiedEscSteps: new Set(),
          seedStepStatus: {},
          seedTerminals: {},
        };
        this.activeDetachedRun = det;
        this.resumableCheckpoint = null;
        if (activeRun.snapshot) {
          this.applyDetachedSnapshot(activeRun.snapshot, det, cx);
        }
        this.ensureBorderTicker(cx);
        this.pollDetachedRun(myRunSeq, det, cx);
        return null;
      }

      if (!cp) {
        this.resumableCheckpoint = null;
        if (cx) cx.notify();
        return null;
      }
      const matchesFile = Boolean(filePath && cp.filePath && cp.filePath === filePath);
      const matchesId = Boolean(wfId && cp.workflowId && cp.workflowId === wfId);
      const matchesWorkflow = matchesFile || (matchesId && (!filePath || !cp.filePath));
      const isResumableStatus = cp.status === "running" || cp.status === "paused";
      const doneSet = new Set(Array.isArray(cp.completedSteps) ? cp.completedSteps : []);
      const hasIncomplete = doc.steps.some((s) => !doneSet.has(s.id));
      this.resumableCheckpoint = matchesWorkflow && isResumableStatus && hasIncomplete ? cp : null;

      // 2. Hydrate saved step progress onto Canvas cards if currently idle & empty
      if (matchesWorkflow) {
        const cur = getOrInitSharedState();
        const curIsIdle = cur.runStatus !== "running" && cur.runStatus !== "paused";
        const curHasStatus = Object.keys(cur.stepStatus || {}).length > 0;
        if (curIsIdle && !curHasStatus) {
          const restoredStatus = {};
          for (const [sid, val] of Object.entries(cp.stepStatus || {})) {
            if (val === "passed" || val === "failed") restoredStatus[sid] = val;
            else if (val === "running" || val === "blocked" || val === "waiting_human") restoredStatus[sid] = "idle";
          }
          for (const doneSid of doneSet) {
            restoredStatus[doneSid] = "passed";
          }
          if (Object.keys(restoredStatus).length > 0) {
            const restoredVars = { ...(cur.varValues || {}), ...(cp.varValues || {}) };
            updateSharedState({
              runStatus: cp.status === "completed" ? "done" : "idle",
              stepStatus: restoredStatus,
              varValues: restoredVars,
            });
            if (cx) this.syncVarInputs(doc, restoredVars, cx, { syncValues: true });
          }
        }
      }
    } catch (_) {
      this.resumableCheckpoint = null;
    }
    if (cx) cx.notify();
    return this.resumableCheckpoint;
  }

  centerOnStep(stepId) {
    const st = getOrInitSharedState();
    const fl = this.getFlowLayout(st);
    const node = fl?.nodes?.find((n) => n.id === stepId);
    if (!node) return;
    const viewW = this.viewW || 760;
    const viewH = this.viewH || 680;
    const z = this.zoom || 1.0;
    if (this.direction === "LR") {
      // LR mode: only scroll horizontally, never disturb vertical scroll!
      const targetX = Math.round(viewW / 2 - (node.x + node.w / 2) * z);
      this.panX = Math.max(-(Math.round(fl.totalWidth * z) - Math.min(viewW * 0.5, 240)), Math.min(200, targetX));
    } else {
      // TD mode: only scroll vertically, never disturb horizontal scroll!
      const targetY = Math.round(viewH / 2 - (node.y + node.h / 2) * z);
      this.panY = Math.max(-(Math.round(fl.totalHeight * z) - Math.min(viewH * 0.5, 240)), Math.min(120, targetY));
    }
  }

  resolveWorkingDir(st, docOverride = null, filePathOverride = null) {
    const doc = docOverride || st.doc;
    const wsDir = (doc?.workspace?.dir || "").trim();
    if (wsDir && wsDir !== ".") {
      if (wsDir.startsWith("/")) return wsDir;
      if (wsDir.startsWith("~/")) return joinPosix(home(), wsDir.slice(2));
      const base = this.resolveWorkingDir({ ...st, doc: { ...doc, workspace: { ...(doc?.workspace || {}), dir: "" } } }, null, filePathOverride);
      return joinPosix(base, wsDir);
    }
    const fp = filePathOverride || st.filePath || "";
    const loaded = (st.loadedFolder || (fp && fp.includes("/") ? fp.slice(0, fp.lastIndexOf("/")) : "")).replace(/\/+$/, "");
    if (loaded) {
      if (loaded.endsWith("/.agenticWorkflows")) return loaded.slice(0, -"/.agenticWorkflows".length);
      if (loaded.endsWith("/local-workflows")) return loaded.slice(0, -"/local-workflows".length);
      return loaded;
    }
    const termPaneCwd = panes().find((p) => p.cwd)?.cwd;
    if (termPaneCwd) return termPaneCwd;
    const space = spaces().find((s) => s.active);
    if (space?.folder) return space.folder;
    return home();
  }

  resolveRuntimeId(st) {
    let selectedRt = st.selectedRuntime;
    if (!selectedRt || selectedRt === "portable" || !this.runtimeBinaries?.[selectedRt]) {
      const firstDetected = (this.runtimeOrder || []).find((id) => id !== "portable" && this.runtimeBinaries?.[id]);
      if (firstDetected) selectedRt = firstDetected;
    }
    return selectedRt && selectedRt !== "portable" ? selectedRt : null;
  }

  focusStepSession(stepId) {
    const st = getOrInitSharedState();
    const info = st.stepTerminals?.[stepId];
    const tabList = Array.isArray(info?.tabs) && info.tabs.length > 0 ? info.tabs : info?.address ? [info] : [];
    if (tabList.length === 0) return;

    const allPanes = panes();
    const focusedPane = allPanes.find((x) => x.focused);
    let target = tabList[tabList.length - 1];
    if (tabList.length > 1 && focusedPane?.terminal) {
      const idx = tabList.findIndex((t) => t.address === focusedPane.terminal);
      if (idx >= 0) target = tabList[(idx + 1) % tabList.length];
    }

    const focusOne = (entry) => {
      if (!entry?.address) return false;
      const p = allPanes.find((x) => x.terminal === entry.address);
      if (p) {
        run("pane.focus", { pane: p.pane });
        return true;
      }
      const live = terminals().find((t) => t.address === entry.address || t.name === entry.name);
      if (live && live.state === "live") {
        run("terminal.keep", { terminal: entry.address, place: "tab" });
        return true;
      }
      return false;
    };

    if (focusOne(target)) return;
    for (let i = tabList.length - 1; i >= 0; i--) {
      if (focusOne(tabList[i])) return;
    }
    run("agent.focus", { terminal: target.address });
  }

  resolveLiveStep(stepId, outcome, cx) {
    const det = this.activeDetachedRun;
    if (!det?.runId) return;
    const cur = getOrInitSharedState();
    const info = cur.stepTerminals?.[stepId];
    const focusedPane = panes().find((p) => p.focused);
    const tabs = Array.isArray(info?.tabs) ? info.tabs : [];
    const matchedTab = focusedPane?.terminal
      ? tabs.find((t) => t.address === focusedPane.terminal)
      : null;
    const termAddr = matchedTab?.address || info?.address || "";
    const args = [
      "run",
      "resolve-terminal",
      det.runId,
      "--step",
      stepId,
      ...(termAddr ? ["--terminal", termAddr] : []),
      "--outcome",
      outcome || "passed",
      "--cwd",
      det.cwd,
    ];
    appendLog(stepId, `[Live] Sending manual "${outcome || "passed"}" for "${stepId}"…`, "info");
    if (cx) cx.notify();
    void exec(AWF_BIN, args).catch(() => {});
  }

  abortActiveRun() {
    this.runSeq = (this.runSeq || 0) + 1;
    this.abortRequested = true;
    const det = this.activeDetachedRun;
    this.activeDetachedRun = null;
    if (det?.runId) {
      void exec(AWF_BIN, ["run", "abort", det.runId, "--cwd", det.cwd]).catch(() => {});
    }
    this.clearRejectInput();
  }

  renameTabWhenReady(termAddr, tabTitle, cx) {
    cx.spawn(async (cx) => {
      for (let attempt = 0; attempt < 25; attempt++) {
        await cx.sleep(150);
        const p = panes().find((x) => x.terminal === termAddr);
        if (p?.tab) {
          run("tab.rename", { id: p.tab, name: tabTitle });
          break;
        }
      }
    });
  }

  ensureBorderTicker(cx) {
    if (this.borderTickerRunning || checking()) return;
    this.borderTickerRunning = true;
    cx.spawn(async (cx) => {
      try {
        while (true) {
          const cur = getOrInitSharedState();
          const hasActive = Object.values(cur.stepStatus || {}).some((s) => s === "running" || s === "blocked");
          if (!hasActive) break;
          this.borderPhase = (this.borderPhase + RUNNING_BORDER_ANIM.tickMs / RUNNING_BORDER_ANIM.periodMs) % 1;
          cx.notify();
          await cx.sleep(RUNNING_BORDER_ANIM.tickMs);
        }
      } finally {
        this.borderTickerRunning = false;
      }
    });
  }

  applyDetachedSnapshot(snap, det, cx) {
    if (!snap || typeof snap !== "object") return false;
    const cur = getOrInitSharedState();

    const rawTerminals = snap.stepTerminals && typeof snap.stepTerminals === "object" ? snap.stepTerminals : {};
    for (const [sid, entry] of Object.entries(rawTerminals)) {
      if (!entry || typeof entry !== "object") continue;
      const list = Array.isArray(entry.tabs) ? entry.tabs : entry.address ? [entry] : [];
      for (const tab of list) {
        const addr = String(tab?.address || "").trim();
        if (addr && !det.seenTerminals.has(addr)) {
          det.seenTerminals.add(addr);
          run("terminal.keep", { terminal: addr, place: "tab" });
          if (tab?.tabTitle) this.renameTabWhenReady(addr, tab.tabTitle, cx);
        }
      }
    }

    const escMap = snap.stepEscalation && typeof snap.stepEscalation === "object" ? snap.stepEscalation : {};
    for (const [sid, msg] of Object.entries(escMap)) {
      if (!det.notifiedEscSteps.has(sid)) {
        det.notifiedEscSteps.add(sid);
        notify({
          title: "AgenticWorkflow: Human Escalation",
          body: `${sid}: ${msg || "Retries exhausted — continue or abort required."}`,
          level: "warning",
        });
      }
    }

    const rawLogs = Array.isArray(snap.logs) ? snap.logs : [];
    const logs = rawLogs.slice(-40).map((l) => {
      const tsRaw = String(l?.ts || "");
      const ts = tsRaw.length >= 19 ? tsRaw.slice(11, 19) : new Date().toTimeString().slice(0, 8);
      return {
        ts,
        stepId: String(l?.stepId || ""),
        msg: String(l?.message || l?.msg || ""),
        level: String(l?.level || "info"),
      };
    });

    const isDone = snap.status === "completed" || snap.status === "failed" || snap.status === "aborted";
    const isPaused = snap.status === "waiting_human" || Object.keys(snap.humanPrompts || {}).length > 0 || Object.keys(escMap).length > 0;
    const uiStatus = isDone ? "done" : isPaused ? "paused" : "running";

    const mergedStepStatus = { ...(det.seedStepStatus || {}), ...(snap.stepStatus || {}) };
    if (isDone) {
      for (const [sid, val] of Object.entries(mergedStepStatus)) {
        if (val === "running" || val === "blocked" || val === "waiting_human") {
          mergedStepStatus[sid] = "idle";
        }
      }
    } else if (isPaused) {
      for (const sid of Object.keys(escMap)) mergedStepStatus[sid] = "waiting_human";
    }
    const mergedTerminals = { ...(det.seedTerminals || {}), ...rawTerminals };

    updateSharedState({
      runStatus: uiStatus,
      stepStatus: mergedStepStatus,
      stepTerminals: mergedTerminals,
      stepEscalation: escMap,
      logs: logs.length > 0 ? logs : cur.logs,
    });

    const curStep = snap.currentStepId;
    if (curStep && curStep !== this.lastCenteredStepId) {
      this.centerOnStep(curStep);
      this.lastCenteredStepId = curStep;
    }
    if (Object.values(mergedStepStatus).some((s) => s === "running" || s === "blocked")) {
      this.ensureBorderTicker(cx);
    }
    cx.notify();
    return isDone;
  }

  pollDetachedRun(seq, det, cx) {
    cx.spawn(async (cx) => {
      let missCount = 0;
      while (!this.abortRequested && this.runSeq === seq && this.activeDetachedRun?.runId === det.runId) {
        const raw = await safeReadFile(det.stateFile);
        if (raw) {
          missCount = 0;
          try {
            const snap = JSON.parse(raw);
            const finished = this.applyDetachedSnapshot(snap, det, cx);
            if (finished) {
              if (this.activeDetachedRun?.runId === det.runId) {
                this.activeDetachedRun = null;
              }
              const st = getOrInitSharedState();
              await this.checkResumableCheckpoint(st.doc, st.filePath || "", det.cwd, cx);
              if (snap.status !== "completed" && snap.reason) {
                appendLog("", `=== Workflow ended (${snap.status}): ${snap.reason} ===`, "error");
              } else {
                appendLog("", snap.status === "completed" ? "=== Workflow completed ===" : `=== Workflow ${snap.status} ===`, snap.status === "completed" ? "ok" : "warn");
              }
              cx.notify();
              return;
            }
          } catch (_) {}
        } else {
          missCount += 1;
          if (missCount > 50) {
            appendLog("", "[awf] Lost detached state file; stopping poller.", "error");
            if (this.activeDetachedRun?.runId === det.runId) {
              this.activeDetachedRun = null;
              const cur = getOrInitSharedState();
              const settledStatus = { ...(cur.stepStatus || {}) };
              for (const [sid, val] of Object.entries(settledStatus)) {
                if (val === "running" || val === "blocked" || val === "waiting_human") {
                  settledStatus[sid] = "idle";
                }
              }
              updateSharedState({ runStatus: "done", stepStatus: settledStatus });
            }
            cx.notify();
            return;
          }
        }
        await cx.sleep(200);
      }
    });
  }

  resolveHuman(stepId, decision, cx) {
    const det = this.activeDetachedRun;
    const passed = decision === "approve";
    const cur = getOrInitSharedState();
    const steps = cur.doc?.steps || [];
    const waitingIds = steps.filter((s) => cur.stepStatus?.[s.id] === "waiting_human").map((s) => s.id);
    const primaryWaitingId = waitingIds.includes(cur.selectedStepId) ? cur.selectedStepId : waitingIds[0] || stepId;
    const comment =
      this.rejectInput && stepId === primaryWaitingId ? String(this.rejectInput.value() || "").trim() : "";
    if (stepId === primaryWaitingId) this.clearRejectInput();

    const isEsc = Boolean(cur.stepEscalation?.[stepId]);
    const nextEsc = { ...(cur.stepEscalation || {}) };
    delete nextEsc[stepId];
    updateSharedState({
      stepStatus: { ...cur.stepStatus, [stepId]: passed ? "running" : isEsc ? "failed" : "running" },
      stepEscalation: nextEsc,
      runStatus: "running",
    });
    appendLog(
      stepId,
      passed
        ? isEsc
          ? "✓ Human Escalation Continue sent"
          : "✓ Human Approved"
        : `${isEsc ? "✕ Human Escalation Abort" : "✕ Human Rejected"}${comment ? ` — "${comment}"` : ""}`,
      passed ? "ok" : "error"
    );
    if (det?.runId) {
      const args = isEsc
        ? ["run", "escalate", det.runId, "--step", stepId, "--action", passed ? "continue" : "abort", "--comment", comment, "--cwd", det.cwd]
        : ["run", "decision", det.runId, "--step", stepId, "--decision", decision, "--comment", comment, "--cwd", det.cwd];
      void exec(AWF_BIN, args).catch(() => {});
    }
    cx.notify();
  }

  resetWorkflowRun(cx) {
    this.abortActiveRun();
    this.resumableCheckpoint = null;
    this.panX = 0;
    this.panY = 0;
    updateSharedState({ runStatus: "idle", stepStatus: {}, stepTerminals: {}, stepEscalation: {}, logs: [] });
    cx.notify();
  }

  async refreshDiscoveredTriggers(cx) {
    try {
      const st = getOrInitSharedState();
      const scanDir = st.loadedFolder || this.resolveWorkingDir(st);
      const res = await exec(AWF_BIN, ["triggers", "list", "--json", "--dir", scanDir]);
      if (res.code === 0 && res.stdout) {
        const parsed = JSON.parse(res.stdout);
        this.discoveredTriggers = {
          schedules: Array.isArray(parsed.schedules) ? parsed.schedules : [],
          webhooks: Array.isArray(parsed.webhooks) ? parsed.webhooks : [],
        };
        cx.notify();
      }
    } catch (_) {}
  }

  async startDetachedWorkflow(cx, { doc, filePath, cwd, mode, varValues, startStepId = null, resume = false, triggerPayload = null } = {}) {
    const myRunSeq = (this.runSeq || 0) + 1;
    this.runSeq = myRunSeq;
    this.abortRequested = false;
    this.resumableCheckpoint = null;

    const st = getOrInitSharedState();
    const runtimeId = this.resolveRuntimeId(st);
    const args = [
      "run",
      ...(filePath ? ["--workflow", filePath] : ["--doc-json", JSON.stringify(doc)]),
      "--mode",
      mode || "dry-run",
      ...(mode === "live" ? ["--herdr"] : []),
      "--detach",
      "--json",
      "--cwd",
      cwd,
      ...(runtimeId ? ["--runtime", runtimeId] : []),
      ...(startStepId ? ["--start-step", startStepId] : []),
      ...(resume ? ["--resume"] : []),
      ...(triggerPayload ? ["--trigger-payload", JSON.stringify(triggerPayload)] : []),
    ];
    for (const [k, v] of Object.entries(varValues || {})) {
      if (k && v !== undefined && v !== null) {
        args.push("--var", `${k}=${String(v)}`);
      }
    }

    const res = await exec(AWF_BIN, args);
    let launch = {};
    if (res.stdout) {
      try {
        launch = JSON.parse(res.stdout);
      } catch (_) {}
    }
    if (this.runSeq !== myRunSeq) {
      if (launch?.runId) {
        void exec(AWF_BIN, ["run", "abort", launch.runId, "--cwd", cwd]).catch(() => {});
      }
      return;
    }
    if (res.code !== 0 || !res.stdout) {
      const detail = (res.stderr || res.stdout || `exit ${res.code}`).trim();
      appendLog("", `[awf] Failed starting detached run: ${detail}`, "error");
      updateSharedState({ runStatus: "done" });
      cx.notify();
      return;
    }
    if (!launch.ok || !launch.runId || !launch.stateFile) {
      appendLog("", `[awf] Invalid detached launch payload: ${res.stdout}`, "error");
      updateSharedState({ runStatus: "done" });
      cx.notify();
      return;
    }

    const det = {
      seq: myRunSeq,
      runId: launch.runId,
      stateFile: launch.stateFile,
      cwd,
      seenTerminals: new Set(),
      notifiedEscSteps: new Set(),
      seedStepStatus: {},
      seedTerminals: {},
    };
    this.activeDetachedRun = det;
    this.ensureBorderTicker(cx);
    this.pollDetachedRun(myRunSeq, det, cx);
  }

  async runFullWorkflow(cx, { triggerPayload = null, startStepId = null } = {}) {
    const st = getOrInitSharedState();
    if (st.runStatus === "running" || st.runStatus === "paused") {
      this.abortActiveRun();
      if (!startStepId) {
        const settledStatus = { ...(st.stepStatus || {}) };
        for (const [sid, val] of Object.entries(settledStatus)) {
          if (val === "running" || val === "blocked" || val === "waiting_human") {
            settledStatus[sid] = "idle";
          }
        }
        updateSharedState({ runStatus: "idle", stepStatus: settledStatus, stepEscalation: {} });
        appendLog("", "Workflow stopped by user (open session tabs kept).", "warn");
        const cwd = this.resolveWorkingDir(st);
        await this.checkResumableCheckpoint(st.doc, st.filePath || "", cwd, cx);
        cx.notify();
        return;
      }
    }

    const steps = st.doc?.steps || [];
    if (steps.length === 0) return;
    const cwd = this.resolveWorkingDir(st);

    updateSharedState({
      runStatus: "running",
      ...(startStepId ? {} : { stepStatus: {}, stepTerminals: {} }),
      stepEscalation: {},
      logs: [{ ts: new Date().toTimeString().slice(0, 8), stepId: "", msg: `=== Starting "${st.doc?.metadata?.name || "Workflow"}"${startStepId ? ` from "${startStepId}"` : ""} (${st.mode}) ===`, level: "info" }],
    });
    cx.notify();

    await this.startDetachedWorkflow(cx, {
      doc: st.doc,
      filePath: st.filePath || "",
      cwd,
      mode: st.mode || "dry-run",
      varValues: { ...(st.varValues || {}) },
      startStepId,
      resume: false,
      triggerPayload,
    });
  }

  async resumeWorkflow(cx) {
    const st = getOrInitSharedState();
    if (st.runStatus === "running" || st.runStatus === "paused") return;
    const steps = st.doc?.steps || [];
    if (steps.length === 0) return;
    const cwd = this.resolveWorkingDir(st);
    const cp = this.resumableCheckpoint || (await this.checkResumableCheckpoint(st.doc, st.filePath || "", cwd, cx));
    if (!cp) {
      notify({ title: "AgenticWorkflow", body: "No resumable checkpoint found for this workflow." });
      return;
    }

    const restoredVars = { ...(st.varValues || {}), ...(cp.varValues || {}) };
    const doneSet = new Set(Array.isArray(cp.completedSteps) ? cp.completedSteps : []);
    const restoredStepStatus = {};
    for (const [sid, status] of Object.entries(cp.stepStatus || {})) {
      if (doneSet.has(sid) || status === "passed") restoredStepStatus[sid] = "passed";
      else if (status === "failed") restoredStepStatus[sid] = "failed";
    }
    const resumeMode = st.mode || cp.mode || "dry-run";
    updateSharedState({
      runStatus: "running",
      stepStatus: restoredStepStatus,
      stepTerminals: {},
      stepEscalation: {},
      varValues: restoredVars,
      logs: [{ ts: new Date().toTimeString().slice(0, 8), stepId: "", msg: `=== Resuming "${st.doc?.metadata?.name || "Workflow"}" (${resumeMode}, ${doneSet.size}/${steps.length} done) ===`, level: "info" }],
    });
    this.syncVarInputs(st.doc, restoredVars, cx, { syncValues: true });
    cx.notify();

    await this.startDetachedWorkflow(cx, {
      doc: st.doc,
      filePath: st.filePath || "",
      cwd,
      mode: resumeMode,
      varValues: restoredVars,
      resume: true,
    });
  }

  toggleAutoSchedule(cx) {
    this.autoScheduleEnabled = !this.autoScheduleEnabled;
    this.scheduleLoopSeq = (this.scheduleLoopSeq || 0) + 1;
    const seq = this.scheduleLoopSeq;
    if (this.autoScheduleEnabled) {
      const st = getOrInitSharedState();
      const trig = st.doc?.steps?.[0]?.trigger;
      appendLog(
        "",
        `[Schedule] Auto-schedule ON (${trig?.cron || "* * * * *"}${trig?.timezone ? ` · ${trig.timezone}` : ""}). Polling every 20s…`,
        "ok"
      );
      cx.spawn(async (cx) => {
        while (this.autoScheduleEnabled && this.scheduleLoopSeq === seq) {
          const cur = getOrInitSharedState();
          const entryTrig = cur.doc?.steps?.[0]?.trigger;
          if (entryTrig?.type === "schedule" && entryTrig.cron) {
            try {
              const args = ["triggers", "check-cron", "--cron", entryTrig.cron, ...(entryTrig.timezone ? ["--tz", entryTrig.timezone] : []), "--json"];
              const res = await exec(AWF_BIN, args);
              if (res.code === 0 && res.stdout) {
                const parsed = JSON.parse(res.stdout);
                const wfId = cur.doc?.metadata?.id || "workflow";
                const minuteKey = `${wfId}@${parsed.bucket || ""}`;
                if (parsed.matches && parsed.bucket && this.lastCronFireKey !== minuteKey && cur.runStatus !== "running" && cur.runStatus !== "paused") {
                  this.lastCronFireKey = minuteKey;
                  appendLog("", `[Schedule] ⏱ Cron "${entryTrig.cron}" matched — launching workflow…`, "ok");
                  cx.notify();
                  cx.spawn((cx) =>
                    this.runFullWorkflow(cx, {
                      triggerPayload: { trigger: "schedule", cron: entryTrig.cron, firedAt: new Date().toISOString() },
                    })
                  );
                }
              }
            } catch (_) {}
          }
          await cx.sleep(20000);
        }
      });
    } else {
      appendLog("", "[Schedule] Auto-schedule OFF.", "info");
    }
    cx.notify();
  }

  async launchTriggerDaemon(kind, cx) {
    const st = getOrInitSharedState();
    const cwd = this.resolveWorkingDir(st);
    const isWebhook = kind === "webhook";
    const tabName = isWebhook ? "AWF Webhook Server" : "AWF Trigger Daemon";
    const termName = `${isWebhook ? "awf_serve" : "awf_daemon"}_${String(Date.now()).slice(-4)}`;
    const argv = isWebhook
      ? [AWF_BIN, "serve", "--auto-port", "--port", "9090"]
      : [AWF_BIN, "daemon", "--herdr", "--mode", st.mode || "live"];

    appendLog("", `[Trigger] Launching ${tabName} in new tab…`, "info");
    cx.notify();
    try {
      const res = await hc([
        "run",
        "--bg",
        "--json",
        "--no-parent",
        "--outlive-parent",
        "--name",
        termName,
        "--cwd",
        cwd,
        "--",
        ...argv,
      ]);
      if (res.code !== 0) {
        const detail = (res.stderr || res.stdout || `exit ${res.code}`).trim();
        appendLog("", `[Trigger] Failed to launch ${tabName}: ${detail}`, "error");
        cx.notify();
        return;
      }
      let launched = {};
      try {
        launched = JSON.parse(res.stdout || "{}");
      } catch (_) {}
      const termAddr = launched.address || termName;
      run("terminal.keep", { terminal: termAddr, place: "tab" });
      appendLog("", `[Trigger] ${tabName} running in tab (${termAddr}).`, "ok");
      cx.notify();
      this.renameTabWhenReady(termAddr, tabName, cx);
    } catch (err) {
      appendLog("", `[Trigger] Error launching daemon: ${String(err)}`, "error");
      cx.notify();
    }
  }

  formatFileSize(bytes) {
    if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  openStepFiles(stepId, cx) {
    if (!stepId) return;
    this.filesDrawerOpen = true;
    this.filesStepId = stepId;
    this.previewArtifact = null;
    updateSharedState({ selectedStepId: stepId, focusSource: "canvas" });
    cx.notify();
    cx.spawn((cx) => this.loadStepFiles(stepId, cx));
  }

  async loadStepFiles(stepId, cx) {
    const st = getOrInitSharedState();
    if (!st.doc || !stepId) return;
    const mySeq = ++this.filesSeq;
    this.filesStepId = stepId;
    this.filesLoading = true;
    cx.notify();
    try {
      const cwd = this.resolveWorkingDir(st);
      const res = await exec(AWF_BIN, [
        "yaml",
        "inspect-artifacts",
        "--step",
        stepId,
        "--doc-json",
        JSON.stringify(st.doc),
        "--vars-json",
        JSON.stringify(st.varValues || {}),
        "--cwd",
        cwd,
      ]);
      if (this.filesSeq !== mySeq) return;
      this.filesLoading = false;
      if (res.code === 0 && res.stdout) {
        const parsed = JSON.parse(res.stdout);
        this.filesData = parsed && parsed.ok ? parsed : { ok: false, inputs: [], outputs: [] };
      } else {
        this.filesData = { ok: false, inputs: [], outputs: [] };
      }
    } catch (_) {
      if (this.filesSeq !== mySeq) return;
      this.filesLoading = false;
      this.filesData = { ok: false, inputs: [], outputs: [] };
    }
    cx.notify();
  }

  async openArtifactPreview(kind, art, cx) {
    if (!art?.resolvedPath) return;
    const st = getOrInitSharedState();
    const mySeq = ++this.previewSeq;
    this.previewArtifact = {
      kind,
      path: art.resolvedPath,
      displayName: art.displayName || art.name,
      loading: true,
      data: null,
    };
    cx.notify();
    try {
      const cwd = this.resolveWorkingDir(st);
      const res = await exec(AWF_BIN, [
        "yaml",
        "read-artifact",
        "--path",
        art.resolvedPath,
        "--cwd",
        cwd,
      ]);
      if (this.previewSeq !== mySeq) return;
      if (this.previewArtifact) {
        this.previewArtifact.loading = false;
        this.previewArtifact.data =
          res.code === 0 && res.stdout
            ? JSON.parse(res.stdout)
            : { ok: false, exists: false, path: art.resolvedPath };
      }
    } catch (_) {
      if (this.previewSeq !== mySeq) return;
      if (this.previewArtifact) {
        this.previewArtifact.loading = false;
        this.previewArtifact.data = { ok: false, exists: false, path: art.resolvedPath };
      }
    }
    cx.notify();
  }

  formatTransitionHint(step, stepMap) {
    const passEdges = getEdges(step.transitions?.on_pass);
    const passParts = [];
    for (const e of passEdges) {
      if (!e) continue;
      if (Array.isArray(e.parallel) && e.parallel.length > 0) {
        const names = e.parallel.map((id) => stepMap?.get(id)?.name || id);
        passParts.push(`∥ ${names.join(", ")}`);
      } else if (e.goto) {
        const label =
          e.goto === "END" || e.goto === "ABORT" || e.goto === "HUMAN_ESCALATION"
            ? e.goto
            : stepMap?.get(e.goto)?.name || e.goto;
        passParts.push(label);
      }
    }
    const uniquePass = [...new Set(passParts)];
    const passStr = uniquePass.length > 0 ? `→ ${uniquePass.join(" / ")}` : "→ END";

    const failEdges = getEdges(step.transitions?.on_fail);
    const failTargets = [];
    for (const fe of failEdges) {
      if (!fe?.goto) continue;
      const label =
        fe.goto === "END" || fe.goto === "ABORT" || fe.goto === "HUMAN_ESCALATION"
          ? fe.goto
          : stepMap?.get(fe.goto)?.name || fe.goto;
      failTargets.push(label);
    }
    const uniqueFail = [...new Set(failTargets)];
    return uniqueFail.length > 0 ? `${passStr}  ·  ✕ ${uniqueFail.join(" / ")}` : passStr;
  }

  renderCard(step, idx, st, t, cx, primaryWaitingStepId = null, opts = {}) {
    const isKanban = opts?.variant === "kanban";
    const idPrefix = opts?.idPrefix || "";
    const stepMap = opts?.stepMap || null;
    const status = st.stepStatus?.[step.id] || "idle";
    const isSelected = st.selectedStepId === step.id;
    const isPrimaryBtn = isSelected || (idx === 0 && !st.selectedStepId);
    const trigType = step.trigger?.type || (idx === 0 ? "manual" : "after_step");
    const kicker = step.uses
      ? "↗ Sub-workflow"
      : step.execution?.mode === "for_each"
      ? `∥ for_each (×${step.execution.max_concurrency || 3})`
      : trigType === "manual"
      ? "⚡ Manual · Agent"
      : trigType === "webhook"
      ? "⚡ Webhook · Agent"
      : trigType === "schedule"
      ? "⏱ Schedule · Agent"
      : "◈ Agent";

    const stepTerm = st.stepTerminals?.[step.id] || null;
    const tabCount = Array.isArray(stepTerm?.tabs) ? stepTerm.tabs.length : stepTerm ? 1 : 0;
    const tabBtnLabel = tabCount > 1 ? `↗ Tabs (${tabCount})` : "↗ Tab";
    const escalationReason = st.stepEscalation?.[step.id] || "";
    const isEscalated = status === "waiting_human" && Boolean(escalationReason);
    const pal = opts?.pal || getHerdrPalette(t);

    const {
      borderColor: borderCol,
      badge: statusBadge,
      btnBg,
      btnFg,
    } = getStepStatusStyle(status, pal, {
      isSelected,
      isEscalated,
      hasHumanGate: (step.verification || []).some((v) => v.type === "human"),
      hasGate: (step.verification || []).length > 0,
      isPrimaryBtn,
    });

    const preview = String(step.instructions || "Executes step instructions.").replace(/\s+/g, " ").slice(0, 78);
    const provBadge = getStepProviderBadgeLabel(step, this.runtimeProfiles);
    const agent = step.uses ? step.uses : step.executor?.agent || "orchestrator";
    const model = step.uses ? "sub-workflow" : step.executor?.model || step.executor?.effort || "medium";
    const failList = getEdges(step.transitions?.on_fail);
    const retryMax = failList.reduce((acc, fe) => Math.max(acc, Number(fe?.bounds?.max) || 0), 0);
    const kickerLine = retryMax ? `${kicker}  ·  ↺ max ${retryMax}` : kicker;
    const assignee = String(step.assignee || "").trim();

    let footer;
    if (status === "waiting_human") {
      footer = h_flex().gap(6).w_full()
        .child(
          div().id(`${idPrefix}approve-${step.id}`).flex_1().h(28).rounded(8).bg(pal.successSolid).text_color(pal.successDarkText)
            .text_size(11).flex().items_center().justify_center().cursor_pointer()
            .on_click((_, cx) => this.resolveHuman(step.id, "approve", cx))
            .child(isEscalated ? "✓ Continue" : "✓ Approve")
        )
        .child(
          div().id(`${idPrefix}reject-${step.id}`).flex_1().h(28).rounded(8).bg(pal.dangerBgSoft).border_1().border_color(pal.dangerBorder)
            .text_color(pal.dangerText).text_size(11).flex().items_center().justify_center().cursor_pointer()
            .on_click((_, cx) => this.resolveHuman(step.id, "reject", cx))
            .child(isEscalated ? "✕ Abort" : "✕ Reject")
        )
        .when(Boolean(stepTerm), (el) =>
          el.child(
            div().id(`${idPrefix}tab-${step.id}`).px(7).h(28).rounded(8).bg(pal.surfaceAlt).border_1().border_color(pal.border)
              .text_color(pal.accentText).text_size(10.5).flex().items_center().justify_center().cursor_pointer().flex_none()
              .on_click(() => this.focusStepSession(step.id))
              .child(tabBtnLabel)
          )
        );
    } else if ((status === "running" || status === "blocked") && stepTerm) {
      const activeLiveCount = Array.isArray(stepTerm.tabs) ? stepTerm.tabs.length : (stepTerm.address ? 1 : 0);
      const doneBtnLabel = activeLiveCount > 1 ? `✓ Done (1/${activeLiveCount})` : "✓ Done";
      footer = h_flex().gap(6).w_full()
        .child(
          h_flex().id(`${idPrefix}tab-${step.id}`).flex_1().h(30).rounded(8)
            .bg(status === "blocked" ? pal.warningBg : pal.accentBg)
            .text_color(status === "blocked" ? pal.warningText : pal.accentText)
            .text_size(11).gap(5).items_center().justify_center().cursor_pointer()
            .on_click(() => this.focusStepSession(step.id))
            .child(div().frames(["◐", "◓", "◑", "◒"], 120))
            .child(status === "blocked" ? "↗ Input Tab" : tabCount > 1 ? `↗ Tabs (${tabCount})` : "↗ Open Tab")
        )
        .child(
          div().id(`${idPrefix}done-${step.id}`).px(10).h(30).rounded(8).bg(pal.successBg).border_1().border_color(pal.successBorder)
            .text_color(pal.successText).text_size(11).flex().items_center().justify_center().cursor_pointer().flex_none()
            .on_click((_, cx) => this.resolveLiveStep(step.id, "passed", cx))
            .child(doneBtnLabel)
        );
    } else {
      const actionMeta = stepCardRunActionMeta(status);
      const btnLabel = actionMeta.label;
      const inCount = Array.isArray(step.inputs) ? step.inputs.length : 0;
      const outCount = Array.isArray(step.outputs) ? step.outputs.length : 0;
      const hasArtifacts = inCount + outCount > 0;
      const isFilesActive = this.filesDrawerOpen && this.filesStepId === step.id;

      footer = h_flex().gap(6).w_full()
        .child(
          h_flex().id(`${idPrefix}run-${step.id}`).flex_1().h(30).rounded(8).bg(btnBg).text_color(btnFg)
            .text_size(11.5).gap(6).items_center().justify_center().cursor_pointer()
            .on_click((_, cx) => {
              if (status !== "running" && status !== "blocked") cx.spawn((cx) => this.runFullWorkflow(cx, { startStepId: step.id }));
            })
            .when(status === "running", (el) => el.child(div().frames(["◐", "◓", "◑", "◒"], 120)))
            .child(btnLabel)
        )
        .when(hasArtifacts, (el) =>
          el.child(
            div().id(`${idPrefix}files-${step.id}`).px(7).h(30).rounded(8)
              .bg(isFilesActive ? pal.accentBg : pal.surfaceAlt)
              .border_1().border_color(isFilesActive ? pal.accentText : pal.border)
              .text_color(isFilesActive ? pal.accentText : pal.fgSecondary)
              .text_size(10.5).flex().items_center().justify_center().cursor_pointer().flex_none()
              .on_click((_, cx) => this.openStepFiles(step.id, cx))
              .child(`Files ${inCount}/${outCount}`)
          )
        )
        .when(Boolean(stepTerm), (el) =>
          el.child(
            div().id(`${idPrefix}tab-${step.id}`).px(8).h(30).rounded(8).bg(pal.surfaceAlt).border_1().border_color(pal.border)
              .text_color(pal.accentText).text_size(11).flex().items_center().justify_center().cursor_pointer().flex_none()
              .on_click(() => this.focusStepSession(step.id))
              .child(tabBtnLabel)
          )
        );
    }

    const humanGateMsg =
      escalationReason ||
      (step.verification || []).find((v) => v?.type === "human")?.message ||
      "Review outputs and approve or reject:";

    const cardBody = v_flex().id(`${idPrefix}card-${step.id}`).w_full()
      .when(!isKanban, (el) => el.h_full().justify_between())
      .when(isKanban, (el) => el.flex_none())
      .rounded(12).bg(pal.surface)
      .when(status !== "running" && status !== "blocked", (el) => el.border_1().border_color(borderCol).shadow_md())
      .p(10).gap(isKanban ? 6 : 5).cursor_pointer()
      .on_click((_, cx) => {
        if (st.selectedStepId !== step.id) {
          this.clearRejectInput();
        }
        this.lastCenteredStepId = step.id;
        updateSharedState({ selectedStepId: step.id, focusSource: "canvas" });
        cx.notify();
      })
      .when(isKanban, (el) =>
        el
          .child(
            h_flex().items_center().justify_between().gap(6)
              .child(
                h_flex().items_center().gap(5).min_w(0).flex_1()
                  .child(
                    div().px(5).py(1).rounded(5).bg(pal.surfaceAlt).text_size(9.5).text_color(pal.fgMuted).flex_none()
                      .child(`#${idx + 1}`)
                  )
                  .child(div().text_size(10).text_color(pal.fgMuted).truncate().child(kickerLine))
                  .when(Boolean(assignee), (r) =>
                    r.child(
                      div().px(6).py(1).rounded_full().bg(pal.surfaceAlt).border_1().border_color(pal.border)
                        .text_size(9.5).text_color(pal.fgSecondary).max_w(104).truncate().flex_none()
                        .child(`👤 ${assignee}`)
                    )
                  )
              )
              .when(Boolean(statusBadge), (r) =>
                r.child(
                  div().px(6).py(2).rounded(6).bg(statusBadge.bg).text_color(statusBadge.fg).text_size(9.5).flex_none()
                    .child(statusBadge.text)
                )
              )
          )
          .child(div().text_size(12.5).text_color(pal.fg).truncate().child(step.name || step.id))
      )
      .when(!isKanban, (el) =>
        el.child(
          h_flex().items_center().justify_between().gap(6)
            .child(div().text_size(12.5).text_color(pal.fg).truncate().child(step.name || step.id))
            .when(Boolean(statusBadge), (r) =>
              r.child(
                div().px(6).py(2).rounded(6).bg(statusBadge.bg).text_color(statusBadge.fg).text_size(9.5).flex_none()
                  .child(statusBadge.text)
              )
            )
        )
      )
      .when(status === "waiting_human", (el) =>
        el
          .child(
            div().text_size(10).text_color(isEscalated ? pal.dangerText : pal.warningText).truncate().child(humanGateMsg)
          )
          .child(
            step.id === primaryWaitingStepId && this.rejectInput
              ? div().id(`${idPrefix}reject-inp-${step.id}`).w_full().bg(pal.inputBg).border_1().border_color(pal.border).rounded(6).px(6).py(2).text_size(10.5)
                  .child(Input.new(this.rejectInput))
              : div().id(`${idPrefix}reject-inp-${step.id}`).w_full().bg(pal.inputBg).border_1().border_color(pal.border).rounded(6).px(6).py(3).text_size(10).text_color(pal.fgSubtle).truncate()
                  .child("Click card to add reject comment…")
          )
      )
      .when(status !== "waiting_human", (el) =>
        el
          .child(div().text_size(10.5).text_color(pal.fgMuted).h(30).overflow_hidden().child(preview))
          .child(
            h_flex().items_center().justify_between().gap(8).text_size(10)
              .child(
                h_flex().items_center().gap(5).min_w(0)
                  .child(div().size(7).rounded_full().bg(agent === "orchestrator" ? pal.working : pal.warning).flex_none())
                  .when(Boolean(provBadge) && !step.uses, (r) =>
                    r.child(
                      div().px(4).py(1).rounded(4).bg(pal.accentBg).text_color(pal.accentText).text_size(9).flex_none()
                        .child(provBadge)
                    )
                  )
                  .child(div().text_color(pal.fgSecondary).truncate().child(agent))
              )
              .child(div().text_color(pal.fgMuted).truncate().child(model))
          )
      )
      .when(isKanban && Boolean(stepMap), (el) =>
        el.child(
          h_flex().items_center().gap(4).px(6).py(3).rounded(6).bg(pal.inputBg).border_1().border_color(pal.border)
            .child(div().text_size(10).text_color(pal.fgMuted).truncate().child(this.formatTransitionHint(step, stepMap)))
        )
      )
      .child(footer);

    // Clockwise perimeter border runner synced to core/flow-layout.js RUNNING_BORDER_ANIM (1.8s loop)
    let framedCard = cardBody;
    if (status === "running" || status === "blocked") {
      this.ensureBorderTicker(cx);
      const isBlocked = status === "blocked";
      const beamColor = isBlocked ? RUNNING_BORDER_ANIM.blocked : RUNNING_BORDER_ANIM.accent;
      const baseBorder = isBlocked ? pal.warningSoftBorder : pal.skipBorder;
      const z = isKanban ? 1 : this.zoom || CANVAS_ZOOM_BOUNDS.defaultZoom;
      const cardW = isKanban ? 268 : Math.round(CARD_W * z);
      const cardH = isKanban ? 168 : Math.round(CARD_H * z);
      const beamLen = 76;
      const p = this.borderPhase || 0;
      let beamEl;
      if (p < 0.25) {
        const f = p / 0.25;
        beamEl = div().absolute().top(0).left(Math.round(f * Math.max(0, cardW - beamLen))).w(beamLen).h(3).rounded_full().bg(beamColor);
      } else if (p < 0.5) {
        const f = (p - 0.25) / 0.25;
        beamEl = div().absolute().right(0).top(Math.round(f * Math.max(0, cardH - beamLen))).w(3).h(beamLen).rounded_full().bg(beamColor);
      } else if (p < 0.75) {
        const f = (p - 0.5) / 0.25;
        beamEl = div().absolute().bottom(0).right(Math.round(f * Math.max(0, cardW - beamLen))).w(beamLen).h(3).rounded_full().bg(beamColor);
      } else {
        const f = (p - 0.75) / 0.25;
        beamEl = div().absolute().left(0).bottom(Math.round(f * Math.max(0, cardH - beamLen))).w(3).h(beamLen).rounded_full().bg(beamColor);
      }
      framedCard = div()
        .relative()
        .w_full()
        .when(!isKanban, (el) => el.h_full())
        .when(isKanban, (el) => el.flex_none())
        .p(2)
        .rounded(14)
        .bg(isBlocked ? pal.warningSoftBg : pal.skipBgSoft)
        .border_1()
        .border_color(baseBorder)
        .shadow_lg()
        .overflow_hidden()
        .child(beamEl)
        .child(cardBody);
    }

    return { kickerLine, framedCard, assignee };
  }

  renderKanban(steps, stepMap, st, t, cx, primaryWaitingStepId) {
    const planned = [];
    const ongoing = [];
    const done = [];

    steps.forEach((step, idx) => {
      const status = st.stepStatus?.[step.id] || "idle";
      if (status === "passed") {
        done.push({ step, idx });
      } else if (status === "running" || status === "blocked" || status === "waiting_human" || status === "failed") {
        ongoing.push({ step, idx });
      } else {
        planned.push({ step, idx });
      }
    });

    const columns = [
      {
        id: "planned",
        title: "Planned",
        dotColor: "#94a3b8",
        countBg: "#94a3b822",
        countFg: "#cbd5e1",
        emptyHint: "Idle steps waiting to run",
        items: planned,
      },
      {
        id: "ongoing",
        title: "Ongoing",
        dotColor: "#60a5fa",
        countBg: "#3b82f626",
        countFg: "#93c5fd",
        emptyHint: "Active, blocked, or failed steps",
        items: ongoing,
      },
      {
        id: "done",
        title: "Done",
        dotColor: "#34d399",
        countBg: "#05966933",
        countFg: "#34d399",
        emptyHint: "Passed steps appear here",
        items: done,
      },
    ];

    return h_flex()
      .id("awf-kanban-board")
      .flex_1()
      .min_h(0)
      .min_w(0)
      .w_full()
      .gap(12)
      .p(14)
      .overflow_hidden()
      .children(
        columns.map((col) =>
          v_flex()
            .id(`kb-col-${col.id}`)
            .flex_1()
            .min_w(0)
            .h_full()
            .rounded(12)
            .bg("#101217")
            .border_1()
            .border_color(t.border)
            .overflow_hidden()
            .child(
              h_flex()
                .px(12)
                .py(10)
                .gap(8)
                .items_center()
                .justify_between()
                .bg("#13161d")
                .border_b_1()
                .border_color(t.border)
                .flex_none()
                .child(
                  h_flex()
                    .items_center()
                    .gap(7)
                    .min_w(0)
                    .child(div().size(8).rounded_full().bg(col.dotColor).flex_none())
                    .child(div().text_size(12).text_color("#f3f4f6").truncate().child(col.title))
                )
                .child(
                  div()
                    .px(7)
                    .py(2)
                    .rounded_full()
                    .bg(col.countBg)
                    .text_color(col.countFg)
                    .text_size(10.5)
                    .flex_none()
                    .child(String(col.items.length))
                )
            )
            .child(
              div()
                .relative()
                .flex_1()
                .min_h(0)
                .w_full()
                .child(
                  v_flex()
                    .id(`kb-scroll-${col.id}`)
                    .size_full()
                    .overflow_y_scroll()
                    .p(10)
                    .pr(14)
                    .gap(10)
                    .when(col.items.length === 0, (el) =>
                      el.child(
                        v_flex()
                          .w_full()
                          .py(28)
                          .px(12)
                          .rounded(10)
                          .border_1()
                          .border_dashed()
                          .border_color("#242832")
                          .items_center()
                          .justify_center()
                          .gap(4)
                          .child(div().text_size(11.5).text_color("#64748b").child("No steps"))
                          .child(div().text_size(10).text_color("#475569").child(col.emptyHint))
                      )
                    )
                    .when(col.items.length > 0, (el) =>
                      el.children(
                        col.items.map(({ step, idx }) => {
                          const { framedCard } = this.renderCard(step, idx, st, t, cx, primaryWaitingStepId, {
                            variant: "kanban",
                            idPrefix: "kb-",
                            stepMap,
                          });
                          return framedCard;
                        })
                      )
                    )
                )
                .child(Scrollbar.vertical(`kb-scroll-${col.id}`).absolute().inset_0())
            )
        )
      );
  }

  getFlowLayout(st) {
    const doc = st.doc || DEFAULT_DEMO_WORKFLOW;
    const key = `${st.revision || 0}:${this.direction}:${(doc.steps || []).length}:${doc.metadata?.id || ""}`;
    if (this.lastLayoutKey !== key || !this.flowLayout) {
      this.flowLayout = buildFlowLayout(doc, this.direction);
      this.lastLayoutKey = key;
    }
    return this.flowLayout;
  }

  render(cx) {
    const t = theme();
    const pal = getHerdrPalette(t);
    const st = getOrInitSharedState();
    const doc = st.doc || DEFAULT_DEMO_WORKFLOW;
    const steps = doc.steps || [];
    const entryTrigger = steps[0]?.trigger || null;
    const stepMap = new Map(steps.map((s) => [s.id, s]));
    const isRunning = st.runStatus === "running" || st.runStatus === "paused";
    const logs = st.logs || [];
    const fl = this.viewMode === "flow" ? this.getFlowLayout(st) : null;
    const waitingIds = steps.filter((s) => st.stepStatus?.[s.id] === "waiting_human").map((s) => s.id);
    const primaryWaitingStepId = waitingIds.includes(st.selectedStepId) ? st.selectedStepId : waitingIds[0] || null;
    const docVars = Array.isArray(doc.workspace?.variables) ? doc.workspace.variables : [];
    const missingVars = docVars.filter((v) => v && !this.varInputs.has(v));
    if (missingVars.length > 0 && !this.varSyncPending && !checking()) {
      this.varSyncPending = true;
      cx.spawn(async (spawnCx) => {
        this.varSyncPending = false;
        const cur = getOrInitSharedState();
        this.syncVarInputs(cur.doc, cur.varValues || {}, spawnCx, { notifyOnChange: true });
      });
    }
    if (this.viewMode === "flow" && st.selectedStepId && st.focusSource === "builder" && st.selectedStepId !== this.lastCenteredStepId) {
      this.lastCenteredStepId = st.selectedStepId;
      this.centerOnStep(st.selectedStepId);
    }

    return v_flex().id("awf-canvas-root").size_full().bg(pal.bg).text_color(pal.fg).track_focus(this.handle)
      .on_mouse_move((ev, cx) => {
        if (this.dragLogResize) {
          if (ev?.pressed_button && ev.pressed_button !== "left") {
            this.dragLogResize = null;
            cx.notify();
            return;
          }
          const dy = (Number(ev?.position?.y) || this.dragLogResize.startY) - this.dragLogResize.startY;
          this.logHeight = Math.max(70, Math.min(420, Math.round(this.dragLogResize.startH - dy)));
          cx.notify();
          return;
        }
        if (!this.dragScroll) return;
        if (ev?.pressed_button && ev.pressed_button !== "left") {
          this.dragScroll = null;
          cx.notify();
          return;
        }
        const ds = this.dragScroll;
        const usable = Math.max(1, ds.trackLen - ds.thumbLen);
        const span = ds.maxPan - ds.minPan;
        if (ds.axis === "y") {
          const dy = (Number(ev?.position?.y) || ds.startMouse) - ds.startMouse;
          this.panY = Math.max(ds.minPan, Math.min(ds.maxPan, ds.startPan - (dy / usable) * span));
        } else if (ds.axis === "x") {
          const dx = (Number(ev?.position?.x) || ds.startMouse) - ds.startMouse;
          this.panX = Math.max(ds.minPan, Math.min(ds.maxPan, ds.startPan - (dx / usable) * span));
        }
        cx.notify();
      })
      .on_mouse_up("left", (_, cx) => {
        if (this.dragScroll || this.dragLogResize) {
          this.dragScroll = null;
          this.dragLogResize = null;
          cx.notify();
        }
      })
      // Top Toolbar (wraps cleanly when split narrow)
      .child(
        h_flex().min_h(42).px(10).py(6).gap(6).items_center().justify_between().flex_wrap().bg("#121418").border_b_1().border_color(t.border).flex_none()
          .child(
            h_flex().items_center().gap(6).min_w(0)
              .child(div().text_size(12).text_color("#f3f4f6").max_w(180).truncate().child(`◈ ${doc.metadata?.name || "AgenticWorkflow"}`))
              .child(
                div().id("awf-load-folder").px(7).py(3).rounded(6).bg("#1d2027").text_size(10.5).text_color("#c8ced8").cursor_pointer().flex_none()
                  .hover((s) => s.bg("#242832"))
                  .on_click((_, cx) => cx.spawn((cx) => this.loadFolder(cx)))
                  .child("Load Folder…")
              )
              .child(
                div().id("awf-open-yaml").px(7).py(3).rounded(6).bg("#1d2027").text_size(10.5).text_color("#c8ced8").cursor_pointer().flex_none()
                  .hover((s) => s.bg("#242832"))
                  .on_click((_, cx) => cx.spawn((cx) => this.openYamlFile(cx)))
                  .child("YAML…")
              )
          )
          .child(
            h_flex().items_center().gap(5).flex_wrap()
              // Built-in Schedule / Webhook Trigger Controls Pill
              .when(entryTrigger?.type === "schedule" || entryTrigger?.type === "webhook", (el) => {
                if (entryTrigger.type === "schedule") {
                  const cronLabel = entryTrigger.cron || "* * * * *";
                  return el.child(
                    h_flex().id("awf-trig-schedule").px(6).py(2).rounded(7).bg("#181b22").border_1()
                      .border_color(this.autoScheduleEnabled ? "#10b98188" : "#2d323e").gap(5).items_center().text_size(10).flex_none()
                      .child(div().text_color("#fbbf24").max_w(110).truncate().child(`⏱ ${cronLabel}`))
                      .child(
                        div().id("awf-auto-sched-btn").px(5).py(2).rounded(5).cursor_pointer()
                          .bg(this.autoScheduleEnabled ? "#05966944" : "#242832")
                          .text_color(this.autoScheduleEnabled ? "#34d399" : "#94a3b8")
                          .on_click((_, cx) => this.toggleAutoSchedule(cx))
                          .child(this.autoScheduleEnabled ? "Auto: On" : "Auto: Off")
                      )
                      .child(
                        div().id("awf-sched-daemon-btn").px(5).py(2).rounded(5).bg("#1d2027").text_color("#93c5fd").cursor_pointer()
                          .hover((s) => s.bg("#242832"))
                          .on_click((_, cx) => cx.spawn((cx) => this.launchTriggerDaemon("schedule", cx)))
                          .child("Daemon")
                      )
                  );
                }
                const hookPath = entryTrigger.path || `/webhooks/${doc.metadata?.id || "workflow"}`;
                return el.child(
                  h_flex().id("awf-trig-webhook").px(6).py(2).rounded(7).bg("#181b22").border_1().border_color("#2d323e")
                    .gap(5).items_center().text_size(10).flex_none()
                    .child(div().text_color("#a78bfa").max_w(130).truncate().child(`⚡ ${hookPath}`))
                    .child(
                      div().id("awf-webhook-test-btn").px(5).py(2).rounded(5).bg("#7c3aed33").text_color("#c4b5fd").cursor_pointer()
                        .hover((s) => s.bg("#7c3aed55"))
                        .on_click((_, cx) =>
                          cx.spawn((cx) =>
                            this.runFullWorkflow(cx, {
                              triggerPayload: {
                                trigger: "webhook",
                                path: hookPath,
                                event: entryTrigger.event || "manual_test",
                                triggeredAt: new Date().toISOString(),
                              },
                            })
                          )
                        )
                        .child("Test")
                    )
                    .child(
                      div().id("awf-webhook-daemon-btn").px(5).py(2).rounded(5).bg("#1d2027").text_color("#93c5fd").cursor_pointer()
                        .hover((s) => s.bg("#242832"))
                        .on_click((_, cx) => cx.spawn((cx) => this.launchTriggerDaemon("webhook", cx)))
                        .child("Server")
                    )
                );
              })
              // Synced Provider Dropdown (Claude Code, Antigravity, Codex, OpenCode, etc.)
              .when((this.runtimeOrder || []).length > 0, (el) => {
                const activeRtId = st.selectedRuntime || this.runtimeOrder[0];
                const activeRt = this.runtimeProfiles?.[activeRtId];
                const label = activeRt ? `${activeRt.shortName}${activeRt.detected ? " · host" : ""}` : "Provider…";
                const trigger = h_flex().id("c-prov-btn").px(7).py(3).rounded(6).bg("#1d2027").border_1()
                  .border_color(this.providerMenuOpen ? "#3b82f6" : "#2d323e").gap(5).items_center().text_size(10.5).text_color("#f3f4f6").cursor_pointer().flex_none()
                  .hover((s) => s.bg("#242832"))
                  .on_click((_, cx) => {
                    this.providerMenuOpen = !this.providerMenuOpen;
                    cx.notify();
                  })
                  .child(div().truncate().child(label))
                  .child(div().text_size(9).text_color("#848c99").child(this.providerMenuOpen ? "▴" : "▾"));

                const optEls = this.runtimeOrder.map((id, i) => {
                  const p = this.runtimeProfiles[id];
                  const isAct = id === activeRtId;
                  return h_flex().id(`c-prov-opt-${i}`).px(8).py(5).rounded(5).items_center().justify_between().gap(6).text_size(10.5).cursor_pointer().flex_none()
                    .bg(isAct ? "#3b82f62e" : "#181b22")
                    .text_color(isAct ? "#93c5fd" : "#d1d5db")
                    .hover((s) => s.bg("#252a36"))
                    .on_click((_, cx) => {
                      this.providerMenuOpen = false;
                      updateSharedState({ selectedRuntime: id });
                      cx.notify();
                    })
                    .child(div().truncate().child(`${p.shortName}${p.detected ? " · host" : ""}`))
                    .when(isAct, (r) => r.child(div().text_size(10).text_color("#60a5fa").child("✓")));
                });
                const listBody = optEls.length > 9
                  ? div().relative().w_full().h(260)
                      .child(v_flex().id("c-prov-scroll").size_full().overflow_y_scroll().gap(1).pr(8).children(optEls))
                      .child(Scrollbar.vertical("c-prov-scroll").absolute().inset_0())
                  : v_flex().id("c-prov-scroll").w_full().gap(1).children(optEls);
                const menu = div().id("c-prov-menu").min_w(170).max_w(260).mt(4).p(4).rounded(8).bg("#181b22").border_1().border_color("#3b82f688").shadow_lg()
                  .on_mouse_down_out((_, cx) => {
                    if (this.providerMenuOpen) { this.providerMenuOpen = false; cx.notify(); }
                  })
                  .child(listBody);
                return el.child(Popup.new("c-prov-pop", trigger).anchor("top_right").when(this.providerMenuOpen, (p) => p.content(menu)));
              })
              // Flow Direction (TD / LR) & Kanban View Toggle
              .child(
                h_flex().rounded(7).bg(pal.surfaceAlt).p(2).gap(2).text_size(10.5)
                  .child(
                    div().id("dir-td").px(6).py(2).rounded(5).cursor_pointer()
                      .bg(this.viewMode === "flow" && this.direction === "TD" ? pal.selectedBg : pal.clearBg)
                      .text_color(this.viewMode === "flow" && this.direction === "TD" ? pal.fg : pal.fgMuted)
                      .on_click((_, cx) => {
                        if (this.viewMode !== "flow" || this.direction !== "TD") {
                          this.viewMode = "flow";
                          if (this.direction !== "TD") {
                            this.direction = "TD";
                            this.panX = 0;
                            this.panY = 0;
                            this.lastLayoutKey = "";
                          }
                          cx.notify();
                        }
                      })
                      .child("↓ TD")
                  )
                  .child(
                    div().id("dir-lr").px(6).py(2).rounded(5).cursor_pointer()
                      .bg(this.viewMode === "flow" && this.direction === "LR" ? pal.selectedBg : pal.clearBg)
                      .text_color(this.viewMode === "flow" && this.direction === "LR" ? pal.fg : pal.fgMuted)
                      .on_click((_, cx) => {
                        if (this.viewMode !== "flow" || this.direction !== "LR") {
                          this.viewMode = "flow";
                          if (this.direction !== "LR") {
                            this.direction = "LR";
                            this.panX = 0;
                            this.panY = 0;
                            this.lastLayoutKey = "";
                          }
                          cx.notify();
                        }
                      })
                      .child("→ LR")
                  )
                  .child(
                    div().id("view-kanban").px(6).py(2).rounded(5).cursor_pointer()
                      .bg(this.viewMode === "kanban" ? pal.selectedBg : pal.clearBg)
                      .text_color(this.viewMode === "kanban" ? pal.fg : pal.fgMuted)
                      .on_click((_, cx) => {
                        if (this.viewMode !== "kanban") {
                          this.viewMode = "kanban";
                          this.dragScroll = null;
                          cx.notify();
                        }
                      })
                      .child("▥ Kanban")
                  )
              )
              .when(this.viewMode === "flow", (el) =>
                el.child(
                  h_flex().rounded(7).bg(pal.surfaceAlt).p(2).gap(1).text_size(10.5).items_center()
                    .child(
                      div().id("awf-zoom-out").px(6).py(2).rounded(5).cursor_pointer().text_color(pal.fgSecondary)
                        .hover((s) => s.bg(pal.selectedBg))
                        .on_click((_, cx) => {
                          this.zoom = Math.max(CANVAS_ZOOM_BOUNDS.min, Math.round(((this.zoom || 1) - CANVAS_ZOOM_BOUNDS.step) * 100) / 100);
                          cx.notify();
                        })
                        .child("−")
                    )
                    .child(
                      div().id("awf-zoom-reset").px(6).py(2).rounded(5).cursor_pointer().text_color(pal.fgMuted)
                        .hover((s) => s.bg(pal.selectedBg))
                        .on_click((_, cx) => {
                          this.zoom = CANVAS_ZOOM_BOUNDS.defaultZoom;
                          cx.notify();
                        })
                        .child(`${Math.round((this.zoom || 1) * 100)}%`)
                    )
                    .child(
                      div().id("awf-zoom-in").px(6).py(2).rounded(5).cursor_pointer().text_color(pal.fgSecondary)
                        .hover((s) => s.bg(pal.selectedBg))
                        .on_click((_, cx) => {
                          this.zoom = Math.min(CANVAS_ZOOM_BOUNDS.max, Math.round(((this.zoom || 1) + CANVAS_ZOOM_BOUNDS.step) * 100) / 100);
                          cx.notify();
                        })
                        .child("+")
                    )
                )
              )
              .child(
                h_flex().rounded(7).bg(pal.surfaceAlt).p(2).gap(2).text_size(10.5)
                  .child(
                    div().id("mode-dry").px(7).py(2).rounded(5).cursor_pointer()
                      .bg(st.mode === "dry-run" ? pal.selectedBg : pal.clearBg)
                      .text_color(st.mode === "dry-run" ? pal.fg : pal.fgMuted)
                      .on_click((_, cx) => { updateSharedState({ mode: "dry-run" }); cx.notify(); })
                      .child("Dry")
                  )
                  .child(
                    div().id("mode-live").px(7).py(2).rounded(5).cursor_pointer()
                      .bg(st.mode === "live" ? pal.selectedBg : pal.clearBg)
                      .text_color(st.mode === "live" ? pal.fg : pal.fgMuted)
                      .on_click((_, cx) => { updateSharedState({ mode: "live" }); cx.notify(); })
                      .child("Live")
                  )
              )
              .when(!isRunning && Boolean(this.resumableCheckpoint), (el) =>
                el.child(
                  div().id("awf-resume-run").px(8).py(4).rounded(7).cursor_pointer().text_size(11)
                    .bg("#f59e0b2e").border_1().border_color("#f59e0b88").text_color("#fbbf24")
                    .hover((s) => s.bg("#f59e0b44"))
                    .on_click((_, cx) => cx.spawn((cx) => this.resumeWorkflow(cx)))
                    .child("↻ Resume")
                )
              )
              .child(
                (() => {
                  const totalTrigs = (this.discoveredTriggers?.schedules?.length || 0) + (this.discoveredTriggers?.webhooks?.length || 0);
                  const trigBtn = h_flex().id("awf-triggers-pop-btn").px(7).py(3).rounded(6).bg("#1d2027").border_1()
                    .border_color(this.triggersMenuOpen ? "#3b82f6" : "#2d323e").gap(5).items_center().text_size(10.5).text_color("#c8ced8").cursor_pointer().flex_none()
                    .hover((s) => s.bg("#242832"))
                    .on_click((_, cx) => {
                      this.triggersMenuOpen = !this.triggersMenuOpen;
                      if (this.triggersMenuOpen) cx.spawn((cx) => this.refreshDiscoveredTriggers(cx));
                      cx.notify();
                    })
                    .child(`Triggers (${totalTrigs})`);
                  const scheds = this.discoveredTriggers?.schedules || [];
                  const hooks = this.discoveredTriggers?.webhooks || [];
                  const trigMenu = v_flex().id("awf-triggers-menu").w(320).mt(4).p(10).rounded(10).bg("#181b22").border_1().border_color("#3b82f688").shadow_lg().gap(8)
                    .on_mouse_down_out((_, cx) => {
                      if (this.triggersMenuOpen) { this.triggersMenuOpen = false; cx.notify(); }
                    })
                    .child(
                      h_flex().justify_between().items_center()
                        .child(div().text_size(11.5).text_color("#f3f4f6").child("Discovered Triggers"))
                        .child(
                          div().id("awf-trig-ref").px(6).py(2).rounded(5).bg("#232730").text_size(10).text_color("#93c5fd").cursor_pointer()
                            .on_click((_, cx) => cx.spawn((cx) => this.refreshDiscoveredTriggers(cx)))
                            .child("↻ Refresh")
                        )
                    )
                    .child(div().text_size(10.5).text_color("#94a3b8").child(`Schedules (${scheds.length})`))
                    .when(scheds.length === 0, (r) => r.child(div().text_size(10).text_color("#64748b").child("No schedule triggers found.")))
                    .children(
                      scheds.map((sc, i) =>
                        v_flex().id(`awf-tsc-${i}`).p(6).rounded(7).bg("#111318").border_1().border_color("#242832").gap(2)
                          .child(div().text_size(10.5).text_color("#e5e7eb").child(`${sc.workflowName || sc.workflowId} · ${sc.stepId}`))
                          .child(div().text_size(10).text_color("#fbbf24").child(sc.timezone ? `${sc.cron} (${sc.timezone})` : sc.cron))
                      )
                    )
                    .child(div().text_size(10.5).text_color("#94a3b8").child(`Webhooks (${hooks.length})`))
                    .when(hooks.length === 0, (r) => r.child(div().text_size(10).text_color("#64748b").child("No webhook triggers found.")))
                    .children(
                      hooks.map((wh, i) =>
                        v_flex().id(`awf-twh-${i}`).p(6).rounded(7).bg("#111318").border_1().border_color("#242832").gap(2)
                          .child(div().text_size(10.5).text_color("#e5e7eb").child(`${wh.workflowName || wh.workflowId} · ${wh.stepId}`))
                          .child(div().text_size(10).text_color("#93c5fd").child(wh.event ? `${wh.path} (${wh.event})` : wh.path))
                      )
                    );
                  return Popup.new("awf-triggers-pop", trigBtn).anchor("top_right").when(this.triggersMenuOpen, (p) => p.content(trigMenu));
                })()
              )
              .child(
                div().id("awf-run-all").px(9).py(4).rounded(7).cursor_pointer().text_size(11)
                  .bg(isRunning ? "#f8717126" : "#f3f4f6")
                  .text_color(isRunning ? "#fca5a5" : "#0e1014")
                  .on_click((_, cx) => cx.spawn((cx) => this.runFullWorkflow(cx)))
                  .child(isRunning ? "■ Stop" : "Run ▷")
              )
              .child(
                div().id("awf-reset-run").px(7).py(4).rounded(7).bg("#1d2027").border_1().border_color("#2d323e").text_color("#94a3b8").text_size(11).cursor_pointer()
                  .hover((s) => s.bg("#242832"))
                  .on_click((_, cx) => this.resetWorkflowRun(cx))
                  .child("↺")
              )
              .child(
                div().id("awf-split-builder").px(8).py(4).rounded(7).bg("#1d2027").text_color("#c8ced8").text_size(10.5).cursor_pointer()
                  .hover((s) => s.bg("#242832"))
                  .on_click(() => run("pane.split", { direction: "right", mod: "agenticworkflow-builder" }))
                  .child("◧ Builder")
              )
          )
      )
      // Loaded Folder Path + Workflow File Switcher Bar (floating Popup — zero layout shift!)
      .child(
        (() => {
          const curPath = st.filePath || "";
          const curFolder = st.loadedFolder || (curPath ? curPath.slice(0, curPath.lastIndexOf("/")) : "");
          const curFileName = curPath ? curPath.slice(curPath.lastIndexOf("/") + 1) : "";
          const files = Array.isArray(st.folderFiles) ? st.folderFiles : [];

          const fileTrigger = h_flex().id("c-wf-file-btn").px(8).py(3).rounded(6).bg("#1d2027").border_1()
            .border_color(this.fileMenuOpen ? "#3b82f6" : "#2d323e").gap(6).items_center().text_size(10.5).flex_none()
            .text_color(curFileName ? "#f3f4f6" : "#848c99")
            .when(files.length > 0, (el) =>
              el.cursor_pointer().hover((s) => s.bg("#242832")).on_click((_, cx) => {
                this.fileMenuOpen = !this.fileMenuOpen;
                cx.notify();
              })
            )
            .child(div().max_w(220).truncate().child(curFileName || "Unsaved workflow"))
            .when(files.length > 0, (r) => r.child(div().text_size(9.5).text_color("#848c99").child(this.fileMenuOpen ? "▴" : "▾")));

          const fileOptEls = files.map((f, fi) => {
            const isActive = f.path === curPath;
            return h_flex().id(`c-wf-opt-${fi}`).px(8).py(5).rounded(5).items_center().justify_between().gap(6).text_size(10.5).cursor_pointer().flex_none()
              .bg(isActive ? "#3b82f62e" : "#181b22")
              .text_color(isActive ? "#93c5fd" : "#d1d5db")
              .hover((s) => s.bg("#252a36"))
              .on_click((_, cx) => cx.spawn((cx) => this.openWorkflowByPath(f.path, cx, { folder: curFolder, files })))
              .child(div().truncate().child(f.name))
              .when(isActive, (r) => r.child(div().text_size(10).text_color("#60a5fa").child("✓")));
          });

          const fileListBody = files.length > 9
            ? div().relative().w_full().h(260)
                .child(v_flex().id("c-wf-file-scroll").size_full().overflow_y_scroll().gap(2).pr(8).children(fileOptEls))
                .child(Scrollbar.vertical("c-wf-file-scroll").absolute().inset_0())
            : v_flex().id("c-wf-file-scroll").w_full().gap(2).children(fileOptEls);

          const fileMenu = div().id("c-wf-file-menu")
            .min_w(220).max_w(360)
            .mt(4).p(4).rounded(8).bg("#181b22").border_1().border_color("#3b82f688").shadow_lg()
            .on_mouse_down_out((_, cx) => {
              if (this.fileMenuOpen) {
                this.fileMenuOpen = false;
                cx.notify();
              }
            })
            .child(fileListBody);

          return h_flex().px(10).py(5).gap(6).items_center().justify_between().bg("#0f1116").border_b_1().border_color(t.border).flex_none()
            .child(
              h_flex().items_center().gap(5).flex_1().min_w(0)
                .child(div().text_size(10.5).text_color("#64748b").flex_none().child("📁"))
                .child(div().text_size(10.5).text_color("#94a3b8").truncate().child(curFolder ? `${curFolder}/` : "No folder loaded"))
            )
            .child(
              Popup.new("c-wf-file-pop", fileTrigger)
                .anchor("top_right")
                .when(this.fileMenuOpen && files.length > 0, (el) => el.content(fileMenu))
            );
        })()
      )
      // Editable Run Variables Bar (live inputs synced into shared varValues; NEVER calls InputState.new in render!)
      .when(docVars.length > 0, (el) => {
        const hasVarSources = Boolean(
          (doc?.workspace?.variableSources && Object.keys(doc.workspace.variableSources).length > 0) ||
          (doc?.workspace?.variable_sources && Object.keys(doc.workspace.variable_sources).length > 0)
        );
        return el.child(
          h_flex().px(12).py(6).gap(8).items_center().flex_wrap().bg("#121418").border_b_1().border_color(t.border).flex_none()
            .child(div().text_size(10.5).text_color("#848c99").child("Variables:"))
            .children(
              docVars.map((v) => {
                const inp = this.varInputs.get(v);
                const rawOpts = [
                  ...(Array.isArray(this.dynamicVariableOptions?.[v]) ? this.dynamicVariableOptions[v] : []),
                  ...(Array.isArray(doc.workspace?.variableOptions?.[v]) ? doc.workspace.variableOptions[v] : []),
                  ...(Array.isArray(doc.workspace?.variable_options?.[v]) ? doc.workspace.variable_options[v] : []),
                  ...(Array.isArray(st.workspaceLists?.variableOptions?.[v]) ? st.workspaceLists.variableOptions[v] : []),
                ];
                const opts = [...new Set(rawOpts.map((o) => String(o || "").trim()).filter(Boolean))];
                const curVal = String(st.varValues?.[v] || "");
                return h_flex().id(`rv-${v}`).items_center().gap(5).px(6).py(2).rounded(6).bg("#181b22").border_1().border_color("#2d323e").flex_wrap()
                  .child(div().text_size(10.5).text_color("#93c5fd").flex_none().child(`{${v}}`))
                  .when(opts.length > 0, (r) =>
                    r.children(
                      opts.map((opt, oIdx) => {
                        const active = curVal === opt;
                        return div()
                          .id(`rv-opt-${v}-${oIdx}`)
                          .px(5)
                          .py(1)
                          .rounded(4)
                          .bg(active ? "#3b82f6" : "#111318")
                          .border_1()
                          .border_color(active ? "#60a5fa" : "#2d323e")
                          .text_size(10)
                          .text_color(active ? "#ffffff" : "#cbd5e1")
                          .cursor_pointer()
                          .on_click((_, cx) => {
                            if (inp) inp.set_value(opt);
                            updateSharedState({ varValues: { ...(getOrInitSharedState().varValues || {}), [v]: opt } });
                            cx.notify();
                          })
                          .child(opt);
                      })
                    )
                  )
                  .child(
                    inp
                      ? div().w(116).bg("#111318").rounded(4).px(5).py(2).text_size(10.5)
                          .child(Input.new(inp))
                      : div().w(116).bg("#111318").rounded(4).px(5).py(2).text_size(10.5).text_color("#64748b").truncate()
                          .child(curVal || "…")
                  )
                  .child(
                    div()
                      .id(`rv-browse-${v}`)
                      .px(5)
                      .py(1)
                      .rounded(4)
                      .bg("#1d2027")
                      .border_1()
                      .border_color("#2d323e")
                      .text_size(10)
                      .text_color("#cbd5e1")
                      .cursor_pointer()
                      .on_click((_, cx) => cx.spawn((spawnCx) => this.browseVariableFolder(v, spawnCx)))
                      .child("📁")
                  );
              })
            )
            .when(hasVarSources, (r) =>
              r.child(
                div()
                  .id("rv-refresh-sources")
                  .px(6)
                  .py(2)
                  .rounded(4)
                  .bg("#1d2027")
                  .border_1()
                  .border_color("#2d323e")
                  .text_size(10)
                  .text_color("#cbd5e1")
                  .cursor_pointer()
                  .on_click((_, cx) => cx.spawn((spawnCx) => this.refreshDynamicVariableSources(doc, spawnCx, true)))
                  .child("↻")
              )
            )
        );
      })
      // Main Viewport: Kanban Board OR 2D Pannable/Scrollable Flow Canvas
      .child(
        this.viewMode === "kanban"
          ? this.renderKanban(steps, stepMap, st, t, cx, primaryWaitingStepId)
          : div()
              .id("awf-canvas-scroll")
          .relative()
          .flex_1()
          .min_h(0)
          .min_w(0)
          .overflow_hidden()
          .p(20)
          .on_size_change((sz, cx) => {
            if (sz?.width > 0 && sz?.height > 0 && (Math.abs(sz.width - (this.viewW || 0)) > 4 || Math.abs(sz.height - (this.viewH || 0)) > 4)) {
              this.viewW = Math.round(sz.width);
              this.viewH = Math.round(sz.height);
              cx.notify();
            }
          })
          .on_scroll_wheel((ev, cx) => {
            const rawX = Number(ev?.delta?.x) || 0;
            const rawY = Number(ev?.delta?.y) || 0;
            const dx = ev?.modifiers?.shift && rawX === 0 ? rawY : rawX;
            const dy = ev?.modifiers?.shift && rawX === 0 ? 0 : rawY;
            const z = this.zoom || 1.0;
            const maxW = fl ? Math.round(fl.totalWidth * z) : 1200;
            const maxH = fl ? Math.round(fl.totalHeight * z) : 1600;
            this.panX = Math.max(-(maxW - 180), Math.min(200, (this.panX || 0) + dx));
            this.panY = Math.max(-(maxH - 180), Math.min(120, (this.panY || 0) + dy));
            cx.notify();
          })
          .child(
            fl
              ? (() => {
                  const z = this.zoom || 1.0;
                  const sc = (v) => Math.round(v * z);
                  const totalW = sc(fl.totalWidth);
                  const totalH = sc(fl.totalHeight);
                  const arrowFont = Math.max(9, Math.round(14 * z));
                  const { stroke: TONE_COLOR, badgeText: BADGE_TEXT_COLOR } = getFlowToneColors(pal);
                  const PILL_STYLES = getFlowPillStyles(pal);
                  const toneStroke = (tone) => TONE_COLOR[tone] || TONE_COLOR.neutral;
                  const toneText = (tone) => BADGE_TEXT_COLOR[tone] || BADGE_TEXT_COLOR.neutral;
                  return div()
                    .relative()
                    .w(totalW)
                    .h(totalH)
                    .ml(Math.round(this.panX || 0))
                    .mt(Math.round(this.panY || 0))
                    .flex_none()
                    // 1. Outer-lane U-loops (crimson dashed Retry Loops & sky-blue dashed Bypass/Skip arrows)
                    .children(
                      (fl.primitives?.uLoops || []).map((u, i) => {
                        const col = toneStroke(u.tone);
                        const el = div().id(`ul-${i}`).absolute().left(sc(u.x)).top(sc(u.y)).w(sc(u.w)).h(sc(u.h)).border_dashed().border_color(col);
                        if (u.side === "left") return el.border_l_2().border_t_2().border_b_2().rounded_l(Math.max(4, sc(10)));
                        if (u.side === "right") return el.border_r_2().border_t_2().border_b_2().rounded_r(Math.max(4, sc(10)));
                        if (u.side === "top") return el.border_t_2().border_l_2().border_r_2().rounded_t(Math.max(4, sc(10)));
                        return el.border_b_2().border_l_2().border_r_2().rounded_b(Math.max(4, sc(10)));
                      })
                    )
                    // 2. Horizontal & Vertical dashed stems, fork/join buses, arm extensions
                    .children(
                      (fl.primitives?.hLines || []).map((l, i) =>
                        div().id(`hl-${i}`).absolute().left(sc(l.x)).top(sc(l.y)).w(Math.max(2, sc(l.w))).h(2).border_t_2().border_color(toneStroke(l.tone)).when(l.dashed, (e) => e.border_dashed())
                      )
                    )
                    .children(
                      (fl.primitives?.vLines || []).map((l, i) =>
                        div().id(`vl-${i}`).absolute().left(sc(l.x)).top(sc(l.y)).w(2).h(Math.max(2, sc(l.h))).border_l_2().border_color(toneStroke(l.tone)).when(l.dashed, (e) => e.border_dashed())
                      )
                    )
                    // 3. Crisp bold solid triangle arrowheads at exact edge endpoints
                    .children(
                      (fl.primitives?.arrows || []).map((a, i) => {
                        const glyph = a.dir === "down" ? "▼" : a.dir === "up" ? "▲" : a.dir === "right" ? "▶" : "◀";
                        const ox = a.dir === "right" ? -sc(12) : a.dir === "left" ? -1 : -sc(7);
                        const oy = a.dir === "down" ? -sc(13) : a.dir === "up" ? -2 : -sc(9);
                        return div().id(`ar-${i}`).absolute().left(sc(a.x) + ox).top(sc(a.y) + oy).text_size(arrowFont).text_color(toneStroke(a.tone)).child(glyph);
                      })
                    )
                    // 4. Start, Complete Workflow, and Side Terminal pills
                    .children(
                      (fl.primitives?.pills || []).map((p, i) => {
                        const ps = PILL_STYLES[p.kind] || PILL_STYLES.start;
                        return div().id(`pl-${i}`).absolute().left(sc(p.x)).top(sc(p.y)).w(sc(p.w)).h(sc(p.h)).rounded_full()
                          .bg(ps.bg).border_1().border_color(ps.border)
                          .flex().items_center().justify_center().text_size(Math.max(8, Math.round(11 * z))).text_color(ps.text)
                          .child(p.text);
                      })
                    )
                    // 5. Interactive GPUI Step Cards (aligned pixel-for-pixel to edge endpoints)
                    .children(
                      fl.nodes.flatMap((n, idx) => {
                        const step = stepMap.get(n.id);
                        if (!step) return [];
                        const { kickerLine, framedCard, assignee } = this.renderCard(step, idx, st, t, cx, primaryWaitingStepId, { pal });
                        return [
                          h_flex().id(`kicker-${n.id}`).absolute().left(sc(n.x) + 2).top(sc(n.y) - Math.max(14, sc(20))).w(sc(n.w) - 4).items_center().justify_between().gap(4)
                            .child(div().text_size(Math.max(8, Math.round(10 * z))).text_color(pal.fgMuted).truncate().child(kickerLine))
                            .when(Boolean(assignee), (r) =>
                              r.child(
                                div().px(6).py(1).rounded_full().bg(pal.surface).border_1().border_color(pal.border)
                                  .text_size(Math.max(8, Math.round(9.5 * z))).text_color(pal.fgSecondary).max_w(Math.max(64, sc(104))).truncate().flex_none()
                                  .child(`👤 ${assignee}`)
                              )
                            ),
                          div().id(`node-${n.id}`).absolute().left(sc(n.x)).top(sc(n.y)).w(sc(n.w)).h(sc(n.h)).overflow_hidden().child(framedCard),
                        ];
                      })
                    )
                    // 6. Circular T port badges & edge label badges (↺ max 2, ∥ Parallel, or: ..., Join (all), Skip)
                    .children(
                      (fl.primitives?.ports || []).map((pt, i) => {
                        const sz = Math.max(14, sc(21));
                        const half = Math.round(sz / 2);
                        return div().id(`pt-${i}`).absolute().left(sc(pt.cx) - half).top(sc(pt.cy) - half).size(sz).rounded_full()
                          .bg(pal.portBg).border_1().border_color(pal.portBorder)
                          .flex().items_center().justify_center().text_size(Math.max(7.5, Math.round(9.5 * z))).text_color(pal.portText)
                          .child(pt.glyph);
                      })
                    )
                    .children(
                      (fl.primitives?.badges || []).map((b, i) => {
                        const bw = sc(b.w);
                        const bh = Math.max(15, sc(21));
                        return div().id(`bd-${i}`).absolute().left(sc(b.cx) - Math.round(bw / 2)).top(sc(b.cy) - Math.round(bh / 2)).w(bw).h(bh).rounded(6)
                          .bg(pal.surface).border_1().border_color(toneStroke(b.tone))
                          .flex().items_center().justify_center().text_size(Math.max(8, Math.round(10 * z))).text_color(toneText(b.tone)).truncate().px(4)
                          .child(b.text);
                      })
                    );
                })()
              : v_flex().w_full().py(48).items_center().justify_center().text_size(12).text_color(pal.fgMuted)
                  .child("Rendering workflow graph…")
          )
          // Visible Vertical & Horizontal 2D Scrollbars synced to panX / panY
          .when(Boolean(fl), (vp) => {
            const z = this.zoom || 1.0;
            const scaledW = Math.round(fl.totalWidth * z);
            const scaledH = Math.round(fl.totalHeight * z);
            const vw = Math.max(240, this.viewW || 760);
            const vh = Math.max(240, this.viewH || 680);
            const minPanX = -(scaledW - Math.min(vw * 0.5, 240));
            const maxPanX = 200;
            const rangeX = Math.max(1, maxPanX - minPanX);
            const fracX = Math.max(0, Math.min(1, (maxPanX - (this.panX || 0)) / rangeX));
            const hTrackW = Math.max(120, Math.round(vw - 64));
            const hThumbW = Math.max(36, Math.round(hTrackW * Math.min(1, vw / Math.max(vw, scaledW))));
            const hThumbL = Math.round(fracX * (hTrackW - hThumbW));

            const minPanY = -(scaledH - Math.min(vh * 0.5, 240));
            const maxPanY = 120;
            const rangeY = Math.max(1, maxPanY - minPanY);
            const fracY = Math.max(0, Math.min(1, (maxPanY - (this.panY || 0)) / rangeY));
            const vTrackH = Math.max(120, Math.round(vh - 64));
            const vThumbH = Math.max(36, Math.round(vTrackH * Math.min(1, vh / Math.max(vh, scaledH))));
            const vThumbT = Math.round(fracY * (vTrackH - vThumbH));

            const isDragY = this.dragScroll?.axis === "y";
            const isDragX = this.dragScroll?.axis === "x";

            return vp
              // Right-edge draggable vertical scrollbar (click track to jump + drag thumb smoothly)
              .child(
                v_flex().id("awf-vscroll-bar").absolute().right(4).top(14).bottom(22).w(14).items_center().justify_center()
                  .child(
                    div().id("awf-vscroll-track").relative().w(8).h(vTrackH).rounded_full().bg(pal.scrollTrack).cursor_pointer()
                      .on_mouse_down("left", (ev, cx) => {
                        const localY = Number(ev?.local_position?.y);
                        if (Number.isFinite(localY)) {
                          const targetFrac = Math.max(0, Math.min(1, (localY - vThumbH / 2) / Math.max(1, vTrackH - vThumbH)));
                          this.panY = Math.max(minPanY, Math.min(maxPanY, maxPanY - targetFrac * rangeY));
                        }
                        this.dragScroll = {
                          axis: "y",
                          startMouse: Number(ev?.position?.y) || 0,
                          startPan: this.panY || 0,
                          trackLen: vTrackH,
                          thumbLen: vThumbH,
                          minPan: minPanY,
                          maxPan: maxPanY,
                        };
                        cx.notify();
                      })
                      .child(
                        div().absolute().left(0).top(vThumbT).w(8).h(vThumbH).rounded_full()
                          .bg(isDragY ? pal.scrollThumbActive : pal.scrollThumb)
                      )
                  )
              )
              // Bottom-edge draggable horizontal scrollbar (click track to jump + drag thumb smoothly)
              .child(
                h_flex().id("awf-hscroll-bar").absolute().left(14).right(22).bottom(4).h(14).items_center().justify_center()
                  .child(
                    div().id("awf-hscroll-track").relative().w(hTrackW).h(8).rounded_full().bg(pal.scrollTrack).cursor_pointer()
                      .on_mouse_down("left", (ev, cx) => {
                        const localX = Number(ev?.local_position?.x);
                        if (Number.isFinite(localX)) {
                          const targetFrac = Math.max(0, Math.min(1, (localX - hThumbW / 2) / Math.max(1, hTrackW - hThumbW)));
                          this.panX = Math.max(minPanX, Math.min(maxPanX, maxPanX - targetFrac * rangeX));
                        }
                        this.dragScroll = {
                          axis: "x",
                          startMouse: Number(ev?.position?.x) || 0,
                          startPan: this.panX || 0,
                          trackLen: hTrackW,
                          thumbLen: hThumbW,
                          minPan: minPanX,
                          maxPan: maxPanX,
                        };
                        cx.notify();
                      })
                      .child(
                        div().absolute().left(hThumbL).top(0).w(hThumbW).h(8).rounded_full()
                          .bg(isDragX ? pal.scrollThumbActive : pal.scrollThumb)
                      )
                  )
              );
          })
      )
      // Step Files (Inputs & Outputs) Drawer
      .when(this.filesDrawerOpen && Boolean(this.filesStepId), (el) => {
        const fStep = (st.doc?.steps || []).find((s) => s && s.id === this.filesStepId) || null;
        const fInputs = Array.isArray(this.filesData?.inputs) ? this.filesData.inputs : [];
        const fOutputs = Array.isArray(this.filesData?.outputs) ? this.filesData.outputs : [];
        const pv = this.previewArtifact;

        const renderFileSection = (kind, items) => {
          const title = kind === "input" ? `INPUT FILES (${items.length})` : `OUTPUT FILES (${items.length})`;
          return v_flex().gap(4)
            .child(div().text_size(9.5).text_color(pal.fgMuted).child(title))
            .when(items.length === 0, (s) =>
              s.child(div().text_size(10.5).text_color(pal.fgSubtle).child(`No ${kind} files declared.`))
            )
            .children(
              items.map((art, aIdx) => {
                const sz = this.formatFileSize(art.sizeBytes);
                const isSelectedArt = pv?.path === art.resolvedPath;
                const badgeFg = art.exists
                  ? pal.successText
                  : kind === "input" && art.required === false
                    ? pal.fgMuted
                    : pal.warningText;
                const badgeBg = art.exists
                  ? pal.successBg
                  : kind === "input" && art.required === false
                    ? pal.surfaceAlt
                    : pal.warningBg;
                const badgeText = art.exists
                  ? sz
                    ? `✓ ${sz}`
                    : "✓ Exists"
                  : kind === "input" && art.required === false
                    ? "○ Optional"
                    : "○ Missing";
                return h_flex()
                  .id(`awf-art-${kind}-${aIdx}`)
                  .items_center().justify_between().gap(8).px(8).py(5).rounded(7)
                  .bg(isSelectedArt ? pal.surfaceAlt : pal.surface)
                  .border_1().border_color(isSelectedArt ? pal.accentText : pal.border)
                  .cursor_pointer()
                  .on_click((_, cx) => cx.spawn((cx) => this.openArtifactPreview(kind, art, cx)))
                  .child(
                    v_flex().flex_1().min_w(0).gap(1)
                      .child(div().text_size(11).text_color(pal.fg).truncate().child(art.displayName || art.name))
                      .child(div().text_size(9.5).text_color(pal.fgMuted).truncate().child(art.relativePath || art.resolvedPath))
                  )
                  .child(
                    div().px(6).py(2).rounded_full().bg(badgeBg).text_color(badgeFg).text_size(9.5).flex_none()
                      .child(badgeText)
                  );
              })
            );
        };

        let previewMd = "";
        if (pv) {
          if (pv.loading) {
            previewMd = "Loading file…";
          } else if (!pv.data?.exists) {
            previewMd = `File not found on disk yet.\n\nExpected path:\n\`${pv.path}\``;
          } else if (pv.data?.isBinary) {
            const sz = this.formatFileSize(pv.data.sizeBytes);
            previewMd = `Binary file (${sz || "present on disk"}).\n\nText preview is not available for binary files.\n\nPath:\n\`${pv.path}\``;
          } else {
            const truncNote = pv.data?.truncated
              ? `_Showing first 256 KB of ${this.formatFileSize(pv.data.sizeBytes)}_\n\n`
              : "";
            const body = String(pv.data?.content || "(empty file)").replace(/```/g, "'''");
            previewMd = `${truncNote}\`\`\`\n${body}\n\`\`\``;
          }
        }

        return el.child(
          v_flex().h(220).bg(pal.surfaceDeep).border_t_1().border_color(pal.border).flex_none()
            .child(
              h_flex().h(26).w_full().px(10).items_center().justify_between().bg(pal.surfaceBar).border_b_1().border_color(pal.border)
                .child(
                  h_flex().items_center().gap(8).min_w(0).flex_1()
                    .child(div().text_size(10.5).text_color(pal.fg).truncate().child(`Step Files · ${fStep?.name || this.filesStepId}`))
                    .child(
                      div().px(6).py(1).rounded_full().bg(pal.surfaceAlt).border_1().border_color(pal.border)
                        .text_size(9.5).text_color(pal.fgMuted).flex_none()
                        .child(`In ${(fStep?.inputs || []).length} · Out ${(fStep?.outputs || []).length}`)
                    )
                )
                .child(
                  h_flex().items_center().gap(6).flex_none()
                    .child(
                      div().id("awf-files-refresh").px(6).py(1).rounded(4).bg(pal.surfaceAlt).border_1().border_color(pal.border)
                        .text_size(10).text_color(pal.fgSecondary).cursor_pointer()
                        .on_click((_, cx) => cx.spawn((cx) => this.loadStepFiles(this.filesStepId, cx)))
                        .child(this.filesLoading ? "Refreshing…" : "Refresh")
                    )
                    .child(
                      div().id("awf-files-close").px(6).py(1).rounded(4).bg(pal.surfaceAlt).border_1().border_color(pal.border)
                        .text_size(10).text_color(pal.fgSecondary).cursor_pointer()
                        .on_click((_, cx) => {
                          this.filesDrawerOpen = false;
                          this.previewArtifact = null;
                          cx.notify();
                        })
                        .child("✕")
                    )
                )
            )
            .child(
              h_flex().flex_1().min_h(0).w_full()
                .child(
                  v_flex().id("awf-files-list-scroll").flex_1().min_w(0).h_full().overflow_y_scroll().p(8).gap(8)
                    .when(this.filesLoading && !this.filesData, (s) =>
                      s.child(div().text_size(10.5).text_color(pal.fgMuted).child("Checking input & output files on disk…"))
                    )
                    .when(!(this.filesLoading && !this.filesData), (s) =>
                      s.child(renderFileSection("input", fInputs)).child(renderFileSection("output", fOutputs))
                    )
                )
                .when(Boolean(pv), (row) =>
                  row.child(
                    v_flex().w(340).h_full().border_l_1().border_color(pal.border).bg(pal.surface).flex_none()
                      .child(
                        h_flex().h(24).px(8).items_center().justify_between().gap(6).bg(pal.surfaceAlt).border_b_1().border_color(pal.border)
                          .child(div().text_size(10).text_color(pal.fgSecondary).truncate().flex_1().child(`${pv.kind === "input" ? "IN" : "OUT"} · ${pv.displayName}`))
                          .child(
                            div().id("awf-files-preview-close").px(5).py(1).rounded(4).bg(pal.surface).border_1().border_color(pal.border)
                              .text_size(9.5).text_color(pal.fgSecondary).cursor_pointer()
                              .on_click((_, cx) => {
                                this.previewArtifact = null;
                                cx.notify();
                              })
                              .child("✕")
                          )
                      )
                      .child(
                        div().flex_1().min_h(0).px(8).py(6).text_size(10.5).text_color(pal.fgSecondary)
                          .child(TextView.markdown("awf-file-preview-tv", previewMd).selectable(true).scrollable(true).raw_html(false).size_full())
                      )
                  )
                )
            )
        );
      })
      // Resizable & Drag-Selectable Live Execution Console (drag top bar to resize height, drag text to select & Cmd+C copy!)
      .when(logs.length > 0, (el) => {
        const logMd = logs
          .map((l) => `\`[${l.ts}]\`${l.stepId ? ` **${l.stepId}**` : ""} ${l.msg}`)
          .join("  \n");
        return el.child(
          v_flex().h(this.logHeight || 136).bg(pal.surfaceDeep).border_t_1().border_color(pal.border).flex_none()
            // Draggable top resize handle + Clear log button
            .child(
              h_flex().id("awf-log-resize").h(22).w_full().px(10).items_center().justify_between().cursor_ns_resize()
                .bg(this.dragLogResize ? pal.accentBg : pal.surfaceBar)
                .on_mouse_down("left", (ev, cx) => {
                  this.dragLogResize = { startY: Number(ev?.position?.y) || 0, startH: this.logHeight || 136 };
                  cx.notify();
                })
                .child(div().text_size(10).text_color(pal.fgMuted).child(`Execution Log (${logs.length})`))
                .child(div().w(36).h(3).rounded_full().bg(pal.borderStrong))
                .child(
                  div().id("awf-log-clear").px(6).py(1).rounded(4).bg(pal.surfaceAlt).border_1().border_color(pal.border)
                    .text_size(10).text_color(pal.fgSecondary).cursor_pointer()
                    .hover((s) => s.bg(pal.hoverBg))
                    .on_click((_, cx) => {
                      updateSharedState({ logs: [] });
                      cx.notify();
                    })
                    .child("Clear")
                )
            )
            // Selectable & scrollable log text (drag to select + Cmd+C)
            .child(
              div().flex_1().min_h(0).px(12).py(6).text_size(11).text_color(pal.fgSecondary)
                .child(TextView.markdown("awf-log-tv", logMd).selectable(true).scrollable(true).raw_html(false).size_full())
            )
        );
      });
  }
}
