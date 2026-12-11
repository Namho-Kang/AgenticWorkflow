#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getStepChatCommand } from '../core/builder-core.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PROFILES_PATH = path.resolve(__dirname, '..', 'spec', 'runtime-profiles.json');

// ---------------------------------------------------------------------------
// Minimal zero-dependency YAML parser tailored for AgenticWorkflow files
// ---------------------------------------------------------------------------

function stripInlineComment(raw) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && raw[i - 1] !== '\\') {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(raw[i - 1])) {
        return raw.slice(0, i).trimEnd();
      }
    }
  }
  return raw.trimEnd();
}

function splitTopLevel(str, delimiter = ',') {
  const parts = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  let depthBracket = 0;
  let depthBrace = 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && str[i - 1] !== '\\') inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === '[') depthBracket += 1;
      else if (ch === ']') depthBracket -= 1;
      else if (ch === '{') depthBrace += 1;
      else if (ch === '}') depthBrace -= 1;
      else if (ch === delimiter && depthBracket === 0 && depthBrace === 0) {
        parts.push(cur.trim());
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim().length > 0) parts.push(cur.trim());
  return parts;
}

function findUnquotedColon(str) {
  let inSingle = false;
  let inDouble = false;
  let depthBracket = 0;
  let depthBrace = 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && str[i - 1] !== '\\') inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === '[') depthBracket += 1;
      else if (ch === ']') depthBracket -= 1;
      else if (ch === '{') depthBrace += 1;
      else if (ch === '}') depthBrace -= 1;
      else if (ch === ':' && depthBracket === 0 && depthBrace === 0) {
        const next = str[i + 1];
        if (next === undefined || /\s/.test(next)) return i;
      }
    }
  }
  return -1;
}

function parseScalar(raw) {
  const s = raw.trim();
  if (s === '' || s === 'null' || s === '~') return null;
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    const inner = s.slice(1, -1);
    return s.startsWith('"') ? inner.replace(/\\"/g, '"').replace(/\\n/g, '\n') : inner.replace(/''/g, "'");
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner, ',').map(parseScalar);
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const inner = s.slice(1, -1).trim();
    const obj = {};
    if (!inner) return obj;
    for (const pair of splitTopLevel(inner, ',')) {
      const idx = findUnquotedColon(pair);
      if (idx !== -1) {
        const k = parseKey(pair.slice(0, idx));
        const v = parseScalar(pair.slice(idx + 1));
        obj[k] = v;
      }
    }
    return obj;
  }
  return s;
}

function parseKey(raw) {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

export function parseYaml(text) {
  const rawLines = text.replace(/\r\n/g, '\n').split('\n');
  const lines = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const cleaned = stripInlineComment(rawLines[i]);
    if (!cleaned.trim()) continue;
    const indent = cleaned.length - cleaned.trimStart().length;
    lines.push({ indent, text: cleaned.trim(), raw: rawLines[i] });
  }

  let pos = 0;

  function parseBlock(minIndent) {
    if (pos >= lines.length) return null;
    const first = lines[pos];
    if (first.indent < minIndent) return null;
    if (first.text === '-' || first.text.startsWith('- ')) {
      return parseSequence(first.indent);
    }
    return parseMapping(first.indent);
  }

  function parseSequence(seqIndent) {
    const arr = [];
    while (pos < lines.length) {
      const line = lines[pos];
      if (line.indent < seqIndent) break;
      if (line.indent > seqIndent) break;
      if (!(line.text === '-' || line.text.startsWith('- '))) break;

      const rest = line.text === '-' ? '' : line.text.slice(2).trim();
      pos += 1;

      if (!rest) {
        if (pos < lines.length && lines[pos].indent > seqIndent) {
          arr.push(parseBlock(lines[pos].indent));
        } else {
          arr.push(null);
        }
        continue;
      }

      const colonIdx = findUnquotedColon(rest);
      if (colonIdx !== -1 && !rest.startsWith('{') && !rest.startsWith('[')) {
        const item = {};
        const key = parseKey(rest.slice(0, colonIdx));
        const valStr = rest.slice(colonIdx + 1).trim();
        if (valStr === '|' || valStr === '>') {
          item[key] = readBlockScalar(seqIndent + 2, valStr === '>');
        } else if (valStr === '') {
          if (pos < lines.length && lines[pos].indent > seqIndent + 1) {
            item[key] = parseBlock(lines[pos].indent);
          } else {
            item[key] = null;
          }
        } else {
          item[key] = parseScalar(valStr);
        }

        if (pos < lines.length && lines[pos].indent > seqIndent) {
          const nestedIndent = lines[pos].indent;
          const extra = parseMapping(nestedIndent);
          Object.assign(item, extra);
        }
        arr.push(item);
      } else {
        arr.push(parseScalar(rest));
      }
    }
    return arr;
  }

  function readBlockScalar(minIndent, fold) {
    const chunks = [];
    let baseIndent = null;
    while (pos < lines.length) {
      const l = lines[pos];
      if (l.indent < minIndent) break;
      if (baseIndent === null) baseIndent = l.indent;
      chunks.push(l.raw.slice(baseIndent));
      pos += 1;
    }
    return fold ? chunks.join(' ').trim() : chunks.join('\n');
  }

  function parseMapping(mapIndent) {
    const obj = {};
    while (pos < lines.length) {
      const line = lines[pos];
      if (line.indent < mapIndent) break;
      if (line.indent > mapIndent) break;
      if (line.text === '-' || line.text.startsWith('- ')) break;

      const colonIdx = findUnquotedColon(line.text);
      if (colonIdx === -1) {
        pos += 1;
        continue;
      }
      const key = parseKey(line.text.slice(0, colonIdx));
      const valStr = line.text.slice(colonIdx + 1).trim();
      pos += 1;

      if (/^[|>][+-]?$/.test(valStr)) {
        obj[key] = readBlockScalar(mapIndent + 1, valStr.startsWith('>'));
      } else if (valStr === '') {
        if (pos < lines.length && lines[pos].indent > mapIndent) {
          obj[key] = parseBlock(lines[pos].indent);
        } else {
          obj[key] = null;
        }
      } else {
        obj[key] = parseScalar(valStr);
      }
    }
    return obj;
  }

  return parseBlock(0);
}

// ---------------------------------------------------------------------------
// Resolution helpers (Agent / Model / Effort)
// ---------------------------------------------------------------------------

function normalizeArray(val) {
  if (!val) return [];
  return Array.isArray(val) ? val : [val];
}

export function resolveModelForRuntime(step, profile) {
  const rawModel = step?.executor?.model ? String(step.executor.model).trim() : '';
  const policy = step?.executor?.modelPolicy ? String(step.executor.modelPolicy).trim() : '';

  if (rawModel === 'orchestrator') {
    return { value: 'orchestrator', mappedFrom: null, orchestratorManaged: true };
  }
  if (rawModel) {
    if ((profile.models || []).includes(rawModel)) {
      return { value: rawModel, mappedFrom: null };
    }
    if (profile.modelAliasMap && profile.modelAliasMap[rawModel]) {
      return { value: profile.modelAliasMap[rawModel], mappedFrom: rawModel };
    }
    return { value: rawModel, mappedFrom: null };
  }
  if (policy && profile.modelTierMap && profile.modelTierMap[policy]) {
    return { value: profile.modelTierMap[policy], mappedFrom: `policy:${policy}` };
  }
  return { value: profile.defaultModel || 'default', mappedFrom: 'default' };
}

export function resolveEffortForRuntime(step, profile, resolvedModel = null) {
  if (resolvedModel && Array.isArray(profile.noEffortModels) && profile.noEffortModels.includes(resolvedModel.value)) {
    return { value: 'auto', mappedFrom: null, managed: true };
  }
  const rawEffort = step?.executor?.effort ? String(step.executor.effort).trim() : '';
  if (rawEffort === 'orchestrator' || rawEffort === 'auto') {
    return { value: rawEffort, mappedFrom: null, orchestratorManaged: true };
  }
  if (rawEffort) {
    if (profile.efforts.includes(rawEffort)) {
      return { value: rawEffort, mappedFrom: null };
    }
    if (profile.effortFallbackMap && profile.effortFallbackMap[rawEffort]) {
      return { value: profile.effortFallbackMap[rawEffort], mappedFrom: rawEffort };
    }
  }
  return { value: profile.defaultEffort, mappedFrom: rawEffort || 'default' };
}

function summarizeStepContract(step, resolvedModel, resolvedEffort, workflowPath, workflowDir = '') {
  const inputs = normalizeArray(step.inputs);
  const requiredInputs = inputs.filter((i) => i && i.required !== false);
  const retryInputs = inputs.filter((i) => i && i.required === false && !i.from && !i.source);
  const verifications = normalizeArray(step.verification);
  const outputs = normalizeArray(step.outputs);
  const onPass = normalizeArray(step.transitions?.on_pass);
  const onFail = normalizeArray(step.transitions?.on_fail);

  const lines = [];
  if (step.uses) {
    lines.push(`Invoke reusable sub-workflow \`${step.uses}\` for step **${step.name || step.id}** (\`${step.id}\`).`);
    if (step.with && typeof step.with === 'object' && Object.keys(step.with).length > 0) {
      lines.push('');
      lines.push('## Sub-workflow Inputs (`with`)');
      for (const [k, v] of Object.entries(step.with)) {
        lines.push(`- \`${k}\`: \`${v}\``);
      }
    }
  } else {
    lines.push(`You execute the **${step.name || step.id}** (\`${step.id}\`) step of \`${workflowPath}\`.`);
    lines.push('');
    lines.push('## Executor');
    const agentVal = step.executor?.agent || step.executor?.role || step.id;
    const isOrchAgent = agentVal === 'orchestrator' || agentVal === 'auto';
    lines.push(`- Role/Agent: \`${agentVal}\`${isOrchAgent ? ' (orchestrator decides dynamically)' : ''}`);
    lines.push(`- Model: \`${resolvedModel.value}\`${resolvedModel.orchestratorManaged ? ' (orchestrator decides dynamically)' : resolvedModel.mappedFrom ? ` (mapped from \`${resolvedModel.mappedFrom}\`)` : ''}`);
    lines.push(`- Effort: \`${resolvedEffort.value}\`${resolvedEffort.orchestratorManaged ? ' (orchestrator decides dynamically)' : resolvedEffort.mappedFrom ? ` (mapped from \`${resolvedEffort.mappedFrom}\`)` : ''}`);
  }

  if (step.execution?.mode === 'for_each') {
    lines.push('');
    lines.push('## Parallel Execution (`for_each`)');
    lines.push(`- Source list: \`${step.execution.items}\`${step.execution.item_key ? ` (field: \`${step.execution.item_key}\`)` : ''}`);
    if (step.execution.dependency_field) {
      lines.push(`- Dependency field: \`${step.execution.dependency_field}\` (run independent items in parallel; wait for prerequisites when set)`);
    } else {
      lines.push('- Dependencies: none (all items may execute in parallel)');
    }
    if (step.execution.max_concurrency) {
      lines.push(`- Max concurrency: \`${step.execution.max_concurrency}\``);
    }
  }

  if (step.instructions && String(step.instructions).trim()) {
    lines.push('');
    lines.push('## Step Instructions');
    lines.push(String(step.instructions).trim());
  }

  lines.push('');
  lines.push('## Inputs');
  if (requiredInputs.length > 0) {
    for (const inp of requiredInputs) {
      const origin = inp.from ? `from \`${inp.from}\`` : inp.source ? `source \`${inp.source}\`` : 'required';
      const loc = inp.path ? `, file: \`${inp.path}\`` : inp.dir || workflowDir ? `, dir: \`${inp.dir || workflowDir}\`` : '';
      lines.push(`- Required: \`${inp.name}\` (${origin}${loc})`);
    }
  } else {
    lines.push('- Required: none');
  }
  if (retryInputs.length > 0) {
    lines.push(`- Optional inputs (read if present, skip if missing): ${retryInputs.map((i) => `\`${i.name}\``).join(', ')}`);
  }

  if (verifications.length > 0) {
    lines.push('');
    lines.push('## Verification Gates');
    for (const v of verifications) {
      if (!v) continue;
      if (v.type === 'deterministic') {
        lines.push(`- [Shell Command] \`${v.id || 'check'}\`: run \`${v.command || v.rule || ''}\` (expect exit code \`${v.expectExitCode ?? 0}\`)`);
      } else if (v.type === 'judge') {
        lines.push(`- [AI Review] \`${v.id || 'judge'}\`: ${v.rubric || v.rule || ''}`);
      } else if (v.type === 'human') {
        lines.push(`- [Human Approval] \`${v.id || 'approval'}\`: ${v.message || 'Require human approval before continuing.'}`);
      }
    }
  }

  lines.push('');
  lines.push('## Outputs');
  for (const out of outputs) {
    if (!out) continue;
    const loc = out.path ? ` (path: \`${out.path}\`)` : out.dir || workflowDir ? ` (save to: \`${out.dir || workflowDir}\`)` : '';
    const modeTag = out.mode === 'update' ? ' [updates existing input]' : '';
    lines.push(`- \`${out.name}\`${modeTag}${loc}`);
  }

  lines.push('');
  lines.push('## Transitions & Loop Bounds');
  if (step.trigger?.join) {
    lines.push(`- Incoming join mode: \`${step.trigger.join}\``);
  }
  for (const edge of onPass) {
    if (!edge) continue;
    if (Array.isArray(edge.parallel)) {
      lines.push(`- On pass${edge.when ? ` when \`${edge.when}\`` : ''}: run in parallel → ${edge.parallel.map((t) => `\`${t}\``).join(' + ')}`);
    } else {
      lines.push(`- On pass${edge.when ? ` when \`${edge.when}\`` : ''}: goto \`${edge.goto}\``);
    }
  }
  for (const edge of onFail) {
    if (!edge) continue;
    const maxStr = edge.bounds?.max ? `max ${edge.bounds.max}` : 'bounded';
    const injectStr = edge.inject ? ` · inject ${Object.keys(edge.inject).map((k) => `\`${k}\``).join(', ')}` : '';
    const escParts = [];
    if (edge.escalate?.model) escParts.push(`model=${edge.escalate.model}`);
    if (edge.escalate?.effort) escParts.push(`effort=${edge.escalate.effort}`);
    const escStr = escParts.length > 0 ? ` · escalate (${escParts.join(', ')})` : '';
    const exhStr = edge.onExhausted?.goto ? ` · onExhausted → \`${edge.onExhausted.goto}\`` : '';
    lines.push(`- On fail${edge.when ? ` when \`${edge.when}\`` : ''}: goto \`${edge.goto}\` (${maxStr}${injectStr}${escStr}${exhStr})`);
  }

  if (retryInputs.length > 0 || (step.retry_instruction && String(step.retry_instruction).trim())) {
    const retryLine =
      (step.retry_instruction && String(step.retry_instruction).trim()) ||
      `On retry: review the injected feedback (${retryInputs.map((i) => i.name).join(', ')}) and fix the root cause before re-verifying.`;
    lines.push('');
    lines.push(`> **Retry appendix**: ${retryLine}`);
  }

  return lines.join('\n');
}

function buildWorkflowOverviewMarkdown(doc, profile, workflowPath, stepResolutions) {
  const wfId = doc.metadata?.id || 'workflow';
  const wfName = doc.metadata?.name || wfId;
  const rows = stepResolutions.map(({ step, model, effort }) => {
    const passTargets = normalizeArray(step.transitions?.on_pass)
      .map((e) => (Array.isArray(e?.parallel) ? `parallel(${e.parallel.join(' + ')})` : e?.goto))
      .filter(Boolean)
      .join(', ') || 'END';
    const failTargets = normalizeArray(step.transitions?.on_fail)
      .map((e) => {
        if (!e?.goto) return '';
        const esc = e.escalate?.model || e.escalate?.effort ? ` ↑${[e.escalate.model, e.escalate.effort].filter(Boolean).join('/')}` : '';
        return `${e.goto}${e.bounds?.max ? ` (max ${e.bounds.max})` : ''}${esc}`;
      })
      .filter(Boolean)
      .join(', ') || '—';
    const execCell = step.uses ? `uses: ${step.uses}` : `\`${model.value}\``;
    const effCell = step.uses ? '—' : `\`${effort.value}\``;
    return `| \`${step.id}\` | ${step.name || step.id} | ${execCell} | ${effCell} | ${passTargets} | ${failTargets} |`;
  });

  const hasUltracode = stepResolutions.some((r) => r.effort.value === 'ultracode');
  const fullChatCmd = getStepChatCommand(wfId, '', profile.id);
  const stepCmdRows = stepResolutions.map(({ step }) => {
    const cmdInfo = getStepChatCommand(wfId, step.id, profile.id);
    return `| \`${step.id}\` | ${step.name || step.id} | \`${cmdInfo.command}\` | \`${cmdInfo.filePath}\` |`;
  });
  const lines = [
    `## AgenticWorkflow: ${wfName} (\`${wfId}\`)`,
    '',
    `- Source of truth: \`${workflowPath}\``,
    `- Runtime profile: **${profile.name}** (\`${profile.id}\`)`,
    `- Full workflow command: \`${fullChatCmd.command}\``,
    '',
    '| Step ID | Name | Model | Effort | On Pass | On Fail |',
    '| :--- | :--- | :--- | :--- | :--- | :--- |',
    ...rows,
    '',
    '### Per-Step Execution Commands (Single Step Only)',
    '| Step ID | Name | Chat Command | Prompt File |',
    '| :--- | :--- | :--- | :--- |',
    ...stepCmdRows,
    '',
    '### Execution Rules',
    '- Execute steps strictly in workflow order and do not advance until every `verification` gate passes.',
    '- To run a **single step only**, invoke its per-step command above (or ask the agent to run only that step): execute only that step and its verification gates, then stop and report the next transition.',
    '- On `on_fail`, inject failure artifacts into the target step\'s `required: false` slots and never exceed `bounds.max`.',
    '- When `bounds.max` is reached, immediately follow `onExhausted` (`HUMAN_ESCALATION` or `ABORT`).',
  ];
  if (hasUltracode && profile.id === 'claude-code') {
    lines.push('- Steps marked `effort: ultracode` run at `xhigh` reasoning with autonomous multi-subagent orchestration (`/effort ultracode`).');
  }
  return lines.join('\n');
}

function escapeTomlString(str) {
  return String(str ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function escapeYamlScalar(str) {
  const s = String(str ?? '');
  if (/[:#\[\]{},&*!?|>\'"%@`\n]/.test(s) || s.trim() !== s || s === '') {
    return JSON.stringify(s);
  }
  return s;
}

function buildSingleStepCommandMarkdown(doc, stepResolution, profile, workflowPath) {
  const { step, model, effort } = stepResolution;
  const wfId = doc.metadata?.id || 'workflow';
  const wfName = doc.metadata?.name || wfId;
  const wfDir = doc.workspace?.dir || '';
  const vars = Array.isArray(doc.workspace?.variables) ? doc.workspace.variables.filter(Boolean) : [];
  const varOpts = doc.workspace?.variableOptions && typeof doc.workspace.variableOptions === 'object'
    ? doc.workspace.variableOptions
    : {};
  const desc = `Run ONLY step "${step.name || step.id}" (${step.id}) from ${wfName} (${wfId}).`;
  const lines = [
    '---',
    `description: ${escapeYamlScalar(desc)}`,
    '---',
    '',
    `# Run Single Step: ${step.name || step.id} (\`${step.id}\`)`,
    '',
    `Execute **ONLY** step \`${step.id}\` from \`${workflowPath}\` (workflow: **${wfName}**).`,
    '',
    '## Single-Step Rules',
    `1. Load \`${workflowPath}\` and locate step \`${step.id}\`.`,
    '2. If the user passed arguments (`$ARGUMENTS`), parse any `key=value` variable overrides from them.',
  ];
  if (vars.length > 0) {
    const varSummary = vars.map((v) => {
      const opts = Array.isArray(varOpts[v]) && varOpts[v].length > 0 ? ` (options: ${varOpts[v].join(', ')})` : '';
      return `\`{${v}}\`${opts}`;
    }).join(', ');
    lines.push(`3. Resolve required workspace variables before running: ${varSummary}. Ask the user for any missing variable value.`);
  } else {
    lines.push('3. No dynamic workspace variables are required for this workflow.');
  }
  if (step.assignee) {
    lines.push(`4. Step assignee: \`${step.assignee}\`.`);
  }
  lines.push(
    '5. Reuse any upstream input files already on disk. If a required input file is missing, report the missing path and ask before fabricating it.',
    '6. Execute this step, produce its outputs, and run ALL declared `verification` gates (`deterministic`, `judge`, `human`).',
    '7. **STOP after this step finishes.** Report pass/fail, produced outputs, and the next `on_pass` / `on_fail` transition target — do **NOT** automatically continue to downstream steps unless the user explicitly asks to run from this step onwards.',
    '',
    '---',
    '',
    summarizeStepContract(step, model, effort, workflowPath, wfDir),
    '',
  );
  return lines.join('\n');
}

function buildFullWorkflowCommandMarkdown(doc, profile, workflowPath, stepResolutions) {
  const wfId = doc.metadata?.id || 'workflow';
  const wfName = doc.metadata?.name || wfId;
  const vars = Array.isArray(doc.workspace?.variables) ? doc.workspace.variables.filter(Boolean) : [];
  const varOpts = doc.workspace?.variableOptions && typeof doc.workspace.variableOptions === 'object'
    ? doc.workspace.variableOptions
    : {};
  const lines = [
    '---',
    `description: ${escapeYamlScalar(`Run the full "${wfName}" AgenticWorkflow (${workflowPath}).`)}`,
    '---',
    '',
    `# Run Workflow: ${wfName} (\`${wfId}\`)`,
    '',
    `Read \`${workflowPath}\` in full and execute it strictly using the \`agenticworkflow-runner\` rules.`,
    '',
    '- If `$ARGUMENTS` contains `step=<id>` (or a single step ID), run ONLY that step and stop.',
    '- If `$ARGUMENTS` contains `from=<id>`, start from step `<id>` and continue to `END`.',
    '- Parse any `key=value` variable pairs from `$ARGUMENTS`.',
  ];
  if (vars.length > 0) {
    const varSummary = vars.map((v) => {
      const opts = Array.isArray(varOpts[v]) && varOpts[v].length > 0 ? ` (options: ${varOpts[v].join(', ')})` : '';
      return `\`{${v}}\`${opts}`;
    }).join(', ');
    lines.push(`- Workspace variables: ${varSummary}. Ask the user for any missing values before starting.`);
  }
  lines.push(
    '',
    '## Steps',
    ...stepResolutions.map(({ step }) => {
      const cmd = getStepChatCommand(wfId, step.id, profile.id);
      return `- \`${step.id}\` (${step.name || step.id}) — single-step command: \`${cmd.command}\``;
    }),
    '',
  );
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// File bundle generator per runtime (shared concept with Studio!)
// ---------------------------------------------------------------------------

export function generateInstallPlan(doc, rawYaml, profile) {
  const wfId = (doc.metadata?.id || 'workflow').replace(/[^a-zA-Z0-9_-]/g, '-');
  const wfName = doc.metadata?.name || wfId;
  const steps = Array.isArray(doc.steps) ? doc.steps : [];
  const workflowPath = profile.install.workflowPath.replace(/\{workflowId\}/g, wfId);

  const stepResolutions = steps.map((step) => {
    const model = resolveModelForRuntime(step, profile);
    return { step, model, effort: resolveEffortForRuntime(step, profile, model) };
  });

  const files = [];
  const strategy = profile.install.strategy;

  // 1. Always install the portable source-of-truth workflow YAML
  files.push({
    path: workflowPath,
    mode: 'write',
    content: rawYaml.endsWith('\n') ? rawYaml : `${rawYaml}\n`,
  });

  const overviewMd = buildWorkflowOverviewMarkdown(doc, profile, workflowPath, stepResolutions);
  const wfDir = doc.workspace?.dir || '';
  const buildStepContractsMd = (refPath) =>
    stepResolutions
      .map(({ step, model, effort }) => `### Step: \`${step.id}\` (${step.name || step.id})\n\n${summarizeStepContract(step, model, effort, refPath, wfDir)}`)
      .join('\n\n---\n\n');

  if (strategy === 'claude-code' || strategy === 'codex' || strategy === 'opencode') {
    const stepDetails = buildStepContractsMd(workflowPath);
    files.push({
      path: profile.install.entrypointFile,
      mode: 'merge-section',
      markerId: `agenticworkflow:${wfId}`,
      content: `${overviewMd}\n\n## Step Contracts\n\n${stepDetails}\n`,
    });
  } else if (strategy === 'antigravity') {
    const skillDir = profile.install.skillDir.replace(/\{workflowId\}/g, wfId);
    const stepDetails = buildStepContractsMd('references/workflow.yaml');
    const skillMd = [
      '---',
      `name: ${wfId}`,
      `description: ${escapeYamlScalar(doc.metadata?.description || `Executes the ${wfName} AgenticWorkflow pipeline.`)}`,
      '---',
      '',
      overviewMd,
      '',
      '## Step Contracts',
      '',
      stepDetails,
      '',
    ].join('\n');
    files.push({
      path: `${skillDir}/SKILL.md`,
      mode: 'write',
      content: skillMd,
    });
  } else if (strategy === 'hermes') {
    const skillDir = profile.install.skillDir.replace(/\{workflowId\}/g, wfId);
    const stepDetails = buildStepContractsMd(workflowPath);
    const skillMd = [
      '---',
      `name: ${wfId}`,
      `description: ${escapeYamlScalar(doc.metadata?.description || `Hermes Agent skill for ${wfName}`)}`,
      '---',
      '',
      overviewMd,
      '',
      '## Step Contracts',
      '',
      stepDetails,
      '',
    ].join('\n');
    files.push({
      path: `${skillDir}/SKILL.md`,
      mode: 'write',
      content: skillMd,
    });
  } else if (strategy === 'kiro') {
    const steeringPath = profile.install.steeringPath.replace(/\{workflowId\}/g, wfId);
    const stepDetails = buildStepContractsMd(workflowPath);
    files.push({
      path: steeringPath,
      mode: 'write',
      content: `# Kiro Workflow Steering\n\n${overviewMd}\n\n## Step Contracts\n\n${stepDetails}\n`,
    });
  } else if (strategy === 'bot-adapter') {
    const adapterPath = profile.install.adapterPath.replace(/\{workflowId\}/g, wfId);
    const adapterYaml = [
      `# ${profile.name} adapter generated from AgenticWorkflow`,
      `runtime: ${profile.id}`,
      `workflow: ${workflowPath}`,
      `workflowId: ${wfId}`,
      'steps:',
      ...stepResolutions.flatMap(({ step, model, effort }) => [
        `  - id: ${step.id}`,
        `    name: ${escapeYamlScalar(step.name || step.id)}`,
        `    agent: ${escapeYamlScalar(step.executor?.agent || step.id)}`,
        `    model: ${escapeYamlScalar(model.value)}`,
        `    effort: ${escapeYamlScalar(effort.value)}`,
      ]),
      '',
    ].join('\n');
    files.push({
      path: adapterPath,
      mode: 'write',
      content: adapterYaml,
    });
  }

  if (strategy !== 'bot-adapter') {
    const fullCmdInfo = getStepChatCommand(wfId, '', profile.id);
    if (strategy !== 'hermes') {
      files.push({
        path: fullCmdInfo.filePath,
        mode: 'write',
        content: buildFullWorkflowCommandMarkdown(doc, profile, workflowPath, stepResolutions),
      });
    }
    for (const sr of stepResolutions) {
      const stepCmdInfo = getStepChatCommand(wfId, sr.step.id, profile.id);
      files.push({
        path: stepCmdInfo.filePath,
        mode: 'write',
        content: buildSingleStepCommandMarkdown(doc, sr, profile, workflowPath),
      });
    }
  }

  return { wfId, wfName, workflowPath, stepResolutions, files };
}

export function mergeMarkedSection(existingContent, markerId, sectionContent) {
  const startTag = `<!-- ${markerId}:start -->`;
  const endTag = `<!-- ${markerId}:end -->`;
  const block = `${startTag}\n${sectionContent.trim()}\n${endTag}`;

  const startIdx = existingContent.indexOf(startTag);
  const endIdx = existingContent.indexOf(endTag);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = existingContent.slice(0, startIdx).trimEnd();
    const after = existingContent.slice(endIdx + endTag.length).trimStart();
    return [before, block, after].filter(Boolean).join('\n\n') + '\n';
  }
  const trimmed = existingContent.trimEnd();
  return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
}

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
