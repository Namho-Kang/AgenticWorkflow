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
import { scanAllRuntimeAgents } from './detect-env.mjs';
import { installWorkflowToTarget } from './install-workflow.mjs';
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

function expandUserPath(rawPath) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2));
  return s;
}

function readWorkflowEntryFromFile(fullPath, idPrefix = 'file:') {
  const content = fs.readFileSync(fullPath, 'utf8');
  const file = path.basename(fullPath);
  const stem = file.replace(/\.v\d+\.\d+\.ya?ml$|\.ya?ml$/i, '');
  const nameMatch = content.match(/^\s*name:\s*['"]?([^'"\n]+)['"]?\s*$/m);
  return {
    id: `${idPrefix}${fullPath}`,
    file,
    filePath: fullPath,
    folder: path.dirname(fullPath),
    name: nameMatch ? nameMatch[1].trim() : stem,
    yaml: content,
  };
}

function handleLocalWorkflowsApi(res) {
  const candidates = [
    path.join(ROOT, '.agenticWorkflows'),
    path.join(ROOT, 'local-workflows'),
  ];
  const workflows = [];
  const seen = new Set();
  try {
    for (const dir of candidates) {
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
      const files = fs
        .readdirSync(dir)
        .filter((f) => /\.ya?ml$/i.test(f))
        .sort();
      for (const file of files) {
        const fullPath = path.join(dir, file);
        if (seen.has(fullPath)) continue;
        seen.add(fullPath);
        const entry = readWorkflowEntryFromFile(fullPath, 'local:');
        workflows.push(entry);
      }
    }
    sendJson(res, 200, { workflows, cwd: ROOT });
  } catch (err) {
    sendJson(res, 500, { error: err.message, workflows: [] });
  }
}

function handleWorkflowsListApi(rawUrl, res) {
  try {
    const parsed = new URL(rawUrl, 'http://localhost');
    const rawDir = expandUserPath(parsed.searchParams.get('dir') || '');
    const baseDir = rawDir ? path.resolve(rawDir) : ROOT;
    if (!fs.existsSync(baseDir) || !fs.statSync(baseDir).isDirectory()) {
      sendJson(res, 404, { ok: false, error: `Directory not found: ${baseDir}`, workflows: [] });
      return;
    }

    const baseName = path.basename(baseDir);
    let scanDir = baseDir;
    let strictCheck = false;
    if (baseName !== '.agenticWorkflows' && baseName !== 'local-workflows') {
      const awfDir = path.join(baseDir, '.agenticWorkflows');
      if (fs.existsSync(awfDir) && fs.statSync(awfDir).isDirectory()) {
        scanDir = awfDir;
      } else {
        strictCheck = true;
      }
    }

    const workflows = [];
    const files = fs
      .readdirSync(scanDir)
      .filter((f) => /\.ya?ml$/i.test(f))
      .sort();
    for (const file of files) {
      const fullPath = path.join(scanDir, file);
      try {
        if (!fs.statSync(fullPath).isFile()) continue;
        const entry = readWorkflowEntryFromFile(fullPath, 'file:');
        if (strictCheck && !/kind\s*:\s*["']?AgenticWorkflow["']?/i.test(entry.yaml)) continue;
        workflows.push(entry);
      } catch {
        // skip unreadable file
      }
    }

    sendJson(res, 200, {
      ok: true,
      baseDir,
      folder: scanDir,
      workflows,
    });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err.message, workflows: [] });
  }
}

function handleAgentsApi(reqUrl, res) {
  try {
    const parsed = new URL(reqUrl, 'http://localhost');
    const rawDir = parsed.searchParams.get('dir') || '';
    const targetDir = rawDir.trim() ? path.resolve(expandUserPath(rawDir)) : ROOT;
    const scanned = scanAllRuntimeAgents(targetDir);
    sendJson(res, 200, { ok: true, ...scanned });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err.message, runtimes: {} });
  }
}

async function handleWorkflowInstallApi(req, res) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'Method not allowed' });
    return;
  }
  try {
    const raw = await readRequestBody(req);
    const body = raw ? JSON.parse(raw) : {};
    const yamlText = typeof body.yaml === 'string' ? body.yaml : '';
    const runtimeId = String(body.runtimeId || 'claude-code').trim();
    if (!yamlText.trim()) {
      sendJson(res, 400, { ok: false, error: 'Missing workflow YAML content' });
      return;
    }
    const rawTarget = expandUserPath(body.targetDir || '');
    let targetDir = rawTarget ? path.resolve(rawTarget) : ROOT;
    const baseName = path.basename(targetDir);
    if (baseName === '.agenticWorkflows' || baseName === 'local-workflows') {
      targetDir = path.dirname(targetDir);
    }
    const result = installWorkflowToTarget({
      doc: body.doc && typeof body.doc === 'object' ? body.doc : null,
      rawYaml: yamlText,
      runtimeId,
      targetDir,
    });
    // Also ensure author & runner skills are installed for this runtime in targetDir (best-effort)
    const skillProviders = new Set(['claude-code', 'codex', 'antigravity', 'opencode', 'hermes', 'kiro']);
    let skillsInstalled = false;
    if (skillProviders.has(runtimeId)) {
      try {
        const resSkill = spawnSync(
          process.execPath,
          [path.join(ROOT, 'scripts', 'install-skill.mjs'), '--provider', runtimeId, '--target', targetDir],
          { encoding: 'utf8', timeout: 8000 }
        );
        skillsInstalled = resSkill.status === 0;
      } catch {
        // ignore best-effort skill install
      }
    }
    sendJson(res, 200, { ok: true, ...result, skillsInstalled });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err.message });
  }
}

async function handleWorkflowSaveApi(req, res) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'Method not allowed' });
    return;
  }
  try {
    const raw = await readRequestBody(req);
    const body = raw ? JSON.parse(raw) : {};
    const yamlText = typeof body.yaml === 'string' ? body.yaml : '';
    if (!yamlText.trim()) {
      sendJson(res, 400, { ok: false, error: 'Missing workflow YAML content' });
      return;
    }

    let targetPath = '';
    if (body.filePath && String(body.filePath).trim()) {
      targetPath = path.resolve(expandUserPath(body.filePath));
      if (!/\.ya?ml$/i.test(targetPath)) targetPath = `${targetPath}.yaml`;
    } else {
      const rawBase = expandUserPath(body.dir || body.workingDir || '');
      if (!rawBase) {
        sendJson(res, 400, { ok: false, error: 'Missing target directory (dir or workingDir)' });
        return;
      }
      const baseDir = path.resolve(rawBase);
      const baseName = path.basename(baseDir);
      const targetFolder =
        baseName === '.agenticWorkflows' || baseName === 'local-workflows'
          ? baseDir
          : path.join(baseDir, '.agenticWorkflows');
      const slug =
        String(body.workflowId || 'workflow')
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, '-')
          .replace(/^-+|-+$/g, '') || 'workflow';
      targetPath = path.join(targetFolder, `${slug}.yaml`);
    }

    const folder = path.dirname(targetPath);
    fs.mkdirSync(folder, { recursive: true });
    const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    const normalizedYaml = yamlText.endsWith('\n') ? yamlText : `${yamlText}\n`;
    fs.writeFileSync(tmpPath, normalizedYaml, 'utf8');
    fs.renameSync(tmpPath, targetPath);

    if (!workflowScanDirs.includes(folder)) {
      workflowScanDirs.push(folder);
    }

    const entry = readWorkflowEntryFromFile(targetPath, 'file:');
    sendJson(res, 200, {
      ok: true,
      ...entry,
    });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err.message });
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

    // Optional Herdr bridge: only when caller explicitly opts in with useHerdr === true
    if (mode === 'live' && payload.useHerdr === true) {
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
const runEventHistory = new Map(); // runId -> envelope[] (capped replay buffer for SSE subscribers)
const runParentMap = new Map(); // subRunId -> rootRunId
const humanDecisions = new Map(); // `${runId}:${stepId}` -> { decision, comment, gateId, timestamp }
const pendingServerHumans = new Map(); // `${runId}:${stepId}` -> { resolve, gateId, workflowId, rootRunId }

function appendRunEventHistory(targetRunId, envelope) {
  if (!targetRunId || targetRunId === 'studio') return;
  let list = runEventHistory.get(targetRunId);
  if (!list) {
    list = [];
    runEventHistory.set(targetRunId, list);
    if (runEventHistory.size > 50) {
      const oldestKey = runEventHistory.keys().next().value;
      if (oldestKey) runEventHistory.delete(oldestKey);
    }
  }
  list.push(envelope);
  if (list.length > 500) list.splice(0, list.length - 500);
}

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
  appendRunEventHistory(runId, envelope);
  const parentRunId = runParentMap.get(runId);
  if (parentRunId && parentRunId !== runId) {
    appendRunEventHistory(parentRunId, envelope);
  }
  const frame = `event: ${type}\ndata: ${JSON.stringify(envelope)}\n\n`;
  for (const client of sseClients) {
    if (client.runId && client.runId !== runId && parentRunId !== client.runId) continue;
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
  if (runId && runEventHistory.has(runId)) {
    for (const ev of runEventHistory.get(runId)) {
      try {
        res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
      } catch (_) {
        return;
      }
    }
  }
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
    const key = `${runId}:${stepId}`;
    humanDecisions.set(key, record);
    const pending = pendingServerHumans.get(key);
    if (pending) {
      pendingServerHumans.delete(key);
      // Resolve server-side onHumanGate; workflow-runner emits gate.human_resolved via onEvent
      pending.resolve({
        decision: record.decision,
        comment: record.comment,
        input: { comment: record.comment },
      });
      const event = {
        protocolVersion: SPEC_VERSION,
        runId,
        timestamp: record.timestamp,
        ...(body.workflowId || pending.workflowId ? { workflowId: body.workflowId || pending.workflowId } : {}),
        stepId,
        type: 'gate.human_resolved',
        payload: { gateId: record.gateId, gateType: 'human', decision: record.decision, comment: record.comment },
      };
      sendJson(res, 200, { ok: true, resumed: true, event });
      return;
    }
    const event = emitProtocolEvent({
      runId,
      workflowId: body.workflowId || '',
      stepId,
      type: 'gate.human_resolved',
      payload: { gateId: record.gateId, gateType: 'human', decision: record.decision, comment: record.comment },
    });
    sendJson(res, 200, { ok: true, resumed: false, event });
  } catch (err) {
    sendJson(res, 400, { error: err.message });
  }
}

const activeServerRuns = new Map(); // runId -> AbortController

function handleRunAbortApi(runId, req, res) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return;
  }
  const ac = activeServerRuns.get(runId);
  if (ac) {
    activeServerRuns.delete(runId);
    try {
      ac.abort();
    } catch (_) {}
  }
  let released = 0;
  for (const [key, entry] of pendingServerHumans.entries()) {
    if (key.startsWith(`${runId}:`) || entry.rootRunId === runId) {
      pendingServerHumans.delete(key);
      try {
        entry.resolve({
          decision: 'abort',
          outcome: 'abort',
          comment: 'Aborted by user',
          input: { comment: 'Aborted by user' },
        });
      } catch (_) {}
      released += 1;
    }
  }
  sendJson(res, 200, { ok: true, runId, aborted: Boolean(ac), released });
}

// ---------------------------------------------------------------------------
// Checkpoint Persistence (<dir>/.agenticWorkflows/.runs/latest.json)
// ---------------------------------------------------------------------------

function resolveCheckpointDir(rawDir) {
  const trimmed = String(rawDir || '').trim();
  if (!trimmed) return ROOT;
  const homeDir = os.homedir();
  const expanded = trimmed === '~' ? homeDir : trimmed.startsWith('~/') ? path.join(homeDir, trimmed.slice(2)) : trimmed;
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(ROOT, expanded);
}

function getCheckpointFilePath(dir) {
  return path.join(dir, '.agenticWorkflows', '.runs', 'latest.json');
}

function normalizeWorkflowIdForMatch(id) {
  return String(id || '').replace(/^local:/, '').trim();
}

function readCheckpoint(dir, workflowId = '') {
  const cpPath = getCheckpointFilePath(dir);
  try {
    if (!fs.existsSync(cpPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(cpPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    const targetId = normalizeWorkflowIdForMatch(workflowId);
    if (targetId && normalizeWorkflowIdForMatch(parsed.workflowId) !== targetId) {
      return null;
    }
    return parsed;
  } catch (_) {
    return null;
  }
}

function writeCheckpointAtomic(dir, payload) {
  const target = getCheckpointFilePath(dir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const checkpoint = {
    workflowId: String(payload?.workflowId || ''),
    filePath: payload?.filePath ?? null,
    runId: String(payload?.runId || ''),
    mode: payload?.mode === 'live' ? 'live' : 'dry-run',
    status: String(payload?.status || 'running'),
    completedSteps: Array.isArray(payload?.completedSteps) ? payload.completedSteps.map(String) : [],
    stepStatus: payload?.stepStatus && typeof payload.stepStatus === 'object' ? payload.stepStatus : {},
    retryCounts: payload?.retryCounts && typeof payload.retryCounts === 'object' ? payload.retryCounts : {},
    stepRunCounts: payload?.stepRunCounts && typeof payload.stepRunCounts === 'object' ? payload.stepRunCounts : {},
    varValues: payload?.varValues && typeof payload.varValues === 'object' ? payload.varValues : {},
    updatedAt: payload?.updatedAt || new Date().toISOString(),
  };
  const tmpPath = `${target}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(checkpoint, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, target);
  return checkpoint;
}

async function handleCheckpointApi(rawUrl, req, res) {
  const parsed = new URL(rawUrl, 'http://localhost');
  if (req.method === 'GET') {
    const workflowId = (parsed.searchParams.get('workflowId') || '').trim();
    const dir = resolveCheckpointDir(parsed.searchParams.get('dir') || '');
    const checkpoint = readCheckpoint(dir, workflowId);
    sendJson(res, 200, { checkpoint: checkpoint || null });
    return;
  }
  if (req.method === 'POST') {
    try {
      const raw = await readRequestBody(req);
      const body = raw ? JSON.parse(raw) : {};
      const dir = resolveCheckpointDir(body.dir || body.workingDir || '');
      const checkpoint = writeCheckpointAtomic(dir, body);
      sendJson(res, 200, { ok: true, checkpoint });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }
  sendJson(res, 405, { error: 'Method not allowed' });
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

function resolveResumeStartStep(doc, checkpoint) {
  const steps = Array.isArray(doc?.steps) ? doc.steps.filter((s) => s && s.id) : [];
  if (steps.length === 0 || !checkpoint || typeof checkpoint !== 'object') return null;
  const completedSet = new Set(Array.isArray(checkpoint.completedSteps) ? checkpoint.completedSteps : []);
  if (completedSet.size === 0) return null;

  const stepMap = new Map(steps.map((s) => [s.id, s]));
  const cpStatus = checkpoint.stepStatus && typeof checkpoint.stepStatus === 'object' ? checkpoint.stepStatus : {};

  // 1. Prefer an incomplete step explicitly marked paused/running/failed in checkpoint
  for (const s of steps) {
    if (completedSet.has(s.id)) continue;
    const st = cpStatus[s.id];
    if (st === 'waiting_human' || st === 'running' || st === 'failed' || st === 'escalated') {
      return s.id;
    }
  }

  // 2. Walk on_pass graph from entry step skipping completed steps
  const entry =
    steps.find((s) => ['manual', 'schedule', 'webhook'].includes(s.trigger?.type)) ||
    steps[0];
  const visited = new Set();
  const queue = [entry.id];
  while (queue.length > 0) {
    const curId = queue.shift();
    if (!curId || visited.has(curId) || !stepMap.has(curId)) continue;
    visited.add(curId);
    if (!completedSet.has(curId)) return curId;
    const step = stepMap.get(curId);
    const rawPass = step.transitions?.on_pass;
    const passEdges = Array.isArray(rawPass) ? rawPass : rawPass && typeof rawPass === 'object' ? [rawPass] : [];
    for (const edge of passEdges) {
      if (!edge || typeof edge !== 'object') continue;
      if (Array.isArray(edge.parallel)) {
        for (const t of edge.parallel) {
          if (typeof t === 'string' && stepMap.has(t) && !visited.has(t)) queue.push(t);
        }
      }
      if (typeof edge.goto === 'string' && stepMap.has(edge.goto) && !visited.has(edge.goto)) {
        queue.push(edge.goto);
      }
    }
  }

  // 3. Fallback to first incomplete step in definition order
  const firstIncomplete = steps.find((s) => !completedSet.has(s.id));
  return firstIncomplete ? firstIncomplete.id : null;
}

function launchWorkflowAsync({
  workflow = null,
  doc = null,
  workflowId = null,
  workflowName = null,
  filePath = null,
  triggerType,
  mode,
  variables = {},
  payload = {},
  runtimeId = null,
  cwd = ROOT,
  startStepId = null,
  initialCompletedSteps = null,
  initialRetryCounts = null,
  initialStepRunCounts = null,
  useHerdr = false,
  resume = false,
  checkpoint = null,
  waitForHumanGate = false,
  persistCheckpoint = false,
}) {
  const targetDoc = doc || workflow?.doc || null;
  const targetInput = doc ? doc : workflow?.filePath;
  const wfId = String(workflowId || workflow?.id || targetDoc?.metadata?.id || 'workflow').trim();
  const wfName = String(workflowName || workflow?.name || targetDoc?.metadata?.name || wfId).trim();
  const wfFilePath = filePath || workflow?.filePath || null;
  const effectiveCwd = resolveCheckpointDir(cwd && cwd !== ROOT ? cwd : targetDoc?.workspace?.dir || '');

  const resumeCp = resume
    ? (checkpoint && typeof checkpoint === 'object' ? checkpoint : readCheckpoint(effectiveCwd, wfId))
    : null;
  const mergedVariables = {
    ...(resumeCp?.varValues && typeof resumeCp.varValues === 'object' ? resumeCp.varValues : {}),
    ...(variables && typeof variables === 'object' ? variables : {}),
  };
  const effectiveStartStepId = startStepId || (resumeCp ? resolveResumeStartStep(targetDoc, resumeCp) : null);

  const runId = `${triggerType}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const record = {
    runId,
    workflowId: wfId,
    workflowName: wfName,
    stepId: effectiveStartStepId || targetDoc?.steps?.[0]?.id || null,
    trigger: triggerType,
    mode,
    resumed: Boolean(resumeCp),
    startedAt: new Date().toISOString(),
    finishedAt: null,
    status: 'running',
    ok: null,
    error: null,
  };
  recordRecentRun(record);

  const seededCompleted = Array.isArray(resumeCp?.completedSteps)
    ? resumeCp.completedSteps
    : Array.isArray(initialCompletedSteps)
      ? initialCompletedSteps
      : [];
  const seededStepStatus = {
    ...(resumeCp?.stepStatus && typeof resumeCp.stepStatus === 'object' ? resumeCp.stepStatus : {}),
  };
  for (const id of seededCompleted) {
    if (!seededStepStatus[id]) seededStepStatus[id] = 'passed';
  }
  const cpState = {
    completedSteps: new Set(seededCompleted),
    stepStatus: seededStepStatus,
    retryCounts: {
      ...(resumeCp?.retryCounts && typeof resumeCp.retryCounts === 'object'
        ? resumeCp.retryCounts
        : initialRetryCounts && typeof initialRetryCounts === 'object'
          ? initialRetryCounts
          : {}),
    },
    stepRunCounts: {
      ...(resumeCp?.stepRunCounts && typeof resumeCp.stepRunCounts === 'object'
        ? resumeCp.stepRunCounts
        : initialStepRunCounts && typeof initialStepRunCounts === 'object'
          ? initialStepRunCounts
          : {}),
    },
  };

  const saveRunCheckpointSafe = (status) => {
    if (!persistCheckpoint) return;
    try {
      writeCheckpointAtomic(effectiveCwd, {
        workflowId: wfId,
        filePath: wfFilePath,
        runId,
        mode,
        status,
        completedSteps: Array.from(cpState.completedSteps),
        stepStatus: cpState.stepStatus,
        retryCounts: cpState.retryCounts,
        stepRunCounts: cpState.stepRunCounts,
        varValues: mergedVariables,
      });
    } catch (_) {
      // non-fatal checkpoint write failure
    }
  };

  const onEvent = (envelope) => {
    if (!envelope || !envelope.type) return;
    if (envelope.runId && envelope.runId !== runId && !runParentMap.has(envelope.runId)) {
      runParentMap.set(envelope.runId, runId);
    }
    forwardProtocolEvent(envelope);

    // Track root workflow events for server-side checkpoint persistence
    if (envelope.runId === runId) {
      const sid = envelope.stepId || '';
      const p = envelope.payload || {};
      if (envelope.type === 'run.started') {
        saveRunCheckpointSafe('running');
      } else if (envelope.type === 'step.started' && sid) {
        cpState.stepStatus[sid] = 'running';
        cpState.stepRunCounts[sid] = (Number(cpState.stepRunCounts[sid]) || 0) + 1;
        saveRunCheckpointSafe('running');
      } else if (envelope.type === 'gate.waiting_human' && sid) {
        cpState.stepStatus[sid] = 'waiting_human';
        saveRunCheckpointSafe('paused');
      } else if (envelope.type === 'step.passed' && sid) {
        cpState.stepStatus[sid] = 'passed';
        cpState.completedSteps.add(sid);
        saveRunCheckpointSafe('running');
      } else if (envelope.type === 'step.failed' && sid) {
        cpState.stepStatus[sid] = 'failed';
        saveRunCheckpointSafe('running');
      } else if (envelope.type === 'loop.retrying' && p.from && p.to) {
        cpState.retryCounts[`${p.from}->${p.to}`] = Number(p.attempt) || 1;
        saveRunCheckpointSafe('running');
      } else if (envelope.type === 'run.completed') {
        saveRunCheckpointSafe('completed');
      } else if (envelope.type === 'run.failed' || envelope.type === 'run.aborted') {
        saveRunCheckpointSafe(cpState.completedSteps.size > 0 ? 'paused' : 'failed');
      }
    }
  };

  const onHumanGate = waitForHumanGate
    ? ({ runId: gateRunId, workflowId: gateWfId, step, gate }) => {
        const effectiveGateRunId = gateRunId || runId;
        if (effectiveGateRunId !== runId && !runParentMap.has(effectiveGateRunId)) {
          runParentMap.set(effectiveGateRunId, runId);
        }
        const key = `${effectiveGateRunId}:${step.id}`;
        return new Promise((resolve) => {
          pendingServerHumans.set(key, {
            resolve,
            gateId: gate?.id || `${step.id}_approval`,
            workflowId: gateWfId || wfId,
            rootRunId: runId,
          });
        });
      }
    : null;

  const runAbortController = new AbortController();
  activeServerRuns.set(runId, runAbortController);

  const cleanupRunHumans = () => {
    activeServerRuns.delete(runId);
    for (const [k, entry] of pendingServerHumans.entries()) {
      if (k.startsWith(`${runId}:`) || entry.rootRunId === runId) {
        pendingServerHumans.delete(k);
      }
    }
  };

  executeWorkflowHeadless(targetInput, {
    mode,
    variables: mergedVariables,
    payload,
    runtimeId,
    cwd: effectiveCwd,
    useHerdr,
    runId,
    startStepId: effectiveStartStepId,
    initialCompletedSteps: Array.from(cpState.completedSteps),
    initialRetryCounts: cpState.retryCounts,
    initialStepRunCounts: cpState.stepRunCounts,
    signal: runAbortController.signal,
    onEvent,
    onHumanGate,
  })
    .then((result) => {
      cleanupRunHumans();
      record.finishedAt = new Date().toISOString();
      record.status = result.status;
      record.ok = result.ok;
      record.error = result.error || null;
      record.durationMs = result.durationMs;
    })
    .catch((err) => {
      cleanupRunHumans();
      record.finishedAt = new Date().toISOString();
      record.status = 'failed';
      record.ok = false;
      record.error = err.message;
    });

  return { runId, workflowId: wfId, resumed: Boolean(resumeCp), record };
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

async function handleInlineWorkflowRunApi(rawUrl, req, res) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return;
  }
  try {
    const raw = await readRequestBody(req);
    const body = raw ? JSON.parse(raw) : {};
    const parsedUrl = new URL(rawUrl, 'http://localhost');
    const inlineDoc = body.doc && typeof body.doc === 'object' && Array.isArray(body.doc.steps) && body.doc.steps.length > 0
      ? body.doc
      : null;
    const workflow = !inlineDoc && body.workflowId ? resolveWorkflowById(body.workflowId) : null;
    if (!inlineDoc && !workflow) {
      sendJson(res, 400, { ok: false, error: 'Missing workflow doc (with steps) or resolvable workflowId' });
      return;
    }

    const requestedMode = body.mode || parsedUrl.searchParams.get('mode') || req.headers['x-workflow-mode'];
    const mode = requestedMode === 'live' ? 'live' : requestedMode === 'dry-run' ? 'dry-run' : args.mode;
    const variables = body.variables && typeof body.variables === 'object' ? body.variables : {};
    const payload = body.payload && typeof body.payload === 'object' ? body.payload : {};
    const runtimeId = body.runtimeId || null;
    const cwd = body.workingDir ? resolveCheckpointDir(body.workingDir) : ROOT;

    const launched = launchWorkflowAsync({
      workflow,
      doc: inlineDoc,
      workflowId: body.workflowId || inlineDoc?.metadata?.id || workflow?.id || 'workflow',
      workflowName: inlineDoc?.metadata?.name || workflow?.name || null,
      triggerType: 'studio',
      mode,
      variables,
      payload,
      runtimeId,
      cwd,
      startStepId: body.startStepId || null,
      initialCompletedSteps: Array.isArray(body.initialCompletedSteps) ? body.initialCompletedSteps : null,
      initialRetryCounts: body.initialRetryCounts && typeof body.initialRetryCounts === 'object' ? body.initialRetryCounts : null,
      initialStepRunCounts: body.initialStepRunCounts && typeof body.initialStepRunCounts === 'object' ? body.initialStepRunCounts : null,
      useHerdr: body.useHerdr === true,
      resume: Boolean(body.resume),
      checkpoint: body.checkpoint && typeof body.checkpoint === 'object' ? body.checkpoint : null,
      waitForHumanGate: body.autoApproveHuman !== true,
      persistCheckpoint: body.persistCheckpoint !== false,
    });

    sendJson(res, 202, {
      ok: true,
      runId: launched.runId,
      workflowId: launched.workflowId,
      mode,
      resumed: launched.resumed,
    });
  } catch (err) {
    sendJson(res, 400, { ok: false, error: err.message });
  }
}

async function handleWorkflowRunApi(workflowIdParam, rawUrl, req, res) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return;
  }
  try {
    const raw = await readRequestBody(req);
    const body = raw ? JSON.parse(raw) : {};
    const inlineDoc = body.doc && typeof body.doc === 'object' && Array.isArray(body.doc.steps) && body.doc.steps.length > 0
      ? body.doc
      : null;
    const workflow = resolveWorkflowById(workflowIdParam);
    if (!workflow && !inlineDoc) {
      sendJson(res, 404, { ok: false, error: `Workflow not found: ${workflowIdParam}` });
      return;
    }

    const parsedUrl = new URL(rawUrl, 'http://localhost');
    const requestedMode = body.mode || parsedUrl.searchParams.get('mode') || req.headers['x-workflow-mode'];
    const mode = requestedMode === 'live' ? 'live' : requestedMode === 'dry-run' ? 'dry-run' : args.mode;
    const variables = body.variables && typeof body.variables === 'object' ? body.variables : {};
    const payload = body.payload && typeof body.payload === 'object' ? body.payload : {};
    const runtimeId = body.runtimeId || null;
    const cwd = body.workingDir ? resolveCheckpointDir(body.workingDir) : ROOT;

    const launched = launchWorkflowAsync({
      workflow,
      doc: inlineDoc,
      workflowId: body.workflowId || workflow?.id || inlineDoc?.metadata?.id || workflowIdParam,
      triggerType: 'api',
      mode,
      variables,
      payload,
      runtimeId,
      cwd,
      startStepId: body.startStepId || null,
      initialCompletedSteps: Array.isArray(body.initialCompletedSteps) ? body.initialCompletedSteps : null,
      initialRetryCounts: body.initialRetryCounts && typeof body.initialRetryCounts === 'object' ? body.initialRetryCounts : null,
      initialStepRunCounts: body.initialStepRunCounts && typeof body.initialStepRunCounts === 'object' ? body.initialStepRunCounts : null,
      useHerdr: body.useHerdr === true,
      resume: Boolean(body.resume),
      checkpoint: body.checkpoint && typeof body.checkpoint === 'object' ? body.checkpoint : null,
      waitForHumanGate: body.autoApproveHuman !== true,
      persistCheckpoint: body.persistCheckpoint !== false,
    });

    sendJson(res, 202, {
      ok: true,
      runId: launched.runId,
      workflowId: launched.workflowId,
      mode,
      resumed: launched.resumed,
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
    useHerdr: body?.useHerdr === true,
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
  if (urlPath === '/api/checkpoint') {
    handleCheckpointApi(rawUrl, req, res);
    return;
  }
  if (urlPath === '/api/triggers') {
    handleTriggersApi(res);
    return;
  }
  if (urlPath === '/api/workflows/run') {
    handleInlineWorkflowRunApi(rawUrl, req, res);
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
  const runAbortMatch = urlPath.match(/^\/api\/runs\/([^/]+)\/abort$/);
  if (runAbortMatch) {
    handleRunAbortApi(runAbortMatch[1], req, res);
    return;
  }
  if (urlPath === '/api/fs') {
    handleFsApi(rawUrl, res);
    return;
  }
  if (urlPath === '/api/agents') {
    handleAgentsApi(rawUrl, res);
    return;
  }
  if (urlPath === '/api/local-workflows') {
    handleLocalWorkflowsApi(res);
    return;
  }
  if (urlPath === '/api/workflows/list') {
    handleWorkflowsListApi(rawUrl, res);
    return;
  }
  if (urlPath === '/api/workflows/save') {
    handleWorkflowSaveApi(req, res);
    return;
  }
  if (urlPath === '/api/workflows/install') {
    handleWorkflowInstallApi(req, res);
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
