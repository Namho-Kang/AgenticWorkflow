#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYaml, resolveEffortForRuntime } from './install-workflow.mjs';
import { SPEC_VERSION, SPEC_VERSION_PATTERN } from './spec-version.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PROFILES_PATH = path.resolve(__dirname, '..', 'spec', 'runtime-profiles.json');

const TERMINAL_STATES = new Set(['END', 'ABORT', 'HUMAN_ESCALATION']);
const ALLOWED_TOP_KEYS = new Set(['specVersion', 'kind', 'orchestration', 'metadata', 'workspace', 'steps']);
const ALLOWED_STEP_KEYS = new Set(['id', 'name', 'assignee', 'uses', 'with', 'bounds', 'trigger', 'execution', 'instructions', 'custom_instructions', 'retry_instruction', 'inputs', 'executor', 'verification', 'outputs', 'transitions']);
const ALLOWED_TRIGGER_TYPES = new Set(['manual', 'after_step', 'webhook', 'schedule']);
const ALLOWED_VER_TYPES = new Set(['deterministic', 'judge', 'human']);
const ALLOWED_MODEL_POLICIES = new Set(['fast', 'balanced', 'reasoning']);

function toArr(v) {
  if (!v) return [];
  return Array.isArray(v) ? v : [v];
}

function getAllKnownEfforts(registry) {
  const set = new Set(['orchestrator', 'auto', ...(registry?.standardEfforts || ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])]);
  Object.values(registry?.runtimes || {}).forEach((r) => {
    (r.efforts || []).forEach((e) => set.add(e));
  });
  return set;
}

/**
 * Full static + semantic + graph validator for AgenticWorkflow documents.
 * Catches syntax/schema issues, cross-step reference errors, type mismatches,
 * infinite loop hazards, orphan retry slots, and unreachable steps.
 */
export function validateWorkflowDoc(doc, { registry = null, runtimeId = null } = {}) {
  const diagnostics = [];
  const add = (severity, code, loc, message) => {
    diagnostics.push({ severity, code, path: loc, message });
  };

  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    add('error', 'E_ROOT_OBJECT', 'root', 'Workflow document must be a valid YAML mapping object.');
    return diagnostics;
  }

  // 1. Top-level contract & unknown keys
  Object.keys(doc).forEach((k) => {
    if (!ALLOWED_TOP_KEYS.has(k)) {
      add('warning', 'W_UNKNOWN_TOP_KEY', k, `Unknown top-level key "${k}".`);
    }
  });
  const specVer = String(doc.specVersion ?? '');
  if (!SPEC_VERSION_PATTERN.test(specVer)) {
    add('error', 'E_SPEC_VERSION', 'specVersion', `Expected semantic specVersion (e.g. "${SPEC_VERSION}"), got "${doc.specVersion ?? 'missing'}".`);
  }
  if (doc.kind !== 'AgenticWorkflow') {
    add('error', 'E_KIND', 'kind', `Expected kind "AgenticWorkflow", got "${doc.kind ?? 'missing'}".`);
  }
  if (!doc.metadata || typeof doc.metadata !== 'object' || !doc.metadata.id) {
    add('error', 'E_METADATA_ID', 'metadata.id', 'Missing required metadata.id field.');
  }
  if (!Array.isArray(doc.steps) || doc.steps.length === 0) {
    add('error', 'E_NO_STEPS', 'steps', 'Workflow must define at least one step.');
    return diagnostics;
  }

  const allowedEfforts = getAllKnownEfforts(registry);
  const runtimeProfile = runtimeId && registry?.runtimes?.[runtimeId] ? registry.runtimes[runtimeId] : null;
  const stepMap = new Map();
  const stepIndexMap = new Map();

  const isDashboardMode = doc.orchestration === 'dashboard';
  if (doc.orchestration !== undefined && doc.orchestration !== 'orchestrator' && doc.orchestration !== 'dashboard') {
    add('error', 'E_ORCHESTRATION_INVALID', 'orchestration', `Invalid orchestration "${doc.orchestration}". Allowed: orchestrator, dashboard.`);
  }

  // Validate workspace.assignees roster (optional)
  const declaredAssignees = new Set();
  if (doc.workspace?.assignees !== undefined) {
    if (!Array.isArray(doc.workspace.assignees)) {
      add('error', 'E_WORKSPACE_ASSIGNEES', 'workspace.assignees', 'workspace.assignees must be an array of non-empty strings.');
    } else {
      doc.workspace.assignees.forEach((a, idx) => {
        const s = typeof a === 'string' ? a.trim() : '';
        if (!s) {
          add('error', 'E_WORKSPACE_ASSIGNEE_EMPTY', `workspace.assignees[${idx}]`, 'Assignee entries must be non-empty strings.');
        } else {
          declaredAssignees.add(s);
        }
      });
    }
  }

  // Validate workspace.variableOptions (optional candidate value lists per variable)
  const declaredVarSet = new Set(
    Array.isArray(doc.workspace?.variables)
      ? doc.workspace.variables.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim())
      : []
  );
  if (doc.workspace?.variableOptions !== undefined) {
    const vo = doc.workspace.variableOptions;
    if (!vo || typeof vo !== 'object' || Array.isArray(vo)) {
      add('error', 'E_WORKSPACE_VARIABLE_OPTIONS', 'workspace.variableOptions', 'workspace.variableOptions must be a mapping of variable names to string arrays.');
    } else {
      for (const [vKey, vList] of Object.entries(vo)) {
        if (!Array.isArray(vList)) {
          add('error', 'E_WORKSPACE_VARIABLE_OPTIONS', `workspace.variableOptions.${vKey}`, `workspace.variableOptions.${vKey} must be an array of non-empty strings.`);
          continue;
        }
        vList.forEach((opt, idx) => {
          const s = typeof opt === 'string' ? opt.trim() : '';
          if (!s) {
            add('error', 'E_WORKSPACE_VARIABLE_OPTION_EMPTY', `workspace.variableOptions.${vKey}[${idx}]`, 'Variable option entries must be non-empty strings.');
          }
        });
        if (declaredVarSet.size > 0 && !declaredVarSet.has(vKey)) {
          add('warning', 'W_VARIABLE_OPTION_UNDECLARED', `workspace.variableOptions.${vKey}`, `Variable "${vKey}" in variableOptions is not declared in workspace.variables.`);
        }
      }
    }
  }

  // 2. First pass: step structure, duplicates, executor, verification, outputs
  doc.steps.forEach((step, idx) => {
    const prefix = `steps[${idx}]`;
    if (!step || typeof step !== 'object' || Array.isArray(step)) {
      add('error', 'E_STEP_OBJECT', prefix, 'Step must be a YAML mapping object.');
      return;
    }

    Object.keys(step).forEach((k) => {
      if (!ALLOWED_STEP_KEYS.has(k)) {
        add('warning', 'W_UNKNOWN_STEP_KEY', `${step.id || prefix}.${k}`, `Unknown step key "${k}".`);
      }
    });

    if (!step.id || typeof step.id !== 'string') {
      add('error', 'E_STEP_ID_MISSING', `${prefix}.id`, 'Step is missing required string "id".');
      return;
    }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(step.id)) {
      add('error', 'E_STEP_ID_FORMAT', `${step.id}.id`, `Step ID "${step.id}" must match ^[a-zA-Z0-9][a-zA-Z0-9_-]*$.`);
    }
    if (TERMINAL_STATES.has(step.id)) {
      add('error', 'E_STEP_ID_RESERVED', `${step.id}.id`, `Step ID "${step.id}" is a reserved terminal keyword.`);
    }
    if (stepMap.has(step.id)) {
      add('error', 'E_STEP_ID_DUPLICATE', `${step.id}.id`, `Duplicate step ID "${step.id}".`);
    } else {
      stepMap.set(step.id, step);
      stepIndexMap.set(step.id, idx);
    }

    // Step-level assignee
    if (step.assignee !== undefined && step.assignee !== null) {
      const asg = typeof step.assignee === 'string' ? step.assignee.trim() : '';
      if (!asg) {
        add('error', 'E_STEP_ASSIGNEE_EMPTY', `${step.id}.assignee`, 'Step assignee must be a non-empty string when specified.');
      } else if (declaredAssignees.size > 0 && !declaredAssignees.has(asg)) {
        add('warning', 'W_STEP_ASSIGNEE_UNLISTED', `${step.id}.assignee`, `Assignee "${asg}" is not listed in workspace.assignees.`);
      }
    }

    // Step-level bounds
    if (step.bounds) {
      if (typeof step.bounds.max !== 'number' || step.bounds.max < 1) {
        add('error', 'E_STEP_BOUNDS', `${step.id}.bounds.max`, 'Step bounds.max must be an integer >= 1.');
      }
      if (typeof step.bounds.min === 'number' && typeof step.bounds.max === 'number' && step.bounds.min > step.bounds.max) {
        add('error', 'E_STEP_BOUNDS_RANGE', `${step.id}.bounds`, `bounds.min (${step.bounds.min}) cannot exceed bounds.max (${step.bounds.max}).`);
      }
    }

    // Trigger type
    if (step.trigger) {
      if (!ALLOWED_TRIGGER_TYPES.has(step.trigger.type)) {
        add('error', 'E_TRIGGER_TYPE', `${step.id}.trigger.type`, `Invalid trigger type "${step.trigger.type}". Allowed: manual, after_step, webhook, schedule.`);
      }
      if (step.trigger.type === 'after_step' && (!Array.isArray(step.trigger.from) || step.trigger.from.length === 0)) {
        add('warning', 'W_TRIGGER_FROM_EMPTY', `${step.id}.trigger.from`, 'trigger.type is "after_step" but trigger.from is empty.');
      }
      if (step.trigger.type === 'webhook' && !step.trigger.event && !step.trigger.path) {
        add('warning', 'W_WEBHOOK_EMPTY', `${step.id}.trigger`, 'Webhook trigger should declare "event" (e.g., github.pull_request.opened) or "path".');
      }
      if (step.trigger.type === 'schedule') {
        const cronExpr = String(step.trigger.cron || '').trim();
        if (!cronExpr) {
          add('error', 'E_SCHEDULE_CRON_MISSING', `${step.id}.trigger.cron`, 'Schedule trigger requires a 5-field "cron" expression (e.g., "0 9 * * 1-5").');
        } else if (cronExpr.split(/\s+/).length !== 5) {
          add('warning', 'W_SCHEDULE_CRON_FORMAT', `${step.id}.trigger.cron`, `Cron expression "${cronExpr}" should have 5 whitespace-separated fields (min hour dom mon dow).`);
        }
      }
    }

    // Executor
    const isSubworkflow = Boolean(step.uses && String(step.uses).trim());

    // Execution mode (single | for_each)
    if (step.execution && typeof step.execution === 'object') {
      const mode = step.execution.mode || 'single';
      if (mode !== 'single' && mode !== 'for_each') {
        add('error', 'E_EXEC_MODE', `${step.id}.execution.mode`, `Invalid execution.mode "${mode}". Allowed: single, for_each.`);
      }
      if (mode === 'for_each' && (!step.execution.items || !String(step.execution.items).trim())) {
        add('error', 'E_FOREACH_ITEMS', `${step.id}.execution.items`, 'execution.mode "for_each" must specify "items" source.');
      }
      if (step.execution.max_concurrency !== undefined && (typeof step.execution.max_concurrency !== 'number' || step.execution.max_concurrency < 1)) {
        add('error', 'E_FOREACH_CONCURRENCY', `${step.id}.execution.max_concurrency`, 'execution.max_concurrency must be an integer >= 1.');
      }
    }

    if (step.trigger?.join && step.trigger.join !== 'all' && step.trigger.join !== 'any') {
      add('error', 'E_TRIGGER_JOIN', `${step.id}.trigger.join`, `Invalid trigger.join "${step.trigger.join}". Allowed: all, any.`);
    }

    if (!isSubworkflow) {
      if (!step.executor || typeof step.executor !== 'object') {
        add('error', 'E_EXECUTOR_MISSING', `${step.id}.executor`, 'Missing required executor block (or declare "uses" for a sub-workflow).');
      } else {
        if (!step.executor.agent && !step.executor.role) {
          add('warning', 'W_EXECUTOR_AGENT', `${step.id}.executor`, 'Executor should declare "agent" or "role".');
        }
        if (step.executor.modelPolicy && !ALLOWED_MODEL_POLICIES.has(step.executor.modelPolicy)) {
          add('error', 'E_MODEL_POLICY', `${step.id}.executor.modelPolicy`, `Invalid modelPolicy "${step.executor.modelPolicy}". Allowed: fast, balanced, reasoning.`);
        }
        if (isDashboardMode) {
          if (step.executor.agent === 'orchestrator' || step.executor.agent === 'auto') {
            add('error', 'E_DASHBOARD_AGENT', `${step.id}.executor.agent`, 'Dashboard mode requires an explicit agent (cannot use "orchestrator").');
          }
          if (step.executor.model === 'orchestrator') {
            add('error', 'E_DASHBOARD_MODEL', `${step.id}.executor.model`, 'Dashboard mode requires an explicit model (cannot use "orchestrator").');
          }
          if (step.executor.effort === 'orchestrator' || step.executor.effort === 'auto') {
            add('error', 'E_DASHBOARD_EFFORT', `${step.id}.executor.effort`, 'Dashboard mode requires an explicit effort (cannot use "orchestrator").');
          }
        }
        if (!step.executor.effort) {
          add('error', 'E_EFFORT_MISSING', `${step.id}.executor.effort`, 'executor.effort is required.');
        } else if (!allowedEfforts.has(step.executor.effort)) {
          add('error', 'E_EFFORT_INVALID', `${step.id}.executor.effort`, `Invalid effort "${step.executor.effort}". Allowed: ${Array.from(allowedEfforts).join(', ')}.`);
        } else if (runtimeProfile && step.executor.effort !== 'orchestrator' && step.executor.effort !== 'auto' && !runtimeProfile.efforts.includes(step.executor.effort)) {
          const fb = resolveEffortForRuntime(step, runtimeProfile);
          add('warning', 'W_RUNTIME_EFFORT_FALLBACK', `${step.id}.executor.effort`, `"${step.executor.effort}" is not native to ${runtimeProfile.name}; installs as "${fb.value}".`);
        }
      }
      if (!step.instructions || !String(step.instructions).trim()) {
        add('error', 'E_INSTRUCTIONS_MISSING', `${step.id}.instructions`, `Step "${step.id}" is missing step instructions (prompt).`);
      }
    }

    // Inputs duplicate names
    const inputNames = new Set();
    if (Array.isArray(step.inputs)) {
      step.inputs.forEach((inp, iIdx) => {
        if (!inp || !inp.name) {
          add('error', 'E_INPUT_NAME', `${step.id}.inputs[${iIdx}]`, 'Input artifact is missing required "name".');
          return;
        }
        if (!/\.[a-zA-Z0-9]+$/.test(String(inp.name))) {
          add('error', 'E_INPUT_EXT', `${step.id}.inputs.${inp.name}`, `Input "${inp.name}" must include a file extension (e.g. .md, .json, .diff).`);
        }
        if (inputNames.has(inp.name)) {
          add('error', 'E_INPUT_DUPLICATE', `${step.id}.inputs.${inp.name}`, `Duplicate input name "${inp.name}" in step "${step.id}".`);
        }
        inputNames.add(inp.name);
      });
    }

    // Verification gates (optional)
    if (Array.isArray(step.verification) && step.verification.length > 0) {
      const verIds = new Set();
      step.verification.forEach((v, vIdx) => {
        const vPath = `${step.id}.verification[${vIdx}]`;
        if (!v || typeof v !== 'object') {
          add('error', 'E_VERIFICATION_OBJECT', vPath, 'Verification gate must be an object.');
          return;
        }
        if (!v.id) {
          add('error', 'E_VERIFICATION_ID', `${vPath}.id`, 'Verification gate is missing required "id".');
        } else if (verIds.has(v.id)) {
          add('error', 'E_VERIFICATION_DUPLICATE', `${step.id}.verification.${v.id}`, `Duplicate verification ID "${v.id}".`);
        } else {
          verIds.add(v.id);
        }
        if (!ALLOWED_VER_TYPES.has(v.type)) {
          add('error', 'E_VERIFICATION_TYPE', `${vPath}.type`, `Invalid verification type "${v.type}". Allowed: deterministic, judge, human.`);
        } else if (v.type === 'deterministic' && !v.command && !v.rule) {
          add('error', 'E_VERIFICATION_DET', `${vPath}`, 'Deterministic verification must declare "command" or "rule".');
        } else if (v.type === 'judge') {
          if (isDashboardMode) {
            add('error', 'E_DASHBOARD_JUDGE', `${vPath}`, 'AI Review (judge) gate is not supported in Dashboard mode.');
          } else if (!v.rubric && !v.rule) {
            add('error', 'E_VERIFICATION_JUDGE', `${vPath}`, 'Judge verification must declare "rubric" or "rule".');
          }
        } else if (v.type === 'human' && !v.message && !v.prompt) {
          add('warning', 'W_VERIFICATION_HUMAN', `${vPath}`, 'Human verification should declare a "message" prompt.');
        }
      });
    }

    // Outputs (optional — e.g. code/commit steps may produce git commits instead of named files)
    if (Array.isArray(step.outputs) && step.outputs.length > 0) {
      const outNames = new Set();
      step.outputs.forEach((out, oIdx) => {
        if (!out || !out.name) {
          add('error', 'E_OUTPUT_NAME', `${step.id}.outputs[${oIdx}]`, 'Output artifact is missing required "name".');
          return;
        }
        if (!/\.[a-zA-Z0-9]+$/.test(String(out.name))) {
          add('error', 'E_OUTPUT_EXT', `${step.id}.outputs.${out.name}`, `Output "${out.name}" must include a file extension (e.g. .md, .json, .diff).`);
        }
        if (outNames.has(out.name)) {
          add('error', 'E_OUTPUT_DUPLICATE', `${step.id}.outputs.${out.name}`, `Duplicate output name "${out.name}" in step "${step.id}".`);
        }
        outNames.add(out.name);
      });
    }

    // Transitions required
    if (!step.transitions || !step.transitions.on_pass) {
      add('error', 'E_ON_PASS_MISSING', `${step.id}.transitions.on_pass`, 'Step must define transitions.on_pass.');
    }
  });

  // Track which retry slots are actively injected by any on_fail edge
  const injectedSlotsByStep = new Map();
  // Adjacency for reachability check
  const graphAdj = new Map();
  let canReachEnd = false;

  // 3. Second pass: cross-step references, type consistency, loop bounds, inject integrity
  doc.steps.forEach((step, idx) => {
    if (!step || !step.id) return;
    graphAdj.set(step.id, new Set());

    // Trigger step references
    for (const trigField of ['from', 'or_after_step']) {
      if (Array.isArray(step.trigger?.[trigField])) {
        step.trigger[trigField].forEach((refId) => {
          if (refId === step.id) {
            add('error', 'E_TRIGGER_SELF', `${step.id}.trigger.${trigField}`, `Step "${step.id}" cannot reference itself in trigger.${trigField}.`);
          } else if (!stepMap.has(refId)) {
            add('error', 'E_TRIGGER_REF', `${step.id}.trigger.${trigField}`, `Referenced trigger step "${refId}" does not exist.`);
          }
        });
      }
    }

    // Input producer references
    if (Array.isArray(step.inputs)) {
      step.inputs.forEach((inp) => {
        if (!inp || !inp.from) return;
        const match = String(inp.from).match(/^steps\.([a-zA-Z0-9_-]+)\.outputs\.([a-zA-Z0-9._\-{}*]+)$/);
        if (!match) {
          add('error', 'E_INPUT_FROM_SYNTAX', `${step.id}.inputs.${inp.name}.from`, `Invalid "from" reference "${inp.from}". Expected "steps.<step_id>.outputs.<output_name>".`);
          return;
        }
        const [, prodStepId, prodOutName] = match;
        if (prodStepId === step.id) {
          add('error', 'E_INPUT_SELF', `${step.id}.inputs.${inp.name}.from`, `Step "${step.id}" cannot consume its own output "${prodOutName}" as a 1st-run input.`);
          return;
        }
        const prodStep = stepMap.get(prodStepId);
        if (!prodStep) {
          add('error', 'E_INPUT_STEP_REF', `${step.id}.inputs.${inp.name}.from`, `Referenced producer step "${prodStepId}" does not exist.`);
          return;
        }
        const prodOut = (prodStep.outputs || []).find((o) => o && o.name === prodOutName);
        if (!prodOut) {
          add('error', 'E_INPUT_OUT_REF', `${step.id}.inputs.${inp.name}.from`, `Step "${prodStepId}" does not declare output "${prodOutName}".`);
          return;
        }
        if (inp.type && prodOut.type && inp.type !== prodOut.type) {
          add('warning', 'W_INPUT_TYPE_MISMATCH', `${step.id}.inputs.${inp.name}.type`, `Input type "${inp.type}" differs from producer "${prodStepId}.outputs.${prodOutName}" type "${prodOut.type}".`);
        }
        const prodIdx = stepIndexMap.get(prodStepId);
        if (typeof prodIdx === 'number' && prodIdx > idx && inp.required !== false) {
          add('warning', 'W_INPUT_DOWNSTREAM', `${step.id}.inputs.${inp.name}.from`, `Required input references downstream step "${prodStepId}" (#${prodIdx + 1} > #${idx + 1}).`);
        }
      });
    }

    // Sub-workflow `with` & for_each `items` upstream references
    if (step.with && typeof step.with === 'object') {
      Object.entries(step.with).forEach(([paramKey, expr]) => {
        const match = String(expr ?? '').match(/^steps\.([a-zA-Z0-9_-]+)\.outputs\.([a-zA-Z0-9._\-{}*]+)$/);
        if (!match) return;
        const [, prodStepId, prodOutName] = match;
        const prodStep = stepMap.get(prodStepId);
        if (!prodStep) {
          add('error', 'E_WITH_STEP_REF', `${step.id}.with.${paramKey}`, `Referenced producer step "${prodStepId}" does not exist.`);
        } else if (!(prodStep.outputs || []).some((o) => o && o.name === prodOutName)) {
          add('error', 'E_WITH_OUT_REF', `${step.id}.with.${paramKey}`, `Step "${prodStepId}" does not declare output "${prodOutName}".`);
        }
      });
    }
    if (step.execution?.mode === 'for_each' && step.execution.items) {
      const match = String(step.execution.items).match(/^steps\.([a-zA-Z0-9_-]+)\.outputs\.([a-zA-Z0-9._\-{}*]+)/);
      if (match) {
        const [, prodStepId, prodOutName] = match;
        const prodStep = stepMap.get(prodStepId);
        if (!prodStep) {
          add('error', 'E_FOREACH_STEP_REF', `${step.id}.execution.items`, `Referenced step "${prodStepId}" does not exist.`);
        } else if (!(prodStep.outputs || []).some((o) => o && o.name === prodOutName)) {
          add('error', 'E_FOREACH_OUT_REF', `${step.id}.execution.items`, `Step "${prodStepId}" does not declare output "${prodOutName}".`);
        }
      }
    }

    const checkEdge = (edge, edgePath, isFailEdge) => {
      if (!edge || typeof edge !== 'object') {
        add('error', 'E_EDGE_OBJECT', edgePath, 'Transition edge must be an object.');
        return;
      }

      // Parallel fork on_pass: { parallel: [step_a, step_b] }
      if (!isFailEdge && Array.isArray(edge.parallel)) {
        if (edge.parallel.length < 2) {
          add('error', 'E_PARALLEL_MIN', `${edgePath}.parallel`, 'Parallel fork must list at least 2 target steps.');
        }
        const seenTargets = new Set();
        edge.parallel.forEach((pTarget, pIdx) => {
          if (pTarget === step.id) {
            add('error', 'E_PASS_SELF_LOOP', `${edgePath}.parallel[${pIdx}]`, `Step "${step.id}" cannot fork to itself.`);
          } else if (TERMINAL_STATES.has(pTarget)) {
            add('error', 'E_PARALLEL_TERMINAL', `${edgePath}.parallel[${pIdx}]`, `Parallel fork target "${pTarget}" cannot be a terminal state.`);
          } else if (!stepMap.has(pTarget)) {
            add('error', 'E_EDGE_TARGET', `${edgePath}.parallel[${pIdx}]`, `Parallel target step "${pTarget}" does not exist.`);
          } else if (seenTargets.has(pTarget)) {
            add('warning', 'W_PARALLEL_DUP', `${edgePath}.parallel[${pIdx}]`, `Duplicate parallel target "${pTarget}".`);
          } else {
            seenTargets.add(pTarget);
            graphAdj.get(step.id).add(pTarget);
          }
        });
        return;
      }

      if (!edge.goto) {
        add('error', 'E_EDGE_GOTO', `${edgePath}.goto`, 'Transition edge is missing required "goto".');
        return;
      }

      const isTerminal = TERMINAL_STATES.has(edge.goto);
      const targetStep = stepMap.get(edge.goto);

      if (edge.goto === 'END') canReachEnd = true;
      if (!isTerminal && targetStep) graphAdj.get(step.id).add(edge.goto);

      if (!isTerminal && !targetStep) {
        add('error', 'E_EDGE_TARGET', `${edgePath}.goto`, `Target step "${edge.goto}" does not exist.`);
      }

      if (!isFailEdge && edge.goto === step.id) {
        add('error', 'E_PASS_SELF_LOOP', `${edgePath}.goto`, `Step "${step.id}" cannot transition to itself on_pass (creates an unbounded loop).`);
      }

      if (isFailEdge && !isTerminal) {
        if (!edge.bounds || typeof edge.bounds.max !== 'number' || edge.bounds.max < 1) {
          add('error', 'E_LOOP_UNBOUNDED', `${edgePath}.bounds.max`, `Loop edge "${step.id} -> ${edge.goto}" must specify bounds.max >= 1 to prevent infinite loops.`);
        }
        if (!edge.onExhausted || !edge.onExhausted.goto) {
          add('warning', 'W_LOOP_NO_EXHAUSTED', `${edgePath}.onExhausted`, `Loop edge "${step.id} -> ${edge.goto}" should define onExhausted.goto (e.g., HUMAN_ESCALATION or ABORT).`);
        }
      }

      if (edge.bounds && typeof edge.bounds.min === 'number' && typeof edge.bounds.max === 'number' && edge.bounds.min > edge.bounds.max) {
        add('error', 'E_EDGE_BOUNDS_RANGE', `${edgePath}.bounds`, `bounds.min (${edge.bounds.min}) cannot exceed bounds.max (${edge.bounds.max}).`);
      }

      // Loop escalation validation
      if (edge.escalate && typeof edge.escalate === 'object') {
        if (isTerminal) {
          add('warning', 'W_TERMINAL_ESCALATE', `${edgePath}.escalate`, `Escalation has no effect on terminal transition "${edge.goto}".`);
        }
        if (edge.escalate.effort && edge.escalate.effort !== '+1' && !allowedEfforts.has(edge.escalate.effort)) {
          add('error', 'E_ESCALATE_EFFORT', `${edgePath}.escalate.effort`, `Invalid escalation effort "${edge.escalate.effort}". Allowed: +1, ${Array.from(allowedEfforts).join(', ')}.`);
        }
      }

      if (edge.onExhausted?.goto) {
        const exTarget = edge.onExhausted.goto;
        if (exTarget === 'END') canReachEnd = true;
        if (!TERMINAL_STATES.has(exTarget) && !stepMap.has(exTarget)) {
          add('error', 'E_EXHAUSTED_TARGET', `${edgePath}.onExhausted.goto`, `onExhausted target "${exTarget}" does not exist.`);
        } else if (!TERMINAL_STATES.has(exTarget)) {
          graphAdj.get(step.id).add(exTarget);
        }
      }

      // Deep inject verification (both target slot AND source expression!)
      if (edge.inject && typeof edge.inject === 'object') {
        if (isTerminal) {
          add('warning', 'W_TERMINAL_INJECT', `${edgePath}.inject`, `Inject block has no effect on terminal transition "${edge.goto}".`);
        } else if (targetStep) {
          if (!injectedSlotsByStep.has(targetStep.id)) injectedSlotsByStep.set(targetStep.id, new Set());
          const targetInputs = Array.isArray(targetStep.inputs) ? targetStep.inputs : [];

          Object.entries(edge.inject).forEach(([slotName, exprRaw]) => {
            injectedSlotsByStep.get(targetStep.id).add(slotName);
            const expr = String(exprRaw ?? '');
            const targetInp = targetInputs.find((i) => i && i.name === slotName);

            if (!targetInp) {
              add('error', 'E_INJECT_TARGET_MISSING', `${edgePath}.inject.${slotName}`, `Target step "${edge.goto}" has no input slot named "${slotName}".`);
            } else if (targetInp.required !== false && !targetInp.from && !targetInp.source) {
              add('warning', 'W_INJECT_SLOT_REQUIRED', `${edgePath}.inject.${slotName}`, `Retry inject slot "${edge.goto}.inputs.${slotName}" should set "required: false".`);
            }

            // Validate source expression on current step
            const outMatch = expr.match(/^outputs\.([a-zA-Z0-9._\-{}*]+)$/);
            const verMatch = expr.match(/^verification\.([a-zA-Z0-9_-]+)(?:\..+)?$/);
            if (outMatch) {
              const outName = outMatch[1];
              const srcOut = (step.outputs || []).find((o) => o && o.name === outName);
              if (!srcOut) {
                add('error', 'E_INJECT_SRC_OUTPUT', `${edgePath}.inject.${slotName}`, `Inject expression "${expr}" references non-existent output "${outName}" on step "${step.id}".`);
              } else if (targetInp && targetInp.type && srcOut.type && expr === `outputs.${outName}` && targetInp.type !== srcOut.type) {
                add('warning', 'W_INJECT_TYPE_MISMATCH', `${edgePath}.inject.${slotName}`, `Injected output "${step.id}.outputs.${outName}" (${srcOut.type}) differs from target slot "${edge.goto}.inputs.${slotName}" (${targetInp.type}).`);
              }
            } else if (verMatch) {
              const verId = verMatch[1];
              const srcVer = (step.verification || []).find((v) => v && v.id === verId);
              if (!srcVer) {
                add('error', 'E_INJECT_SRC_VER', `${edgePath}.inject.${slotName}`, `Inject expression "${expr}" references non-existent verification gate "${verId}" on step "${step.id}".`);
              }
            }
          });
        }
      }
    };

    const passEdges = toArr(step.transitions?.on_pass);
    passEdges.forEach((e, i) => checkEdge(e, Array.isArray(step.transitions?.on_pass) ? `${step.id}.transitions.on_pass[${i}]` : `${step.id}.transitions.on_pass`, false));
    if (passEdges.length > 1) {
      const unguarded = passEdges.filter((e) => e && !e.when && !e.default);
      if (unguarded.length > 0) {
        add('warning', 'W_PASS_BRANCH_UNGUARDED', `${step.id}.transitions.on_pass`, `Multiple on_pass branches should each declare "when" or "default: true".`);
      }
    }

    const failEdges = toArr(step.transitions?.on_fail);
    failEdges.forEach((e, i) => checkEdge(e, Array.isArray(step.transitions?.on_fail) ? `${step.id}.transitions.on_fail[${i}]` : `${step.id}.transitions.on_fail`, true));
    if (failEdges.length > 1) {
      const unguarded = failEdges.filter((e) => e && !e.when && !e.default);
      if (unguarded.length > 0) {
        add('warning', 'W_FAIL_BRANCH_UNGUARDED', `${step.id}.transitions.on_fail`, `Multiple on_fail branches should each declare "when" or "default: true".`);
      }
    }
  });

  // 4. Graph-level checks: reachability, orphan retry-only slots, END reachability
  const visited = new Set();
  const queue = [];
  doc.steps.forEach((s, i) => {
    if (!s || !s.id) return;
    if (i === 0 || (s.trigger && ['manual', 'webhook', 'schedule'].includes(s.trigger.type))) {
      if (!visited.has(s.id)) {
        visited.add(s.id);
        queue.push(s.id);
      }
    }
  });
  while (queue.length > 0) {
    const cur = queue.shift();
    const neighbors = graphAdj.get(cur) || new Set();
    neighbors.forEach((n) => {
      if (!visited.has(n)) {
        visited.add(n);
        queue.push(n);
      }
    });
  }

  doc.steps.forEach((step) => {
    if (!step || !step.id) return;
    if (!visited.has(step.id)) {
      add('warning', 'W_STEP_UNREACHABLE', step.id, `Step "${step.id}" is unreachable from any entry step.`);
    }

    // Check orphan retry-only slots (required: false, no from/source, never injected)
    const activeInjects = injectedSlotsByStep.get(step.id) || new Set();
    if (Array.isArray(step.inputs)) {
      step.inputs.forEach((inp) => {
        if (inp && inp.name && inp.required === false && !inp.from && !inp.source && !activeInjects.has(inp.name)) {
          add('warning', 'W_ORPHAN_INJECT_SLOT', `${step.id}.inputs.${inp.name}`, `Optional input "${inp.name}" has no source/from and is not injected by any on_fail loop.`);
        }
      });
    }
  });

  if (!canReachEnd) {
    add('warning', 'W_NO_END_TRANSITION', 'steps', 'No step transitions to terminal state "END".');
  }

  return diagnostics;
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
