#!/usr/bin/env node
/**
 * AgenticWorkflow Skill Installer (Zero-Dependency)
 *
 * Installs the AgenticWorkflow authoring and execution skills:
 *   - skills/agenticworkflow-author/SKILL.md  (create, edit, validate workflow YAML)
 *   - skills/agenticworkflow-runner/SKILL.md  (execute, resume, orchestrate workflow YAML)
 *
 * Usage:
 *   node scripts/install-skill.mjs                               # Auto-detect installed providers (project scope)
 *   node scripts/install-skill.mjs --all                         # Install for all supported providers (project scope)
 *   node scripts/install-skill.mjs --all --global                # Install globally (~/.claude, ~/.gemini, ~/.kiro, ...)
 *   node scripts/install-skill.mjs --provider kiro --target .    # Install for specific provider(s)
 *   node scripts/install-skill.mjs --skill author --all          # Install only author (or runner, or all)
 *   node scripts/install-skill.mjs --all --dry-run               # Preview without writing files
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

export const SKILL_CATALOG = {
  author: {
    id: 'agenticworkflow-author',
    label: 'Author (create/edit/validate)',
    src: path.join(ROOT, 'skills', 'agenticworkflow-author', 'SKILL.md'),
  },
  runner: {
    id: 'agenticworkflow-runner',
    label: 'Runner (execute/orchestrate)',
    src: path.join(ROOT, 'skills', 'agenticworkflow-runner', 'SKILL.md'),
  },
};

export const PROVIDER_SKILL_TARGETS = {
  'claude-code': {
    name: 'Claude Code',
    project: (targetDir, skillId) => path.join(targetDir, '.claude', 'skills', skillId, 'SKILL.md'),
    global: (home, skillId) => path.join(home, '.claude', 'skills', skillId, 'SKILL.md'),
    detect: (home) => fs.existsSync(path.join(home, '.claude')),
  },
  antigravity: {
    name: 'Antigravity',
    project: (targetDir, skillId) => path.join(targetDir, '.agents', 'skills', skillId, 'SKILL.md'),
    global: (home, skillId) => path.join(home, '.gemini', 'config', 'skills', skillId, 'SKILL.md'),
    detect: (home) => fs.existsSync(path.join(home, '.gemini', 'antigravity-cli')) || fs.existsSync(path.join(home, '.gemini', 'config')),
  },
  kiro: {
    name: 'Kiro',
    project: (targetDir, skillId) => path.join(targetDir, '.kiro', 'steering', `${skillId}.md`),
    global: (home, skillId) => path.join(home, '.kiro', 'steering', `${skillId}.md`),
    detect: (home) => fs.existsSync(path.join(home, '.kiro')),
  },
  codex: {
    name: 'Codex CLI',
    project: (targetDir, skillId) => path.join(targetDir, '.codex', 'skills', skillId, 'SKILL.md'),
    global: (home, skillId) => path.join(home, '.codex', 'skills', skillId, 'SKILL.md'),
    detect: (home) => fs.existsSync(path.join(home, '.codex')),
  },
  opencode: {
    name: 'OpenCode',
    project: (targetDir, skillId) => path.join(targetDir, '.opencode', 'skills', skillId, 'SKILL.md'),
    global: (home, skillId) => path.join(home, '.config', 'opencode', 'skills', skillId, 'SKILL.md'),
    detect: (home) => fs.existsSync(path.join(home, '.config', 'opencode')),
  },
  hermes: {
    name: 'Hermes Agent',
    project: (targetDir, skillId) => path.join(targetDir, '.hermes', 'skills', skillId, 'SKILL.md'),
    global: (home, skillId) => path.join(home, '.hermes', 'skills', skillId, 'SKILL.md'),
    detect: (home) => fs.existsSync(path.join(home, '.hermes')),
  },
};

function parseArgs(argv) {
  const args = {
    runtime: 'auto',
    scope: 'project',
    skill: 'all',
    target: process.cwd(),
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if ((a === '--runtime' || a === '--provider' || a === '-r' || a === '-p') && argv[i + 1]) args.runtime = argv[++i];
    else if (a === '--all') args.runtime = 'all';
    else if ((a === '--scope' || a === '-s') && argv[i + 1]) args.scope = argv[++i];
    else if ((a === '--skill' || a === '-k') && argv[i + 1]) args.skill = argv[++i];
    else if ((a === '--target' || a === '-t') && argv[i + 1]) args.target = path.resolve(argv[++i]);
    else if (a === '--global' || a === '-g') args.scope = 'global';
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--help' || a === '-h') args.help = true;
  }
  return args;
}

function printHelp() {
  console.log(`
AgenticWorkflow Skill Installer

Installs agenticworkflow-author (create/edit/validate) and agenticworkflow-runner
(execute/orchestrate) into your AI coding provider's native skill directory.

Usage:
  node scripts/install-skill.mjs [options]

Options:
  --all                         Shorthand for --provider all
  -p, --provider <id|auto|all>  Target provider(s): auto, all, or comma-separated:
                                ${Object.keys(PROVIDER_SKILL_TARGETS).join(', ')}
  -k, --skill <all|author|runner> Which skill(s) to install (default: all)
  -s, --scope <project|global>  Install into project (default) or user home (~)
  -g, --global                  Shorthand for --scope global
  -t, --target <dir>            Project root directory (default: current directory)
  --dry-run                     Preview destination paths without writing files
  -h, --help                    Show this help message
`);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  if (args.scope !== 'project' && args.scope !== 'global') {
    console.error(`Error: Invalid --scope "${args.scope}". Use "project" or "global".`);
    process.exit(1);
  }

  let selectedSkills = [];
  if (args.skill === 'all') {
    selectedSkills = Object.values(SKILL_CATALOG);
  } else {
    const keys = args.skill.split(',').map((s) => s.trim()).filter(Boolean);
    for (const k of keys) {
      if (!SKILL_CATALOG[k]) {
        console.error(`Error: Unknown --skill "${k}". Use "all", "author", or "runner".`);
        process.exit(1);
      }
      selectedSkills.push(SKILL_CATALOG[k]);
    }
  }

  for (const sk of selectedSkills) {
    if (!fs.existsSync(sk.src)) {
      console.error(`Error: Skill source not found at ${sk.src}`);
      process.exit(1);
    }
  }

  const home = os.homedir();
  let selectedRuntimes = [];

  if (args.runtime === 'all') {
    selectedRuntimes = Object.keys(PROVIDER_SKILL_TARGETS);
  } else if (args.runtime === 'auto') {
    const envPath = path.join(ROOT, 'env-profile.json');
    if (fs.existsSync(envPath)) {
      try {
        const env = JSON.parse(fs.readFileSync(envPath, 'utf8'));
        if (Array.isArray(env.detectedRuntimes)) {
          selectedRuntimes = env.detectedRuntimes.filter((id) => PROVIDER_SKILL_TARGETS[id]);
        }
      } catch (_) {}
    }
    if (selectedRuntimes.length === 0) {
      selectedRuntimes = Object.entries(PROVIDER_SKILL_TARGETS)
        .filter(([, cfg]) => cfg.detect(home))
        .map(([id]) => id);
    }
    if (selectedRuntimes.length === 0) {
      console.log('No local providers auto-detected. Pass --provider <id> or --all.');
      console.log(`Available providers: ${Object.keys(PROVIDER_SKILL_TARGETS).join(', ')}`);
      return;
    }
  } else {
    selectedRuntimes = args.runtime
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const rt of selectedRuntimes) {
      if (!PROVIDER_SKILL_TARGETS[rt]) {
        console.error(`Error: Unknown provider "${rt}". Available: ${Object.keys(PROVIDER_SKILL_TARGETS).join(', ')}, auto, all`);
        process.exit(1);
      }
    }
  }

  console.log(`\nAgenticWorkflow Skill Installer`);
  console.log(`Skills   : ${selectedSkills.map((s) => s.id).join(', ')}`);
  console.log(`Scope    : ${args.scope}${args.scope === 'project' ? ` (${args.target})` : ` (${home})`}${args.dryRun ? ' [DRY RUN]' : ''}`);
  console.log(`Providers: ${selectedRuntimes.join(', ')}\n`);

  for (const rt of selectedRuntimes) {
    const cfg = PROVIDER_SKILL_TARGETS[rt];
    for (const sk of selectedSkills) {
      const dest = args.scope === 'global' ? cfg.global(home, sk.id) : cfg.project(args.target, sk.id);
      console.log(`  [${args.dryRun ? 'DRY-RUN' : 'INSTALL'}] ${cfg.name.padEnd(13)} ${sk.id.padEnd(21)} -> ${dest}`);
      if (!args.dryRun) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, fs.readFileSync(sk.src, 'utf8'), 'utf8');
      }
    }
  }

  console.log(`\n${args.dryRun ? 'Dry run complete (no files written).' : 'Done! Your agent(s) can now author and run AgenticWorkflow YAML files.'}`);
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  main();
}
