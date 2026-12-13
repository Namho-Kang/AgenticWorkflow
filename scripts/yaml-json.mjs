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

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseYaml } from '../core/yaml-core.js';
import { isMainModule } from './env-utils.mjs';

export function runYamlJsonCli(argv = process.argv.slice(2)) {
  const cmd = argv[0];
  const target = argv[1];

  if (cmd === 'parse' && target) {
    const text = fs.readFileSync(target, 'utf8');
    const parsed = parseYaml(text);
    process.stdout.write(JSON.stringify(parsed));
    return 0;
  }
  if (cmd === 'parse-text') {
    const text = target !== undefined ? target : fs.readFileSync(0, 'utf8');
    const parsed = parseYaml(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      console.error('YAML root must be a mapping object.');
      return 1;
    }
    process.stdout.write(JSON.stringify(parsed));
    return 0;
  }
  if (cmd === 'scan' && target) {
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
    // If picked folder has no YAMLs directly, check <picked>/.agenticWorkflows automatically
    if (files.length === 0) {
      const sub = path.join(resolved, '.agenticWorkflows');
      const subFiles = listYaml(sub);
      if (subFiles.length > 0 || fs.existsSync(sub)) {
        folder = sub;
        files = subFiles;
      }
    }
    process.stdout.write(JSON.stringify({ folder, files }));
    return 0;
  }
  if (cmd === 'write' && target) {
    const content = argv[2] ?? fs.readFileSync(0, 'utf8');
    const resolved = path.resolve(target);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    const tmp = `${resolved}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, resolved);
    process.stdout.write(JSON.stringify({ ok: true, path: resolved }));
    return 0;
  }

  console.error('Usage: node scripts/yaml-json.mjs <parse|parse-text|scan|write> [target] [content]');
  return 1;
}

if (isMainModule(import.meta.url)) {
  const exitCode = runYamlJsonCli();
  if (exitCode !== 0) process.exit(exitCode);
}
