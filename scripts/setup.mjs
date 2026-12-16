#!/usr/bin/env node
/**
 * AgenticWorkflow — Selective / One-Shot Setup Bootstrapper (Zero-Dependency)
 *
 * Sets up ONLY the components you need (supports sparse checkouts cleanly):
 *   node scripts/setup.mjs                     # auto-detect available surfaces
 *   node scripts/setup.mjs --only web          # Web Studio + env detection + skills
 *   node scripts/setup.mjs --only herdr        # Herdr GPUI mods + skills (skips Paseo)
 *   node scripts/setup.mjs --only paseo        # Paseo plugin only (skips Herdr)
 *   node scripts/setup.mjs --only skills       # Author & runner skills only
 *   node scripts/setup.mjs --only herdr,skills --global
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { syncCore } from './sync-core.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = {
    only: null, // Set<string> | null
    target: null,
    global: false,
    dryRun: false,
    skipHerdr: false,
    skipPaseo: false,
    skipSkills: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--only' && argv[i + 1]) {
      const parts = argv[++i]
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      opts.only = parts.includes('all') ? null : new Set(parts);
    } else if ((a === '-t' || a === '--target') && argv[i + 1]) opts.target = path.resolve(argv[++i]);
    else if (a === '--global') opts.global = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--skip-herdr') opts.skipHerdr = true;
    else if (a === '--skip-paseo') opts.skipPaseo = true;
    else if (a === '--skip-skills') opts.skipSkills = true;
  }
  return opts;
}

function printHelp() {
  console.log(`AgenticWorkflow One-Shot Setup

Usage:
  node scripts/setup.mjs [options]

Options:
      --only <list>    Comma-separated targets: web, herdr, paseo, skills, all (default: auto)
  -t, --target <dir>   Target project directory for skills (default: repo root)
      --global         Install author & runner skills globally (~/.claude, ~/.kiro, etc.)
      --dry-run        Preview actions without modifying external apps or files
      --skip-skills    Skip agent skill installation
      --skip-herdr     Skip Herdr GPUI mod installation
      --skip-paseo     Skip Paseo plugin installation/reload
  -h, --help           Show this help message
`);
}

function runStep(label, cmd, args, { cwd = ROOT, dryRun = false } = {}) {
  if (dryRun) {
    console.log(`  [DRY-RUN] ${label}: ${cmd} ${args.join(' ')}`);
    return { ok: true, skipped: true };
  }
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.status === 0) {
    console.log(`  [OK]   ${label}`);
    return { ok: true, stdout: res.stdout || '' };
  }
  const errLine = (res.stderr || res.stdout || '').trim().split(/\r?\n/)[0] || `exit ${res.status}`;
  console.log(`  [WARN] ${label}: ${errLine}`);
  return { ok: false, error: errLine };
}

function findBinaryPath(name, extraPaths = []) {
  for (const p of extraPaths) {
    if (p && fs.existsSync(p)) return p;
  }
  const cmd = process.platform === 'win32' ? 'where' : 'which';
  const res = spawnSync(cmd, [name], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (res.status === 0 && res.stdout) {
    const first = res.stdout.trim().split(/\r?\n/)[0];
    if (first && fs.existsSync(first)) return first;
  }
  return null;
}

function resolveCargoBin() {
  const exe = process.platform === 'win32' ? 'cargo.exe' : 'cargo';
  return findBinaryPath(exe, [
    path.join(os.homedir(), '.cargo', 'bin', exe),
  ]);
}

function ensureAwfBinary({ dryRun = false } = {}) {
  const isWin = process.platform === 'win32';
  const exe = isWin ? 'awf.exe' : 'awf';
  const localBinDir = path.join(os.homedir(), '.local', 'bin');
  const installedBin = path.join(localBinDir, exe);
  const releaseBin = path.join(ROOT, 'rust', 'target', 'release', exe);
  const cargoManifest = path.join(ROOT, 'rust', 'Cargo.toml');

  const existing = findBinaryPath(exe, [
    process.env.AWF_BIN,
    installedBin,
    releaseBin,
  ]);
  if (existing) {
    console.log(`  [OK]   awf binary (${existing})`);
    return existing;
  }

  if (!fs.existsSync(cargoManifest)) {
    console.log('  [WARN] awf binary not found and rust/Cargo.toml missing; build awf or add it to PATH.');
    return null;
  }

  const cargo = resolveCargoBin();
  if (!cargo) {
    console.log('  [WARN] Rust cargo not found; install Rust from https://rustup.rs and build awf.');
    return null;
  }

  const build = runStep(
    'Build awf Rust binary (release)',
    cargo,
    ['build', '--release', '--manifest-path', cargoManifest],
    { dryRun }
  );
  if (dryRun) return installedBin;
  if (!build.ok || !fs.existsSync(releaseBin)) return null;

  fs.mkdirSync(localBinDir, { recursive: true });
  fs.copyFileSync(releaseBin, installedBin);
  if (!isWin) {
    try { fs.chmodSync(installedBin, 0o755); } catch (_) {}
  }
  console.log(`  [OK]   Installed awf binary -> ${installedBin}`);
  return installedBin;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  const wants = (name) => !opts.only || opts.only.has(name);
  const hasCore = fs.existsSync(path.join(ROOT, 'core/builder-core.js'));
  const hasWeb = fs.existsSync(path.join(ROOT, 'index.html'));
  const hasHerdrSrc = fs.existsSync(path.join(ROOT, 'herdr-mods'));
  const hasPaseoSrc = fs.existsSync(path.join(ROOT, 'paseo-plugin'));
  const hasSkillsSrc = fs.existsSync(path.join(ROOT, 'skills'));

  const modeLabel = opts.only ? Array.from(opts.only).join(', ') : 'auto';
  console.log(`\nAgenticWorkflow Setup (mode=${modeLabel})${opts.dryRun ? ' [DRY RUN]' : ''}`);
  console.log(`Repository: ${ROOT}\n`);

  // 1. Sync core/ single source of truth (respects sparse checkouts)
  if (hasCore && (wants('web') || wants('herdr') || wants('paseo'))) {
    if (opts.dryRun) {
      const chk = syncCore({ checkOnly: true, quiet: true });
      console.log(`  [${chk.ok ? 'OK' : 'SYNC'}] core/ single source of truth (${chk.ok ? 'in sync' : `would sync ${chk.drifted.length} target(s)`})`);
    } else {
      syncCore({ checkOnly: false, quiet: true });
      console.log('  [OK]   Synced core/ to present platform targets');
    }
  }

  // 2. Ensure compiled awf Rust binary is available
  const awfBin = ensureAwfBinary({ dryRun: opts.dryRun });

  // 3. Detect host runtimes, models, agents, and workspace lists (needed by Web & Herdr)
  if ((wants('web') || wants('herdr')) && awfBin) {
    runStep(
      'Detect runtimes & generate env-profile.json',
      awfBin,
      ['env', '--project', opts.target || ROOT, '--out', path.join(ROOT, 'env-profile.json')],
      { dryRun: opts.dryRun }
    );
  }

  // 4. Install author & runner skills for detected providers
  if (!opts.skipSkills && hasSkillsSrc && awfBin && (wants('skills') || wants('web') || wants('herdr') || !opts.only)) {
    const skillArgs = ['install', 'skill'];
    if (opts.global) skillArgs.push('--global');
    else if (opts.target) skillArgs.push('--target', opts.target);
    if (opts.dryRun) skillArgs.push('--dry-run');
    runStep('Install agenticworkflow-author & runner skills', awfBin, skillArgs, { dryRun: false });
  }

  // 5. Herdr GPUI mods
  const herdrHome = process.env.HERDR_APP_HOME || path.join(os.homedir(), '.config', 'herdr-app');
  if (!opts.skipHerdr && wants('herdr') && hasHerdrSrc) {
    if (fs.existsSync(herdrHome)) {
      runStep(
        'Install Herdr GPUI mods (Canvas + Builder)',
        process.execPath,
        [path.join(ROOT, 'scripts', 'install-herdr-mods.mjs')],
        { dryRun: opts.dryRun }
      );
    } else {
      console.log('  [SKIP] Herdr App not detected (~/.config/herdr-app not found)');
    }
  }

  // 6. Paseo plugin
  if (!opts.skipPaseo && wants('paseo') && hasPaseoSrc) {
    if (findBinaryPath('paseo')) {
      const pluginDir = path.join(ROOT, 'paseo-plugin');
      const reloaded = runStep('Reload Paseo plugin (agenticworkflow)', 'paseo', ['plugin', 'reload', 'agenticworkflow'], {
        dryRun: opts.dryRun,
      });
      if (!reloaded.ok && !opts.dryRun) {
        runStep('Install Paseo plugin from local path', 'paseo', ['plugin', 'install', pluginDir], {
          dryRun: opts.dryRun,
        });
      }
    } else {
      console.log('  [SKIP] Paseo CLI not detected on PATH');
    }
  }

  if (wants('web') && hasWeb) {
    const awfCmd = awfBin || 'awf';
    console.log('\nWeb Studio ready! Start anytime with:');
    console.log(`  "${awfCmd}" serve --port 9090`);
  }
  console.log('');
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
