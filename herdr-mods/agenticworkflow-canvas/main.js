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

const STATE_KEY = "agenticworkflow.state";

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
      stepTerminals: {}, // stepId -> { address, name, runtime }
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
    this.abortRequested = false;
    this.varInputs = new Map();
    this.direction = "TD";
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
    this.logHeight = 136;
    this.dragLogResize = null;
    this.dragScroll = null;
    this.lastCenteredStepId = null;
    this.flowLayout = null;
    this.lastLayoutKey = "";
    this.layoutInFlight = false;
    this.svgSeq = 0;
    getOrInitSharedState();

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
      if (st.filePath) return;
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
              updateSharedState({
                filePath: fp,
                loadedFolder: scanned.folder,
                folderFiles: scanned.files,
                doc: parsed,
                selectedStepId: parsed.steps[0]?.id || null,
              });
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
      const parentDir = fp.slice(0, fp.lastIndexOf("/"));
      const scanned = folderOverride || (parentDir ? await this.scanFolder(parentDir) : { folder: "", files: [] });
      this.fileMenuOpen = false;
      this.panX = 0;
      this.panY = 0;
      updateSharedState({
        filePath: fp,
        loadedFolder: scanned.folder,
        folderFiles: scanned.files,
        doc: parsed,
        selectedStepId: parsed.steps?.[0]?.id || null,
        stepStatus: {},
        runStatus: "idle",
        logs: [],
      });
      cx.notify();
    } catch (err) {
      notify({ title: "AgenticWorkflow", body: String(err) });
    }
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

  getVarInput(varName) {
    let inp = this.varInputs.get(varName);
    if (!inp) {
      const st = getOrInitSharedState();
      inp = InputState.new({ value: st.varValues?.[varName] || "", placeholder: "value…" });
      inp.on("change", (_e, cx) => {
        const cur = getOrInitSharedState();
        updateSharedState({ varValues: { ...(cur.varValues || {}), [varName]: inp.value().trim() } });
        cx.notify();
      });
      this.varInputs.set(varName, inp);
    }
    return inp;
  }

  centerOnStep(stepId) {
    const st = getOrInitSharedState();
    const fl = this.getFlowLayout(st);
    const node = fl?.nodes?.find((n) => n.id === stepId);
    if (!node) return;
    const viewW = this.viewW || 760;
    const viewH = this.viewH || 680;
    if (this.direction === "LR") {
      // LR mode: only scroll horizontally, never disturb vertical scroll!
      const targetX = Math.round(viewW / 2 - (node.x + node.w / 2));
      this.panX = Math.max(-(fl.totalWidth - Math.min(viewW * 0.5, 240)), Math.min(200, targetX));
    } else {
      // TD mode: only scroll vertically, never disturb horizontal scroll!
      const targetY = Math.round(viewH / 2 - (node.y + node.h / 2));
      this.panY = Math.max(-(fl.totalHeight - Math.min(viewH * 0.5, 240)), Math.min(120, targetY));
    }
  }

  substituteVars(str, doc, varValues = {}) {
    if (!str || typeof str !== "string") return "";
    return str.replace(/\{([a-zA-Z0-9_.-]+)\}/g, (full, key) => {
      const val = varValues?.[key];
      return val !== undefined && val !== "" ? String(val) : full;
    });
  }

  resolveWorkingDir(st) {
    const wsDir = (st.doc?.workspace?.dir || "").trim();
    if (wsDir && wsDir !== ".") return wsDir;
    const loaded = (st.loadedFolder || "").replace(/\/+$/, "");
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

  buildStepPrompt(step, doc, varValues, retryContext = null) {
    const wfName = doc?.metadata?.name || doc?.metadata?.id || "Workflow";
    const stepLabel = step.name || step.id;
    const sub = (s) => this.substituteVars(s, doc, varValues);
    const lines = [
      `[AgenticWorkflow: ${wfName} | Step: ${stepLabel} (${step.id})]`,
      "",
    ];
    if (retryContext) {
      lines.push(
        `Retry Attempt ${retryContext.attempt}/${retryContext.max} (triggered from ${retryContext.fromStep || "previous verification"}):`
      );
      if (retryContext.inject) lines.push(sub(retryContext.inject));
      if (retryContext.reason) lines.push(`Failure detail: ${retryContext.reason}`);
      lines.push("");
    }
    if (step.instructions) {
      lines.push("Instructions:");
      lines.push(sub(step.instructions).trim());
      lines.push("");
    } else {
      lines.push(`Execute workflow step "${stepLabel}".`, "");
    }
    const inputs = Array.isArray(step.inputs) ? step.inputs : [];
    if (inputs.length > 0) {
      lines.push("Inputs:");
      for (const inp of inputs) {
        const p = sub(typeof inp === "string" ? inp : inp.path || "");
        if (!p) continue;
        const opt = inp && typeof inp === "object" && inp.required === false;
        lines.push(`- ${p}${opt ? " (optional — read if present, skip if missing)" : " (required)"}`);
      }
      lines.push("");
    }
    const outputs = Array.isArray(step.outputs) ? step.outputs : [];
    if (outputs.length > 0) {
      lines.push("Expected Outputs:");
      for (const out of outputs) {
        const p = sub(typeof out === "string" ? out : out.path || "");
        if (p) lines.push(`- ${p}`);
      }
      lines.push("");
    }
    const checks = Array.isArray(step.verification) ? step.verification : [];
    const detChecks = checks.filter((v) => v?.type === "deterministic" && v.command);
    if (detChecks.length > 0) {
      lines.push("Verification checks that will run after this step:");
      for (const v of detChecks) lines.push(`- ${sub(v.command)}`);
      lines.push("");
    }
    return lines.join("\n").trim();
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
    if (!info?.address) return;
    const p = panes().find((x) => x.terminal === info.address);
    if (p) {
      run("pane.focus", { pane: p.pane });
      return;
    }
    // If the tab was closed/parked while terminal is still alive, re-open in a tab; else try agent.focus
    const live = terminals().find((t) => t.address === info.address || t.name === info.name);
    if (live && live.state === "live") {
      run("terminal.keep", { terminal: info.address, place: "tab" });
    } else {
      run("agent.focus", { terminal: info.address });
    }
  }

  resolveLiveStep(stepId, outcome, cx) {
    const resolver = this.liveResolvers.get(stepId);
    if (resolver) {
      this.liveResolvers.delete(stepId);
      resolver(outcome);
    }
    cx.notify();
  }

  async runStep(stepId, cx, { fromWorkflow = false, retryContext = null } = {}) {
    if (!fromWorkflow) this.abortRequested = false;
    const st = getOrInitSharedState();
    const step = (st.doc?.steps || []).find((s) => s.id === stepId);
    if (!step) return { outcome: "failed", reason: "Step not found" };

    this.centerOnStep(stepId);
    this.lastCenteredStepId = stepId;
    updateSharedState({
      selectedStepId: stepId,
      focusSource: "run",
      runStatus: fromWorkflow ? st.runStatus : "running",
      stepStatus: { ...st.stepStatus, [stepId]: "running" },
    });
    appendLog(stepId, `Starting "${step.name || stepId}" (${st.mode})…`, "info");
    cx.notify();

    const cwd = this.resolveWorkingDir(st);

    if (st.mode === "live") {
      let selectedRt = st.selectedRuntime;
      if (!selectedRt || selectedRt === "portable" || !this.runtimeBinaries?.[selectedRt]) {
        const firstDetected = (this.runtimeOrder || []).find((id) => id !== "portable" && this.runtimeBinaries?.[id]);
        if (firstDetected) selectedRt = firstDetected;
      }
      const binary = (selectedRt && this.runtimeBinaries?.[selectedRt]) || this.liveCliBinary;
      if (!binary) {
        const reason = "No CLI runtime binary detected in env-profile.json.";
        appendLog(stepId, `[Live] ${reason}`, "error");
        const cur = getOrInitSharedState();
        updateSharedState({
          runStatus: fromWorkflow ? "running" : "done",
          stepStatus: { ...cur.stepStatus, [stepId]: "failed" },
        });
        cx.notify();
        return { outcome: "failed", reason };
      }

      const stepLabel = step.name || stepId;
      const wfId = (st.doc?.metadata?.id || "workflow").replace(/[^a-z0-9_-]/gi, "_").slice(0, 20);
      const termName = `${step.id.replace(/[^a-z0-9_-]/gi, "_").slice(0, 22).toLowerCase()}_${String(Date.now()).slice(-4)}`;
      const prompt = this.buildStepPrompt(step, st.doc, st.varValues || {}, retryContext);
      const { argv, postLaunchPrompt, warnings, model, effort } = this.buildProviderArgv(selectedRt, binary, step, prompt);
      for (const w of warnings) appendLog(stepId, `[Live] ${w}`, "warn");

      const rtLabel = this.runtimeProfiles?.[selectedRt]?.shortName || selectedRt || binary;
      const specTag = [rtLabel, model, effort].filter(Boolean).join(" · ");
      appendLog(stepId, `[Live] Opening new tab for "${stepLabel}" (${specTag}, cwd: ${cwd})…`, "info");
      cx.notify();

      try {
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
          `awf_step=${step.id}`,
          "--label",
          `awf_wf=${wfId}`,
          "--",
          ...argv,
        ]);
        if (runRes.code !== 0) {
          const detail = (runRes.stderr || runRes.stdout || `exit ${runRes.code}`).trim().replace(/\s+/g, " ");
          appendLog(stepId, `[Live] Failed to launch ${rtLabel}: ${detail}`, "error");
          const cur = getOrInitSharedState();
          updateSharedState({ runStatus: fromWorkflow ? "running" : "done", stepStatus: { ...cur.stepStatus, [stepId]: "failed" } });
          cx.notify();
          return { outcome: "failed", reason: detail };
        }

        let launched = {};
        try {
          launched = JSON.parse(runRes.stdout || "{}");
        } catch (_) {}
        const termAddr = launched.address || termName;
        const initialTurn = Number(launched.turn) || 0;

        // Track this live terminal so Canvas cards can jump to its tab anytime
        const curAfterLaunch = getOrInitSharedState();
        updateSharedState({
          stepTerminals: {
            ...(curAfterLaunch.stepTerminals || {}),
            [stepId]: { address: termAddr, name: termName, runtime: selectedRt, label: stepLabel },
          },
        });

        // Open the live session as a real new Herdr tab (kept open after step completion)
        run("terminal.keep", { terminal: termAddr, place: "tab" });
        appendLog(stepId, `[Live] Session "${stepLabel}" opened in new tab (${termAddr}).`, "info");
        cx.notify();

        // For interactive CLIs without an initial-prompt flag (e.g. hermes chat), wait briefly then deliver prompt via hc send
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
              run("tab.rename", { id: p.tab, name: stepLabel });
              break;
            }
          }
        });

        // Wait for turn completion, exit, abort, or manual Done button
        let manualResult = null;
        const manualPromise = new Promise((resolve) => {
          this.liveResolvers.set(stepId, (res) => {
            manualResult = res;
            resolve(res);
          });
        });
        void manualPromise;

        let sawWorking = false;
        let blockedLogged = false;
        let noReportHintLogged = false;
        const startedAt = Date.now();
        let turnOk = false;
        let failReason = "";

        while (!this.abortRequested && !manualResult) {
          await cx.sleep(450);
          if (this.abortRequested || manualResult) break;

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
              const cur = getOrInitSharedState();
              updateSharedState({ stepStatus: { ...cur.stepStatus, [stepId]: "running" } });
              appendLog(stepId, `[Live] "${stepLabel}" resumed working…`, "info");
              cx.notify();
            }
            continue;
          }

          if (tStatus === "blocked") {
            sawWorking = true;
            if (!blockedLogged) {
              blockedLogged = true;
              const cur = getOrInitSharedState();
              updateSharedState({ stepStatus: { ...cur.stepStatus, [stepId]: "blocked" } });
              appendLog(stepId, `[Live] "${stepLabel}" is waiting for your input/approval in tab (${termAddr}).`, "warn");
              notify({
                title: `AgenticWorkflow: ${stepLabel}`,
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
              stepId,
              `[Live] Session open in tab (${termAddr}). Auto-advances on exit/turn end, or click "✓ Done" when ready.`,
              "info"
            );
            cx.notify();
          }
        }

        this.liveResolvers.delete(stepId);

        if (this.abortRequested || manualResult === "abort") {
          const cur = getOrInitSharedState();
          updateSharedState({ stepStatus: { ...cur.stepStatus, [stepId]: "idle" } });
          cx.notify();
          return { outcome: "abort" };
        }

        if (manualResult === "passed") {
          turnOk = true;
          appendLog(stepId, `[Live] "${stepLabel}" marked done by user (tab kept open).`, "ok");
        } else if (manualResult === "failed") {
          turnOk = false;
          failReason = "Marked failed by user.";
        } else if (turnOk) {
          appendLog(stepId, `[Live] "${stepLabel}" turn finished (tab ${termAddr} kept open).`, "ok");
        } else {
          appendLog(stepId, `[Live] "${stepLabel}" failed: ${failReason || "unknown error"}`, "error");
        }

        // Run deterministic verification commands if the live turn succeeded
        if (turnOk) {
          const detChecks = (step.verification || []).filter((v) => v?.type === "deterministic" && v.command);
          for (const v of detChecks) {
            const cmd = this.substituteVars(v.command, st.doc, st.varValues || {});
            appendLog(stepId, `[Verify] Running: ${cmd}`, "info");
            cx.notify();
            const vRes = await exec(SHELL_BIN || "/bin/sh", ["-lc", cmd], { cwd, timeout: 120000 });
            if (vRes.code !== 0) {
              const snippet = (vRes.stderr || vRes.stdout || `exit ${vRes.code}`).trim().replace(/\s+/g, " ").slice(0, 180);
              appendLog(stepId, `[Verify] ✕ Failed (${vRes.code}): ${snippet}`, "error");
              turnOk = false;
              failReason = `Verification failed (${cmd}): ${snippet}`;
              break;
            }
            appendLog(stepId, `[Verify] ✓ Passed: ${cmd}`, "ok");
          }
        }

        const cur = getOrInitSharedState();
        const hasHuman = (step.verification || []).some((v) => v.type === "human");
        const nextStatus = !turnOk ? "failed" : hasHuman ? "waiting_human" : "passed";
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
        if (nextStatus === "waiting_human") {
          appendLog(stepId, `⏸ Waiting for Human Approval…`, "warn");
        }
        cx.notify();
        return { outcome: nextStatus, reason: failReason };
      } catch (err) {
        this.liveResolvers.delete(stepId);
        appendLog(stepId, `[Live] Error: ${String(err)}`, "error");
        const cur = getOrInitSharedState();
        updateSharedState({
          runStatus: fromWorkflow ? "running" : "done",
          stepStatus: { ...cur.stepStatus, [stepId]: "failed" },
        });
        cx.notify();
        return { outcome: "failed", reason: String(err) };
      }
    }

    // Dry Run: minimum 3s animated run
    for (let i = 0; i < 15; i++) {
      if (this.abortRequested) {
        const cur = getOrInitSharedState();
        updateSharedState({ stepStatus: { ...cur.stepStatus, [stepId]: "idle" } });
        cx.notify();
        return { outcome: "abort" };
      }
      await cx.sleep(200);
    }

    const hasHuman = (step.verification || []).some((v) => v.type === "human");
    const nextStatus = hasHuman ? "waiting_human" : "passed";
    const cur = getOrInitSharedState();
    updateSharedState({
      runStatus: fromWorkflow ? (hasHuman ? "paused" : "running") : (hasHuman ? "paused" : "done"),
      stepStatus: { ...cur.stepStatus, [stepId]: nextStatus },
    });
    appendLog(stepId, hasHuman ? `⏸ Waiting for Human Approval…` : `✓ Passed (dry-run 3.0s)`, hasHuman ? "warn" : "ok");
    cx.notify();
    return { outcome: nextStatus, reason: "" };
  }

  resolveHuman(stepId, decision, cx) {
    const passed = decision === "approve";
    const cur = getOrInitSharedState();
    const resolver = this.pendingHumans.get(stepId);
    if (resolver) this.pendingHumans.delete(stepId);
    updateSharedState({
      stepStatus: { ...cur.stepStatus, [stepId]: passed ? "passed" : "failed" },
      runStatus: resolver || this.pendingHumans.size > 0 ? "running" : "done",
    });
    appendLog(stepId, passed ? "✓ Human Approved" : "✕ Human Rejected", passed ? "ok" : "error");
    if (resolver) resolver(passed ? "passed" : "failed");
    cx.notify();
  }

  async runFullWorkflow(cx) {
    const st = getOrInitSharedState();
    if (st.runStatus === "running" || st.runStatus === "paused") {
      this.abortRequested = true;
      for (const resolve of this.pendingHumans.values()) resolve("abort");
      this.pendingHumans.clear();
      for (const resolve of this.liveResolvers.values()) resolve("abort");
      this.liveResolvers.clear();
      updateSharedState({ runStatus: "idle" });
      appendLog("", "Workflow stopped by user (open session tabs kept).", "warn");
      cx.notify();
      return;
    }

    const steps = st.doc?.steps || [];
    if (steps.length === 0) return;
    this.abortRequested = false;
    this.pendingHumans.clear();
    this.liveResolvers.clear();
    updateSharedState({ runStatus: "running", stepStatus: {}, stepTerminals: {}, logs: [] });
    appendLog("", `=== Starting "${st.doc?.metadata?.name || "Workflow"}" (${st.mode}) ===`, "info");
    cx.notify();

    const stepMap = new Map(steps.map((s) => [s.id, s]));
    // Build incoming pass parents map for exact join: all / join: any barrier enforcement
    const incomingPassParents = new Map();
    steps.forEach((s) => incomingPassParents.set(s.id, []));
    steps.forEach((s) => {
      getEdges(s.transitions?.on_pass).forEach((e) => {
        const targets = Array.isArray(e?.parallel) ? e.parallel : e?.goto ? [e.goto] : [];
        targets.forEach((tid) => {
          if (incomingPassParents.has(tid) && !incomingPassParents.get(tid).includes(s.id)) {
            incomingPassParents.get(tid).push(s.id);
          }
        });
      });
    });

    const completedSteps = new Set();
    const startedSteps = new Set();
    const retryCounts = new Map();

    const runBranch = async (startId, initialRetryContext = null) => {
      let curId = startId;
      let retryContext = initialRetryContext;
      let guard = 0;
      while (curId && curId !== "END" && curId !== "ABORT" && curId !== "HUMAN_ESCALATION" && !this.abortRequested && guard < 40) {
        guard++;
        const step = stepMap.get(curId);
        if (!step) break;

        // Enforce join: all / join: any barrier BEFORE starting a multi-parent join step
        const parents = incomingPassParents.get(curId) || [];
        if (parents.length >= 2 && !retryContext) {
          const joinMode = step.trigger?.join || "all";
          if (joinMode === "all") {
            const waiting = parents.filter((p) => !completedSteps.has(p));
            if (waiting.length > 0) {
              const names = waiting.map((id) => stepMap.get(id)?.name || id).join(", ");
              appendLog(curId, `⏳ Waiting for join (all): ${names}`, "info");
              cx.notify();
              return;
            }
          }
          if (startedSteps.has(curId)) return;
          startedSteps.add(curId);
        }

        const res = await this.runStep(curId, cx, { fromWorkflow: true, retryContext });
        retryContext = null;
        let outcome = typeof res === "string" ? res : res?.outcome || "failed";
        const failReason = typeof res === "object" ? res?.reason || "" : "";

        if (this.abortRequested || outcome === "abort") return;
        if (outcome === "waiting_human") {
          outcome = await new Promise((resolve) => {
            this.pendingHumans.set(curId, resolve);
          });
          if (this.abortRequested || outcome === "abort") return;
        }
        if (outcome === "passed") {
          completedSteps.add(curId);
          const passEdges = getEdges(step.transitions?.on_pass);
          const par = passEdges.find((e) => Array.isArray(e?.parallel) && e.parallel.length >= 2);
          if (par) {
            appendLog(curId, `∥ Forking parallel: ${par.parallel.join(", ")}`, "info");
            cx.notify();
            await Promise.all(par.parallel.map((tid) => runBranch(tid)));
            return;
          }
          curId = passEdges[0]?.goto || null;
        } else {
          // Honor transitions.on_fail retry loops with bounds.max & inject
          const failEdges = getEdges(step.transitions?.on_fail);
          const retryEdge = failEdges.find((e) => e?.goto && e.goto !== "ABORT" && e.goto !== "HUMAN_ESCALATION");
          const maxRetries = Number(retryEdge?.bounds?.max) || 0;
          const used = retryCounts.get(curId) || 0;
          if (retryEdge?.goto && maxRetries > 0 && used < maxRetries) {
            const nextAttempt = used + 1;
            retryCounts.set(curId, nextAttempt);
            appendLog(curId, `↺ Retry ${nextAttempt}/${maxRetries} → ${retryEdge.goto}`, "warn");
            cx.notify();
            startedSteps.delete(retryEdge.goto);
            retryContext = {
              attempt: nextAttempt,
              max: maxRetries,
              inject: retryEdge.inject || "",
              reason: failReason,
              fromStep: step.name || curId,
            };
            curId = retryEdge.goto;
          } else {
            const onExhausted = retryEdge?.onExhausted || failEdges[0]?.goto || "ABORT";
            appendLog(
              curId,
              maxRetries > 0 ? `Retry limit (${maxRetries}) exhausted → ${onExhausted}.` : `Stopped on failure.`,
              "error"
            );
            return;
          }
        }
      }
    };

    await runBranch(steps[0].id);
    if (!this.abortRequested) {
      updateSharedState({ runStatus: "done" });
      appendLog("", "=== Workflow completed ===", "ok");
      cx.notify();
    }
  }

  renderCard(step, idx, st, t, cx) {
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
        ? { text: "Approve?", bg: "#d9770633", fg: "#fbbf24" }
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

    let footer;
    if (status === "waiting_human") {
      footer = h_flex().gap(6).w_full()
        .child(
          div().id(`approve-${step.id}`).flex_1().h(30).rounded(8).bg("#10b981").text_color("#052e1c")
            .text_size(11.5).flex().items_center().justify_center().cursor_pointer()
            .on_click((_, cx) => this.resolveHuman(step.id, "approve", cx))
            .child("✓ Approve")
        )
        .child(
          div().id(`reject-${step.id}`).flex_1().h(30).rounded(8).bg("#f8717126").border_1().border_color("#f8717166")
            .text_color("#fca5a5").text_size(11.5).flex().items_center().justify_center().cursor_pointer()
            .on_click((_, cx) => this.resolveHuman(step.id, "reject", cx))
            .child("✕ Reject")
        )
        .when(Boolean(stepTerm), (el) =>
          el.child(
            div().id(`tab-${step.id}`).px(8).h(30).rounded(8).bg("#1d2027").border_1().border_color("#2d323e")
              .text_color("#93c5fd").text_size(11).flex().items_center().justify_center().cursor_pointer().flex_none()
              .on_click(() => this.focusStepSession(step.id))
              .child("↗ Tab")
          )
        );
    } else if ((status === "running" || status === "blocked") && stepTerm) {
      footer = h_flex().gap(6).w_full()
        .child(
          h_flex().id(`tab-${step.id}`).flex_1().h(30).rounded(8)
            .bg(status === "blocked" ? "#d9770633" : "#3b82f62e")
            .text_color(status === "blocked" ? "#fbbf24" : "#93c5fd")
            .text_size(11).gap(5).items_center().justify_center().cursor_pointer()
            .on_click(() => this.focusStepSession(step.id))
            .child(div().frames(["◐", "◓", "◑", "◒"], 120))
            .child(status === "blocked" ? "↗ Input Tab" : "↗ Open Tab")
        )
        .child(
          div().id(`done-${step.id}`).px(10).h(30).rounded(8).bg("#05966933").border_1().border_color("#10b98166")
            .text_color("#34d399").text_size(11).flex().items_center().justify_center().cursor_pointer().flex_none()
            .on_click((_, cx) => this.resolveLiveStep(step.id, "passed", cx))
            .child("✓ Done")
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
      const btnLabel =
        status === "running"
          ? "Running…"
          : status === "passed"
          ? "✓ Passed · Re-run ▷"
          : status === "failed"
          ? "✕ Failed · Retry ▷"
          : "Run step ▷";

      footer = h_flex().gap(6).w_full()
        .child(
          h_flex().id(`run-${step.id}`).flex_1().h(30).rounded(8).bg(btnBg).text_color(btnFg)
            .text_size(11.5).gap(6).items_center().justify_center().cursor_pointer()
            .on_click((_, cx) => {
              if (status !== "running" && status !== "blocked") cx.spawn((cx) => this.runStep(step.id, cx));
            })
            .when(status === "running", (el) => el.child(div().frames(["◐", "◓", "◑", "◒"], 120)))
            .child(btnLabel)
        )
        .when(Boolean(stepTerm), (el) =>
          el.child(
            div().id(`tab-${step.id}`).px(8).h(30).rounded(8).bg("#1d2027").border_1().border_color("#2d323e")
              .text_color("#93c5fd").text_size(11).flex().items_center().justify_center().cursor_pointer().flex_none()
              .on_click(() => this.focusStepSession(step.id))
              .child("↗ Tab")
          )
        );
    }

    const cardBody = v_flex().id(`card-${step.id}`).w_full().h_full().rounded(12).bg("#16181d")
      .when(status !== "running" && status !== "blocked", (el) => el.border_1().border_color(borderCol).shadow_md())
      .p(11).gap(6).justify_between().cursor_pointer()
      .on_click((_, cx) => {
        this.lastCenteredStepId = step.id;
        updateSharedState({ selectedStepId: step.id, focusSource: "canvas" });
        cx.notify();
      })
      .child(
        h_flex().items_center().justify_between().gap(6)
          .child(div().text_size(12.5).text_color("#f3f4f6").truncate().child(step.name || step.id))
          .when(Boolean(statusBadge), (el) =>
            el.child(
              div().px(6).py(2).rounded(6).bg(statusBadge.bg).text_color(statusBadge.fg).text_size(9.5).flex_none()
                .child(statusBadge.text)
            )
          )
      )
      .child(div().text_size(10.5).text_color("#a1aab8").h(30).overflow_hidden().child(preview))
      .child(
        h_flex().items_center().justify_between().gap(8).text_size(10)
          .child(
            h_flex().items_center().gap(5)
              .child(div().size(7).rounded_full().bg(agent === "orchestrator" ? "#60a5fa" : "#f59e0b"))
              .child(div().text_color("#c8ced8").truncate().child(agent))
          )
          .child(div().text_color("#848c99").truncate().child(model))
      )
      .child(footer);

    // Silky native Rust GPUI breathing halo ring around running / blocked cards (zero JS polling!)
    const framedCard =
      status === "running" || status === "blocked"
        ? div()
            .relative()
            .w_full()
            .h_full()
            .p(2)
            .rounded(14)
            .shadow_lg()
            .child(
              div()
                .absolute()
                .inset_0()
                .rounded(14)
                .border_2()
                .border_color(status === "blocked" ? "#f59e0b" : "#38bdf8")
                .bg(status === "blocked" ? "#f59e0b26" : "#38bdf826")
                .loop("opacity", { from: 0.3, to: 1.0, period: 1100 })
            )
            .child(cardBody)
        : cardBody;

    const retryMax = step.transitions?.on_fail?.bounds?.max;
    const kickerLine = retryMax ? `${kicker}  ·  ↺ max ${retryMax}` : kicker;

    return { kickerLine, framedCard };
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
    const stepMap = new Map(steps.map((s) => [s.id, s]));
    const isRunning = st.runStatus === "running" || st.runStatus === "paused";
    const logs = st.logs || [];
    const fl = this.getFlowLayout(st);
    if (st.selectedStepId && st.focusSource === "builder" && st.selectedStepId !== this.lastCenteredStepId) {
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
              // TD / LR Direction Toggle (exact 1:1 with Web Studio)
              .child(
                h_flex().rounded(7).bg("#1d2027").p(2).gap(2).text_size(10.5)
                  .child(
                    div().id("dir-td").px(6).py(2).rounded(5).cursor_pointer()
                      .bg(this.direction === "TD" ? "#2c313d" : "#00000000")
                      .text_color(this.direction === "TD" ? "#f3f4f6" : "#848c99")
                      .on_click((_, cx) => {
                        if (this.direction !== "TD") { this.direction = "TD"; this.panX = 0; this.panY = 0; this.lastLayoutKey = ""; cx.notify(); }
                      })
                      .child("↓ TD")
                  )
                  .child(
                    div().id("dir-lr").px(6).py(2).rounded(5).cursor_pointer()
                      .bg(this.direction === "LR" ? "#2c313d" : "#00000000")
                      .text_color(this.direction === "LR" ? "#f3f4f6" : "#848c99")
                      .on_click((_, cx) => {
                        if (this.direction !== "LR") { this.direction = "LR"; this.panX = 0; this.panY = 0; this.lastLayoutKey = ""; cx.notify(); }
                      })
                      .child("→ LR")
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
              .child(
                div().id("awf-run-all").px(9).py(4).rounded(7).cursor_pointer().text_size(11)
                  .bg(isRunning ? "#f8717126" : "#f3f4f6")
                  .text_color(isRunning ? "#fca5a5" : "#0e1014")
                  .on_click((_, cx) => cx.spawn((cx) => this.runFullWorkflow(cx)))
                  .child(isRunning ? "■ Stop" : "Run ▷")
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
                    for (const resolve of this.pendingHumans.values()) resolve("abort");
                    this.pendingHumans.clear();
                    for (const resolve of this.liveResolvers.values()) resolve("abort");
                    this.liveResolvers.clear();
                    this.panX = 0;
                    this.panY = 0;
                    updateSharedState({ runStatus: "idle", stepStatus: {}, stepTerminals: {}, logs: [] });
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
      // Run Variables Bar (read-only pills synced from Builder)
      .when((doc.workspace?.variables || []).length > 0, (el) =>
        el.child(
          h_flex().px(12).py(6).gap(8).items_center().flex_wrap().bg("#121418").border_b_1().border_color(t.border).flex_none()
            .child(div().text_size(10.5).text_color("#848c99").child("Variables:"))
            .children(
              (doc.workspace?.variables || []).map((v) =>
                div().id(`rv-${v}`).px(6).py(2).rounded(5).bg("#3b82f626").text_size(10.5).text_color("#93c5fd").child(`{${v}}`)
              )
            )
        )
      )
      // Main 2D Pannable/Scrollable Canvas (trackpad & mouse wheel in all 4 directions: up/down/left/right + Shift+wheel!)
      .child(
        div()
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
            const maxW = fl ? fl.totalWidth : 1200;
            const maxH = fl ? fl.totalHeight : 1600;
            this.panX = Math.max(-(maxW - 180), Math.min(200, (this.panX || 0) + dx));
            this.panY = Math.max(-(maxH - 180), Math.min(120, (this.panY || 0) + dy));
            cx.notify();
          })
          .child(
            fl
              ? div()
                  .relative()
                  .w(fl.totalWidth)
                  .h(fl.totalHeight)
                  .ml(Math.round(this.panX || 0))
                  .mt(Math.round(this.panY || 0))
                  .flex_none()
                      // 1. Outer-lane U-loops (crimson dashed Retry Loops & sky-blue dashed Bypass/Skip arrows)
                      .children(
                        (fl.primitives?.uLoops || []).map((u, i) => {
                          const el = div().id(`ul-${i}`).absolute().left(u.x).top(u.y).w(u.w).h(u.h).border_dashed().border_color(u.color);
                          if (u.side === "left") return el.border_l_2().border_t_2().border_b_2().rounded_l(10);
                          if (u.side === "right") return el.border_r_2().border_t_2().border_b_2().rounded_r(10);
                          if (u.side === "top") return el.border_t_2().border_l_2().border_r_2().rounded_t(10);
                          return el.border_b_2().border_l_2().border_r_2().rounded_b(10);
                        })
                      )
                      // 2. Horizontal & Vertical dashed stems, fork/join buses, arm extensions
                      .children(
                        (fl.primitives?.hLines || []).map((l, i) =>
                          div().id(`hl-${i}`).absolute().left(l.x).top(l.y).w(l.w).h(2).border_t_2().border_color(l.color).when(l.dashed, (e) => e.border_dashed())
                        )
                      )
                      .children(
                        (fl.primitives?.vLines || []).map((l, i) =>
                          div().id(`vl-${i}`).absolute().left(l.x).top(l.y).w(2).h(l.h).border_l_2().border_color(l.color).when(l.dashed, (e) => e.border_dashed())
                        )
                      )
                      // 3. Crisp bold solid triangle arrowheads at exact edge endpoints
                      .children(
                        (fl.primitives?.arrows || []).map((a, i) => {
                          const glyph = a.dir === "down" ? "▼" : a.dir === "up" ? "▲" : a.dir === "right" ? "▶" : "◀";
                          const ox = a.dir === "right" ? -12 : a.dir === "left" ? -1 : -7;
                          const oy = a.dir === "down" ? -13 : a.dir === "up" ? -2 : -9;
                          return div().id(`ar-${i}`).absolute().left(a.x + ox).top(a.y + oy).text_size(14).text_color(a.color).child(glyph);
                        })
                      )
                      // 4. Start, Complete Workflow, and Side Terminal pills
                      .children(
                        (fl.primitives?.pills || []).map((p, i) =>
                          div().id(`pl-${i}`).absolute().left(p.x).top(p.y).w(p.w).h(p.h).rounded_full()
                            .bg(p.bg).border_1().border_color(p.borderColor)
                            .flex().items_center().justify_center().text_size(11).text_color(p.textColor)
                            .child(p.text)
                        )
                      )
                      // 5. Interactive GPUI Step Cards (aligned pixel-for-pixel to edge endpoints)
                      .children(
                        fl.nodes.flatMap((n, idx) => {
                          const step = stepMap.get(n.id);
                          if (!step) return [];
                          const { kickerLine, framedCard } = this.renderCard(step, idx, st, t, cx);
                          return [
                            div().id(`kicker-${n.id}`).absolute().left(n.x + 2).top(n.y - 18).w(n.w).text_size(10).text_color(t.dim).truncate().child(kickerLine),
                            div().id(`node-${n.id}`).absolute().left(n.x).top(n.y).w(n.w).h(n.h).child(framedCard),
                          ];
                        })
                      )
                      // 6. Circular T port badges & edge label badges (↺ max 2, ∥ Parallel, or: ..., Join (all), Skip)
                      .children(
                        (fl.primitives?.ports || []).map((pt, i) =>
                          div().id(`pt-${i}`).absolute().left(pt.cx - 10).top(pt.cy - 10).size(21).rounded_full()
                            .bg("#2a333f").border_1().border_color("#4b5a6e")
                            .flex().items_center().justify_center().text_size(9.5).text_color("#d8e1ee")
                            .child(pt.glyph)
                        )
                      )
                      .children(
                        (fl.primitives?.badges || []).map((b, i) =>
                          div().id(`bd-${i}`).absolute().left(b.cx - Math.round(b.w / 2)).top(b.cy - 10).w(b.w).h(21).rounded(6)
                            .bg("#16181d").border_1().border_color(b.borderColor)
                            .flex().items_center().justify_center().text_size(10).text_color(b.textColor).truncate().px(5)
                            .child(b.text)
                        )
                      )
                  : v_flex().w_full().py(48).items_center().justify_center().text_size(12).text_color("#848c99")
                      .child("Rendering workflow graph…")
          )
          // Visible Vertical & Horizontal 2D Scrollbars synced to panX / panY
          .when(Boolean(fl), (vp) => {
            const vw = Math.max(240, this.viewW || 760);
            const vh = Math.max(240, this.viewH || 680);
            const minPanX = -(fl.totalWidth - Math.min(vw * 0.5, 240));
            const maxPanX = 200;
            const rangeX = Math.max(1, maxPanX - minPanX);
            const fracX = Math.max(0, Math.min(1, (maxPanX - (this.panX || 0)) / rangeX));
            const hTrackW = Math.max(120, Math.round(vw - 64));
            const hThumbW = Math.max(36, Math.round(hTrackW * Math.min(1, vw / Math.max(vw, fl.totalWidth))));
            const hThumbL = Math.round(fracX * (hTrackW - hThumbW));

            const minPanY = -(fl.totalHeight - Math.min(vh * 0.5, 240));
            const maxPanY = 120;
            const rangeY = Math.max(1, maxPanY - minPanY);
            const fracY = Math.max(0, Math.min(1, (maxPanY - (this.panY || 0)) / rangeY));
            const vTrackH = Math.max(120, Math.round(vh - 64));
            const vThumbH = Math.max(36, Math.round(vTrackH * Math.min(1, vh / Math.max(vh, fl.totalHeight))));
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
            // Draggable top resize handle
            .child(
              h_flex().id("awf-log-resize").h(10).w_full().items_center().justify_center().cursor_ns_resize()
                .bg(this.dragLogResize ? "#3b82f633" : "#121418")
                .on_mouse_down("left", (ev, cx) => {
                  this.dragLogResize = { startY: Number(ev?.position?.y) || 0, startH: this.logHeight || 136 };
                  cx.notify();
                })
                .child(div().w(36).h(3).rounded_full().bg("#475569"))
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
