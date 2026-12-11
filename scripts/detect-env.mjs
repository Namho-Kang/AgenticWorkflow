#!/usr/bin/env node
/**
 * AgenticWorkflow Environment Detector (Zero-Dependency)
 *
 * Scans the current machine & project directory for installed AI coding runtimes,
 * configured models, and local agents/skills, then writes `env-profile.json`
 * next to `index.html`.
 *
 * Because `env-profile.json` is a plain static JSON file, `index.html` works with
 * ANY hosting method (Nginx, Caddy, Docker, `python3 -m http.server 9090`, etc.).
 *
 * Usage:
 *   node scripts/detect-env.mjs
 *   node scripts/detect-env.mjs --project /path/to/repo --out ./env-profile.json
 *   node scripts/detect-env.mjs --stdout
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SPEC_VERSION } from './spec-version.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const args = {
    project: process.cwd(),
    out: path.resolve(process.cwd(), 'env-profile.json'),
    config: null,
    stdout: false,
    agentsOnly: false,
    noOllama: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--project' && argv[i + 1]) args.project = path.resolve(argv[++i]);
    else if (a === '--out' && argv[i + 1]) args.out = path.resolve(argv[++i]);
    else if (a === '--config' && argv[i + 1]) args.config = path.resolve(argv[++i]);
    else if (a === '--stdout') args.stdout = true;
    else if (a === '--agents-only') args.agentsOnly = true;
    else if (a === '--no-ollama') args.noOllama = true;
    else if (a === '--help' || a === '-h') args.help = true;
  }
  return args;
}

function printHelp() {
  console.log(`AgenticWorkflow Environment Detector

Scans installed CLIs, local agents/skills, and model settings on this host,
and writes a static env-profile.json file that index.html loads automatically
under any web server (Nginx, Caddy, Docker, python -m http.server 9090, etc.).

Usage:
  node scripts/detect-env.mjs [options]

Options:
  --project <dir>   Project directory to scan (default: current directory)
  --out <file>      Output JSON path (default: ./env-profile.json)
  --config <file>   Optional agenticworkflow.config.json override file
  --stdout          Print JSON to stdout instead of writing a file
  --no-ollama       Skip probing local Ollama models
  -h, --help        Show this help
`);
}

function uniqueStrings(list) {
  const seen = new Set();
  const out = [];
  for (const item of list || []) {
    const v = String(item ?? '').trim();
    if (!v || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readTextSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function listDirSafe(dirPath) {
  try {
    if (!fs.existsSync(dirPath)) return [];
    return fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

function findBinary(candidates) {
  const home = os.homedir();
  const extraDirs =
    process.platform === 'win32'
      ? [
          path.join(home, '.local', 'bin'),
          path.join(home, '.kiro', 'bin'),
          path.join(home, '.cargo', 'bin'),
        ]
      : [
          path.join(home, '.local/agy/bin'),
          path.join(home, '.local/bin'),
          path.join(home, '.kiro/bin'),
          '/Applications/Kiro.app/Contents/Resources/app/bin',
          '/opt/homebrew/bin',
          '/usr/local/bin',
          path.join(home, '.npm-global/bin'),
          path.join(home, '.volta/bin'),
          path.join(home, '.bun/bin'),
          path.join(home, '.cargo/bin'),
          path.join(home, 'Library/pnpm'),
        ];
  const pathDirs = uniqueStrings([...(process.env.PATH || '').split(path.delimiter), ...extraDirs]);

  // 1. Direct PATH + well-known user bin dirs scan
  for (const bin of candidates) {
    for (const dir of pathDirs) {
      if (!dir) continue;
      const full = path.join(dir, bin);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          return { name: bin, path: full };
        }
      } catch {
        // ignore
      }
      if (process.platform === 'win32') {
        for (const ext of ['.exe', '.cmd', '.bat']) {
          const fullExt = full + ext;
          try {
            if (fs.existsSync(fullExt) && fs.statSync(fullExt).isFile()) {
              return { name: bin, path: fullExt };
            }
          } catch {
            // ignore
          }
        }
      }
    }
  }

  // 2. Login shell fallback (`zsh -lc "command -v <bin>"`) for GUI-launched processes with minimal PATH
  if (process.platform !== 'win32') {
    const shell = process.env.SHELL || '/bin/sh';
    for (const bin of candidates) {
      try {
        const resolved = execFileSync(shell, ['-lc', `command -v ${bin}`], {
          encoding: 'utf8',
          timeout: 2000,
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        if (resolved && resolved.startsWith('/') && fs.existsSync(resolved)) {
          return { name: bin, path: resolved };
        }
      } catch {
        // ignore
      }
    }
  }

  return null;
}

function probeVersion(binPath) {
  if (!binPath) return null;
  try {
    const out = execFileSync(binPath, ['--version'], {
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out.split(/\r?\n/)[0]?.trim() || null;
  } catch {
    return null;
  }
}

function probeClaudeAuth(binPath) {
  if (!binPath) return null;
  try {
    const out = execFileSync(binPath, ['auth', 'status'], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const parsed = JSON.parse(out);
    return {
      loggedIn: Boolean(parsed.loggedIn),
      authMethod: parsed.authMethod || null,
      planTier: parsed.planTier || parsed.subscriptionType || null,
    };
  } catch {
    return null;
  }
}

function probeClaudeLatestFamilyModels(home, liveModels = []) {
  // Read Claude Code's own auto-synced model cache (~/.claude.json -> additionalModelCostsCache)
  // merged with live stream-json models, and keep only the latest non-dated version per family
  // (e.g. opus -> claude-opus-5-5, sonnet -> claude-sonnet-5-5, haiku -> claude-haiku-5-5, fable -> claude-fable-5-2).
  // Automatically upgrades when Claude Code adds 5.6 / 6.0 without any hardcoded version numbers!
  const candidates = [...liveModels];
  const claudeJson = readJsonSafe(path.join(home, '.claude.json'));
  if (claudeJson?.additionalModelCostsCache && typeof claudeJson.additionalModelCostsCache === 'object') {
    candidates.push(...Object.keys(claudeJson.additionalModelCostsCache));
  }

  const bestByFamily = new Map();
  for (const raw of candidates) {
    const clean = String(raw || '').trim().replace(/-\d{8}$/, '');
    const m = clean.match(/^claude-([a-z]+)-(\d+)(?:-(\d+))?$/i);
    if (!m) continue;
    const family = m[1].toLowerCase();
    const major = Number(m[2]);
    const minor = m[3] !== undefined ? Number(m[3]) : 0;
    const prev = bestByFamily.get(family);
    if (!prev || major > prev.major || (major === prev.major && minor > prev.minor)) {
      bestByFamily.set(family, { id: clean, major, minor });
    }
  }

  const familyOrder = ['opus', 'sonnet', 'haiku', 'fable'];
  const ordered = [];
  for (const fam of familyOrder) {
    if (bestByFamily.has(fam)) ordered.push(bestByFamily.get(fam).id);
  }
  for (const [fam, entry] of bestByFamily.entries()) {
    if (!familyOrder.includes(fam)) ordered.push(entry.id);
  }
  return ordered;
}

function probeClaudeLive(binPath) {
  if (!binPath) return { models: [], efforts: [], defaultModel: null };
  const models = [];
  const efforts = [];
  let defaultModel = null;
  const stripDateSnapshot = (id) => String(id || '').trim().replace(/-\d{8}$/, '');
  try {
    const initMsg = '{"type":"control_request","request_id":"init1","request":{"subtype":"initialize"}}\n';
    const out = execFileSync(
      binPath,
      [
        '-p',
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--verbose',
        '--no-session-persistence',
        '--tools', '',
        '--strict-mcp-config',
        '--setting-sources', 'user',
        '--settings', '{"disableAllHooks":true}',
      ],
      {
        input: initMsg,
        encoding: 'utf8',
        timeout: 6000,
        stdio: ['pipe', 'pipe', 'ignore'],
      }
    );
    for (const line of out.split(/\r?\n/)) {
      if (!line.startsWith('{')) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.type === 'control_response' && msg.response?.response?.models) {
          for (const m of msg.response.response.models) {
            // Skip synthetic "default" entry (in `claude -p` it resolves to legacy fallback e.g. claude-sonnet-4-6)
            // and skip overflow legacy snapshots; strip any -YYYYMMDD date suffix
            if (m.value === 'default') continue;
            const rawId = m.resolvedModel || m.value || null;
            const cleanId = stripDateSnapshot(rawId);
            if (cleanId && !m.overflow) models.push(cleanId);
            if (Array.isArray(m.supportedEffortLevels)) {
              m.supportedEffortLevels.forEach((e) => efforts.push(e));
            }
          }
          // Fallback: if every item had overflow, include stripped IDs
          if (models.length === 0) {
            for (const m of msg.response.response.models) {
              const cleanId = stripDateSnapshot(m.resolvedModel || m.value);
              if (cleanId && cleanId !== 'default') models.push(cleanId);
            }
          }
          break;
        }
      } catch {
        // ignore malformed line
      }
    }
  } catch {
    // ignore
  }
  return {
    models: uniqueStrings(models),
    efforts: uniqueStrings(efforts),
    defaultModel,
  };
}

function probeCodexLive(binPath, home) {
  const models = [];
  const efforts = [];
  let defaultModel = null;

  const extractFromCodexList = (list) => {
    for (const m of list || []) {
      if (!m || typeof m !== 'object') continue;
      if (m.hidden === true) continue;
      const id = m.id || m.slug || m.model;
      if (typeof id === 'string' && id.trim()) {
        models.push(id.trim());
        if (m.isDefault && !defaultModel) defaultModel = id.trim();
      }
      const effs = m.supportedReasoningEfforts || m.supported_reasoning_levels || [];
      for (const e of effs) {
        const effId = typeof e === 'string' ? e : e?.reasoningEffort || e?.effort || e?.id;
        if (effId) efforts.push(String(effId));
      }
    }
  };

  // 1. Live `codex app-server` JSON-RPC `initialize` + `model/list` (same protocol as Paseo)
  if (binPath) {
    try {
      const rpcInput =
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'agenticworkflow', version: `${SPEC_VERSION}.0` } } }) +
        '\n' +
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'model/list', params: {} }) +
        '\n';
      const out = execFileSync(binPath, ['app-server'], {
        input: rpcInput,
        encoding: 'utf8',
        timeout: 6000,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      for (const line of out.split(/\r?\n/)) {
        if (!line.startsWith('{')) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === 2 && msg.result) {
            const list = Array.isArray(msg.result.data) ? msg.result.data : Array.isArray(msg.result.models) ? msg.result.models : [];
            extractFromCodexList(list);
            break;
          }
        } catch {
          // ignore malformed line
        }
      }
    } catch {
      // ignore if codex app-server is unavailable or times out
    }
  }

  // 2. Fallback: Codex CLI's own local cache (`~/.codex/models_cache.json`)
  if (models.length === 0) {
    const cache = readJsonSafe(path.join(home, '.codex', 'models_cache.json'));
    if (cache) {
      const list = Array.isArray(cache.models) ? cache.models : Array.isArray(cache.data) ? cache.data : [];
      extractFromCodexList(list);
    }
  }

  return {
    models: uniqueStrings(models),
    efforts: uniqueStrings(efforts),
    defaultModel,
  };
}

function probeOpenCodeLive(binPath) {
  if (!binPath) return [];
  const models = [];
  try {
    const out = execFileSync(binPath, ['models'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const clean = out.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
    for (const raw of clean.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || /\s/.test(line) || !line.includes('/')) continue;
      models.push(line);
    }
  } catch {
    // ignore
  }
  return uniqueStrings(models);
}

function probeAgyLive(binPath) {
  if (!binPath) return { models: [], efforts: [], agents: [] };
  const models = [];
  const efforts = [];
  const agents = [];
  const effortSuffixRe = /-(none|minimal|low|medium|high|xhigh|max)$/;
  try {
    const out = execFileSync(binPath, ['models'], {
      encoding: 'utf8',
      timeout: 6000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const clean = out.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r/g, '\n');
    for (const rawLine of clean.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('Fetching') || /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(line)) continue;
      const m = line.match(/^([a-z0-9][a-z0-9._-]+)\s+/i);
      if (!m) continue;
      const fullId = m[1];
      const effMatch = fullId.match(effortSuffixRe);
      if (effMatch) {
        const baseId = fullId.slice(0, -effMatch[0].length);
        models.push(baseId);
        efforts.push(effMatch[1]);
      } else {
        models.push(fullId);
      }
    }
  } catch {
    // ignore
  }
  try {
    const out = execFileSync(binPath, ['agents'], {
      encoding: 'utf8',
      timeout: 4000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const clean = out.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim();
    if (clean) {
      for (const line of clean.split(/\r?\n/)) {
        const m = line.trim().match(/^([a-zA-Z0-9._-]+)\b/);
        if (m && !/^(no|name|available|agents?)$/i.test(m[1])) agents.push(m[1]);
      }
    }
  } catch {
    // ignore
  }
  return {
    models: uniqueStrings(models),
    efforts: uniqueStrings(efforts),
    agents: uniqueStrings(agents),
  };
}

export function parseKiroListModelsOutput(rawOutput) {
  const models = [];
  let defaultModel = null;
  if (!rawOutput || typeof rawOutput !== 'string') return { models: [], defaultModel: null };

  const clean = rawOutput.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r/g, '\n').trim();
  if (!clean) return { models: [], defaultModel: null };

  // 1. Try structured JSON output (`kiro-cli chat --list-models --format json`)
  if (clean.startsWith('[') || clean.startsWith('{')) {
    try {
      const parsed = JSON.parse(clean);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.models)
          ? parsed.models
          : Array.isArray(parsed?.data)
            ? parsed.data
            : null;
      if (list) {
        for (const item of list) {
          if (typeof item === 'string' && item.trim()) {
            models.push(item.trim());
          } else if (item && typeof item === 'object') {
            const id = String(item.id || item.model || item.name || item.slug || '').trim();
            if (id) {
              models.push(id);
              if ((item.isDefault || item.default || item.current) && !defaultModel) {
                defaultModel = id;
              }
            }
          }
        }
        return { models: uniqueStrings(models), defaultModel };
      }
    } catch {
      // fall through to plain text parser
    }
  }

  // 2. Plain text / table output (`kiro-cli chat --list-models`)
  // e.g.:
  //   Available models (* = default):
  //   auto 1.00x credits Models chosen by task...
  //   * claude-sonnet-4.6 1.30x credits Claude Sonnet 4.6...
  //   claude-opus-4.6 2.20x credits Claude Opus 4.6...
  const nonModelTokens = new Set([
    'available',
    'model',
    'models',
    'name',
    'id',
    'credits',
    'description',
    'default',
    'current',
    'error',
    'warning',
    'note',
    'tip',
    'usage',
    'none',
  ]);
  for (const rawLine of clean.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^[-=─━_*•.\s]+$/.test(line)) continue;
    if (/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(line)) continue;
    if (/^(available\s+models|fetching|loading|usage:|error:|warning:|note:|tip:)/i.test(line)) continue;
    if (line.endsWith(':')) continue;

    let isDefault = /^\*\s+/.test(line) || /\(\s*(default|current)\s*\)/i.test(line) || /\[\s*(default|current)\s*\]/i.test(line);
    const stripped = line.replace(/^[*•\-–—>]\s+/, '').trim();
    if (!stripped) continue;

    const tokMatch = stripped.match(/^([a-z0-9][a-z0-9._:/-]*)(?:\s|$)/i);
    if (!tokMatch) continue;
    const candidate = tokMatch[1].trim();
    if (!candidate || nonModelTokens.has(candidate.toLowerCase())) continue;
    // Skip pure numbers / credit multipliers like "1.30x"
    if (/^\d+(\.\d+)?x?$/i.test(candidate)) continue;

    models.push(candidate);
    if (isDefault && !defaultModel) defaultModel = candidate;
  }

  return { models: uniqueStrings(models), defaultModel };
}

function probeKiroLive(binPath) {
  if (!binPath) return { models: [], defaultModel: null };
  // Try JSON format first, then fallback to plain text `kiro-cli chat --list-models`
  for (const args of [
    ['chat', '--list-models', '--format', 'json'],
    ['chat', '--list-models'],
  ]) {
    try {
      const out = execFileSync(binPath, args, {
        encoding: 'utf8',
        timeout: 6000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const parsed = parseKiroListModelsOutput(out);
      if (parsed.models.length > 0) return parsed;
    } catch {
      // try next form
    }
  }
  return { models: [], defaultModel: null };
}

function parseFrontmatter(mdText) {
  if (!mdText) return {};
  const match = mdText.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return {};
  const result = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = line.match(/^\s*([a-zA-Z0-9_-]+)\s*:\s*(.+?)\s*$/);
    if (!kv) continue;
    let val = kv[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    result[kv[1]] = val;
  }
  return result;
}

function parseSimpleTomlModels(tomlText) {
  if (!tomlText) return { models: [], defaultModel: null, effort: null };
  const models = [];
  let defaultModel = null;
  let effort = null;
  let inSection = false;

  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      inSection = true;
      continue;
    }
    const kv = line.match(/^([a-zA-Z0-9_.-]+)\s*=\s*["']([^"']+)["']/);
    if (!kv) continue;
    const [, key, val] = kv;
    if (key === 'model') {
      models.push(val);
      if (!inSection && !defaultModel) defaultModel = val;
    } else if (key === 'model_reasoning_effort' && !inSection && !effort) {
      effort = val;
    }
  }
  return { models: uniqueStrings(models), defaultModel, effort };
}

function isReadableAgentFile(dir, entry) {
  if (entry.isFile()) return true;
  if (entry.isSymbolicLink()) {
    try {
      return fs.statSync(path.join(dir, entry.name)).isFile();
    } catch {
      return false;
    }
  }
  return false;
}

function scanAgentDirs(dirs) {
  const agents = [];
  const models = [];
  for (const dir of dirs) {
    for (const entry of listDirSafe(dir)) {
      if (!isReadableAgentFile(dir, entry)) continue;
      const lower = entry.name.toLowerCase();
      if (lower === 'readme.md' || lower === 'readme.json' || lower === 'readme.txt') continue;
      const fullPath = path.join(dir, entry.name);
      if (lower.endsWith('.json')) {
        const data = readJsonSafe(fullPath);
        const agentName =
          (typeof data?.name === 'string' && data.name.trim()) ||
          entry.name.replace(/\.json$/i, '').trim();
        if (agentName) agents.push(agentName);
        if (typeof data?.model === 'string' && data.model.trim()) models.push(data.model.trim());
      } else if (lower.endsWith('.md')) {
        const fm = parseFrontmatter(readTextSafe(fullPath));
        const agentName =
          (typeof fm.name === 'string' && fm.name.trim()) ||
          entry.name.replace(/\.md$/i, '').trim();
        if (agentName) agents.push(agentName);
        if (typeof fm.model === 'string' && fm.model.trim()) models.push(fm.model.trim());
      } else if (/\.(ya?ml|toml)$/i.test(lower)) {
        const raw = readTextSafe(fullPath) || '';
        const nameMatch = raw.match(/^\s*name\s*[:=]\s*["']?([^"'\r\n#]+)["']?/m);
        const modelMatch = raw.match(/^\s*model\s*[:=]\s*["']?([^"'\r\n#]+)["']?/m);
        const agentName = (nameMatch?.[1] || entry.name.replace(/\.(ya?ml|toml)$/i, '')).trim();
        if (agentName) agents.push(agentName);
        if (modelMatch?.[1]?.trim()) models.push(modelMatch[1].trim());
      }
    }
  }
  return { agents: uniqueStrings(agents), models: uniqueStrings(models) };
}

function scanMarkdownAgents(dirs) {
  return scanAgentDirs(dirs);
}

function parseCodexConfigAgents(tomlText) {
  if (!tomlText) return { agents: [], models: [] };
  const agents = [];
  const models = [];
  let inAgentSection = false;
  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const sec = line.match(/^\[([^\]]+)\]$/);
    if (sec) {
      const m = sec[1].trim().match(/^agents\.([a-zA-Z0-9_.-]+)$/);
      if (m) {
        agents.push(m[1]);
        inAgentSection = true;
      } else {
        inAgentSection = false;
      }
      continue;
    }
    if (inAgentSection) {
      const kv = line.match(/^model\s*=\s*["']([^"']+)["']/);
      if (kv?.[1]) models.push(kv[1]);
    }
  }
  return { agents: uniqueStrings(agents), models: uniqueStrings(models) };
}

function parseOpenCodeJsonAgents(configPaths) {
  const agents = [];
  const models = [];
  for (const cp of configPaths) {
    const cfg = readJsonSafe(cp);
    if (!cfg || !cfg.agent || typeof cfg.agent !== 'object') continue;
    for (const [name, aCfg] of Object.entries(cfg.agent)) {
      if (name && name.trim()) agents.push(name.trim());
      if (aCfg && typeof aCfg.model === 'string' && aCfg.model.trim()) models.push(aCfg.model.trim());
    }
  }
  return { agents: uniqueStrings(agents), models: uniqueStrings(models) };
}

export function scanWorkspaceLists(projectDir, home = os.homedir()) {
  const rawProject = projectDir ? path.resolve(projectDir) : process.cwd();
  const baseName = path.basename(rawProject);
  const projectDirs =
    baseName === '.agenticWorkflows' || baseName === 'local-workflows'
      ? [path.dirname(rawProject), rawProject]
      : [rawProject];

  const assignees = [];
  const variables = [];
  const variableOptions = {};
  const sources = [];

  const cleanVarName = (raw) =>
    String(raw ?? '')
      .trim()
      .replace(/^\{+|\}+$/g, '')
      .replace(/[^a-zA-Z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '');

  const addAssignee = (raw) => {
    const s = String(raw ?? '').trim();
    if (s) assignees.push(s);
  };

  const addVar = (rawName, rawOpts = null) => {
    const k = cleanVarName(rawName);
    if (!k) return;
    variables.push(k);
    if (rawOpts) {
      const list = Array.isArray(rawOpts)
        ? rawOpts
        : typeof rawOpts === 'string'
          ? rawOpts.split(',')
          : [];
      const cleaned = uniqueStrings(list.map((v) => String(v ?? '').trim()).filter(Boolean));
      if (cleaned.length > 0) {
        variableOptions[k] = uniqueStrings([...(variableOptions[k] || []), ...cleaned]);
      }
    }
  };

  const mergeVarMap = (mapObj) => {
    if (!mapObj || typeof mapObj !== 'object' || Array.isArray(mapObj)) return;
    for (const [k, v] of Object.entries(mapObj)) {
      addVar(k, v);
    }
  };

  const ingestConfigJson = (filePath) => {
    const data = readJsonSafe(filePath);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return;
    let touched = false;
    if (Array.isArray(data.assignees)) {
      data.assignees.forEach(addAssignee);
      touched = true;
    }
    if (Array.isArray(data.variables)) {
      data.variables.forEach((v) => addVar(v));
      touched = true;
    } else if (data.variables && typeof data.variables === 'object') {
      mergeVarMap(data.variables);
      touched = true;
    }
    if (data.variableOptions && typeof data.variableOptions === 'object') {
      mergeVarMap(data.variableOptions);
      touched = true;
    }
    if (data.variable_options && typeof data.variable_options === 'object') {
      mergeVarMap(data.variable_options);
      touched = true;
    }
    if (touched) sources.push(filePath);
  };

  const ingestAssigneesFile = (filePath) => {
    if (!fs.existsSync(filePath)) return;
    if (filePath.endsWith('.json')) {
      const data = readJsonSafe(filePath);
      const list = Array.isArray(data) ? data : Array.isArray(data?.assignees) ? data.assignees : null;
      if (list) {
        list.forEach(addAssignee);
        sources.push(filePath);
      }
      return;
    }
    const text = readTextSafe(filePath);
    if (!text) return;
    let found = false;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, '').trim();
      if (!line) continue;
      for (const part of line.split(',')) {
        const s = part.trim();
        if (s) {
          addAssignee(s);
          found = true;
        }
      }
    }
    if (found) sources.push(filePath);
  };

  const ingestVariablesFile = (filePath) => {
    if (!fs.existsSync(filePath)) return;
    if (filePath.endsWith('.json')) {
      const data = readJsonSafe(filePath);
      if (!data) return;
      let touched = false;
      if (Array.isArray(data)) {
        data.forEach((v) => addVar(v));
        touched = true;
      } else if (typeof data === 'object') {
        if (Array.isArray(data.variables) || data.variableOptions || data.variable_options) {
          if (Array.isArray(data.variables)) data.variables.forEach((v) => addVar(v));
          if (data.variableOptions) mergeVarMap(data.variableOptions);
          if (data.variable_options) mergeVarMap(data.variable_options);
          touched = true;
        } else {
          mergeVarMap(data);
          touched = true;
        }
      }
      if (touched) sources.push(filePath);
      return;
    }
    const text = readTextSafe(filePath);
    if (!text) return;
    let found = false;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, '').trim();
      if (!line) continue;
      const kv = line.match(/^([a-zA-Z0-9_{}]+)\s*[:=]\s*(.+)$/);
      if (kv) {
        addVar(kv[1], kv[2]);
        found = true;
      } else {
        for (const part of line.split(',')) {
          if (part.trim()) {
            addVar(part.trim());
            found = true;
          }
        }
      }
    }
    if (found) sources.push(filePath);
  };

  // Project-level files first (higher priority)
  const rootDir = projectDirs[0];
  ingestConfigJson(path.join(rootDir, 'agenticworkflow.config.json'));
  ingestConfigJson(path.join(rootDir, '.agenticWorkflows', 'config.json'));
  ingestAssigneesFile(path.join(rootDir, '.agenticWorkflows', 'assignees.json'));
  ingestAssigneesFile(path.join(rootDir, '.agenticWorkflows', 'assignees.txt'));
  ingestVariablesFile(path.join(rootDir, '.agenticWorkflows', 'variables.json'));
  ingestVariablesFile(path.join(rootDir, '.agenticWorkflows', 'variables.txt'));

  // Global user defaults fallback
  const globalDir = path.join(home, '.agenticworkflow');
  ingestConfigJson(path.join(globalDir, 'config.json'));
  ingestAssigneesFile(path.join(globalDir, 'assignees.json'));
  ingestAssigneesFile(path.join(globalDir, 'assignees.txt'));
  ingestVariablesFile(path.join(globalDir, 'variables.json'));
  ingestVariablesFile(path.join(globalDir, 'variables.txt'));

  return {
    projectDir: rootDir,
    assignees: uniqueStrings(assignees),
    variables: uniqueStrings(variables),
    variableOptions,
    sources: uniqueStrings(sources),
  };
}

export function scanAllRuntimeAgents(projectDir, home = os.homedir()) {
  const rawProject = projectDir ? path.resolve(projectDir) : process.cwd();
  const baseName = path.basename(rawProject);
  const projectDirs =
    baseName === '.agenticWorkflows' || baseName === 'local-workflows'
      ? [path.dirname(rawProject), rawProject]
      : [rawProject];

  const expand = (subParts, globalDirs) => [
    ...projectDirs.map((p) => path.join(p, ...subParts)),
    ...globalDirs,
  ];

  const specs = {
    'claude-code': expand(['.claude', 'agents'], [path.join(home, '.claude', 'agents')]),
    codex: expand(['.codex', 'agents'], [path.join(home, '.codex', 'agents')]),
    antigravity: [
      ...projectDirs.flatMap((p) => [path.join(p, '.gemini', 'agents'), path.join(p, '.agents')]),
      path.join(home, '.gemini', 'agents'),
    ],
    opencode: expand(['.opencode', 'agents'], [path.join(home, '.config', 'opencode', 'agents')]),
    hermes: expand(['.hermes', 'agents'], [path.join(home, '.hermes', 'agents')]),
    kiro: expand(['.kiro', 'agents'], [path.join(home, '.kiro', 'agents')]),
    openbot: expand(['.openbot', 'agents'], [path.join(home, '.openbot', 'agents')]),
    grokbot: expand(['.grokbot', 'agents'], [path.join(home, '.grokbot', 'agents')]),
  };

  const runtimes = {};
  for (const [rtId, dirs] of Object.entries(specs)) {
    const scanned = scanAgentDirs(dirs);
    let agents = [...scanned.agents];
    let models = [...scanned.models];

    if (rtId === 'codex') {
      for (const cp of [
        ...projectDirs.map((p) => path.join(p, '.codex', 'config.toml')),
        path.join(home, '.codex', 'config.toml'),
      ]) {
        const extra = parseCodexConfigAgents(readTextSafe(cp));
        agents.push(...extra.agents);
        models.push(...extra.models);
      }
    } else if (rtId === 'opencode') {
      const extra = parseOpenCodeJsonAgents([
        ...projectDirs.map((p) => path.join(p, 'opencode.json')),
        path.join(home, '.config', 'opencode', 'opencode.json'),
      ]);
      agents.push(...extra.agents);
      models.push(...extra.models);
    }

    runtimes[rtId] = {
      agents: uniqueStrings(agents),
      models: uniqueStrings(models),
    };
  }

  runtimes.portable = {
    agents: uniqueStrings(Object.values(runtimes).flatMap((r) => r.agents || [])),
    models: uniqueStrings(Object.values(runtimes).flatMap((r) => r.models || [])),
  };

  const workspaceLists = scanWorkspaceLists(projectDirs[0], home);

  return { projectDir: projectDirs[0], runtimes, workspaceLists };
}

function scanSkillDirs(dirs) {
  const skills = [];
  for (const dir of dirs) {
    for (const entry of listDirSafe(dir)) {
      if (!entry.isDirectory()) continue;
      const skillFile = path.join(dir, entry.name, 'SKILL.md');
      if (!fs.existsSync(skillFile)) continue;
      const fm = parseFrontmatter(readTextSafe(skillFile));
      skills.push(fm.name || entry.name);
    }
  }
  return uniqueStrings(skills);
}

function scanOllamaModels() {
  const bin = findBinary(['ollama']);
  if (!bin) return [];
  try {
    const out = execFileSync(bin, ['list'], {
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const lines = out.split(/\r?\n/).slice(1);
    const models = [];
    for (const line of lines) {
      const name = line.trim().split(/\s+/)[0];
      if (name) models.push(name);
    }
    return uniqueStrings(models);
  } catch {
    return [];
  }
}

function detectEnvironment({ projectDir, configPath, noOllama }) {
  const home = os.homedir();
  const baseRegistry = readJsonSafe(path.join(REPO_ROOT, 'spec', 'runtime-profiles.json')) || { runtimes: {} };

  const cliSpecs = {
    'claude-code': ['claude'],
    codex: ['codex'],
    antigravity: ['agy', 'antigravity'],
    opencode: ['opencode'],
    hermes: ['hermes'],
    kiro: ['kiro-cli', 'kiro'],
    openbot: ['openbot'],
    grokbot: ['grokbot', 'grok'],
  };

  const ollamaModels = noOllama ? [] : scanOllamaModels();
  const ollamaPrefixed = ollamaModels.map((m) => `ollama/${m}`);
  const scannedAll = scanAllRuntimeAgents(projectDir, home);
  const scannedAgentsByRuntime = scannedAll.runtimes;
  const workspaceLists = scannedAll.workspaceLists;

  const runtimes = {};
  const detectedRuntimes = [];

  // 1. Claude Code
  {
    const base = baseRegistry.runtimes?.['claude-code'] || {};
    const binInfo = findBinary(cliSpecs['claude-code']);
    const bin = binInfo?.name || null;
    const resolvedPath = binInfo?.path || null;
    const version = probeVersion(resolvedPath);
    const auth = probeClaudeAuth(resolvedPath);
    const claudeLive = probeClaudeLive(resolvedPath);
    const settingsPaths = [
      path.join(projectDir, '.claude', 'settings.local.json'),
      path.join(projectDir, '.claude', 'settings.json'),
      path.join(home, '.claude', 'settings.json'),
    ];
    const configuredModels = [];
    let defaultModel = null;
    if (process.env.ANTHROPIC_MODEL && process.env.ANTHROPIC_MODEL.trim()) {
      defaultModel = process.env.ANTHROPIC_MODEL.trim();
      configuredModels.push(defaultModel);
    }
    for (const sp of settingsPaths) {
      const data = readJsonSafe(sp);
      if (!data) continue;
      if (typeof data.model === 'string' && data.model.trim()) {
        if (!defaultModel) defaultModel = data.model.trim();
        configuredModels.push(data.model.trim());
      }
      if (Array.isArray(data.availableModels)) {
        configuredModels.push(...data.availableModels);
      }
    }
    const mdScan = scannedAgentsByRuntime['claude-code'];
    const latestFamilyModels = probeClaudeLatestFamilyModels(home, claudeLive.models);
    const detected = Boolean(resolvedPath);
    const ready = detected && (auth ? auth.loggedIn : true);
    if (detected) detectedRuntimes.push('claude-code');
    runtimes['claude-code'] = {
      detected,
      ready,
      binary: bin,
      resolvedPath,
      version,
      auth,
      defaultModel: detected ? defaultModel || latestFamilyModels[0] || null : null,
      models: detected
        ? uniqueStrings([...latestFamilyModels, ...configuredModels, ...mdScan.models, ...(base.evergreenAliases || [])])
        : uniqueStrings(mdScan.models),
      efforts: claudeLive.efforts.length > 0 ? claudeLive.efforts : undefined,
      agents: mdScan.agents,
    };
  }

  // 2. OpenAI Codex CLI
  {
    const base = baseRegistry.runtimes?.codex || {};
    const binInfo = findBinary(cliSpecs.codex);
    const bin = binInfo?.name || null;
    const resolvedPath = binInfo?.path || null;
    const version = probeVersion(resolvedPath);
    const codexLive = probeCodexLive(resolvedPath, home);
    const tomlModels = [];
    let defaultModel = null;
    for (const cp of [path.join(projectDir, '.codex', 'config.toml'), path.join(home, '.codex', 'config.toml')]) {
      const parsed = parseSimpleTomlModels(readTextSafe(cp));
      if (parsed.defaultModel && !defaultModel) defaultModel = parsed.defaultModel;
      tomlModels.push(...parsed.models);
    }
    const codexScan = scannedAgentsByRuntime.codex;
    const detected = Boolean(resolvedPath);
    if (detected) detectedRuntimes.push('codex');
    runtimes.codex = {
      detected,
      ready: detected,
      binary: bin,
      resolvedPath,
      version,
      defaultModel: detected ? defaultModel || codexLive.defaultModel || codexLive.models[0] || null : null,
      models: detected
        ? uniqueStrings([...codexLive.models, ...tomlModels, ...codexScan.models])
        : uniqueStrings([...tomlModels, ...codexScan.models]),
      efforts: codexLive.efforts.length > 0 ? codexLive.efforts : undefined,
      agents: codexScan.agents,
    };
  }

  // 3. Antigravity
  {
    const base = baseRegistry.runtimes?.antigravity || {};
    const binInfo = findBinary(cliSpecs.antigravity);
    const bin = binInfo?.name || null;
    const resolvedPath = binInfo?.path || null;
    const version = probeVersion(resolvedPath);
    const agyLive = probeAgyLive(resolvedPath);
    const agyScan = scannedAgentsByRuntime.antigravity;
    const skills = scanSkillDirs([
      path.join(projectDir, '.agents', 'skills'),
      path.join(home, '.gemini', 'config', 'skills'),
    ]);
    const agySettings =
      readJsonSafe(path.join(home, '.gemini', 'antigravity-cli', 'settings.json')) ||
      readJsonSafe(path.join(home, '.gemini', 'settings.json'));
    const configuredModels = [];
    let defaultModel = null;
    if (agySettings && typeof agySettings.model === 'string') {
      const rawAgyModel = agySettings.model.replace(/\s*\([^)]*\)\s*$/, '').trim();
      const slug = rawAgyModel.toLowerCase().replace(/\s+/g, '-');
      defaultModel = (agyLive.models.length > 0 ? agyLive.models : base.models || []).includes(slug) ? slug : rawAgyModel;
      if (defaultModel) configuredModels.push(defaultModel);
    }
    const detected = Boolean(resolvedPath);
    if (detected) detectedRuntimes.push('antigravity');
    runtimes.antigravity = {
      detected,
      ready: detected,
      binary: bin,
      resolvedPath,
      version,
      defaultModel: detected ? defaultModel || agyLive.models[0] || null : null,
      models: detected
        ? uniqueStrings([...configuredModels, ...agyLive.models, ...agyScan.models])
        : uniqueStrings(agyScan.models),
      efforts: agyLive.efforts.length > 0 ? agyLive.efforts : undefined,
      agents: uniqueStrings([...(detected ? agyLive.agents : []), ...agyScan.agents]),
      skills: detected ? skills : [],
    };
  }

  // 4. OpenCode
  {
    const base = baseRegistry.runtimes?.opencode || {};
    const binInfo = findBinary(cliSpecs.opencode);
    const bin = binInfo?.name || null;
    const resolvedPath = binInfo?.path || null;
    const version = probeVersion(resolvedPath);
    const ocLiveModels = probeOpenCodeLive(resolvedPath);
    const ocModels = [...ocLiveModels];
    let defaultModel = null;
    for (const cp of [
      path.join(projectDir, 'opencode.json'),
      path.join(home, '.config', 'opencode', 'opencode.json'),
    ]) {
      const cfg = readJsonSafe(cp);
      if (!cfg) continue;
      if (typeof cfg.model === 'string') {
        if (!defaultModel) defaultModel = cfg.model;
        ocModels.push(cfg.model);
      }
      if (typeof cfg.small_model === 'string') ocModels.push(cfg.small_model);
      if (cfg.provider && typeof cfg.provider === 'object') {
        Object.entries(cfg.provider).forEach(([provName, provCfg]) => {
          if (provCfg && provCfg.models && typeof provCfg.models === 'object') {
            Object.keys(provCfg.models).forEach((mKey) => {
              ocModels.push(mKey.includes('/') ? mKey : `${provName}/${mKey}`);
            });
          }
        });
      }
    }
    const ocScan = scannedAgentsByRuntime.opencode;
    const detected = Boolean(resolvedPath);
    if (detected) detectedRuntimes.push('opencode');
    runtimes.opencode = {
      detected,
      ready: detected,
      binary: bin,
      resolvedPath,
      version,
      defaultModel: detected ? defaultModel || ocModels[0] || null : null,
      models: detected
        ? uniqueStrings([...ocModels, ...ocScan.models, ...ollamaPrefixed])
        : uniqueStrings(ocScan.models),
      agents: ocScan.agents,
    };
  }

  // 5. Hermes
  {
    const base = baseRegistry.runtimes?.hermes || {};
    const binInfo = findBinary(cliSpecs.hermes);
    const bin = binInfo?.name || null;
    const resolvedPath = binInfo?.path || null;
    const version = probeVersion(resolvedPath);
    const hermesScan = scannedAgentsByRuntime.hermes;
    const skills = scanSkillDirs([path.join(projectDir, '.hermes', 'skills'), path.join(home, '.hermes', 'skills')]);
    const hermesCfgText = readTextSafe(path.join(home, '.hermes', 'config.yaml'));
    const hermesModelMatch = hermesCfgText?.match(/^\s*model\s*:\s*["']?([^\s"'#]+)["']?/m);
    const hermesDefaultModel = hermesModelMatch ? hermesModelMatch[1].trim() : null;
    const detected = Boolean(resolvedPath);
    if (detected) detectedRuntimes.push('hermes');
    runtimes.hermes = {
      detected,
      ready: detected,
      binary: bin,
      resolvedPath,
      version,
      defaultModel: detected ? hermesDefaultModel || null : null,
      models: detected
        ? uniqueStrings([...(hermesDefaultModel ? [hermesDefaultModel] : []), ...hermesScan.models, ...ollamaPrefixed])
        : uniqueStrings(hermesScan.models),
      agents: hermesScan.agents,
      skills: detected ? skills : [],
    };
  }

  // 6. Kiro (live `kiro-cli chat --list-models` + .md/.json agents in project & global ~/.kiro/agents)
  {
    const base = baseRegistry.runtimes?.kiro || {};
    const kiroCliBin = findBinary(['kiro-cli']);
    const binInfo = kiroCliBin || findBinary(['kiro']);
    const bin = binInfo?.name || null;
    const resolvedPath = binInfo?.path || null;
    const version = probeVersion(resolvedPath);
    const kiroLive = probeKiroLive(kiroCliBin?.path || null);
    const kiroScan = scannedAgentsByRuntime.kiro;
    const kiroAgents = [...kiroScan.agents];
    const kiroCliCfg = readJsonSafe(path.join(home, '.kiro', 'settings', 'cli.json'));
    const kiroDefaultModel = typeof kiroCliCfg?.model === 'string' && kiroCliCfg.model.trim() ? kiroCliCfg.model.trim() : null;
    const kiroModels = uniqueStrings([
      ...kiroLive.models,
      ...(kiroDefaultModel ? [kiroDefaultModel] : []),
      ...kiroScan.models,
    ]);
    const hasKiroDir =
      fs.existsSync(path.join(home, '.kiro')) ||
      fs.existsSync(path.join(projectDir, '.kiro', 'agents')) ||
      kiroAgents.length > 0;
    const detected = Boolean(resolvedPath || hasKiroDir);
    if (detected) detectedRuntimes.push('kiro');
    runtimes.kiro = {
      detected,
      ready: Boolean(resolvedPath),
      binary: bin,
      resolvedPath,
      version,
      defaultModel: kiroDefaultModel || kiroLive.defaultModel || kiroModels[0] || null,
      models: kiroModels,
      agents: uniqueStrings(kiroAgents),
    };
  }

  // 7. Openbot & Grokbot
  for (const rtId of ['openbot', 'grokbot']) {
    const base = baseRegistry.runtimes?.[rtId] || {};
    const binInfo = findBinary(cliSpecs[rtId]);
    const bin = binInfo?.name || null;
    const resolvedPath = binInfo?.path || null;
    const version = probeVersion(resolvedPath);
    const botScan = scannedAgentsByRuntime[rtId] || { agents: [], models: [] };
    const detected = Boolean(resolvedPath);
    if (detected) detectedRuntimes.push(rtId);
    runtimes[rtId] = {
      detected,
      ready: detected,
      binary: bin,
      resolvedPath,
      version,
      defaultModel: botScan.models[0] || null,
      models: uniqueStrings(botScan.models),
      agents: uniqueStrings(botScan.agents),
    };
  }

  // 8. Portable (generic fallback; aggregates live-detected models + local Ollama models)
  {
    const allLiveModels = uniqueStrings([
      ...ollamaPrefixed,
      ...Object.values(runtimes)
        .filter((r) => r.detected)
        .flatMap((r) => r.models || []),
    ]);
    const allAgents = uniqueStrings(Object.values(runtimes).flatMap((r) => r.agents || []));
    runtimes.portable = {
      detected: false,
      binary: null,
      defaultModel: allLiveModels[0] || null,
      models: allLiveModels,
      agents: allAgents,
    };
  }

  // Optional user override file: agenticworkflow.config.json
  const resolvedConfigPath = configPath || path.join(projectDir, 'agenticworkflow.config.json');
  const userConfig = readJsonSafe(resolvedConfigPath);
  if (userConfig && typeof userConfig === 'object') {
    if (userConfig.runtimes && typeof userConfig.runtimes === 'object') {
      for (const [rtId, override] of Object.entries(userConfig.runtimes)) {
        if (!override || typeof override !== 'object') continue;
        const current = runtimes[rtId] || { detected: true, binary: null, models: [], agents: [] };
        runtimes[rtId] = {
          ...current,
          ...override,
          detected: override.detected !== undefined ? Boolean(override.detected) : true,
          models: uniqueStrings([...(override.models || []), ...(current.models || [])]),
          agents: uniqueStrings([...(override.agents || []), ...(current.agents || [])]),
        };
        if (runtimes[rtId].detected && rtId !== 'portable' && !detectedRuntimes.includes(rtId)) {
          detectedRuntimes.push(rtId);
        }
      }
    }
    if (Array.isArray(userConfig.models) && userConfig.models.length > 0) {
      runtimes.portable.models = uniqueStrings([...userConfig.models, ...runtimes.portable.models]);
    }
    if (Array.isArray(userConfig.agents) && userConfig.agents.length > 0) {
      runtimes.portable.agents = uniqueStrings([...userConfig.agents, ...runtimes.portable.agents]);
    }
  }

  const defaultRuntime =
    (userConfig?.defaultRuntime && runtimes[userConfig.defaultRuntime] ? userConfig.defaultRuntime : null) ||
    detectedRuntimes[0] ||
    'portable';

  return {
    schemaVersion: SPEC_VERSION,
    generatedAt: new Date().toISOString(),
    projectName: path.basename(projectDir),
    detectedRuntimes,
    defaultRuntime,
    localModels: {
      ollama: ollamaModels,
    },
    workspaceLists,
    runtimes,
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    process.exit(0);
  }

  if (args.agentsOnly) {
    const result = scanAllRuntimeAgents(args.project);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return;
  }

  const profile = detectEnvironment({
    projectDir: args.project,
    configPath: args.config,
    noOllama: args.noOllama,
  });

  const json = JSON.stringify(profile, null, 2) + '\n';
  if (args.stdout) {
    process.stdout.write(json);
    return;
  }

  fs.mkdirSync(path.dirname(args.out), { recursive: true });
  fs.writeFileSync(args.out, json, 'utf8');

  console.log(`\nAgenticWorkflow Environment Profile Generated`);
  console.log(`Output           : ${args.out}`);
  console.log(`Detected runtimes: ${profile.detectedRuntimes.length ? profile.detectedRuntimes.join(', ') : 'none (using portable)'}`);
  console.log(`Default runtime  : ${profile.defaultRuntime}`);
  if (profile.localModels.ollama.length > 0) {
    console.log(`Ollama models    : ${profile.localModels.ollama.join(', ')}`);
  }
  for (const rtId of profile.detectedRuntimes) {
    const rt = profile.runtimes[rtId];
    console.log(
      `  - ${rtId.padEnd(13)} default=${rt.defaultModel || '-'} | models=${rt.models.length} | local agents=${rt.agents.length}`
    );
  }
  console.log(`\nServe this directory with any static web server (Nginx, Caddy, Docker, or python3 -m http.server 9090).`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  main();
}
