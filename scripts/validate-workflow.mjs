#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_EFFORTS,
  ALLOWED_MODEL_POLICIES,
  ALLOWED_STEP_KEYS,
  ALLOWED_TOP_KEYS,
  ALLOWED_TRIGGER_TYPES,
  ALLOWED_VER_TYPES,
  ESCALATE_EFFORTS,
  RUNTIME_REGISTRY,
  SPEC_VERSION,
  SPEC_VERSION_PATTERN,
  STEP_ID_PATTERN,
  TERMINAL_STATES,
} from '../core/spec-meta.js';
import { parseYaml, validateWorkflowDoc as coreValidateWorkflowDoc } from '../core/yaml-core.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PROFILES_PATH = path.resolve(__dirname, '..', 'spec', 'runtime-profiles.json');

/**
 * Full static + semantic + graph validator for AgenticWorkflow documents.
 * Delegates to core/yaml-core.js with canonical rules from core/spec-meta.js.
 */
export function validateWorkflowDoc(doc, { registry = RUNTIME_REGISTRY, runtimeId = null } = {}) {
  return coreValidateWorkflowDoc(doc, {
    registry: registry || RUNTIME_REGISTRY,
    runtimeId,
    defaultSpecVersion: SPEC_VERSION,
    specVersionPattern: SPEC_VERSION_PATTERN,
    stepIdPattern: STEP_ID_PATTERN,
    terminalStates: TERMINAL_STATES,
    allowedTopKeys: ALLOWED_TOP_KEYS,
    allowedStepKeys: ALLOWED_STEP_KEYS,
    allowedTriggerTypes: ALLOWED_TRIGGER_TYPES,
    allowedVerTypes: ALLOWED_VER_TYPES,
    allowedModelPolicies: ALLOWED_MODEL_POLICIES,
    allowedEfforts: ALLOWED_EFFORTS,
    escalateEfforts: ESCALATE_EFFORTS,
  });
}

// ---------------------------------------------------------------------------
// CLI entrypoint
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    files: [],
    runtime: null,
    profiles: DEFAULT_PROFILES_PATH,
    strict: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '-r' || a === '--runtime') opts.runtime = argv[++i];
    else if (a === '-p' || a === '--profiles') opts.profiles = argv[++i];
    else if (a === '--strict') opts.strict = true;
    else if (a === '--json') opts.json = true;
    else if (a.startsWith('-')) {
      console.error(`Unknown option: ${a}`);
      process.exit(1);
    } else {
      opts.files.push(a);
    }
  }
  if (opts.files.length === 0) opts.files.push('examples/workflow.yaml');
  return opts;
}

function printHelp() {
  console.log(`AgenticWorkflow Static & Semantic Graph Validator

Usage:
  node scripts/validate-workflow.mjs [workflow.yaml ...] [options]

Options:
  -r, --runtime <id>     Also check effort compatibility against a runtime profile
  -p, --profiles <path>  Custom runtime-profiles.json path
      --strict           Exit with code 1 on warnings as well as errors
      --json             Output machine-readable JSON diagnostics
  -h, --help             Show this help message
`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const registry = fs.existsSync(opts.profiles) ? JSON.parse(fs.readFileSync(opts.profiles, 'utf8')) : null;
  if (opts.runtime && registry && !registry.runtimes?.[opts.runtime]) {
    console.error(`Unknown runtime "${opts.runtime}". Available: ${Object.keys(registry.runtimes).join(', ')}`);
    process.exit(1);
  }

  const allResults = [];
  let hasFailure = false;

  for (const file of opts.files) {
    const fullPath = path.resolve(file);
    if (!fs.existsSync(fullPath)) {
      allResults.push({
        file,
        diagnostics: [{ severity: 'error', code: 'E_FILE_NOT_FOUND', path: file, message: `File not found: ${fullPath}` }],
      });
      hasFailure = true;
      continue;
    }

    let doc;
    let diagnostics = [];
    try {
      const raw = fs.readFileSync(fullPath, 'utf8');
      doc = parseYaml(raw);
      diagnostics = validateWorkflowDoc(doc, { registry, runtimeId: opts.runtime });
    } catch (err) {
      diagnostics = [{ severity: 'error', code: 'E_YAML_PARSE', path: file, message: `YAML parse error: ${err.message}` }];
    }

    const errors = diagnostics.filter((d) => d.severity === 'error');
    const warnings = diagnostics.filter((d) => d.severity === 'warning');
    if (errors.length > 0 || (opts.strict && warnings.length > 0)) {
      hasFailure = true;
    }
    allResults.push({ file, errors: errors.length, warnings: warnings.length, diagnostics });
  }

  if (opts.json) {
    console.log(JSON.stringify({ ok: !hasFailure, results: allResults }, null, 2));
  } else {
    for (const res of allResults) {
      const errs = res.diagnostics.filter((d) => d.severity === 'error').length;
      const warns = res.diagnostics.filter((d) => d.severity === 'warning').length;
      const status = errs === 0 && (!opts.strict || warns === 0) ? 'PASS' : 'FAIL';
      console.log(`\n[${status}] ${res.file} (${errs} error${errs === 1 ? '' : 's'}, ${warns} warning${warns === 1 ? '' : 's'})`);
      for (const d of res.diagnostics) {
        const tag = d.severity === 'error' ? 'ERROR' : 'WARN ';
        console.log(`  ${tag} [${d.code}] ${d.path} — ${d.message}`);
      }
    }
    console.log('');
  }

  process.exit(hasFailure ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
