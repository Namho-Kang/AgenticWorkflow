// AUTO-GENERATED FROM core/ — DO NOT EDIT DIRECTLY. Run `node scripts/sync-core.mjs`.
/**
 * Pure Theme-Agnostic Flow Layout & Geometry Engine (Single Source of Truth)
 *
 * Outputs positioned step cards and semantic drawing primitives (0 hex colors):
 *   - Start / Complete Workflow / Side Terminal pills (`kind` + `tone`)
 *   - Dashed/solid forward pass connectors + circular T port badges
 *   - Parallel fork brackets + conditional "or: ..." badges + symmetric Join buses
 *   - Nearest-outer-side Retry Loops (`tone: "fail"`) & Bypass arrows (`tone: "skip"`)
 *   - Collision-free badges avoiding both other badges and step cards
 */

const TERMINAL_STATES = new Set(["END", "ABORT", "HUMAN_ESCALATION"]);

export const CARD_W = 264;
export const CARD_H = 152;

function getStepEdges(val) {
  if (!val) return [];
  return Array.isArray(val) ? val.filter(Boolean) : [val];
}

function humanizeIdentifier(id) {
  return String(id || "")
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

function buildForwardAdjacency(validSteps) {
  const stepMap = new Map();
  const stepIdxMap = new Map();
  validSteps.forEach((s, i) => {
    stepMap.set(s.id, s);
    stepIdxMap.set(s.id, i);
  });

  const forwardAdj = new Map();
  const trackByStep = new Map();
  validSteps.forEach((s) => forwardAdj.set(s.id, new Set()));

  validSteps.forEach((step, idx) => {
    getStepEdges(step.transitions?.on_pass).forEach((edge) => {
      if (!edge) return;
      if (Array.isArray(edge.parallel) && edge.parallel.length >= 2) {
        const group = edge.parallel.filter((id) => stepMap.has(id));
        if (group.length >= 2) {
          group.forEach((tid, tIdx) => {
            forwardAdj.get(step.id)?.add(tid);
            if (!trackByStep.has(tid)) trackByStep.set(tid, tIdx);
          });
        }
      } else if (edge.goto && stepMap.has(edge.goto)) {
        const dstIdx = stepIdxMap.get(edge.goto) ?? -1;
        if (dstIdx > idx) forwardAdj.get(step.id)?.add(edge.goto);
      }
    });
  });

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

  return { stepMap, stepIdxMap, forwardAdj, trackByStep, canReach };
}

export function computeWorkflowStepRanks(validStepsRaw) {
  const validSteps = Array.isArray(validStepsRaw)
    ? validStepsRaw.filter((s) => s && s.id)
    : [];
  const { stepIdxMap, forwardAdj, trackByStep, canReach } = buildForwardAdjacency(validSteps);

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
      forwardAdj.get(s.id)?.forEach((dst) => {
        if ((incomingCount.get(dst) || 0) <= 1 && !trackByStep.has(dst)) {
          trackByStep.set(dst, t);
          changed = true;
        }
      });
    });
  }

  const rankByStep = new Map();
  validSteps.forEach((s) => rankByStep.set(s.id, 0));
  for (let pass = 0; pass < validSteps.length + 2; pass += 1) {
    let updated = false;
    validSteps.forEach((s) => {
      const r = rankByStep.get(s.id) ?? 0;
      forwardAdj.get(s.id)?.forEach((dst) => {
        if ((rankByStep.get(dst) ?? 0) < r + 1) {
          rankByStep.set(dst, r + 1);
          updated = true;
        }
      });
    });
    if (!updated) break;
  }

  const labelByStep = new Map();
  const maxRank = validSteps.length > 0 ? Math.max(0, ...Array.from(rankByStep.values())) : 0;
  for (let r = 0; r <= maxRank; r += 1) {
    const atRank = validSteps
      .filter((s) => (rankByStep.get(s.id) ?? 0) === r)
      .sort((a, b) => {
        const ta = trackByStep.has(a.id) ? trackByStep.get(a.id) : 999;
        const tb = trackByStep.has(b.id) ? trackByStep.get(b.id) : 999;
        if (ta !== tb) return ta - tb;
        return (stepIdxMap.get(a.id) ?? 0) - (stepIdxMap.get(b.id) ?? 0);
      });
    if (atRank.length === 1 && !trackByStep.has(atRank[0].id)) {
      labelByStep.set(atRank[0].id, `${r + 1}`);
    } else {
      atRank.forEach((s, i) => {
        const tIdx = trackByStep.has(s.id) ? trackByStep.get(s.id) : i;
        const letter = String.fromCharCode(65 + (tIdx % 26));
        labelByStep.set(s.id, `${r + 1}${letter}`);
      });
    }
  }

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

  return { rankByStep, trackByStep, labelByStep, getBypassSkippedIds };
}

export function computeDagLayers(steps) {
  const validSteps = getStepEdges(steps).filter((s) => s && s.id);
  if (validSteps.length === 0) return [];
  const stepIdxMap = new Map();
  validSteps.forEach((s, i) => stepIdxMap.set(s.id, i));
  const { rankByStep, trackByStep } = computeWorkflowStepRanks(validSteps);
  const maxRank = Math.max(0, ...Array.from(rankByStep.values()));
  const layers = [];
  for (let r = 0; r <= maxRank; r += 1) {
    const atRank = validSteps
      .filter((s) => (rankByStep.get(s.id) ?? 0) === r)
      .sort((a, b) => {
        const ta = trackByStep.has(a.id) ? trackByStep.get(a.id) : 999;
        const tb = trackByStep.has(b.id) ? trackByStep.get(b.id) : 999;
        if (ta !== tb) return ta - tb;
        return (stepIdxMap.get(a.id) ?? 0) - (stepIdxMap.get(b.id) ?? 0);
      });
    if (atRank.length > 0) layers.push(atRank);
  }
  return layers;
}

export function buildFlowLayout(doc, direction = "TD", options = {}) {
  const isLR = direction === "LR";
  const isYamlMode = options?.viewMode === "yaml";
  const validSteps = Array.isArray(doc?.steps)
    ? doc.steps.filter((s) => Boolean(s && s.id))
    : [];

  const emptyPrimitives = {
    hLines: [],
    vLines: [],
    uLoops: [],
    arrows: [],
    badges: [],
    ports: [],
    pills: [],
  };

  if (validSteps.length === 0) {
    return {
      totalWidth: 360,
      totalHeight: 120,
      nodes: [],
      primitives: emptyPrimitives,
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
      if (edge.onExhausted?.goto && TERMINAL_STATES.has(edge.onExhausted.goto)) {
        usedTerminals.add(edge.onExhausted.goto);
      }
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

  const layers = [{ kind: "start", ids: ["__START__"] }];
  stepLayers.forEach((ids) => layers.push({ kind: "steps", ids }));
  if (usedTerminals.has("END")) layers.push({ kind: "end", ids: ["__END__"] });

  const layerIndexByNode = new Map();
  layers.forEach((layer, lIdx) => layer.ids.forEach((id) => layerIndexByNode.set(id, lIdx)));

  const forwardDirect = [];
  const bypassEdges = [];
  const retryLoops = [];
  const sideTerminalEdges = [];

  validSteps.forEach((step) => {
    const srcLayer = layerIndexByNode.get(step.id) ?? 0;
    getStepEdges(step.transitions?.on_pass).forEach((edge) => {
      if (!edge || (Array.isArray(edge.parallel) && edge.parallel.length >= 2) || !edge.goto) return;
      const targetId = edge.goto === "END" ? "__END__" : edge.goto;
      if (edge.goto === "HUMAN_ESCALATION" || edge.goto === "ABORT") {
        sideTerminalEdges.push({
          srcId: step.id,
          termId: edge.goto,
          kind: "pass",
          label: isYamlMode ? "on_pass" : "Pass",
        });
        return;
      }
      const dstLayer = layerIndexByNode.get(targetId);
      if (typeof dstLayer !== "number") return;
      if (dstLayer > srcLayer) {
        const skippedIds = targetId !== "__END__" ? getBypassSkippedIds(step.id, targetId) : [];
        if (skippedIds.length > 0) {
          const skipNames = skippedIds.map((sid) => (isYamlMode ? sid : stepNameMap.get(sid) || sid)).join(" & ");
          bypassEdges.push({
            srcId: step.id,
            dstId: targetId,
            label: edge.when
              ? `${isYamlMode ? "on_pass" : "Pass"} · ${edge.when}`
              : `${isYamlMode ? "on_pass" : "Pass"} (skip ${skipNames})`,
          });
        } else {
          forwardDirect.push({ srcId: step.id, dstId: targetId, edge });
        }
      } else {
        retryLoops.push({
          srcId: step.id,
          dstId: targetId,
          span: Math.abs(srcLayer - dstLayer),
          label: edge.when ? `${isYamlMode ? "on_pass" : "Pass"} · ${edge.when}` : isYamlMode ? "on_pass" : "Pass",
        });
      }
    });

    getStepEdges(step.transitions?.on_fail).forEach((edge) => {
      if (!edge || !edge.goto) return;
      if (edge.goto === "HUMAN_ESCALATION" || edge.goto === "ABORT") {
        sideTerminalEdges.push({
          srcId: step.id,
          termId: edge.goto,
          kind: "fail",
          label: isYamlMode ? "on_fail" : "Fail",
        });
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

  retryLoops.sort(
    (a, b) => a.span - b.span || (layerIndexByNode.get(a.srcId) ?? 0) - (layerIndexByNode.get(b.srcId) ?? 0),
  );

  const maxTrackCount = trackByStep.size > 0 ? Math.max(...Array.from(trackByStep.values())) + 1 : 1;
  const getNodeSide = (nodeId) => {
    if (maxTrackCount >= 2 && trackByStep.has(nodeId)) {
      const t = trackByStep.get(nodeId);
      const mid = (maxTrackCount - 1) / 2;
      return t < mid ? "near" : t > mid ? "far" : "center";
    }
    const lIdx = layerIndexByNode.get(nodeId);
    const ids = typeof lIdx === "number" ? layers[lIdx]?.ids || [] : [];
    if (ids.length <= 1) return "center";
    const j = ids.indexOf(nodeId);
    const mid = (ids.length - 1) / 2;
    return j < mid ? "near" : j > mid ? "far" : "center";
  };

  const nearSideKey = isLR ? "top" : "left";
  const farSideKey = isLR ? "bottom" : "right";

  bypassEdges.forEach((b) => {
    const s = getNodeSide(b.srcId);
    b.side = !isLR ? (s === "far" ? "right" : "left") : s === "near" ? "top" : "bottom";
  });
  retryLoops.forEach((loop) => {
    const s = getNodeSide(loop.srcId);
    const d = getNodeSide(loop.dstId);
    if (!isLR) loop.side = s === "near" ? "left" : s === "far" ? "right" : d === "near" ? "left" : "right";
    else loop.side = s === "near" ? "top" : s === "far" ? "bottom" : d === "far" ? "bottom" : "top";
  });
  sideTerminalEdges.forEach((se) => {
    const s = getNodeSide(se.srcId);
    se.side = !isLR ? (s === "near" ? "left" : "right") : s === "near" ? "top" : "bottom";
  });

  const PILL_W = 168;
  const PILL_H = 38;
  const SIBLING_GAP = 44;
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

  const termKinds = ["HUMAN_ESCALATION", "ABORT"];
  const nearSideTerminals = termKinds.filter((t) =>
    sideTerminalEdges.some((e) => e.termId === t && e.side === nearSideKey),
  );
  const farSideTerminals = termKinds.filter((t) =>
    sideTerminalEdges.some((e) => e.termId === t && e.side === farSideKey),
  );

  const nearLaneCount = nearLoops.length + nearBypasses.length;
  const farLaneCount = farLoops.length + farBypasses.length;

  const nearLaneSpace = nearLaneCount > 0 ? nearLaneCount * SIDE_LANE_STEP + 68 : 28;
  const farLaneSpace = farLaneCount > 0 ? farLaneCount * SIDE_LANE_STEP + 68 : 28;
  const nearTermSpace = nearSideTerminals.length > 0 ? (isLR ? 90 : 200) : 0;
  const farTermSpace = farSideTerminals.length > 0 ? (isLR ? 90 : 200) : 0;

  const CENTER = nearTermSpace + nearLaneSpace + mainBreadth / 2 + 24;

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
      if (typeof srcL === "number") layersWithCondFork.add(srcL);
      forwardDirect.splice(i, 1);
    }
  }

  const nodes = new Map();
  let cursor = 36;
  layers.forEach((layer, lIdx) => {
    const isPill = layer.kind === "start" || layer.kind === "end";
    const w = isPill ? PILL_W : CARD_W;
    const h = isPill ? PILL_H : CARD_H;
    const count = layer.ids.length;
    const useTracks = !isPill && maxTrackCount >= 2 && layer.ids.every((id) => trackByStep.has(id));
    const slotCount = useTracks ? maxTrackCount : count;
    const totalSpan = isLR
      ? slotCount * h + (slotCount - 1) * SIBLING_GAP
      : slotCount * w + (slotCount - 1) * SIBLING_GAP;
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
        const x = sideKey === "left" ? 24 : CENTER + mainBreadth / 2 + farLaneSpace + 18;
        const cy = Math.max(60, Math.min(mainAxisEnd - 60, avgMain + tIdx * 54));
        nodes.set(nodeKey, {
          id: nodeKey,
          kind: "side_term",
          termId: tid,
          x,
          y: cy - PILL_H / 2,
          w: PILL_W,
          h: PILL_H,
          cx: x + PILL_W / 2,
          cy,
        });
      } else {
        const y = sideKey === "top" ? 24 : CENTER + mainBreadth / 2 + farLaneSpace + 18;
        const cx = Math.max(90, Math.min(mainAxisEnd - 90, avgMain + tIdx * 190));
        nodes.set(nodeKey, {
          id: nodeKey,
          kind: "side_term",
          termId: tid,
          x: cx - PILL_W / 2,
          y,
          w: PILL_W,
          h: PILL_H,
          cx,
          cy: y + PILL_H / 2,
        });
      }
    });
  };
  placeSideTerms(nearSideTerminals, nearSideKey);
  placeSideTerms(farSideTerminals, farSideKey);

  const totalWidth = isLR
    ? Math.ceil(mainAxisEnd)
    : Math.ceil(CENTER + mainBreadth / 2 + farLaneSpace + farTermSpace + 44);
  const totalHeight = isLR
    ? Math.ceil(CENTER + mainBreadth / 2 + farLaneSpace + farTermSpace + 44)
    : Math.ceil(mainAxisEnd);

  const primitives = {
    hLines: [],
    vLines: [],
    uLoops: [],
    arrows: [],
    badges: [],
    ports: [],
    pills: [],
  };

  const addH = (x1, x2, y, tone, dashed = true) => {
    const x = Math.round(Math.min(x1, x2));
    const w = Math.max(2, Math.round(Math.abs(x2 - x1)));
    primitives.hLines.push({ x, y: Math.round(y), w, tone, dashed });
  };

  const addV = (x, y1, y2, tone, dashed = true) => {
    const y = Math.round(Math.min(y1, y2));
    const h = Math.max(2, Math.round(Math.abs(y2 - y1)));
    primitives.vLines.push({ x: Math.round(x), y, h, tone, dashed });
  };

  const addULoop = (x, y, w, h, side, tone) => {
    primitives.uLoops.push({
      x: Math.round(x),
      y: Math.round(y),
      w: Math.max(8, Math.round(w)),
      h: Math.max(8, Math.round(h)),
      side,
      tone,
    });
  };

  const placedBadges = [];
  const nodeRects = Array.from(nodes.values()).map((n) => ({
    x1: n.x - 2,
    y1: n.y - 2,
    x2: n.x + n.w + 2,
    y2: n.y + n.h + 2,
  }));

  const addBadge = (cx, cy, text, tone, nudgeAxis = "y") => {
    const clean = String(text || "").trim();
    if (!clean) return;
    const display = clean.length > 34 ? `${clean.slice(0, 32)}…` : clean;
    const approxW = Math.min(230, Math.max(54, display.length * 6.8 + 18));
    const bh = 21;
    let bx = cx;
    let by = cy;
    const overlaps = (x, y) =>
      placedBadges.some(
        (b) =>
          x - approxW / 2 - 4 < b.x2 &&
          x + approxW / 2 + 4 > b.x1 &&
          y - bh / 2 - 4 < b.y2 &&
          y + bh / 2 + 4 > b.y1,
      ) ||
      nodeRects.some(
        (nr) =>
          x - approxW / 2 - 2 < nr.x2 &&
          x + approxW / 2 + 2 > nr.x1 &&
          y - bh / 2 - 2 < nr.y2 &&
          y + bh / 2 + 2 > nr.y1,
      );

    if (overlaps(bx, by)) {
      for (let stepN = 1; stepN <= 10; stepN += 1) {
        const delta = stepN * 24;
        if (nudgeAxis === "y") {
          if (!overlaps(bx, cy + delta)) {
            by = cy + delta;
            break;
          }
          if (!overlaps(bx, cy - delta)) {
            by = cy - delta;
            break;
          }
        } else {
          if (!overlaps(cx + delta, by)) {
            bx = cx + delta;
            break;
          }
          if (!overlaps(cx - delta, by)) {
            bx = cx - delta;
            break;
          }
        }
      }
    }
    placedBadges.push({
      x1: bx - approxW / 2,
      y1: by - bh / 2,
      x2: bx + approxW / 2,
      y2: by + bh / 2,
    });
    primitives.badges.push({
      cx: Math.round(bx),
      cy: Math.round(by),
      w: Math.round(approxW),
      text: display,
      tone,
    });
  };

  const addPortBadge = (cx, cy, glyph = "T") => {
    primitives.ports.push({ cx: Math.round(cx), cy: Math.round(cy), glyph });
  };

  const addArrowHead = (x, y, dir, tone) => {
    primitives.arrows.push({ x: Math.round(x), y: Math.round(y), dir, tone });
  };

  // 1. Start -> Step 1
  const startNode = nodes.get("__START__");
  const firstLayerIds = layers[1]?.ids || [];
  if (startNode && firstLayerIds.length === 1) {
    const dst = nodes.get(firstLayerIds[0]);
    if (dst) {
      if (!isLR) {
        addV(startNode.cx, startNode.y + startNode.h, dst.y - 6, "neutral", true);
        addArrowHead(dst.cx, dst.y - 1, "down", "neutral");
        addPortBadge(startNode.cx, (startNode.y + startNode.h + dst.y) / 2, "T");
      } else {
        addH(startNode.x + startNode.w, dst.x - 6, startNode.cy, "neutral", true);
        addArrowHead(dst.x - 1, dst.cy, "right", "neutral");
        addPortBadge((startNode.x + startNode.w + dst.x) / 2, startNode.cy, "T");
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
      addV(src.cx, y1, midY, "pass", true);
      addH(minX, maxX, midY, "pass", true);
      addBadge(
        src.cx,
        y1 + (midY - y1) * 0.48,
        hasCond ? "Default: both (parallel)" : "∥ Parallel",
        "pass",
      );
      dstNodes.forEach((dn) => {
        addV(dn.cx, midY, dn.y - 6, "pass", true);
        addArrowHead(dn.cx, dn.y - 1, "down", "pass");
        const condEdge = forkCondByPair.get(`${srcId}->${dn.id}`);
        if (condEdge?.when) {
          addBadge(dn.cx, midY + (dn.y - midY) * 0.44, `or: ${condEdge.when}`, "skip");
        }
      });
    } else {
      const x1 = src.x + src.w;
      const x2 = Math.min(...dstNodes.map((n) => n.x)) - 2;
      const midX = hasCond ? x1 + 48 : x1 + (x2 - x1) * 0.5;
      const minY = Math.min(...dstNodes.map((n) => n.cy));
      const maxY = Math.max(...dstNodes.map((n) => n.cy));
      addH(x1, midX, src.cy, "pass", true);
      addV(midX, minY, maxY, "pass", true);
      addBadge(
        x1 + (midX - x1) * 0.48,
        src.cy - 14,
        hasCond ? "Default: both (parallel)" : "∥ Parallel",
        "pass",
      );
      dstNodes.forEach((dn) => {
        addH(midX, dn.x - 6, dn.cy, "pass", true);
        addArrowHead(dn.x - 1, dn.cy, "right", "pass");
        const condEdge = forkCondByPair.get(`${srcId}->${dn.id}`);
        if (condEdge?.when) {
          addBadge(midX + (dn.x - midX) * 0.5, dn.cy - 14, `or: ${condEdge.when}`, "skip", "x");
        }
      });
    }
  });

  // 3. Direct forward pass edges (1-to-1 OR Join bus)
  const incomingDirectByDst = new Map();
  forwardDirect.forEach((item) => {
    const existing = incomingDirectByDst.get(item.dstId);
    if (existing) existing.push(item);
    else incomingDirectByDst.set(item.dstId, [item]);
  });

  incomingDirectByDst.forEach((items, dstId) => {
    const dst = nodes.get(dstId);
    if (!dst) return;
    if (items.length === 1) {
      const src = nodes.get(items[0].srcId);
      if (!src) return;
      const whenExpr = items[0].edge?.when;
      if (!isLR) {
        const y1 = src.y + src.h;
        const y2 = dst.y - 6;
        const midY = (y1 + y2) / 2;
        if (Math.abs(src.cx - dst.cx) < 1) {
          addV(src.cx, y1, y2, "pass", true);
        } else {
          addV(src.cx, y1, midY, "pass", true);
          addH(src.cx, dst.cx, midY, "pass", true);
          addV(dst.cx, midY, y2, "pass", true);
        }
        addArrowHead(dst.cx, dst.y - 1, "down", "pass");
        if (whenExpr) {
          addBadge((src.cx + dst.cx) / 2, midY - 4, whenExpr, "pass");
        } else {
          addPortBadge((src.cx + dst.cx) / 2, midY - 4, "T");
        }
      } else {
        const x1 = src.x + src.w;
        const x2 = dst.x - 6;
        const midX = (x1 + x2) / 2;
        if (Math.abs(src.cy - dst.cy) < 1) {
          addH(x1, x2, src.cy, "pass", true);
        } else {
          addH(x1, midX, src.cy, "pass", true);
          addV(midX, src.cy, dst.cy, "pass", true);
          addH(midX, x2, dst.cy, "pass", true);
        }
        addArrowHead(dst.x - 1, dst.cy, "right", "pass");
        if (whenExpr) {
          addBadge(midX, (src.cy + dst.cy) / 2, whenExpr, "pass");
        } else {
          addPortBadge(midX, (src.cy + dst.cy) / 2, "T");
        }
      }
    } else {
      const srcNodes = items.map((it) => nodes.get(it.srcId)).filter(Boolean);
      if (srcNodes.length === 0) return;
      const dstStep = stepMap.get(dstId);
      const joinTxt = dstStep?.trigger?.join === "any" ? "Join (any)" : "Join (all)";
      if (!isLR) {
        const y1 = Math.max(...srcNodes.map((n) => n.y + n.h));
        const y2 = dst.y - 6;
        const midY = y1 + (y2 - y1) * 0.42;
        const minX = Math.min(...srcNodes.map((n) => n.cx));
        const maxX = Math.max(...srcNodes.map((n) => n.cx));
        srcNodes.forEach((sn) => addV(sn.cx, sn.y + sn.h, midY, "pass", true));
        addH(minX, maxX, midY, "pass", true);
        addV(dst.cx, midY, y2, "pass", true);
        addArrowHead(dst.cx, dst.y - 1, "down", "pass");
        addBadge(dst.cx, midY + (y2 - midY) * 0.42, joinTxt, "pass");
      } else {
        const x1 = Math.max(...srcNodes.map((n) => n.x + n.w));
        const x2 = dst.x - 6;
        const midX = x1 + (x2 - x1) * 0.42;
        const minY = Math.min(...srcNodes.map((n) => n.cy));
        const maxY = Math.max(...srcNodes.map((n) => n.cy));
        srcNodes.forEach((sn) => addH(sn.x + sn.w, midX, sn.cy, "pass", true));
        addV(midX, minY, maxY, "pass", true);
        addH(midX, x2, dst.cy, "pass", true);
        addArrowHead(dst.x - 1, dst.cy, "right", "pass");
        addBadge(midX + (x2 - midX) * 0.5, dst.cy - 14, joinTxt, "pass");
      }
    }
  });

  const emitSideLoop = (side, laneCoord, p1Edge, p1Main, p2Edge, p2Main, tone) => {
    if (side === "left") {
      const innerX = Math.min(p1Edge, p2Edge);
      addULoop(laneCoord, Math.min(p1Main, p2Main), innerX - laneCoord, Math.abs(p2Main - p1Main), "left", tone);
      if (p1Edge > innerX + 1) addH(innerX, p1Edge, p1Main, tone, true);
      if (p2Edge > innerX + 1) addH(innerX, p2Edge, p2Main, tone, true);
    } else if (side === "right") {
      const innerX = Math.max(p1Edge, p2Edge);
      addULoop(innerX, Math.min(p1Main, p2Main), laneCoord - innerX, Math.abs(p2Main - p1Main), "right", tone);
      if (p1Edge < innerX - 1) addH(p1Edge, innerX, p1Main, tone, true);
      if (p2Edge < innerX - 1) addH(p2Edge, innerX, p2Main, tone, true);
    } else if (side === "top") {
      const innerY = Math.min(p1Edge, p2Edge);
      addULoop(Math.min(p1Main, p2Main), laneCoord, Math.abs(p2Main - p1Main), innerY - laneCoord, "top", tone);
      if (p1Edge > innerY + 1) addV(p1Main, innerY, p1Edge, tone, true);
      if (p2Edge > innerY + 1) addV(p2Main, innerY, p2Edge, tone, true);
    } else {
      const innerY = Math.max(p1Edge, p2Edge);
      addULoop(Math.min(p1Main, p2Main), innerY, Math.abs(p2Main - p1Main), laneCoord - innerY, "bottom", tone);
      if (p1Edge < innerY - 1) addV(p1Main, p1Edge, innerY, tone, true);
      if (p2Edge < innerY - 1) addV(p2Main, p2Edge, innerY, tone, true);
    }
  };

  // 4. Bypass / Skip edges
  let nearLaneIdx = 0;
  let farLaneIdx = 0;
  bypassEdges.forEach((b) => {
    const src = nodes.get(b.srcId);
    const dst = nodes.get(b.dstId);
    if (!src || !dst) return;
    const isNear = b.side === nearSideKey;
    const lIdx = isNear ? nearLaneIdx++ : farLaneIdx++;
    if (!isLR) {
      if (isNear) {
        const laneX = CENTER - mainBreadth / 2 - 38 - lIdx * SIDE_LANE_STEP;
        emitSideLoop("left", laneX, src.x, src.cy, dst.x - 6, dst.cy, "skip");
        addArrowHead(dst.x - 1, dst.cy, "right", "skip");
        addBadge(laneX, (src.cy + dst.cy) / 2, b.label, "skip");
      } else {
        const laneX = CENTER + mainBreadth / 2 + 38 + lIdx * SIDE_LANE_STEP;
        emitSideLoop("right", laneX, src.x + src.w, src.cy, dst.x + dst.w + 6, dst.cy, "skip");
        addArrowHead(dst.x + dst.w + 1, dst.cy, "left", "skip");
        addBadge(laneX, (src.cy + dst.cy) / 2, b.label, "skip");
      }
    } else {
      if (isNear) {
        const laneY = CENTER - mainBreadth / 2 - 38 - lIdx * SIDE_LANE_STEP;
        emitSideLoop("top", laneY, src.y, src.cx, dst.y - 6, dst.cx, "skip");
        addArrowHead(dst.cx, dst.y - 1, "down", "skip");
        addBadge((src.cx + dst.cx) / 2, laneY, b.label, "skip", "x");
      } else {
        const laneY = CENTER + mainBreadth / 2 + 38 + lIdx * SIDE_LANE_STEP;
        emitSideLoop("bottom", laneY, src.y + src.h, src.cx, dst.y + dst.h + 6, dst.cx, "skip");
        addArrowHead(dst.cx, dst.y + dst.h + 1, "up", "skip");
        addBadge((src.cx + dst.cx) / 2, laneY, b.label, "skip", "x");
      }
    }
  });

  // 5. Retry Loop edges
  retryLoops.forEach((loop) => {
    const src = nodes.get(loop.srcId);
    const dst = nodes.get(loop.dstId);
    if (!src || !dst) return;
    const isNear = loop.side === nearSideKey;
    const lIdx = isNear ? nearLaneIdx++ : farLaneIdx++;
    const isSelf = loop.srcId === loop.dstId;
    if (!isLR) {
      if (isNear) {
        const laneX = CENTER - mainBreadth / 2 - 38 - lIdx * SIDE_LANE_STEP;
        const sy = isSelf ? src.y + src.h * 0.72 : src.cy + 8;
        const ey = isSelf ? dst.y + dst.h * 0.28 : dst.cy - 8;
        emitSideLoop("left", laneX, src.x, sy, dst.x - 6, ey, "fail");
        addArrowHead(dst.x - 1, ey, "right", "fail");
        addBadge(laneX, (sy + ey) / 2, loop.label, "fail");
      } else {
        const laneX = CENTER + mainBreadth / 2 + 38 + lIdx * SIDE_LANE_STEP;
        const sy = isSelf ? src.y + src.h * 0.72 : src.cy + 8;
        const ey = isSelf ? dst.y + dst.h * 0.28 : dst.cy - 8;
        emitSideLoop("right", laneX, src.x + src.w, sy, dst.x + dst.w + 6, ey, "fail");
        addArrowHead(dst.x + dst.w + 1, ey, "left", "fail");
        addBadge(laneX, (sy + ey) / 2, loop.label, "fail");
      }
    } else {
      if (isNear) {
        const laneY = CENTER - mainBreadth / 2 - 38 - lIdx * SIDE_LANE_STEP;
        const sx = isSelf ? src.x + src.w * 0.72 : src.cx + 8;
        const ex = isSelf ? dst.x + dst.w * 0.28 : dst.cx - 8;
        emitSideLoop("top", laneY, src.y, sx, dst.y - 6, ex, "fail");
        addArrowHead(ex, dst.y - 1, "down", "fail");
        addBadge((sx + ex) / 2, laneY, loop.label, "fail", "x");
      } else {
        const laneY = CENTER + mainBreadth / 2 + 38 + lIdx * SIDE_LANE_STEP;
        const sx = isSelf ? src.x + src.w * 0.72 : src.cx + 8;
        const ex = isSelf ? dst.x + dst.w * 0.28 : dst.cx - 8;
        emitSideLoop("bottom", laneY, src.y + src.h, sx, dst.y + dst.h + 6, ex, "fail");
        addArrowHead(ex, dst.y + dst.h + 1, "up", "fail");
        addBadge((sx + ex) / 2, laneY, loop.label, "fail", "x");
      }
    }
  });

  // 6. Side terminal connectors
  sideTerminalEdges.forEach((se) => {
    const src = nodes.get(se.srcId);
    const dst = nodes.get(`__TERM_${se.side}_${se.termId}__`);
    if (!src || !dst) return;
    const isAbort = se.termId === "ABORT";
    const tone = isAbort ? "fail" : "warn";
    const isNear = se.side === nearSideKey;
    if (!isLR) {
      const sx = isNear ? src.x : src.x + src.w;
      const ex = isNear ? dst.x + dst.w + 6 : dst.x - 6;
      const midX = isNear ? ex + 16 : ex - 16;
      addH(sx, midX, src.cy, tone, true);
      addV(midX, src.cy, dst.cy, tone, true);
      addH(midX, ex, dst.cy, tone, true);
      addArrowHead(isNear ? dst.x + dst.w + 1 : dst.x - 1, dst.cy, isNear ? "left" : "right", tone);
    } else {
      const sy = isNear ? src.y : src.y + src.h;
      const ey = isNear ? dst.y + dst.h + 6 : dst.y - 6;
      const midY = isNear ? ey + 16 : ey - 16;
      addV(src.cx, sy, midY, tone, true);
      addH(src.cx, dst.cx, midY, tone, true);
      addV(dst.cx, midY, ey, tone, true);
      addArrowHead(dst.cx, isNear ? dst.y + dst.h + 1 : dst.y - 1, isNear ? "up" : "down", tone);
    }
  });

  // 7. Start, End, and Side Terminal pills
  nodes.forEach((n) => {
    if (n.kind === "start") {
      const trig = validSteps[0]?.trigger?.type || "manual";
      const txt = isYamlMode
        ? `trigger: ${trig}`
        : trig === "webhook"
          ? "Webhook trigger"
          : trig === "schedule"
            ? "Scheduled trigger"
            : "Start manually";
      primitives.pills.push({
        x: Math.round(n.x),
        y: Math.round(n.y),
        w: Math.round(n.w),
        h: Math.round(n.h),
        text: txt,
        kind: "start",
        tone: "neutral",
      });
    } else if (n.kind === "end") {
      primitives.pills.push({
        x: Math.round(n.x),
        y: Math.round(n.y),
        w: Math.round(n.w),
        h: Math.round(n.h),
        text: isYamlMode ? "END" : "Complete Workflow",
        kind: "end",
        tone: "pass",
      });
    } else if (n.kind === "side_term") {
      const isAbort = n.termId === "ABORT";
      const label = isYamlMode
        ? n.termId
        : isAbort
          ? "Abort Workflow"
          : "Escalate to Human";
      primitives.pills.push({
        x: Math.round(n.x),
        y: Math.round(n.y),
        w: Math.round(n.w),
        h: Math.round(n.h),
        text: `⚠ ${label}`,
        kind: isAbort ? "abort" : "escalation",
        tone: isAbort ? "fail" : "warn",
      });
    }
  });

  const stepNodes = [];
  nodes.forEach((n) => {
    if (n.kind === "steps") {
      stepNodes.push({
        id: n.id,
        x: Math.round(n.x),
        y: Math.round(n.y),
        w: Math.round(n.w),
        h: Math.round(n.h),
      });
    }
  });

  return { totalWidth, totalHeight, nodes: stepNodes, primitives };
}

export const RUNNING_BORDER_ANIM = {
  periodMs: 1800,
  tickMs: 60,
  accent: "#38bdf8",
  highlight: "#f8fafc",
  primary: "#3b82f6",
  blocked: "#f59e0b",
};

export const CANVAS_ZOOM_BOUNDS = {
  min: 0.5,
  max: 1.6,
  step: 0.15,
  defaultZoom: 1.0,
};

/**
 * Canonical step card action button label & state across Web, Herdr, and Paseo.
 */
export function stepCardRunActionMeta(status) {
  switch (status) {
    case "running":
      return { label: "Running…", kind: "running", clickable: false };
    case "blocked":
      return { label: "⚠ Input · Waiting", kind: "blocked", clickable: false };
    case "passed":
      return { label: "✓ Passed · Re-run ▷", kind: "passed", clickable: true };
    case "failed":
      return { label: "✕ Failed · Retry ▷", kind: "failed", clickable: true };
    default:
      return { label: "Run step ▷", kind: "idle", clickable: true };
  }
}
