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
import { buildFlowLayoutAndSvg } from "./flow-layout.js";
import { REPO_ROOT, NODE_BIN, SHELL_BIN, SPEC_VERSION } from "./config.js";
import {
  substituteVars,
  joinPath,
  buildStepPrompt,
  evaluateCondition,
  loadStepOutputsContext,
  selectPassEdge,
  selectFailEdge,
  resolveEscalatedExecutor,
  resolveInjectPayload,
  parseForEachItems,
  runWithConcurrencyAndDeps,
  buildJudgePrompt,
  parseJudgeVerdict,
  checkStepArtifacts,
  matchesCron,
  executeWorkflowGraph,
  DRY_RUN_MIN_STEP_MS,
  DRY_RUN_MIN_SUBSTEP_MS,
  RUNNING_BORDER_ANIM,
  CANVAS_ZOOM_BOUNDS,
  waitMinimumDuration,
  stepCardRunActionMeta,
  buildRerunSeedState,
} from "./live-engine.js";

const STATE_KEY = "agenticworkflow.state";
const MAX_SUBWORKFLOW_DEPTH = 6;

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
    this.rejectInput = InputState.new({ value: "", placeholder: "Reject comment (optional)…" });
    this.resumableCheckpoint = null;
    this.checkpointChain = Promise.resolve();
    this.activeRunCheckpoint = null;
    this.autoScheduleEnabled = false;
    this.scheduleLoopSeq = 0;
    this.lastCronFireKey = "";
    this.direction = "TD";
    this.viewMode = "flow";
    this.zoom = 1.0;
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

    // Auto-discover workflow YAML using lossless yaml-json.mjs parser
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
          const res = await exec(NODE_BIN, [`${REPO_ROOT}/scripts/yaml-json.mjs`, "parse", fp]);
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
        const res = await exec(NODE_BIN, [`${REPO_ROOT}/scripts/detect-env.mjs`, "--agents-only", "--project", dir]);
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

  syncVarInputs(doc, varValues = {}, cx = null, { syncValues = false, prune = false, notifyOnChange = false } = {}) {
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

  makeListMatches(cwd) {
    return async (dir, pattern) => {
      const pat = String(pattern || "");
      if (!pat || !pat.includes("*")) return [];
      const targetDir = dir ? joinPath(cwd || ".", dir) : cwd || ".";
      const script =
        "const fs=require('fs'),path=require('path');" +
        "const d=process.argv[1],p=process.argv[2];" +
        "const rx=new RegExp('^'+p.replace(/[.+^${}()|[\\]\\\\]/g,'\\\\$&').replace(/\\*/g,'.*')+'$');" +
        "try{const out=fs.readdirSync(d).filter(f=>rx.test(f)).sort().map(f=>path.join(d,f));process.stdout.write(JSON.stringify(out));}catch(_){process.stdout.write('[]');}";
      try {
        const res = await exec(NODE_BIN, ["-e", script, targetDir, pat]);
        if (res.code === 0 && res.stdout) {
          const arr = JSON.parse(res.stdout);
          return Array.isArray(arr) ? arr : [];
        }
      } catch (_) {}
      return [];
    };
  }

  async getGitHead(cwd) {
    if (!cwd || checking()) return "";
    try {
      const res = await exec("git", ["rev-parse", "HEAD"], { cwd });
      if (res.code === 0 && res.stdout) return res.stdout.trim();
    } catch (_) {}
    return "";
  }

  parseGitLogCommits(stdout) {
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

  async getGitCommitsSince(cwd, beforeSha) {
    if (!cwd || !beforeSha || checking()) return [];
    try {
      const res = await exec("git", ["log", "--format=%H\t%s", `${beforeSha}..HEAD`], { cwd });
      if (res.code === 0 && res.stdout) return this.parseGitLogCommits(res.stdout);
    } catch (_) {}
    return [];
  }

  async getGitCommitsFallback(cwd) {
    if (!cwd || checking()) return [];
    try {
      const up = await exec("git", ["log", "--format=%H\t%s", "@{u}..HEAD"], { cwd });
      if (up.code === 0 && up.stdout && up.stdout.trim()) {
        return this.parseGitLogCommits(up.stdout);
      }
    } catch (_) {}
    try {
      const head = await exec("git", ["log", "-n", "1", "--format=%H\t%s", "HEAD"], { cwd });
      if (head.code === 0 && head.stdout && head.stdout.trim()) {
        return this.parseGitLogCommits(head.stdout);
      }
    } catch (_) {}
    return [];
  }

  saveCheckpoint(cwd, payload) {
    if (!cwd || checking()) return Promise.resolve();
    const targetPath = joinPath(cwd, ".agenticWorkflows/.runs/latest.json");
    const jsonStr = JSON.stringify({ ...payload, updatedAt: new Date().toISOString() }, null, 2);
    const script =
      "const fs=require('fs'),path=require('path');" +
      "const dest=process.argv[1],data=process.argv[2];" +
      "const dir=path.dirname(dest);" +
      "fs.mkdirSync(dir,{recursive:true});" +
      "const tmp=dest+'.'+process.pid+'.'+Date.now()+'.tmp';" +
      "fs.writeFileSync(tmp,data,'utf8');" +
      "fs.renameSync(tmp,dest);";
    this.checkpointChain = (this.checkpointChain || Promise.resolve())
      .then(() => exec(NODE_BIN, ["-e", script, targetPath, jsonStr]))
      .catch(() => {});
    return this.checkpointChain;
  }

  async checkResumableCheckpoint(doc, filePath, cwd, cx = null) {
    if (!doc || !Array.isArray(doc.steps) || doc.steps.length === 0 || !cwd || checking()) {
      this.resumableCheckpoint = null;
      return null;
    }
    const cpPath = joinPath(cwd, ".agenticWorkflows/.runs/latest.json");
    const raw = await safeReadFile(cpPath);
    if (!raw) {
      this.resumableCheckpoint = null;
      if (cx) cx.notify();
      return null;
    }
    try {
      const cp = JSON.parse(raw);
      const wfId = doc?.metadata?.id || "";
      const matchesFile = Boolean(filePath && cp.filePath && cp.filePath === filePath);
      const matchesId = Boolean(wfId && cp.workflowId && cp.workflowId === wfId);
      const matchesWorkflow = matchesFile || (matchesId && (!filePath || !cp.filePath));
      const isResumableStatus = cp.status === "running" || cp.status === "paused";
      const doneSet = new Set(Array.isArray(cp.completedSteps) ? cp.completedSteps : []);
      const hasIncomplete = doc.steps.some((s) => !doneSet.has(s.id));
      this.resumableCheckpoint = matchesWorkflow && isResumableStatus && hasIncomplete ? cp : null;
    } catch (_) {
      this.resumableCheckpoint = null;
    }
    if (cx) cx.notify();
    return this.resumableCheckpoint;
  }

  async findFreePort(preferredPort = 9090) {
    const script =
      "const net=require('net');" +
      "const start=Number(process.argv[1])||9090;" +
      "function tryPort(p,left){" +
      "const s=net.createServer();" +
      "s.once('error',()=>{if(left>0)tryPort(p+1,left-1);else{const s2=net.createServer();s2.listen(0,'127.0.0.1',()=>{const port=s2.address().port;s2.close(()=>{process.stdout.write(String(port));});});}});" +
      "s.listen(p,'127.0.0.1',()=>{const port=s.address().port;s.close(()=>{process.stdout.write(String(port));});});" +
      "}" +
      "tryPort(start,20);";
    try {
      const res = await exec(NODE_BIN, ["-e", script, String(preferredPort)]);
      const port = parseInt(String(res.stdout || "").trim(), 10);
      if (Number.isFinite(port) && port > 0) return port;
    } catch (_) {}
    return null;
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
      if (wsDir.startsWith("~/")) return joinPath(home(), wsDir.slice(2));
      const base = this.resolveWorkingDir({ ...st, doc: { ...doc, workspace: { ...(doc?.workspace || {}), dir: "" } } }, null, filePathOverride);
      return joinPath(base, wsDir);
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

  resolveActiveRuntime(st) {
    let selectedRt = st.selectedRuntime;
    if (!selectedRt || selectedRt === "portable" || !this.runtimeBinaries?.[selectedRt]) {
      const firstDetected = (this.runtimeOrder || []).find((id) => id !== "portable" && this.runtimeBinaries?.[id]);
      if (firstDetected) selectedRt = firstDetected;
    }
    const binary = (selectedRt && this.runtimeBinaries?.[selectedRt]) || this.liveCliBinary;
    const profile = (selectedRt && this.runtimeProfiles?.[selectedRt]) || {};
    return { selectedRt, binary, profile };
  }

  buildProviderArgv(runtimeId, binary, step, prompt) {
    const warnings = [];
    const profile = this.runtimeProfiles?.[runtimeId] || {};
    const rtName = profile.shortName || runtimeId || "provider";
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
        : runtimeId === "kiro" || binLower.endsWith("/kiro-cli") || binLower.endsWith("/kiro") || binLower === "kiro-cli" || binLower === "kiro"
        ? "kiro"
        : runtimeId === "hermes" || binLower.endsWith("/hermes") || binLower === "hermes"
        ? "hermes"
        : runtimeId === "openbot" || binLower.endsWith("/openbot") || binLower === "openbot"
        ? "openbot"
        : runtimeId === "grokbot" || binLower.endsWith("/grokbot") || binLower.endsWith("/grok") || binLower === "grokbot" || binLower === "grok"
        ? "grokbot"
        : runtimeId === "gemini" || binLower.endsWith("/gemini") || binLower === "gemini"
        ? "gemini"
        : runtimeId === "pi" || binLower.endsWith("/pi") || binLower === "pi"
        ? "pi"
        : "generic";

    const rawModel = String(step.executor?.model || "").trim();
    const isGenericModel = !rawModel || /^(orchestrator|auto|default)$/i.test(rawModel);
    let model = isGenericModel ? "" : rawModel;
    if (model && Array.isArray(profile.models) && profile.models.length > 0 && !profile.models.includes(model)) {
      warnings.push(`Model "${model}" is not in ${rtName}'s detected catalog; using ${rtName} default.`);
      model = "";
    }

    const rawEffort = String(step.executor?.effort || "").trim().toLowerCase();
    const validEfforts = Array.isArray(profile.efforts) && profile.efforts.length > 0
      ? profile.efforts
      : ["low", "medium", "high", "xhigh", "max"];
    const effort = rawEffort && validEfforts.includes(rawEffort) ? rawEffort : "";

    const rawAgent = String(step.executor?.agent || "").trim();
    const agent = rawAgent && !/^(orchestrator|default|auto)$/i.test(rawAgent) ? rawAgent : "";

    const argv = [binary];
    let postLaunchPrompt = null;
    if (kind === "claude") {
      if (model) argv.push("--model", model);
      if (effort) argv.push("--effort", effort);
      if (agent) argv.push("--agent", agent);
      argv.push(prompt);
    } else if (kind === "agy") {
      if (model) argv.push("--model", model);
      if (effort) argv.push("--effort", effort);
      if (agent) argv.push("--agent", agent);
      argv.push("-i", prompt);
    } else if (kind === "codex") {
      if (model) argv.push("-m", model);
      if (effort) argv.push("-c", `model_reasoning_effort=${effort}`);
      argv.push(prompt);
    } else if (kind === "opencode") {
      if (model) argv.push("-m", model);
      if (agent) argv.push("--agent", agent);
      argv.push("--prompt", prompt);
    } else if (kind === "kiro") {
      argv.push("chat");
      if (model) argv.push("--model", model);
      if (effort) argv.push("--effort", effort);
      if (agent) argv.push("--agent", agent);
      argv.push(prompt);
    } else if (kind === "hermes") {
      argv.push("chat");
      if (model) argv.push("--model", model);
      postLaunchPrompt = prompt;
    } else if (kind === "openbot" || kind === "grokbot") {
      if (model) argv.push("--model", model);
      argv.push(prompt);
    } else if (kind === "gemini") {
      if (model) argv.push("-m", model);
      argv.push("-i", prompt);
    } else if (kind === "pi") {
      if (model) argv.push("--model", model);
      if (effort) argv.push("--thinking", effort);
      argv.push(prompt);
    } else {
      argv.push(prompt);
    }
    return { argv, postLaunchPrompt, warnings, kind, model, effort, agent };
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

  addLiveResolver(stepId, entry) {
    const id = ++this.liveResolverSeq;
    const rec =
      typeof entry === "function"
        ? { id, tabTitle: "", termAddr: "", resolve: entry }
        : {
            id,
            tabTitle: entry?.tabTitle || "",
            termAddr: entry?.termAddr || "",
            resolve: entry?.resolve,
          };
    let list = this.liveResolvers.get(stepId);
    if (!list) {
      list = [];
      this.liveResolvers.set(stepId, list);
    }
    list.push(rec);
    return () => {
      const arr = this.liveResolvers.get(stepId);
      if (!arr) return;
      const idx = arr.findIndex((r) => r.id === id);
      if (idx >= 0) arr.splice(idx, 1);
      if (arr.length === 0) this.liveResolvers.delete(stepId);
    };
  }

  resolveLiveStep(stepId, outcome, cx) {
    const list = this.liveResolvers.get(stepId);
    if (list && list.length > 0) {
      let targetIdx = 0; // FIFO: oldest active item by default
      if (list.length > 1) {
        const focusedPane = panes().find((p) => p.focused);
        if (focusedPane?.terminal) {
          const matchIdx = list.findIndex((r) => r.termAddr && r.termAddr === focusedPane.terminal);
          if (matchIdx >= 0) targetIdx = matchIdx;
        }
      }
      const [entry] = list.splice(targetIdx, 1);
      if (list.length === 0) this.liveResolvers.delete(stepId);
      if (entry && typeof entry.resolve === "function") {
        entry.resolve(outcome);
      }
    }
    cx.notify();
  }

  clearAllLiveResolvers(outcome = "abort") {
    for (const list of this.liveResolvers.values()) {
      for (const entry of list) {
        if (entry && typeof entry.resolve === "function") entry.resolve(outcome);
      }
    }
    this.liveResolvers.clear();
  }

  async launchAndWatchLiveTab({
    cardStepId,
    logStepId,
    stepId,
    tabTitle,
    termPrefix,
    wfId,
    cwd,
    selectedRt,
    binary,
    executorStep,
    prompt,
    timeoutSec = 0,
    cx,
    registerAsStepTab = true,
    allowManualDone = true,
    updateCardStatus = true,
  }) {
    const { argv, postLaunchPrompt, warnings, model, effort } = this.buildProviderArgv(
      selectedRt,
      binary,
      executorStep,
      prompt
    );
    for (const w of warnings) appendLog(logStepId, `[Live] ${w}`, "warn");

    const rtLabel = this.runtimeProfiles?.[selectedRt]?.shortName || selectedRt || binary;
    const specTag = [rtLabel, model, effort].filter(Boolean).join(" · ");
    const safePrefix = String(termPrefix || stepId || "step").replace(/[^a-z0-9_-]/gi, "_").slice(0, 22).toLowerCase();
    const termName = `${safePrefix}_${String(Date.now()).slice(-4)}_${Math.floor(Math.random() * 90 + 10)}`;

    appendLog(logStepId, `[Live] Opening new tab for "${tabTitle}" (${specTag}, cwd: ${cwd})…`, "info");
    cx.notify();

    const runRes = await hc([
      "run",
      "--bg",
      "--json",
      "--no-parent",
      "--outlive-parent",
      "--name",
      termName,
      "--cwd",
      cwd,
      "--label",
      `awf_step=${stepId}`,
      "--label",
      `awf_wf=${wfId}`,
      "--",
      ...argv,
    ]);
    if (runRes.code !== 0) {
      const detail = (runRes.stderr || runRes.stdout || `exit ${runRes.code}`).trim().replace(/\s+/g, " ");
      appendLog(logStepId, `[Live] Failed to launch ${rtLabel}: ${detail}`, "error");
      return { ok: false, aborted: false, failReason: detail, termAddr: "", termName };
    }

    let launched = {};
    try {
      launched = JSON.parse(runRes.stdout || "{}");
    } catch (_) {}
    const termAddr = launched.address || termName;
    const initialTurn = Number(launched.turn) || 0;

    if (registerAsStepTab && cardStepId) {
      const curAfterLaunch = getOrInitSharedState();
      const prevEntry = curAfterLaunch.stepTerminals?.[cardStepId];
      const prevTabs = Array.isArray(prevEntry?.tabs)
        ? prevEntry.tabs
        : prevEntry?.address
        ? [{ address: prevEntry.address, name: prevEntry.name, runtime: prevEntry.runtime, label: prevEntry.label }]
        : [];
      const tabRec = { address: termAddr, name: termName, runtime: selectedRt, label: tabTitle };
      updateSharedState({
        stepTerminals: {
          ...(curAfterLaunch.stepTerminals || {}),
          [cardStepId]: { ...tabRec, tabs: [...prevTabs, tabRec] },
        },
      });
    }

    // Open the live session as a real new Herdr tab (kept open after completion)
    run("terminal.keep", { terminal: termAddr, place: "tab" });
    appendLog(logStepId, `[Live] Session "${tabTitle}" opened in new tab (${termAddr}).`, "info");
    cx.notify();

    if (postLaunchPrompt) {
      await hc(["wait", termAddr, "--timeout", "15"]);
      if (!this.abortRequested) {
        await hc(["send", termAddr, postLaunchPrompt]);
      }
    }

    // Rename the new tab once Herdr finishes attaching the pane asynchronously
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

    let manualResult = null;
    let removeResolver = () => {};
    if (allowManualDone && cardStepId) {
      removeResolver = this.addLiveResolver(cardStepId, {
        tabTitle,
        termAddr,
        resolve: (res) => {
          manualResult = res;
        },
      });
      cx.notify();
    }

    let sawWorking = false;
    let blockedLogged = false;
    let noReportHintLogged = false;
    const startedAt = Date.now();
    const budgetMs = Number(timeoutSec) > 0 ? Number(timeoutSec) * 1000 : 0;
    let turnOk = false;
    let failReason = "";

    try {
      while (!this.abortRequested && !manualResult) {
        await cx.sleep(450);
        if (this.abortRequested || manualResult) break;

        if (budgetMs > 0 && Date.now() - startedAt > budgetMs) {
          turnOk = false;
          failReason = `Step timed out after ${timeoutSec}s (executor.budget.timeoutSec).`;
          appendLog(logStepId, `[Budget] ⏱ "${tabTitle}" exceeded timeout (${timeoutSec}s).`, "error");
          cx.notify();
          break;
        }

        let term = terminals().find((x) => x.address === termAddr || x.name === termName);
        if (!term) {
          try {
            const gRes = await hc(["get", termAddr, "--json"]);
            if (gRes.code === 0 && gRes.stdout) term = JSON.parse(gRes.stdout);
          } catch (_) {}
        }
        if (!term) {
          failReason = `Session ${termAddr} disappeared before reporting completion.`;
          turnOk = false;
          break;
        }

        const tStatus = term.status || null;
        const tTurn = Number(term.turn) || 0;
        const tReported = Boolean(term.reported) || Boolean(tStatus);

        if (term.state === "finished") {
          if (term.exit_code === 0 || (sawWorking && tTurn > initialTurn)) {
            turnOk = true;
          } else {
            turnOk = false;
            failReason = term.reason
              ? `Session ended (${term.reason}${term.exit_code != null ? `, exit ${term.exit_code}` : ""})`
              : `Session exited with code ${term.exit_code}`;
          }
          break;
        }

        if (tStatus === "working") {
          sawWorking = true;
          if (blockedLogged) {
            blockedLogged = false;
            if (updateCardStatus && cardStepId) {
              const cur = getOrInitSharedState();
              updateSharedState({ stepStatus: { ...cur.stepStatus, [cardStepId]: "running" } });
            }
            appendLog(logStepId, `[Live] "${tabTitle}" resumed working…`, "info");
            cx.notify();
          }
          continue;
        }

        if (tStatus === "blocked") {
          sawWorking = true;
          if (!blockedLogged) {
            blockedLogged = true;
            if (updateCardStatus && cardStepId) {
              const cur = getOrInitSharedState();
              updateSharedState({ stepStatus: { ...cur.stepStatus, [cardStepId]: "blocked" } });
            }
            appendLog(logStepId, `[Live] "${tabTitle}" is waiting for your input/approval in tab (${termAddr}).`, "warn");
            notify({
              title: `AgenticWorkflow: ${tabTitle}`,
              body: "Session is waiting for input/approval.",
              level: "warning",
              action: { name: "pane.focus", args: { terminal: termAddr } },
            });
            cx.notify();
          }
          continue;
        }

        if (tStatus === "error") {
          turnOk = false;
          failReason = "Agent session reported an error.";
          break;
        }

        if ((sawWorking || tTurn > initialTurn) && (tStatus === "done" || tStatus === "idle")) {
          // Brief settle check so multi-tool pauses don't prematurely advance
          await cx.sleep(900);
          if (this.abortRequested || manualResult) break;
          const recheck = terminals().find((x) => x.address === termAddr || x.name === termName);
          if (recheck && recheck.state === "live" && recheck.status === "working") {
            continue;
          }
          turnOk = true;
          break;
        }

        if (!tReported && !noReportHintLogged && Date.now() - startedAt > 4500) {
          noReportHintLogged = true;
          appendLog(
            logStepId,
            `[Live] Session open in tab (${termAddr}). Auto-advances on exit/turn end, or click "✓ Done" when ready.`,
            "info"
          );
          cx.notify();
        }
      }
    } finally {
      removeResolver();
      cx.notify();
    }

    if (this.abortRequested || manualResult === "abort") {
      return { ok: false, aborted: true, manualResult, failReason: "Aborted", termAddr, termName };
    }

    if (manualResult === "passed") {
      turnOk = true;
      appendLog(logStepId, `[Live] "${tabTitle}" marked done by user (tab kept open).`, "ok");
    } else if (manualResult === "failed") {
      turnOk = false;
      failReason = "Marked failed by user.";
    } else if (turnOk) {
      appendLog(logStepId, `[Live] "${tabTitle}" turn finished (tab ${termAddr} kept open).`, "ok");
    } else {
      appendLog(logStepId, `[Live] "${tabTitle}" failed: ${failReason || "unknown error"}`, "error");
    }

    return { ok: turnOk, aborted: false, manualResult, failReason, termAddr, termName };
  }

  async loadSubWorkflow(usesExpr, currentFilePath, cwd, varValues, extraCtx) {
    const raw = substituteVars(String(usesExpr || ""), varValues, extraCtx).trim();
    if (!raw) return { error: "Empty uses path" };
    const candidates = [];
    const addWithExts = (p) => {
      if (!p) return;
      candidates.push(p);
      if (!/\.(ya?ml)$/i.test(p)) {
        candidates.push(`${p}.yaml`, `${p}.yml`);
      }
    };
    if (raw.startsWith("/")) {
      addWithExts(raw);
    } else {
      const curDir =
        currentFilePath && currentFilePath.includes("/")
          ? currentFilePath.slice(0, currentFilePath.lastIndexOf("/"))
          : "";
      if (curDir) addWithExts(joinPath(curDir, raw));
      if (cwd) {
        addWithExts(joinPath(cwd, raw));
        addWithExts(joinPath(cwd, `.agenticWorkflows/${raw}`));
        addWithExts(joinPath(cwd, `local-workflows/${raw}`));
      }
      addWithExts(joinPath(REPO_ROOT, raw));
      addWithExts(joinPath(REPO_ROOT, `examples/${raw}`));
      addWithExts(joinPath(REPO_ROOT, `local-workflows/${raw}`));
    }
    const seen = new Set();
    let lastErr = "";
    for (const fp of candidates) {
      if (seen.has(fp)) continue;
      seen.add(fp);
      try {
        const res = await exec(NODE_BIN, [`${REPO_ROOT}/scripts/yaml-json.mjs`, "parse", fp]);
        if (res.code === 0 && res.stdout) {
          const parsed = JSON.parse(res.stdout);
          if (parsed && Array.isArray(parsed.steps) && parsed.steps.length > 0) {
            return { doc: parsed, filePath: fp };
          }
        } else if (res.stderr) {
          lastErr = res.stderr.trim();
        }
      } catch (err) {
        lastErr = String(err);
      }
    }
    return { error: lastErr || `Sub-workflow "${raw}" not found.` };
  }

  async runStep(
    stepId,
    cx,
    {
      fromWorkflow = false,
      retryContext = null,
      docOverride = null,
      varValuesOverride = null,
      filePathOverride = null,
      cwdOverride = null,
      modeOverride = null,
      depth = 0,
      parentStepId = null,
      runId = null,
      stepOutputs = null,
      triggerPayload = null,
    } = {}
  ) {
    if (!fromWorkflow) this.abortRequested = false;
    const st = getOrInitSharedState();
    const doc = docOverride || st.doc;
    const mode = modeOverride || st.mode;
    const varValues = varValuesOverride || st.varValues || {};
    const filePath = filePathOverride != null ? filePathOverride : st.filePath || "";
    const isSub = depth > 0;
    const cardStepId = isSub ? parentStepId : stepId;
    const logStepId = isSub && parentStepId ? `${parentStepId}/${stepId}` : stepId;

    const step = (doc?.steps || []).find((s) => s.id === stepId);
    if (!step) return { outcome: "failed", reason: "Step not found", outCtx: null, verificationResults: {} };

    const activeRunId = runId || makeRunId();
    const cwd = cwdOverride || this.resolveWorkingDir(st, doc, filePath);
    const listMatches = this.makeListMatches(cwd);
    const listCommits = async (producerId) => {
      if (producerId && stepOutputs && Object.prototype.hasOwnProperty.call(stepOutputs, producerId)) {
        const recorded = stepOutputs[producerId]?.commits;
        if (Array.isArray(recorded)) return recorded;
      }
      return this.getGitCommitsFallback(cwd);
    };
    const extraCtx = {
      run: { id: activeRunId },
      workspace: doc?.workspace || {},
      doc,
      steps: stepOutputs || {},
      trigger: { payload: triggerPayload || {} },
      listMatches,
      listCommits,
    };

    if (!isSub) {
      this.centerOnStep(stepId);
      this.lastCenteredStepId = stepId;
      const curSt = getOrInitSharedState();
      const nextEsc = { ...(curSt.stepEscalation || {}) };
      delete nextEsc[stepId];
      updateSharedState({
        selectedStepId: stepId,
        focusSource: "run",
        runStatus: fromWorkflow ? curSt.runStatus : "running",
        stepStatus: { ...curSt.stepStatus, [stepId]: "running" },
        stepEscalation: nextEsc,
      });
    }
    appendLog(logStepId, `Starting "${step.name || stepId}" (${mode})…`, "info");
    cx.notify();

    // Reusable Sub-Workflow (`uses` / `with`)
    if (step.uses) {
      if (depth >= MAX_SUBWORKFLOW_DEPTH) {
        const reason = `Sub-workflow recursion depth limit (${MAX_SUBWORKFLOW_DEPTH}) exceeded for "${step.uses}".`;
        appendLog(logStepId, `[Sub-workflow] ✕ ${reason}`, "error");
        if (!isSub) {
          const cur = getOrInitSharedState();
          updateSharedState({
            runStatus: fromWorkflow ? "running" : "done",
            stepStatus: { ...cur.stepStatus, [stepId]: "failed" },
          });
        }
        cx.notify();
        return { outcome: "failed", reason, outCtx: null, verificationResults: {} };
      }

      const loaded = await this.loadSubWorkflow(step.uses, filePath, cwd, varValues, extraCtx);
      if (loaded.error || !loaded.doc) {
        const reason = `Sub-workflow "${step.uses}" failed to load: ${loaded.error || "not found"}`;
        appendLog(logStepId, `[Sub-workflow] ✕ ${reason}`, "error");
        if (!isSub) {
          const cur = getOrInitSharedState();
          updateSharedState({
            runStatus: fromWorkflow ? "running" : "done",
            stepStatus: { ...cur.stepStatus, [stepId]: "failed" },
          });
        }
        cx.notify();
        return { outcome: "failed", reason, outCtx: null, verificationResults: {} };
      }

      const mergedVars = { ...varValues };
      if (step.with && typeof step.with === "object") {
        for (const [k, v] of Object.entries(step.with)) {
          mergedVars[k] = substituteVars(String(v ?? ""), varValues, extraCtx);
        }
      }

      appendLog(
        logStepId,
        `[Sub-workflow] Invoking "${loaded.doc.metadata?.name || step.uses}" (depth ${depth + 1}/${MAX_SUBWORKFLOW_DEPTH})…`,
        "info"
      );
      cx.notify();

      const subRes = await this.executeWorkflowDoc(loaded.doc, {
        cx,
        varValues: mergedVars,
        filePath: loaded.filePath,
        cwd: this.resolveWorkingDir(st, loaded.doc, loaded.filePath),
        mode,
        depth: depth + 1,
        parentStepId: cardStepId,
        runId: activeRunId,
        triggerPayload,
      });

      if (this.abortRequested || subRes.aborted) {
        if (!isSub) {
          const cur = getOrInitSharedState();
          updateSharedState({ stepStatus: { ...cur.stepStatus, [stepId]: "idle" } });
          cx.notify();
        }
        return { outcome: "abort", reason: "Aborted", outCtx: null, verificationResults: {} };
      }

      const outCtx = await loadStepOutputsContext(step, cwd, varValues, safeReadFile, extraCtx);
      const hasHuman = (step.verification || []).some((v) => v.type === "human");
      const nextStatus = !subRes.ok ? "failed" : hasHuman ? "waiting_human" : "passed";
      if (!isSub) {
        const cur = getOrInitSharedState();
        updateSharedState({
          runStatus: fromWorkflow
            ? nextStatus === "waiting_human"
              ? "paused"
              : "running"
            : nextStatus === "waiting_human"
            ? "paused"
            : "done",
          stepStatus: { ...cur.stepStatus, [stepId]: nextStatus },
        });
      }
      appendLog(
        logStepId,
        nextStatus === "waiting_human"
          ? `⏸ Sub-workflow finished; waiting for Human Approval…`
          : subRes.ok
          ? `[Sub-workflow] ✓ "${loaded.doc.metadata?.name || step.uses}" completed.`
          : `[Sub-workflow] ✕ "${loaded.doc.metadata?.name || step.uses}" failed.`,
        nextStatus === "waiting_human" ? "warn" : subRes.ok ? "ok" : "error"
      );
      cx.notify();
      return {
        outcome: nextStatus,
        reason: subRes.ok ? "" : subRes.reason || "Sub-workflow failed",
        outCtx,
        verificationResults: {},
      };
    }

    if (mode === "live") {
      const { selectedRt, binary } = this.resolveActiveRuntime(st);
      if (!binary) {
        const reason = "No CLI runtime binary detected in env-profile.json.";
        appendLog(logStepId, `[Live] ${reason}`, "error");
        if (!isSub) {
          const cur = getOrInitSharedState();
          updateSharedState({
            runStatus: fromWorkflow ? "running" : "done",
            stepStatus: { ...cur.stepStatus, [stepId]: "failed" },
          });
        }
        cx.notify();
        return { outcome: "failed", reason, outCtx: null, verificationResults: {} };
      }

      // Check required inputs before running the live step
      try {
        const preCheck = await checkStepArtifacts(step, cwd, varValues, safeReadFile, extraCtx);
        if (preCheck.missingInputs.length > 0) {
          appendLog(
            logStepId,
            `[Artifacts] ⚠ Missing required input(s): ${preCheck.missingInputs.map((i) => i.path).join(", ")}`,
            "warn"
          );
          cx.notify();
        }
      } catch (_) {}

      const stepLabel = step.name || stepId;
      const wfId = (doc?.metadata?.id || "workflow").replace(/[^a-z0-9_-]/gi, "_").slice(0, 20);
      const effectiveStep = retryContext?.executorOverride ? { ...step, executor: retryContext.executorOverride } : step;
      const timeoutSec = Number(effectiveStep.executor?.budget?.timeoutSec) || 0;
      const verificationResults = {};
      const beforeSha = await this.getGitHead(cwd);

      try {
        let turnOk = false;
        let failReason = "";

        // execution.mode: for_each parallel fan-out with dependency_field & max_concurrency
        let ranForEach = false;
        if (step.execution?.mode === "for_each") {
          const items = await parseForEachItems(step, doc, cwd, varValues, safeReadFile, extraCtx);
          if (!items || items.length === 0) {
            appendLog(
              logStepId,
              `[for_each] ⚠ Items source "${step.execution.items || ""}" not found or yielded 0 items; falling back to single live session.`,
              "warn"
            );
            cx.notify();
          } else {
            ranForEach = true;
            const maxConc = Number(step.execution.max_concurrency) || 3;
            appendLog(
              logStepId,
              `[for_each] Fanning out ${items.length} item(s) (max_concurrency: ${maxConc}${step.execution.dependency_field ? `, deps: ${step.execution.dependency_field}` : ""})…`,
              "info"
            );
            cx.notify();

            const fanoutRes = await runWithConcurrencyAndDeps(items, {
              maxConcurrency: maxConc,
              isAborted: () => this.abortRequested,
              runItem: async (item, i, total) => {
                const itemTitle = `${stepLabel} [${i + 1}/${total}]`;
                const itemPrompt = buildStepPrompt(effectiveStep, doc, varValues, {
                  cwd,
                  retryContext,
                  injectedFiles: retryContext?.injectedFiles || [],
                  extraCtx,
                  forEachItem: { ...item, i: i + 1, total },
                });
                const itemRes = await this.launchAndWatchLiveTab({
                  cardStepId,
                  logStepId,
                  stepId: step.id,
                  tabTitle: itemTitle,
                  termPrefix: `${step.id}_i${i + 1}`,
                  wfId,
                  cwd,
                  selectedRt,
                  binary,
                  executorStep: effectiveStep,
                  prompt: itemPrompt,
                  timeoutSec,
                  cx,
                  registerAsStepTab: true,
                  allowManualDone: true,
                  updateCardStatus: !isSub,
                });
                if (itemRes.aborted) {
                  return { ok: false, outcome: "abort", reason: "Aborted" };
                }
                appendLog(
                  logStepId,
                  `[for_each] [${i + 1}/${total}] "${item.label}" ${itemRes.ok ? "✓" : `✕ (${itemRes.failReason || "failed"})`}`,
                  itemRes.ok ? "ok" : "error"
                );
                cx.notify();
                return {
                  ok: itemRes.ok,
                  outcome: itemRes.ok ? "passed" : "failed",
                  reason: itemRes.failReason,
                };
              },
            });

            if (this.abortRequested) {
              if (!isSub) {
                const cur = getOrInitSharedState();
                updateSharedState({ stepStatus: { ...cur.stepStatus, [stepId]: "idle" } });
                cx.notify();
              }
              return { outcome: "abort", reason: "Aborted", outCtx: null, verificationResults };
            }

            turnOk = fanoutRes.allPassed;
            if (!turnOk) {
              failReason = `for_each failed (${fanoutRes.failedItems.length}/${items.length}): ${fanoutRes.failedItems
                .map((f) => `${f.label}: ${f.reason || "failed"}`)
                .join("; ")}`;
            }
            appendLog(
              logStepId,
              `[for_each] Finished ${items.length - fanoutRes.failedItems.length}/${items.length} item(s).`,
              turnOk ? "ok" : "error"
            );
            cx.notify();
          }
        }

        // Standard single live session (or fallback from empty for_each)
        if (!ranForEach) {
          const prompt = buildStepPrompt(effectiveStep, doc, varValues, {
            cwd,
            retryContext,
            injectedFiles: retryContext?.injectedFiles || [],
            extraCtx,
          });
          const tabRes = await this.launchAndWatchLiveTab({
            cardStepId,
            logStepId,
            stepId: step.id,
            tabTitle: stepLabel,
            termPrefix: step.id,
            wfId,
            cwd,
            selectedRt,
            binary,
            executorStep: effectiveStep,
            prompt,
            timeoutSec,
            cx,
            registerAsStepTab: true,
            allowManualDone: true,
            updateCardStatus: !isSub,
          });
          if (tabRes.aborted) {
            if (!isSub) {
              const cur = getOrInitSharedState();
              updateSharedState({ stepStatus: { ...cur.stepStatus, [stepId]: "idle" } });
              cx.notify();
            }
            return { outcome: "abort", reason: "Aborted", outCtx: null, verificationResults };
          }
          turnOk = tabRes.ok;
          failReason = tabRes.failReason;
        }

        // Post-turn artifact check + load outputs context for judge & conditional branching
        try {
          const postCheck = await checkStepArtifacts(step, cwd, varValues, safeReadFile, extraCtx);
          if (postCheck.presentOutputs.length > 0) {
            appendLog(
              logStepId,
              `[Artifacts] ✓ Output(s) created: ${postCheck.presentOutputs.map((o) => o.name).join(", ")}`,
              "ok"
            );
          }
          if (postCheck.missingOutputs.length > 0) {
            appendLog(
              logStepId,
              `[Artifacts] ⚠ Expected output(s) missing: ${postCheck.missingOutputs.map((o) => o.path).join(", ")}`,
              "warn"
            );
          }
        } catch (_) {}

        const outCtx = await loadStepOutputsContext(step, cwd, varValues, safeReadFile, extraCtx);
        const stepCommits = beforeSha ? await this.getGitCommitsSince(cwd, beforeSha) : [];
        if (stepOutputs) {
          stepOutputs[step.id] = { outputs: outCtx, commits: stepCommits };
        }
        if (stepCommits.length > 0) {
          appendLog(
            logStepId,
            `[Git] Captured ${stepCommits.length} commit(s) (${beforeSha.slice(0, 7)}..HEAD).`,
            "info"
          );
        }

        // Run deterministic verification commands (honoring expectExitCode)
        if (turnOk) {
          const detChecks = (step.verification || []).filter((v) => v?.type === "deterministic" && v.command);
          for (const v of detChecks) {
            const cmd = substituteVars(v.command, varValues, extraCtx);
            const expectedCode = v.expectExitCode ?? 0;
            const gateId = v.id || "deterministic";
            appendLog(logStepId, `[Verify] Running: ${cmd} (expect exit ${expectedCode})`, "info");
            cx.notify();
            const vRes = await exec(SHELL_BIN || "/bin/sh", ["-lc", cmd], { cwd, timeout: 120000 });
            const matched = vRes.code === expectedCode;
            verificationResults[gateId] = {
              exitCode: vRes.code,
              expectExitCode: expectedCode,
              outcome: matched ? "pass" : "fail",
              stdout: vRes.stdout || "",
              stderr: vRes.stderr || "",
            };
            if (!matched) {
              const snippet = (vRes.stderr || vRes.stdout || `exit ${vRes.code}`).trim().replace(/\s+/g, " ").slice(0, 180);
              appendLog(logStepId, `[Verify] ✕ Failed (exit ${vRes.code}, expected ${expectedCode}): ${snippet}`, "error");
              turnOk = false;
              failReason = `Verification failed (${cmd}, exit ${vRes.code} != ${expectedCode}): ${snippet}`;
              break;
            }
            appendLog(logStepId, `[Verify] ✓ Passed (exit ${vRes.code}): ${cmd}`, "ok");
          }
        }

        // Run AI Review Gate (`verification[].type === "judge"`)
        if (turnOk) {
          const judgeChecks = (step.verification || []).filter((v) => v?.type === "judge");
          if (judgeChecks.length > 0) {
            const judgeEvalCtx = {
              outputs: outCtx,
              steps: { ...(stepOutputs || {}), [step.id]: { outputs: outCtx, commits: stepCommits } },
              verification: verificationResults,
              vars: varValues,
              decision: {},
            };
            const outputsSummary = summarizeOutputsContext(outCtx);

            for (const v of judgeChecks) {
              const gateId = v.id || "judge";
              let decided = false;
              if (v.rule && String(v.rule).trim()) {
                const ruleOutcome = await evaluateCondition(v.rule, judgeEvalCtx);
                if (typeof ruleOutcome === "boolean") {
                  decided = true;
                  verificationResults[gateId] = {
                    outcome: ruleOutcome ? "pass" : "fail",
                    verdict: ruleOutcome ? "PASS" : "FAIL",
                    rule: v.rule,
                  };
                  appendLog(
                    logStepId,
                    `[Judge] Rule "${v.rule}" -> ${ruleOutcome ? "PASS" : "FAIL"}`,
                    ruleOutcome ? "ok" : "error"
                  );
                  cx.notify();
                  if (!ruleOutcome) {
                    turnOk = false;
                    failReason = `Judge rule "${v.rule}" evaluated to FAIL.`;
                    break;
                  }
                }
              }

              if (!decided) {
                appendLog(logStepId, `[Judge] Spawning live AI review session for "${gateId}"…`, "info");
                cx.notify();
                const judgePrompt = buildJudgePrompt(v, step, cwd, varValues, outputsSummary);
                const judgeTabRes = await this.launchAndWatchLiveTab({
                  cardStepId,
                  logStepId,
                  stepId: step.id,
                  tabTitle: `Judge: ${stepLabel}`,
                  termPrefix: `judge_${step.id}`,
                  wfId,
                  cwd,
                  selectedRt,
                  binary,
                  executorStep: { executor: effectiveStep.executor || {} },
                  prompt: judgePrompt,
                  timeoutSec,
                  cx,
                  registerAsStepTab: true,
                  allowManualDone: true,
                  updateCardStatus: !isSub,
                });
                if (judgeTabRes.aborted) {
                  if (!isSub) {
                    const cur = getOrInitSharedState();
                    updateSharedState({ stepStatus: { ...cur.stepStatus, [stepId]: "idle" } });
                    cx.notify();
                  }
                  return { outcome: "abort", reason: "Aborted", outCtx, verificationResults };
                }

                let rawOutput = "";
                if (judgeTabRes.termAddr) {
                  try {
                    const readRes = await hc(["read", "--lines", "120", judgeTabRes.termAddr]);
                    if (readRes.code === 0 && readRes.stdout) rawOutput = readRes.stdout;
                  } catch (_) {}
                }
                const verdict = parseJudgeVerdict(rawOutput);
                verificationResults[gateId] = {
                  outcome: verdict.passed ? "pass" : "fail",
                  verdict: verdict.verdict,
                  reason: verdict.reason,
                  stdout: rawOutput,
                };
                appendLog(
                  logStepId,
                  `[Judge] ${verdict.passed ? "✓" : "✕"} ${gateId}: VERDICT ${verdict.verdict}${verdict.reason ? ` — ${verdict.reason}` : ""}`,
                  verdict.passed ? "ok" : "error"
                );
                cx.notify();
                if (!verdict.passed) {
                  turnOk = false;
                  failReason = `Judge gate "${gateId}" ${verdict.verdict}: ${verdict.reason || "did not pass"}`;
                  break;
                }
              }
            }
          }
        }

        const hasHuman = (step.verification || []).some((v) => v.type === "human");
        const nextStatus = !turnOk ? "failed" : hasHuman ? "waiting_human" : "passed";
        if (!isSub) {
          const cur = getOrInitSharedState();
          updateSharedState({
            runStatus: fromWorkflow
              ? nextStatus === "waiting_human"
                ? "paused"
                : "running"
              : nextStatus === "waiting_human"
              ? "paused"
              : "done",
            stepStatus: { ...cur.stepStatus, [stepId]: nextStatus },
          });
        } else if (nextStatus === "waiting_human" && cardStepId) {
          const cur = getOrInitSharedState();
          updateSharedState({
            runStatus: "paused",
            stepStatus: { ...cur.stepStatus, [cardStepId]: "waiting_human" },
          });
        }
        if (nextStatus === "waiting_human") {
          appendLog(logStepId, `⏸ Waiting for Human Approval…`, "warn");
        }
        cx.notify();
        return { outcome: nextStatus, reason: failReason, outCtx, verificationResults, commits: stepCommits };
      } catch (err) {
        appendLog(logStepId, `[Live] Error: ${String(err)}`, "error");
        if (!isSub) {
          const cur = getOrInitSharedState();
          updateSharedState({
            runStatus: fromWorkflow ? "running" : "done",
            stepStatus: { ...cur.stepStatus, [stepId]: "failed" },
          });
        }
        cx.notify();
        return { outcome: "failed", reason: String(err), outCtx: null, verificationResults, commits: [] };
      }
    }

    // Dry Run: shared minimum duration from core/live-engine.js (3s top-level, 1s sub-workflow)
    const dryMinMs = isSub ? DRY_RUN_MIN_SUBSTEP_MS : DRY_RUN_MIN_STEP_MS;
    const dryStartedAt = Date.now();
    const capturedRunSeq = this.runSeq || 0;
    this.ensureBorderTicker(cx);
    const wasAborted = await waitMinimumDuration(dryStartedAt, dryMinMs, {
      isAborted: () => Boolean(this.abortRequested) || (this.runSeq || 0) !== capturedRunSeq,
      sleepFn: (ms) => cx.sleep(ms),
    });
    if (wasAborted) {
      if (!isSub && (this.runSeq || 0) === capturedRunSeq) {
        const cur = getOrInitSharedState();
        updateSharedState({ stepStatus: { ...cur.stepStatus, [stepId]: "idle" } });
        cx.notify();
      }
      return { outcome: "abort", reason: "Aborted", outCtx: null, verificationResults: {} };
    }
    if ((this.runSeq || 0) !== capturedRunSeq) {
      return { outcome: "abort", reason: "Aborted", outCtx: null, verificationResults: {} };
    }

    const outCtx = await loadStepOutputsContext(step, cwd, varValues, safeReadFile, extraCtx);
    const hasHuman = (step.verification || []).some((v) => v.type === "human");
    const nextStatus = hasHuman ? "waiting_human" : "passed";
    if (!isSub) {
      const cur = getOrInitSharedState();
      updateSharedState({
        runStatus: fromWorkflow ? (hasHuman ? "paused" : "running") : hasHuman ? "paused" : "done",
        stepStatus: { ...cur.stepStatus, [stepId]: nextStatus },
      });
    } else if (hasHuman && cardStepId) {
      const cur = getOrInitSharedState();
      updateSharedState({
        runStatus: "paused",
        stepStatus: { ...cur.stepStatus, [cardStepId]: "waiting_human" },
      });
    }
    appendLog(
      logStepId,
      hasHuman ? `⏸ Waiting for Human Approval…` : `✓ Passed (dry-run ${(dryMinMs / 1000).toFixed(1)}s)`,
      hasHuman ? "warn" : "ok"
    );
    cx.notify();
    return { outcome: nextStatus, reason: "", outCtx, verificationResults: {} };
  }

  resolveHuman(stepId, decision, cx) {
    const passed = decision === "approve";
    const cur = getOrInitSharedState();
    const steps = cur.doc?.steps || [];
    const waitingIds = steps.filter((s) => cur.stepStatus?.[s.id] === "waiting_human").map((s) => s.id);
    const primaryWaitingId = waitingIds.includes(cur.selectedStepId) ? cur.selectedStepId : waitingIds[0] || stepId;
    const comment =
      this.rejectInput && stepId === primaryWaitingId ? String(this.rejectInput.value() || "").trim() : "";
    if (stepId === primaryWaitingId) {
      this.clearRejectInput();
    }
    const isEsc = Boolean(cur.stepEscalation?.[stepId]);
    const nextEsc = { ...(cur.stepEscalation || {}) };
    delete nextEsc[stepId];
    const resolver = this.pendingHumans.get(stepId);
    if (resolver) this.pendingHumans.delete(stepId);
    updateSharedState({
      stepStatus: { ...cur.stepStatus, [stepId]: passed ? "passed" : "failed" },
      stepEscalation: nextEsc,
      runStatus: resolver || this.pendingHumans.size > 0 ? "running" : "done",
    });
    appendLog(
      stepId,
      passed
        ? isEsc
          ? "✓ Human Escalation Approved"
          : "✓ Human Approved"
        : `${isEsc ? "✕ Human Escalation Aborted" : "✕ Human Rejected"}${comment ? ` — "${comment}"` : ""}`,
      passed ? "ok" : "error"
    );
    if (resolver) resolver({ outcome: passed ? "passed" : "failed", decision, comment });
    cx.notify();
  }

  async waitForHumanEscalation(cardStepId, logStepId, reasonMsg, cx) {
    const cur = getOrInitSharedState();
    updateSharedState({
      runStatus: "paused",
      stepStatus: { ...cur.stepStatus, [cardStepId]: "waiting_human" },
      stepEscalation: { ...(cur.stepEscalation || {}), [cardStepId]: reasonMsg || "Retries exhausted" },
    });
    appendLog(
      logStepId,
      `⏸ HUMAN_ESCALATION: ${reasonMsg || "Retries exhausted"} — click "✓ Continue" to proceed or "✕ Abort" to stop.`,
      "warn"
    );
    notify({
      title: `AgenticWorkflow: Human Escalation`,
      body: `${cardStepId}: ${reasonMsg || "Retries exhausted — continue or abort required."}`,
      level: "warning",
    });
    cx.notify();
    const raw = await new Promise((resolve) => {
      this.pendingHumans.set(cardStepId, resolve);
    });
    if (typeof raw === "string") return { outcome: raw, decision: raw, comment: "" };
    return raw || { outcome: "failed", decision: "reject", comment: "" };
  }

  async executeWorkflowDoc(
    doc,
    {
      cx,
      varValues = {},
      filePath = "",
      cwd = ".",
      mode = "dry-run",
      depth = 0,
      parentStepId = null,
      runId = null,
      triggerPayload = null,
      resumeCheckpoint = null,
      startStepId = null,
      initialCompletedSteps = null,
      runSeq = null,
    } = {}
  ) {
    const steps = doc?.steps || [];
    if (steps.length === 0) return { ok: true, aborted: false, reason: "" };

    const isSub = depth > 0;
    const activeRunSeq = runSeq !== null ? runSeq : this.runSeq || 0;
    const isSuperseded = () => (this.runSeq || 0) !== activeRunSeq;
    const logStep = (sid) => (isSub && parentStepId ? `${parentStepId}/${sid}` : sid);
    const cardStep = (sid) => (isSub && parentStepId ? parentStepId : sid);
    const activeRunId = runId || resumeCheckpoint?.runId || makeRunId();
    const workflowId = doc?.metadata?.id || "";

    const stepMap = new Map(steps.map((s) => [s.id, s]));
    const resolvedStartId = startStepId && stepMap.has(startStepId) ? startStepId : steps[0].id;

    const completedSteps = new Set(
      Array.isArray(resumeCheckpoint?.completedSteps)
        ? resumeCheckpoint.completedSteps.filter((id) => stepMap.has(id))
        : Array.isArray(initialCompletedSteps)
          ? initialCompletedSteps.filter((id) => stepMap.has(id) && id !== resolvedStartId)
          : []
    );
    const retryCounts = new Map(
      resumeCheckpoint?.retryCounts && typeof resumeCheckpoint.retryCounts === "object"
        ? Object.entries(resumeCheckpoint.retryCounts).map(([k, v]) => [k, Number(v) || 0])
        : []
    );
    const stepRunCounts = new Map(
      resumeCheckpoint?.stepRunCounts && typeof resumeCheckpoint.stepRunCounts === "object"
        ? Object.entries(resumeCheckpoint.stepRunCounts).map(([k, v]) => [k, Number(v) || 0])
        : []
    );
    const stepOutputs = {};
    const listMatches = this.makeListMatches(cwd);
    const listCommits = async (producerId) => {
      if (producerId && Object.prototype.hasOwnProperty.call(stepOutputs, producerId)) {
        const recorded = stepOutputs[producerId]?.commits;
        if (Array.isArray(recorded)) return recorded;
      }
      return this.getGitCommitsFallback(cwd);
    };
    let lastError = "";

    const buildExtraCtx = () => ({
      run: { id: activeRunId },
      workspace: doc?.workspace || {},
      doc,
      steps: stepOutputs,
      trigger: { payload: triggerPayload || {} },
      listMatches,
      listCommits,
    });

    const buildCheckpointPayload = (status) => ({
      workflowId,
      filePath: filePath || "",
      runId: activeRunId,
      mode,
      status,
      completedSteps: Array.from(completedSteps),
      stepStatus: { ...(getOrInitSharedState().stepStatus || {}) },
      retryCounts: Object.fromEntries(retryCounts.entries()),
      stepRunCounts: Object.fromEntries(stepRunCounts.entries()),
      varValues: { ...(varValues || {}) },
    });

    const persistCheckpoint = (status) => {
      if (isSub || isSuperseded()) return;
      this.saveCheckpoint(cwd, buildCheckpointPayload(status));
    };

    // Preload outputs of preserved upstream/sibling completed steps so downstream `when:` expressions work
    if (completedSteps.size > 0) {
      for (const completedId of completedSteps) {
        if (completedId === resolvedStartId) continue;
        const prevStep = stepMap.get(completedId);
        if (!prevStep) continue;
        try {
          const outCtx = await loadStepOutputsContext(prevStep, cwd, varValues, safeReadFile, buildExtraCtx());
          stepOutputs[completedId] = { outputs: outCtx, commits: [] };
        } catch (_) {}
      }
    }

    if (!isSub) {
      this.activeRunCheckpoint = { cwd, build: buildCheckpointPayload };
      persistCheckpoint("running");
    }

    const graphRes = await executeWorkflowGraph(doc, {
      startStepId: resolvedStartId,
      initialCompletedSteps: completedSteps,
      initialRetryCounts: retryCounts,
      initialStepRunCounts: stepRunCounts,
      isAborted: () => Boolean(this.abortRequested) || isSuperseded(),

      onResumeSkip: async (step) => {
        const outCtx = await loadStepOutputsContext(step, cwd, varValues, safeReadFile, buildExtraCtx());
        stepOutputs[step.id] = { outputs: outCtx, commits: stepOutputs[step.id]?.commits || [] };
        const resumeEvalCtx = {
          outputs: outCtx,
          steps: stepOutputs,
          verification: {},
          vars: varValues,
          decision: {},
        };
        const nextPass = await selectPassEdge(step, resumeEvalCtx);
        return { nextPass };
      },

      onBoundsExceeded: async ({ step, max }) => {
        const msg = `Step "${step.name || step.id}" reached bounds.max (${max}).`;
        appendLog(logStep(step.id), `[Bounds] ✕ ${msg}`, "error");
        persistCheckpoint("paused");
        cx.notify();
        const escRes = await this.waitForHumanEscalation(cardStep(step.id), logStep(step.id), msg, cx);
        if (this.abortRequested || escRes.outcome === "abort") return "abort";
        if (escRes.outcome !== "passed") {
          lastError = msg;
          persistCheckpoint("failed");
          return "abort";
        }
        return "continue";
      },

      runStep: async (step, { retryContext }) => {
        const curId = step.id;
        stepRunCounts.set(curId, (stepRunCounts.get(curId) || 0) + 1);
        persistCheckpoint("running");

        const res = await this.runStep(curId, cx, {
          fromWorkflow: true,
          retryContext,
          docOverride: doc,
          varValuesOverride: varValues,
          filePathOverride: filePath,
          cwdOverride: cwd,
          modeOverride: mode,
          depth,
          parentStepId,
          runId: activeRunId,
          stepOutputs,
          triggerPayload,
        });

        let outcome = typeof res === "string" ? res : res?.outcome || "failed";
        let failReason = typeof res === "object" ? res?.reason || "" : "";
        const outCtx = (typeof res === "object" && res?.outCtx) || { byName: {}, byStem: {}, missingRequired: [] };
        const stepCommits = typeof res === "object" && Array.isArray(res?.commits) ? res.commits : [];
        const verificationResults = { ...((typeof res === "object" && res?.verificationResults) || {}) };
        stepOutputs[curId] = { outputs: outCtx, commits: stepCommits };

        if (this.abortRequested || outcome === "abort") {
          return { outcome: "abort", reason: "Aborted", outCtx, verificationResults };
        }

        let humanComment = "";
        let humanDecision = {};
        if (outcome === "waiting_human") {
          persistCheckpoint("paused");
          const waitKey = cardStep(curId);
          const rawHuman = await new Promise((resolve) => {
            this.pendingHumans.set(waitKey, resolve);
          });
          const hObj =
            typeof rawHuman === "string"
              ? { outcome: rawHuman, decision: rawHuman, comment: "" }
              : rawHuman || { outcome: "failed", decision: "reject", comment: "" };
          outcome = hObj.outcome;
          humanComment = hObj.comment || "";
          humanDecision = {
            decision: hObj.decision,
            outcome: outcome === "passed" ? "pass" : "fail",
            input: { comment: humanComment },
          };
          const humanGate = (step.verification || []).find((v) => v?.type === "human");
          const hGateId = humanGate?.id || "human";
          verificationResults[hGateId] = {
            outcome: outcome === "passed" ? "pass" : "fail",
            input: { comment: humanComment },
          };
          if (outcome !== "passed" && humanComment && !failReason) {
            failReason = `Human rejected: ${humanComment}`;
          }
          if (this.abortRequested || outcome === "abort") {
            return { outcome: "abort", reason: "Aborted", outCtx, verificationResults, humanComment };
          }
        }

        const evalCtx = {
          outputs: outCtx,
          steps: stepOutputs,
          verification: verificationResults,
          vars: varValues,
          decision: humanDecision,
        };

        if (outcome === "passed") {
          completedSteps.add(curId);
          for (const fe of getEdges(step.transitions?.on_fail)) {
            if (fe?.bounds?.scope === "per_attempt") {
              retryCounts.delete(fe.id || `${curId}->${fe.goto || ""}`);
            }
          }
          persistCheckpoint("running");
        }

        return {
          outcome: outcome === "passed" ? "passed" : "failed",
          evalCtx,
          reason: failReason,
          verificationResults,
          humanComment,
          outCtx,
        };
      },

      onPassSelect: async (step, evalCtx) => {
        const sel = await selectPassEdge(step, evalCtx);
        const passEdge = sel?.edge || null;
        if (passEdge) {
          if (Array.isArray(passEdge.parallel) && passEdge.parallel.length >= 2) {
            if (sel.matchedBy === "when") {
              appendLog(logStep(step.id), `↳ Condition matched (${passEdge.when}) → parallel [${passEdge.parallel.join(", ")}]`, "info");
            }
          } else if (sel.matchedBy === "when") {
            appendLog(logStep(step.id), `↳ Condition matched (${passEdge.when}) → ${passEdge.goto}`, "info");
          } else if (sel.matchedBy === "default" && getEdges(step.transitions?.on_pass).length > 1) {
            appendLog(logStep(step.id), `↳ Default branch → ${passEdge.goto}`, "info");
          }
        }
        return sel;
      },

      onFailSelect: async (step, evalCtx) => {
        const sel = await selectFailEdge(step, evalCtx);
        if (sel?.edge && sel.matchedBy === "when") {
          appendLog(logStep(step.id), `↳ Fail condition matched (${sel.edge.when}) → ${sel.edge.goto}`, "warn");
        }
        return sel;
      },

      onFork: (fromStep, targets) => {
        appendLog(logStep(fromStep.id), `∥ Forking parallel: ${targets.join(", ")}`, "info");
        cx.notify();
      },

      onJoinWait: (joinStep, waitingParents) => {
        const names = waitingParents.map((id) => stepMap.get(id)?.name || id).join(", ");
        appendLog(logStep(joinStep.id), `⏳ Waiting for join (${joinStep.trigger?.join || "all"}): ${names}`, "info");
        cx.notify();
      },

      onJoinReady: (joinStep, joinMode, arrivedParents) => {
        const names = arrivedParents.map((id) => stepMap.get(id)?.name || id).join(", ");
        appendLog(logStep(joinStep.id), `⑂ Join (${joinMode}) ready from: ${names}`, "info");
        cx.notify();
      },

      onResetDownstream: (targetId, downstream) => {
        for (const id of downstream) {
          completedSteps.delete(id);
        }
        completedSteps.delete(targetId);
        if (!isSub) {
          const curSt = getOrInitSharedState();
          const nextStatus = { ...(curSt.stepStatus || {}) };
          for (const id of downstream) {
            if (nextStatus[id] === "passed" || nextStatus[id] === "failed") {
              delete nextStatus[id];
            }
          }
          updateSharedState({ stepStatus: nextStatus });
        }
        persistCheckpoint("running");
        cx.notify();
      },

      onRetry: async ({ fromStep, failEdge, targetStep, attempt, max, reason, humanComment, verificationResults }) => {
        const loopKey = failEdge?.id || `${fromStep.id}->${failEdge?.goto || ""}`;
        retryCounts.set(loopKey, attempt);

        const injectRes = await resolveInjectPayload(failEdge, {
          step: fromStep,
          cwd,
          varValues,
          readFile: safeReadFile,
          verificationResults: verificationResults || {},
          humanComment: humanComment || "",
          extraCtx: buildExtraCtx(),
        });

        const curSt = getOrInitSharedState();
        const { profile: activeProfile } = this.resolveActiveRuntime(curSt);
        const escalatedExecutor = failEdge?.escalate
          ? resolveEscalatedExecutor(targetStep || fromStep, failEdge, activeProfile)
          : null;

        appendLog(logStep(fromStep.id), `↺ Retry ${attempt}${max ? `/${max}` : ""} → ${failEdge.goto}`, "warn");
        if (escalatedExecutor) {
          appendLog(
            logStep(fromStep.id),
            `↑ Escalated executor for ${failEdge.goto}: model=${escalatedExecutor.model || "default"}, effort=${escalatedExecutor.effort || "default"}`,
            "warn"
          );
        }
        if (injectRes.lines.length > 0) {
          appendLog(logStep(fromStep.id), `📎 ${injectRes.lines.join(" | ").slice(0, 220)}`, "info");
        }
        cx.notify();

        return {
          attempt,
          max: max ?? undefined,
          inject: injectRes.lines,
          injectedFiles: injectRes.injectedFiles,
          humanComment: humanComment || "",
          reason: reason || "",
          fromStep: fromStep.name || fromStep.id,
          executorOverride: escalatedExecutor,
        };
      },

      onExhausted: async ({ fromStep, failEdge, target, max, reason }) => {
        const exhaustedTarget =
          target || (failEdge?.goto === "HUMAN_ESCALATION" ? "HUMAN_ESCALATION" : "ABORT");
        const exhaustedMsg =
          max != null && max > 0
            ? `Retry limit (${max}) exhausted → ${exhaustedTarget}`
            : reason || `Step failed → ${exhaustedTarget}`;

        if (exhaustedTarget === "HUMAN_ESCALATION") {
          persistCheckpoint("paused");
          const escRes = await this.waitForHumanEscalation(cardStep(fromStep.id), logStep(fromStep.id), exhaustedMsg, cx);
          if (this.abortRequested || escRes.outcome === "abort") return "abort";
          if (escRes.outcome === "passed") {
            completedSteps.add(fromStep.id);
            persistCheckpoint("running");
            return "continue";
          }
          lastError = escRes.comment ? `Human escalation aborted: ${escRes.comment}` : exhaustedMsg;
          persistCheckpoint("failed");
          return "abort";
        }

        if (exhaustedTarget === "END") {
          appendLog(logStep(fromStep.id), `↪ ${exhaustedMsg} (ending branch)`, "warn");
          cx.notify();
          return { goto: "END" };
        }

        if (exhaustedTarget && exhaustedTarget !== "ABORT" && stepMap.has(exhaustedTarget)) {
          appendLog(logStep(fromStep.id), `↪ ${exhaustedMsg} (transitioning to ${exhaustedTarget})`, "warn");
          cx.notify();
          return { goto: exhaustedTarget };
        }

        appendLog(logStep(fromStep.id), `✕ ${exhaustedMsg}.`, "error");
        lastError = exhaustedMsg;
        persistCheckpoint("failed");
        return "abort";
      },
    });

    completedSteps.clear();
    for (const id of graphRes.completedSteps || []) completedSteps.add(id);
    retryCounts.clear();
    if (graphRes.retryCounts instanceof Map) {
      for (const [k, v] of graphRes.retryCounts.entries()) retryCounts.set(k, v);
    }
    stepRunCounts.clear();
    if (graphRes.stepRunCounts instanceof Map) {
      for (const [k, v] of graphRes.stepRunCounts.entries()) stepRunCounts.set(k, v);
    }

    const aborted = Boolean(this.abortRequested || graphRes.aborted);
    const ok = Boolean(graphRes.ok) && !aborted;
    const finalReason = lastError || graphRes.reason || "";
    if (!ok && !aborted && !lastError && graphRes.reason) {
      appendLog("", `✕ ${graphRes.reason}`, "error");
    }

    if (!isSub && !isSuperseded()) {
      if (aborted) {
        const pausedSnap = buildCheckpointPayload("paused");
        this.saveCheckpoint(cwd, pausedSnap);
        const doneSet = new Set(pausedSnap.completedSteps);
        this.resumableCheckpoint = steps.some((s) => !doneSet.has(s.id)) ? pausedSnap : null;
      } else {
        this.saveCheckpoint(cwd, buildCheckpointPayload(ok ? "done" : "failed"));
        this.resumableCheckpoint = null;
      }
      this.activeRunCheckpoint = null;
    }
    return { ok, aborted, reason: finalReason };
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

  resetWorkflowRun(cx) {
    this.runSeq = (this.runSeq || 0) + 1;
    this.abortRequested = true;
    for (const resolve of this.pendingHumans.values()) resolve({ outcome: "abort", decision: "abort", comment: "" });
    this.pendingHumans.clear();
    this.clearAllLiveResolvers("abort");
    this.clearRejectInput();
    updateSharedState({ runStatus: "idle", stepStatus: {}, stepTerminals: {}, stepEscalation: {}, logs: [] });
    cx.notify();
  }

  async refreshDiscoveredTriggers(cx) {
    try {
      const st = getOrInitSharedState();
      const scanDir = st.loadedFolder || this.resolveWorkingDir(st);
      const res = await exec(NODE_BIN, [`${REPO_ROOT}/scripts/workflow-runner.mjs`, "--list-triggers", "--json", "--dir", scanDir]);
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

  async runFullWorkflow(cx, { triggerPayload = null, startStepId = null } = {}) {
    const st = getOrInitSharedState();
    const prevStepStatus = { ...(st.stepStatus || {}) };
    const prevStepTerminals = { ...(st.stepTerminals || {}) };
    const prevStepEscalation = { ...(st.stepEscalation || {}) };

    if (st.runStatus === "running" || st.runStatus === "paused") {
      this.runSeq = (this.runSeq || 0) + 1;
      this.abortRequested = true;
      for (const resolve of this.pendingHumans.values()) resolve({ outcome: "abort", decision: "abort", comment: "" });
      this.pendingHumans.clear();
      this.clearAllLiveResolvers("abort");
      this.clearRejectInput();
      if (!startStepId) {
        if (this.activeRunCheckpoint) {
          const snap = this.activeRunCheckpoint.build("paused");
          this.saveCheckpoint(this.activeRunCheckpoint.cwd, snap);
          const doneSet = new Set(snap.completedSteps || []);
          const hasIncomplete = (st.doc?.steps || []).some((s) => !doneSet.has(s.id));
          this.resumableCheckpoint = hasIncomplete ? snap : null;
        }
        updateSharedState({ runStatus: "idle", stepEscalation: {} });
        appendLog("", "Workflow stopped by user (open session tabs kept).", "warn");
        cx.notify();
        return;
      }
    }

    const steps = st.doc?.steps || [];
    if (steps.length === 0) return;

    const myRunSeq = (this.runSeq || 0) + 1;
    this.runSeq = myRunSeq;
    this.abortRequested = false;
    this.pendingHumans.clear();
    this.clearAllLiveResolvers("abort");
    this.clearRejectInput();
    this.resumableCheckpoint = null;
    const runId = makeRunId();

    const seed = startStepId
      ? buildRerunSeedState(st.doc, startStepId, {
          stepStatus: prevStepStatus,
          stepTerminals: prevStepTerminals,
          stepEscalation: prevStepEscalation,
        })
      : null;

    updateSharedState({
      runStatus: "running",
      stepStatus: seed?.isPartialRerun ? seed.stepStatus : {},
      stepTerminals: seed?.isPartialRerun ? seed.stepAgents : {},
      stepEscalation: seed?.isPartialRerun ? seed.stepEscalation : {},
      logs: [],
    });
    appendLog("", `=== Starting "${st.doc?.metadata?.name || "Workflow"}"${startStepId ? ` from "${startStepId}"` : ""} (${st.mode}, ${runId}) ===`, "info");
    this.ensureBorderTicker(cx);
    cx.notify();

    const res = await this.executeWorkflowDoc(st.doc, {
      cx,
      varValues: { ...(st.varValues || {}) },
      filePath: st.filePath || "",
      cwd: this.resolveWorkingDir(st),
      mode: st.mode,
      depth: 0,
      parentStepId: null,
      runId,
      triggerPayload,
      startStepId,
      initialCompletedSteps: seed?.isPartialRerun ? seed.completedSteps : null,
      runSeq: myRunSeq,
    });

    if (this.runSeq === myRunSeq && !this.abortRequested) {
      updateSharedState({ runStatus: "done" });
      appendLog("", res.ok ? "=== Workflow completed ===" : "=== Workflow ended with failure ===", res.ok ? "ok" : "error");
      cx.notify();
    }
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

    const myRunSeq = (this.runSeq || 0) + 1;
    this.runSeq = myRunSeq;
    this.abortRequested = false;
    this.pendingHumans.clear();
    this.clearAllLiveResolvers("abort");
    this.clearRejectInput();
    this.resumableCheckpoint = null;

    const restoredVars = { ...(st.varValues || {}), ...(cp.varValues || {}) };
    const doneSet = new Set(Array.isArray(cp.completedSteps) ? cp.completedSteps : []);
    const restoredStepStatus = {};
    for (const [sid, status] of Object.entries(cp.stepStatus || {})) {
      if (doneSet.has(sid) || status === "passed") {
        restoredStepStatus[sid] = "passed";
      } else if (status === "failed") {
        restoredStepStatus[sid] = "failed";
      }
    }
    const runId = cp.runId || makeRunId();
    const resumeMode = st.mode || cp.mode || "dry-run";
    updateSharedState({
      runStatus: "running",
      stepStatus: restoredStepStatus,
      stepTerminals: {},
      stepEscalation: {},
      varValues: restoredVars,
      logs: [],
    });
    this.syncVarInputs(st.doc, restoredVars, cx, { syncValues: true });
    appendLog(
      "",
      `=== Resuming "${st.doc?.metadata?.name || "Workflow"}" (${resumeMode}, ${runId}, ${doneSet.size}/${steps.length} done) ===`,
      "info"
    );
    this.ensureBorderTicker(cx);
    cx.notify();

    const res = await this.executeWorkflowDoc(st.doc, {
      cx,
      varValues: restoredVars,
      filePath: st.filePath || "",
      cwd,
      mode: resumeMode,
      depth: 0,
      parentStepId: null,
      runId,
      resumeCheckpoint: cp,
      runSeq: myRunSeq,
    });

    if (this.runSeq === myRunSeq && !this.abortRequested) {
      updateSharedState({ runStatus: "done" });
      appendLog("", res.ok ? "=== Workflow completed ===" : "=== Workflow ended with failure ===", res.ok ? "ok" : "error");
      cx.notify();
    }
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
            const now = new Date();
            const tz = entryTrig.timezone || null;
            if (matchesCron(entryTrig.cron, now, tz)) {
              const wfId = cur.doc?.metadata?.id || "workflow";
              const minuteKey = `${wfId}@${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()} ${now.getHours()}:${now.getMinutes()}`;
              if (this.lastCronFireKey !== minuteKey && cur.runStatus !== "running" && cur.runStatus !== "paused") {
                this.lastCronFireKey = minuteKey;
                appendLog("", `[Schedule] ⏱ Cron "${entryTrig.cron}" matched — launching workflow…`, "ok");
                cx.notify();
                cx.spawn((cx) =>
                  this.runFullWorkflow(cx, {
                    triggerPayload: { trigger: "schedule", cron: entryTrig.cron, firedAt: now.toISOString() },
                  })
                );
              }
            }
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
    let chosenPort = null;
    if (isWebhook) {
      chosenPort = await this.findFreePort(9090);
    }
    const argv = isWebhook
      ? chosenPort
        ? [NODE_BIN, `${REPO_ROOT}/scripts/serve.mjs`, "--port", String(chosenPort)]
        : [NODE_BIN, `${REPO_ROOT}/scripts/serve.mjs`]
      : [NODE_BIN, `${REPO_ROOT}/scripts/workflow-runner.mjs`, "--daemon", "--herdr", "--mode", st.mode || "live"];

    appendLog("", `[Trigger] Launching ${tabName}${chosenPort ? ` on port ${chosenPort}` : ""} in new tab…`, "info");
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
      cx.spawn(async (cx) => {
        for (let attempt = 0; attempt < 25; attempt++) {
          await cx.sleep(150);
          const p = panes().find((x) => x.terminal === termAddr);
          if (p?.tab) {
            run("tab.rename", { id: p.tab, name: tabName });
            break;
          }
        }
      });
    } catch (err) {
      appendLog("", `[Trigger] Error launching daemon: ${String(err)}`, "error");
      cx.notify();
    }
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

    const borderCol =
      status === "running"
        ? "#60a5fa"
        : status === "blocked"
        ? "#f59e0b"
        : status === "passed"
        ? "#34d399"
        : status === "waiting_human"
        ? "#fbbf24"
        : status === "failed"
        ? "#f87171"
        : isSelected
        ? "#3b82f6"
        : t.border;

    const statusBadge =
      status === "running"
        ? { text: "● Running", bg: "#1d4ed833", fg: "#60a5fa" }
        : status === "blocked"
        ? { text: "⚠ Input", bg: "#d9770633", fg: "#fbbf24" }
        : status === "passed"
        ? { text: "✓ Pass", bg: "#05966933", fg: "#34d399" }
        : status === "waiting_human"
        ? isEscalated
          ? { text: "Escalate?", bg: "#dc262633", fg: "#fca5a5" }
          : { text: "Approve?", bg: "#d9770633", fg: "#fbbf24" }
        : status === "failed"
        ? { text: "✕ Fail", bg: "#dc262633", fg: "#f87171" }
        : (step.verification || []).some((v) => v.type === "human")
        ? { text: "Human Gate", bg: t.surface, fg: t.dim }
        : (step.verification || []).length > 0
        ? { text: "Gate", bg: t.surface, fg: t.dim }
        : null;

    const preview = String(step.instructions || "Executes step instructions.").replace(/\s+/g, " ").slice(0, 78);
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
          div().id(`${idPrefix}approve-${step.id}`).flex_1().h(28).rounded(8).bg("#10b981").text_color("#052e1c")
            .text_size(11).flex().items_center().justify_center().cursor_pointer()
            .on_click((_, cx) => this.resolveHuman(step.id, "approve", cx))
            .child(isEscalated ? "✓ Continue" : "✓ Approve")
        )
        .child(
          div().id(`${idPrefix}reject-${step.id}`).flex_1().h(28).rounded(8).bg("#f8717126").border_1().border_color("#f8717166")
            .text_color("#fca5a5").text_size(11).flex().items_center().justify_center().cursor_pointer()
            .on_click((_, cx) => this.resolveHuman(step.id, "reject", cx))
            .child(isEscalated ? "✕ Abort" : "✕ Reject")
        )
        .when(Boolean(stepTerm), (el) =>
          el.child(
            div().id(`${idPrefix}tab-${step.id}`).px(7).h(28).rounded(8).bg("#1d2027").border_1().border_color("#2d323e")
              .text_color("#93c5fd").text_size(10.5).flex().items_center().justify_center().cursor_pointer().flex_none()
              .on_click(() => this.focusStepSession(step.id))
              .child(tabBtnLabel)
          )
        );
    } else if ((status === "running" || status === "blocked") && stepTerm) {
      const activeLiveCount = (this.liveResolvers.get(step.id) || []).length;
      const doneBtnLabel = activeLiveCount > 1 ? `✓ Done (1/${activeLiveCount})` : "✓ Done";
      footer = h_flex().gap(6).w_full()
        .child(
          h_flex().id(`${idPrefix}tab-${step.id}`).flex_1().h(30).rounded(8)
            .bg(status === "blocked" ? "#d9770633" : "#3b82f62e")
            .text_color(status === "blocked" ? "#fbbf24" : "#93c5fd")
            .text_size(11).gap(5).items_center().justify_center().cursor_pointer()
            .on_click(() => this.focusStepSession(step.id))
            .child(div().frames(["◐", "◓", "◑", "◒"], 120))
            .child(status === "blocked" ? "↗ Input Tab" : tabCount > 1 ? `↗ Tabs (${tabCount})` : "↗ Open Tab")
        )
        .child(
          div().id(`${idPrefix}done-${step.id}`).px(10).h(30).rounded(8).bg("#05966933").border_1().border_color("#10b98166")
            .text_color("#34d399").text_size(11).flex().items_center().justify_center().cursor_pointer().flex_none()
            .on_click((_, cx) => this.resolveLiveStep(step.id, "passed", cx))
            .child(doneBtnLabel)
        );
    } else {
      const btnBg =
        status === "running"
          ? "#3b82f62e"
          : status === "passed"
          ? "#34d39924"
          : status === "failed"
          ? "#f8717126"
          : isPrimaryBtn
          ? "#f3f4f6"
          : "#232730";
      const btnFg =
        status === "running"
          ? "#60a5fa"
          : status === "passed"
          ? "#34d399"
          : status === "failed"
          ? "#fca5a5"
          : isPrimaryBtn
          ? "#0e1014"
          : "#d3d8e2";
      const actionMeta = stepCardRunActionMeta(status);
      const btnLabel = actionMeta.label;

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
        .when(Boolean(stepTerm), (el) =>
          el.child(
            div().id(`${idPrefix}tab-${step.id}`).px(8).h(30).rounded(8).bg("#1d2027").border_1().border_color("#2d323e")
              .text_color("#93c5fd").text_size(11).flex().items_center().justify_center().cursor_pointer().flex_none()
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
      .rounded(12).bg("#16181d")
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
                    div().px(5).py(1).rounded(5).bg("#232730").text_size(9.5).text_color("#94a3b8").flex_none()
                      .child(`#${idx + 1}`)
                  )
                  .child(div().text_size(10).text_color(t.dim).truncate().child(kickerLine))
                  .when(Boolean(assignee), (r) =>
                    r.child(
                      div().px(6).py(1).rounded_full().bg("#1d2027").border_1().border_color("#2d323e")
                        .text_size(9.5).text_color("#cbd5e1").max_w(104).truncate().flex_none()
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
          .child(div().text_size(12.5).text_color("#f3f4f6").truncate().child(step.name || step.id))
      )
      .when(!isKanban, (el) =>
        el.child(
          h_flex().items_center().justify_between().gap(6)
            .child(div().text_size(12.5).text_color("#f3f4f6").truncate().child(step.name || step.id))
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
            div().text_size(10).text_color(isEscalated ? "#fca5a5" : "#fbbf24").truncate().child(humanGateMsg)
          )
          .child(
            step.id === primaryWaitingStepId && this.rejectInput
              ? div().id(`${idPrefix}reject-inp-${step.id}`).w_full().bg("#111318").border_1().border_color("#2d323e").rounded(6).px(6).py(2).text_size(10.5)
                  .child(Input.new(this.rejectInput))
              : div().id(`${idPrefix}reject-inp-${step.id}`).w_full().bg("#111318").border_1().border_color("#2d323e").rounded(6).px(6).py(3).text_size(10).text_color("#64748b").truncate()
                  .child("Click card to add reject comment…")
          )
      )
      .when(status !== "waiting_human", (el) =>
        el
          .child(div().text_size(10.5).text_color("#a1aab8").h(30).overflow_hidden().child(preview))
          .child(
            h_flex().items_center().justify_between().gap(8).text_size(10)
              .child(
                h_flex().items_center().gap(5).min_w(0)
                  .child(div().size(7).rounded_full().bg(agent === "orchestrator" ? "#60a5fa" : "#f59e0b").flex_none())
                  .child(div().text_color("#c8ced8").truncate().child(agent))
              )
              .child(div().text_color("#848c99").truncate().child(model))
          )
      )
      .when(isKanban && Boolean(stepMap), (el) =>
        el.child(
          h_flex().items_center().gap(4).px(6).py(3).rounded(6).bg("#111318").border_1().border_color("#20242e")
            .child(div().text_size(10).text_color("#848c99").truncate().child(this.formatTransitionHint(step, stepMap)))
        )
      )
      .child(footer);

    // Clockwise perimeter border runner synced to core/live-engine.js RUNNING_BORDER_ANIM (1.8s loop)
    let framedCard = cardBody;
    if (status === "running" || status === "blocked") {
      this.ensureBorderTicker(cx);
      const isBlocked = status === "blocked";
      const beamColor = isBlocked ? RUNNING_BORDER_ANIM.blocked : RUNNING_BORDER_ANIM.accent;
      const baseBorder = isBlocked ? "#f59e0b44" : "#38bdf844";
      const cardW = isKanban ? 268 : 256;
      const cardH = isKanban ? 168 : 176;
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
        .bg(isBlocked ? "#f59e0b14" : "#38bdf814")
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
      this.flowLayout = buildFlowLayoutAndSvg(doc, this.direction);
      this.lastLayoutKey = key;
    }
    return this.flowLayout;
  }

  render(cx) {
    const t = theme();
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

    return v_flex().id("awf-canvas-root").size_full().bg("#0b0c0f").text_color("#f3f4f6").track_focus(this.handle)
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
                h_flex().rounded(7).bg("#1d2027").p(2).gap(2).text_size(10.5)
                  .child(
                    div().id("dir-td").px(6).py(2).rounded(5).cursor_pointer()
                      .bg(this.viewMode === "flow" && this.direction === "TD" ? "#2c313d" : "#00000000")
                      .text_color(this.viewMode === "flow" && this.direction === "TD" ? "#f3f4f6" : "#848c99")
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
                      .bg(this.viewMode === "flow" && this.direction === "LR" ? "#2c313d" : "#00000000")
                      .text_color(this.viewMode === "flow" && this.direction === "LR" ? "#f3f4f6" : "#848c99")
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
                      .bg(this.viewMode === "kanban" ? "#2c313d" : "#00000000")
                      .text_color(this.viewMode === "kanban" ? "#f3f4f6" : "#848c99")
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
                  h_flex().rounded(7).bg("#1d2027").p(2).gap(1).text_size(10.5).items_center()
                    .child(
                      div().id("awf-zoom-out").px(6).py(2).rounded(5).cursor_pointer().text_color("#cbd5e1")
                        .hover((s) => s.bg("#2c313d"))
                        .on_click((_, cx) => {
                          this.zoom = Math.max(CANVAS_ZOOM_BOUNDS.min, Math.round(((this.zoom || 1) - CANVAS_ZOOM_BOUNDS.step) * 100) / 100);
                          cx.notify();
                        })
                        .child("−")
                    )
                    .child(
                      div().id("awf-zoom-reset").px(6).py(2).rounded(5).cursor_pointer().text_color("#94a3b8")
                        .hover((s) => s.bg("#2c313d"))
                        .on_click((_, cx) => {
                          this.zoom = CANVAS_ZOOM_BOUNDS.defaultZoom;
                          cx.notify();
                        })
                        .child(`${Math.round((this.zoom || 1) * 100)}%`)
                    )
                    .child(
                      div().id("awf-zoom-in").px(6).py(2).rounded(5).cursor_pointer().text_color("#cbd5e1")
                        .hover((s) => s.bg("#2c313d"))
                        .on_click((_, cx) => {
                          this.zoom = Math.min(CANVAS_ZOOM_BOUNDS.max, Math.round(((this.zoom || 1) + CANVAS_ZOOM_BOUNDS.step) * 100) / 100);
                          cx.notify();
                        })
                        .child("+")
                    )
                )
              )
              .child(
                h_flex().rounded(7).bg("#1d2027").p(2).gap(2).text_size(10.5)
                  .child(
                    div().id("mode-dry").px(7).py(2).rounded(5).cursor_pointer()
                      .bg(st.mode === "dry-run" ? "#2c313d" : "#00000000")
                      .text_color(st.mode === "dry-run" ? "#f3f4f6" : "#848c99")
                      .on_click((_, cx) => { updateSharedState({ mode: "dry-run" }); cx.notify(); })
                      .child("Dry")
                  )
                  .child(
                    div().id("mode-live").px(7).py(2).rounded(5).cursor_pointer()
                      .bg(st.mode === "live" ? "#2c313d" : "#00000000")
                      .text_color(st.mode === "live" ? "#f3f4f6" : "#848c99")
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
              .child(
                div().id("awf-reset").px(7).py(4).rounded(7).bg("#1d2027").text_color("#848c99").text_size(10.5).cursor_pointer()
                  .hover((s) => s.bg("#242832"))
                  .on_click((_, cx) => {
                    this.abortRequested = true;
                    for (const resolve of this.pendingHumans.values()) resolve({ outcome: "abort", decision: "abort", comment: "" });
                    this.pendingHumans.clear();
                    this.clearAllLiveResolvers("abort");
                    this.clearRejectInput();
                    this.resumableCheckpoint = null;
                    this.activeRunCheckpoint = null;
                    this.panX = 0;
                    this.panY = 0;
                    updateSharedState({ runStatus: "idle", stepStatus: {}, stepTerminals: {}, stepEscalation: {}, logs: [] });
                    cx.notify();
                  })
                  .child("↺")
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
      .when(docVars.length > 0, (el) =>
        el.child(
          h_flex().px(12).py(6).gap(8).items_center().flex_wrap().bg("#121418").border_b_1().border_color(t.border).flex_none()
            .child(div().text_size(10.5).text_color("#848c99").child("Variables:"))
            .children(
              docVars.map((v) => {
                const inp = this.varInputs.get(v);
                const rawOpts = [
                  ...(Array.isArray(doc.workspace?.variableOptions?.[v]) ? doc.workspace.variableOptions[v] : []),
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
                            setState({ varValues: { ...(getState().varValues || {}), [v]: opt } });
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
                  );
              })
            )
        )
      )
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
                        const el = div().id(`ul-${i}`).absolute().left(sc(u.x)).top(sc(u.y)).w(sc(u.w)).h(sc(u.h)).border_dashed().border_color(u.color);
                        if (u.side === "left") return el.border_l_2().border_t_2().border_b_2().rounded_l(Math.max(4, sc(10)));
                        if (u.side === "right") return el.border_r_2().border_t_2().border_b_2().rounded_r(Math.max(4, sc(10)));
                        if (u.side === "top") return el.border_t_2().border_l_2().border_r_2().rounded_t(Math.max(4, sc(10)));
                        return el.border_b_2().border_l_2().border_r_2().rounded_b(Math.max(4, sc(10)));
                      })
                    )
                    // 2. Horizontal & Vertical dashed stems, fork/join buses, arm extensions
                    .children(
                      (fl.primitives?.hLines || []).map((l, i) =>
                        div().id(`hl-${i}`).absolute().left(sc(l.x)).top(sc(l.y)).w(Math.max(2, sc(l.w))).h(2).border_t_2().border_color(l.color).when(l.dashed, (e) => e.border_dashed())
                      )
                    )
                    .children(
                      (fl.primitives?.vLines || []).map((l, i) =>
                        div().id(`vl-${i}`).absolute().left(sc(l.x)).top(sc(l.y)).w(2).h(Math.max(2, sc(l.h))).border_l_2().border_color(l.color).when(l.dashed, (e) => e.border_dashed())
                      )
                    )
                    // 3. Crisp bold solid triangle arrowheads at exact edge endpoints
                    .children(
                      (fl.primitives?.arrows || []).map((a, i) => {
                        const glyph = a.dir === "down" ? "▼" : a.dir === "up" ? "▲" : a.dir === "right" ? "▶" : "◀";
                        const ox = a.dir === "right" ? -sc(12) : a.dir === "left" ? -1 : -sc(7);
                        const oy = a.dir === "down" ? -sc(13) : a.dir === "up" ? -2 : -sc(9);
                        return div().id(`ar-${i}`).absolute().left(sc(a.x) + ox).top(sc(a.y) + oy).text_size(arrowFont).text_color(a.color).child(glyph);
                      })
                    )
                    // 4. Start, Complete Workflow, and Side Terminal pills
                    .children(
                      (fl.primitives?.pills || []).map((p, i) =>
                        div().id(`pl-${i}`).absolute().left(sc(p.x)).top(sc(p.y)).w(sc(p.w)).h(sc(p.h)).rounded_full()
                          .bg(p.bg).border_1().border_color(p.borderColor)
                          .flex().items_center().justify_center().text_size(Math.max(8, Math.round(11 * z))).text_color(p.textColor)
                          .child(p.text)
                      )
                    )
                    // 5. Interactive GPUI Step Cards (aligned pixel-for-pixel to edge endpoints)
                    .children(
                      fl.nodes.flatMap((n, idx) => {
                        const step = stepMap.get(n.id);
                        if (!step) return [];
                        const { kickerLine, framedCard, assignee } = this.renderCard(step, idx, st, t, cx, primaryWaitingStepId);
                        return [
                          h_flex().id(`kicker-${n.id}`).absolute().left(sc(n.x) + 2).top(sc(n.y) - Math.max(14, sc(20))).w(sc(n.w) - 4).items_center().justify_between().gap(4)
                            .child(div().text_size(Math.max(8, Math.round(10 * z))).text_color(t.dim).truncate().child(kickerLine))
                            .when(Boolean(assignee), (r) =>
                              r.child(
                                div().px(6).py(1).rounded_full().bg("#16181d").border_1().border_color("#2d323e")
                                  .text_size(Math.max(8, Math.round(9.5 * z))).text_color("#cbd5e1").max_w(Math.max(64, sc(104))).truncate().flex_none()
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
                          .bg("#2a333f").border_1().border_color("#4b5a6e")
                          .flex().items_center().justify_center().text_size(Math.max(7.5, Math.round(9.5 * z))).text_color("#d8e1ee")
                          .child(pt.glyph);
                      })
                    )
                    .children(
                      (fl.primitives?.badges || []).map((b, i) => {
                        const bw = sc(b.w);
                        const bh = Math.max(15, sc(21));
                        return div().id(`bd-${i}`).absolute().left(sc(b.cx) - Math.round(bw / 2)).top(sc(b.cy) - Math.round(bh / 2)).w(bw).h(bh).rounded(6)
                          .bg("#16181d").border_1().border_color(b.borderColor)
                          .flex().items_center().justify_center().text_size(Math.max(8, Math.round(10 * z))).text_color(b.textColor).truncate().px(4)
                          .child(b.text);
                      })
                    );
                })()
              : v_flex().w_full().py(48).items_center().justify_center().text_size(12).text_color("#848c99")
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
                    div().id("awf-vscroll-track").relative().w(8).h(vTrackH).rounded_full().bg("#ffffff18").cursor_pointer()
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
                          .bg(isDragY ? "#e2e8f0" : "#94a3b899")
                      )
                  )
              )
              // Bottom-edge draggable horizontal scrollbar (click track to jump + drag thumb smoothly)
              .child(
                h_flex().id("awf-hscroll-bar").absolute().left(14).right(22).bottom(4).h(14).items_center().justify_center()
                  .child(
                    div().id("awf-hscroll-track").relative().w(hTrackW).h(8).rounded_full().bg("#ffffff18").cursor_pointer()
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
                          .bg(isDragX ? "#e2e8f0" : "#94a3b899")
                      )
                  )
              );
          })
      )
      // Resizable & Drag-Selectable Live Execution Console (drag top bar to resize height, drag text to select & Cmd+C copy!)
      .when(logs.length > 0, (el) => {
        const logMd = logs
          .map((l) => `\`[${l.ts}]\`${l.stepId ? ` **${l.stepId}**` : ""} ${l.msg}`)
          .join("  \n");
        return el.child(
          v_flex().h(this.logHeight || 136).bg("#0f1116").border_t_1().border_color(t.border).flex_none()
            // Draggable top resize handle + Clear log button
            .child(
              h_flex().id("awf-log-resize").h(22).w_full().px(10).items_center().justify_between().cursor_ns_resize()
                .bg(this.dragLogResize ? "#3b82f633" : "#121418")
                .on_mouse_down("left", (ev, cx) => {
                  this.dragLogResize = { startY: Number(ev?.position?.y) || 0, startH: this.logHeight || 136 };
                  cx.notify();
                })
                .child(div().text_size(10).text_color("#848c99").child(`Execution Log (${logs.length})`))
                .child(div().w(36).h(3).rounded_full().bg("#475569"))
                .child(
                  div().id("awf-log-clear").px(6).py(1).rounded(4).bg("#1d2027").border_1().border_color("#2d323e")
                    .text_size(10).text_color("#cbd5e1").cursor_pointer()
                    .hover((s) => s.bg("#242832"))
                    .on_click((_, cx) => {
                      updateSharedState({ logs: [] });
                      cx.notify();
                    })
                    .child("Clear")
                )
            )
            // Selectable & scrollable log text (drag to select + Cmd+C)
            .child(
              div().flex_1().min_h(0).px(12).py(6).text_size(11).text_color("#cbd5e1")
                .child(TextView.markdown("awf-log-tv", logMd).selectable(true).scrollable(true).raw_html(false).size_full())
            )
        );
      });
  }
}
