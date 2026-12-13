#!/usr/bin/env node
/**
 * AgenticWorkflow -> A2UI & OpenUI Converter (Zero-Dependency)
 *
 * Converts any AgenticWorkflow YAML into:
 *   - A2UI (Google Agent-to-User Interface): createSurface + updateComponents + updateDataModel (JSON or JSONL)
 *   - OpenUI Lang (Thesys): line-oriented declarative UI tree (.openui)
 *   - OpenUI LibrarySpec: JSON Schema component catalog (.spec.json)
 *
 * Usage:
 *   node scripts/export-ui.mjs --format a2ui --workflow workflow.yaml
 *   node scripts/export-ui.mjs --format a2ui-jsonl --workflow workflow.yaml
 *   node scripts/export-ui.mjs --format openui --workflow workflow.yaml
 *   node scripts/export-ui.mjs --format openui-spec --workflow workflow.yaml
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  compileWorkflowToA2UIEnvelopes,
  compileWorkflowToOpenUILang,
  compileOpenUILibrarySpec,
} from '../core/builder-core.js';
import { parseYaml } from '../core/yaml-core.js';
import { SPEC_VERSION } from '../core/spec-meta.js';

export function convertWorkflowToA2UI(doc) {
  return compileWorkflowToA2UIEnvelopes(doc);
}

export function convertWorkflowToOpenUILang(doc) {
  return compileWorkflowToOpenUILang(doc);
}

export function buildOpenUILibrarySpec(doc) {
  return compileOpenUILibrarySpec(doc, SPEC_VERSION);
}

function parseArgs(argv) {
  const out = { format: 'a2ui', workflow: 'examples/workflow.yaml', outFile: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if ((a === '--format' || a === '-f') && argv[i + 1]) out.format = argv[++i];
    else if ((a === '--workflow' || a === '-w') && argv[i + 1]) out.workflow = argv[++i];
    else if ((a === '--out' || a === '-o') && argv[i + 1]) out.outFile = argv[++i];
  }
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseArgs(process.argv.slice(2));
  const raw = fs.readFileSync(path.resolve(args.workflow), 'utf8');
  const doc = parseYaml(raw);

  let output = '';
  if (args.format === 'a2ui') {
    output = `${JSON.stringify(convertWorkflowToA2UI(doc), null, 2)}\n`;
  } else if (args.format === 'a2ui-jsonl') {
    output = `${convertWorkflowToA2UI(doc).map((m) => JSON.stringify(m)).join('\n')}\n`;
  } else if (args.format === 'openui') {
    output = convertWorkflowToOpenUILang(doc);
  } else if (args.format === 'openui-spec') {
    output = `${JSON.stringify(buildOpenUILibrarySpec(doc), null, 2)}\n`;
  } else {
    console.error(`Unknown format "${args.format}". Use: a2ui, a2ui-jsonl, openui, openui-spec`);
    process.exit(1);
  }

  if (args.outFile) {
    fs.writeFileSync(path.resolve(args.outFile), output, 'utf8');
    console.log(`Wrote ${args.format} output to ${args.outFile}`);
  } else {
    process.stdout.write(output);
  }
}
