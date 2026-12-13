#!/usr/bin/env node
/**
 * AgenticWorkflow — Herdr Live Agent Execution Bridge (Zero-Dependency)
 *
 * Supports BOTH:
 *   1. Herdr Desktop App / Herdr Core (`hc`, preferred when running)
 *   2. Herdr TUI (`herdr`, fallback when running)
 *
 * Connects AgenticWorkflow Studio's Live runner to a running Herdr runtime:
 *   - `hc`: `hc run --bg --cwd <dir> --name <name> --label step=<id> <cli> <prompt>`
 *           -> `hc wait <name>` -> `hc read <name>`
 *   - `herdr`: `herdr tab create --no-focus` -> `herdr agent start`
 *              -> `herdr agent prompt --wait` -> `herdr agent read`
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildProviderInvocation, stripAnsi } from '../core/live-engine.js';

const RUNTIME_TO_HERDR_KIND = {
  'claude-code': 'claude',
  claude: 'claude',
  codex: 'codex',
  antigravity: 'agy',
  agy: 'agy',
  opencode: 'opencode',
  kiro: 'kiro',
  hermes: 'hermes',
  grokbot: 'grok',
  grok: 'grok',
  gemini: 'gemini',
  cursor: 'cursor',
  pi: 'pi',
};

function findBinary(name, envVar) {
  const candidates = [
    envVar ? process.env[envVar] : null,
    path.join(os.homedir(), '.local', 'bin', name),
    `/opt/homebrew/bin/${name}`,
    `/usr/local/bin/${name}`,
  ].filter(Boolean);

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }

  const which = spawnSync('which', [name], { encoding: 'utf8' });
  if (which.status === 0 && which.stdout.trim()) {
    return which.stdout.trim();
  }
  return null;
}

export function findHcBinary() {
  return findBinary('hc', 'HC_BIN_PATH');
}

export function findHerdrBinary() {
  return findBinary('herdr', 'HERDR_BIN_PATH');
}

function runCli(bin, args, { timeout = 30000 } = {}) {
  if (!bin) return { ok: false, error: 'Binary not found', data: null, stdout: '', stderr: '' };
  const res = spawnSync(bin, args, { encoding: 'utf8', timeout });
  const stdout = (res.stdout || '').trim();
  const stderr = (res.stderr || '').trim();
  let data = null;
  if (stdout) {
    try {
      data = JSON.parse(stdout);
    } catch (_) {
      data = stdout;
    }
  }
  return { ok: res.status === 0, status: res.status, bin, data, stdout, stderr };
}

export function runHerdrCmd(args, { session = null, timeout = 30000 } = {}) {
  const bin = findHerdrBinary();
  const fullArgs = session ? ['--session', session, ...args] : args;
  return runCli(bin, fullArgs, { timeout });
}

export function runHcCmd(args, { timeout = 30000 } = {}) {
  return runCli(findHcBinary(), args, { timeout });
}

export function getHerdrStatus({ session = null } = {}) {
  // 1. Check Herdr Core / Herdr Desktop App (`hc`) first
  const hcBin = findHcBinary();
  let hcRunning = false;
  let hcVersion = null;
  if (hcBin && !session) {
    const st = runHcCmd(['server', 'status'], { timeout: 4000 });
    hcRunning = Boolean(st.ok && /running/i.test(st.stdout));
    const v = runHcCmd(['--version'], { timeout: 3000 });
    if (v.ok && v.stdout) hcVersion = v.stdout.trim();
  }

  // 2. Check Herdr TUI (`herdr`)
  const herdrBin = findHerdrBinary();
  let herdrRunning = false;
  let herdrVersion = null;
  let workspaces = [];

  if (herdrBin) {
    const st = runHerdrCmd(['status', '--json'], { session, timeout: 4000 });
    herdrRunning = Boolean(
      st.ok &&
        st.data &&
        (st.data.server?.running ||
          st.data.server?.status === 'running' ||
          st.data.running === true ||
          st.data.server_pid)
    );
    herdrVersion = st.data?.client?.version || st.data?.version || null;
    if (herdrRunning) {
      const ws = runHerdrCmd(['workspace', 'list'], { session, timeout: 4000 });
      if (ws.ok && ws.data) {
        const list = Array.isArray(ws.data)
          ? ws.data
          : Array.isArray(ws.data.result?.workspaces)
          ? ws.data.result.workspaces
          : Array.isArray(ws.data.workspaces)
          ? ws.data.workspaces
          : [];
        workspaces = list.map((w) => ({
          id: w.workspace_id || w.id || '',
          name: w.name || w.label || w.workspace_id || '',
          cwd: w.cwd || '',
        }));
      }
    }
  }

  const backend = hcRunning ? 'hc' : herdrRunning ? 'herdr' : hcBin ? 'hc' : herdrBin ? 'herdr' : null;
  return {
    installed: Boolean(hcBin || herdrBin),
    running: hcRunning || herdrRunning || workspaces.length > 0,
    backend,
    hc: { installed: Boolean(hcBin), running: hcRunning, bin: hcBin, version: hcVersion },
    herdr: { installed: Boolean(herdrBin), running: herdrRunning, bin: herdrBin, version: herdrVersion },
    bin: backend === 'hc' ? hcBin : herdrBin,
    version: backend === 'hc' ? hcVersion : herdrVersion,
    workspaces,
  };
}

export function resolveHerdrAgentKind(runtimeId, executorAgent) {
  const a = String(executorAgent || '').toLowerCase();
  if (RUNTIME_TO_HERDR_KIND[a]) return RUNTIME_TO_HERDR_KIND[a];
  const r = String(runtimeId || '').toLowerCase();
  if (RUNTIME_TO_HERDR_KIND[r]) return RUNTIME_TO_HERDR_KIND[r];
  return 'claude';
}

function sanitizeAgentName(stepId) {
  const base = String(stepId || 'step')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^[^a-z]+/, 's_');
  const suffix = String(Date.now()).slice(-4);
  return `${base.slice(0, 24)}_${suffix}`.slice(0, 31);
}

function buildHcLaunchSpec({ step, workflowId = '', cwd, promptText, runtimeId = 'claude-code', binary = null, profile = {} }) {
  const safeStep = String(step?.id || 'step').replace(/[^a-z0-9_-]/gi, '_').slice(0, 20).toLowerCase();
  const safeWf = String(workflowId || 'workflow').replace(/[^a-z0-9_-]/gi, '_').slice(0, 20);
  const termName = `${safeStep}_${String(Date.now()).slice(-4)}_${crypto.randomBytes(1).toString('hex')}`.slice(0, 31);
  const resolvedBin = binary || resolveHerdrAgentKind(runtimeId, step?.executor?.agent);
  const inv = buildProviderInvocation(runtimeId, resolvedBin, step || {}, promptText, profile || {}, {
    headlessDirect: false,
  });

  const runArgs = [
    'run',
    '--bg',
    '--json',
    '--no-parent',
    '--outlive-parent',
    '--name',
    termName,
    '--cwd',
    cwd,
    '--label',
    `step=${step?.id || 'step'}`,
    '--label',
    `awf_step=${step?.id || 'step'}`,
  ];
  if (workflowId) {
    runArgs.push('--label', `workflow=${safeWf}`, '--label', `awf_wf=${safeWf}`);
  }
  runArgs.push('--', ...inv.argv);

  return {
    termName,
    runArgs,
    postLaunchPrompt: inv.postLaunchPrompt,
    kind: inv.kind,
    model: inv.model,
    effort: inv.effort,
    warnings: inv.warnings || [],
  };
}

function sendHcPostLaunchPrompt(termAddr, postLaunchPrompt) {
  if (!postLaunchPrompt) return { ok: true };
  runHcCmd(['wait', termAddr, '--timeout', '15'], { timeout: 20000 });
  return runHcCmd(['send', termAddr, postLaunchPrompt], { timeout: 15000 });
}

/**
 * Execute a step asynchronously inside a persistent Herdr Core (`hc`) session,
 * polling `hc get --json` until finished or idle after working.
 */
export async function runStepInHc({
  step,
  workflowId = '',
  cwd,
  prompt = '',
  resolvedPrompt = '',
  runtimeId = 'claude-code',
  binary = null,
  profile = {},
  timeoutSec = 180,
  isAborted = null,
  onLog = () => {},
}) {
  const promptText = prompt || resolvedPrompt || `Execute workflow step "${step?.name || step?.id}".`;
  const spec = buildHcLaunchSpec({ step, workflowId, cwd, promptText, runtimeId, binary, profile });

  onLog(
    `[Herdr Core] Launching persistent session "${spec.termName}" (${spec.kind}${spec.model ? ` · ${spec.model}` : ''}${spec.effort ? ` · ${spec.effort}` : ''})`,
  );

  const launchRes = runHcCmd(spec.runArgs, { timeout: 20000 });
  if (!launchRes.ok) {
    return {
      ok: false,
      backend: 'hc',
      terminal: spec.termName,
      stdout: launchRes.stdout || '',
      stderr: launchRes.stderr || '',
      error: `hc run failed: ${launchRes.stderr || launchRes.stdout || `exit ${launchRes.status}`}`,
    };
  }

  const launched = launchRes.data && typeof launchRes.data === 'object' ? launchRes.data : {};
  const termAddr = launched.address || spec.termName;
  const initialTurn = Number(launched.turn) || 0;

  if (spec.postLaunchPrompt) {
    sendHcPostLaunchPrompt(termAddr, spec.postLaunchPrompt);
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const deadline = Date.now() + timeoutSec * 1000;
  let sawWorking = false;
  let ok = false;
  let error = null;

  while (Date.now() < deadline) {
    if (typeof isAborted === 'function' && isAborted()) {
      error = 'Aborted';
      break;
    }
    await sleep(500);
    const getRes = runHcCmd(['get', termAddr, '--json'], { timeout: 10000 });
    if (!getRes.ok || !getRes.data || typeof getRes.data !== 'object') {
      continue;
    }
    const term = getRes.data;
    const tStatus = term.status || null;
    const tTurn = Number(term.turn) || 0;

    if (term.state === 'finished') {
      if (term.exit_code === 0 || (sawWorking && tTurn > initialTurn)) {
        ok = true;
      } else {
        ok = false;
        error = term.reason
          ? `Herdr session ended (${term.reason}, exit ${term.exit_code})`
          : `Herdr session exited with code ${term.exit_code}`;
      }
      break;
    }

    if (tStatus === 'working') {
      sawWorking = true;
      continue;
    }

    if (tStatus === 'error') {
      ok = false;
      error = 'Herdr agent session reported an error.';
      break;
    }

    if ((sawWorking || tTurn > initialTurn) && (tStatus === 'done' || tStatus === 'idle')) {
      await sleep(800);
      const recheck = runHcCmd(['get', termAddr, '--json'], { timeout: 10000 });
      if (recheck.ok && recheck.data?.status === 'working') {
        continue;
      }
      ok = true;
      break;
    }
  }

  if (!ok && !error && Date.now() >= deadline) {
    error = `Herdr session "${termAddr}" timed out after ${timeoutSec}s`;
  }

  const readRes = runHcCmd(['read', termAddr], { timeout: 15000 });
  const transcript = typeof readRes.data === 'string' ? readRes.data : readRes.stdout || '';
  const cleanLines = stripAnsi(transcript)
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim());
  for (const line of cleanLines.slice(-80)) {
    onLog(line, ok ? 'info' : 'error');
  }
  const detailSnippet = cleanLines.join('\n').slice(-600);
  const fullError = !ok && error && detailSnippet ? `${error} — ${detailSnippet}` : error;

  onLog(`[Herdr Core] Session "${termAddr}" ${ok ? 'completed' : `failed: ${fullError}`}`, ok ? 'ok' : 'error');

  return {
    ok,
    backend: 'hc',
    terminal: termAddr,
    stdout: transcript,
    stderr: fullError || '',
    error: fullError,
  };
}

function runStepInHcSync({ step, cwd, resolvedPrompt, runtimeId, workflowId = '', timeoutMs = 180000, onLog = () => {} }) {
  const promptText = resolvedPrompt || `Execute workflow step "${step.name || step.id}".`;
  const timeoutSec = Math.max(10, Math.round(timeoutMs / 1000));
  const spec = buildHcLaunchSpec({ step, workflowId, cwd, promptText, runtimeId });

  onLog(`  [Herdr Core] Spawning terminal "${spec.termName}" (${spec.kind}) in ${cwd}…`);
  const spawnRes = runHcCmd(spec.runArgs, { timeout: 20000 });
  if (!spawnRes.ok) {
    return { ok: false, backend: 'hc', agentName: spec.termName, kind: spec.kind, error: `hc run failed: ${spawnRes.stderr || spawnRes.stdout}` };
  }

  const launched = spawnRes.data && typeof spawnRes.data === 'object' ? spawnRes.data : {};
  const termAddr = launched.address || spec.termName;
  if (spec.postLaunchPrompt) {
    const sendRes = sendHcPostLaunchPrompt(termAddr, spec.postLaunchPrompt);
    if (!sendRes.ok) {
      return { ok: false, backend: 'hc', agentName: termAddr, kind: spec.kind, error: `hc send failed: ${sendRes.stderr || sendRes.stdout}` };
    }
  }

  onLog(`  [Herdr Core] Waiting for "${termAddr}" (timeout ${timeoutSec}s)…`);
  const waitRes = runHcCmd(['wait', termAddr, '--timeout', String(timeoutSec)], { timeout: timeoutMs + 10000 });
  const readRes = runHcCmd(['read', termAddr], { timeout: 15000 });
  const transcript = stripAnsi(typeof readRes.data === 'string' ? readRes.data : readRes.stdout || '');

  const blocked = /needs_you|blocked|approval|permission/i.test(waitRes.stdout || '');
  onLog(`  [Herdr Core] Terminal "${termAddr}" settled (${blocked ? 'needs input' : waitRes.ok ? 'done' : 'timeout/error'})`);
  if (transcript) {
    const tail = transcript.trim().split('\n').slice(-6).join(' | ').slice(0, 400);
    onLog(`  [Herdr Core] Output tail: ${tail}`);
  }

  return {
    ok: waitRes.ok && !blocked,
    blocked,
    backend: 'hc',
    paneId: termAddr,
    agentName: termAddr,
    kind: spec.kind,
    agentState: blocked ? 'blocked' : waitRes.ok ? 'done' : 'failed',
    transcript: transcript.slice(-4000),
    error: waitRes.ok ? null : waitRes.stderr || waitRes.stdout,
  };
}

/**
 * Execute a single AgenticWorkflow step inside a live Herdr Core (`hc`) or Herdr TUI (`herdr`) pane.
 */
export function runStepInHerdr({
  step,
  cwd,
  resolvedPrompt,
  runtimeId = 'claude-code',
  workflowId = '',
  session = null,
  workspaceId = null,
  timeoutMs = 180000,
  onLog = () => {},
}) {
  const status = getHerdrStatus({ session });
  if (!status.installed) {
    return { ok: false, skipped: true, reason: 'Herdr (hc / herdr) is not installed' };
  }
  if (!status.running) {
    return { ok: false, skipped: true, reason: 'No active Herdr server session (open Herdr app or run `hc server start` / `herdr`)' };
  }

  if (status.backend === 'hc' && !session) {
    return runStepInHcSync({ step, cwd, resolvedPrompt, runtimeId, workflowId, timeoutMs, onLog });
  }

  let targetWs = workspaceId || status.workspaces[0]?.id;
  if (!targetWs) {
    onLog(`  [Herdr] Creating workspace at ${cwd}…`);
    const wsCreate = runHerdrCmd(['workspace', 'create', '--cwd', cwd], { session, timeout: 15000 });
    targetWs =
      wsCreate.data?.result?.workspace?.workspace_id ||
      wsCreate.data?.result?.workspace_id ||
      wsCreate.data?.workspace_id ||
      null;
    if (!targetWs) {
      return { ok: false, skipped: true, reason: 'No active Herdr workspace found and auto-create failed' };
    }
  }

  const kind = resolveHerdrAgentKind(runtimeId, step.executor?.agent);
  const agentName = sanitizeAgentName(step.id);
  const label = `awf:${step.id}`.slice(0, 28);

  onLog(`  [Herdr] Creating tab in workspace ${targetWs} (cwd=${cwd})…`);
  const tabRes = runHerdrCmd(
    ['tab', 'create', '--workspace', targetWs, '--cwd', cwd, '--label', label, '--no-focus'],
    { session, timeout: 15000 }
  );
  if (!tabRes.ok) {
    return { ok: false, error: `herdr tab create failed: ${tabRes.stderr || tabRes.stdout}` };
  }

  const paneId =
    tabRes.data?.result?.pane?.pane_id ||
    tabRes.data?.result?.tab?.pane_id ||
    tabRes.data?.result?.pane_id ||
    tabRes.data?.pane_id ||
    null;

  if (!paneId) {
    return { ok: false, error: `Could not extract pane_id from Herdr response: ${tabRes.stdout.slice(0, 300)}` };
  }

  onLog(`  [Herdr] Starting agent "${agentName}" (--kind ${kind}) in pane ${paneId}…`);
  const startRes = runHerdrCmd(
    ['agent', 'start', agentName, '--kind', kind, '--pane', paneId, '--timeout', '60000'],
    { session, timeout: 65000 }
  );
  if (!startRes.ok) {
    return { ok: false, paneId, agentName, kind, error: `herdr agent start failed: ${startRes.stderr || startRes.stdout}` };
  }

  const promptText = resolvedPrompt || `Execute workflow step "${step.name || step.id}".`;
  onLog(`  [Herdr] Submitting step prompt to ${agentName} and waiting for completion…`);
  const promptRes = runHerdrCmd(
    ['agent', 'prompt', agentName, promptText, '--wait', '--timeout', String(timeoutMs)],
    { session, timeout: timeoutMs + 10000 }
  );

  const readRes = runHerdrCmd(['agent', 'read', agentName, '--source', 'recent-unwrapped', '--lines', '80'], {
    session,
    timeout: 15000,
  });
  const transcript =
    typeof readRes.data === 'string'
      ? readRes.data
      : readRes.data?.result?.text || readRes.data?.result?.output || readRes.stdout || '';

  const agentState =
    promptRes.data?.result?.status ||
    promptRes.data?.result?.agent?.status ||
    (promptRes.ok ? 'done' : 'failed');

  onLog(`  [Herdr] Agent "${agentName}" finished with state=${agentState} (pane ${paneId})`);
  if (transcript) {
    const preview = transcript.trim().split('\n').slice(-6).join(' | ').slice(0, 400);
    onLog(`  [Herdr] Output tail: ${preview}`);
  }

  return {
    ok: promptRes.ok && agentState !== 'blocked',
    blocked: agentState === 'blocked',
    backend: 'herdr',
    paneId,
    agentName,
    kind,
    agentState,
    transcript: transcript.slice(-4000),
    error: promptRes.ok ? null : promptRes.stderr || promptRes.stdout,
  };
}
