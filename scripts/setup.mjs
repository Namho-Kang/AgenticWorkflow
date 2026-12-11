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

function hasBinary(name) {
  const res = spawnSync(process.platform === 'win32' ? 'where' : 'which', [name], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return res.status === 0;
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

  // 2. Detect host runtimes, models, agents, and workspace lists (needed by Web & Herdr)
  if ((wants('web') || wants('herdr')) && fs.existsSync(path.join(ROOT, 'scripts', 'detect-env.mjs'))) {
    runStep(
      'Detect runtimes & generate env-profile.json',
      process.execPath,
      [path.join(ROOT, 'scripts', 'detect-env.mjs'), '--project', opts.target || ROOT, '--out', path.join(ROOT, 'env-profile.json')],
      { dryRun: opts.dryRun }
    );
  }

  // 3. Install author & runner skills for detected providers
  if (!opts.skipSkills && hasSkillsSrc && (wants('skills') || wants('web') || wants('herdr') || !opts.only)) {
    const skillArgs = [path.join(ROOT, 'scripts', 'install-skill.mjs')];
    if (opts.global) skillArgs.push('--global');
    else if (opts.target) skillArgs.push('--target', opts.target);
    if (opts.dryRun) skillArgs.push('--dry-run');
    runStep('Install agenticworkflow-author & runner skills', process.execPath, skillArgs, { dryRun: false });
  }

  // 4. Herdr GPUI mods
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

  // 5. Paseo plugin
  if (!opts.skipPaseo && wants('paseo') && hasPaseoSrc) {
    if (hasBinary('paseo')) {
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
    console.log('\nWeb Studio ready! Start anytime with:');
    console.log(`  node "${path.join(ROOT, 'scripts', 'serve.mjs')}" --port 9090`);
  }
  console.log('');
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
