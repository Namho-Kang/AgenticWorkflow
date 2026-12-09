#!/usr/bin/env node
/**
 * AgentWorkflow v0.4 Universal Skill Installer (Zero-Dependency)
 *
 * Installs the universal AgentWorkflow interpreter skill (skills/agentworkflow/SKILL.md)
 * into each provider's native skills / steering directory.
 *
 * Usage:
 *   node scripts/install-skill.mjs                           # Auto-detect installed providers (project scope)
 *   node scripts/install-skill.mjs --scope global            # Install globally (~/.claude, ~/.gemini, ~/.kiro, ...)
 *   node scripts/install-skill.mjs --runtime kiro --target . # Install for a specific provider into target project
 *   node scripts/install-skill.mjs --runtime all --dry-run   # Preview all provider paths without writing
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const SKILL_SRC = path.join(ROOT, 'skills', 'agentworkflow', 'SKILL.md');

export const PROVIDER_SKILL_TARGETS = {
  'claude-code': {
    name: 'Claude Code',
    project: (targetDir) => path.join(targetDir, '.claude', 'skills', 'agentworkflow', 'SKILL.md'),
    global: (home) => path.join(home, '.claude', 'skills', 'agentworkflow', 'SKILL.md'),
    detect: (home) => fs.existsSync(path.join(home, '.claude')),
  },
  antigravity: {
    name: 'Antigravity',
    project: (targetDir) => path.join(targetDir, '.agents', 'skills', 'agentworkflow', 'SKILL.md'),
    global: (home) => path.join(home, '.gemini', 'config', 'skills', 'agentworkflow', 'SKILL.md'),
    detect: (home) => fs.existsSync(path.join(home, '.gemini', 'antigravity-cli')) || fs.existsSync(path.join(home, '.gemini', 'config')),
  },
  kiro: {
    name: 'Kiro',
    project: (targetDir) => path.join(targetDir, '.kiro', 'steering', 'agentworkflow.md'),
    global: (home) => path.join(home, '.kiro', 'steering', 'agentworkflow.md'),
    detect: (home) => fs.existsSync(path.join(home, '.kiro')),
  },
  codex: {
    name: 'Codex CLI',
    project: (targetDir) => path.join(targetDir, '.codex', 'skills', 'agentworkflow', 'SKILL.md'),
    global: (home) => path.join(home, '.codex', 'skills', 'agentworkflow', 'SKILL.md'),
    detect: (home) => fs.existsSync(path.join(home, '.codex')),
  },
  opencode: {
    name: 'OpenCode',
    project: (targetDir) => path.join(targetDir, '.opencode', 'skills', 'agentworkflow', 'SKILL.md'),
    global: (home) => path.join(home, '.config', 'opencode', 'skills', 'agentworkflow', 'SKILL.md'),
    detect: (home) => fs.existsSync(path.join(home, '.config', 'opencode')),
  },
  hermes: {
    name: 'Hermes Agent',
    project: (targetDir) => path.join(targetDir, '.hermes', 'skills', 'agentworkflow', 'SKILL.md'),
    global: (home) => path.join(home, '.hermes', 'skills', 'agentworkflow', 'SKILL.md'),
    detect: (home) => fs.existsSync(path.join(home, '.hermes')),
  },
};

function parseArgs(argv) {
  const args = {
    runtime: 'auto',
    scope: 'project',
    target: process.cwd(),
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if ((a === '--runtime' || a === '-r') && argv[i + 1]) args.runtime = argv[++i];
    else if ((a === '--scope' || a === '-s') && argv[i + 1]) args.scope = argv[++i];
    else if ((a === '--target' || a === '-t') && argv[i + 1]) args.target = path.resolve(argv[++i]);
    else if (a === '--global' || a === '-g') args.scope = 'global';
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--help' || a === '-h') args.help = true;
  }
  return args;
}

function printHelp() {
  console.log(`
AgentWorkflow v0.4 Universal Skill Installer

Installs skills/agentworkflow/SKILL.md so your AI agent knows how to interpret
and execute any AgentWorkflow v0.4 YAML file.

Usage:
  node scripts/install-skill.mjs [options]

Options:
  -r, --runtime <id|auto|all>  Target provider: auto (detected on host), all,
                               or one of: ${Object.keys(PROVIDER_SKILL_TARGETS).join(', ')}
  -s, --scope <project|global> Install into current project (default) or user home (~)
  -g, --global                 Shorthand for --scope global
  -t, --target <dir>           Project root directory (default: current directory)
  --dry-run                    Preview destination paths without writing files
  -h, --help                   Show this help message
`);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  if (!fs.existsSync(SKILL_SRC)) {
    console.error(`Error: Skill source not found at ${SKILL_SRC}`);
    process.exit(1);
  }
  if (args.scope !== 'project' && args.scope !== 'global') {
    console.error(`Error: Invalid --scope "${args.scope}". Use "project" or "global".`);
    process.exit(1);
  }

  const home = os.homedir();
  const skillContent = fs.readFileSync(SKILL_SRC, 'utf8');
  let selectedRuntimes = [];

  if (args.runtime === 'all') {
    selectedRuntimes = Object.keys(PROVIDER_SKILL_TARGETS);
  } else if (args.runtime === 'auto') {
    // Prefer env-profile.json if available, otherwise probe home directories directly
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
      console.log('No local providers auto-detected. Pass --runtime <id> or --runtime all.');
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
        console.error(`Error: Unknown runtime "${rt}". Available: ${Object.keys(PROVIDER_SKILL_TARGETS).join(', ')}, auto, all`);
        process.exit(1);
      }
    }
  }

  console.log(`\nAgentWorkflow v0.4 Universal Skill Installer`);
  console.log(`Scope    : ${args.scope}${args.scope === 'project' ? ` (${args.target})` : ` (${home})`}${args.dryRun ? ' [DRY RUN]' : ''}`);
  console.log(`Providers: ${selectedRuntimes.join(', ')}\n`);

  for (const rt of selectedRuntimes) {
    const cfg = PROVIDER_SKILL_TARGETS[rt];
    const dest = args.scope === 'global' ? cfg.global(home) : cfg.project(args.target);
    console.log(`  [${args.dryRun ? 'DRY-RUN' : 'INSTALL'}] ${cfg.name.padEnd(13)} → ${dest}`);
    if (!args.dryRun) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, skillContent, 'utf8');
    }
  }

  console.log(`\n${args.dryRun ? 'Dry run complete (no files written).' : 'Done! Your agent(s) can now run any AgentWorkflow v0.4 YAML directly.'}`);
}

main();
