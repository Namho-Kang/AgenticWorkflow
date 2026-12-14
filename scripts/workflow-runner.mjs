#!/usr/bin/env node
/**
 * AgenticWorkflow — Headless Workflow Runner & Triggers Daemon (Zero-Dependency)
 *
 * Executes AgenticWorkflow YAML pipelines headlessly (Live or Dry-Run),
 * discovers schedule/webhook triggers, and runs an automatic 5-field cron scheduler.
 *
 * Usage:
 *   node scripts/workflow-runner.mjs --once examples/workflow.yaml --mode dry-run
 *   node scripts/workflow-runner.mjs --once wf.yaml --mode live --var ticket_id=42 --runtime claude-code
 *   node scripts/workflow-runner.mjs --daemon --dir .agenticWorkflows --mode live
 *   node scripts/workflow-runner.mjs --list-triggers [--dir <path>]
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseYaml } from './install-workflow.mjs';
import { getHerdrStatus, runStepInHc } from './herdr-bridge.mjs';
import { SPEC_VERSION } from './spec-version.mjs';
import {
  substituteVars,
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
  executeWorkflowGraph,
  stripAnsi,
  formatMinuteBucket,
  matchesCron,
  globToRegExp,
  parseGitLogCommits,
  resolveSubworkflowCandidates,
  resolveStepProviderId,
  buildProviderInvocation,
  DEFAULT_STEP_TIMEOUT_SEC,
} from '../core/live-engine.js';

export { matchesCron };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const MAX_SUBWORKFLOW_DEPTH = 6;
const TERMINAL_STATES = new Set(['END', 'ABORT', 'HUMAN_ESCALATION']);

// ---------------------------------------------------------------------------
// Trigger & Workflow Discovery
// ---------------------------------------------------------------------------

export function normalizeWebhookPath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return '';
  let p = rawPath.trim();
  if (!p) return '';
  if (!p.startsWith('/')) p = `/${p}`;
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p;
}

function collectYamlFilesFromTarget(targetPath, seenFiles) {
  const abs = path.resolve(targetPath);
  if (!fs.existsSync(abs)) return;

  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    return;
  }

  if (stat.isFile()) {
    if (/\.ya?ml$/i.test(abs)) seenFiles.add(abs);
    return;
  }

  if (!stat.isDirectory()) return;

  let entries = [];
  try {
    entries = fs.readdirSync(abs, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(abs, entry.name);
    if (entry.isFile() && /\.ya?ml$/i.test(entry.name)) {
      seenFiles.add(full);
    }
  }

  // Also check conventional subdirectories if a project root directory was supplied
  for (const sub of ['.agenticWorkflows', 'local-workflows']) {
    const subDir = path.join(abs, sub);
    if (subDir !== abs && fs.existsSync(subDir)) {
      try {
        if (fs.statSync(subDir).isDirectory()) {
          for (const entry of fs.readdirSync(subDir, { withFileTypes: true })) {
            if (entry.isFile() && /\.ya?ml$/i.test(entry.name)) {
              seenFiles.add(path.join(subDir, entry.name));
            }
          }
        }
      } catch {
        // ignore unreadable subdirectory
      }
    }
  }
}

/**
 * Scan `.agenticWorkflows/`, `local-workflows/`, and optional explicit paths for
 * AgenticWorkflow YAML files, extracting `schedule` and `webhook` triggers.
 */
export function discoverTriggerableWorkflows(dirs = null) {
  const targets = [];
  if (dirs === null || dirs === undefined || (Array.isArray(dirs) && dirs.length === 0)) {
    const cwd = process.cwd();
    targets.push(path.join(cwd, '.agenticWorkflows'));
    targets.push(path.join(cwd, 'local-workflows'));
    if (path.resolve(cwd) !== REPO_ROOT) {
      targets.push(path.join(REPO_ROOT, '.agenticWorkflows'));
      targets.push(path.join(REPO_ROOT, 'local-workflows'));
    }
  } else if (typeof dirs === 'string') {
    targets.push(dirs);
  } else if (Array.isArray(dirs)) {
    targets.push(...dirs.filter(Boolean));
  }

  const seenFiles = new Set();
  for (const target of targets) {
    collectYamlFilesFromTarget(target, seenFiles);
  }

  const workflows = [];
  const schedules = [];
  const webhooks = [];

  for (const filePath of Array.from(seenFiles).sort()) {
    let raw;
    let doc;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
      doc = parseYaml(raw);
    } catch {
      continue;
    }
    if (!doc || typeof doc !== 'object' || !Array.isArray(doc.steps) || doc.steps.length === 0) {
      continue;
    }
    if (doc.kind && doc.kind !== 'AgenticWorkflow') {
      continue;
    }

    const fileStem = path.basename(filePath).replace(/\.v\d+\.\d+\.ya?ml$|\.ya?ml$/i, '');
    const workflowId = String(doc.metadata?.id || fileStem).trim();
    const workflowName = String(doc.metadata?.name || workflowId).trim();
    const wfTriggers = [];

    for (const step of doc.steps) {
      if (!step || !step.id || !step.trigger || typeof step.trigger !== 'object') continue;
      const tType = step.trigger.type;

      if (tType === 'schedule' && step.trigger.cron) {
        const entry = {
          type: 'schedule',
          workflowId,
          workflowName,
          filePath,
          stepId: step.id,
          stepName: step.name || step.id,
          cron: String(step.trigger.cron).trim(),
          timezone: step.trigger.timezone ? String(step.trigger.timezone).trim() : null,
        };
        schedules.push(entry);
        wfTriggers.push(entry);
      } else if (tType === 'webhook') {
        const normPath = normalizeWebhookPath(step.trigger.path || `/api/webhooks/${workflowId}`);
        const entry = {
          type: 'webhook',
          workflowId,
          workflowName,
          filePath,
          stepId: step.id,
          stepName: step.name || step.id,
          path: normPath,
          event: step.trigger.event ? String(step.trigger.event).trim() : null,
        };
        webhooks.push(entry);
        wfTriggers.push(entry);
      }
    }

    workflows.push({
      id: workflowId,
      name: workflowName,
      filePath,
      doc,
      triggers: wfTriggers,
    });
  }

  return { workflows, schedules, webhooks };
}

// ---------------------------------------------------------------------------
// Runtime Profile & Provider CLI Resolution
// ---------------------------------------------------------------------------

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function findCliOnPath(names) {
  const home = os.homedir();
  const extraDirs = [
    path.join(home, '.local/agy/bin'),
    path.join(home, '.local/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.npm-global/bin'),
  ];
  const pathDirs = [...(process.env.PATH || '').split(path.delimiter), ...extraDirs].filter(Boolean);
  for (const name of names) {
    for (const dir of pathDirs) {
      const full = path.join(dir, name);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
      } catch {
        // ignore
      }
    }
  }
  return null;
}

function loadRuntimeCatalog(cwd) {
  const reg = readJsonSafe(path.join(REPO_ROOT, 'spec', 'runtime-profiles.json')) || {};
  const regRuntimes = reg.runtimes || {};
  const envProfile =
    readJsonSafe(path.join(cwd || process.cwd(), 'env-profile.json')) ||
    readJsonSafe(path.join(REPO_ROOT, 'env-profile.json')) ||
    {};

  const merged = {};
  const allIds = [...new Set([...Object.keys(regRuntimes), ...Object.keys(envProfile.runtimes || {})])];
  for (const id of allIds) {
    const base = regRuntimes[id] || {};
    const ov = envProfile.runtimes?.[id] || {};
    const binary = ov.resolvedPath || ov.binary || null;
    merged[id] = {
      ...base,
      ...ov,
      id,
      binary,
      detected: Boolean(ov.detected || binary),
      models: Array.isArray(ov.models) && ov.models.length > 0 ? ov.models : Array.isArray(base.models) ? base.models : [],
      efforts: Array.isArray(ov.efforts) && ov.efforts.length > 0 ? ov.efforts : Array.isArray(base.efforts) ? base.efforts : [],
    };
  }

  return {
    defaultRuntime: envProfile.defaultRuntime || null,
    runtimes: merged,
  };
}

const RUNTIME_BINARY_CANDIDATES = {
  'claude-code': ['claude'],
  codex: ['codex'],
  antigravity: ['agy'],
  opencode: ['opencode'],
  kiro: ['kiro-cli', 'kiro'],
  hermes: ['hermes'],
  openbot: ['openbot'],
  grokbot: ['grokbot', 'grok'],
  gemini: ['gemini'],
  pi: ['pi'],
};

function resolveProviderRuntime(runtimeId, step, catalog) {
  const runtimes = catalog.runtimes || {};
  const defaultFallback =
    runtimeId && runtimeId !== 'portable'
      ? runtimeId
      : catalog.defaultRuntime && catalog.defaultRuntime !== 'portable'
      ? catalog.defaultRuntime
      : null;

  const stepProv = resolveStepProviderId(step, defaultFallback, Object.values(runtimes));
  if (stepProv.explicit) {
    const selectedId = stepProv.resolvedId;
    const profile = runtimes[selectedId] || { id: selectedId, efforts: [] };
    const binary =
      profile.binary ||
      findCliOnPath(RUNTIME_BINARY_CANDIDATES[selectedId] || [selectedId]);
    return {
      runtimeId: selectedId,
      profile,
      binary,
      explicit: true,
      requested: stepProv.requested,
    };
  }

  let selectedId = defaultFallback;
  if (!selectedId) {
    const detected = Object.values(runtimes).find((rt) => rt.id !== 'portable' && rt.detected && rt.binary);
    if (detected) selectedId = detected.id;
  }

  let profile = (selectedId && runtimes[selectedId]) || runtimes.portable || { id: selectedId || 'portable', efforts: [] };
  let binary = profile.binary || null;

  if (!binary && selectedId && RUNTIME_BINARY_CANDIDATES[selectedId]) {
    binary = findCliOnPath(RUNTIME_BINARY_CANDIDATES[selectedId]);
  }

  if (!binary) {
    for (const [rtId, bins] of Object.entries(RUNTIME_BINARY_CANDIDATES)) {
      const found = findCliOnPath(bins);
      if (found) {
        selectedId = rtId;
        profile = runtimes[rtId] || { id: rtId, efforts: [] };
        binary = found;
        break;
      }
    }
  }

  return {
    runtimeId: selectedId || 'portable',
    profile,
    binary,
    explicit: false,
    requested: stepProv.requested || selectedId || '',
  };
}

// ---------------------------------------------------------------------------
// Async Process Helper
// ---------------------------------------------------------------------------

function spawnAsync(
  command,
  args,
  {
    cwd,
    shell = false,
    timeoutMs = 180000,
    env = process.env,
    signal = null,
    onStdoutLine = null,
    onStderrLine = null,
  } = {}
) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        aborted: true,
        error: 'Aborted by user',
      });
      return;
    }
    let stdout = '';
    let stderr = '';
    let stdoutLineBuf = '';
    let stderrLineBuf = '';
    let settled = false;
    let timedOut = false;
    let aborted = false;

    const emitLines = (chunkText, isStderr) => {
      const cb = isStderr ? onStderrLine : onStdoutLine;
      if (typeof cb !== 'function') return;
      const combined = (isStderr ? stderrLineBuf : stdoutLineBuf) + chunkText;
      const parts = combined.split(/\r?\n/);
      const tail = parts.pop() || '';
      if (isStderr) stderrLineBuf = tail;
      else stdoutLineBuf = tail;
      for (const raw of parts) {
        const clean = stripAnsi(raw).trimEnd();
        if (clean.trim()) {
          try {
            cb(clean);
          } catch {
            // ignore logger error
          }
        }
      }
    };

    const flushLineBuffers = () => {
      if (typeof onStdoutLine === 'function' && stdoutLineBuf) {
        const clean = stripAnsi(stdoutLineBuf).trimEnd();
        stdoutLineBuf = '';
        if (clean.trim()) {
          try {
            onStdoutLine(clean);
          } catch {}
        }
      }
      if (typeof onStderrLine === 'function' && stderrLineBuf) {
        const clean = stripAnsi(stderrLineBuf).trimEnd();
        stderrLineBuf = '';
        if (clean.trim()) {
          try {
            onStderrLine(clean);
          } catch {}
        }
      }
    };

    const child = spawn(command, args, {
      cwd,
      shell,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const killChild = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (!settled) {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      }, 3000);
    };

    const onAbort = () => {
      aborted = true;
      killChild();
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killChild();
          }, timeoutMs)
        : null;

    child.stdout?.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      if (stdout.length < 256 * 1024) stdout += text;
      emitLines(text, false);
    });
    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      if (stderr.length < 256 * 1024) stderr += text;
      emitLines(text, true);
    });

    const finish = (code, error = null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      flushLineBuffers();
      resolve({
        exitCode: code,
        stdout,
        stderr,
        timedOut,
        aborted,
        error: aborted ? 'Aborted by user' : error,
      });
    };

    child.on('error', (err) => finish(null, err.message));
    child.on('close', (code) => finish(code, timedOut ? `Timed out after ${Math.round(timeoutMs / 1000)}s` : null));
  });
}

async function executeAgentPrompt({
  step,
  workflowId,
  cwd,
  prompt,
  runtimeId,
  catalog,
  useHerdr = false,
  timeoutSec,
  signal = null,
  onLog,
}) {
  const resolved = resolveProviderRuntime(runtimeId, step, catalog);
  if (!resolved.binary) {
    return {
      ok: false,
      backend: 'none',
      stdout: '',
      stderr: '',
      error: resolved.explicit
        ? `Step "${step?.id || 'step'}" requires provider "${resolved.requested || resolved.runtimeId}", whose CLI binary was not found on this host.`
        : `No provider CLI binary detected for runtime "${resolved.runtimeId}".`,
    };
  }

  if (useHerdr === true) {
    const hStatus = getHerdrStatus();
    if (hStatus.hc?.running) {
      return runStepInHc({
        step,
        workflowId,
        cwd,
        prompt,
        runtimeId: resolved.runtimeId,
        binary: resolved.binary,
        profile: resolved.profile,
        timeoutSec,
        onLog,
      });
    }
  }

  const { argv, kind, model, effort, agent } = buildProviderInvocation(
    resolved.runtimeId,
    resolved.binary,
    step,
    prompt,
    resolved.profile,
    { headlessDirect: true }
  );

  onLog(
    `[CLI] Running ${kind} (${argv[0]}${agent ? ` · --agent ${agent}` : ''}${model ? ` · ${model}` : ''}${effort ? ` · ${effort}` : ''}) cwd=${cwd} timeout=${timeoutSec}s`,
    'cmd'
  );
  const res = await spawnAsync(argv[0], argv.slice(1), {
    cwd,
    shell: false,
    timeoutMs: timeoutSec * 1000,
    signal,
    onStdoutLine: (line) => onLog(line, 'info'),
    onStderrLine: (line) => onLog(line, 'error'),
  });

  const ok = res.exitCode === 0 && !res.timedOut && !res.error;
  const detail = stripAnsi(res.stderr || res.stdout || '').trim().slice(-800);
  const errorMsg = ok
    ? null
    : res.error || (detail ? `CLI exited with code ${res.exitCode}: ${detail}` : `CLI exited with code ${res.exitCode}`);
  if (ok) {
    onLog(`[CLI] ${kind} completed (exit 0)`, 'ok');
  }
  return {
    ok,
    backend: 'cli',
    exitCode: res.exitCode,
    stdout: res.stdout,
    stderr: res.stderr,
    error: errorMsg,
  };
}

// ---------------------------------------------------------------------------
// Headless Workflow Execution Engine
// ---------------------------------------------------------------------------

function normalizeArray(val) {
  if (!val) return [];
  return Array.isArray(val) ? val : [val];
}

/**
 * Zero-dependency wildcard glob matcher for a directory using `fs.readdirSync`.
 * Returns sorted full paths matching `pattern` inside `dir`.
 */
export async function listMatches(dir, pattern) {
  try {
    if (!dir || !fs.existsSync(dir)) return [];
    const re = globToRegExp(pattern);
    return fs
      .readdirSync(dir)
      .filter((f) => re.test(f))
      .sort()
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

async function getGitHeadSha(cwd) {
  try {
    const res = await spawnAsync('git', ['rev-parse', 'HEAD'], {
      cwd,
      shell: false,
      timeoutMs: 10000,
    });
    if (res.exitCode === 0 && !res.error && !res.timedOut) {
      const sha = res.stdout.trim();
      return sha || null;
    }
    return null;
  } catch {
    return null;
  }
}

async function getGitCommitsSince(cwd, beforeSha) {
  if (!beforeSha) return [];
  try {
    const res = await spawnAsync('git', ['log', '--format=%H%x09%s', `${beforeSha}..HEAD`], {
      cwd,
      shell: false,
      timeoutMs: 10000,
    });
    if (res.exitCode !== 0 || res.error || res.timedOut) return [];
    return parseGitLogCommits(res.stdout);
  } catch {
    return [];
  }
}

function createReadFileAsync() {
  return async (absPath) => {
    try {
      if (!absPath || !fs.existsSync(absPath)) return null;
      const st = fs.statSync(absPath);
      if (!st.isFile()) return null;
      return fs.readFileSync(absPath, 'utf8');
    } catch {
      return null;
    }
  };
}

function resolveSubWorkflowPath(usesValue, { baseDir, cwd }) {
  const candidates = resolveSubworkflowCandidates(usesValue, { baseDir, cwd, repoRoot: REPO_ROOT });
  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
    } catch {
      // ignore
    }
  }
  return null;
}

/**
 * Execute an AgenticWorkflow YAML file or parsed document headlessly.
 */
export async function executeWorkflowHeadless(
  workflowPathOrDoc,
  {
    mode = 'dry-run',
    variables = {},
    payload = {},
    runtimeId = null,
    cwd = null,
    onEvent = null,
    useHerdr = false,
    depth = 0,
    runId: providedRunId = null,
    startStepId = null,
    initialCompletedSteps = null,
    initialRetryCounts = null,
    initialStepRunCounts = null,
    signal = null,
    onHumanGate = null,
    maxSteps = 200,
  } = {}
) {
  const effectiveMode = mode === 'live' ? 'live' : 'dry-run';
  const runId = providedRunId || `run_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const startedAt = Date.now();
  const events = [];
  let seq = 0;

  let doc = null;
  let sourcePath = null;
  let baseDir = cwd ? path.resolve(cwd) : process.cwd();

  if (typeof workflowPathOrDoc === 'string') {
    sourcePath = path.resolve(workflowPathOrDoc);
    if (!fs.existsSync(sourcePath)) {
      return {
        ok: false,
        runId,
        workflowId: '',
        status: 'failed',
        terminal: 'ABORT',
        error: `Workflow file not found: ${sourcePath}`,
        events,
      };
    }
    baseDir = path.dirname(sourcePath);
    doc = parseYaml(fs.readFileSync(sourcePath, 'utf8'));
  } else if (workflowPathOrDoc && typeof workflowPathOrDoc === 'object') {
    doc = workflowPathOrDoc;
  }

  if (!doc || !Array.isArray(doc.steps) || doc.steps.length === 0) {
    return {
      ok: false,
      runId,
      workflowId: doc?.metadata?.id || '',
      status: 'failed',
      terminal: 'ABORT',
      error: 'Invalid workflow document: missing steps.',
      events,
    };
  }

  const workflowId = String(doc.metadata?.id || (sourcePath ? path.basename(sourcePath, path.extname(sourcePath)) : 'workflow'));

  const emit = (type, { stepId, payload: evPayload = {} } = {}) => {
    const envelope = {
      protocolVersion: SPEC_VERSION,
      runId,
      seq: ++seq,
      timestamp: new Date().toISOString(),
      workflowId,
      ...(stepId ? { stepId } : {}),
      type,
      payload: evPayload,
    };
    events.push(envelope);
    if (typeof onEvent === 'function') {
      try {
        onEvent(envelope);
      } catch {
        // do not let listener error crash runner
      }
    }
    return envelope;
  };

  if (depth > MAX_SUBWORKFLOW_DEPTH) {
    const errMsg = `Maximum sub-workflow recursion depth (${MAX_SUBWORKFLOW_DEPTH}) exceeded`;
    emit('run.failed', { payload: { mode: effectiveMode, message: errMsg, terminal: 'ABORT' } });
    return {
      ok: false,
      runId,
      workflowId,
      status: 'failed',
      terminal: 'ABORT',
      error: errMsg,
      events,
    };
  }

  // Resolve working directory
  let workingDir = cwd ? path.resolve(cwd) : process.cwd();
  if (!cwd && doc.workspace?.dir) {
    const rawDir = String(doc.workspace.dir).trim();
    if (rawDir) {
      workingDir = path.isAbsolute(rawDir) ? rawDir : path.resolve(baseDir, rawDir);
    }
  }

  // Merge variables & payload convenience defaults
  const varValues = { ...(variables && typeof variables === 'object' ? variables : {}) };
  if (payload && typeof payload === 'object' && Array.isArray(doc.workspace?.variables)) {
    for (const vName of doc.workspace.variables) {
      if (varValues[vName] === undefined && payload[vName] !== undefined) {
        varValues[vName] = String(payload[vName]);
      }
    }
  }

  const rawArtifactRoot = doc.workspace?.artifactRoot || '.wf/artifacts/${{ run.id }}';
  const baseExtraCtx = {
    run: { id: runId },
    workspace: { dir: workingDir, artifactRoot: rawArtifactRoot },
    trigger: { payload: payload && typeof payload === 'object' ? payload : {} },
    steps: {},
    listMatches,
    listCommits: async (producerId) => {
      if (producerId && Array.isArray(baseExtraCtx.steps[producerId]?.commits)) {
        return baseExtraCtx.steps[producerId].commits;
      }
      return [];
    },
  };
  baseExtraCtx.workspace.artifactRoot = substituteVars(rawArtifactRoot, varValues, baseExtraCtx);

  const catalog = loadRuntimeCatalog(workingDir);
  const readFileAsync = createReadFileAsync();
  const stepMap = new Map(doc.steps.map((s) => [s.id, s]));

  // Entry step selection
  let entryStep = startStepId ? stepMap.get(startStepId) : null;
  if (!entryStep) {
    entryStep =
      doc.steps.find((s) => ['manual', 'schedule', 'webhook'].includes(s.trigger?.type)) ||
      doc.steps[0];
  }

  emit('run.started', {
    payload: {
      mode: effectiveMode,
      workflowName: doc.metadata?.name || workflowId,
      entryStep: entryStep.id,
      depth,
    },
  });

  const stepAttempts = new Map();
  const stepHistory = [];
  let pausedWaitingHuman = null;
  let emittedExhausted = false;

  async function executeSingleStep(step, retryState = null) {
    const nextCount = (stepAttempts.get(step.id) || 0) + 1;
    stepAttempts.set(step.id, nextCount);

    const effectiveStep = retryState?.escalatedExecutor
      ? { ...step, executor: retryState.escalatedExecutor }
      : step;

    const stepStart = Date.now();
    const timeoutSec = Math.max(1, Number(effectiveStep.executor?.budget?.timeoutSec) || DEFAULT_STEP_TIMEOUT_SEC);

    emit('step.started', {
      stepId: step.id,
      payload: {
        mode: effectiveMode,
        agent: effectiveStep.executor?.agent || (effectiveStep.uses ? `uses:${effectiveStep.uses}` : 'orchestrator'),
        model: effectiveStep.executor?.model || 'orchestrator',
        effort: effectiveStep.executor?.effort || 'medium',
        attempt: nextCount,
      },
    });

    const logStep = (message, level = 'info') => {
      emit('step.log', { stepId: step.id, payload: { level, message } });
    };

    const beforeSha = await getGitHeadSha(workingDir);
    let stepExecutionOk = true;
    let stepFailureReason = '';

    // 1. Reusable sub-workflow (`uses` / `with`)
    if (effectiveStep.uses) {
      const resolvedUses = substituteVars(effectiveStep.uses, varValues, baseExtraCtx);
      const subPath = resolveSubWorkflowPath(resolvedUses, { baseDir, cwd: workingDir });
      if (!subPath) {
        stepExecutionOk = false;
        stepFailureReason = `Sub-workflow not found: ${resolvedUses}`;
        logStep(stepFailureReason, 'error');
      } else {
        const subVars = { ...varValues };
        if (effectiveStep.with && typeof effectiveStep.with === 'object') {
          for (const [k, v] of Object.entries(effectiveStep.with)) {
            subVars[k] = substituteVars(String(v), varValues, baseExtraCtx);
          }
        }
        logStep(`Invoking sub-workflow "${resolvedUses}" (${subPath}) at depth ${depth + 1}`);
        const subRes = await executeWorkflowHeadless(subPath, {
          mode: effectiveMode,
          variables: subVars,
          payload,
          runtimeId,
          cwd: workingDir,
          onEvent,
          useHerdr,
          depth: depth + 1,
          signal,
          onHumanGate,
          maxSteps,
        });
        if (!subRes.ok) {
          stepExecutionOk = false;
          stepFailureReason = subRes.error || `Sub-workflow "${resolvedUses}" ended with ${subRes.status}`;
        }
      }
    } else if (effectiveStep.execution?.mode === 'for_each') {
      // 2. Parallel fan-out (`for_each` with `max_concurrency` & `dependency_field`)
      const maxConcurrency = Math.max(1, Number(effectiveStep.execution.max_concurrency) || 3);
      let items = [];
      try {
        items = await parseForEachItems(effectiveStep, doc, workingDir, varValues, readFileAsync, baseExtraCtx);
      } catch (err) {
        logStep(`for_each item parsing error: ${err.message}`, 'warn');
      }

      if (!Array.isArray(items) || items.length === 0) {
        if (effectiveMode === 'dry-run') {
          logStep(`[Dry-run] for_each source "${effectiveStep.execution.items || ''}" has no items on disk yet; simulating fan-out (max_concurrency=${maxConcurrency}).`);
        } else {
          logStep(`for_each source "${effectiveStep.execution.items || ''}" yielded 0 items.`, 'warn');
        }
      } else {
        logStep(`for_each fan-out: ${items.length} item(s), max_concurrency=${maxConcurrency}${effectiveStep.execution.dependency_field ? `, dependency_field=${effectiveStep.execution.dependency_field}` : ''}`);
        const fanRes = await runWithConcurrencyAndDeps(items, {
          maxConcurrency,
          runItem: async (item, index) => {
            const itemPrompt = buildStepPrompt(effectiveStep, doc, varValues, {
              cwd: workingDir,
              retryContext: retryState?.retryContext || null,
              injectedFiles: retryState?.injectedFiles || [],
              extraCtx: baseExtraCtx,
              forEachItem: {
                ...(item && typeof item === 'object' ? item : { label: String(item), raw: item }),
                index,
                total: items.length,
              },
            });
            if (effectiveMode === 'dry-run') {
              logStep(`[Dry-run] Item ${index + 1}/${items.length} (${item.label || item.id}) simulated.`);
              return { ok: true, item };
            }
            const execRes = await executeAgentPrompt({
              step: effectiveStep,
              workflowId,
              cwd: workingDir,
              prompt: itemPrompt,
              runtimeId,
              catalog,
              useHerdr,
              timeoutSec,
              signal,
              onLog: (m, lvl) => logStep(`[item:${item.id}] ${m}`, lvl || 'info'),
            });
            return { ok: execRes.ok, item, error: execRes.error, stdout: execRes.stdout };
          },
        });
        if (!fanRes.allPassed) {
          stepExecutionOk = false;
          const failedLabels = (fanRes.failedItems || []).map((f) => f?.item?.id || f?.id || 'item').join(', ');
          stepFailureReason = `for_each failed for item(s): ${failedLabels}`;
          logStep(stepFailureReason, 'error');
        }
      }
    } else {
      // 3. Single step execution
      const prompt = buildStepPrompt(effectiveStep, doc, varValues, {
        cwd: workingDir,
        retryContext: retryState?.retryContext || null,
        injectedFiles: retryState?.injectedFiles || [],
        extraCtx: baseExtraCtx,
      });

      if (effectiveMode === 'dry-run') {
        const artifactCheck = await checkStepArtifacts(effectiveStep, workingDir, varValues, readFileAsync, baseExtraCtx);
        logStep(
          `[Dry-run] Simulated step "${effectiveStep.name || effectiveStep.id}" (inputs present=${artifactCheck.presentInputs.length}, missing=${artifactCheck.missingInputs.length})`
        );
      } else {
        const execRes = await executeAgentPrompt({
          step: effectiveStep,
          workflowId,
          cwd: workingDir,
          prompt,
          runtimeId,
          catalog,
          useHerdr,
          timeoutSec,
          signal,
          onLog: (m, lvl) => logStep(m, lvl || 'info'),
        });
        if (!execRes.ok) {
          stepExecutionOk = false;
          stepFailureReason = execRes.error || 'Agent execution failed';
          logStep(stepFailureReason, 'error');
        }
      }
    }

    if (signal?.aborted) {
      return { outcome: 'abort', reason: 'Aborted by user' };
    }

    // 4. Capture git commits (if in a git repo) & load step outputs into context
    const stepCommits = beforeSha ? await getGitCommitsSince(workingDir, beforeSha) : [];
    const outCtx = await loadStepOutputsContext(effectiveStep, workingDir, varValues, readFileAsync, baseExtraCtx);
    const mergedOutputs = { ...(outCtx?.byName || {}), ...(outCtx?.byStem || {}) };
    baseExtraCtx.steps[step.id] = { outputs: mergedOutputs, commits: stepCommits };

    // 5. Verification gates
    const verificationCtx = {};
    let lastHumanDecision = {};
    let humanComment = '';
    let waitingHuman = null;

    const gates = normalizeArray(effectiveStep.verification);
    if (stepExecutionOk) {
      for (const gate of gates) {
        if (!gate || !gate.type) continue;
        const gateId = gate.id || `${step.id}_${gate.type}`;

        if (gate.type === 'deterministic') {
          const cmd = substituteVars(gate.command || '', varValues, baseExtraCtx);
          const expected = gate.expectExitCode !== undefined && gate.expectExitCode !== null ? Number(gate.expectExitCode) : 0;

          if (effectiveMode === 'dry-run') {
            logStep(`[Dry-run] Deterministic gate "${gateId}" simulated: $ ${cmd} (expect exit ${expected})`);
            verificationCtx[gateId] = { exitCode: expected, outcome: 'pass', stdout: '', stderr: '' };
            emit('gate.checked', {
              stepId: step.id,
              payload: { gateId, gateType: 'deterministic', ok: true, exitCode: expected },
            });
          } else {
            logStep(`Running deterministic gate "${gateId}": $ ${cmd}`, 'cmd');
            const cmdTimeout = Math.min(timeoutSec, DEFAULT_STEP_TIMEOUT_SEC) * 1000;
            const res = await spawnAsync(cmd, [], {
              cwd: workingDir,
              shell: true,
              timeoutMs: cmdTimeout,
              signal,
              onStdoutLine: (line) => logStep(line, 'info'),
              onStderrLine: (line) => logStep(line, 'error'),
            });
            if (signal?.aborted || res.aborted) {
              return { outcome: 'abort', reason: 'Aborted by user' };
            }
            const ok = !res.timedOut && res.exitCode === expected;
            verificationCtx[gateId] = {
              exitCode: res.exitCode,
              outcome: ok ? 'pass' : 'fail',
              stdout: (res.stdout || '').slice(0, 4000),
              stderr: (res.stderr || '').slice(0, 4000),
            };
            emit('gate.checked', {
              stepId: step.id,
              payload: { gateId, gateType: 'deterministic', ok, exitCode: res.exitCode },
            });
            if (!ok) {
              stepExecutionOk = false;
              stepFailureReason = `Deterministic gate "${gateId}" failed (exit ${res.exitCode}, expected ${expected})`;
              logStep(stepFailureReason, 'error');
              break;
            }
          }
        } else if (gate.type === 'judge') {
          const evalCtx = {
            outputs: mergedOutputs,
            steps: baseExtraCtx.steps,
            verification: verificationCtx,
            vars: varValues,
            decision: lastHumanDecision,
            trigger: baseExtraCtx.trigger,
          };

          let ok = true;
          let reason = '';

          const hasRealOutputs = Object.keys(mergedOutputs).length > 0;
          if (effectiveMode === 'dry-run' && !hasRealOutputs) {
            logStep(`[Dry-run] Judge gate "${gateId}" simulated PASS (${gate.rule || gate.rubric || 'criteria'})`);
            ok = true;
            reason = 'simulated in dry-run';
          } else {
            let exprResult = null;
            if (gate.rule) {
              exprResult = await evaluateCondition(gate.rule, evalCtx);
            }
            if (exprResult !== null && exprResult !== undefined) {
              ok = Boolean(exprResult);
              reason = ok ? `rule matched: ${gate.rule}` : `rule evaluated false: ${gate.rule}`;
              logStep(`Judge gate "${gateId}" rule check → ${ok ? 'PASS' : 'FAIL'} (${gate.rule})`, ok ? 'ok' : 'warn');
            } else if (gate.rubric || gate.rule) {
              if (effectiveMode === 'dry-run') {
                ok = true;
                reason = 'rubric/natural-language rule simulated in dry-run';
              } else {
                const outputsSummary = Object.entries(outCtx?.byName || {})
                  .map(([k, v]) => `### ${k}\n${typeof v === 'string' ? v.slice(0, 2000) : JSON.stringify(v, null, 2).slice(0, 2000)}`)
                  .join('\n\n');
                const judgePrompt = buildJudgePrompt(gate, effectiveStep, workingDir, varValues, outputsSummary);
                const judgeStep = {
                  ...effectiveStep,
                  id: `${step.id}_judge`,
                  name: `Judge: ${gateId}`,
                };
                const judgeRun = await executeAgentPrompt({
                  step: judgeStep,
                  workflowId,
                  cwd: workingDir,
                  prompt: judgePrompt,
                  runtimeId,
                  catalog,
                  useHerdr,
                  timeoutSec: Math.min(timeoutSec, 180),
                  signal,
                  onLog: (m, lvl) => logStep(`[judge:${gateId}] ${m}`, lvl || 'info'),
                });
                if (!judgeRun.ok) {
                  ok = false;
                  reason = judgeRun.error || 'Judge execution failed';
                } else {
                  const parsed = parseJudgeVerdict(judgeRun.stdout || '');
                  ok = parsed?.passed === true || parsed?.verdict === 'PASS';
                  reason = parsed?.reason || '';
                }
              }
            }
          }

          verificationCtx[gateId] = { outcome: ok ? 'pass' : 'fail', reason };
          emit('gate.checked', {
            stepId: step.id,
            payload: { gateId, gateType: 'judge', ok, message: reason },
          });
          if (!ok) {
            stepExecutionOk = false;
            stepFailureReason = `Judge gate "${gateId}" failed${reason ? `: ${reason}` : ''}`;
            break;
          }
        } else if (gate.type === 'human') {
          const message = substituteVars(gate.message || 'Approve this step output?', varValues, baseExtraCtx);
          emit('gate.waiting_human', {
            stepId: step.id,
            payload: { gateId, gateType: 'human', message },
          });

          if (typeof onHumanGate === 'function') {
            const evalCtx = {
              outputs: mergedOutputs,
              steps: baseExtraCtx.steps,
              verification: verificationCtx,
              vars: varValues,
              trigger: baseExtraCtx.trigger,
            };
            const res = await onHumanGate({ runId, workflowId, step: effectiveStep, gate, ctx: evalCtx });
            if (signal?.aborted || res?.decision === 'abort' || res?.outcome === 'abort') {
              return { outcome: 'abort', reason: 'Aborted by user' };
            }
            const decName = res?.decision || 'approve';
            const decDef = gate.decisions?.[decName];
            const outcome = decDef?.outcome || (decName === 'reject' ? 'fail' : 'pass');
            const input = { ...(res?.input || {}), ...(res?.comment ? { comment: res.comment } : {}) };
            humanComment = String(res?.comment || input.comment || '');
            lastHumanDecision = { decision: decName, outcome, input };

            verificationCtx[gateId] = { outcome, decision: decName, input };
            emit('gate.human_resolved', {
              stepId: step.id,
              payload: { gateId, gateType: 'human', decision: outcome === 'fail' ? 'reject' : 'approve', comment: humanComment },
            });

            if (outcome === 'fail') {
              stepExecutionOk = false;
              stepFailureReason = humanComment ? `Human rejected: ${humanComment}` : `Human gate "${gateId}" rejected`;
              break;
            }
          } else if (effectiveMode === 'dry-run') {
            logStep(`[Dry-run] Human gate "${gateId}" auto-approved: "${message}"`);
            verificationCtx[gateId] = { outcome: 'pass', decision: 'approve', input: { comment: 'dry-run auto-approve' } };
            emit('gate.human_resolved', {
              stepId: step.id,
              payload: { gateId, gateType: 'human', decision: 'approve', comment: 'auto-approved in headless dry-run' },
            });
          } else {
            waitingHuman = { stepId: step.id, gateId, message };
            logStep(`Paused at human gate "${gateId}": ${message}`, 'warn');
            break;
          }
        }
      }
    }

    const durationMs = Date.now() - stepStart;

    if (waitingHuman) {
      pausedWaitingHuman = waitingHuman;
      stepHistory.push({ stepId: step.id, status: 'waiting_human', durationMs, waitingHuman });
      return {
        outcome: 'abort',
        reason: 'waiting_human',
        verificationResults: verificationCtx,
        humanComment,
        outCtx,
      };
    }

    const evalCtx = {
      outputs: mergedOutputs,
      steps: baseExtraCtx.steps,
      verification: verificationCtx,
      vars: varValues,
      decision: lastHumanDecision,
      trigger: baseExtraCtx.trigger,
    };

    if (stepExecutionOk) {
      emit('step.passed', { stepId: step.id, payload: { mode: effectiveMode, durationMs } });
      stepHistory.push({ stepId: step.id, status: 'passed', durationMs });
      return {
        outcome: 'passed',
        evalCtx,
        verificationResults: verificationCtx,
        humanComment,
        outCtx,
      };
    }

    emit('step.failed', {
      stepId: step.id,
      payload: { mode: effectiveMode, durationMs, message: stepFailureReason },
    });
    stepHistory.push({ stepId: step.id, status: 'failed', durationMs, reason: stepFailureReason });
    return {
      outcome: 'failed',
      evalCtx,
      reason: stepFailureReason,
      verificationResults: verificationCtx,
      humanComment,
      outCtx,
    };
  }

  // Preload outputs of preserved upstream/sibling completed steps so downstream `when:` expressions work
  const normalizedInitialCompleted = [];
  if (initialCompletedSteps && typeof initialCompletedSteps[Symbol.iterator] === 'function') {
    for (const id of initialCompletedSteps) {
      if (typeof id === 'string' && stepMap.has(id) && id !== entryStep.id) {
        normalizedInitialCompleted.push(id);
        const prevStep = stepMap.get(id);
        if (prevStep) {
          try {
            const prevOut = await loadStepOutputsContext(prevStep, workingDir, varValues, readFileAsync, baseExtraCtx);
            baseExtraCtx.steps[id] = {
              outputs: { ...(prevOut?.byName || {}), ...(prevOut?.byStem || {}) },
              commits: [],
            };
          } catch {
            // ignore optional preload error
          }
        }
      }
    }
  }

  let graphResult;
  try {
    graphResult = await executeWorkflowGraph(doc, {
      startStepId: entryStep.id,
      initialCompletedSteps: normalizedInitialCompleted.length > 0 ? normalizedInitialCompleted : undefined,
      initialRetryCounts: initialRetryCounts || undefined,
      initialStepRunCounts: initialStepRunCounts || undefined,
      maxTotalExecutions: maxSteps,
      isAborted: () => Boolean(pausedWaitingHuman || signal?.aborted),

      runStep: async (step, { retryContext }) => executeSingleStep(step, retryContext || null),

      onPassSelect: (step, evalCtx) => selectPassEdge(step, evalCtx),
      onFailSelect: (step, evalCtx) => selectFailEdge(step, evalCtx),

      onBoundsExceeded: async ({ step, max }) => {
        emittedExhausted = true;
        emit('loop.exhausted', {
          stepId: step.id,
          payload: {
            attempt: max + 1,
            max,
            terminal: 'ABORT',
            message: `Step "${step.id}" exceeded bounds.max (${max})`,
          },
        });
        return 'abort';
      },

      onFork: (fromStep, targets) => {
        emit('branch.forked', {
          stepId: fromStep.id,
          payload: { from: fromStep.id, targets },
        });
      },

      onJoinReady: (joinStep, joinMode, arrivedParents) => {
        emit('branch.joined', {
          stepId: joinStep.id,
          payload: { join: joinMode, branches: arrivedParents },
        });
      },

      onRetry: async ({ fromStep, failEdge, targetStep, attempt, max, reason, humanComment, verificationResults }) => {
        const runtimeInfo = resolveProviderRuntime(runtimeId, targetStep || fromStep, catalog);
        const escalatedExecutor =
          targetStep && failEdge?.escalate
            ? resolveEscalatedExecutor(targetStep, failEdge, runtimeInfo.profile)
            : null;

        let injected = { lines: [], injectedFiles: [] };
        if (failEdge?.inject) {
          injected = await resolveInjectPayload(failEdge, {
            step: fromStep,
            cwd: workingDir,
            varValues,
            readFile: readFileAsync,
            verificationResults: verificationResults || {},
            humanComment: humanComment || '',
            extraCtx: baseExtraCtx,
          });
        }

        emit('loop.retrying', {
          stepId: fromStep.id,
          payload: {
            from: fromStep.id,
            to: failEdge.goto,
            attempt,
            ...(max ? { max } : {}),
          },
        });

        return {
          retryContext: {
            attempt,
            max,
            fromStep: fromStep.id,
            reason,
            humanComment: humanComment || '',
            inject: injected.lines || [],
          },
          escalatedExecutor,
          injectedFiles: injected.injectedFiles || [],
        };
      },

      onExhausted: async ({ fromStep, failEdge, target, max }) => {
        const exhTarget = target || 'ABORT';
        if (max != null) {
          emittedExhausted = true;
          emit('loop.exhausted', {
            stepId: fromStep.id,
            payload: {
              from: fromStep.id,
              to: failEdge?.goto,
              attempt: max + 1,
              max,
              terminal: TERMINAL_STATES.has(exhTarget) ? exhTarget : undefined,
            },
          });
        }
        if (exhTarget === 'END') return { goto: 'END' };
        if (TERMINAL_STATES.has(exhTarget)) return 'abort';
        if (stepMap.has(exhTarget)) return { goto: exhTarget };
        return 'abort';
      },
    });
  } catch (err) {
    emit('run.failed', { payload: { mode: effectiveMode, message: err.message, terminal: 'ABORT' } });
    return {
      ok: false,
      runId,
      workflowId,
      status: 'failed',
      terminal: 'ABORT',
      error: err.message,
      durationMs: Date.now() - startedAt,
      steps: stepHistory,
      events,
    };
  }

  const durationMs = Date.now() - startedAt;

  if (pausedWaitingHuman) {
    return {
      ok: false,
      runId,
      workflowId,
      status: 'waiting_human',
      waitingHuman: pausedWaitingHuman,
      durationMs,
      steps: stepHistory,
      events,
    };
  }

  if (!emittedExhausted && graphResult.reason && graphResult.reason.startsWith('Max total step executions')) {
    emit('loop.exhausted', {
      payload: {
        attempt: maxSteps + 1,
        max: maxSteps,
        terminal: 'ABORT',
        message: `Workflow maxSteps (${maxSteps}) exceeded`,
      },
    });
  }

  const terminal = graphResult.terminal || (graphResult.ok ? 'END' : 'ABORT');
  const ok = Boolean(graphResult.ok) && terminal === 'END';

  if (ok) {
    emit('run.completed', { payload: { mode: effectiveMode, durationMs, terminal: 'END' } });
  } else if (terminal === 'ABORT') {
    emit('run.aborted', { payload: { mode: effectiveMode, durationMs, terminal: 'ABORT', message: graphResult.reason || '' } });
  } else {
    emit('run.failed', { payload: { mode: effectiveMode, durationMs, terminal, message: graphResult.reason || '' } });
  }

  return {
    ok,
    runId,
    workflowId,
    status: ok ? 'completed' : terminal === 'ABORT' ? 'aborted' : 'failed',
    terminal,
    error: graphResult.reason || null,
    durationMs,
    steps: stepHistory,
    events,
  };
}

// ---------------------------------------------------------------------------
// Automatic Cron Trigger Scheduler
// ---------------------------------------------------------------------------

/**
 * Starts a periodic cron scheduler that ticks every 20s (configurable),
 * deduplicates per `(workflowId, YYYY-MM-DD HH:MM)`, and fires matching
 * `schedule` workflows automatically.
 */
export function startTriggerScheduler({
  dirs = null,
  mode = 'live',
  runtimeId = null,
  cwd = null,
  onEvent = null,
  onRunStart = null,
  tickMs = 20000,
  useHerdr = false,
} = {}) {
  const firedBuckets = new Map(); // dedupKey -> timestampMs
  const history = [];
  let cachedDiscovery = discoverTriggerableWorkflows(dirs);

  const recordRun = (entry) => {
    history.unshift(entry);
    if (history.length > 50) history.length = 50;
  };

  const pruneOldBuckets = (nowMs) => {
    const cutoff = nowMs - 2 * 60 * 60 * 1000;
    for (const [k, ts] of firedBuckets.entries()) {
      if (ts < cutoff) firedBuckets.delete(k);
    }
  };

  const tick = (now = new Date()) => {
    const nowDate = now instanceof Date ? now : new Date(now);
    const nowMs = nowDate.getTime();
    pruneOldBuckets(nowMs);

    cachedDiscovery = discoverTriggerableWorkflows(dirs);
    const launched = [];

    for (const sched of cachedDiscovery.schedules) {
      if (!matchesCron(sched.cron, nowDate, sched.timezone)) continue;

      const bucket = formatMinuteBucket(nowDate, sched.timezone);
      if (!bucket) continue;
      const dedupKey = `${sched.workflowId}|${sched.stepId}|${bucket}`;
      if (firedBuckets.has(dedupKey)) continue;

      firedBuckets.set(dedupKey, nowMs);
      const runId = `sched_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const record = {
        runId,
        workflowId: sched.workflowId,
        workflowName: sched.workflowName,
        stepId: sched.stepId,
        trigger: 'schedule',
        cron: sched.cron,
        timezone: sched.timezone,
        mode,
        startedAt: nowDate.toISOString(),
        finishedAt: null,
        status: 'running',
        ok: null,
        error: null,
      };
      recordRun(record);
      if (typeof onRunStart === 'function') {
        try {
          onRunStart(record);
        } catch {
          // ignore
        }
      }

      const promise = executeWorkflowHeadless(sched.filePath, {
        mode,
        runtimeId,
        cwd,
        onEvent,
        useHerdr,
        runId,
        startStepId: sched.stepId,
        payload: {
          schedule: {
            cron: sched.cron,
            timezone: sched.timezone,
            triggeredAt: nowDate.toISOString(),
          },
        },
      })
        .then((result) => {
          record.finishedAt = new Date().toISOString();
          record.status = result.status;
          record.ok = result.ok;
          record.error = result.error || null;
          record.durationMs = result.durationMs;
          return result;
        })
        .catch((err) => {
          record.finishedAt = new Date().toISOString();
          record.status = 'failed';
          record.ok = false;
          record.error = err.message;
        });

      launched.push({ record, promise });
    }

    return launched;
  };

  const timer = setInterval(() => {
    try {
      tick(new Date());
    } catch {
      // keep scheduler alive
    }
  }, tickMs);

  return {
    stop() {
      clearInterval(timer);
    },
    tick,
    recordRun,
    getSchedules() {
      cachedDiscovery = discoverTriggerableWorkflows(dirs);
      return cachedDiscovery.schedules;
    },
    getWebhooks() {
      cachedDiscovery = discoverTriggerableWorkflows(dirs);
      return cachedDiscovery.webhooks;
    },
    getWorkflows() {
      cachedDiscovery = discoverTriggerableWorkflows(dirs);
      return cachedDiscovery.workflows;
    },
    getHistory() {
      return history.slice();
    },
  };
}

// ---------------------------------------------------------------------------
// CLI Entrypoint
// ---------------------------------------------------------------------------

function parseCliArgs(argv) {
  const opts = {
    once: null,
    daemon: false,
    listTriggers: false,
    dirs: [],
    mode: 'dry-run',
    runtime: null,
    cwd: null,
    vars: {},
    useHerdr: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--once' && argv[i + 1]) opts.once = argv[++i];
    else if (a === '--daemon') opts.daemon = true;
    else if (a === '--list-triggers') opts.listTriggers = true;
    else if (a === '--dir' && argv[i + 1]) opts.dirs.push(argv[++i]);
    else if (a === '--mode' && argv[i + 1]) opts.mode = argv[++i];
    else if (a === '--runtime' && argv[i + 1]) opts.runtime = argv[++i];
    else if (a === '--cwd' && argv[i + 1]) opts.cwd = argv[++i];
    else if (a === '--herdr') opts.useHerdr = true;
    else if (a === '--no-herdr') opts.useHerdr = false;
    else if (a === '--json') opts.json = true;
    else if (a === '--var' && argv[i + 1]) {
      const kv = argv[++i];
      const eq = kv.indexOf('=');
      if (eq !== -1) {
        opts.vars[kv.slice(0, eq)] = kv.slice(eq + 1);
      }
    } else {
      console.error(`Unknown option: ${a}`);
      process.exit(1);
    }
  }
  return opts;
}

function printHelp() {
  console.log(`AgenticWorkflow Headless Runner & Triggers Daemon (v${SPEC_VERSION})

Usage:
  node scripts/workflow-runner.mjs --once <workflow.yaml> [--mode live|dry-run] [--var k=v] [--runtime <id>]
  node scripts/workflow-runner.mjs --daemon [--dir <path>] [--mode live|dry-run] [--runtime <id>]
  node scripts/workflow-runner.mjs --list-triggers [--dir <path>] [--json]

Options:
  --once <path>       Execute a workflow YAML once and exit
  --daemon            Run automatic cron scheduler loop (checks every 20s)
  --list-triggers     Print discovered schedule and webhook triggers
  --dir <path>        Directory or YAML file to scan (may be repeated)
  --mode <mode>       Execution mode: dry-run (default) or live
  --var <k=v>         Set workspace variable (may be repeated)
  --runtime <id>      Provider runtime ID (e.g. claude-code, codex, antigravity)
  --cwd <dir>         Override working directory
  --herdr             Run agent sessions via Herdr Core (for Herdr plugin daemons)
  --no-herdr          Invoke provider CLI directly (default)
  --json              Emit NDJSON events (with --once) or JSON (with --list-triggers)
  -h, --help          Show this help message
`);
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help || (!opts.once && !opts.daemon && !opts.listTriggers)) {
    printHelp();
    process.exit(opts.help ? 0 : 1);
  }

  const scanDirs = opts.dirs.length > 0 ? opts.dirs : null;

  if (opts.listTriggers) {
    const discovered = discoverTriggerableWorkflows(scanDirs);
    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            schedules: discovered.schedules,
            webhooks: discovered.webhooks,
            workflows: discovered.workflows.map((w) => ({ id: w.id, name: w.name, filePath: w.filePath })),
          },
          null,
          2
        )
      );
      return;
    }

    console.log(`Discovered ${discovered.workflows.length} workflow(s):`);
    console.log(`\nSchedules (${discovered.schedules.length}):`);
    if (discovered.schedules.length === 0) {
      console.log('  (none)');
    } else {
      for (const s of discovered.schedules) {
        console.log(`  - ${s.workflowId} [${s.stepId}]  cron="${s.cron}"${s.timezone ? ` tz=${s.timezone}` : ''}  (${s.filePath})`);
      }
    }

    console.log(`\nWebhooks (${discovered.webhooks.length}):`);
    if (discovered.webhooks.length === 0) {
      console.log('  (none)');
    } else {
      for (const w of discovered.webhooks) {
        console.log(`  - ${w.workflowId} [${w.stepId}]  POST ${w.path}${w.event ? ` event=${w.event}` : ''}  (${w.filePath})`);
      }
    }
    return;
  }

  if (opts.once) {
    const result = await executeWorkflowHeadless(opts.once, {
      mode: opts.mode,
      variables: opts.vars,
      runtimeId: opts.runtime,
      cwd: opts.cwd,
      useHerdr: opts.useHerdr,
      onEvent: (ev) => {
        if (opts.json) {
          console.log(JSON.stringify(ev));
        } else {
          const stepPart = ev.stepId ? ` [${ev.stepId}]` : '';
          const msg = ev.payload?.message ? ` — ${ev.payload.message}` : '';
          console.log(`[${ev.seq}] ${ev.type}${stepPart}${msg}`);
        }
      },
    });

    if (!opts.json) {
      console.log(`\nRun ${result.runId} finished: status=${result.status} terminal=${result.terminal || 'N/A'} (${result.durationMs ?? 0}ms)`);
      if (result.error) console.error(`Error: ${result.error}`);
    }
    process.exit(result.ok ? 0 : 1);
  }

  if (opts.daemon) {
    console.log(`AgenticWorkflow Triggers Daemon starting (mode=${opts.mode}, interval=20s)…`);
    const scheduler = startTriggerScheduler({
      dirs: scanDirs,
      mode: opts.mode,
      runtimeId: opts.runtime,
      cwd: opts.cwd,
      useHerdr: opts.useHerdr,
      onRunStart: (rec) => {
        console.log(`[scheduler] Triggered "${rec.workflowId}" (runId=${rec.runId}, cron="${rec.cron}"${rec.timezone ? `, tz=${rec.timezone}` : ''})`);
      },
      onEvent: (ev) => {
        const stepPart = ev.stepId ? ` [${ev.stepId}]` : '';
        const msg = ev.payload?.message ? ` — ${ev.payload.message}` : '';
        console.log(`[${ev.runId}] ${ev.type}${stepPart}${msg}`);
      },
    });

    const schedules = scheduler.getSchedules();
    const webhooks = scheduler.getWebhooks();
    console.log(`Loaded ${schedules.length} schedule(s), ${webhooks.length} webhook(s). Press Ctrl+C to stop.`);
    for (const s of schedules) {
      console.log(`  [schedule] ${s.workflowId} (${s.stepId}): "${s.cron}"${s.timezone ? ` (${s.timezone})` : ''}`);
    }

    // Immediate first check
    scheduler.tick(new Date());

    const shutdown = () => {
      console.log('\nStopping triggers daemon…');
      scheduler.stop();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
