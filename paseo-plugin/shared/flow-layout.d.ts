// AUTO-GENERATED FROM core/ — DO NOT EDIT DIRECTLY. Run `node scripts/sync-core.mjs`.
import type { WorkflowDoc, WorkflowStep } from "./contracts";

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
  tone: FlowTone;
  dashed: boolean;
}

export interface FlowVLine {
  x: number;
  y: number;
  h: number;
  tone: FlowTone;
  dashed: boolean;
}

export interface FlowULoop {
  x: number;
  y: number;
  w: number;
  h: number;
  side: FlowSide;
  tone: FlowTone;
}

export interface FlowArrow {
  x: number;
  y: number;
  dir: FlowArrowDir;
  tone: FlowTone;
}

export interface FlowBadge {
  cx: number;
  cy: number;
  w: number;
  text: string;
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

export interface WorkflowStepRanks {
  rankByStep: Map<string, number>;
  trackByStep: Map<string, number>;
  labelByStep: Map<string, string>;
  getBypassSkippedIds: (srcId: string, dstId: string) => string[];
}

export interface FlowLayoutOptions {
  viewMode?: "english" | "yaml";
}

export declare const CARD_W: number;
export declare const CARD_H: number;

export declare function computeWorkflowStepRanks(
  validSteps: Array<WorkflowStep | null | undefined> | null | undefined,
): WorkflowStepRanks;

export declare function computeDagLayers(
  steps: WorkflowStep[] | WorkflowStep | null | undefined,
): WorkflowStep[][];

export declare function buildFlowLayout(
  doc: Pick<WorkflowDoc, "steps"> | null | undefined,
  direction?: FlowDirection,
  options?: FlowLayoutOptions,
): FlowLayout;

export declare const RUNNING_BORDER_ANIM: {
  periodMs: number;
  tickMs: number;
  accent: string;
  highlight: string;
  primary: string;
  blocked: string;
};

export declare const CANVAS_ZOOM_BOUNDS: {
  min: number;
  max: number;
  step: number;
  defaultZoom: number;
};

export declare function stepCardRunActionMeta(
  status: string | null | undefined,
): {
  label: string;
  kind: string;
  clickable: boolean;
};
