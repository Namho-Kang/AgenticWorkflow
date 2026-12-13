#!/usr/bin/env node
/**
 * Lossless YAML <-> JSON CLI helper for Herdr GPUI mods (Zero-Dependency).
 *
 * Usage:
 *   node scripts/yaml-json.mjs parse <file.yaml>            # stdout: JSON
 *   node scripts/yaml-json.mjs parse-text [yaml]            # stdout: JSON
 *   node scripts/yaml-json.mjs scan <dir>                   # stdout: JSON { folder, files }
 *   node scripts/yaml-json.mjs write <file.yaml> [content]  # writes file atomically
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseYaml } from './install-workflow.mjs';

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
  console.error('Usage: node scripts/yaml-json.mjs <parse|parse-text|scan|write> [target] [content]');
  process.exit(1);
}
