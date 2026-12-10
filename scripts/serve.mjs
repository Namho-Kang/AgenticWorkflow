#!/usr/bin/env node
/**
 * AgenticWorkflow Static Publisher (Zero-Dependency)
 *
 * 1. Runs scripts/detect-env.mjs to generate fresh env-profile.json (unless --no-detect)
 * 2. Serves index.html and static assets on 0.0.0.0:9090 (ready for LAN / Nginx Proxy Manager)
 *
 * Usage:
 *   node scripts/serve.mjs
 *   node scripts/serve.mjs --port 9090 --host 0.0.0.0
 *   npm start
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getHerdrStatus, runStepInHerdr } from './herdr-bridge.mjs';
import { SPEC_VERSION } from './spec-version.mjs';
import {
  discoverTriggerableWorkflows,
  executeWorkflowHeadless,
  normalizeWebhookPath,
  startTriggerScheduler,
} from './workflow-runner.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
};

function parseArgs(argv) {
  const args = {
    host: process.env.HOST || '0.0.0.0',
    port: parseInt(process.env.PORT || '9090', 10),
    detect: true,
    scheduler: true,
    workflowsDirs: [],
    mode: process.env.AWF_TRIGGER_MODE === 'live' ? 'live' : 'dry-run',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--host' && argv[i + 1]) args.host = argv[++i];
    else if (a === '--port' && argv[i + 1]) args.port = parseInt(argv[++i], 10);
    else if (a === '--no-detect') args.detect = false;
    else if (a === '--no-scheduler') args.scheduler = false;
    else if (a === '--workflows-dir' && argv[i + 1]) args.workflowsDirs.push(path.resolve(argv[++i]));
    else if (a === '--mode' && argv[i + 1]) args.mode = argv[++i] === 'live' ? 'live' : 'dry-run';
  }
  return args;
}

function getLanIps() {
  const ips = [];
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets)) {
    for (const net of entries || []) {
      if (net.family === 'IPv4' && !net.internal) ips.push(net.address);
    }
  }
  return ips;
}

const args = parseArgs(process.argv.slice(2));

if (args.detect) {
  try {
    execFileSync(process.execPath, [path.join(__dirname, 'detect-env.mjs'), '--project', ROOT, '--out', path.join(ROOT, 'env-profile.json')], {
      stdio: 'inherit',
    });
  } catch (err) {
    console.warn('Warning: detect-env.mjs failed, continuing with runtime-profiles.json:', err.message);
  }
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function handleFsApi(reqUrl, res) {
  const parsed = new URL(reqUrl, 'http://localhost');
  const rawPath = (parsed.searchParams.get('path') || '').trim();
  const homeDir = os.homedir();
  let targetDir = ROOT;
  if (rawPath) {
    const expanded = rawPath === '~' ? homeDir : rawPath.startsWith('~/') ? path.join(homeDir, rawPath.slice(2)) : rawPath;
    targetDir = path.resolve(expanded);
  }

  let resolvedToClosest = false;
  let requestedPath = targetDir;
  try {
    let probe = targetDir;
    while (!fs.existsSync(probe)) {
      const parentDir = path.dirname(probe);
      if (parentDir === probe) break;
      probe = parentDir;
      resolvedToClosest = true;
    }
    targetDir = probe;

    const stat = fs.statSync(targetDir);
    if (!stat.isDirectory()) {
      targetDir = path.dirname(targetDir);
    }
    const rawEntries = fs.readdirSync(targetDir, { withFileTypes: true });
    const entries = rawEntries
      .filter((d) => d.name !== '.git' && d.name !== 'node_modules' && d.name !== '.DS_Store')
      .map((d) => ({
        name: d.name,
        path: path.join(targetDir, d.name),
        type: d.isDirectory() ? 'dir' : 'file',
      }))
      .sort((a, b) => {
        if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

    const parent = path.dirname(targetDir);
    sendJson(res, 200, {
      cwd: ROOT,
      home: homeDir,
      path: targetDir,
      requestedPath,
      resolvedToClosest,
      parent: parent !== targetDir ? parent : null,
      entries,
    });
  } catch (err) {
    sendJson(res, 400, {
      error: err.code === 'EACCES' ? 'Permission denied' : err.code === 'ENOENT' ? 'Directory not found' : err.message,
      cwd: ROOT,
      home: homeDir,
      path: targetDir,
    });
  }
}

function handleLocalWorkflowsApi(res) {
  const dir = path.join(ROOT, 'local-workflows');
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    sendJson(res, 200, { workflows: [] });
    return;
  }
  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => /\.ya?ml$/i.test(f))
      .sort();
    const workflows = files.map((file) => {
      const content = fs.readFileSync(path.join(dir, file), 'utf8');
      const id = file.replace(/\.v0\.4\.ya?ml$|\.ya?ml$/i, '');
      const nameMatch = content.match(/^\s*name:\s*['"]?([^'"\n]+)['"]?\s*$/m);
      return {
        id: `local:${id}`,
        file,
        name: nameMatch ? nameMatch[1].trim() : id,
        yaml: content,
      };
    });
    sendJson(res, 200, { workflows });
  } catch (err) {
    sendJson(res, 500, { error: err.message, workflows: [] });
  }
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 2 * 1024 * 1024) {
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function substituteVars(str, vars = {}) {
  return String(str ?? '').replace(/\{([a-zA-Z0-9_]+)\}/g, (m, k) => (vars[k] !== undefined && vars[k] !== '' ? String(vars[k]) : m));
}

async function handleRunStepApi(req, res) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return;
  }
  try {
    const rawBody = await readRequestBody(req);
    const payload = JSON.parse(rawBody || '{}');
    const step = payload.step;
    if (!step || !step.id) {
      sendJson(res, 400, { error: 'Missing step payload' });
      return;
    }

    const mode = payload.mode === 'live' ? 'live' : 'dry-run';
    const vars = payload.variables && typeof payload.variables === 'object' ? payload.variables : {};
    const wfDir = payload.workingDir ? path.resolve(payload.workingDir) : ROOT;
    const cwd = fs.existsSync(wfDir) && fs.statSync(wfDir).isDirectory() ? wfDir : ROOT;
    const startedAt = Date.now();
    const logs = [];

    const runId = String(payload.runId || 'studio');
    const workflowId = String(payload.workflowMeta?.id || payload.workflowId || '');
    emitProtocolEvent({
      runId,
      workflowId,
      stepId: step.id,
      type: 'step.started',
      payload: { mode, agent: step.executor?.agent || 'orchestrator', model: step.executor?.model || 'orchestrator' },
    });

    const baseInstructions = substituteVars(step.instructions || '', vars);
    const customInstructions = step.custom_instructions ? substituteVars(step.custom_instructions, vars) : '';
    const resolvedPrompt = [baseInstructions, customInstructions].filter((s) => s && s.trim()).join('\n\n');
    const inputs = Array.isArray(step.inputs) ? step.inputs : [];
    const outputs = Array.isArray(step.outputs) ? step.outputs : [];
    const gates = Array.isArray(step.verification) ? step.verification : [];

    logs.push(`[${mode.toUpperCase()}] Step "${step.name || step.id}" (${step.id}) · cwd=${cwd}`);
    if (step.executor) {
      logs.push(`Executor: agent=${step.executor.agent || 'orchestrator'} · model=${step.executor.model || 'orchestrator'} · effort=${step.executor.effort || 'orchestrator'}`);
    }

    // Check input files on disk
    const inputChecks = inputs
      .filter((i) => i && i.name && i.required !== false)
      .map((inp) => {
        const fname = substituteVars(inp.name, vars);
        const inpDir = inp.dir ? path.resolve(cwd, substituteVars(inp.dir, vars)) : cwd;
        const target = inp.path ? path.resolve(cwd, substituteVars(inp.path, vars)) : path.join(inpDir, fname);
        const exists = fs.existsSync(target);
        logs.push(`  Input ${fname}: ${exists ? 'FOUND' : 'not on disk yet'} (${target})`);
        return { name: fname, path: target, exists };
      });

    let gateFailed = false;
    let waitingHuman = null;
    const gateResults = [];
    let herdrResult = null;

    // Stage 2 Herdr Live Bridge: if mode === 'live' and a Herdr server is running,
    // execute the step's real AI agent inside an isolated Herdr pane first!
    if (mode === 'live' && payload.useHerdr !== false) {
      const hStatus = getHerdrStatus({ session: payload.herdrSession || null });
      if (hStatus.running) {
        herdrResult = runStepInHerdr({
          step,
          cwd,
          resolvedPrompt,
          runtimeId: payload.runtimeId || 'portable',
          workflowId,
          session: payload.herdrSession || null,
          workspaceId: payload.herdrWorkspaceId || null,
          onLog: (msg) => {
            logs.push(msg);
            emitProtocolEvent({ runId, workflowId, stepId: step.id, type: 'step.log', payload: { level: 'info', message: msg } });
          },
        });
        if (herdrResult.blocked) {
          waitingHuman = { id: 'herdr_agent_blocked', message: `Herdr agent "${herdrResult.agentName}" is waiting for input in pane ${herdrResult.paneId}` };
        } else if (!herdrResult.ok && !herdrResult.skipped) {
          gateFailed = true;
          logs.push(`  [Herdr] Error: ${herdrResult.error || 'Agent execution failed'}`);
        }
      } else {
        logs.push(`  [Herdr] ${hStatus.installed ? 'No active Herdr server session (start `herdr` to spawn live agent panes); running local gates only.' : 'Herdr CLI not installed; running local gates only.'}`);
      }
    }

    for (const v of gates) {
      if (!v) continue;
      if (v.type === 'deterministic' && v.command) {
        const cmd = substituteVars(v.command, vars);
        const expected = v.expectExitCode !== undefined && v.expectExitCode !== null ? Number(v.expectExitCode) : 0;
        if (mode === 'live') {
          logs.push(`  Running shell gate: $ ${cmd}`);
          const run = spawnSync(cmd, { cwd, shell: true, encoding: 'utf8', timeout: 60000 });
          const ok = !run.error && run.status === expected;
          gateResults.push({ id: v.id, type: 'deterministic', ok, exitCode: run.status, expectedExitCode: expected, stdout: (run.stdout || '').slice(0, 2000), stderr: (run.stderr || '').slice(0, 2000) });
          logs.push(`  Exit code: ${run.status} (expected ${expected}) → ${ok ? 'PASS' : 'FAIL'}`);
          if (run.stderr && !ok) logs.push(`  stderr: ${run.stderr.trim().slice(0, 400)}`);
          if (!ok) gateFailed = true;
        } else {
          logs.push(`  [Dry-run] Shell gate skipped: $ ${cmd} (expect exit ${expected})`);
          gateResults.push({ id: v.id, type: 'deterministic', ok: true, expectedExitCode: expected, simulated: true });
        }
      } else if (v.type === 'judge') {
        logs.push(`  [${mode === 'live' ? 'Review' : 'Dry-run'}] AI Review gate: ${v.rubric || v.rule || 'criteria'}`);
        gateResults.push({ id: v.id, type: 'judge', ok: true, simulated: true });
      } else if (v.type === 'human') {
        waitingHuman = { id: v.id, message: v.message || 'Approve this step output?' };
        logs.push(`  ⏸ Waiting for Human Approval: "${waitingHuman.message}"`);
        gateResults.push({ id: v.id, type: 'human', ok: null, waiting: true, message: waitingHuman.message });
      }
    }

    const outputChecks = outputs
      .filter((o) => o && o.name)
      .map((out) => {
        const fname = substituteVars(out.name, vars);
        const outDir = out.dir ? path.resolve(cwd, substituteVars(out.dir, vars)) : cwd;
        const target = out.path ? path.resolve(cwd, substituteVars(out.path, vars)) : path.join(outDir, fname);
        const exists = fs.existsSync(target);
        logs.push(`  Output ${fname}: ${exists ? 'EXISTS' : 'expected'} (${target})`);
        return { name: fname, path: target, exists };
      });

    const status = gateFailed ? 'failed' : waitingHuman ? 'waiting_human' : 'passed';
    const durationMs = Date.now() - startedAt;
    logs.push(`→ Result: ${status.toUpperCase()} (${durationMs}ms)`);

    for (const g of gateResults) {
      if (g.type === 'human') {
        emitProtocolEvent({
          runId,
          workflowId,
          stepId: step.id,
          type: 'gate.waiting_human',
          payload: { gateId: g.id, gateType: 'human', message: g.message },
        });
      } else {
        emitProtocolEvent({
          runId,
          workflowId,
          stepId: step.id,
          type: 'gate.checked',
          payload: { gateId: g.id, gateType: g.type, ok: g.ok, exitCode: g.exitCode ?? null },
        });
      }
    }
    if (status === 'passed' || status === 'failed') {
      emitProtocolEvent({
        runId,
        workflowId,
        stepId: step.id,
        type: status === 'passed' ? 'step.passed' : 'step.failed',
        payload: { mode, durationMs },
      });
    }

    sendJson(res, 200, {
      stepId: step.id,
      status,
      mode,
      durationMs,
      waitingHuman,
      herdr: herdrResult,
      inputChecks,
      outputChecks,
      gateResults,
      resolvedPrompt,
      logs,
    });
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
}

const VALID_EVENT_TYPES = new Set([
  'run.started', 'run.completed', 'run.failed', 'run.aborted',
  'step.started', 'step.log', 'step.passed', 'step.failed',
  'branch.forked', 'branch.joined',
  'gate.checked', 'gate.waiting_human', 'gate.human_resolved',
  'loop.retrying', 'loop.exhausted',
]);

const sseClients = new Set(); // { res, runId }
const runSeqCounters = new Map(); // runId -> integer
const humanDecisions = new Map(); // `${runId}:${stepId}` -> { decision, comment, gateId, timestamp }

function emitProtocolEvent({ runId = 'studio', workflowId = '', stepId, type, payload = {} }) {
  if (!VALID_EVENT_TYPES.has(type)) return null;
  const seq = (runSeqCounters.get(runId) || 0) + 1;
  runSeqCounters.set(runId, seq);
  const envelope = {
    protocolVersion: SPEC_VERSION,
    runId,
    seq,
    timestamp: new Date().toISOString(),
    ...(workflowId ? { workflowId } : {}),
    ...(stepId ? { stepId } : {}),
    type,
    payload,
  };
  const frame = `event: ${type}\ndata: ${JSON.stringify(envelope)}\n\n`;
  for (const client of sseClients) {
    if (client.runId && client.runId !== runId) continue;
    try {
      client.res.write(frame);
    } catch (_) {
      sseClients.delete(client);
    }
  }
  return envelope;
}

function handleEventsSseApi(rawUrl, req, res) {
  const parsed = new URL(rawUrl, 'http://localhost');
  const runId = parsed.searchParams.get('runId') || null;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(`: AgenticWorkflow Runtime Event Protocol v${SPEC_VERSION}\n\n`);
  const client = { res, runId };
  sseClients.add(client);
  const heartbeat = setInterval(() => {
    try {
      res.write(`: ping ${Date.now()}\n\n`);
    } catch (_) {
      clearInterval(heartbeat);
      sseClients.delete(client);
    }
  }, 25000);
  req.on('close', () => {
    clearInterval(heartbeat);
    sseClients.delete(client);
  });
}

async function handleRunEventsIngestApi(runId, req, res) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return;
  }
  try {
    const raw = await readRequestBody(req);
    const body = raw ? JSON.parse(raw) : {};
    const type = body?.type;
    if (!VALID_EVENT_TYPES.has(type)) {
      sendJson(res, 400, { error: `Unsupported event type: ${type}`, validTypes: Array.from(VALID_EVENT_TYPES) });
      return;
    }
    const event = emitProtocolEvent({
      runId,
      workflowId: body.workflowId || '',
      stepId: body.stepId,
      type,
      payload: body.payload && typeof body.payload === 'object' ? body.payload : {},
    });
    sendJson(res, 200, { ok: true, event });
  } catch (err) {
    sendJson(res, 400, { error: err.message });
  }
}

async function handleRunDecisionApi(runId, rawUrl, req, res) {
  const parsed = new URL(rawUrl, 'http://localhost');
  if (req.method === 'GET') {
    const stepId = parsed.searchParams.get('stepId') || '';
    const key = `${runId}:${stepId}`;
    const entry = humanDecisions.get(key) || null;
    sendJson(res, 200, { runId, stepId, resolved: Boolean(entry), decision: entry });
    return;
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return;
  }
  try {
    const raw = await readRequestBody(req);
    const body = raw ? JSON.parse(raw) : {};
    const stepId = String(body?.stepId || '').trim();
    const decision = body?.decision === 'approve' ? 'approve' : body?.decision === 'reject' ? 'reject' : null;
    if (!stepId || !decision) {
      sendJson(res, 400, { error: 'stepId and decision ("approve" | "reject") are required' });
      return;
    }
    const record = {
      gateId: body.gateId || `${stepId}_approval`,
      decision,
      comment: String(body.comment || ''),
      timestamp: new Date().toISOString(),
    };
    humanDecisions.set(`${runId}:${stepId}`, record);
    const event = emitProtocolEvent({
      runId,
      workflowId: body.workflowId || '',
      stepId,
      type: 'gate.human_resolved',
      payload: { gateId: record.gateId, gateType: 'human', decision: record.decision, comment: record.comment },
    });
    sendJson(res, 200, { ok: true, event });
  } catch (err) {
    sendJson(res, 400, { error: err.message });
  }
}

// ---------------------------------------------------------------------------
// Triggers Scheduler, On-Demand Workflow Run & Dynamic Webhook Listener
// ---------------------------------------------------------------------------

const workflowScanDirs = [
  ...new Set([
    path.join(ROOT, '.agenticWorkflows'),
    path.join(ROOT, 'local-workflows'),
    ...args.workflowsDirs,
  ]),
];

const recentRuns = [];

function recordRecentRun(entry) {
  recentRuns.unshift(entry);
  if (recentRuns.length > 50) recentRuns.length = 50;
}

function forwardProtocolEvent(envelope) {
  if (!envelope || !envelope.type) return;
  emitProtocolEvent({
    runId: envelope.runId || 'studio',
    workflowId: envelope.workflowId || '',
    stepId: envelope.stepId,
    type: envelope.type,
    payload: envelope.payload || {},
  });
}

let triggerScheduler = null;
if (args.scheduler) {
  triggerScheduler = startTriggerScheduler({
    dirs: workflowScanDirs,
    mode: args.mode,
    cwd: ROOT,
    onEvent: forwardProtocolEvent,
    onRunStart: (rec) => {
      recordRecentRun(rec);
      console.log(`[scheduler] Fired "${rec.workflowId}" (runId=${rec.runId}, cron="${rec.cron}"${rec.timezone ? `, tz=${rec.timezone}` : ''})`);
    },
  });
}

function resolveWorkflowById(id) {
  const cleanId = String(id || '').replace(/^local:/, '').trim();
  const discovered = discoverTriggerableWorkflows(workflowScanDirs);
  let match = discovered.workflows.find((w) => w.id === cleanId || w.id === id);
  if (match) return match;

  // Fallback to examples/workflow.yaml if explicitly requested by its workflow ID
  const exPath = path.join(ROOT, 'examples', 'workflow.yaml');
  if (fs.existsSync(exPath)) {
    const exDisc = discoverTriggerableWorkflows([exPath]);
    match = exDisc.workflows.find((w) => w.id === cleanId || w.id === id);
    if (match) return match;
  }
  return null;
}

function launchWorkflowAsync({
  workflow,
  triggerType,
  mode,
  variables = {},
  payload = {},
  runtimeId = null,
  cwd = ROOT,
  startStepId = null,
  useHerdr = true,
}) {
  const runId = `${triggerType}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const record = {
    runId,
    workflowId: workflow.id,
    workflowName: workflow.name,
    stepId: startStepId || workflow.doc?.steps?.[0]?.id || null,
    trigger: triggerType,
    mode,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    status: 'running',
    ok: null,
    error: null,
  };
  recordRecentRun(record);

  executeWorkflowHeadless(workflow.filePath, {
    mode,
    variables,
    payload,
    runtimeId,
    cwd,
    useHerdr,
    runId,
    startStepId,
    onEvent: forwardProtocolEvent,
  })
    .then((result) => {
      record.finishedAt = new Date().toISOString();
      record.status = result.status;
      record.ok = result.ok;
      record.error = result.error || null;
      record.durationMs = result.durationMs;
    })
    .catch((err) => {
      record.finishedAt = new Date().toISOString();
      record.status = 'failed';
      record.ok = false;
      record.error = err.message;
    });

  return { runId, record };
}

function handleTriggersApi(res) {
  const discovered = discoverTriggerableWorkflows(workflowScanDirs);
  sendJson(res, 200, {
    schedulerEnabled: Boolean(triggerScheduler),
    mode: args.mode,
    schedules: discovered.schedules,
    webhooks: discovered.webhooks,
    recentRuns: recentRuns.slice(0, 50),
  });
}

async function handleWorkflowRunApi(workflowIdParam, rawUrl, req, res) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return;
  }
  const workflow = resolveWorkflowById(workflowIdParam);
  if (!workflow) {
    sendJson(res, 404, { ok: false, error: `Workflow not found: ${workflowIdParam}` });
    return;
  }
  try {
    const raw = await readRequestBody(req);
    const body = raw ? JSON.parse(raw) : {};
    const parsedUrl = new URL(rawUrl, 'http://localhost');
    const requestedMode = body.mode || parsedUrl.searchParams.get('mode') || req.headers['x-workflow-mode'];
    const mode = requestedMode === 'live' ? 'live' : requestedMode === 'dry-run' ? 'dry-run' : args.mode;
    const variables = body.variables && typeof body.variables === 'object' ? body.variables : {};
    const payload = body.payload && typeof body.payload === 'object' ? body.payload : {};
    const runtimeId = body.runtimeId || null;
    const cwd = body.workingDir ? path.resolve(body.workingDir) : ROOT;

    const { runId } = launchWorkflowAsync({
      workflow,
      triggerType: 'api',
      mode,
      variables,
      payload,
      runtimeId,
      cwd,
      startStepId: body.startStepId || null,
      useHerdr: body.useHerdr !== false,
    });

    sendJson(res, 202, {
      ok: true,
      runId,
      workflowId: workflow.id,
      mode,
    });
  } catch (err) {
    sendJson(res, 400, { ok: false, error: err.message });
  }
}

function matchesWebhookEvent(expectedEvent, reqHeaders, body) {
  if (!expectedEvent) return { matched: true, incoming: null };

  const headerEvent =
    reqHeaders['x-workflow-event'] ||
    reqHeaders['x-webhook-event'] ||
    reqHeaders['x-event-type'] ||
    reqHeaders['x-github-event'] ||
    null;
  const bodyEvent = typeof body?.event === 'string' ? body.event : null;
  const incoming = String(bodyEvent || headerEvent || '').trim();

  // If caller did not provide an explicit event header/field, allow match
  if (!incoming) return { matched: true, incoming: null };

  const exp = String(expectedEvent).trim().toLowerCase();
  const inc = incoming.toLowerCase();
  if (inc === exp) return { matched: true, incoming };

  // Support GitHub style X-GitHub-Event + body.action (e.g. pull_request + opened -> github.pull_request.opened)
  const action = typeof body?.action === 'string' ? body.action.trim().toLowerCase() : '';
  if (action) {
    if (`${inc}.${action}` === exp || `github.${inc}.${action}` === exp) {
      return { matched: true, incoming: `${incoming}.${body.action}` };
    }
  }
  if (`github.${inc}` === exp) return { matched: true, incoming };

  return { matched: false, incoming };
}

async function handleWebhookRequest(candidates, rawUrl, req, res) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return;
  }

  let body = {};
  try {
    const raw = await readRequestBody(req);
    if (raw && raw.trim()) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = { raw };
      }
    }
  } catch (err) {
    sendJson(res, 400, { ok: false, error: err.message });
    return;
  }

  // Pick candidate matching optional event header/body
  let matchedHook = null;
  let lastMismatch = null;
  for (const hook of candidates) {
    const check = matchesWebhookEvent(hook.event, req.headers, body);
    if (check.matched) {
      matchedHook = hook;
      break;
    }
    lastMismatch = { expected: hook.event, received: check.incoming };
  }

  if (!matchedHook) {
    sendJson(res, 400, {
      ok: false,
      error: 'Webhook event mismatch',
      expected: lastMismatch?.expected || null,
      received: lastMismatch?.received || null,
    });
    return;
  }

  const workflow = resolveWorkflowById(matchedHook.workflowId);
  if (!workflow) {
    sendJson(res, 404, { ok: false, error: `Workflow not found for webhook: ${matchedHook.workflowId}` });
    return;
  }

  const parsedUrl = new URL(rawUrl, 'http://localhost');
  const requestedMode = body?.mode || parsedUrl.searchParams.get('mode') || req.headers['x-workflow-mode'];
  const mode = requestedMode === 'live' ? 'live' : requestedMode === 'dry-run' ? 'dry-run' : args.mode;
  const variables = body?.variables && typeof body.variables === 'object' ? body.variables : {};

  const { runId } = launchWorkflowAsync({
    workflow,
    triggerType: 'webhook',
    mode,
    variables,
    payload: body,
    runtimeId: body?.runtimeId || null,
    cwd: ROOT,
    startStepId: matchedHook.stepId || null,
    useHerdr: body?.useHerdr !== false,
  });

  sendJson(res, 202, {
    ok: true,
    runId,
    workflowId: workflow.id,
    stepId: matchedHook.stepId || null,
    trigger: 'webhook',
    mode,
  });
}

const server = http.createServer((req, res) => {
  const rawUrl = req.url || '/';
  const urlPath = decodeURIComponent(rawUrl.split('?')[0]);

  if (urlPath === '/api/herdr/status') {
    const parsed = new URL(rawUrl, 'http://localhost');
    const session = parsed.searchParams.get('session') || null;
    sendJson(res, 200, getHerdrStatus({ session }));
    return;
  }
  if (urlPath === '/api/triggers') {
    handleTriggersApi(res);
    return;
  }
  const workflowRunMatch = urlPath.match(/^\/api\/workflows\/([^/]+)\/run$/);
  if (workflowRunMatch) {
    handleWorkflowRunApi(workflowRunMatch[1], rawUrl, req, res);
    return;
  }
  const apiWebhookMatch = urlPath.match(/^\/api\/webhooks\/([^/]+)$/);
  if (apiWebhookMatch) {
    const wfId = apiWebhookMatch[1];
    const discovered = discoverTriggerableWorkflows(workflowScanDirs);
    const matchingHooks = discovered.webhooks.filter((w) => w.workflowId === wfId);
    if (matchingHooks.length > 0) {
      handleWebhookRequest(matchingHooks, rawUrl, req, res);
      return;
    }
    const wf = resolveWorkflowById(wfId);
    if (wf) {
      handleWebhookRequest([{ workflowId: wf.id, stepId: wf.doc?.steps?.[0]?.id || null, event: null }], rawUrl, req, res);
      return;
    }
    sendJson(res, 404, { ok: false, error: `Webhook workflow not found: ${wfId}` });
    return;
  }
  if (urlPath === '/api/events') {
    handleEventsSseApi(rawUrl, req, res);
    return;
  }
  const runEventsMatch = urlPath.match(/^\/api\/runs\/([^/]+)\/events$/);
  if (runEventsMatch) {
    handleRunEventsIngestApi(runEventsMatch[1], req, res);
    return;
  }
  const runDecisionMatch = urlPath.match(/^\/api\/runs\/([^/]+)\/decision$/);
  if (runDecisionMatch) {
    handleRunDecisionApi(runDecisionMatch[1], rawUrl, req, res);
    return;
  }
  if (urlPath === '/api/fs') {
    handleFsApi(rawUrl, res);
    return;
  }
  if (urlPath === '/api/local-workflows') {
    handleLocalWorkflowsApi(res);
    return;
  }
  if (urlPath === '/api/run-step') {
    handleRunStepApi(req, res);
    return;
  }

  // Dynamic webhook listener: match POST against any discovered workflow trigger.path
  if (req.method === 'POST') {
    const normReqPath = normalizeWebhookPath(urlPath);
    const discovered = discoverTriggerableWorkflows(workflowScanDirs);
    const matchedHooks = discovered.webhooks.filter((w) => normalizeWebhookPath(w.path) === normReqPath);
    if (matchedHooks.length > 0) {
      handleWebhookRequest(matchedHooks, rawUrl, req, res);
      return;
    }
  }

  const relPath = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const fullPath = path.resolve(ROOT, relPath);

  // Prevent directory traversal outside ROOT
  if (!fullPath.startsWith(ROOT + path.sep) && fullPath !== ROOT) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  // Block hidden/git files
  if (relPath.split('/').some((seg) => seg.startsWith('.'))) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }

  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }

  const ext = path.extname(fullPath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' || ext === '.json' ? 'no-cache' : 'public, max-age=300',
  });
  fs.createReadStream(fullPath).pipe(res);
});

server.listen(args.port, args.host, () => {
  const lanIps = getLanIps();
  console.log(`\nAgenticWorkflow Studio is live:`);
  console.log(`  Local : http://127.0.0.1:${args.port}`);
  for (const ip of lanIps) {
    console.log(`  LAN   : http://${ip}:${args.port}`);
  }
  if (triggerScheduler) {
    const scheds = triggerScheduler.getSchedules();
    const hooks = triggerScheduler.getWebhooks();
    console.log(`  Triggers: scheduler=on (mode=${args.mode}), ${scheds.length} schedule(s), ${hooks.length} webhook(s)`);
  } else {
    console.log(`  Triggers: scheduler=off`);
  }
  console.log(`\nReady for Nginx Proxy Manager (Forward Hostname/IP: ${lanIps[0] || '127.0.0.1'}, Port: ${args.port}).`);
});

server.on('close', () => {
  if (triggerScheduler) triggerScheduler.stop();
});

const shutdownServer = () => {
  if (triggerScheduler) triggerScheduler.stop();
  server.close(() => process.exit(0));
};
process.on('SIGINT', shutdownServer);
process.on('SIGTERM', shutdownServer);
