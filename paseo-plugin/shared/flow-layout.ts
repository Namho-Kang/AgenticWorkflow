import type { FailEdge, PassEdge, WorkflowDoc, WorkflowStep } from "./contracts";

export type FlowDirection = "TD" | "LR";
export type FlowTone = "neutral" | "pass" | "fail" | "skip" | "warn";
export type FlowSide = "left" | "right" | "top" | "bottom";
export type FlowArrowDir = "up" | "down" | "left" | "right";
export type FlowPillKind = "start" | "end" | "abort" | "escalation";

export interface FlowStepNode {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface FlowHLine {
  x: number;
  y: number;
  w: number;
  color: string;
  tone: FlowTone;
  dashed: boolean;
}

export interface FlowVLine {
  x: number;
  y: number;
  h: number;
  color: string;
  tone: FlowTone;
  dashed: boolean;
}

export interface FlowULoop {
  x: number;
  y: number;
  w: number;
  h: number;
  side: FlowSide;
  color: string;
  tone: FlowTone;
}

export interface FlowArrow {
  x: number;
  y: number;
  dir: FlowArrowDir;
  color: string;
  tone: FlowTone;
}

export interface FlowBadge {
  cx: number;
  cy: number;
  w: number;
  text: string;
  borderColor: string;
  textColor: string;
  tone: FlowTone;
}

export interface FlowPort {
  cx: number;
  cy: number;
  glyph: string;
}

export interface FlowPill {
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  kind: FlowPillKind;
  bg: string;
  borderColor: string;
  textColor: string;
  tone: FlowTone;
}

export interface FlowPrimitives {
  hLines: FlowHLine[];
  vLines: FlowVLine[];
  uLoops: FlowULoop[];
  arrows: FlowArrow[];
  badges: FlowBadge[];
  ports: FlowPort[];
  pills: FlowPill[];
}

export interface FlowLayout {
  totalWidth: number;
  totalHeight: number;
  nodes: FlowStepNode[];
  primitives: FlowPrimitives;
}

const TERMINAL_STATES = new Set(["END", "ABORT", "HUMAN_ESCALATION"]);

function getStepEdges<T>(val: T | T[] | undefined | null): T[] {
  if (!val) return [];
  return Array.isArray(val) ? val.filter((e): e is T => Boolean(e)) : [val];
}

function humanizeIdentifier(id: string | undefined): string {
  return String(id || "")
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

function buildForwardAdjacency(validSteps: WorkflowStep[]) {
  const stepMap = new Map<string, WorkflowStep>();
  const stepIdxMap = new Map<string, number>();
  validSteps.forEach((s, i) => {
    stepMap.set(s.id, s);
    stepIdxMap.set(s.id, i);
  });

  const forwardAdj = new Map<string, Set<string>>();
  const trackByStep = new Map<string, number>();
  validSteps.forEach((s) => forwardAdj.set(s.id, new Set()));

  validSteps.forEach((step, idx) => {
    getStepEdges<PassEdge>(step.transitions?.on_pass).forEach((edge) => {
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

  const canReach = (
    start: string,
    target: string,
    blockedEdge: readonly [string, string] | null = null,
  ): boolean => {
    const visited = new Set<string>([start]);
    const queue: string[] = [start];
    while (queue.length > 0) {
      const cur = queue.shift()!;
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

/**
 * True transitive-path bypass detection (eliminates false skip arrows across parallel tracks).
 * Returns true when `dstId` is reachable from `srcId` via at least one intermediate step
 * without taking the direct `(srcId -> dstId)` edge.
 */
export function isTrueBypass(
  steps: WorkflowStep[] | undefined | null,
  srcId: string,
  dstId: string,
): boolean {
  const validSteps = Array.isArray(steps) ? steps.filter((s): s is WorkflowStep => Boolean(s && s.id)) : [];
  if (validSteps.length === 0 || !srcId || !dstId || srcId === dstId) return false;

  const { canReach } = buildForwardAdjacency(validSteps);
  if (!canReach(srcId, dstId, [srcId, dstId])) return false;

  return validSteps.some(
    (mid) =>
      mid.id !== srcId &&
      mid.id !== dstId &&
      canReach(srcId, mid.id, [srcId, dstId]) &&
      canReach(mid.id, dstId, [srcId, dstId]),
  );
}

function computeWorkflowStepRanks(validSteps: WorkflowStep[]) {
  const { forwardAdj, trackByStep, canReach } = buildForwardAdjacency(validSteps);

  // Propagate parallel track index downstream until a multi-track Join step
  const incomingCount = new Map<string, number>();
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
      const t = trackByStep.get(s.id)!;
      forwardAdj.get(s.id)?.forEach((dst) => {
        if ((incomingCount.get(dst) || 0) <= 1 && !trackByStep.has(dst)) {
          trackByStep.set(dst, t);
          changed = true;
        }
      });
    });
  }

  // Longest-path DAG ranking
  const rankByStep = new Map<string, number>();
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

  const getBypassSkippedIds = (srcId: string, dstId: string): string[] => {
    if (!canReach(srcId, dstId, [srcId, dstId])) return [];
    const skipped: string[] = [];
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

interface InternalNode {
  id: string;
  kind: "start" | "steps" | "end" | "side_term";
  termId?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  cx: number;
  cy: number;
}

interface InternalLayer {
  kind: "start" | "steps" | "end";
  ids: string[];
}

interface ForwardDirectEdge {
  srcId: string;
  dstId: string;
  edge: PassEdge;
}

interface BypassEdge {
  srcId: string;
  dstId: string;
  label: string;
  side?: FlowSide;
}

interface RetryLoopEdge {
  srcId: string;
  dstId: string;
  span: number;
  label: string;
  side?: FlowSide;
}

interface SideTerminalEdge {
  srcId: string;
  termId: "HUMAN_ESCALATION" | "ABORT";
  kind: "pass" | "fail";
  label: string;
  side?: FlowSide;
}

interface ParallelForkInfo {
  srcId: string;
  targets: string[];
  edge: PassEdge;
}

/**
 * Exact 1:1 Flow Layout Geometry Generator (mirrors Web Studio & Herdr Canvas).
 * Returns positioned step cards and native drawing primitives for React Native rendering.
 */
export function buildFlowLayout(
  doc: Pick<WorkflowDoc, "steps"> | null | undefined,
  direction: FlowDirection = "TD",
): FlowLayout {
  const isLR = direction === "LR";
  const validSteps = Array.isArray(doc?.steps)
    ? doc.steps.filter((s): s is WorkflowStep => Boolean(s && s.id))
    : [];

  const emptyPrimitives: FlowPrimitives = {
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

  const stepMap = new Map<string, WorkflowStep>();
  const stepIdxMap = new Map<string, number>();
  const stepNameMap = new Map<string, string>();
  validSteps.forEach((s, i) => {
    stepMap.set(s.id, s);
    stepIdxMap.set(s.id, i);
    stepNameMap.set(s.id, s.name || humanizeIdentifier(s.id));
  });

  const usedTerminals = new Set<string>();
  const parallelForks: ParallelForkInfo[] = [];
  validSteps.forEach((step) => {
    getStepEdges<PassEdge>(step.transitions?.on_pass).forEach((edge) => {
      if (!edge) return;
      if (Array.isArray(edge.parallel) && edge.parallel.length >= 2) {
        const group = edge.parallel.filter((id) => stepMap.has(id));
        if (group.length >= 2) parallelForks.push({ srcId: step.id, targets: group, edge });
      }
      if (edge.goto && TERMINAL_STATES.has(edge.goto)) usedTerminals.add(edge.goto);
    });
    getStepEdges<FailEdge>(step.transitions?.on_fail).forEach((edge) => {
      if (!edge) return;
      if (edge.goto && TERMINAL_STATES.has(edge.goto)) usedTerminals.add(edge.goto);
      if (edge.onExhausted?.goto && TERMINAL_STATES.has(edge.onExhausted.goto)) {
        usedTerminals.add(edge.onExhausted.goto);
      }
    });
  });

  const { rankByStep, trackByStep, getBypassSkippedIds } = computeWorkflowStepRanks(validSteps);
  const maxRank = Math.max(0, ...Array.from(rankByStep.values()));
  const stepLayers: string[][] = [];
  for (let r = 0; r <= maxRank; r += 1) {
    const ids = validSteps
      .filter((s) => (rankByStep.get(s.id) ?? 0) === r)
      .map((s) => s.id)
      .sort((a, b) => {
        const ta = trackByStep.has(a) ? trackByStep.get(a)! : 999;
        const tb = trackByStep.has(b) ? trackByStep.get(b)! : 999;
        if (ta !== tb) return ta - tb;
        return (stepIdxMap.get(a) ?? 0) - (stepIdxMap.get(b) ?? 0);
      });
    if (ids.length > 0) stepLayers.push(ids);
  }

  const layers: InternalLayer[] = [{ kind: "start", ids: ["__START__"] }];
  stepLayers.forEach((ids) => layers.push({ kind: "steps", ids }));
  if (usedTerminals.has("END")) layers.push({ kind: "end", ids: ["__END__"] });

  const layerIndexByNode = new Map<string, number>();
  layers.forEach((layer, lIdx) => layer.ids.forEach((id) => layerIndexByNode.set(id, lIdx)));

  const forwardDirect: ForwardDirectEdge[] = [];
  const bypassEdges: BypassEdge[] = [];
  const retryLoops: RetryLoopEdge[] = [];
  const sideTerminalEdges: SideTerminalEdge[] = [];

  validSteps.forEach((step) => {
    const srcLayer = layerIndexByNode.get(step.id) ?? 0;
    getStepEdges<PassEdge>(step.transitions?.on_pass).forEach((edge) => {
      if (!edge || (Array.isArray(edge.parallel) && edge.parallel.length >= 2) || !edge.goto) return;
      const targetId = edge.goto === "END" ? "__END__" : edge.goto;
      if (edge.goto === "HUMAN_ESCALATION" || edge.goto === "ABORT") {
        sideTerminalEdges.push({ srcId: step.id, termId: edge.goto, kind: "pass", label: "Pass" });
        return;
      }
      const dstLayer = layerIndexByNode.get(targetId);
      if (typeof dstLayer !== "number") return;
      if (dstLayer > srcLayer) {
        const skippedIds = targetId !== "__END__" ? getBypassSkippedIds(step.id, targetId) : [];
        if (skippedIds.length > 0) {
          const skipNames = skippedIds.map((sid) => stepNameMap.get(sid) || sid).join(" & ");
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
          label: edge.when ? `Pass · ${edge.when}` : "Pass",
        });
      }
    });

    getStepEdges<FailEdge>(step.transitions?.on_fail).forEach((edge) => {
      if (!edge || !edge.goto) return;
      if (edge.goto === "HUMAN_ESCALATION" || edge.goto === "ABORT") {
        sideTerminalEdges.push({ srcId: step.id, termId: edge.goto, kind: "fail", label: "Fail" });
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
  const getNodeSide = (nodeId: string): "near" | "far" | "center" => {
    if (maxTrackCount >= 2 && trackByStep.has(nodeId)) {
      const t = trackByStep.get(nodeId)!;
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

  const nearSideKey: FlowSide = isLR ? "top" : "left";
  const farSideKey: FlowSide = isLR ? "bottom" : "right";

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

  // Geometric metrics matching Web Studio and Herdr Canvas
  const CARD_W = 264;
  const CARD_H = 152;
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

  const termKinds: Array<"HUMAN_ESCALATION" | "ABORT"> = ["HUMAN_ESCALATION", "ABORT"];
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

  // Absorb conditional branches targeting a parallel fork's siblings onto the fork drops
  const forkCondByPair = new Map<string, PassEdge>();
  const forkPairSet = new Set<string>();
  const layersWithCondFork = new Set<number>();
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

  const nodes = new Map<string, InternalNode>();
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
      const slotIdx = useTracks ? trackByStep.get(id)! : j;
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
  const placeSideTerms = (termList: Array<"HUMAN_ESCALATION" | "ABORT">, sideKey: FlowSide) => {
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

  const C = {
    cardBg: "#16181d",
    pillBg: "#1d2027",
    ink: "#f3f4f6",
    pass: "#5b6678",
    passText: "#d1d7e2",
    fail: "#f87171",
    failText: "#fca5a5",
    skip: "#38bdf8",
    skipText: "#7dd3fc",
    warn: "#fbbf24",
    warnText: "#fcd34d",
    neutral: "#5b6678",
  };

  const primitives: FlowPrimitives = {
    hLines: [],
    vLines: [],
    uLoops: [],
    arrows: [],
    badges: [],
    ports: [],
    pills: [],
  };

  const addH = (x1: number, x2: number, y: number, color: string, tone: FlowTone, dashed = true) => {
    const x = Math.round(Math.min(x1, x2));
    const w = Math.max(2, Math.round(Math.abs(x2 - x1)));
    primitives.hLines.push({ x, y: Math.round(y), w, color, tone, dashed });
  };

  const addV = (x: number, y1: number, y2: number, color: string, tone: FlowTone, dashed = true) => {
    const y = Math.round(Math.min(y1, y2));
    const h = Math.max(2, Math.round(Math.abs(y2 - y1)));
    primitives.vLines.push({ x: Math.round(x), y, h, color, tone, dashed });
  };

  const addULoop = (x: number, y: number, w: number, h: number, side: FlowSide, color: string, tone: FlowTone) => {
    primitives.uLoops.push({
      x: Math.round(x),
      y: Math.round(y),
      w: Math.max(8, Math.round(w)),
      h: Math.max(8, Math.round(h)),
      side,
      color,
      tone,
    });
  };

  const placedBadges: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  const nodeRects = Array.from(nodes.values()).map((n) => ({
    x1: n.x - 2,
    y1: n.y - 2,
    x2: n.x + n.w + 2,
    y2: n.y + n.h + 2,
  }));

  const addBadge = (
    cx: number,
    cy: number,
    text: string,
    strokeColor: string,
    textColor: string,
    tone: FlowTone,
    nudgeAxis: "x" | "y" = "y",
  ) => {
    const clean = String(text || "").trim();
    if (!clean) return;
    const display = clean.length > 34 ? `${clean.slice(0, 32)}…` : clean;
    const approxW = Math.min(230, Math.max(54, display.length * 6.8 + 18));
    const bh = 21;
    let bx = cx;
    let by = cy;
    const overlaps = (x: number, y: number) =>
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
      borderColor: strokeColor,
      textColor,
      tone,
    });
  };

  const addPortBadge = (cx: number, cy: number, glyph = "T") => {
    primitives.ports.push({ cx: Math.round(cx), cy: Math.round(cy), glyph });
  };

  const addArrowHead = (x: number, y: number, dir: FlowArrowDir, color: string, tone: FlowTone) => {
    primitives.arrows.push({ x: Math.round(x), y: Math.round(y), dir, color, tone });
  };

  // 1. Start -> Step 1
  const startNode = nodes.get("__START__");
  const firstLayerIds = layers[1]?.ids || [];
  if (startNode && firstLayerIds.length === 1) {
    const dst = nodes.get(firstLayerIds[0]);
    if (dst) {
      if (!isLR) {
        addV(startNode.cx, startNode.y + startNode.h, dst.y - 6, C.neutral, "neutral", true);
        addArrowHead(dst.cx, dst.y - 1, "down", C.neutral, "neutral");
        addPortBadge(startNode.cx, (startNode.y + startNode.h + dst.y) / 2, "T");
      } else {
        addH(startNode.x + startNode.w, dst.x - 6, startNode.cy, C.neutral, "neutral", true);
        addArrowHead(dst.x - 1, dst.cy, "right", C.neutral, "neutral");
        addPortBadge((startNode.x + startNode.w + dst.x) / 2, startNode.cy, "T");
      }
    }
  }

  // 2. Parallel Fork edges
  parallelForks.forEach(({ srcId, targets }) => {
    const src = nodes.get(srcId);
    const dstNodes = targets
      .map((id) => nodes.get(id))
      .filter((n): n is InternalNode => Boolean(n));
    if (!src || dstNodes.length === 0) return;
    const hasCond = targets.some((tId) => forkCondByPair.has(`${srcId}->${tId}`));
    if (!isLR) {
      const y1 = src.y + src.h;
      const y2 = Math.min(...dstNodes.map((n) => n.y)) - 2;
      const midY = hasCond ? y1 + 38 : y1 + (y2 - y1) * 0.5;
      const minX = Math.min(...dstNodes.map((n) => n.cx));
      const maxX = Math.max(...dstNodes.map((n) => n.cx));
      addV(src.cx, y1, midY, C.pass, "pass", true);
      addH(minX, maxX, midY, C.pass, "pass", true);
      addBadge(
        src.cx,
        y1 + (midY - y1) * 0.48,
        hasCond ? "Default: both (parallel)" : "∥ Parallel",
        C.pass,
        C.passText,
        "pass",
      );
      dstNodes.forEach((dn) => {
        addV(dn.cx, midY, dn.y - 6, C.pass, "pass", true);
        addArrowHead(dn.cx, dn.y - 1, "down", C.pass, "pass");
        const condEdge = forkCondByPair.get(`${srcId}->${dn.id}`);
        if (condEdge?.when) {
          addBadge(dn.cx, midY + (dn.y - midY) * 0.44, `or: ${condEdge.when}`, C.skip, C.skipText, "skip");
        }
      });
    } else {
      const x1 = src.x + src.w;
      const x2 = Math.min(...dstNodes.map((n) => n.x)) - 2;
      const midX = hasCond ? x1 + 48 : x1 + (x2 - x1) * 0.5;
      const minY = Math.min(...dstNodes.map((n) => n.cy));
      const maxY = Math.max(...dstNodes.map((n) => n.cy));
      addH(x1, midX, src.cy, C.pass, "pass", true);
      addV(midX, minY, maxY, C.pass, "pass", true);
      addBadge(
        x1 + (midX - x1) * 0.48,
        src.cy - 14,
        hasCond ? "Default: both (parallel)" : "∥ Parallel",
        C.pass,
        C.passText,
        "pass",
      );
      dstNodes.forEach((dn) => {
        addH(midX, dn.x - 6, dn.cy, C.pass, "pass", true);
        addArrowHead(dn.x - 1, dn.cy, "right", C.pass, "pass");
        const condEdge = forkCondByPair.get(`${srcId}->${dn.id}`);
        if (condEdge?.when) {
          addBadge(
            midX + (dn.x - midX) * 0.5,
            dn.cy - 14,
            `or: ${condEdge.when}`,
            C.skip,
            C.skipText,
            "skip",
            "x",
          );
        }
      });
    }
  });

  // 3. Direct forward pass edges (1-to-1 OR Join bus)
  const incomingDirectByDst = new Map<string, ForwardDirectEdge[]>();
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
          addV(src.cx, y1, y2, C.pass, "pass", true);
        } else {
          addV(src.cx, y1, midY, C.pass, "pass", true);
          addH(src.cx, dst.cx, midY, C.pass, "pass", true);
          addV(dst.cx, midY, y2, C.pass, "pass", true);
        }
        addArrowHead(dst.cx, dst.y - 1, "down", C.pass, "pass");
        if (whenExpr) {
          addBadge((src.cx + dst.cx) / 2, midY - 4, whenExpr, C.pass, C.passText, "pass");
        } else {
          addPortBadge((src.cx + dst.cx) / 2, midY - 4, "T");
        }
      } else {
        const x1 = src.x + src.w;
        const x2 = dst.x - 6;
        const midX = (x1 + x2) / 2;
        if (Math.abs(src.cy - dst.cy) < 1) {
          addH(x1, x2, src.cy, C.pass, "pass", true);
        } else {
          addH(x1, midX, src.cy, C.pass, "pass", true);
          addV(midX, src.cy, dst.cy, C.pass, "pass", true);
          addH(midX, x2, dst.cy, C.pass, "pass", true);
        }
        addArrowHead(dst.x - 1, dst.cy, "right", C.pass, "pass");
        if (whenExpr) {
          addBadge(midX, (src.cy + dst.cy) / 2, whenExpr, C.pass, C.passText, "pass");
        } else {
          addPortBadge(midX, (src.cy + dst.cy) / 2, "T");
        }
      }
    } else {
      const srcNodes = items
        .map((it) => nodes.get(it.srcId))
        .filter((n): n is InternalNode => Boolean(n));
      if (srcNodes.length === 0) return;
      const dstStep = stepMap.get(dstId);
      const joinTxt = dstStep?.trigger?.join === "any" ? "Join (any)" : "Join (all)";
      if (!isLR) {
        const y1 = Math.max(...srcNodes.map((n) => n.y + n.h));
        const y2 = dst.y - 6;
        const midY = y1 + (y2 - y1) * 0.42;
        const minX = Math.min(...srcNodes.map((n) => n.cx));
        const maxX = Math.max(...srcNodes.map((n) => n.cx));
        srcNodes.forEach((sn) => {
          addV(sn.cx, sn.y + sn.h, midY, C.pass, "pass", true);
        });
        addH(minX, maxX, midY, C.pass, "pass", true);
        addV(dst.cx, midY, y2, C.pass, "pass", true);
        addArrowHead(dst.cx, dst.y - 1, "down", C.pass, "pass");
        addBadge(dst.cx, midY + (y2 - midY) * 0.42, joinTxt, C.pass, C.passText, "pass");
      } else {
        const x1 = Math.max(...srcNodes.map((n) => n.x + n.w));
        const x2 = dst.x - 6;
        const midX = x1 + (x2 - x1) * 0.42;
        const minY = Math.min(...srcNodes.map((n) => n.cy));
        const maxY = Math.max(...srcNodes.map((n) => n.cy));
        srcNodes.forEach((sn) => {
          addH(sn.x + sn.w, midX, sn.cy, C.pass, "pass", true);
        });
        addV(midX, minY, maxY, C.pass, "pass", true);
        addH(midX, x2, dst.cy, C.pass, "pass", true);
        addArrowHead(dst.x - 1, dst.cy, "right", C.pass, "pass");
        addBadge(midX + (x2 - midX) * 0.5, dst.cy - 14, joinTxt, C.pass, C.passText, "pass");
      }
    }
  });

  // Helper to emit clean U-loop + optional arm extension for outer-lane Retry/Bypass arrows
  const emitSideLoop = (
    side: FlowSide,
    laneCoord: number,
    p1Edge: number,
    p1Main: number,
    p2Edge: number,
    p2Main: number,
    color: string,
    tone: FlowTone,
  ) => {
    if (side === "left") {
      const innerX = Math.min(p1Edge, p2Edge);
      addULoop(laneCoord, Math.min(p1Main, p2Main), innerX - laneCoord, Math.abs(p2Main - p1Main), "left", color, tone);
      if (p1Edge > innerX + 1) addH(innerX, p1Edge, p1Main, color, tone, true);
      if (p2Edge > innerX + 1) addH(innerX, p2Edge, p2Main, color, tone, true);
    } else if (side === "right") {
      const innerX = Math.max(p1Edge, p2Edge);
      addULoop(innerX, Math.min(p1Main, p2Main), laneCoord - innerX, Math.abs(p2Main - p1Main), "right", color, tone);
      if (p1Edge < innerX - 1) addH(p1Edge, innerX, p1Main, color, tone, true);
      if (p2Edge < innerX - 1) addH(p2Edge, innerX, p2Main, color, tone, true);
    } else if (side === "top") {
      const innerY = Math.min(p1Edge, p2Edge);
      addULoop(Math.min(p1Main, p2Main), laneCoord, Math.abs(p2Main - p1Main), innerY - laneCoord, "top", color, tone);
      if (p1Edge > innerY + 1) addV(p1Main, innerY, p1Edge, color, tone, true);
      if (p2Edge > innerY + 1) addV(p2Main, innerY, p2Edge, color, tone, true);
    } else {
      const innerY = Math.max(p1Edge, p2Edge);
      addULoop(Math.min(p1Main, p2Main), innerY, Math.abs(p2Main - p1Main), laneCoord - innerY, "bottom", color, tone);
      if (p1Edge < innerY - 1) addV(p1Main, p1Edge, innerY, color, tone, true);
      if (p2Edge < innerY - 1) addV(p2Main, p2Edge, innerY, color, tone, true);
    }
  };

  // 4. Bypass / Skip edges (sky-blue dashed outer lanes — zero card crossing)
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
        emitSideLoop("left", laneX, src.x, src.cy, dst.x - 6, dst.cy, C.skip, "skip");
        addArrowHead(dst.x - 1, dst.cy, "right", C.skip, "skip");
        addBadge(laneX, (src.cy + dst.cy) / 2, b.label, C.skip, C.skipText, "skip");
      } else {
        const laneX = CENTER + mainBreadth / 2 + 38 + lIdx * SIDE_LANE_STEP;
        emitSideLoop("right", laneX, src.x + src.w, src.cy, dst.x + dst.w + 6, dst.cy, C.skip, "skip");
        addArrowHead(dst.x + dst.w + 1, dst.cy, "left", C.skip, "skip");
        addBadge(laneX, (src.cy + dst.cy) / 2, b.label, C.skip, C.skipText, "skip");
      }
    } else {
      if (isNear) {
        const laneY = CENTER - mainBreadth / 2 - 38 - lIdx * SIDE_LANE_STEP;
        emitSideLoop("top", laneY, src.y, src.cx, dst.y - 6, dst.cx, C.skip, "skip");
        addArrowHead(dst.cx, dst.y - 1, "down", C.skip, "skip");
        addBadge((src.cx + dst.cx) / 2, laneY, b.label, C.skip, C.skipText, "skip", "x");
      } else {
        const laneY = CENTER + mainBreadth / 2 + 38 + lIdx * SIDE_LANE_STEP;
        emitSideLoop("bottom", laneY, src.y + src.h, src.cx, dst.y + dst.h + 6, dst.cx, C.skip, "skip");
        addArrowHead(dst.cx, dst.y + dst.h + 1, "up", C.skip, "skip");
        addBadge((src.cx + dst.cx) / 2, laneY, b.label, C.skip, C.skipText, "skip", "x");
      }
    }
  });

  // 5. Retry Loop edges (crimson dashed outer lanes — zero card crossing)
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
        emitSideLoop("left", laneX, src.x, sy, dst.x - 6, ey, C.fail, "fail");
        addArrowHead(dst.x - 1, ey, "right", C.fail, "fail");
        addBadge(laneX, (sy + ey) / 2, loop.label, C.fail, C.failText, "fail");
      } else {
        const laneX = CENTER + mainBreadth / 2 + 38 + lIdx * SIDE_LANE_STEP;
        const sy = isSelf ? src.y + src.h * 0.72 : src.cy + 8;
        const ey = isSelf ? dst.y + dst.h * 0.28 : dst.cy - 8;
        emitSideLoop("right", laneX, src.x + src.w, sy, dst.x + dst.w + 6, ey, C.fail, "fail");
        addArrowHead(dst.x + dst.w + 1, ey, "left", C.fail, "fail");
        addBadge(laneX, (sy + ey) / 2, loop.label, C.fail, C.failText, "fail");
      }
    } else {
      if (isNear) {
        const laneY = CENTER - mainBreadth / 2 - 38 - lIdx * SIDE_LANE_STEP;
        const sx = isSelf ? src.x + src.w * 0.72 : src.cx + 8;
        const ex = isSelf ? dst.x + dst.w * 0.28 : dst.cx - 8;
        emitSideLoop("top", laneY, src.y, sx, dst.y - 6, ex, C.fail, "fail");
        addArrowHead(ex, dst.y - 1, "down", C.fail, "fail");
        addBadge((sx + ex) / 2, laneY, loop.label, C.fail, C.failText, "fail", "x");
      } else {
        const laneY = CENTER + mainBreadth / 2 + 38 + lIdx * SIDE_LANE_STEP;
        const sx = isSelf ? src.x + src.w * 0.72 : src.cx + 8;
        const ex = isSelf ? dst.x + dst.w * 0.28 : dst.cx - 8;
        emitSideLoop("bottom", laneY, src.y + src.h, sx, dst.y + dst.h + 6, ex, C.fail, "fail");
        addArrowHead(ex, dst.y + dst.h + 1, "up", C.fail, "fail");
        addBadge((sx + ex) / 2, laneY, loop.label, C.fail, C.failText, "fail", "x");
      }
    }
  });

  // 6. Side terminal connectors
  sideTerminalEdges.forEach((se) => {
    const src = nodes.get(se.srcId);
    const dst = nodes.get(`__TERM_${se.side}_${se.termId}__`);
    if (!src || !dst) return;
    const isAbort = se.termId === "ABORT";
    const stroke = isAbort ? C.fail : C.warn;
    const tone: FlowTone = isAbort ? "fail" : "warn";
    const isNear = se.side === nearSideKey;
    if (!isLR) {
      const sx = isNear ? src.x : src.x + src.w;
      const ex = isNear ? dst.x + dst.w + 6 : dst.x - 6;
      const midX = isNear ? ex + 16 : ex - 16;
      addH(sx, midX, src.cy, stroke, tone, true);
      addV(midX, src.cy, dst.cy, stroke, tone, true);
      addH(midX, ex, dst.cy, stroke, tone, true);
      addArrowHead(isNear ? dst.x + dst.w + 1 : dst.x - 1, dst.cy, isNear ? "left" : "right", stroke, tone);
    } else {
      const sy = isNear ? src.y : src.y + src.h;
      const ey = isNear ? dst.y + dst.h + 6 : dst.y - 6;
      const midY = isNear ? ey + 16 : ey - 16;
      addV(src.cx, sy, midY, stroke, tone, true);
      addH(src.cx, dst.cx, midY, stroke, tone, true);
      addV(dst.cx, midY, ey, stroke, tone, true);
      addArrowHead(dst.cx, isNear ? dst.y + dst.h + 1 : dst.y - 1, isNear ? "up" : "down", stroke, tone);
    }
  });

  // 7. Start, End, and Side Terminal pills
  nodes.forEach((n) => {
    if (n.kind === "start") {
      const trig = validSteps[0]?.trigger?.type || "manual";
      const txt =
        trig === "webhook"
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
        bg: C.pillBg,
        borderColor: "#3a4150",
        textColor: C.ink,
        tone: "neutral",
      });
    } else if (n.kind === "end") {
      primitives.pills.push({
        x: Math.round(n.x),
        y: Math.round(n.y),
        w: Math.round(n.w),
        h: Math.round(n.h),
        text: "Complete Workflow",
        kind: "end",
        bg: C.cardBg,
        borderColor: C.pass,
        textColor: C.passText,
        tone: "pass",
      });
    } else if (n.kind === "side_term") {
      const isAbort = n.termId === "ABORT";
      const stroke = isAbort ? C.fail : C.warn;
      const textCol = isAbort ? C.failText : C.warnText;
      const label = isAbort ? "Abort Workflow" : "Escalate to Human";
      primitives.pills.push({
        x: Math.round(n.x),
        y: Math.round(n.y),
        w: Math.round(n.w),
        h: Math.round(n.h),
        text: `⚠ ${label}`,
        kind: isAbort ? "abort" : "escalation",
        bg: C.cardBg,
        borderColor: stroke,
        textColor: textCol,
        tone: isAbort ? "fail" : "warn",
      });
    }
  });

  const stepNodes: FlowStepNode[] = [];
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
