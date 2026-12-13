#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  resolveModelForRuntime,
  resolveEffortForRuntime,
  generateInstallPlan,
  mergeMarkedSection,
} from '../core/builder-core.js';
import { parseYaml } from '../core/yaml-core.js';

export {
  parseYaml,
  resolveModelForRuntime,
  resolveEffortForRuntime,
  generateInstallPlan,
  mergeMarkedSection,
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PROFILES_PATH = path.resolve(__dirname, '..', 'spec', 'runtime-profiles.json');

export function installWorkflowToTarget({
  doc,
  rawYaml,
  runtimeId,
  targetDir,
  profilesPath = DEFAULT_PROFILES_PATH,
}) {
  const registry = JSON.parse(fs.readFileSync(profilesPath, 'utf8'));
  const profile = registry.runtimes?.[runtimeId];
  if (!profile) {
    throw new Error(`Unknown runtime "${runtimeId}". Available: ${Object.keys(registry.runtimes || {}).join(', ')}`);
  }
  const parsedDoc = doc || parseYaml(rawYaml);
  if (!parsedDoc || !Array.isArray(parsedDoc.steps) || parsedDoc.steps.length === 0) {
    throw new Error('Workflow must define at least one step.');
  }
  const plan = generateInstallPlan(parsedDoc, rawYaml, profile);
  const targetRoot = path.resolve(targetDir || '.');
  const filesWritten = [];
  for (const file of plan.files) {
    const dest = path.join(targetRoot, file.path);
    let finalContent = file.content;
    if (file.mode === 'merge-section') {
      const existing = fs.existsSync(dest) ? fs.readFileSync(dest, 'utf8') : '';
      finalContent = mergeMarkedSection(existing, file.markerId, file.content);
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, finalContent, 'utf8');
    filesWritten.push(file.path);
  }
  return {
    wfId: plan.wfId,
    wfName: plan.wfName,
    runtimeId: profile.id,
    targetDir: targetRoot,
    filesWritten,
  };
}

// ---------------------------------------------------------------------------
// CLI entrypoint
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    runtime: null,
    workflow: 'examples/workflow.yaml',
    target: '.',
    profiles: DEFAULT_PROFILES_PATH,
    dryRun: false,
    print: false,
    skipValidate: false,
    listRuntimes: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--list-runtimes') opts.listRuntimes = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--print') opts.print = true;
    else if (arg === '--skip-validate') opts.skipValidate = true;
    else if (arg === '-r' || arg === '--runtime') opts.runtime = argv[++i];
    else if (arg === '-w' || arg === '--workflow') opts.workflow = argv[++i];
    else if (arg === '-t' || arg === '--target') opts.target = argv[++i];
    else if (arg === '-p' || arg === '--profiles') opts.profiles = argv[++i];
    else {
      console.error(`Unknown option: ${arg}`);
      process.exit(1);
    }
  }
  return opts;
}

function printHelp(runtimes) {
  console.log(`AgenticWorkflow Local Runtime Installer

Usage:
  node scripts/install-workflow.mjs --runtime <id> [options]

Options:
  -r, --runtime <id>      Target runtime (${Object.keys(runtimes).join(', ')})
  -w, --workflow <path>   Workflow YAML path (default: ./examples/workflow.yaml)
  -t, --target <dir>      Target project directory (default: .)
  -p, --profiles <path>   Custom runtime-profiles.json path
      --dry-run           Preview files and Model/Effort mapping without writing
      --print             Print generated file contents (with --dry-run)
      --skip-validate     Skip pre-install workflow validation checks
      --list-runtimes     List all supported runtimes and capabilities
  -h, --help              Show this help message
`);
}

function printRuntimes(runtimes) {
  console.log('Supported AgenticWorkflow Runtimes:\n');
  for (const r of Object.values(runtimes)) {
    console.log(`  ${r.id.padEnd(13)} ${r.name}`);
    console.log(`    Models : ${r.models.join(', ')}`);
    console.log(`    Efforts: ${r.efforts.join(', ')}`);
    console.log(`    Install: ${r.install.summary}\n`);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const registry = JSON.parse(fs.readFileSync(opts.profiles, 'utf8'));
  const runtimes = registry.runtimes;

  if (opts.listRuntimes) {
    printRuntimes(runtimes);
    return;
  }
  if (opts.help || !opts.runtime) {
    printHelp(runtimes);
    process.exit(opts.help ? 0 : 1);
  }

  const profile = runtimes[opts.runtime];
  if (!profile) {
    console.error(`Error: Unknown runtime "${opts.runtime}". Available: ${Object.keys(runtimes).join(', ')}`);
    process.exit(1);
  }

  const workflowFullPath = path.resolve(opts.workflow);
  if (!fs.existsSync(workflowFullPath)) {
    console.error(`Error: Workflow file not found: ${workflowFullPath}`);
    process.exit(1);
  }

  const rawYaml = fs.readFileSync(workflowFullPath, 'utf8');
  const doc = parseYaml(rawYaml);
  if (!doc || !Array.isArray(doc.steps) || doc.steps.length === 0) {
    console.error('Error: Failed to parse steps from workflow YAML.');
    process.exit(1);
  }

  if (!opts.skipValidate) {
    const { validateWorkflowDoc } = await import('./validate-workflow.mjs');
    const diagnostics = validateWorkflowDoc(doc, { registry, runtimeId: profile.id });
    const errors = diagnostics.filter((d) => d.severity === 'error');
    const warnings = diagnostics.filter((d) => d.severity === 'warning');
    if (errors.length > 0) {
      console.error(`\nValidation failed (${errors.length} error${errors.length === 1 ? '' : 's'}) — aborting install (use --skip-validate to override):`);
      for (const e of errors) {
        console.error(`  ERROR [${e.code}] ${e.path} — ${e.message}`);
      }
      process.exit(1);
    }
    if (warnings.length > 0) {
      console.log(`\nValidation warnings (${warnings.length}):`);
      for (const w of warnings) {
        console.log(`  WARN  [${w.code}] ${w.path} — ${w.message}`);
      }
    }
  }

  const plan = generateInstallPlan(doc, rawYaml, profile);
  const targetRoot = path.resolve(opts.target);

  console.log(`\nAgenticWorkflow Installer → ${profile.name} (${profile.id})`);
  console.log(`Workflow : ${plan.wfName} (${plan.wfId})`);
  console.log(`Target   : ${targetRoot}${opts.dryRun ? ' [DRY RUN]' : ''}\n`);

  console.log('Resolved Step Mapping:');
  for (const { step, model, effort } of plan.stepResolutions) {
    const mNote = model.mappedFrom ? ` ← ${model.mappedFrom}` : '';
    const eNote = effort.mappedFrom ? ` ← ${effort.mappedFrom}` : '';
    console.log(`  - ${step.id.padEnd(16)} model=${model.value}${mNote}  |  effort=${effort.value}${eNote}`);
  }
  console.log('');

  for (const file of plan.files) {
    const dest = path.join(targetRoot, file.path);
    let finalContent = file.content;
    let actionLabel = 'WRITE';

    if (file.mode === 'merge-section') {
      const existing = fs.existsSync(dest) ? fs.readFileSync(dest, 'utf8') : '';
      finalContent = mergeMarkedSection(existing, file.markerId, file.content);
      actionLabel = existing ? 'UPDATE' : 'CREATE';
    }

    if (opts.dryRun) {
      console.log(`  [${actionLabel}] ${file.path}`);
      if (opts.print) {
        console.log('  ------------------------------------------------------------');
        console.log(finalContent.split('\n').map((l) => `  | ${l}`).join('\n'));
        console.log('  ------------------------------------------------------------');
      }
    } else {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, finalContent, 'utf8');
      console.log(`  [${actionLabel}] ${file.path}`);
    }
  }

  console.log(opts.dryRun ? '\nDry run complete (no files written).' : '\nInstallation complete.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
