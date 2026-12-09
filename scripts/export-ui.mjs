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
import { parseYaml } from './install-workflow.mjs';
import { SPEC_VERSION } from './spec-version.mjs';

function toArr(v) {
  if (!v) return [];
  return Array.isArray(v) ? v : [v];
}

function computeDagLayers(steps) {
  const validSteps = toArr(steps).filter((s) => s && s.id);
  const idxMap = new Map();
  const stepMap = new Map();
  validSteps.forEach((s, i) => {
    idxMap.set(s.id, i);
    stepMap.set(s.id, s);
  });

  const fwdEdges = [];
  const inDegree = new Map();
  const trackByStep = new Map();
  validSteps.forEach((s) => inDegree.set(s.id, 0));

  validSteps.forEach((step) => {
    const srcIdx = idxMap.get(step.id);
    toArr(step.transitions?.on_pass).forEach((edge) => {
      if (!edge) return;
      if (Array.isArray(edge.parallel) && edge.parallel.length >= 2) {
        edge.parallel.forEach((tId, pIdx) => {
          if (!stepMap.has(tId) || idxMap.get(tId) <= srcIdx) return;
          fwdEdges.push({ from: step.id, to: tId, isParallel: true });
          inDegree.set(tId, (inDegree.get(tId) || 0) + 1);
          if (!trackByStep.has(tId)) trackByStep.set(tId, pIdx);
        });
      } else if (edge.goto && stepMap.has(edge.goto) && idxMap.get(edge.goto) > srcIdx) {
        fwdEdges.push({ from: step.id, to: edge.goto, isParallel: false });
        inDegree.set(edge.goto, (inDegree.get(edge.goto) || 0) + 1);
      }
    });
  });

  const rankByStep = new Map();
  validSteps.forEach((s) => rankByStep.set(s.id, 0));
  for (let i = 0; i < validSteps.length; i += 1) {
    let changed = false;
    fwdEdges.forEach(({ from, to }) => {
      const nextRank = (rankByStep.get(from) ?? 0) + 1;
      if (nextRank > (rankByStep.get(to) ?? 0)) {
        rankByStep.set(to, nextRank);
        changed = true;
      }
    });
    if (!changed) break;
  }

  for (let i = 0; i < validSteps.length; i += 1) {
    let changed = false;
    fwdEdges.forEach(({ from, to, isParallel }) => {
      if (isParallel) return;
      if (!trackByStep.has(to) && trackByStep.has(from) && (inDegree.get(to) || 0) === 1) {
        trackByStep.set(to, trackByStep.get(from));
        changed = true;
      }
    });
    if (!changed) break;
  }

  const maxRank = Math.max(0, ...Array.from(rankByStep.values()));
  const layers = [];
  for (let r = 0; r <= maxRank; r += 1) {
    const atRank = validSteps
      .filter((s) => (rankByStep.get(s.id) ?? 0) === r)
      .sort((a, b) => {
        const ta = trackByStep.has(a.id) ? trackByStep.get(a.id) : 999;
        const tb = trackByStep.has(b.id) ? trackByStep.get(b.id) : 999;
        if (ta !== tb) return ta - tb;
        return (idxMap.get(a.id) ?? 0) - (idxMap.get(b.id) ?? 0);
      });
    if (atRank.length > 0) layers.push(atRank);
  }
  return layers;
}

export function convertWorkflowToA2UI(doc) {
  const wfId = String(doc?.metadata?.id || 'workflow').replace(/[^a-zA-Z0-9_-]/g, '-');
  const wfName = doc?.metadata?.name || wfId;
  const wfDir = doc?.workspace?.dir || '';
  const variables = toArr(doc?.workspace?.variables).filter(Boolean);
  const layers = computeDagLayers(doc?.steps || []);
  const allSteps = toArr(doc?.steps).filter((s) => s && s.id);

  const components = [];
  const rootChildren = ['wf_header'];

  components.push({
    id: 'wf_header',
    component: 'Column',
    children: ['wf_title', ...(wfDir ? ['wf_dir_label'] : [])],
  });
  components.push({
    id: 'wf_title',
    component: 'Text',
    text: '@path:/workflow/name',
    usageHint: 'h1',
  });
  if (wfDir) {
    components.push({
      id: 'wf_dir_label',
      component: 'Text',
      text: '@path:/workflow/workingDir',
      usageHint: 'caption',
    });
  }

  if (variables.length > 0) {
    const varIds = variables.map((v) => `var_input_${v}`);
    rootChildren.push('wf_variables_row');
    components.push({
      id: 'wf_variables_row',
      component: 'Row',
      children: varIds,
    });
    variables.forEach((v) => {
      components.push({
        id: `var_input_${v}`,
        component: 'TextField',
        label: v,
        value: `@path:/variables/${v}`,
      });
    });
  }

  layers.forEach((rankSteps, rIdx) => {
    const stageId = `stage_${rIdx + 1}`;
    const cardIds = rankSteps.map((s) => `step_card_${s.id}`);
    rootChildren.push(stageId);
    components.push({
      id: stageId,
      component: rankSteps.length > 1 ? 'Row' : 'Column',
      children: cardIds,
    });

    rankSteps.forEach((step) => {
      const cardId = `step_card_${step.id}`;
      const bodyId = `step_body_${step.id}`;
      const titleId = `step_title_${step.id}`;
      const metaId = `step_meta_${step.id}`;
      const statusId = `step_status_${step.id}`;
      const actionsId = `step_actions_${step.id}`;

      const bodyChildren = [titleId, metaId, statusId];
      const hasHumanGate = toArr(step.verification).some((v) => v && v.type === 'human');
      const isManual = (step.trigger?.type || 'manual') === 'manual';

      const actionButtons = [];
      if (isManual) {
        const runBtnId = `btn_run_${step.id}`;
        actionButtons.push(runBtnId);
        components.push({
          id: runBtnId,
          component: 'Button',
          label: `Run ${step.name || step.id}`,
          '@call': 'runWorkflowStep',
          params: { stepId: step.id },
        });
      }
      if (hasHumanGate) {
        const approveBtnId = `btn_approve_${step.id}`;
        const rejectBtnId = `btn_reject_${step.id}`;
        actionButtons.push(approveBtnId, rejectBtnId);
        components.push({
          id: approveBtnId,
          component: 'Button',
          label: 'Approve',
          '@call': 'submitHumanApproval',
          params: { stepId: step.id, decision: 'approve' },
        });
        components.push({
          id: rejectBtnId,
          component: 'Button',
          label: 'Reject',
          '@call': 'submitHumanApproval',
          params: { stepId: step.id, decision: 'reject' },
        });
      }

      if (actionButtons.length > 0) {
        bodyChildren.push(actionsId);
        components.push({
          id: actionsId,
          component: 'Row',
          children: actionButtons,
        });
      }

      components.push({
        id: cardId,
        component: 'Card',
        child: bodyId,
      });
      components.push({
        id: bodyId,
        component: 'Column',
        children: bodyChildren,
      });
      components.push({
        id: titleId,
        component: 'Text',
        text: step.name || step.id,
        usageHint: 'h3',
      });
      const agentInfo = step.uses
        ? `Calls workflow: ${step.uses}`
        : `${step.executor?.agent || 'orchestrator'} · ${step.executor?.model || 'orchestrator'} · ${step.executor?.effort || 'orchestrator'}`;
      components.push({
        id: metaId,
        component: 'Text',
        text: agentInfo,
        usageHint: 'caption',
      });
      components.push({
        id: statusId,
        component: 'Text',
        text: `@path:/steps/${step.id}/status`,
        usageHint: 'body',
      });
    });
  });

  components.unshift({
    id: 'workflow_root',
    component: 'Column',
    children: rootChildren,
  });

  const dataContents = [
    {
      key: 'workflow',
      valueMap: [
        { key: 'id', valueString: wfId },
        { key: 'name', valueString: wfName },
        ...(wfDir ? [{ key: 'workingDir', valueString: wfDir }] : []),
      ],
    },
    ...(variables.length > 0
      ? [
          {
            key: 'variables',
            valueMap: variables.map((v) => ({ key: v, valueString: '' })),
          },
        ]
      : []),
    {
      key: 'steps',
      valueMap: allSteps.map((s) => ({
        key: s.id,
        valueMap: [
          { key: 'status', valueString: 'pending' },
          {
            key: 'outputs',
            valueString: toArr(s.outputs)
              .map((o) => o?.name)
              .filter(Boolean)
              .join(', '),
          },
        ],
      })),
    },
  ];

  return [
    {
      createSurface: {
        surfaceId: wfId,
        root: 'workflow_root',
      },
    },
    {
      updateComponents: {
        surfaceId: wfId,
        components,
      },
    },
    {
      updateDataModel: {
        surfaceId: wfId,
        contents: dataContents,
      },
    },
  ];
}

export function convertWorkflowToOpenUILang(doc) {
  const wfId = String(doc?.metadata?.id || 'workflow').replace(/[^a-zA-Z0-9_-]/g, '-');
  const wfName = doc?.metadata?.name || wfId;
  const wfDir = doc?.workspace?.dir || '';
  const variables = toArr(doc?.workspace?.variables).filter(Boolean);
  const layers = computeDagLayers(doc?.steps || []);
  const q = (s) => JSON.stringify(String(s ?? ''));

  const lines = [];
  const rootItems = ['header'];
  if (variables.length > 0) rootItems.push('variables_bar');
  layers.forEach((_, i) => rootItems.push(`stage_${i + 1}`));

  lines.push(`root = Stack([${rootItems.join(', ')}])`);
  lines.push(`header = Header(${q(wfName)}, ${q(wfDir ? `Working dir: ${wfDir}` : `AgenticWorkflow · ${wfId}`)})`);

  if (variables.length > 0) {
    const vNames = variables.map((v) => `var_${v}`);
    lines.push(`variables_bar = Row([${vNames.join(', ')}])`);
    variables.forEach((v) => {
      lines.push(`var_${v} = VariableInput(${q(v)}, ${q(`Enter {${v}}`)})`);
    });
  }

  layers.forEach((rankSteps, rIdx) => {
    const sIds = rankSteps.map((s) => `step_${s.id.replace(/[^a-zA-Z0-9_]/g, '_')}`);
    lines.push(
      rankSteps.length > 1
        ? `stage_${rIdx + 1} = Row([${sIds.join(', ')}])`
        : `stage_${rIdx + 1} = ${sIds[0]}`
    );

    rankSteps.forEach((step, idxInRank) => {
      const varKey = sIds[idxInRank];
      const title = step.name || step.id;
      const agent = step.uses ? `uses:${step.uses}` : step.executor?.agent || 'orchestrator';
      const model = step.uses ? 'sub-workflow' : step.executor?.model || 'orchestrator';
      const outputs = toArr(step.outputs)
        .map((o) => o?.name)
        .filter(Boolean);
      const hasHuman = toArr(step.verification).some((v) => v && v.type === 'human');
      const isManual = (step.trigger?.type || 'manual') === 'manual';
      const isForEach = step.execution?.mode === 'for_each';

      const actionRefs = [];
      if (isManual) actionRefs.push(`${varKey}_run`);
      if (hasHuman) actionRefs.push(`${varKey}_approve`, `${varKey}_reject`);

      lines.push(
        `${varKey} = StepCard(${q(step.id)}, ${q(title)}, ${q(agent)}, ${q(model)}, ${JSON.stringify(outputs)}, ${isForEach ? 'true' : 'false'}, [${actionRefs.join(', ')}])`
      );
      if (isManual) {
        lines.push(`${varKey}_run = Button(${q(`Run ${title}`)}, @Run("runStep", ${q(step.id)}))`);
      }
      if (hasHuman) {
        lines.push(`${varKey}_approve = Button("Approve", @Run("approveStep", ${q(step.id)}))`);
        lines.push(`${varKey}_reject = Button("Reject", @Run("rejectStep", ${q(step.id)}))`);
      }
    });
  });

  return `${lines.join('\n')}\n`;
}

export function buildOpenUILibrarySpec(doc) {
  const wfId = String(doc?.metadata?.id || 'workflow').replace(/[^a-zA-Z0-9_-]/g, '-');
  return {
    $schema: 'http://json-schema.org/draft-07/schema#',
    id: `agenticworkflow-${wfId}`,
    version: doc?.metadata?.version || `${SPEC_VERSION}.0`,
    root: 'Stack',
    components: {
      Stack: { props: ['children'], description: 'Vertical layout container for sequential workflow stages.' },
      Row: { props: ['children'], description: 'Horizontal layout container for parallel workflow tracks or action buttons.' },
      Header: { props: ['title', 'subtitle'], description: 'Workflow header banner.' },
      VariableInput: { props: ['name', 'placeholder'], description: 'Dynamic workflow variable input (e.g. {ticket_id}).' },
      StepCard: {
        props: ['stepId', 'title', 'agent', 'model', 'outputs', 'forEach', 'actions'],
        description: 'Interactive workflow step card showing executor, outputs, parallel fan-out mode, and action buttons.',
      },
      Button: { props: ['label', 'action'], description: 'Interactive button invoking @Run host actions.' },
    },
    actions: {
      '@Run': {
        description: 'Invoke a workflow host action (runStep, approveStep, rejectStep).',
        params: ['actionName', 'stepId'],
      },
    },
  };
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
