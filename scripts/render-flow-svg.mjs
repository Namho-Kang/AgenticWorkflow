#!/usr/bin/env node
/**
 * Exact 1:1 Flow SVG + Layout Geometry Generator (mirrors index.html buildNativeFlowSVG)
 *
 * Outputs full-color vector SVG containing:
 *   - Start / Complete Workflow / Side Terminal pills (Escalate to Human, Abort)
 *   - Dashed forward pass connectors + circular T port badges
 *   - Parallel fork brackets + conditional "or: ..." badges + symmetric Join buses
 *   - Nearest-outer-side crimson dashed Retry Loop arrows (zero card crossing!)
 *   - Nearest-outer-side sky-blue dashed Bypass / Skip arrows (true transitive-path check!)
 *   - Collision-free badges avoiding both other badges and step cards
 *
 * Usage:
 *   node scripts/render-flow-svg.mjs <workflow.json> <out.svg> [TD|LR]
 *   Stdout: JSON { totalWidth, totalHeight, svgPath, nodes: [...] }
 */

import fs from 'node:fs';

const TERMINAL_STATES = new Set(['END', 'ABORT', 'HUMAN_ESCALATION']);

function getStepEdges(val) {
  if (!val) return [];
  return Array.isArray(val) ? val.filter(Boolean) : [val];
}

function humanizeIdentifier(id) {
  return String(id || '')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function computeWorkflowStepRanks(validSteps) {
  const stepMap = new Map();
  const stepIdxMap = new Map();
  validSteps.forEach((s, i) => {
    stepMap.set(s.id, s);
    stepIdxMap.set(s.id, i);
  });

  const forwardAdj = new Map();
  const trackByStep = new Map();
  validSteps.forEach((s) => forwardAdj.set(s.id, new Set()));

  const parallelForks = [];
  validSteps.forEach((step, idx) => {
    getStepEdges(step.transitions?.on_pass).forEach((edge) => {
      if (!edge) return;
      if (Array.isArray(edge.parallel) && edge.parallel.length >= 2) {
        const group = edge.parallel.filter((id) => stepMap.has(id));
        if (group.length >= 2) {
          parallelForks.push({ srcId: step.id, targets: group });
          group.forEach((tid, tIdx) => {
            forwardAdj.get(step.id).add(tid);
            if (!trackByStep.has(tid)) trackByStep.set(tid, tIdx);
          });
        }
      } else if (edge.goto && stepMap.has(edge.goto)) {
        const dstIdx = stepIdxMap.get(edge.goto) ?? -1;
        if (dstIdx > idx) forwardAdj.get(step.id).add(edge.goto);
      }
    });
  });

  // Propagate parallel track index downstream until a multi-track Join step
  const incomingCount = new Map();
  validSteps.forEach((s) => incomingCount.set(s.id, 0));
  forwardAdj.forEach((targets) => {
    targets.forEach((t) => incomingCount.set(t, (incomingCount.get(t) || 0) + 1));
  });

  let changed = true;
  let iter = 0;
  while (changed && iter < validSteps.length + 4) {
    changed = false;
    iter += 1;
    validSteps.forEach((s) => {
      if (!trackByStep.has(s.id)) return;
      const t = trackByStep.get(s.id);
      forwardAdj.get(s.id).forEach((dst) => {
        if ((incomingCount.get(dst) || 0) <= 1 && !trackByStep.has(dst)) {
          trackByStep.set(dst, t);
          changed = true;
        }
      });
    });
  }

  // Longest-path DAG ranking
  const rankByStep = new Map();
  validSteps.forEach((s) => rankByStep.set(s.id, 0));
  for (let pass = 0; pass < validSteps.length + 2; pass += 1) {
    let updated = false;
    validSteps.forEach((s) => {
      const r = rankByStep.get(s.id) ?? 0;
      forwardAdj.get(s.id).forEach((dst) => {
        if ((rankByStep.get(dst) ?? 0) < r + 1) {
          rankByStep.set(dst, r + 1);
          updated = true;
        }
      });
    });
    if (!updated) break;
  }

  // True transitive-path bypass detection (eliminates false skip arrows across parallel tracks!)
  const canReach = (start, target, blockedEdge = null) => {
    const visited = new Set([start]);
    const queue = [start];
    while (queue.length > 0) {
      const cur = queue.shift();
      for (const nxt of forwardAdj.get(cur) || []) {
        if (blockedEdge && cur === blockedEdge[0] && nxt === blockedEdge[1]) continue;
        if (nxt === target) return true;
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    return false;
  };

  const getBypassSkippedIds = (srcId, dstId) => {
    if (!canReach(srcId, dstId, [srcId, dstId])) return [];
    const skipped = [];
    validSteps.forEach((s) => {
      if (s.id === srcId || s.id === dstId) return;
      if (canReach(srcId, s.id, [srcId, dstId]) && canReach(s.id, dstId, [srcId, dstId])) {
        skipped.push(s.id);
      }
    });
    return skipped;
  };

  return { rankByStep, trackByStep, getBypassSkippedIds };
}

export function buildFlowLayoutAndSvg(doc, direction = 'TD') {
  const isLR = direction === 'LR';
  const validSteps = Array.isArray(doc?.steps) ? doc.steps.filter((s) => s && s.id) : [];
  if (validSteps.length === 0) {
    return {
      totalWidth: 360,
      totalHeight: 120,
      nodes: [],
      svgMarkup: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 120" width="360" height="120"></svg>',
    };
  }

  const stepMap = new Map();
  const stepIdxMap = new Map();
  const stepNameMap = new Map();
  validSteps.forEach((s, i) => {
    stepMap.set(s.id, s);
    stepIdxMap.set(s.id, i);
    stepNameMap.set(s.id, s.name || humanizeIdentifier(s.id));
  });

  const usedTerminals = new Set();
  const parallelForks = [];
  validSteps.forEach((step) => {
    getStepEdges(step.transitions?.on_pass).forEach((edge) => {
      if (!edge) return;
      if (Array.isArray(edge.parallel) && edge.parallel.length >= 2) {
        const group = edge.parallel.filter((id) => stepMap.has(id));
        if (group.length >= 2) parallelForks.push({ srcId: step.id, targets: group, edge });
      }
      if (edge.goto && TERMINAL_STATES.has(edge.goto)) usedTerminals.add(edge.goto);
    });
    getStepEdges(step.transitions?.on_fail).forEach((edge) => {
      if (!edge) return;
      if (edge.goto && TERMINAL_STATES.has(edge.goto)) usedTerminals.add(edge.goto);
      if (edge.onExhausted?.goto && TERMINAL_STATES.has(edge.onExhausted.goto)) usedTerminals.add(edge.onExhausted.goto);
    });
  });

  const { rankByStep, trackByStep, getBypassSkippedIds } = computeWorkflowStepRanks(validSteps);
  const maxRank = Math.max(0, ...Array.from(rankByStep.values()));
  const stepLayers = [];
  for (let r = 0; r <= maxRank; r += 1) {
    const ids = validSteps
      .filter((s) => (rankByStep.get(s.id) ?? 0) === r)
      .map((s) => s.id)
      .sort((a, b) => {
        const ta = trackByStep.has(a) ? trackByStep.get(a) : 999;
        const tb = trackByStep.has(b) ? trackByStep.get(b) : 999;
        if (ta !== tb) return ta - tb;
        return (stepIdxMap.get(a) ?? 0) - (stepIdxMap.get(b) ?? 0);
      });
    if (ids.length > 0) stepLayers.push(ids);
  }

  const layers = [{ kind: 'start', ids: ['__START__'] }];
  stepLayers.forEach((ids) => layers.push({ kind: 'steps', ids }));
  if (usedTerminals.has('END')) layers.push({ kind: 'end', ids: ['__END__'] });

  const layerIndexByNode = new Map();
  layers.forEach((layer, lIdx) => layer.ids.forEach((id) => layerIndexByNode.set(id, lIdx)));

  const forwardDirect = [];
  const bypassEdges = [];
  const retryLoops = [];
  const sideTerminalEdges = [];

  validSteps.forEach((step) => {
    const srcLayer = layerIndexByNode.get(step.id);
    getStepEdges(step.transitions?.on_pass).forEach((edge) => {
      if (!edge || (Array.isArray(edge.parallel) && edge.parallel.length >= 2) || !edge.goto) return;
      const targetId = edge.goto === 'END' ? '__END__' : edge.goto;
      if (edge.goto === 'HUMAN_ESCALATION' || edge.goto === 'ABORT') {
        sideTerminalEdges.push({ srcId: step.id, termId: edge.goto, kind: 'pass', label: 'Pass' });
        return;
      }
      const dstLayer = layerIndexByNode.get(targetId);
      if (typeof dstLayer !== 'number') return;
      if (dstLayer > srcLayer) {
        const skippedIds = targetId !== '__END__' ? getBypassSkippedIds(step.id, targetId) : [];
        if (skippedIds.length > 0) {
          const skipNames = skippedIds.map((sid) => stepNameMap.get(sid) || sid).join(' & ');
          bypassEdges.push({
            srcId: step.id,
            dstId: targetId,
            label: edge.when ? `Pass · ${edge.when}` : `Pass (skip ${skipNames})`,
          });
        } else {
          forwardDirect.push({ srcId: step.id, dstId: targetId, edge });
        }
      } else {
        retryLoops.push({
          srcId: step.id,
          dstId: targetId,
          span: Math.abs(srcLayer - dstLayer),
          label: edge.when ? `Pass · ${edge.when}` : 'Pass',
        });
      }
    });

    getStepEdges(step.transitions?.on_fail).forEach((edge) => {
      if (!edge || !edge.goto) return;
      if (edge.goto === 'HUMAN_ESCALATION' || edge.goto === 'ABORT') {
        sideTerminalEdges.push({ srcId: step.id, termId: edge.goto, kind: 'fail', label: 'Fail' });
      } else if (stepMap.has(edge.goto)) {
        const dstLayer = layerIndexByNode.get(edge.goto) ?? 0;
        retryLoops.push({
          srcId: step.id,
          dstId: edge.goto,
          span: Math.abs(srcLayer - dstLayer),
          label: `↺ max ${edge.bounds?.max ?? 1}`,
        });
      }
    });
  });

  retryLoops.sort((a, b) => a.span - b.span || (layerIndexByNode.get(a.srcId) ?? 0) - (layerIndexByNode.get(b.srcId) ?? 0));

  const maxTrackCount = trackByStep.size > 0 ? Math.max(...Array.from(trackByStep.values())) + 1 : 1;
  const getNodeSide = (nodeId) => {
    if (maxTrackCount >= 2 && trackByStep.has(nodeId)) {
      const t = trackByStep.get(nodeId);
      const mid = (maxTrackCount - 1) / 2;
      return t < mid ? 'near' : t > mid ? 'far' : 'center';
    }
    const lIdx = layerIndexByNode.get(nodeId);
    const ids = layers[lIdx]?.ids || [];
    if (ids.length <= 1) return 'center';
    const j = ids.indexOf(nodeId);
    const mid = (ids.length - 1) / 2;
    return j < mid ? 'near' : j > mid ? 'far' : 'center';
  };

  const nearSideKey = isLR ? 'top' : 'left';
  const farSideKey = isLR ? 'bottom' : 'right';

  bypassEdges.forEach((b) => {
    const s = getNodeSide(b.srcId);
    b.side = !isLR ? (s === 'far' ? 'right' : 'left') : s === 'near' ? 'top' : 'bottom';
  });
  retryLoops.forEach((loop) => {
    const s = getNodeSide(loop.srcId);
    const d = getNodeSide(loop.dstId);
    if (!isLR) loop.side = s === 'near' ? 'left' : s === 'far' ? 'right' : d === 'near' ? 'left' : 'right';
    else loop.side = s === 'near' ? 'top' : s === 'far' ? 'bottom' : d === 'far' ? 'bottom' : 'top';
  });
  sideTerminalEdges.forEach((se) => {
    const s = getNodeSide(se.srcId);
    se.side = !isLR ? (s === 'near' ? 'left' : 'right') : s === 'near' ? 'top' : 'bottom';
  });

  // Exact same geometric metrics as index.html!
  const CARD_W = 264;
  const CARD_H = 152;
  const PILL_W = 168;
  const PILL_H = 38;
  const SIBLING_GAP = isLR ? 44 : 44;
  const LAYER_GAP = isLR ? 96 : 84;
  const SIDE_LANE_STEP = 48;

  const maxSiblings = Math.max(...layers.map((l) => l.ids.length));
  const mainBreadth = isLR
    ? Math.max(CARD_H, maxSiblings * CARD_H + (maxSiblings - 1) * SIBLING_GAP)
    : Math.max(CARD_W, maxSiblings * CARD_W + (maxSiblings - 1) * SIBLING_GAP);

  const nearLoops = retryLoops.filter((l) => l.side === nearSideKey);
  const farLoops = retryLoops.filter((l) => l.side === farSideKey);
  const nearBypasses = bypassEdges.filter((b) => b.side === nearSideKey);
  const farBypasses = bypassEdges.filter((b) => b.side === farSideKey);

  const nearSideTerminals = ['HUMAN_ESCALATION', 'ABORT'].filter((t) => sideTerminalEdges.some((e) => e.termId === t && e.side === nearSideKey));
  const farSideTerminals = ['HUMAN_ESCALATION', 'ABORT'].filter((t) => sideTerminalEdges.some((e) => e.termId === t && e.side === farSideKey));

  const nearLaneCount = nearLoops.length + nearBypasses.length;
  const farLaneCount = farLoops.length + farBypasses.length;

  const nearLaneSpace = nearLaneCount > 0 ? nearLaneCount * SIDE_LANE_STEP + 68 : 28;
  const farLaneSpace = farLaneCount > 0 ? farLaneCount * SIDE_LANE_STEP + 68 : 28;
  const nearTermSpace = nearSideTerminals.length > 0 ? (isLR ? 90 : 200) : 0;
  const farTermSpace = farSideTerminals.length > 0 ? (isLR ? 90 : 200) : 0;

  const CENTER = nearTermSpace + nearLaneSpace + mainBreadth / 2 + 24;

  // Absorb conditional branches targeting a parallel fork's siblings onto the fork drops
  const forkCondByPair = new Map();
  const forkPairSet = new Set();
  const layersWithCondFork = new Set();
  parallelForks.forEach(({ srcId, targets }) => targets.forEach((tId) => forkPairSet.add(`${srcId}->${tId}`)));
  for (let i = forwardDirect.length - 1; i >= 0; i -= 1) {
    const it = forwardDirect[i];
    const key = `${it.srcId}->${it.dstId}`;
    if (forkPairSet.has(key)) {
      forkCondByPair.set(key, it.edge);
      const srcL = layerIndexByNode.get(it.srcId);
      if (typeof srcL === 'number') layersWithCondFork.add(srcL);
      forwardDirect.splice(i, 1);
    }
  }

  const nodes = new Map();
  let cursor = 36;
  layers.forEach((layer, lIdx) => {
    const isPill = layer.kind === 'start' || layer.kind === 'end';
    const w = isPill ? PILL_W : CARD_W;
    const h = isPill ? PILL_H : CARD_H;
    const count = layer.ids.length;
    const useTracks = !isPill && maxTrackCount >= 2 && layer.ids.every((id) => trackByStep.has(id));
    const slotCount = useTracks ? maxTrackCount : count;
    const totalSpan = isLR ? slotCount * h + (slotCount - 1) * SIBLING_GAP : slotCount * w + (slotCount - 1) * SIBLING_GAP;
    const startPerp = CENTER - totalSpan / 2;

    layer.ids.forEach((id, j) => {
      const slotIdx = useTracks ? trackByStep.get(id) : j;
      if (!isLR) {
        const cx = startPerp + slotIdx * (w + SIBLING_GAP) + w / 2;
        const cy = cursor + h / 2;
        nodes.set(id, { id, kind: layer.kind, x: cx - w / 2, y: cy - h / 2, w, h, cx, cy });
      } else {
        const cx = cursor + w / 2;
        const cy = startPerp + slotIdx * (h + SIBLING_GAP) + h / 2;
        nodes.set(id, { id, kind: layer.kind, x: cx - w / 2, y: cy - h / 2, w, h, cx, cy });
      }
    });
    const extraGap = layersWithCondFork.has(lIdx) ? 46 : 0;
    cursor += (isLR ? w : h) + LAYER_GAP + extraGap;
  });

  const mainAxisEnd = cursor - LAYER_GAP + 44;

  // Side terminal pill positions
  const placeSideTerms = (termList, sideKey) => {
    termList.forEach((tid, tIdx) => {
      const srcYs = sideTerminalEdges
        .filter((e) => e.termId === tid && e.side === sideKey)
        .map((e) => {
          const n = nodes.get(e.srcId);
          return n ? (isLR ? n.cx : n.cy) : mainAxisEnd / 2;
        });
      const avgMain = srcYs.length > 0 ? srcYs.reduce((a, b) => a + b, 0) / srcYs.length : mainAxisEnd / 2;
      const nodeKey = `__TERM_${sideKey}_${tid}__`;
      if (!isLR) {
        const x = sideKey === 'left' ? 24 : CENTER + mainBreadth / 2 + farLaneSpace + 18;
        const cy = Math.max(60, Math.min(mainAxisEnd - 60, avgMain + tIdx * 54));
        nodes.set(nodeKey, { id: nodeKey, kind: 'side_term', termId: tid, x, y: cy - PILL_H / 2, w: PILL_W, h: PILL_H, cx: x + PILL_W / 2, cy });
      } else {
        const y = sideKey === 'top' ? 24 : CENTER + mainBreadth / 2 + farLaneSpace + 18;
        const cx = Math.max(90, Math.min(mainAxisEnd - 90, avgMain + tIdx * 190));
        nodes.set(nodeKey, { id: nodeKey, kind: 'side_term', termId: tid, x: cx - PILL_W / 2, y, w: PILL_W, h: PILL_H, cx, cy: y + PILL_H / 2 });
      }
    });
  };
  placeSideTerms(nearSideTerminals, nearSideKey);
  placeSideTerms(farSideTerminals, farSideKey);

  const totalWidth = isLR ? Math.ceil(mainAxisEnd) : Math.ceil(CENTER + mainBreadth / 2 + farLaneSpace + farTermSpace + 44);
  const totalHeight = isLR ? Math.ceil(CENTER + mainBreadth / 2 + farLaneSpace + farTermSpace + 44) : Math.ceil(mainAxisEnd);

  const C = {
    cardBg: '#16181d',
    cardBorder: 'rgba(255,255,255,0.14)',
    pillBg: '#1d2027',
    ink: '#f3f4f6',
    muted: '#848c99',
    pass: '#5b6678',
    passText: '#d1d7e2',
    fail: '#f87171',
    failText: '#fca5a5',
    skip: '#38bdf8',
    skipText: '#7dd3fc',
    warn: '#fbbf24',
    warnText: '#fcd34d',
    neutral: '#5b6678',
    portBg: '#2a333f',
    portBorder: '#4b5a6e',
    portInk: '#d8e1ee',
  };

  const primitives = { hLines: [], vLines: [], uLoops: [], arrows: [], badges: [], ports: [], pills: [] };
  const addH = (x1, x2, y, color, dashed = true) => {
    const x = Math.round(Math.min(x1, x2));
    const w = Math.max(2, Math.round(Math.abs(x2 - x1)));
    primitives.hLines.push({ x, y: Math.round(y), w, color, dashed });
  };
  const addV = (x, y1, y2, color, dashed = true) => {
    const y = Math.round(Math.min(y1, y2));
    const h = Math.max(2, Math.round(Math.abs(y2 - y1)));
    primitives.vLines.push({ x: Math.round(x), y, h, color, dashed });
  };
  const addULoop = (x, y, w, h, side, color) => {
    primitives.uLoops.push({ x: Math.round(x), y: Math.round(y), w: Math.max(8, Math.round(w)), h: Math.max(8, Math.round(h)), side, color });
  };

  const placedBadges = [];
  const nodeRects = Array.from(nodes.values()).map((n) => ({ x1: n.x - 2, y1: n.y - 2, x2: n.x + n.w + 2, y2: n.y + n.h + 2 }));
  const renderBadge = (cx, cy, text, strokeColor, textColor, nudgeAxis = 'y') => {
    const clean = String(text || '').trim();
    if (!clean) return '';
    const display = clean.length > 34 ? `${clean.slice(0, 32)}…` : clean;
    const approxW = Math.min(230, Math.max(54, display.length * 6.8 + 18));
    const bh = 21;
    let bx = cx;
    let by = cy;
    const overlaps = (x, y) =>
      placedBadges.some((b) => x - approxW / 2 - 4 < b.x2 && x + approxW / 2 + 4 > b.x1 && y - bh / 2 - 4 < b.y2 && y + bh / 2 + 4 > b.y1) ||
      nodeRects.some((nr) => x - approxW / 2 - 2 < nr.x2 && x + approxW / 2 + 2 > nr.x1 && y - bh / 2 - 2 < nr.y2 && y + bh / 2 + 2 > nr.y1);
    if (overlaps(bx, by)) {
      for (let stepN = 1; stepN <= 10; stepN += 1) {
        const delta = stepN * 24;
        if (nudgeAxis === 'y') {
          if (!overlaps(bx, cy + delta)) { by = cy + delta; break; }
          if (!overlaps(bx, cy - delta)) { by = cy - delta; break; }
        } else {
          if (!overlaps(cx + delta, by)) { bx = cx + delta; break; }
          if (!overlaps(cx - delta, by)) { bx = cx - delta; break; }
        }
      }
    }
    placedBadges.push({ x1: bx - approxW / 2, y1: by - bh / 2, x2: bx + approxW / 2, y2: by + bh / 2 });
    primitives.badges.push({ cx: Math.round(bx), cy: Math.round(by), w: Math.round(approxW), text: display, borderColor: strokeColor, textColor });
    return `<g>
      <rect x="${(bx - approxW / 2).toFixed(1)}" y="${(by - bh / 2).toFixed(1)}" width="${approxW.toFixed(1)}" height="${bh}" rx="6" fill="${C.cardBg}" stroke="${strokeColor}" stroke-width="1.2" />
      <text x="${bx.toFixed(1)}" y="${(by + 3.6).toFixed(1)}" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="10.5" font-weight="700" fill="${textColor}">${esc(display)}</text>
    </g>`;
  };

  const renderPortBadge = (cx, cy, glyph = 'T') => {
    primitives.ports.push({ cx: Math.round(cx), cy: Math.round(cy), glyph });
    return `<g>
    <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="10.5" fill="${C.portBg}" stroke="${C.portBorder}" stroke-width="1.2" />
    <text x="${cx.toFixed(1)}" y="${(cy + 3.6).toFixed(1)}" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="10" font-weight="700" fill="${C.portInk}">${esc(glyph)}</text>
  </g>`;
  };

  const renderArrowHead = (x, y, dir, color) => {
    primitives.arrows.push({ x: Math.round(x), y: Math.round(y), dir, color });
    const s = 5.5;
    let pts;
    if (dir === 'down') pts = `${x},${y} ${x - s * 0.72},${y - s * 1.45} ${x + s * 0.72},${y - s * 1.45}`;
    else if (dir === 'up') pts = `${x},${y} ${x - s * 0.72},${y + s * 1.45} ${x + s * 0.72},${y + s * 1.45}`;
    else if (dir === 'right') pts = `${x},${y} ${x - s * 1.45},${y - s * 0.72} ${x - s * 1.45},${y + s * 0.72}`;
    else pts = `${x},${y} ${x + s * 1.45},${y - s * 0.72} ${x + s * 1.45},${y + s * 0.72}`;
    return `<polygon points="${pts}" fill="${color}" />`;
  };

  let edgesSvg = '';
  let badgesSvg = '';
  let pillsSvg = '';

  // 1. Start -> Step 1
  const startNode = nodes.get('__START__');
  const firstLayerIds = layers[1]?.ids || [];
  if (startNode && firstLayerIds.length === 1) {
    const dst = nodes.get(firstLayerIds[0]);
    if (dst) {
      if (!isLR) {
        addV(startNode.cx, startNode.y + startNode.h, dst.y - 6, C.neutral, true);
        edgesSvg += `<path d="M ${startNode.cx} ${startNode.y + startNode.h} L ${dst.cx} ${dst.y - 6}" fill="none" stroke="${C.neutral}" stroke-width="1.6" stroke-dasharray="4 4" />`;
        edgesSvg += renderArrowHead(dst.cx, dst.y - 1, 'down', C.neutral);
        badgesSvg += renderPortBadge(startNode.cx, (startNode.y + startNode.h + dst.y) / 2, 'T');
      } else {
        addH(startNode.x + startNode.w, dst.x - 6, startNode.cy, C.neutral, true);
        edgesSvg += `<path d="M ${startNode.x + startNode.w} ${startNode.cy} L ${dst.x - 6} ${dst.cy}" fill="none" stroke="${C.neutral}" stroke-width="1.6" stroke-dasharray="4 4" />`;
        edgesSvg += renderArrowHead(dst.x - 1, dst.cy, 'right', C.neutral);
        badgesSvg += renderPortBadge((startNode.x + startNode.w + dst.x) / 2, startNode.cy, 'T');
      }
    }
  }

  // 2. Parallel Fork edges
  parallelForks.forEach(({ srcId, targets }) => {
    const src = nodes.get(srcId);
    const dstNodes = targets.map((id) => nodes.get(id)).filter(Boolean);
    if (!src || dstNodes.length === 0) return;
    const hasCond = targets.some((tId) => forkCondByPair.has(`${srcId}->${tId}`));
    if (!isLR) {
      const y1 = src.y + src.h;
      const y2 = Math.min(...dstNodes.map((n) => n.y)) - 2;
      const midY = hasCond ? y1 + 38 : y1 + (y2 - y1) * 0.5;
      const minX = Math.min(...dstNodes.map((n) => n.cx));
      const maxX = Math.max(...dstNodes.map((n) => n.cx));
      addV(src.cx, y1, midY, C.pass, true);
      addH(minX, maxX, midY, C.pass, true);
      edgesSvg += `<path d="M ${src.cx} ${y1} L ${src.cx} ${midY}" fill="none" stroke="${C.pass}" stroke-width="1.75" stroke-dasharray="4 4" />`;
      edgesSvg += `<path d="M ${minX} ${midY} L ${maxX} ${midY}" fill="none" stroke="${C.pass}" stroke-width="1.75" stroke-dasharray="4 4" />`;
      badgesSvg += renderBadge(src.cx, y1 + (midY - y1) * 0.48, hasCond ? 'Default: both (parallel)' : '∥ Parallel', C.pass, C.passText);
      dstNodes.forEach((dn) => {
        addV(dn.cx, midY, dn.y - 6, C.pass, true);
        edgesSvg += `<path d="M ${dn.cx} ${midY} L ${dn.cx} ${dn.y - 6}" fill="none" stroke="${C.pass}" stroke-width="1.75" stroke-dasharray="4 4" />`;
        edgesSvg += renderArrowHead(dn.cx, dn.y - 1, 'down', C.pass);
        const condEdge = forkCondByPair.get(`${srcId}->${dn.id}`);
        if (condEdge?.when) badgesSvg += renderBadge(dn.cx, midY + (dn.y - midY) * 0.44, `or: ${condEdge.when}`, C.skip, C.skipText);
      });
    } else {
      const x1 = src.x + src.w;
      const x2 = Math.min(...dstNodes.map((n) => n.x)) - 2;
      const midX = hasCond ? x1 + 48 : x1 + (x2 - x1) * 0.5;
      const minY = Math.min(...dstNodes.map((n) => n.cy));
      const maxY = Math.max(...dstNodes.map((n) => n.cy));
      addH(x1, midX, src.cy, C.pass, true);
      addV(midX, minY, maxY, C.pass, true);
      edgesSvg += `<path d="M ${x1} ${src.cy} L ${midX} ${src.cy}" fill="none" stroke="${C.pass}" stroke-width="1.75" stroke-dasharray="4 4" />`;
      edgesSvg += `<path d="M ${midX} ${minY} L ${midX} ${maxY}" fill="none" stroke="${C.pass}" stroke-width="1.75" stroke-dasharray="4 4" />`;
      badgesSvg += renderBadge(x1 + (midX - x1) * 0.48, src.cy - 14, hasCond ? 'Default: both (parallel)' : '∥ Parallel', C.pass, C.passText);
      dstNodes.forEach((dn) => {
        addH(midX, dn.x - 6, dn.cy, C.pass, true);
        edgesSvg += `<path d="M ${midX} ${dn.cy} L ${dn.x - 6} ${dn.cy}" fill="none" stroke="${C.pass}" stroke-width="1.75" stroke-dasharray="4 4" />`;
        edgesSvg += renderArrowHead(dn.x - 1, dn.cy, 'right', C.pass);
        const condEdge = forkCondByPair.get(`${srcId}->${dn.id}`);
        if (condEdge?.when) badgesSvg += renderBadge(midX + (dn.x - midX) * 0.5, dn.cy - 14, `or: ${condEdge.when}`, C.skip, C.skipText, 'x');
      });
    }
  });

  // 3. Direct forward pass edges (1-to-1 OR Join bus)
  const incomingDirectByDst = new Map();
  forwardDirect.forEach((item) => {
    if (!incomingDirectByDst.has(item.dstId)) incomingDirectByDst.set(item.dstId, []);
    incomingDirectByDst.get(item.dstId).push(item);
  });
  incomingDirectByDst.forEach((items, dstId) => {
    const dst = nodes.get(dstId);
    if (!dst) return;
    if (items.length === 1) {
      const src = nodes.get(items[0].srcId);
      if (!src) return;
      const hasWhen = Boolean(items[0].edge?.when);
      if (!isLR) {
        const y1 = src.y + src.h;
        const y2 = dst.y - 6;
        const midY = (y1 + y2) / 2;
        if (Math.abs(src.cx - dst.cx) < 1) {
          addV(src.cx, y1, y2, C.pass, true);
        } else {
          addV(src.cx, y1, midY, C.pass, true);
          addH(src.cx, dst.cx, midY, C.pass, true);
          addV(dst.cx, midY, y2, C.pass, true);
        }
        const d = Math.abs(src.cx - dst.cx) < 1 ? `M ${src.cx} ${y1} L ${dst.cx} ${y2}` : `M ${src.cx} ${y1} C ${src.cx} ${midY}, ${dst.cx} ${midY}, ${dst.cx} ${y2}`;
        edgesSvg += `<path d="${d}" fill="none" stroke="${C.pass}" stroke-width="1.75" stroke-dasharray="4 4" />`;
        edgesSvg += renderArrowHead(dst.cx, dst.y - 1, 'down', C.pass);
        badgesSvg += hasWhen ? renderBadge((src.cx + dst.cx) / 2, midY - 4, items[0].edge.when, C.pass, C.passText) : renderPortBadge((src.cx + dst.cx) / 2, midY - 4, 'T');
      } else {
        const x1 = src.x + src.w;
        const x2 = dst.x - 6;
        const midX = (x1 + x2) / 2;
        if (Math.abs(src.cy - dst.cy) < 1) {
          addH(x1, x2, src.cy, C.pass, true);
        } else {
          addH(x1, midX, src.cy, C.pass, true);
          addV(midX, src.cy, dst.cy, C.pass, true);
          addH(midX, x2, dst.cy, C.pass, true);
        }
        const d = Math.abs(src.cy - dst.cy) < 1 ? `M ${x1} ${src.cy} L ${x2} ${dst.cy}` : `M ${x1} ${src.cy} C ${midX} ${src.cy}, ${midX} ${dst.cy}, ${x2} ${dst.cy}`;
        edgesSvg += `<path d="${d}" fill="none" stroke="${C.pass}" stroke-width="1.75" stroke-dasharray="4 4" />`;
        edgesSvg += renderArrowHead(dst.x - 1, dst.cy, 'right', C.pass);
        badgesSvg += hasWhen ? renderBadge(midX, (src.cy + dst.cy) / 2, items[0].edge.when, C.pass, C.passText) : renderPortBadge(midX, (src.cy + dst.cy) / 2, 'T');
      }
    } else {
      const srcNodes = items.map((it) => nodes.get(it.srcId)).filter(Boolean);
      const dstStep = stepMap.get(dstId);
      const joinTxt = dstStep?.trigger?.join === 'any' ? 'Join (any)' : 'Join (all)';
      if (!isLR) {
        const y1 = Math.max(...srcNodes.map((n) => n.y + n.h));
        const y2 = dst.y - 6;
        const midY = y1 + (y2 - y1) * 0.42;
        const minX = Math.min(...srcNodes.map((n) => n.cx));
        const maxX = Math.max(...srcNodes.map((n) => n.cx));
        srcNodes.forEach((sn) => {
          addV(sn.cx, sn.y + sn.h, midY, C.pass, true);
          edgesSvg += `<path d="M ${sn.cx} ${sn.y + sn.h} L ${sn.cx} ${midY}" fill="none" stroke="${C.pass}" stroke-width="1.75" stroke-dasharray="4 4" />`;
        });
        addH(minX, maxX, midY, C.pass, true);
        addV(dst.cx, midY, y2, C.pass, true);
        edgesSvg += `<path d="M ${minX} ${midY} L ${maxX} ${midY}" fill="none" stroke="${C.pass}" stroke-width="1.75" stroke-dasharray="4 4" />`;
        edgesSvg += `<path d="M ${dst.cx} ${midY} L ${dst.cx} ${y2}" fill="none" stroke="${C.pass}" stroke-width="1.75" stroke-dasharray="4 4" />`;
        edgesSvg += renderArrowHead(dst.cx, dst.y - 1, 'down', C.pass);
        badgesSvg += renderBadge(dst.cx, midY + (y2 - midY) * 0.42, joinTxt, C.pass, C.passText);
      } else {
        const x1 = Math.max(...srcNodes.map((n) => n.x + n.w));
        const x2 = dst.x - 6;
        const midX = x1 + (x2 - x1) * 0.42;
        const minY = Math.min(...srcNodes.map((n) => n.cy));
        const maxY = Math.max(...srcNodes.map((n) => n.cy));
        srcNodes.forEach((sn) => {
          addH(sn.x + sn.w, midX, sn.cy, C.pass, true);
          edgesSvg += `<path d="M ${sn.x + sn.w} ${sn.cy} L ${midX} ${sn.cy}" fill="none" stroke="${C.pass}" stroke-width="1.75" stroke-dasharray="4 4" />`;
        });
        addV(midX, minY, maxY, C.pass, true);
        addH(midX, x2, dst.cy, C.pass, true);
        edgesSvg += `<path d="M ${midX} ${minY} L ${midX} ${maxY}" fill="none" stroke="${C.pass}" stroke-width="1.75" stroke-dasharray="4 4" />`;
        edgesSvg += `<path d="M ${midX} ${dst.cy} L ${x2} ${dst.cy}" fill="none" stroke="${C.pass}" stroke-width="1.75" stroke-dasharray="4 4" />`;
        edgesSvg += renderArrowHead(dst.x - 1, dst.cy, 'right', C.pass);
        badgesSvg += renderBadge(midX + (x2 - midX) * 0.5, dst.cy - 14, joinTxt, C.pass, C.passText);
      }
    }
  });

  // Helper to emit clean U-loop + optional arm extension for outer-lane Retry/Bypass arrows
  const emitSideLoop = (side, laneCoord, p1Edge, p1Main, p2Edge, p2Main, color) => {
    if (side === 'left') {
      const innerX = Math.min(p1Edge, p2Edge);
      addULoop(laneCoord, Math.min(p1Main, p2Main), innerX - laneCoord, Math.abs(p2Main - p1Main), 'left', color);
      if (p1Edge > innerX + 1) addH(innerX, p1Edge, p1Main, color, true);
      if (p2Edge > innerX + 1) addH(innerX, p2Edge, p2Main, color, true);
    } else if (side === 'right') {
      const innerX = Math.max(p1Edge, p2Edge);
      addULoop(innerX, Math.min(p1Main, p2Main), laneCoord - innerX, Math.abs(p2Main - p1Main), 'right', color);
      if (p1Edge < innerX - 1) addH(p1Edge, innerX, p1Main, color, true);
      if (p2Edge < innerX - 1) addH(p2Edge, innerX, p2Main, color, true);
    } else if (side === 'top') {
      const innerY = Math.min(p1Edge, p2Edge);
      addULoop(Math.min(p1Main, p2Main), laneCoord, Math.abs(p2Main - p1Main), innerY - laneCoord, 'top', color);
      if (p1Edge > innerY + 1) addV(p1Main, innerY, p1Edge, color, true);
      if (p2Edge > innerY + 1) addV(p2Main, innerY, p2Edge, color, true);
    } else {
      const innerY = Math.max(p1Edge, p2Edge);
      addULoop(Math.min(p1Main, p2Main), innerY, Math.abs(p2Main - p1Main), laneCoord - innerY, 'bottom', color);
      if (p1Edge < innerY - 1) addV(p1Main, p1Edge, innerY, color, true);
      if (p2Edge < innerY - 1) addV(p2Main, p2Edge, innerY, color, true);
    }
  };

  // 4. Bypass / Skip edges (sky-blue dashed outer lanes — zero card crossing!)
  let nearLaneIdx = 0;
  let farLaneIdx = 0;
  bypassEdges.forEach((b) => {
    const src = nodes.get(b.srcId);
    const dst = nodes.get(b.dstId);
    if (!src || !dst) return;
    const r = 10;
    const isNear = b.side === nearSideKey;
    const lIdx = isNear ? nearLaneIdx++ : farLaneIdx++;
    if (!isLR) {
      if (isNear) {
        const laneX = CENTER - mainBreadth / 2 - 38 - lIdx * SIDE_LANE_STEP;
        emitSideLoop('left', laneX, src.x, src.cy, dst.x - 6, dst.cy, C.skip);
        const d = `M ${src.x} ${src.cy} L ${laneX + r} ${src.cy} Q ${laneX} ${src.cy} ${laneX} ${src.cy + r} L ${laneX} ${dst.cy - r} Q ${laneX} ${dst.cy} ${laneX + r} ${dst.cy} L ${dst.x - 6} ${dst.cy}`;
        edgesSvg += `<path d="${d}" fill="none" stroke="${C.skip}" stroke-width="2" stroke-dasharray="5,4" />`;
        edgesSvg += renderArrowHead(dst.x - 1, dst.cy, 'right', C.skip);
        badgesSvg += renderBadge(laneX, (src.cy + dst.cy) / 2, b.label, C.skip, C.skipText);
      } else {
        const laneX = CENTER + mainBreadth / 2 + 38 + lIdx * SIDE_LANE_STEP;
        emitSideLoop('right', laneX, src.x + src.w, src.cy, dst.x + dst.w + 6, dst.cy, C.skip);
        const d = `M ${src.x + src.w} ${src.cy} L ${laneX - r} ${src.cy} Q ${laneX} ${src.cy} ${laneX} ${src.cy + r} L ${laneX} ${dst.cy - r} Q ${laneX} ${dst.cy} ${laneX - r} ${dst.cy} L ${dst.x + dst.w + 6} ${dst.cy}`;
        edgesSvg += `<path d="${d}" fill="none" stroke="${C.skip}" stroke-width="2" stroke-dasharray="5,4" />`;
        edgesSvg += renderArrowHead(dst.x + dst.w + 1, dst.cy, 'left', C.skip);
        badgesSvg += renderBadge(laneX, (src.cy + dst.cy) / 2, b.label, C.skip, C.skipText);
      }
    } else {
      if (isNear) {
        const laneY = CENTER - mainBreadth / 2 - 38 - lIdx * SIDE_LANE_STEP;
        emitSideLoop('top', laneY, src.y, src.cx, dst.y - 6, dst.cx, C.skip);
        const d = `M ${src.cx} ${src.y} L ${src.cx} ${laneY + r} Q ${src.cx} ${laneY} ${src.cx + r} ${laneY} L ${dst.cx - r} ${laneY} Q ${dst.cx} ${laneY} ${dst.cx} ${laneY + r} L ${dst.cx} ${dst.y - 6}`;
        edgesSvg += `<path d="${d}" fill="none" stroke="${C.skip}" stroke-width="2" stroke-dasharray="5,4" />`;
        edgesSvg += renderArrowHead(dst.cx, dst.y - 1, 'down', C.skip);
        badgesSvg += renderBadge((src.cx + dst.cx) / 2, laneY, b.label, C.skip, C.skipText, 'x');
      } else {
        const laneY = CENTER + mainBreadth / 2 + 38 + lIdx * SIDE_LANE_STEP;
        emitSideLoop('bottom', laneY, src.y + src.h, src.cx, dst.y + dst.h + 6, dst.cx, C.skip);
        const d = `M ${src.cx} ${src.y + src.h} L ${src.cx} ${laneY - r} Q ${src.cx} ${laneY} ${src.cx + r} ${laneY} L ${dst.cx - r} ${laneY} Q ${dst.cx} ${laneY} ${dst.cx} ${laneY - r} L ${dst.cx} ${dst.y + dst.h + 6}`;
        edgesSvg += `<path d="${d}" fill="none" stroke="${C.skip}" stroke-width="2" stroke-dasharray="5,4" />`;
        edgesSvg += renderArrowHead(dst.cx, dst.y + dst.h + 1, 'up', C.skip);
        badgesSvg += renderBadge((src.cx + dst.cx) / 2, laneY, b.label, C.skip, C.skipText, 'x');
      }
    }
  });

  // 5. Retry Loop edges (crimson dashed outer lanes — zero card crossing!)
  retryLoops.forEach((loop) => {
    const src = nodes.get(loop.srcId);
    const dst = nodes.get(loop.dstId);
    if (!src || !dst) return;
    const r = 10;
    const isNear = loop.side === nearSideKey;
    const lIdx = isNear ? nearLaneIdx++ : farLaneIdx++;
    const isSelf = loop.srcId === loop.dstId;
    if (!isLR) {
      if (isNear) {
        const laneX = CENTER - mainBreadth / 2 - 38 - lIdx * SIDE_LANE_STEP;
        const sy = isSelf ? src.y + src.h * 0.72 : src.cy + 8;
        const ey = isSelf ? dst.y + dst.h * 0.28 : dst.cy - 8;
        emitSideLoop('left', laneX, src.x, sy, dst.x - 6, ey, C.fail);
        const d = `M ${src.x} ${sy} L ${laneX + r} ${sy} Q ${laneX} ${sy} ${laneX} ${sy - r} L ${laneX} ${ey + r} Q ${laneX} ${ey} ${laneX + r} ${ey} L ${dst.x - 6} ${ey}`;
        edgesSvg += `<path d="${d}" fill="none" stroke="${C.fail}" stroke-width="2" stroke-dasharray="5,4" />`;
        edgesSvg += renderArrowHead(dst.x - 1, ey, 'right', C.fail);
        badgesSvg += renderBadge(laneX, (sy + ey) / 2, loop.label, C.fail, C.failText);
      } else {
        const laneX = CENTER + mainBreadth / 2 + 38 + lIdx * SIDE_LANE_STEP;
        const sy = isSelf ? src.y + src.h * 0.72 : src.cy + 8;
        const ey = isSelf ? dst.y + dst.h * 0.28 : dst.cy - 8;
        emitSideLoop('right', laneX, src.x + src.w, sy, dst.x + dst.w + 6, ey, C.fail);
        const d = `M ${src.x + src.w} ${sy} L ${laneX - r} ${sy} Q ${laneX} ${sy} ${laneX} ${sy - r} L ${laneX} ${ey + r} Q ${laneX} ${ey} ${laneX - r} ${ey} L ${dst.x + dst.w + 6} ${ey}`;
        edgesSvg += `<path d="${d}" fill="none" stroke="${C.fail}" stroke-width="2" stroke-dasharray="5,4" />`;
        edgesSvg += renderArrowHead(dst.x + dst.w + 1, ey, 'left', C.fail);
        badgesSvg += renderBadge(laneX, (sy + ey) / 2, loop.label, C.fail, C.failText);
      }
    } else {
      if (isNear) {
        const laneY = CENTER - mainBreadth / 2 - 38 - lIdx * SIDE_LANE_STEP;
        const sx = isSelf ? src.x + src.w * 0.72 : src.cx + 8;
        const ex = isSelf ? dst.x + dst.w * 0.28 : dst.cx - 8;
        emitSideLoop('top', laneY, src.y, sx, dst.y - 6, ex, C.fail);
        const d = `M ${sx} ${src.y} L ${sx} ${laneY + r} Q ${sx} ${laneY} ${sx - r} ${laneY} L ${ex + r} ${laneY} Q ${ex} ${laneY} ${ex} ${laneY + r} L ${ex} ${dst.y - 6}`;
        edgesSvg += `<path d="${d}" fill="none" stroke="${C.fail}" stroke-width="2" stroke-dasharray="5,4" />`;
        edgesSvg += renderArrowHead(ex, dst.y - 1, 'down', C.fail);
        badgesSvg += renderBadge((sx + ex) / 2, laneY, loop.label, C.fail, C.failText, 'x');
      } else {
        const laneY = CENTER + mainBreadth / 2 + 38 + lIdx * SIDE_LANE_STEP;
        const sx = isSelf ? src.x + src.w * 0.72 : src.cx + 8;
        const ex = isSelf ? dst.x + dst.w * 0.28 : dst.cx - 8;
        emitSideLoop('bottom', laneY, src.y + src.h, sx, dst.y + dst.h + 6, ex, C.fail);
        const d = `M ${sx} ${src.y + src.h} L ${sx} ${laneY - r} Q ${sx} ${laneY} ${sx - r} ${laneY} L ${ex + r} ${laneY} Q ${ex} ${laneY} ${ex} ${laneY - r} L ${ex} ${dst.y + dst.h + 6}`;
        edgesSvg += `<path d="${d}" fill="none" stroke="${C.fail}" stroke-width="2" stroke-dasharray="5,4" />`;
        edgesSvg += renderArrowHead(ex, dst.y + dst.h + 1, 'up', C.fail);
        badgesSvg += renderBadge((sx + ex) / 2, laneY, loop.label, C.fail, C.failText, 'x');
      }
    }
  });

  // 6. Side terminal connectors
  sideTerminalEdges.forEach((se) => {
    const src = nodes.get(se.srcId);
    const dst = nodes.get(`__TERM_${se.side}_${se.termId}__`);
    if (!src || !dst) return;
    const stroke = se.termId === 'ABORT' ? C.fail : C.warn;
    const isNear = se.side === nearSideKey;
    if (!isLR) {
      const sx = isNear ? src.x : src.x + src.w;
      const ex = isNear ? dst.x + dst.w + 6 : dst.x - 6;
      const midX = isNear ? ex + 16 : ex - 16;
      addH(sx, midX, src.cy, stroke, true);
      addV(midX, src.cy, dst.cy, stroke, true);
      addH(midX, ex, dst.cy, stroke, true);
      const d = `M ${sx} ${src.cy} L ${midX} ${src.cy} L ${midX} ${dst.cy} L ${ex} ${dst.cy}`;
      edgesSvg += `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="1.6" stroke-dasharray="4,3" opacity="0.85" />`;
      edgesSvg += renderArrowHead(isNear ? dst.x + dst.w + 1 : dst.x - 1, dst.cy, isNear ? 'left' : 'right', stroke);
    } else {
      const sy = isNear ? src.y : src.y + src.h;
      const ey = isNear ? dst.y + dst.h + 6 : dst.y - 6;
      const midY = isNear ? ey + 16 : ey - 16;
      addV(src.cx, sy, midY, stroke, true);
      addH(src.cx, dst.cx, midY, stroke, true);
      addV(dst.cx, midY, ey, stroke, true);
      const d = `M ${src.cx} ${sy} L ${src.cx} ${midY} L ${dst.cx} ${midY} L ${dst.cx} ${ey}`;
      edgesSvg += `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="1.6" stroke-dasharray="4,3" opacity="0.85" />`;
      edgesSvg += renderArrowHead(dst.cx, isNear ? dst.y + dst.h + 1 : dst.y - 1, isNear ? 'up' : 'down', stroke);
    }
  });

  // 7. Start, End, and Side Terminal pills (Step cards are rendered as real interactive GPUI views on top!)
  nodes.forEach((n) => {
    if (n.kind === 'start') {
      const trig = validSteps[0]?.trigger?.type || 'manual';
      const txt = trig === 'webhook' ? 'Webhook trigger' : trig === 'schedule' ? 'Scheduled trigger' : 'Start manually';
      primitives.pills.push({ x: Math.round(n.x), y: Math.round(n.y), w: Math.round(n.w), h: Math.round(n.h), text: txt, bg: C.pillBg, borderColor: '#3a4150', textColor: C.ink });
      pillsSvg += `<g>
        <rect x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="19" fill="${C.pillBg}" stroke="${C.cardBorder}" stroke-width="1.4" />
        <text x="${n.cx}" y="${n.cy + 4}" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="11.5" font-weight="700" fill="${C.ink}">${esc(txt)}</text>
      </g>`;
    } else if (n.kind === 'end') {
      primitives.pills.push({ x: Math.round(n.x), y: Math.round(n.y), w: Math.round(n.w), h: Math.round(n.h), text: 'Complete Workflow', bg: C.cardBg, borderColor: C.pass, textColor: C.passText });
      pillsSvg += `<g>
        <rect x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="19" fill="${C.cardBg}" stroke="${C.pass}" stroke-width="1.8" />
        <text x="${n.cx}" y="${n.cy + 4}" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="11.5" font-weight="700" fill="${C.passText}">Complete Workflow</text>
      </g>`;
    } else if (n.kind === 'side_term') {
      const isAbort = n.termId === 'ABORT';
      const stroke = isAbort ? C.fail : C.warn;
      const textCol = isAbort ? C.failText : C.warnText;
      const label = isAbort ? 'Abort Workflow' : 'Escalate to Human';
      primitives.pills.push({ x: Math.round(n.x), y: Math.round(n.y), w: Math.round(n.w), h: Math.round(n.h), text: `⚠ ${label}`, bg: C.cardBg, borderColor: stroke, textColor: textCol });
      pillsSvg += `<g>
        <rect x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="19" fill="${C.cardBg}" stroke="${stroke}" stroke-width="1.5" />
        <text x="${n.cx}" y="${n.cy + 4}" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="11" font-weight="700" fill="${textCol}">⚠ ${esc(label)}</text>
      </g>`;
    }
  });

  const svgMarkup = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalWidth} ${totalHeight}" width="${totalWidth}" height="${totalHeight}">
    <g class="flow-edges">${edgesSvg}</g>
    <g class="flow-pills">${pillsSvg}</g>
    <g class="flow-badges">${badgesSvg}</g>
  </svg>`;

  const stepNodes = [];
  nodes.forEach((n) => {
    if (n.kind === 'steps') stepNodes.push({ id: n.id, x: Math.round(n.x), y: Math.round(n.y), w: Math.round(n.w), h: Math.round(n.h) });
  });

  return { totalWidth, totalHeight, nodes: stepNodes, primitives, svgMarkup };
}

// CLI entry
if (process.argv[1] && process.argv[1].endsWith('render-flow-svg.mjs')) {
  const inJson = process.argv[2];
  const outSvg = process.argv[3];
  const dir = process.argv[4] || 'TD';
  if (!inJson || !outSvg) {
    console.error('Usage: node scripts/render-flow-svg.mjs <workflow.json> <out.svg> [TD|LR]');
    process.exit(1);
  }
  const doc = JSON.parse(fs.readFileSync(inJson, 'utf8'));
  const result = buildFlowLayoutAndSvg(doc, dir);
  if (outSvg !== '-') fs.writeFileSync(outSvg, result.svgMarkup, 'utf8');
  process.stdout.write(JSON.stringify({ totalWidth: result.totalWidth, totalHeight: result.totalHeight, svgPath: outSvg, nodes: result.nodes, primitives: result.primitives }));
}
