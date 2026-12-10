#!/usr/bin/env node
/**
 * Lossless YAML <-> JSON CLI helper for Herdr GPUI mods (Zero-Dependency).
 * Reuses validate-workflow.mjs's tested YAML parser and emits clean AgenticWorkflow YAML.
 *
 * Usage:
 *   node scripts/yaml-json.mjs parse <file.yaml>     # stdout: JSON
 *   node scripts/yaml-json.mjs stringify <file.json> # stdout: YAML
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseYaml } from './install-workflow.mjs';

function yamlScalar(v) {
  if (v === null || v === undefined) return '""';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  const s = String(v);
  if (s === '' || /^[\s:#{}\[\],&*?|<>=!%@`'"-]|[\s:]$/.test(s) || /^(true|false|null|yes|no|on|off|\d+(\.\d+)?)$/i.test(s)) {
    return JSON.stringify(s);
  }
  return s;
}

function dumpYaml(val, indent = 0) {
  const pad = ' '.repeat(indent);
  if (val === null || val === undefined) return 'null';
  if (typeof val !== 'object') return yamlScalar(val);

  if (Array.isArray(val)) {
    if (val.length === 0) return '[]';
    return val
      .map((item) => {
        if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
          const entries = Object.entries(item).filter(([, v]) => v !== undefined);
          if (entries.length === 0) return `${pad}- {}`;
          const [firstK, firstV] = entries[0];
          const rest = entries.slice(1);
          const firstLine = formatKeyVal(firstK, firstV, indent + 2, `${pad}- `);
          const restLines = rest.map(([k, v]) => formatKeyVal(k, v, indent + 2, ' '.repeat(indent + 2)));
          return [firstLine, ...restLines].join('\n');
        }
        return `${pad}- ${dumpYaml(item, indent + 2)}`;
      })
      .join('\n');
  }

  const entries = Object.entries(val).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return '{}';
  return entries.map(([k, v]) => formatKeyVal(k, v, indent, pad)).join('\n');
}

function formatKeyVal(k, v, indent, prefix) {
  if (typeof v === 'string' && v.includes('\n')) {
    const body = v
      .split(/\r?\n/)
      .map((line) => `${' '.repeat(indent + 2)}${line}`)
      .join('\n');
    return `${prefix}${k}: |-\n${body}`;
  }
  if (v !== null && typeof v === 'object') {
    if (Array.isArray(v) && v.length === 0) return `${prefix}${k}: []`;
    if (!Array.isArray(v) && Object.keys(v).length === 0) return `${prefix}${k}: {}`;
    return `${prefix}${k}:\n${dumpYaml(v, indent + 2)}`;
  }
  return `${prefix}${k}: ${yamlScalar(v)}`;
}

const cmd = process.argv[2];
const target = process.argv[3];

if (cmd === 'parse' && target) {
  const text = fs.readFileSync(target, 'utf8');
  const parsed = parseYaml(text);
  process.stdout.write(JSON.stringify(parsed));
} else if (cmd === 'parse-text') {
  const text = target !== undefined ? target : fs.readFileSync(0, 'utf8');
  const parsed = parseYaml(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    console.error('YAML root must be a mapping object.');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(parsed));
} else if (cmd === 'stringify') {
  const raw = target ? fs.readFileSync(target, 'utf8') : fs.readFileSync(0, 'utf8');
  const obj = JSON.parse(raw);
  process.stdout.write(`${dumpYaml(obj, 0)}\n`);
} else if (cmd === 'scan' && target) {
  const resolved = path.resolve(target);
  const listYaml = (dir) => {
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.ya?ml$/i.test(e.name))
      .map((e) => ({ name: e.name, path: path.join(dir, e.name) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  };
  let folder = resolved;
  let files = listYaml(resolved);
  // If picked folder has no YAMLs directly, check <picked>/.agenticWorkflows automatically!
  if (files.length === 0) {
    const sub = path.join(resolved, '.agenticWorkflows');
    const subFiles = listYaml(sub);
    if (subFiles.length > 0 || fs.existsSync(sub)) {
      folder = sub;
      files = subFiles;
    }
  }
  process.stdout.write(JSON.stringify({ folder, files }));
} else if (cmd === 'write' && target) {
  const content = process.argv[4] ?? fs.readFileSync(0, 'utf8');
  const resolved = path.resolve(target);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, content, 'utf8');
  process.stdout.write(JSON.stringify({ ok: true, path: resolved }));
} else {
  console.error('Usage: node scripts/yaml-json.mjs <parse|stringify|scan|write> [target] [content]');
  process.exit(1);
}
