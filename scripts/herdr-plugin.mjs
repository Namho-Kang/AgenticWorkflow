#!/usr/bin/env node
/**
 * AgenticWorkflow Studio — Herdr Plugin Lifecycle Controller (Zero-Dependency)
 *
 * Invoked by Herdr via herdr-plugin.toml [[actions]]:
 *   node scripts/herdr-plugin.mjs start | stop | status | url | open | install-skills
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getHerdrStatus } from './herdr-bridge.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const CONFIG_DIR =
  process.env.HERDR_PLUGIN_CONFIG_DIR ||
  path.join(os.homedir(), '.config', 'herdr', 'plugins', 'agenticworkflow.studio');
const PID_FILE = path.join(CONFIG_DIR, 'studio.pid');
const LOG_FILE = path.join(CONFIG_DIR, 'studio.log');
const PORT = Number(process.env.AGENTICWORKFLOW_PORT || 9090);
const HOST = process.env.AGENTICWORKFLOW_HOST || '127.0.0.1';
const STUDIO_URL = `http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}`;

function ensureConfigDir() {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
}

function readPid() {
  if (!fs.existsSync(PID_FILE)) return null;
  const pid = parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10);
  if (!Number.isFinite(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return pid;
  } catch (_) {
    try { fs.unlinkSync(PID_FILE); } catch (_) {}
    return null;
  }
}

function cmdStart() {
  ensureConfigDir();
  const existing = readPid();
  if (existing) {
    console.log(JSON.stringify({ ok: true, alreadyRunning: true, pid: existing, url: STUDIO_URL }));
    return;
  }
  const outFd = fs.openSync(LOG_FILE, 'a');
  const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'serve.mjs'), '--host', HOST, '--port', String(PORT)], {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', outFd, outFd],
    env: { ...process.env },
  });
  child.unref();
  fs.writeFileSync(PID_FILE, `${child.pid}\n`, 'utf8');
  console.log(JSON.stringify({ ok: true, started: true, pid: child.pid, url: STUDIO_URL, log: LOG_FILE }));
}

function cmdStop() {
  const pid = readPid();
  if (!pid) {
    console.log(JSON.stringify({ ok: true, stopped: false, message: 'Studio is not running' }));
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch (_) {}
  try { fs.unlinkSync(PID_FILE); } catch (_) {}
  console.log(JSON.stringify({ ok: true, stopped: true, pid }));
}

function cmdStatus() {
  const pid = readPid();
  const herdr = getHerdrStatus();
  console.log(
    JSON.stringify(
      {
        studio: { running: Boolean(pid), pid, url: STUDIO_URL, log: LOG_FILE },
        herdr,
      },
      null,
      2
    )
  );
}

function cmdUrl() {
  console.log(STUDIO_URL);
}

function cmdOpen() {
  if (!readPid()) cmdStart();
  const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
  spawnSync(opener, [STUDIO_URL], { stdio: 'ignore' });
  console.log(JSON.stringify({ ok: true, opened: STUDIO_URL }));
}

function cmdInstallSkills() {
  const targetDir = process.env.HERDR_WORKSPACE_CWD || process.cwd();
  const res = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'install-skill.mjs'), '--all', '--target', targetDir], {
    encoding: 'utf8',
  });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exit(res.status ?? 0);
}

const verb = process.argv[2] || 'status';
if (verb === 'start') cmdStart();
else if (verb === 'stop') cmdStop();
else if (verb === 'status') cmdStatus();
else if (verb === 'url') cmdUrl();
else if (verb === 'open') cmdOpen();
else if (verb === 'install-skills') cmdInstallSkills();
else {
  console.error(`Unknown verb "${verb}". Use: start | stop | status | url | open | install-skills`);
  process.exit(1);
}
