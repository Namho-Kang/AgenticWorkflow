import {
  type PluginHostProps,
  type PluginScreenProps,
  type PluginSurfaceProps,
  type PluginWorkspacePanelProps,
  useRpc,
  useSubscription,
  useWorkspace,
  useWorkspaceLayout,
  useWorkspaces,
} from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { AgentChat, Icon, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Animated,
  Easing,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import { z } from "zod";
import {
  type ArtifactFileInfo,
  type PassEdge,
  type ProviderSummary,
  type RunLogEntry,
  type RunMode,
  type RunSnapshot,
  type StepStatus,
  type WorkflowDoc,
  type WorkflowStep,
  type WorkflowSummary,
  workflowArtifactReadRpc,
  workflowArtifactsInspectRpc,
  workflowEventsSub,
  workflowFsListRpc,
  workflowHumanDecisionRpc,
  workflowListRpc,
  workflowLoadRpc,
  workflowMarkStepDoneRpc,
  workflowProvidersRpc,
  workflowResetRunRpc,
  workflowResolveVariablesRpc,
  workflowRunRpc,
  workflowRunStateRpc,
  workflowStopRpc,
  workflowTriggerActionRpc,
  workflowTriggersRpc,
} from "../shared/contracts";
import {
  CANVAS_ZOOM_BOUNDS,
  RUNNING_BORDER_ANIM,
  stepCardRunActionMeta,
} from "../shared/flow-layout";
import {
  extractPathBasename,
  formatStepAssigneeBadge,
  formatStepProviderBadge,
  getVariableSource,
  getVariableValueOptions,
  getWorkflowVariableSources,
} from "../shared/builder-core";
import {
  buildFlowLayout,
  type FlowArrow,
  type FlowBadge,
  type FlowDirection,
  type FlowHLine,
  type FlowPill,
  type FlowPort,
  type FlowTone,
  type FlowULoop,
  type FlowVLine,
} from "../shared/flow-layout";
import { WorkflowBuilderCore } from "./builder";
import { ProviderPickerModal, WorkflowPickerModal } from "./shared-ui";
import {
  getWorkspaceSync,
  subscribeWorkspaceSync,
  updateWorkspaceSync,
} from "./workspace-sync";

export const workflowPanelParamsSchema = z.object({
  filePath: z.string().optional(),
});
export type WorkflowPanelParams = z.infer<typeof workflowPanelParamsSchema>;

type CanvasViewMode = "flow" | "kanban";
type KanbanColumnId = "planned" | "ongoing" | "done";

function kanbanColumnForStatus(status: StepStatus | undefined): KanbanColumnId {
  if (status === "passed") return "done";
  if (
    status === "running" ||
    status === "blocked" ||
    status === "waiting_human" ||
    status === "failed"
  ) {
    return "ongoing";
  }
  return "planned";
}

function kanbanStepPreview(step: WorkflowStep): string {
  if (step.uses) return `Sub-workflow: ${step.uses}`;
  const instr = (step.instructions || step.custom_instructions || "").trim();
  if (instr) {
    return instr.replace(/\s+/g, " ").slice(0, 140);
  }
  return stepPreviewText(step);
}

function stepNextHint(
  step: WorkflowStep,
  stepById: Map<string, { step: WorkflowStep; index: number }>,
): string | null {
  const rawPass = step.transitions?.on_pass;
  const passEdges: PassEdge[] = !rawPass
    ? []
    : Array.isArray(rawPass)
      ? rawPass
      : [rawPass];
  const targets: string[] = [];
  for (const edge of passEdges) {
    if (!edge) continue;
    if (Array.isArray(edge.parallel) && edge.parallel.length > 0) {
      const names = edge.parallel.map((id) => stepById.get(id)?.step.name || id);
      const label = `Parallel: ${names.join(" + ")}`;
      if (!targets.includes(label)) targets.push(label);
    } else if (edge.goto) {
      const label =
        edge.goto === "END" || edge.goto === "ABORT" || edge.goto === "HUMAN_ESCALATION"
          ? edge.goto
          : stepById.get(edge.goto)?.step.name || edge.goto;
      if (!targets.includes(label)) targets.push(label);
    }
  }
  if (targets.length > 0) {
    return `Next: ${targets.join(" / ")}`;
  }
  return null;
}

function toneColor(theme: PluginTheme, tone: FlowTone): string {
  switch (tone) {
    case "fail":
      return theme.colors.statusDanger;
    case "skip":
      return theme.colors.accent;
    case "warn":
      return theme.colors.statusWarning;
    case "pass":
      return theme.colors.foregroundMuted;
    case "neutral":
    default:
      return theme.colors.border;
  }
}

function pillAccentColor(theme: PluginTheme, pill: FlowPill): string {
  if (pill.kind === "end") return theme.colors.statusSuccess;
  if (pill.kind === "abort") return theme.colors.statusDanger;
  if (pill.kind === "escalation") return theme.colors.statusWarning;
  return theme.colors.border;
}

function pillTextColor(theme: PluginTheme, pill: FlowPill): string {
  if (pill.kind === "end") return theme.colors.statusSuccess;
  if (pill.kind === "abort") return theme.colors.statusDanger;
  if (pill.kind === "escalation") return theme.colors.statusWarning;
  return theme.colors.foreground;
}

function arrowGlyph(dir: FlowArrow["dir"]): string {
  switch (dir) {
    case "down":
      return "▼";
    case "up":
      return "▲";
    case "right":
      return "▶";
    case "left":
      return "◀";
  }
}

/**
 * Clockwise perimeter border highlight beam for active (running / blocked) step cards.
 * Driven by core/flow-layout.js RUNNING_BORDER_ANIM.periodMs (1800ms) using pure React Native Animated.
 */
function RunningPerimeterOverlay({
  active,
  color,
  borderRadius = 10,
}: {
  active: boolean;
  color: string;
  borderRadius?: number;
}) {
  const progress = useRef(new Animated.Value(0)).current;
  const [size, setSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });

  useEffect(() => {
    if (!active) {
      progress.stopAnimation();
      progress.setValue(0);
      return;
    }
    progress.setValue(0);
    const anim = Animated.loop(
      Animated.timing(progress, {
        toValue: 1,
        duration: RUNNING_BORDER_ANIM.periodMs,
        easing: Easing.linear,
        useNativeDriver: false,
      }),
    );
    anim.start();
    return () => {
      anim.stop();
    };
  }, [active, progress]);

  if (!active) return null;

  const w = Math.max(40, size.w);
  const h = Math.max(40, size.h);
  const beamW = Math.min(84, Math.max(32, Math.round(w * 0.34)));
  const beamH = Math.min(84, Math.max(32, Math.round(h * 0.34)));

  const topLeft = progress.interpolate({
    inputRange: [0, 0.25, 1],
    outputRange: [0, Math.max(0, w - beamW), Math.max(0, w - beamW)],
  });
  const topOpacity = progress.interpolate({
    inputRange: [0, 0.02, 0.23, 0.25, 1],
    outputRange: [0.2, 1, 1, 0, 0],
  });

  const rightTop = progress.interpolate({
    inputRange: [0, 0.25, 0.5, 1],
    outputRange: [0, 0, Math.max(0, h - beamH), Math.max(0, h - beamH)],
  });
  const rightOpacity = progress.interpolate({
    inputRange: [0, 0.24, 0.26, 0.48, 0.5, 1],
    outputRange: [0, 0, 1, 1, 0, 0],
  });

  const bottomRight = progress.interpolate({
    inputRange: [0, 0.5, 0.75, 1],
    outputRange: [0, 0, Math.max(0, w - beamW), Math.max(0, w - beamW)],
  });
  const bottomOpacity = progress.interpolate({
    inputRange: [0, 0.49, 0.51, 0.73, 0.75, 1],
    outputRange: [0, 0, 1, 1, 0, 0],
  });

  const leftBottom = progress.interpolate({
    inputRange: [0, 0.75, 1],
    outputRange: [0, 0, Math.max(0, h - beamH)],
  });
  const leftOpacity = progress.interpolate({
    inputRange: [0, 0.74, 0.76, 0.98, 1],
    outputRange: [0, 0, 1, 1, 0.2],
  });

  return (
    <View
      pointerEvents="none"
      onLayout={(e) => {
        const nextW = Math.round(e.nativeEvent.layout.width);
        const nextH = Math.round(e.nativeEvent.layout.height);
        if (nextW !== size.w || nextH !== size.h) {
          setSize({ w: nextW, h: nextH });
        }
      }}
      style={{
        position: "absolute",
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        borderRadius,
        overflow: "hidden",
      }}
    >
      <Animated.View
        style={{
          position: "absolute",
          top: 0,
          left: topLeft,
          width: beamW,
          height: 3,
          borderRadius: 2,
          backgroundColor: color,
          opacity: topOpacity,
        }}
      />
      <Animated.View
        style={{
          position: "absolute",
          right: 0,
          top: rightTop,
          width: 3,
          height: beamH,
          borderRadius: 2,
          backgroundColor: color,
          opacity: rightOpacity,
        }}
      />
      <Animated.View
        style={{
          position: "absolute",
          bottom: 0,
          right: bottomRight,
          width: beamW,
          height: 3,
          borderRadius: 2,
          backgroundColor: color,
          opacity: bottomOpacity,
        }}
      />
      <Animated.View
        style={{
          position: "absolute",
          left: 0,
          bottom: leftBottom,
          width: 3,
          height: beamH,
          borderRadius: 2,
          backgroundColor: color,
          opacity: leftOpacity,
        }}
      />
    </View>
  );
}

function statusMeta(
  theme: PluginTheme,
  status: StepStatus | undefined,
): { label: string; color: string; borderColor: string } {
  switch (status) {
    case "running":
      return {
        label: "● Running",
        color: theme.colors.accent,
        borderColor: theme.colors.accent,
      };
    case "blocked":
      return {
        label: "⚠ Input",
        color: theme.colors.statusWarning,
        borderColor: theme.colors.statusWarning,
      };
    case "waiting_human":
      return {
        label: "Approve?",
        color: theme.colors.statusWarning,
        borderColor: theme.colors.statusWarning,
      };
    case "passed":
      return {
        label: "✓ Pass",
        color: theme.colors.statusSuccess,
        borderColor: theme.colors.statusSuccess,
      };
    case "failed":
      return {
        label: "✕ Fail",
        color: theme.colors.statusDanger,
        borderColor: theme.colors.statusDanger,
      };
    case "idle":
    default:
      return {
        label: "Idle",
        color: theme.colors.foregroundMuted,
        borderColor: theme.colors.border,
      };
  }
}

function stepPreviewText(step: WorkflowStep): string {
  if (step.uses) return `Sub-workflow: ${step.uses}`;
  const outNames = (step.outputs || []).map((o) => o.name).filter(Boolean);
  const inNames = (step.inputs || []).map((i) => i.name).filter(Boolean);
  if (outNames.length > 0) {
    return `Outputs: ${outNames.join(", ")}`;
  }
  if (inNames.length > 0) {
    return `Inputs: ${inNames.join(", ")}`;
  }
  const instr = (step.instructions || step.custom_instructions || "").trim();
  if (instr) {
    return instr.replace(/\s+/g, " ").slice(0, 96);
  }
  return "No artifacts configured";
}

function stepKicker(step: WorkflowStep, index: number): string {
  const parts: string[] = [`STEP ${index + 1}`];
  if (step.uses) {
    parts.push("SUB-WORKFLOW");
  } else if (step.execution?.mode === "for_each") {
    parts.push("FOR EACH");
  } else if (step.trigger?.type && step.trigger.type !== "after_step") {
    parts.push(step.trigger.type.toUpperCase());
  }
  if (step.verification && step.verification.length > 0) {
    parts.push(`${step.verification.length} GATE${step.verification.length > 1 ? "S" : ""}`);
  }
  return parts.join(" · ");
}

function stepAgentSummary(
  step: WorkflowStep,
  fallbackProvider?: string | null,
  providers?: ProviderSummary[] | null,
): string {
  if (step.uses) return step.uses;
  const provBadge = formatStepProviderBadge(step, providers);
  const agent = step.executor?.agent || fallbackProvider || "orchestrator";
  const model = step.executor?.model;
  const effort = step.executor?.effort;
  const parts = provBadge ? [`[${provBadge}]`, agent] : [agent];
  if (model && model !== "orchestrator") parts.push(model);
  if (effort && effort !== "orchestrator") parts.push(effort);
  return parts.join(" · ");
}

function formatLogTime(ts: string): string {
  if (!ts) return "";
  const idx = ts.indexOf("T");
  if (idx >= 0) return ts.slice(idx + 1, idx + 9);
  return ts.slice(0, 8);
}

function uLoopStyle(u: FlowULoop, color: string): ViewStyle {
  const base: ViewStyle = {
    position: "absolute",
    left: u.x,
    top: u.y,
    width: u.w,
    height: u.h,
    borderStyle: "dashed",
    borderColor: color,
    pointerEvents: "none",
  };
  if (u.side === "left") {
    return {
      ...base,
      borderLeftWidth: 2,
      borderTopWidth: 2,
      borderBottomWidth: 2,
      borderRightWidth: 0,
      borderTopLeftRadius: 10,
      borderBottomLeftRadius: 10,
    };
  }
  if (u.side === "right") {
    return {
      ...base,
      borderRightWidth: 2,
      borderTopWidth: 2,
      borderBottomWidth: 2,
      borderLeftWidth: 0,
      borderTopRightRadius: 10,
      borderBottomRightRadius: 10,
    };
  }
  if (u.side === "top") {
    return {
      ...base,
      borderTopWidth: 2,
      borderLeftWidth: 2,
      borderRightWidth: 2,
      borderBottomWidth: 0,
      borderTopLeftRadius: 10,
      borderTopRightRadius: 10,
    };
  }
  return {
    ...base,
    borderBottomWidth: 2,
    borderLeftWidth: 2,
    borderRightWidth: 2,
    borderTopWidth: 0,
    borderBottomLeftRadius: 10,
    borderBottomRightRadius: 10,
  };
}

function hLineStyle(line: FlowHLine, color: string): ViewStyle {
  return {
    position: "absolute",
    left: line.x,
    top: line.y - 1,
    width: line.w,
    height: 2,
    borderTopWidth: 2,
    borderStyle: line.dashed ? "dashed" : "solid",
    borderColor: color,
    pointerEvents: "none",
  };
}

function vLineStyle(line: FlowVLine, color: string): ViewStyle {
  return {
    position: "absolute",
    left: line.x - 1,
    top: line.y,
    width: 2,
    height: line.h,
    borderLeftWidth: 2,
    borderStyle: line.dashed ? "dashed" : "solid",
    borderColor: color,
    pointerEvents: "none",
  };
}

export interface WorkflowCanvasCoreProps {
  theme: PluginTheme;
  layout: PluginHostProps["layout"];
  hostId: string;
  workspaceId?: string;
  cwd?: string;
  initialFilePath?: string;
  fixedDoc?: WorkflowDoc | null;
  fixedFilePath?: string;
  navigation?: PluginSurfaceProps["navigation"];
  onOpenBuilder?: (filePath?: string) => void;
  onTabTitleChange?: (title: string | null) => void;
  hideWorkflowPicker?: boolean;
}

export function WorkflowCanvasCore({
  theme,
  layout,
  hostId,
  workspaceId,
  cwd,
  initialFilePath,
  fixedDoc,
  fixedFilePath,
  navigation,
  onOpenBuilder,
  onTabTitleChange,
  hideWorkflowPicker = false,
}: WorkflowCanvasCoreProps) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const compact = layout.compact;

  const listWorkflows = useRpc(workflowListRpc);
  const loadWorkflow = useRpc(workflowLoadRpc);
  const fetchProviders = useRpc(workflowProvidersRpc);
  const fetchTriggers = useRpc(workflowTriggersRpc);
  const runTriggerAction = useRpc(workflowTriggerActionRpc);
  const fetchRunState = useRpc(workflowRunStateRpc);
  const runWorkflow = useRpc(workflowRunRpc);
  const stopWorkflow = useRpc(workflowStopRpc);
  const resetWorkflow = useRpc(workflowResetRunRpc);
  const markStepDone = useRpc(workflowMarkStepDoneRpc);
  const sendHumanDecision = useRpc(workflowHumanDecisionRpc);
  const resolveVariablesRpc = useRpc(workflowResolveVariablesRpc);
  const listFs = useRpc(workflowFsListRpc);
  const inspectStepArtifactsRpc = useRpc(workflowArtifactsInspectRpc);
  const readArtifactRpc = useRpc(workflowArtifactReadRpc);

  const [selectedFilePath, setSelectedFilePath] = useState<string | undefined>(
    fixedFilePath || initialFilePath,
  );
  const [syncedDraft, setSyncedDraft] = useState<{
    doc: WorkflowDoc;
    filePath?: string;
  } | null>(null);
  const [viewMode, setViewMode] = useState<CanvasViewMode>("flow");
  const [direction, setDirection] = useState<FlowDirection>("TD");
  const [zoom, setZoom] = useState<number>(1);
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const [runMode, setRunMode] = useState<RunMode>("live");
  const [selectedProvider, setSelectedProvider] = useState<string | undefined>(undefined);
  const [varValues, setVarValues] = useState<Record<string, string>>({});
  const [rejectComments, setRejectComments] = useState<Record<string, string>>({});
  const [liveSnapshot, setLiveSnapshot] = useState<RunSnapshot | null>(null);
  const [autoScheduleEnabled, setAutoScheduleEnabled] = useState<boolean>(true);
  const [logsExpanded, setLogsExpanded] = useState<boolean>(!compact);
  const [filesDrawerOpen, setFilesDrawerOpen] = useState<boolean>(false);
  const [previewArtifact, setPreviewArtifact] = useState<{
    kind: "input" | "output";
    info: ArtifactFileInfo;
  } | null>(null);
  const [filePickerOpen, setFilePickerOpen] = useState(false);
  const [providerPickerOpen, setProviderPickerOpen] = useState(false);
  const [triggersModalOpen, setTriggersModalOpen] = useState(false);
  const [inlineAgentId, setInlineAgentId] = useState<string | null>(null);
  const [varFsPicker, setVarFsPicker] = useState<{
    varName: string;
    currentPath: string;
  } | null>(null);
  const [autoScrollRequest, setAutoScrollRequest] = useState<{
    stepId: string;
    seq: number;
  } | null>(null);

  const hScrollRef = useRef<ScrollView | null>(null);
  const vScrollRef = useRef<ScrollView | null>(null);
  const flowViewportRef = useRef<{ width: number; height: number }>({ width: 0, height: 0 });
  const autoScrollSeqRef = useRef(0);
  const lastBuilderScrollStepRef = useRef<string | null>(null);
  const prevStepStatusRef = useRef<Record<string, StepStatus>>({});
  const prevRunIdRef = useRef<string | undefined>(undefined);

  const requestFlowScroll = useCallback((stepId: string) => {
    autoScrollSeqRef.current += 1;
    setAutoScrollRequest({ stepId, seq: autoScrollSeqRef.current });
  }, []);

  useEffect(() => {
    if (fixedFilePath) {
      setSelectedFilePath(fixedFilePath);
    } else if (initialFilePath) {
      setSelectedFilePath(initialFilePath);
    }
  }, [fixedFilePath, initialFilePath]);

  const listQuery = useQuery({
    queryKey: ["agenticworkflow", "list", workspaceId ?? "", cwd ?? ""],
    queryFn: () => listWorkflows({ workspaceId, cwd }),
    enabled: !fixedDoc,
  });

  const effectiveCwd = cwd || listQuery.data?.cwd;
  const workspaceKey = workspaceId || effectiveCwd || "default";

  // Auto-select first discovered workflow when none selected
  useEffect(() => {
    if (fixedDoc) return;
    const files = listQuery.data?.files;
    if (!files || files.length === 0) return;
    const synced = getWorkspaceSync(workspaceKey);
    if (synced.doc && synced.dirty && !synced.filePath) return;
    if (!selectedFilePath || !files.some((f) => f.filePath === selectedFilePath)) {
      setSelectedFilePath(files[0].filePath);
    }
  }, [fixedDoc, listQuery.data?.files, selectedFilePath, workspaceKey]);

  const loadQuery = useQuery({
    queryKey: ["agenticworkflow", "load", selectedFilePath ?? ""],
    queryFn: () => loadWorkflow({ filePath: selectedFilePath! }),
    enabled: !fixedDoc && Boolean(selectedFilePath),
  });

  const providersQuery = useQuery({
    queryKey: ["agenticworkflow", "providers", workspaceId ?? "", effectiveCwd ?? ""],
    queryFn: () => fetchProviders({ workspaceId, cwd: effectiveCwd }),
  });

  const triggersQuery = useQuery({
    queryKey: ["agenticworkflow", "triggers", workspaceKey, effectiveCwd ?? ""],
    queryFn: () => fetchTriggers({ cwd: effectiveCwd, workspaceKey, workspaceId }),
    enabled: Boolean(effectiveCwd || workspaceId),
  });

  useEffect(() => {
    if (typeof triggersQuery.data?.autoScheduleEnabled === "boolean") {
      setAutoScheduleEnabled(triggersQuery.data.autoScheduleEnabled);
    }
  }, [triggersQuery.data?.autoScheduleEnabled]);

  const subInput = useMemo(() => ({ workspaceKey }), [workspaceKey]);
  const subState = useSubscription(workflowEventsSub, subInput, (event) => {
    setLiveSnapshot(event);
  });

  const hydratedCanvasSyncKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (hydratedCanvasSyncKeyRef.current === workspaceKey) return;
    hydratedCanvasSyncKeyRef.current = workspaceKey;
    const synced = getWorkspaceSync(workspaceKey);
    if (synced.canvasViewMode) setViewMode(synced.canvasViewMode);
    if (synced.canvasDirection) setDirection(synced.canvasDirection);
    if (typeof synced.canvasZoom === "number") setZoom(synced.canvasZoom);
    if (synced.canvasRunMode) setRunMode(synced.canvasRunMode);
    if (synced.canvasVarValues) setVarValues(synced.canvasVarValues);
    if (synced.canvasRejectComments) setRejectComments(synced.canvasRejectComments);
    if (synced.selectedProvider) setSelectedProvider(synced.selectedProvider);
  }, [workspaceKey]);

  useEffect(() => {
    if (hydratedCanvasSyncKeyRef.current !== workspaceKey) return;
    updateWorkspaceSync(workspaceKey, {
      canvasViewMode: viewMode,
      canvasDirection: direction,
      canvasZoom: zoom,
      canvasRunMode: runMode,
      canvasVarValues: varValues,
      canvasRejectComments: rejectComments,
    });
  }, [workspaceKey, viewMode, direction, zoom, runMode, varValues, rejectComments]);

  const providers = providersQuery.data?.providers ?? [];
  const workspaceLists = providersQuery.data?.workspaceLists;
  useEffect(() => {
    if (providers.length === 0) return;
    const syncedProvider = getWorkspaceSync(workspaceKey).selectedProvider;
    if (syncedProvider && providers.some((p) => p.id === syncedProvider)) {
      if (selectedProvider !== syncedProvider) setSelectedProvider(syncedProvider);
      return;
    }
    if (selectedProvider) return;
    const available = providers.find((p) => p.available) ?? providers[0];
    if (available) {
      setSelectedProvider(available.id);
      updateWorkspaceSync(workspaceKey, { selectedProvider: available.id });
    }
  }, [providers, selectedProvider, workspaceKey]);

  // Subscribe to real-time Builder <-> Canvas workspace draft, host/provider & selection sync
  useEffect(() => {
    const applySyncState = (syncState: ReturnType<typeof getWorkspaceSync>, isInitial: boolean) => {
      if (syncState.selectedProvider) {
        setSelectedProvider((prev) =>
          prev === syncState.selectedProvider ? prev : syncState.selectedProvider,
        );
      }
      if (!fixedDoc && syncState.doc !== undefined) {
        if (syncState.doc === null) {
          setSyncedDraft(null);
        } else if (syncState.focusSource === "builder" || isInitial || syncState.dirty) {
          setSyncedDraft({ doc: syncState.doc, filePath: syncState.filePath });
          if (!fixedFilePath) {
            if (syncState.filePath) {
              setSelectedFilePath((prev) =>
                syncState.focusSource === "builder" || syncState.dirty
                  ? syncState.filePath
                  : prev ?? syncState.filePath,
              );
            } else if (syncState.dirty) {
              setSelectedFilePath(undefined);
            }
          }
        }
      }
      if (syncState.focusSource === "builder" && syncState.selectedStepId) {
        setSelectedStepId(syncState.selectedStepId);
        if (lastBuilderScrollStepRef.current !== syncState.selectedStepId) {
          lastBuilderScrollStepRef.current = syncState.selectedStepId;
          requestFlowScroll(syncState.selectedStepId);
        }
      }
    };

    const current = getWorkspaceSync(workspaceKey);
    if (!fixedDoc && !current.doc) {
      setSyncedDraft(null);
    }
    applySyncState(current, true);

    return subscribeWorkspaceSync(workspaceKey, (nextState) => {
      applySyncState(nextState, false);
    });
  }, [workspaceKey, fixedDoc, fixedFilePath, requestFlowScroll]);

  const effectiveSyncedDraft = useMemo(() => {
    if (fixedDoc || !syncedDraft) return null;
    if (syncedDraft.filePath && selectedFilePath && syncedDraft.filePath !== selectedFilePath) {
      return null;
    }
    return syncedDraft;
  }, [fixedDoc, syncedDraft, selectedFilePath]);

  const doc: WorkflowDoc | null = fixedDoc ?? effectiveSyncedDraft?.doc ?? loadQuery.data?.doc ?? null;
  const activeFilePath =
    fixedFilePath ??
    (effectiveSyncedDraft
      ? effectiveSyncedDraft.filePath
      : (loadQuery.data?.filePath ?? selectedFilePath));

  const runStateQuery = useQuery({
    queryKey: [
      "agenticworkflow",
      "runState",
      workspaceKey,
      doc?.metadata?.id ?? "",
      effectiveCwd ?? "",
    ],
    queryFn: () =>
      fetchRunState({
        workspaceKey,
        workspaceId,
        cwd: effectiveCwd,
        workflowId: doc?.metadata?.id,
        filePath: activeFilePath,
      }),
  });

  useEffect(() => {
    const next = runStateQuery.data?.snapshot;
    if (!next) return;
    setLiveSnapshot((prev) => {
      if (
        prev &&
        prev.workflowId === next.workflowId &&
        prev.updatedAt &&
        next.updatedAt &&
        prev.updatedAt > next.updatedAt
      ) {
        return prev;
      }
      return next;
    });
  }, [runStateQuery.data?.snapshot]);

  const handleSelectStep = useCallback(
    (stepId: string) => {
      setSelectedStepId(stepId);
      lastBuilderScrollStepRef.current = stepId;
      updateWorkspaceSync(workspaceKey, {
        selectedStepId: stepId,
        focusSource: "canvas",
      });
    },
    [workspaceKey],
  );

  useEffect(() => {
    if (!onTabTitleChange) return;
    if (doc?.metadata?.name) {
      onTabTitleChange(`Canvas: ${doc.metadata.name}`);
    } else {
      onTabTitleChange(null);
    }
  }, [doc?.metadata?.name, onTabTitleChange]);

  // Keep varValues keys synced with declared workflow variables
  const declaredVars = doc?.workspace?.variables ?? [];
  const workflowVarSources = useMemo(() => getWorkflowVariableSources(doc), [doc]);
  const hasVarSources = Object.keys(workflowVarSources).length > 0;
  const varSourcesKey = useMemo(
    () => JSON.stringify(workflowVarSources),
    [workflowVarSources],
  );
  const resolvedVarsQuery = useQuery({
    queryKey: [
      "agenticworkflow",
      "resolve-vars",
      workspaceKey,
      doc?.workspace?.dir ?? "",
      varSourcesKey,
    ],
    queryFn: () =>
      resolveVariablesRpc({
        workspaceId,
        cwd: effectiveCwd,
        baseDir: doc?.workspace?.dir || effectiveCwd,
        variableSources: workflowVarSources,
      }),
    enabled: hasVarSources,
  });
  const varFsListQuery = useQuery({
    queryKey: [
      "agenticworkflow",
      "canvas-fs-list",
      workspaceKey,
      varFsPicker?.currentPath ?? "",
    ],
    queryFn: () =>
      listFs({
        workspaceId,
        cwd: effectiveCwd,
        path: varFsPicker?.currentPath || undefined,
      }),
    enabled: Boolean(varFsPicker),
  });
  const dynamicVarOptions = resolvedVarsQuery.data?.options;
  const dynamicVarDirs = resolvedVarsQuery.data?.resolvedDirs;
  useEffect(() => {
    if (declaredVars.length === 0) return;
    setVarValues((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const v of declaredVars) {
        if (!(v in next)) {
          next[v] = liveSnapshot?.varValues?.[v] ?? "";
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [declaredVars, liveSnapshot?.varValues]);

  // Active snapshot only applies if it matches the currently viewed workflow (or no workflow id mismatch)
  const activeSnapshot = useMemo(() => {
    if (!liveSnapshot) return null;
    if (!doc) return liveSnapshot;
    if (
      liveSnapshot.workflowId &&
      doc.metadata?.id &&
      liveSnapshot.workflowId !== doc.metadata.id &&
      !(activeFilePath && liveSnapshot.filePath === activeFilePath)
    ) {
      return null;
    }
    return liveSnapshot;
  }, [liveSnapshot, doc, activeFilePath]);

  const activeFilesStep = useMemo(() => {
    if (!doc?.steps?.length) return null;
    if (selectedStepId) {
      const found = doc.steps.find((s) => s.id === selectedStepId);
      if (found) return found;
    }
    return doc.steps[0] ?? null;
  }, [doc, selectedStepId]);

  const varValuesSig = useMemo(() => JSON.stringify(varValues), [varValues]);
  const artifactsQuery = useQuery({
    queryKey: [
      "agenticworkflow",
      "artifacts-inspect",
      workspaceKey,
      activeFilesStep?.id ?? "",
      varValuesSig,
      activeSnapshot?.updatedAt ?? "",
    ],
    queryFn: () =>
      inspectStepArtifactsRpc({
        workspaceId,
        cwd: effectiveCwd,
        doc: doc!,
        stepId: activeFilesStep!.id,
        varValues,
      }),
    enabled: Boolean(doc && activeFilesStep && filesDrawerOpen),
  });

  const artifactPreviewQuery = useQuery({
    queryKey: [
      "agenticworkflow",
      "artifact-read",
      workspaceKey,
      previewArtifact?.info.resolvedPath ?? "",
    ],
    queryFn: () =>
      readArtifactRpc({
        workspaceId,
        cwd: effectiveCwd,
        path: previewArtifact!.info.resolvedPath,
      }),
    enabled: Boolean(previewArtifact?.info.resolvedPath),
  });

  const isRunning =
    activeSnapshot?.status === "running" || activeSnapshot?.status === "waiting_human";

  const hasResumable = useMemo(() => {
    if (isRunning) return false;
    if (activeSnapshot?.resumable) return true;
    const cp = listQuery.data?.resumable;
    if (!cp || !doc) return false;
    return cp.workflowId === doc.metadata?.id || (Boolean(activeFilePath) && cp.filePath === activeFilePath);
  }, [isRunning, activeSnapshot?.resumable, listQuery.data?.resumable, doc, activeFilePath]);

  const stopRequestedDuringStartRef = useRef(false);

  const runMutation = useMutation({
    mutationFn: (opts: { startStepId?: string; resume?: boolean }) => {
      if (!doc) throw new Error("No workflow loaded");
      stopRequestedDuringStartRef.current = false;
      return runWorkflow({
        workspaceKey,
        workspaceId,
        cwd: effectiveCwd,
        filePath: activeFilePath,
        doc,
        mode: runMode,
        provider: selectedProvider,
        varValues,
        startStepId: opts.startStepId,
        resume: opts.resume,
      });
    },
    onSuccess: (res) => {
      setLiveSnapshot(res.snapshot);
      setLogsExpanded(true);
      if (stopRequestedDuringStartRef.current) {
        stopRequestedDuringStartRef.current = false;
        void stopWorkflow({ runId: res.runId, workspaceKey }).then((stopped) => {
          if (stopped?.snapshot) setLiveSnapshot(stopped.snapshot);
        });
      }
    },
    onError: (err) => {
      stopRequestedDuringStartRef.current = false;
      toast.error(err instanceof Error ? err.message : "Failed to start workflow run");
    },
  });

  const stopMutation = useMutation({
    mutationFn: () => {
      if (runMutation.isPending) {
        stopRequestedDuringStartRef.current = true;
      }
      return stopWorkflow({
        runId: activeSnapshot?.runId,
        workspaceKey,
      });
    },
    onSuccess: (res) => {
      if (res?.snapshot) {
        setLiveSnapshot(res.snapshot);
      }
      void queryClient.invalidateQueries({ queryKey: ["agenticworkflow", "list"] });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Failed to stop workflow");
    },
  });

  const resetRunMutation = useMutation({
    mutationFn: () => resetWorkflow({ workspaceKey }),
    onSuccess: (res) => {
      setLiveSnapshot(res.snapshot);
      setClearedLogsState({ runId: undefined, count: 0 });
      setRejectComments({});
      toast.show("Run state reset", { variant: "info" });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Failed to reset run");
    },
  });

  const markDoneMutation = useMutation({
    mutationFn: (input: { stepId: string; outcome: "passed" | "failed" }) =>
      markStepDone({
        workspaceKey,
        stepId: input.stepId,
        outcome: input.outcome,
      }),
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Failed to mark step done");
    },
  });

  const humanDecisionMutation = useMutation({
    mutationFn: (input: { stepId: string; decision: "approve" | "reject"; comment?: string }) =>
      sendHumanDecision({
        workspaceKey,
        stepId: input.stepId,
        decision: input.decision,
        comment: input.comment,
      }),
    onSuccess: (_res, vars) => {
      if (vars.decision === "reject") {
        setRejectComments((prev) => {
          const next = { ...prev };
          delete next[vars.stepId];
          return next;
        });
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Failed to submit decision");
    },
  });

  const triggerActionMutation = useMutation({
    mutationFn: (input: { action: "toggle-schedule" | "test-trigger"; enabled?: boolean }) =>
      runTriggerAction({
        workspaceKey,
        workspaceId,
        cwd: effectiveCwd,
        filePath: activeFilePath,
        action: input.action,
        enabled: input.enabled,
        mode: runMode,
        provider: selectedProvider,
        doc: doc ?? undefined,
      }),
    onSuccess: (res, vars) => {
      setAutoScheduleEnabled(res.autoScheduleEnabled);
      void queryClient.invalidateQueries({ queryKey: ["agenticworkflow", "triggers"] });
      if (vars.action === "test-trigger") {
        setLogsExpanded(true);
        void queryClient.invalidateQueries({
          queryKey: ["agenticworkflow", "runState", workspaceKey],
        });
        toast.show(res.message || "Test trigger fired", { variant: "success" });
      } else {
        toast.show(
          res.message ||
            (res.autoScheduleEnabled ? "Auto-schedule enabled" : "Auto-schedule paused"),
          { variant: "info" },
        );
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Trigger action failed");
    },
  });

  const handleOpenAgent = useCallback(
    (agentId: string) => {
      if (navigation?.openAgent) {
        navigation.openAgent({ agentId, serverId: hostId });
        return;
      }
      if (typeof AgentChat === "function") {
        setInlineAgentId(agentId);
        return;
      }
      toast.show(`Agent ${agentId} is running on this host`, { variant: "info" });
    },
    [navigation, hostId, toast],
  );

  const flowLayout = useMemo(() => buildFlowLayout(doc, direction), [doc, direction]);

  const stepById = useMemo(() => {
    const map = new Map<string, { step: WorkflowStep; index: number }>();
    (doc?.steps ?? []).forEach((s, i) => map.set(s.id, { step: s, index: i }));
    return map;
  }, [doc]);

  useEffect(() => {
    if (!selectedStepId) return;
    if (!doc?.steps.some((s) => s.id === selectedStepId)) {
      setSelectedStepId(null);
    }
  }, [doc, selectedStepId]);

  // Detect step transitions to "running" -> notify Builder sync & trigger single-axis Flow auto-scroll
  useEffect(() => {
    const runId = activeSnapshot?.runId;
    if (runId !== prevRunIdRef.current) {
      prevRunIdRef.current = runId;
      prevStepStatusRef.current = {};
    }
    const statusMap = activeSnapshot?.stepStatus ?? {};
    let newlyRunningStepId: string | null = null;
    for (const [stepId, st] of Object.entries(statusMap)) {
      if (st === "running" && prevStepStatusRef.current[stepId] !== "running") {
        newlyRunningStepId = stepId;
        break;
      }
    }
    prevStepStatusRef.current = { ...statusMap };

    if (newlyRunningStepId) {
      setSelectedStepId(newlyRunningStepId);
      lastBuilderScrollStepRef.current = newlyRunningStepId;
      updateWorkspaceSync(workspaceKey, {
        selectedStepId: newlyRunningStepId,
        focusSource: "canvas",
      });
      requestFlowScroll(newlyRunningStepId);
    }
  }, [activeSnapshot?.runId, activeSnapshot?.stepStatus, workspaceKey, requestFlowScroll]);

  // Single-axis auto-scroll in Flow view (TD -> vertical ONLY, LR -> horizontal ONLY)
  useEffect(() => {
    if (!autoScrollRequest || viewMode !== "flow") return;
    const node = flowLayout.nodes.find((n) => n.id === autoScrollRequest.stepId);
    if (!node) return;
    const pad = compact ? 8 : 16;
    const { width: viewW, height: viewH } = flowViewportRef.current;
    const z = zoom;

    if (direction === "TD") {
      const rawY =
        viewH > 0
          ? pad + node.y * z - Math.max(24, (viewH - node.h * z) / 3)
          : pad + node.y * z - 24;
      const maxY = viewH > 0 ? Math.max(0, Math.round(flowLayout.totalHeight * z) + 32 - viewH) : rawY;
      const targetY = Math.max(0, Math.min(rawY, maxY));
      vScrollRef.current?.scrollTo({ y: targetY, animated: true });
    } else {
      const rawX =
        viewW > 0
          ? pad + node.x * z - Math.max(24, (viewW - node.w * z) / 3)
          : pad + node.x * z - 24;
      const maxX = viewW > 0 ? Math.max(0, Math.round(flowLayout.totalWidth * z) + 32 - viewW) : rawX;
      const targetX = Math.max(0, Math.min(rawX, maxX));
      hScrollRef.current?.scrollTo({ x: targetX, animated: true });
    }
  }, [autoScrollRequest, viewMode, direction, flowLayout, compact, zoom]);

  const kanbanColumns = useMemo(() => {
    const planned: Array<{ step: WorkflowStep; index: number }> = [];
    const ongoing: Array<{ step: WorkflowStep; index: number }> = [];
    const done: Array<{ step: WorkflowStep; index: number }> = [];
    (doc?.steps ?? []).forEach((step, index) => {
      const st = activeSnapshot?.stepStatus?.[step.id] ?? "idle";
      const bucket = kanbanColumnForStatus(st);
      const item = { step, index };
      if (bucket === "done") done.push(item);
      else if (bucket === "ongoing") ongoing.push(item);
      else planned.push(item);
    });
    return [
      {
        id: "planned" as const,
        title: "Planned",
        dotColor: theme.colors.foregroundMuted,
        emptyText: "No planned steps",
        items: planned,
      },
      {
        id: "ongoing" as const,
        title: "Ongoing",
        dotColor: theme.colors.accent,
        emptyText: "No ongoing steps",
        items: ongoing,
      },
      {
        id: "done" as const,
        title: "Done",
        dotColor: theme.colors.statusSuccess,
        emptyText: "No completed steps yet",
        items: done,
      },
    ];
  }, [doc?.steps, activeSnapshot?.stepStatus, theme.colors]);

  const triggerCount =
    (triggersQuery.data?.schedules.length ?? 0) + (triggersQuery.data?.webhooks.length ?? 0);

  const currentProviderObj: ProviderSummary | undefined = providers.find(
    (p) => p.id === selectedProvider,
  );
  const currentWorkflowSummary: WorkflowSummary | undefined = (
    listQuery.data?.files ?? []
  ).find((f) => f.filePath === activeFilePath);

  const [clearedLogsState, setClearedLogsState] = useState<{ runId?: string; count: number }>({
    runId: undefined,
    count: 0,
  });
  const rawLogs: RunLogEntry[] = activeSnapshot?.logs ?? [];
  const effectiveClearOffset =
    clearedLogsState.runId === activeSnapshot?.runId && clearedLogsState.count <= rawLogs.length
      ? clearedLogsState.count
      : 0;
  const logs: RunLogEntry[] = effectiveClearOffset > 0 ? rawLogs.slice(effectiveClearOffset) : rawLogs;
  const logScrollRef = useRef<ScrollView | null>(null);
  useEffect(() => {
    if (logsExpanded && logs.length > 0) {
      logScrollRef.current?.scrollToEnd({ animated: false });
    }
  }, [logs.length, logsExpanded]);

  const btnStyle = useCallback(
    (opts?: { primary?: boolean; danger?: boolean; active?: boolean }): ViewStyle => ({
      flexDirection: "row",
      alignItems: "center",
      gap: 5,
      paddingHorizontal: compact ? 8 : 10,
      paddingVertical: compact ? 5 : 6,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: opts?.danger
        ? theme.colors.statusDanger
        : opts?.primary
          ? theme.colors.accent
          : opts?.active
            ? theme.colors.accent
            : theme.colors.border,
      backgroundColor: opts?.danger
        ? theme.colors.statusDanger
        : opts?.primary
          ? theme.colors.accent
          : opts?.active
            ? theme.colors.surface2
            : theme.colors.surface1,
    }),
    [compact, theme.colors],
  );

  const btnTextStyle = useCallback(
    (opts?: { primary?: boolean; danger?: boolean; active?: boolean }): TextStyle => ({
      fontSize: compact ? 11 : 12,
      fontWeight: "600",
      color:
        opts?.primary || opts?.danger
          ? theme.colors.accentForeground
          : opts?.active
            ? theme.colors.accent
            : theme.colors.foreground,
    }),
    [compact, theme.colors],
  );

  const formatArtifactSize = (bytes?: number | null): string => {
    if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  const openStepFilesDrawer = (stepId: string) => {
    handleSelectStep(stepId);
    setFilesDrawerOpen(true);
  };

  const renderStepActions = (step: WorkflowStep, st: StepStatus) => {
    const stepAgent = activeSnapshot?.stepAgents?.[step.id];
    const inCount = (step.inputs || []).length;
    const outCount = (step.outputs || []).length;
    const hasArtifacts = inCount + outCount > 0;
    const filesBtn = hasArtifacts ? (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`View input and output files for ${step.name || step.id}`}
        onPress={() => openStepFilesDrawer(step.id)}
        style={{
          paddingVertical: 4,
          paddingHorizontal: 7,
          borderRadius: 6,
          backgroundColor:
            filesDrawerOpen && activeFilesStep?.id === step.id
              ? theme.colors.accent
              : theme.colors.surface2,
          borderWidth: 1,
          borderColor:
            filesDrawerOpen && activeFilesStep?.id === step.id
              ? theme.colors.accent
              : theme.colors.border,
          alignItems: "center",
        }}
      >
        <Text
          style={{
            fontSize: 10,
            fontWeight: "600",
            color:
              filesDrawerOpen && activeFilesStep?.id === step.id
                ? theme.colors.accentForeground
                : theme.colors.foregroundMuted,
          }}
        >
          {`Files ${inCount}/${outCount}`}
        </Text>
      </Pressable>
    ) : null;
    const humanPrompt =
      activeSnapshot?.humanPrompts?.[step.id]?.message ||
      step.verification?.find((v) => v.type === "human")?.message ||
      "Approve this step to continue?";
    const isWaitingHuman = st === "waiting_human";
    const isActiveStep = st === "running" || st === "blocked";

    if (isWaitingHuman) {
      return (
        <View
          style={{
            gap: 6,
            paddingTop: 4,
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
          }}
        >
          <Text
            style={{
              fontSize: 11,
              color: theme.colors.foreground,
            }}
          >
            {humanPrompt}
          </Text>
          <TextInput
            value={rejectComments[step.id] ?? ""}
            onChangeText={(text) =>
              setRejectComments((prev) => ({ ...prev, [step.id]: text }))
            }
            placeholder="Optional reject comment..."
            placeholderTextColor={theme.colors.foregroundMuted}
            style={{
              backgroundColor: theme.colors.surface2,
              borderWidth: 1,
              borderColor: theme.colors.border,
              borderRadius: 6,
              paddingHorizontal: 8,
              paddingVertical: 4,
              fontSize: 11,
              color: theme.colors.foreground,
            }}
          />
          <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
            <Pressable
              accessibilityRole="button"
              onPress={() =>
                humanDecisionMutation.mutate({
                  stepId: step.id,
                  decision: "approve",
                })
              }
              disabled={humanDecisionMutation.isPending}
              style={{
                flex: 1,
                paddingVertical: 5,
                paddingHorizontal: 8,
                borderRadius: 6,
                backgroundColor: theme.colors.statusSuccess,
                alignItems: "center",
              }}
            >
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: "700",
                  color: theme.colors.accentForeground,
                }}
              >
                ✓ Approve
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() =>
                humanDecisionMutation.mutate({
                  stepId: step.id,
                  decision: "reject",
                  comment: rejectComments[step.id]?.trim() || undefined,
                })
              }
              disabled={humanDecisionMutation.isPending}
              style={{
                flex: 1,
                paddingVertical: 5,
                paddingHorizontal: 8,
                borderRadius: 6,
                backgroundColor: theme.colors.statusDanger,
                alignItems: "center",
              }}
            >
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: "700",
                  color: theme.colors.accentForeground,
                }}
              >
                ✕ Reject
              </Text>
            </Pressable>
            {filesBtn}
        {stepAgent?.agentId && (
              <Pressable
                accessibilityRole="button"
                onPress={() => handleOpenAgent(stepAgent.agentId)}
                style={{
                  paddingVertical: 5,
                  paddingHorizontal: 8,
                  borderRadius: 6,
                  backgroundColor: theme.colors.surface2,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  alignItems: "center",
                }}
              >
                <Text
                  style={{
                    fontSize: 11,
                    fontWeight: "600",
                    color: theme.colors.accent,
                  }}
                >
                  ↗ Agent
                </Text>
              </Pressable>
            )}
          </View>
        </View>
      );
    }

    if (isActiveStep) {
      const canMarkManualDone =
        activeSnapshot?.mode === "live" || Boolean(stepAgent?.agentId);
      return (
        <View
          style={{
            flexDirection: "row",
            gap: 6,
            paddingTop: 4,
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
          }}
        >
          {stepAgent?.agentId ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => handleOpenAgent(stepAgent.agentId)}
              style={{
                flex: 1,
                paddingVertical: 4,
                paddingHorizontal: 8,
                borderRadius: 6,
                backgroundColor: theme.colors.surface2,
                borderWidth: 1,
                borderColor: theme.colors.accent,
                alignItems: "center",
              }}
            >
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: "700",
                  color: theme.colors.accent,
                }}
              >
                ↗ Open Agent
              </Text>
            </Pressable>
          ) : (
            <View
              style={{
                flex: 1,
                paddingVertical: 4,
                paddingHorizontal: 8,
                borderRadius: 6,
                backgroundColor: theme.colors.surface2,
                borderWidth: 1,
                borderColor:
                  st === "blocked" ? theme.colors.statusWarning : theme.colors.accent,
                alignItems: "center",
              }}
            >
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: "700",
                  color:
                    st === "blocked" ? theme.colors.statusWarning : theme.colors.accent,
                }}
              >
                {stepCardRunActionMeta(st).label}
              </Text>
            </View>
          )}
          {filesBtn}
          {canMarkManualDone && (
            <Pressable
              accessibilityRole="button"
              onPress={() =>
                markDoneMutation.mutate({ stepId: step.id, outcome: "passed" })
              }
              disabled={markDoneMutation.isPending}
              style={{
                paddingVertical: 4,
                paddingHorizontal: 9,
                borderRadius: 6,
                backgroundColor: theme.colors.statusSuccess,
                alignItems: "center",
              }}
            >
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: "700",
                  color: theme.colors.accentForeground,
                }}
              >
                ✓ Done
              </Text>
            </Pressable>
          )}
        </View>
      );
    }

    const actionMeta = stepCardRunActionMeta(st);
    const runBtnBorderColor =
      actionMeta.kind === "passed"
        ? theme.colors.statusSuccess
        : actionMeta.kind === "failed"
          ? theme.colors.statusDanger
          : theme.colors.border;
    const runBtnTextColor =
      actionMeta.kind === "passed"
        ? theme.colors.statusSuccess
        : actionMeta.kind === "failed"
          ? theme.colors.statusDanger
          : theme.colors.foreground;

    return (
      <View
        style={{
          flexDirection: "row",
          gap: 6,
          paddingTop: 4,
          borderTopWidth: 1,
          borderTopColor: theme.colors.border,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${actionMeta.label} (${step.name || step.id})`}
          onPress={() => runMutation.mutate({ startStepId: step.id })}
          disabled={runMutation.isPending}
          style={{
            flex: 1,
            paddingVertical: 4,
            paddingHorizontal: 8,
            borderRadius: 6,
            backgroundColor: theme.colors.surface2,
            borderWidth: 1,
            borderColor: runBtnBorderColor,
            alignItems: "center",
            opacity: runMutation.isPending ? 0.6 : 1,
          }}
        >
          <Text
            style={{
              fontSize: 11,
              fontWeight: "600",
              color: runBtnTextColor,
            }}
          >
            {actionMeta.label}
          </Text>
        </Pressable>
        {filesBtn}
        {stepAgent?.agentId && (
          <Pressable
            accessibilityRole="button"
            onPress={() => handleOpenAgent(stepAgent.agentId)}
            style={{
              paddingVertical: 4,
              paddingHorizontal: 8,
              borderRadius: 6,
              backgroundColor: theme.colors.surface2,
              borderWidth: 1,
              borderColor: theme.colors.accent,
              alignItems: "center",
            }}
          >
            <Text
              style={{
                fontSize: 11,
                fontWeight: "700",
                color: theme.colors.accent,
              }}
            >
              ↗ Agent
            </Text>
          </Pressable>
        )}
      </View>
    );
  };

  const renderKanbanColumn = (col: (typeof kanbanColumns)[number]) => (
    <View
      key={col.id}
      style={{
        flex: compact ? undefined : 1,
        width: compact ? 284 : undefined,
        minWidth: 0,
        minHeight: 0,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        overflow: "hidden",
      }}
    >
      {/* Column Header */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 12,
          paddingVertical: 10,
          backgroundColor: theme.colors.surface2,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <View
            style={{
              width: 8,
              height: 8,
              borderRadius: 4,
              backgroundColor: col.dotColor,
            }}
          />
          <Text
            style={{
              fontSize: 12,
              fontWeight: "700",
              color: theme.colors.foreground,
            }}
          >
            {col.title}
          </Text>
        </View>
        <View
          style={{
            paddingHorizontal: 8,
            paddingVertical: 2,
            borderRadius: 99,
            backgroundColor: theme.colors.surface1,
            borderWidth: 1,
            borderColor:
              col.id === "ongoing" && col.items.length > 0
                ? theme.colors.accent
                : theme.colors.border,
          }}
        >
          <Text
            style={{
              fontSize: 11,
              fontWeight: "700",
              color:
                col.id === "ongoing" && col.items.length > 0
                  ? theme.colors.accent
                  : theme.colors.foregroundMuted,
            }}
          >
            {col.items.length}
          </Text>
        </View>
      </View>

      {/* Column Body */}
      <ScrollView
        nestedScrollEnabled
        showsVerticalScrollIndicator
        style={{ flex: 1 }}
        contentContainerStyle={{
          padding: 10,
          gap: 10,
          flexGrow: 1,
        }}
      >
        {col.items.length === 0 ? (
          <View
            style={{
              borderRadius: 8,
              borderWidth: 1,
              borderStyle: "dashed",
              borderColor: theme.colors.border,
              paddingVertical: 24,
              paddingHorizontal: 12,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text
              style={{
                fontSize: 12,
                color: theme.colors.foregroundMuted,
                textAlign: "center",
              }}
            >
              {col.emptyText}
            </Text>
          </View>
        ) : (
          col.items.map(({ step, index }) => {
            const st = activeSnapshot?.stepStatus?.[step.id] ?? "idle";
            const meta = statusMeta(theme, st);
            const escalation = activeSnapshot?.stepEscalation?.[step.id];
            const isSelected = selectedStepId === step.id;
            const nextHint = stepNextHint(step, stepById);

            const isActiveStep = st === "running" || st === "blocked";

            return (
              <View
                key={step.id}
                style={{
                  position: "relative",
                  borderRadius: 10,
                  backgroundColor: theme.colors.surface0,
                  borderWidth: isSelected || st !== "idle" ? 1.5 : 1.25,
                  borderColor: isSelected ? theme.colors.accent : meta.borderColor,
                  padding: 10,
                  gap: 6,
                }}
              >
                <RunningPerimeterOverlay
                  active={isActiveStep}
                  color={st === "blocked" ? theme.colors.statusWarning : theme.colors.accent}
                  borderRadius={10}
                />
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Select step ${step.name || step.id}`}
                  onPress={() => handleSelectStep(step.id)}
                  style={{ gap: 6 }}
                >
                  {/* Header: Step # + Kicker + Status Badge */}
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                    }}
                  >
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 6,
                        flex: 1,
                        minWidth: 0,
                      }}
                    >
                      <View
                        style={{
                          paddingHorizontal: 5,
                          paddingVertical: 1,
                          borderRadius: 5,
                          backgroundColor: theme.colors.surface2,
                          borderWidth: 1,
                          borderColor: isSelected
                            ? theme.colors.accent
                            : theme.colors.border,
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 9,
                            fontWeight: "700",
                            color: isSelected
                              ? theme.colors.accent
                              : theme.colors.foregroundMuted,
                          }}
                        >
                          {`#${index + 1}`}
                        </Text>
                      </View>
                      <Text
                        numberOfLines={1}
                        style={{
                          flex: 1,
                          fontSize: 9,
                          fontWeight: "700",
                          letterSpacing: 0.4,
                          color: theme.colors.foregroundMuted,
                        }}
                      >
                        {stepKicker(step, index)}
                      </Text>
                    </View>
                    {Boolean(formatStepAssigneeBadge(step)) && (
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 3,
                          paddingHorizontal: 6,
                          paddingVertical: 2,
                          borderRadius: 99,
                          backgroundColor: theme.colors.surface2,
                          borderWidth: 1,
                          borderColor: theme.colors.border,
                          maxWidth: 96,
                        }}
                      >
                        <Icon name="User" size={9} color={theme.colors.foregroundMuted} />
                        <Text
                          numberOfLines={1}
                          style={{
                            fontSize: 9,
                            fontWeight: "600",
                            color: theme.colors.foreground,
                          }}
                        >
                          {formatStepAssigneeBadge(step)}
                        </Text>
                      </View>
                    )}
                    <View
                      style={{
                        paddingHorizontal: 6,
                        paddingVertical: 2,
                        borderRadius: 99,
                        backgroundColor: theme.colors.surface2,
                        borderWidth: 1,
                        borderColor: meta.borderColor,
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 9,
                          fontWeight: "700",
                          color: meta.color,
                        }}
                      >
                        {meta.label}
                      </Text>
                    </View>
                  </View>

                  {/* Title + Instruction Preview */}
                  <View style={{ gap: 2 }}>
                    <Text
                      numberOfLines={1}
                      style={{
                        fontSize: 13,
                        fontWeight: "700",
                        color: theme.colors.foreground,
                      }}
                    >
                      {step.name || step.id}
                    </Text>
                    <Text
                      numberOfLines={2}
                      style={{
                        fontSize: 11,
                        color: theme.colors.foregroundMuted,
                        lineHeight: 15,
                      }}
                    >
                      {kanbanStepPreview(step)}
                    </Text>
                  </View>

                  {/* Agent + Model + Escalation Meta */}
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      style={{
                        flex: 1,
                        fontSize: 10,
                        color: theme.colors.foregroundMuted,
                      }}
                    >
                      {stepAgentSummary(step, selectedProvider, providers)}
                    </Text>
                    {escalation && (
                      <Text
                        numberOfLines={1}
                        style={{
                          fontSize: 9,
                          fontWeight: "700",
                          color: theme.colors.statusWarning,
                        }}
                      >
                        {`↑ ${escalation.model || escalation.effort || `try ${escalation.attempt ?? ""}`}`}
                      </Text>
                    )}
                  </View>

                  {/* Next-step Hint */}
                  {nextHint && (
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 4,
                        paddingHorizontal: 6,
                        paddingVertical: 3,
                        borderRadius: 5,
                        backgroundColor: theme.colors.surface2,
                      }}
                    >
                      <Text
                        numberOfLines={1}
                        style={{
                          flex: 1,
                          fontSize: 10,
                          fontWeight: "600",
                          color: theme.colors.foregroundMuted,
                        }}
                      >
                        {nextHint}
                      </Text>
                    </View>
                  )}
                </Pressable>

                {renderStepActions(step, st)}
              </View>
            );
          })
        )}
      </ScrollView>
    </View>
  );

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      {/* Top Toolbar */}
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: compact ? 6 : 8,
          paddingHorizontal: compact ? 10 : 14,
          paddingVertical: compact ? 8 : 10,
          backgroundColor: theme.colors.surface1,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
        }}
      >
        {!hideWorkflowPicker && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Select workflow file"
            onPress={() => setFilePickerOpen(true)}
            style={btnStyle()}
          >
            <Icon name="GitBranch" size={14} color={theme.colors.accent} />
            <Text
              numberOfLines={1}
              style={{
                ...btnTextStyle(),
                maxWidth: compact ? 130 : 190,
              }}
            >
              {doc?.metadata?.name || currentWorkflowSummary?.name || "Select Workflow"}
            </Text>
            <Icon name="ChevronDown" size={12} color={theme.colors.foregroundMuted} />
          </Pressable>
        )}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Select provider"
          onPress={() => setProviderPickerOpen(true)}
          style={btnStyle()}
        >
          <Icon name="Cpu" size={13} color={theme.colors.foregroundMuted} />
          <Text numberOfLines={1} style={{ ...btnTextStyle(), maxWidth: compact ? 90 : 130 }}>
            {currentProviderObj?.name || selectedProvider || "Provider"}
          </Text>
          <Icon name="ChevronDown" size={12} color={theme.colors.foregroundMuted} />
        </Pressable>

        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            borderRadius: 6,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            overflow: "hidden",
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Top-down flow view"
            onPress={() => {
              setViewMode("flow");
              setDirection("TD");
            }}
            style={{
              paddingHorizontal: compact ? 7 : 9,
              paddingVertical: compact ? 5 : 6,
              backgroundColor:
                viewMode === "flow" && direction === "TD"
                  ? theme.colors.surface2
                  : theme.colors.surface1,
              borderRightWidth: 1,
              borderRightColor: theme.colors.border,
            }}
          >
            <Text style={btnTextStyle({ active: viewMode === "flow" && direction === "TD" })}>
              ↓ TD
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Left-to-right flow view"
            onPress={() => {
              setViewMode("flow");
              setDirection("LR");
            }}
            style={{
              paddingHorizontal: compact ? 7 : 9,
              paddingVertical: compact ? 5 : 6,
              backgroundColor:
                viewMode === "flow" && direction === "LR"
                  ? theme.colors.surface2
                  : theme.colors.surface1,
              borderRightWidth: 1,
              borderRightColor: theme.colors.border,
            }}
          >
            <Text style={btnTextStyle({ active: viewMode === "flow" && direction === "LR" })}>
              → LR
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Kanban board view"
            onPress={() => setViewMode("kanban")}
            style={{
              paddingHorizontal: compact ? 7 : 9,
              paddingVertical: compact ? 5 : 6,
              backgroundColor:
                viewMode === "kanban" ? theme.colors.surface2 : theme.colors.surface1,
            }}
          >
            <Text style={btnTextStyle({ active: viewMode === "kanban" })}>Kanban</Text>
          </Pressable>
        </View>

        {viewMode === "flow" && (
          <View
            style={{
              flexDirection: "row",
              borderRadius: 6,
              borderWidth: 1,
              borderColor: theme.colors.border,
              overflow: "hidden",
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Zoom out"
              onPress={() =>
                setZoom((z) =>
                  Math.max(
                    CANVAS_ZOOM_BOUNDS.min,
                    Math.round((z - CANVAS_ZOOM_BOUNDS.step) * 100) / 100,
                  ),
                )
              }
              style={{
                paddingHorizontal: compact ? 6 : 8,
                paddingVertical: compact ? 5 : 6,
                backgroundColor: theme.colors.surface1,
                borderRightWidth: 1,
                borderRightColor: theme.colors.border,
              }}
            >
              <Text style={btnTextStyle()}>−</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Reset zoom"
              onPress={() => setZoom(CANVAS_ZOOM_BOUNDS.defaultZoom)}
              style={{
                paddingHorizontal: compact ? 6 : 8,
                paddingVertical: compact ? 5 : 6,
                backgroundColor: theme.colors.surface1,
                borderRightWidth: 1,
                borderRightColor: theme.colors.border,
              }}
            >
              <Text style={btnTextStyle()}>{`${Math.round(zoom * 100)}%`}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Zoom in"
              onPress={() =>
                setZoom((z) =>
                  Math.min(
                    CANVAS_ZOOM_BOUNDS.max,
                    Math.round((z + CANVAS_ZOOM_BOUNDS.step) * 100) / 100,
                  ),
                )
              }
              style={{
                paddingHorizontal: compact ? 6 : 8,
                paddingVertical: compact ? 5 : 6,
                backgroundColor: theme.colors.surface1,
              }}
            >
              <Text style={btnTextStyle()}>+</Text>
            </Pressable>
          </View>
        )}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Toggle dry-run or live mode"
          onPress={() => setRunMode((m) => (m === "live" ? "dry-run" : "live"))}
          style={btnStyle({ active: runMode === "live" })}
        >
          <Text style={btnTextStyle({ active: runMode === "live" })}>
            {runMode === "live" ? "● Live" : "○ Dry"}
          </Text>
        </Pressable>

        {isRunning ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Stop workflow run"
            onPress={() => stopMutation.mutate()}
            disabled={stopMutation.isPending}
            style={btnStyle({ danger: true })}
          >
            <Text style={btnTextStyle({ danger: true })}>■ Stop</Text>
          </Pressable>
        ) : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Run workflow"
            onPress={() => runMutation.mutate({})}
            disabled={!doc || runMutation.isPending}
            style={[btnStyle({ primary: true }), !doc ? { opacity: 0.5 } : null]}
          >
            <Text style={btnTextStyle({ primary: true })}>
              {runMutation.isPending ? "Starting..." : "Run ▷"}
            </Text>
          </Pressable>
        )}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Reset run state and logs"
          onPress={() => resetRunMutation.mutate()}
          disabled={resetRunMutation.isPending}
          style={btnStyle()}
        >
          <Text style={btnTextStyle()}>↺</Text>
        </Pressable>

        {hasResumable && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Resume workflow from checkpoint"
            onPress={() => runMutation.mutate({ resume: true })}
            disabled={runMutation.isPending}
            style={btnStyle({ active: true })}
          >
            <Text style={btnTextStyle({ active: true })}>↻ Resume</Text>
          </Pressable>
        )}

        {/* Entry Trigger Controls Pill (Schedule Auto ON/OFF + Test, or Webhook Test) */}
        {doc?.steps?.[0]?.trigger?.type === "schedule" && (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              paddingHorizontal: 7,
              paddingVertical: 3,
              borderRadius: 8,
              backgroundColor: theme.colors.surface2,
              borderWidth: 1,
              borderColor: autoScheduleEnabled
                ? theme.colors.statusSuccess
                : theme.colors.border,
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                fontSize: compact ? 10 : 11,
                fontWeight: "700",
                color: theme.colors.statusWarning,
                fontFamily: "monospace",
                maxWidth: compact ? 84 : 124,
              }}
            >
              {`⏱ ${doc.steps[0].trigger.cron || "* * * * *"}`}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Toggle auto-schedule"
              onPress={() =>
                triggerActionMutation.mutate({
                  action: "toggle-schedule",
                  enabled: !autoScheduleEnabled,
                })
              }
              disabled={triggerActionMutation.isPending}
              style={{
                paddingHorizontal: 6,
                paddingVertical: 2,
                borderRadius: 5,
                backgroundColor: autoScheduleEnabled
                  ? theme.colors.statusSuccess
                  : theme.colors.surface1,
                borderWidth: 1,
                borderColor: autoScheduleEnabled
                  ? theme.colors.statusSuccess
                  : theme.colors.border,
              }}
            >
              <Text
                style={{
                  fontSize: 10,
                  fontWeight: "700",
                  color: autoScheduleEnabled
                    ? theme.colors.accentForeground
                    : theme.colors.foregroundMuted,
                }}
              >
                {autoScheduleEnabled ? "Auto ON" : "Auto OFF"}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Test schedule trigger"
              onPress={() => triggerActionMutation.mutate({ action: "test-trigger" })}
              disabled={isRunning || triggerActionMutation.isPending}
              style={{
                paddingHorizontal: 6,
                paddingVertical: 2,
                borderRadius: 5,
                backgroundColor: theme.colors.surface1,
                borderWidth: 1,
                borderColor: theme.colors.accent,
                opacity: isRunning ? 0.5 : 1,
              }}
            >
              <Text
                style={{
                  fontSize: 10,
                  fontWeight: "700",
                  color: theme.colors.accent,
                }}
              >
                Test
              </Text>
            </Pressable>
          </View>
        )}

        {doc?.steps?.[0]?.trigger?.type === "webhook" && (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              paddingHorizontal: 7,
              paddingVertical: 3,
              borderRadius: 8,
              backgroundColor: theme.colors.surface2,
              borderWidth: 1,
              borderColor: theme.colors.accent,
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                fontSize: compact ? 10 : 11,
                fontWeight: "700",
                color: theme.colors.accent,
                fontFamily: "monospace",
                maxWidth: compact ? 96 : 140,
              }}
            >
              {`⚡ ${doc.steps[0].trigger.path || `/webhooks/${doc.metadata?.id || "workflow"}`}`}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Test webhook trigger"
              onPress={() => triggerActionMutation.mutate({ action: "test-trigger" })}
              disabled={isRunning || triggerActionMutation.isPending}
              style={{
                paddingHorizontal: 6,
                paddingVertical: 2,
                borderRadius: 5,
                backgroundColor: theme.colors.accent,
                opacity: isRunning ? 0.5 : 1,
              }}
            >
              <Text
                style={{
                  fontSize: 10,
                  fontWeight: "700",
                  color: theme.colors.accentForeground,
                }}
              >
                Test
              </Text>
            </Pressable>
          </View>
        )}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="View discovered triggers"
          onPress={() => setTriggersModalOpen(true)}
          style={btnStyle()}
        >
          <Icon name="Clock" size={13} color={theme.colors.foregroundMuted} />
          <Text style={btnTextStyle()}>
            {compact ? `${triggerCount}` : `Triggers (${triggerCount})`}
          </Text>
        </Pressable>

        {onOpenBuilder && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Open workflow builder"
            onPress={() => onOpenBuilder(activeFilePath)}
            style={btnStyle()}
          >
            <Icon name="SlidersHorizontal" size={13} color={theme.colors.foreground} />
            <Text style={btnTextStyle()}>◧ Builder</Text>
          </Pressable>
        )}

        {!hideWorkflowPicker && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Refresh workflows"
            onPress={() => {
              void queryClient.invalidateQueries({ queryKey: ["agenticworkflow"] });
            }}
            style={btnStyle()}
          >
            <Icon name="RefreshCw" size={13} color={theme.colors.foregroundMuted} />
          </Pressable>
        )}
      </View>

      {/* Variables Bar */}
      {declaredVars.length > 0 && (
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 8,
            paddingHorizontal: compact ? 10 : 14,
            paddingVertical: 7,
            backgroundColor: theme.colors.surface1,
            borderBottomWidth: 1,
            borderBottomColor: theme.colors.border,
          }}
        >
          <Text
            style={{
              fontSize: 11,
              fontWeight: "700",
              color: theme.colors.foregroundMuted,
            }}
          >
            Variables:
          </Text>
          {declaredVars.map((varName) => {
            const opts = getVariableValueOptions(
              doc,
              varName,
              workspaceLists?.variableOptions,
              dynamicVarOptions,
            );
            const curVal = varValues[varName] ?? "";
            const varSrc = getVariableSource(doc, varName);
            return (
              <View
                key={varName}
                style={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  alignItems: "center",
                  gap: 6,
                  backgroundColor: theme.colors.surface2,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  borderRadius: 6,
                  paddingHorizontal: 8,
                  paddingVertical: 3,
                }}
              >
                <Text
                  style={{
                    fontSize: 11,
                    fontWeight: "600",
                    color: theme.colors.accent,
                  }}
                >
                  {`{${varName}}`}
                </Text>
                {opts.length > 0 && (
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4, alignItems: "center" }}>
                    {opts.map((opt) => {
                      const active = curVal === opt;
                      return (
                        <Pressable
                          key={opt}
                          accessibilityRole="button"
                          onPress={() =>
                            setVarValues((prev) => ({
                              ...prev,
                              [varName]: opt,
                            }))
                          }
                          style={{
                            paddingHorizontal: 6,
                            paddingVertical: 2,
                            borderRadius: 4,
                            borderWidth: 1,
                            borderColor: active ? theme.colors.accent : theme.colors.border,
                            backgroundColor: active ? theme.colors.accent : theme.colors.surface1,
                          }}
                        >
                          <Text
                            style={{
                              fontSize: 11,
                              fontWeight: active ? "700" : "500",
                              color: active ? theme.colors.accentForeground : theme.colors.foreground,
                            }}
                          >
                            {opt}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                )}
                <TextInput
                  value={curVal}
                  onChangeText={(text) =>
                    setVarValues((prev) => ({
                      ...prev,
                      [varName]: text,
                    }))
                  }
                  placeholder={opts.length > 0 ? "or custom…" : "value"}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={{
                    minWidth: compact ? 74 : 110,
                    paddingVertical: 2,
                    paddingHorizontal: 4,
                    fontSize: 12,
                    color: theme.colors.foreground,
                  }}
                />
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Browse folder for ${varName}`}
                  onPress={() =>
                    setVarFsPicker({
                      varName,
                      currentPath:
                        dynamicVarDirs?.[varName] ||
                        varSrc?.dir ||
                        doc?.workspace?.dir ||
                        effectiveCwd ||
                        "",
                    })
                  }
                  style={{
                    paddingHorizontal: 6,
                    paddingVertical: 2,
                    borderRadius: 4,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                  }}
                >
                  <Text style={{ fontSize: 11, color: theme.colors.foreground }}>📁</Text>
                </Pressable>
              </View>
            );
          })}
          {hasVarSources ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Rescan folders for variable options"
              onPress={() => void resolvedVarsQuery.refetch()}
              style={{
                paddingHorizontal: 7,
                paddingVertical: 4,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface2,
              }}
            >
              <Text style={{ fontSize: 11, fontWeight: "700", color: theme.colors.foreground }}>↻</Text>
            </Pressable>
          ) : null}
        </View>
      )}

      {/* Diagnostics Banner if load reported errors */}
      {(loadQuery.data?.diagnostics ?? []).filter((d) => d.severity === "error").length > 0 && (
        <View
          style={{
            paddingHorizontal: 14,
            paddingVertical: 6,
            backgroundColor: theme.colors.surface2,
            borderBottomWidth: 1,
            borderBottomColor: theme.colors.statusDanger,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
          }}
        >
          <Icon name="AlertTriangle" size={14} color={theme.colors.statusDanger} />
          <Text numberOfLines={1} style={{ flex: 1, fontSize: 12, color: theme.colors.statusDanger }}>
            {loadQuery.data!.diagnostics.filter((d) => d.severity === "error")[0]?.message}
          </Text>
        </View>
      )}

      {/* Main 2D Scrollable Workflow Graph */}
      <View style={{ flex: 1, minHeight: 0 }}>
        {listQuery.isLoading || loadQuery.isLoading ? (
          <View
            style={{
              flex: 1,
              alignItems: "center",
              justifyContent: "center",
              padding: 24,
            }}
          >
            <Text style={{ fontSize: 13, color: theme.colors.foregroundMuted }}>
              Loading workflow graph...
            </Text>
          </View>
        ) : !doc || doc.steps.length === 0 ? (
          <View
            style={{
              flex: 1,
              alignItems: "center",
              justifyContent: "center",
              padding: 24,
              gap: 10,
            }}
          >
            <Icon name="GitBranch" size={28} color={theme.colors.foregroundMuted} />
            <Text style={{ fontSize: 15, fontWeight: "700", color: theme.colors.foreground }}>
              No AgenticWorkflow selected
            </Text>
            <Text
              style={{
                fontSize: 12,
                color: theme.colors.foregroundMuted,
                textAlign: "center",
                maxWidth: 340,
              }}
            >
              Add a workflow YAML file in .agenticWorkflows/ or create one in the Workflow Builder.
            </Text>
            {onOpenBuilder && (
              <Pressable
                accessibilityRole="button"
                onPress={() => onOpenBuilder(activeFilePath)}
                style={btnStyle({ primary: true })}
              >
                <Text style={btnTextStyle({ primary: true })}>Open Workflow Builder</Text>
              </Pressable>
            )}
          </View>
        ) : viewMode === "kanban" ? (
          compact ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator
              style={{ flex: 1 }}
              contentContainerStyle={{
                padding: 10,
                gap: 10,
                flexGrow: 1,
              }}
            >
              {kanbanColumns.map(renderKanbanColumn)}
            </ScrollView>
          ) : (
            <View
              style={{
                flex: 1,
                flexDirection: "row",
                gap: 12,
                padding: 14,
                minHeight: 0,
              }}
            >
              {kanbanColumns.map(renderKanbanColumn)}
            </View>
          )
        ) : (
          <ScrollView
            ref={hScrollRef}
            horizontal
            showsHorizontalScrollIndicator
            contentContainerStyle={{ flexGrow: 1 }}
            style={{ flex: 1 }}
            onLayout={(e) => {
              const { width, height } = e.nativeEvent.layout;
              flowViewportRef.current = { width, height };
            }}
          >
            <ScrollView
              ref={vScrollRef}
              nestedScrollEnabled
              showsVerticalScrollIndicator
              contentContainerStyle={{
                padding: compact ? 8 : 16,
                minWidth: Math.round(flowLayout.totalWidth * zoom) + 32,
                minHeight: Math.round(flowLayout.totalHeight * zoom) + 32,
              }}
            >
              {(() => {
                const sc = (v: number) => Math.round(v * zoom);
                return (
              <View
                style={{
                  width: sc(flowLayout.totalWidth),
                  height: sc(flowLayout.totalHeight),
                  position: "relative",
                }}
              >
                {/* U-Loops (Retry Loops & Bypass/Skip Arrows) */}
                {flowLayout.primitives.uLoops.map((u, idx) => (
                  <View
                    key={`u-${idx}`}
                    style={uLoopStyle(
                      { ...u, x: sc(u.x), y: sc(u.y), w: sc(u.w), h: sc(u.h) },
                      toneColor(theme, u.tone),
                    )}
                  />
                ))}

                {/* Horizontal Lines */}
                {flowLayout.primitives.hLines.map((line, idx) => (
                  <View
                    key={`h-${idx}`}
                    style={hLineStyle(
                      { ...line, x: sc(line.x), y: sc(line.y), w: Math.max(2, sc(line.w)) },
                      toneColor(theme, line.tone),
                    )}
                  />
                ))}

                {/* Vertical Lines */}
                {flowLayout.primitives.vLines.map((line, idx) => (
                  <View
                    key={`v-${idx}`}
                    style={vLineStyle(
                      { ...line, x: sc(line.x), y: sc(line.y), h: Math.max(2, sc(line.h)) },
                      toneColor(theme, line.tone),
                    )}
                  />
                ))}

                {/* Bold Solid Triangle Arrowheads */}
                {flowLayout.primitives.arrows.map((a, idx) => (
                  <View
                    key={`a-${idx}`}
                    style={{
                      position: "absolute",
                      left: sc(a.x) - 8,
                      top: sc(a.y) - 8,
                      width: 16,
                      height: 16,
                      alignItems: "center",
                      justifyContent: "center",
                      pointerEvents: "none",
                    }}
                  >
                    <Text
                      style={{
                        fontSize: Math.max(9, Math.round(11 * zoom)),
                        fontWeight: "800",
                        lineHeight: Math.max(11, Math.round(13 * zoom)),
                        color: toneColor(theme, a.tone),
                      }}
                    >
                      {arrowGlyph(a.dir)}
                    </Text>
                  </View>
                ))}

                {/* Circular T Port Badges */}
                {flowLayout.primitives.ports.map((port: FlowPort, idx) => {
                  const sz = Math.max(14, sc(18));
                  const half = Math.round(sz / 2);
                  return (
                  <View
                    key={`port-${idx}`}
                    style={{
                      position: "absolute",
                      left: sc(port.cx) - half,
                      top: sc(port.cy) - half,
                      width: sz,
                      height: sz,
                      borderRadius: half,
                      backgroundColor: theme.colors.surface2,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      alignItems: "center",
                      justifyContent: "center",
                      pointerEvents: "none",
                    }}
                  >
                    <Text
                      style={{
                        fontSize: Math.max(7, Math.round(9 * zoom)),
                        fontWeight: "700",
                        color: theme.colors.foregroundMuted,
                      }}
                    >
                      {port.glyph}
                    </Text>
                  </View>
                  );
                })}

                {/* Edge Badges (max N, Parallel, or: ..., Join) */}
                {flowLayout.primitives.badges.map((badge: FlowBadge, idx) => {
                  const col = toneColor(theme, badge.tone);
                  const bw = sc(badge.w);
                  const bh = Math.max(16, sc(22));
                  return (
                    <View
                      key={`badge-${idx}`}
                      style={{
                        position: "absolute",
                        left: sc(badge.cx) - Math.round(bw / 2),
                        top: sc(badge.cy) - Math.round(bh / 2),
                        width: bw,
                        height: bh,
                        borderRadius: Math.round(bh / 2),
                        backgroundColor: theme.colors.surface1,
                        borderWidth: 1,
                        borderColor: col,
                        alignItems: "center",
                        justifyContent: "center",
                        paddingHorizontal: 5,
                        pointerEvents: "none",
                      }}
                    >
                      <Text
                        numberOfLines={1}
                        style={{
                          fontSize: Math.max(8, Math.round(10 * zoom)),
                          fontWeight: "700",
                          color: badge.tone === "pass" ? theme.colors.foreground : col,
                        }}
                      >
                        {badge.text}
                      </Text>
                    </View>
                  );
                })}

                {/* Start / End / Side Terminal Pills */}
                {flowLayout.primitives.pills.map((pill: FlowPill, idx) => (
                  <View
                    key={`pill-${idx}`}
                    style={{
                      position: "absolute",
                      left: sc(pill.x),
                      top: sc(pill.y),
                      width: sc(pill.w),
                      height: sc(pill.h),
                      borderRadius: Math.round(sc(pill.h) / 2),
                      backgroundColor: theme.colors.surface1,
                      borderWidth: 1.5,
                      borderColor: pillAccentColor(theme, pill),
                      alignItems: "center",
                      justifyContent: "center",
                      paddingHorizontal: 8,
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      style={{
                        fontSize: Math.max(8, Math.round(11 * zoom)),
                        fontWeight: "700",
                        color: pillTextColor(theme, pill),
                      }}
                    >
                      {pill.text}
                    </Text>
                  </View>
                ))}

                {/* Interactive Step Cards */}
                {flowLayout.nodes.map((node) => {
                  const entry = stepById.get(node.id);
                  if (!entry) return null;
                  const { step, index } = entry;
                  const st = activeSnapshot?.stepStatus?.[step.id] ?? "idle";
                  const meta = statusMeta(theme, st);
                  const escalation = activeSnapshot?.stepEscalation?.[step.id];
                  const isWaitingHuman = st === "waiting_human";
                  const isActiveStep = st === "running" || st === "blocked";
                  const isSelected = selectedStepId === step.id;

                  return (
                    <View
                      key={step.id}
                      style={{
                        position: "absolute",
                        left: sc(node.x),
                        top: sc(node.y),
                        width: sc(node.w),
                        minHeight: sc(node.h),
                        zIndex: isWaitingHuman ? 30 : isActiveStep ? 20 : isSelected ? 15 : 10,
                        borderRadius: Math.max(6, Math.round(10 * zoom)),
                        backgroundColor: theme.colors.surface1,
                        borderWidth: isSelected || st !== "idle" ? 1.5 : 1.25,
                        borderColor: isSelected ? theme.colors.accent : meta.borderColor,
                        padding: Math.max(6, Math.round(10 * zoom)),
                        justifyContent: "space-between",
                        gap: Math.max(4, Math.round(6 * zoom)),
                      }}
                    >
                      <RunningPerimeterOverlay
                        active={isActiveStep}
                        color={st === "blocked" ? theme.colors.statusWarning : theme.colors.accent}
                        borderRadius={Math.max(6, Math.round(10 * zoom))}
                      />
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`Select step ${step.name || step.id}`}
                        onPress={() => handleSelectStep(step.id)}
                        style={{ gap: 6 }}
                      >
                        {/* Header: Kicker + Status */}
                        <View
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 6,
                          }}
                        >
                          <Text
                            numberOfLines={1}
                            style={{
                              flex: 1,
                              fontSize: 9,
                              fontWeight: "700",
                              letterSpacing: 0.4,
                              color: theme.colors.foregroundMuted,
                            }}
                          >
                            {stepKicker(step, index)}
                          </Text>
                          {Boolean(formatStepAssigneeBadge(step)) && (
                            <View
                              style={{
                                flexDirection: "row",
                                alignItems: "center",
                                gap: 3,
                                paddingHorizontal: 5,
                                paddingVertical: 1.5,
                                borderRadius: 99,
                                backgroundColor: theme.colors.surface2,
                                borderWidth: 1,
                                borderColor: theme.colors.border,
                                maxWidth: 88,
                              }}
                            >
                              <Icon name="User" size={9} color={theme.colors.foregroundMuted} />
                              <Text
                                numberOfLines={1}
                                style={{
                                  fontSize: 9,
                                  fontWeight: "600",
                                  color: theme.colors.foreground,
                                }}
                              >
                                {formatStepAssigneeBadge(step)}
                              </Text>
                            </View>
                          )}
                          <View
                            style={{
                              paddingHorizontal: 6,
                              paddingVertical: 2,
                              borderRadius: 99,
                              backgroundColor: theme.colors.surface2,
                              borderWidth: 1,
                              borderColor: meta.borderColor,
                            }}
                          >
                            <Text
                              style={{
                                fontSize: 9,
                                fontWeight: "700",
                                color: meta.color,
                              }}
                            >
                              {meta.label}
                            </Text>
                          </View>
                        </View>

                        {/* Title + Preview */}
                        <View style={{ gap: 2 }}>
                          <Text
                            numberOfLines={1}
                            style={{
                              fontSize: 13,
                              fontWeight: "700",
                              color: theme.colors.foreground,
                            }}
                          >
                            {step.name || step.id}
                          </Text>
                          <Text
                            numberOfLines={2}
                            style={{
                              fontSize: 11,
                              color: theme.colors.foregroundMuted,
                              lineHeight: 14,
                            }}
                          >
                            {stepPreviewText(step)}
                          </Text>
                        </View>

                        {/* Executor & Escalation Meta */}
                        <View
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 6,
                          }}
                        >
                          <Text
                            numberOfLines={1}
                            style={{
                              flex: 1,
                              fontSize: 10,
                              color: theme.colors.foregroundMuted,
                            }}
                          >
                            {stepAgentSummary(step, selectedProvider, providers)}
                          </Text>
                          {escalation && (
                            <Text
                              numberOfLines={1}
                              style={{
                                fontSize: 9,
                                fontWeight: "700",
                                color: theme.colors.statusWarning,
                              }}
                            >
                              {`↑ ${escalation.model || escalation.effort || `try ${escalation.attempt ?? ""}`}`}
                            </Text>
                          )}
                        </View>
                      </Pressable>

                      {renderStepActions(step, st)}
                    </View>
                  );
                })}
              </View>
                );
              })()}
            </ScrollView>
          </ScrollView>
        )}
      </View>

      {/* Step Input/Output Files Drawer */}
      {doc && activeFilesStep && (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
          }}
        >
          <Pressable
            accessibilityRole="button"
            onPress={() => setFilesDrawerOpen((v) => !v)}
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingHorizontal: compact ? 10 : 14,
              paddingVertical: 7,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
              <Icon name="FolderGit2" size={13} color={theme.colors.foregroundMuted} />
              <Text
                numberOfLines={1}
                style={{ fontSize: 12, fontWeight: "700", color: theme.colors.foreground }}
              >
                {`Step Files · ${activeFilesStep.name || activeFilesStep.id}`}
              </Text>
              <View
                style={{
                  paddingHorizontal: 6,
                  paddingVertical: 1,
                  borderRadius: 99,
                  backgroundColor: theme.colors.surface2,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                }}
              >
                <Text style={{ fontSize: 10, fontWeight: "600", color: theme.colors.foregroundMuted }}>
                  {`In ${(activeFilesStep.inputs || []).length} · Out ${(activeFilesStep.outputs || []).length}`}
                </Text>
              </View>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              {filesDrawerOpen && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Refresh step files"
                  onPress={(e) => {
                    e.stopPropagation?.();
                    void artifactsQuery.refetch();
                  }}
                  style={{
                    paddingHorizontal: 7,
                    paddingVertical: 2,
                    borderRadius: 5,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface2,
                  }}
                >
                  <Text style={{ fontSize: 10, fontWeight: "600", color: theme.colors.foregroundMuted }}>
                    {artifactsQuery.isFetching ? "Refreshing…" : "Refresh"}
                  </Text>
                </Pressable>
              )}
              <Icon
                name={filesDrawerOpen ? "ChevronDown" : "ChevronUp"}
                size={14}
                color={theme.colors.foregroundMuted}
              />
            </View>
          </Pressable>

          {filesDrawerOpen && (
            <ScrollView
              style={{
                maxHeight: compact ? 165 : 210,
                borderTopWidth: 1,
                borderTopColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              }}
              contentContainerStyle={{ padding: 10, gap: 10 }}
            >
              {artifactsQuery.isLoading ? (
                <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                  Checking input & output files on disk…
                </Text>
              ) : (
                (["input", "output"] as const).map((kind) => {
                  const list =
                    kind === "input"
                      ? (artifactsQuery.data?.inputs ?? [])
                      : (artifactsQuery.data?.outputs ?? []);
                  return (
                    <View key={kind} style={{ gap: 5 }}>
                      <Text
                        style={{
                          fontSize: 10,
                          fontWeight: "700",
                          color: theme.colors.foregroundMuted,
                          textTransform: "uppercase",
                        }}
                      >
                        {kind === "input"
                          ? `Input Files (${list.length})`
                          : `Output Files (${list.length})`}
                      </Text>
                      {list.length === 0 ? (
                        <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                          {kind === "input" ? "No input files declared." : "No output files declared."}
                        </Text>
                      ) : (
                        list.map((art, aIdx) => {
                          const sz = formatArtifactSize(art.sizeBytes);
                          const badgeColor = art.exists
                            ? theme.colors.statusSuccess
                            : kind === "input" && art.required === false
                              ? theme.colors.foregroundMuted
                              : theme.colors.statusWarning;
                          const badgeText = art.exists
                            ? sz
                              ? `✓ ${sz}`
                              : "✓ Exists"
                            : kind === "input" && art.required === false
                              ? "○ Optional"
                              : "○ Missing";
                          return (
                            <Pressable
                              key={`${kind}-${art.name}-${aIdx}`}
                              accessibilityRole="button"
                              onPress={() => setPreviewArtifact({ kind, info: art })}
                              style={{
                                flexDirection: "row",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: 8,
                                paddingHorizontal: 10,
                                paddingVertical: 7,
                                borderRadius: 7,
                                borderWidth: 1,
                                borderColor: theme.colors.border,
                                backgroundColor: theme.colors.surface1,
                              }}
                            >
                              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                                  <Text
                                    numberOfLines={1}
                                    style={{
                                      fontSize: 12,
                                      fontWeight: "700",
                                      color: theme.colors.foreground,
                                    }}
                                  >
                                    {art.displayName || art.name}
                                  </Text>
                                  {art.mode === "update" && (
                                    <Text
                                      style={{
                                        fontSize: 9,
                                        fontWeight: "700",
                                        color: theme.colors.accent,
                                      }}
                                    >
                                      update
                                    </Text>
                                  )}
                                  {art.from ? (
                                    <Text
                                      numberOfLines={1}
                                      style={{
                                        fontSize: 9,
                                        color: theme.colors.foregroundMuted,
                                      }}
                                    >
                                      {`← ${art.from}`}
                                    </Text>
                                  ) : null}
                                </View>
                                <Text
                                  numberOfLines={1}
                                  style={{
                                    fontSize: 10,
                                    fontFamily: "monospace",
                                    color: theme.colors.foregroundMuted,
                                  }}
                                >
                                  {art.relativePath || art.resolvedPath}
                                </Text>
                              </View>
                              <View
                                style={{
                                  paddingHorizontal: 7,
                                  paddingVertical: 2,
                                  borderRadius: 99,
                                  backgroundColor: theme.colors.surface2,
                                  borderWidth: 1,
                                  borderColor: badgeColor,
                                }}
                              >
                                <Text
                                  style={{
                                    fontSize: 10,
                                    fontWeight: "700",
                                    color: badgeColor,
                                  }}
                                >
                                  {badgeText}
                                </Text>
                              </View>
                            </Pressable>
                          );
                        })
                      )}
                    </View>
                  );
                })
              )}
            </ScrollView>
          )}
        </View>
      )}

      {/* Bottom Execution Log Console */}
      <View
        style={{
          borderTopWidth: 1,
          borderTopColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        }}
      >
        <Pressable
          accessibilityRole="button"
          onPress={() => setLogsExpanded((v) => !v)}
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: compact ? 10 : 14,
            paddingVertical: 7,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Icon name="Terminal" size={13} color={theme.colors.foregroundMuted} />
            <Text style={{ fontSize: 12, fontWeight: "700", color: theme.colors.foreground }}>
              Execution Log
            </Text>
            <View
              style={{
                paddingHorizontal: 6,
                paddingVertical: 1,
                borderRadius: 99,
                backgroundColor: theme.colors.surface2,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Text style={{ fontSize: 10, fontWeight: "600", color: theme.colors.foregroundMuted }}>
                {`${activeSnapshot?.status ?? "idle"} · ${logs.length}`}
              </Text>
            </View>
            {subState.status === "error" && (
              <Text style={{ fontSize: 10, color: theme.colors.statusWarning }}>
                stream disconnected
              </Text>
            )}
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            {logs.length > 0 && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Clear execution log"
                onPress={(e) => {
                  e.stopPropagation?.();
                  setClearedLogsState({ runId: activeSnapshot?.runId, count: rawLogs.length });
                }}
                style={{
                  paddingHorizontal: 7,
                  paddingVertical: 2,
                  borderRadius: 5,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface2,
                }}
              >
                <Text style={{ fontSize: 10, fontWeight: "600", color: theme.colors.foregroundMuted }}>
                  Clear
                </Text>
              </Pressable>
            )}
            <Icon
              name={logsExpanded ? "ChevronDown" : "ChevronUp"}
              size={14}
              color={theme.colors.foregroundMuted}
            />
          </View>
        </Pressable>

        {logsExpanded && (
          <ScrollView
            ref={logScrollRef}
            style={{
              maxHeight: compact ? 120 : 156,
              borderTopWidth: 1,
              borderTopColor: theme.colors.border,
              backgroundColor: theme.colors.surface0,
            }}
            contentContainerStyle={{ padding: 10, gap: 4 }}
          >
            {logs.length === 0 ? (
              <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                Ready. Press Run ▷ or Run step ▷ to execute this workflow.
              </Text>
            ) : (
              logs.map((entry, idx) => {
                const col =
                  entry.level === "error"
                    ? theme.colors.statusDanger
                    : entry.level === "warn"
                      ? theme.colors.statusWarning
                      : entry.level === "success"
                        ? theme.colors.statusSuccess
                        : theme.colors.foreground;
                return (
                  <View key={`${entry.ts}-${idx}`} style={{ flexDirection: "row", gap: 6 }}>
                    <Text
                      style={{
                        fontSize: 10,
                        color: theme.colors.foregroundMuted,
                        fontFamily: "monospace",
                      }}
                    >
                      {formatLogTime(entry.ts)}
                    </Text>
                    {entry.stepId ? (
                      <Text
                        style={{
                          fontSize: 10,
                          fontWeight: "700",
                          color: theme.colors.accent,
                          fontFamily: "monospace",
                        }}
                      >
                        {`[${entry.stepId}]`}
                      </Text>
                    ) : null}
                    <Text
                      style={{
                        flex: 1,
                        fontSize: 11,
                        color: col,
                      }}
                    >
                      {entry.msg}
                    </Text>
                  </View>
                );
              })
            )}
          </ScrollView>
        )}
      </View>

      {/* Workflow File Picker Modal */}
      <Modal
        open={Boolean(previewArtifact)}
        onOpenChange={(open) => {
          if (!open) setPreviewArtifact(null);
        }}
        title={
          previewArtifact
            ? `${previewArtifact.kind === "input" ? "Input" : "Output"}: ${previewArtifact.info.displayName || previewArtifact.info.name}`
            : "File Preview"
        }
      >
        <Modal.Content>
        {previewArtifact && (
          <View style={{ gap: 10, minHeight: 220, maxHeight: 520 }}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 7,
                backgroundColor: theme.colors.surface2,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Text
                selectable
                numberOfLines={2}
                style={{
                  flex: 1,
                  fontSize: 11,
                  fontFamily: "monospace",
                  color: theme.colors.foregroundMuted,
                }}
              >
                {previewArtifact.info.resolvedPath}
              </Text>
              <Pressable
                accessibilityRole="button"
                onPress={() => void artifactPreviewQuery.refetch()}
                style={{
                  paddingHorizontal: 8,
                  paddingVertical: 4,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                }}
              >
                <Text style={{ fontSize: 10, fontWeight: "600", color: theme.colors.foreground }}>
                  Reload
                </Text>
              </Pressable>
            </View>

            {artifactPreviewQuery.isLoading ? (
              <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
                Loading file…
              </Text>
            ) : !artifactPreviewQuery.data?.exists ? (
              <View
                style={{
                  padding: 14,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.statusWarning,
                  backgroundColor: theme.colors.surface2,
                  gap: 4,
                }}
              >
                <Text style={{ fontSize: 12, fontWeight: "700", color: theme.colors.statusWarning }}>
                  File not found on disk yet
                </Text>
                <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                  Expected path: {previewArtifact.info.resolvedPath}
                </Text>
              </View>
            ) : artifactPreviewQuery.data?.isBinary ? (
              <View
                style={{
                  padding: 14,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface2,
                  gap: 4,
                }}
              >
                <Text style={{ fontSize: 12, fontWeight: "700", color: theme.colors.foreground }}>
                  Binary file ({formatArtifactSize(artifactPreviewQuery.data.sizeBytes) || "present on disk"})
                </Text>
                <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                  Text preview is not available for binary files. Path is selectable above.
                </Text>
              </View>
            ) : (
              <View style={{ flex: 1, minHeight: 180, maxHeight: 420, gap: 6 }}>
                {artifactPreviewQuery.data?.truncated && (
                  <Text style={{ fontSize: 10, color: theme.colors.statusWarning }}>
                    Showing first 256 KB ({formatArtifactSize(artifactPreviewQuery.data.sizeBytes)} total).
                  </Text>
                )}
                <ScrollView
                  style={{
                    flex: 1,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                  }}
                  contentContainerStyle={{ padding: 10 }}
                >
                  <Text
                    selectable
                    style={{
                      fontSize: 11,
                      lineHeight: 16,
                      fontFamily: "monospace",
                      color: theme.colors.foreground,
                    }}
                  >
                    {artifactPreviewQuery.data?.content || "(empty file)"}
                  </Text>
                </ScrollView>
              </View>
            )}
          </View>
        )}
        </Modal.Content>
      </Modal>
      <WorkflowPickerModal
        theme={theme}
        title="Select Workflow"
        open={filePickerOpen}
        onOpenChange={setFilePickerOpen}
        files={listQuery.data?.files ?? []}
        folder={listQuery.data?.folder}
        selectedFilePath={activeFilePath}
        onSelect={(wf) => {
          setSyncedDraft(null);
          setSelectedFilePath(wf.filePath);
          updateWorkspaceSync(workspaceKey, {
            doc: undefined,
            filePath: wf.filePath,
            dirty: false,
            focusSource: "canvas",
          });
        }}
      />

      {/* Provider Picker Modal */}
      <ProviderPickerModal
        theme={theme}
        title="Select Agent Provider"
        open={providerPickerOpen}
        onOpenChange={setProviderPickerOpen}
        providers={providers}
        selectedProvider={selectedProvider}
        onSelect={(p) => {
          setSelectedProvider(p.id);
          updateWorkspaceSync(workspaceKey, { selectedProvider: p.id });
        }}
      />

      {/* Discovered Triggers Modal */}
      <Modal
        title="Discovered Triggers"
        open={triggersModalOpen}
        onOpenChange={setTriggersModalOpen}
      >
        <Modal.Content>
          <View style={{ gap: 14 }}>
            <View style={{ gap: 6 }}>
              <Text style={{ fontSize: 13, fontWeight: "700", color: theme.colors.foreground }}>
                Schedules ({triggersQuery.data?.schedules.length ?? 0})
              </Text>
              {(triggersQuery.data?.schedules ?? []).length === 0 ? (
                <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
                  No scheduled triggers discovered in this workspace.
                </Text>
              ) : (
                (triggersQuery.data?.schedules ?? []).map((sch, idx) => (
                  <View
                    key={`${sch.workflowId}-${sch.stepId}-${idx}`}
                    style={{
                      padding: 10,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                      gap: 2,
                    }}
                  >
                    <Text style={{ fontSize: 12, fontWeight: "700", color: theme.colors.foreground }}>
                      {`${sch.workflowName} · ${sch.stepId}`}
                    </Text>
                    <Text
                      style={{
                        fontSize: 11,
                        color: theme.colors.accent,
                        fontFamily: "monospace",
                      }}
                    >
                      {sch.timezone ? `${sch.cron} (${sch.timezone})` : sch.cron}
                    </Text>
                  </View>
                ))
              )}
            </View>

            <View style={{ gap: 6 }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <Text style={{ fontSize: 13, fontWeight: "700", color: theme.colors.foreground }}>
                  Webhooks ({triggersQuery.data?.webhooks.length ?? 0})
                </Text>
                {triggersQuery.data?.webhookBaseUrl ? (
                  <Text
                    selectable
                    style={{
                      fontSize: 10,
                      color: theme.colors.statusSuccess,
                      fontFamily: "monospace",
                    }}
                  >
                    {`Listening · ${triggersQuery.data.webhookBaseUrl}`}
                  </Text>
                ) : null}
              </View>
              {(triggersQuery.data?.webhooks ?? []).length === 0 ? (
                <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
                  No webhook triggers discovered in this workspace.
                </Text>
              ) : (
                (triggersQuery.data?.webhooks ?? []).map((wh, idx) => {
                  const baseUrl = triggersQuery.data?.webhookBaseUrl;
                  const normalizedPath = wh.path.startsWith("/") ? wh.path : `/${wh.path}`;
                  const fullUrl = baseUrl ? `${baseUrl}${normalizedPath}` : null;
                  return (
                    <View
                      key={`${wh.workflowId}-${wh.stepId}-${idx}`}
                      style={{
                        padding: 10,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surface1,
                        gap: 3,
                      }}
                    >
                      <Text style={{ fontSize: 12, fontWeight: "700", color: theme.colors.foreground }}>
                        {`${wh.workflowName} · ${wh.stepId}`}
                      </Text>
                      <Text
                        selectable
                        style={{
                          fontSize: 11,
                          color: theme.colors.accent,
                          fontFamily: "monospace",
                        }}
                      >
                        {fullUrl
                          ? `POST ${fullUrl}${wh.event ? ` (${wh.event})` : ""}`
                          : wh.event
                            ? `${wh.path} (${wh.event})`
                            : wh.path}
                      </Text>
                    </View>
                  );
                })
              )}
            </View>
          </View>
        </Modal.Content>
      </Modal>

      {/* Inline AgentChat Fallback Modal */}
      <Modal
        title="Step Agent"
        open={Boolean(inlineAgentId)}
        onOpenChange={(open) => {
          if (!open) setInlineAgentId(null);
        }}
      >
        <Modal.Content scrollable={false} style={{ height: 480 }}>
          {inlineAgentId && typeof AgentChat === "function" ? (
            <AgentChat agentId={inlineAgentId} hostId={hostId} />
          ) : null}
        </Modal.Content>
      </Modal>

      <Modal
        title={varFsPicker ? `Pick folder for {${varFsPicker.varName}}` : "Pick folder"}
        open={Boolean(varFsPicker)}
        onOpenChange={(open) => {
          if (!open) setVarFsPicker(null);
        }}
      >
        <Modal.Content>
          <View style={{ gap: 10 }}>
            <Text
              numberOfLines={2}
              style={{
                fontSize: 11,
                fontFamily: "monospace",
                color: theme.colors.foregroundMuted,
              }}
            >
              {varFsListQuery.data?.path || varFsPicker?.currentPath || effectiveCwd || ""}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {varFsListQuery.data?.parent ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() =>
                    setVarFsPicker((prev) =>
                      prev && varFsListQuery.data?.parent
                        ? { ...prev, currentPath: varFsListQuery.data.parent }
                        : prev,
                    )
                  }
                  style={{
                    paddingHorizontal: 8,
                    paddingVertical: 5,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface2,
                  }}
                >
                  <Text style={{ fontSize: 11.5, color: theme.colors.foreground }}>↑ Up</Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  const chosen = varFsListQuery.data?.path || varFsPicker?.currentPath || "";
                  const folderName = extractPathBasename(chosen);
                  if (varFsPicker && folderName) {
                    setVarValues((prev) => ({ ...prev, [varFsPicker.varName]: folderName }));
                  }
                  setVarFsPicker(null);
                }}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 5,
                  borderRadius: 6,
                  backgroundColor: theme.colors.accent,
                }}
              >
                <Text style={{ fontSize: 11.5, fontWeight: "700", color: theme.colors.accentForeground }}>
                  Use this folder name
                </Text>
              </Pressable>
            </View>
            <ScrollView style={{ maxHeight: 260 }} contentContainerStyle={{ gap: 4 }}>
              {(varFsListQuery.data?.entries ?? [])
                .filter((ent) => ent.type === "dir")
                .map((ent) => (
                  <View
                    key={ent.path}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      paddingHorizontal: 8,
                      paddingVertical: 6,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                    }}
                  >
                    <Pressable
                      accessibilityRole="button"
                      onPress={() =>
                        setVarFsPicker((prev) =>
                          prev ? { ...prev, currentPath: ent.path } : prev,
                        )
                      }
                      style={{ flex: 1 }}
                    >
                      <Text numberOfLines={1} style={{ fontSize: 12, color: theme.colors.foreground }}>
                        📁 {ent.name}
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => {
                        if (varFsPicker) {
                          setVarValues((prev) => ({ ...prev, [varFsPicker.varName]: ent.name }));
                        }
                        setVarFsPicker(null);
                      }}
                      style={{
                        paddingHorizontal: 8,
                        paddingVertical: 3,
                        borderRadius: 5,
                        backgroundColor: theme.colors.surface2,
                        borderWidth: 1,
                        borderColor: theme.colors.accent,
                      }}
                    >
                      <Text style={{ fontSize: 11, fontWeight: "700", color: theme.colors.accent }}>
                        Select
                      </Text>
                    </Pressable>
                  </View>
                ))}
            </ScrollView>
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}

export function WorkflowCanvasPanel({
  theme,
  layout,
  host,
  workspaceId,
  params,
  tab,
  navigation,
}: PluginWorkspacePanelProps<WorkflowPanelParams>) {
  const cwd = useWorkspace(workspaceId, (w) => w.directory) ?? undefined;
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const { setTitle } = tab;

  const handleOpenBuilder = useCallback(
    (filePath?: string) => {
      const target = {
        panelId: "workflow-builder",
        params: filePath ? { filePath } : undefined,
      };
      if (layout.compact) {
        workspaceLayout.open(target);
        return;
      }
      try {
        workspaceLayout.open(target, { placement: { type: "beside" } });
      } catch {
        workspaceLayout.open(target);
      }
    },
    [workspaceLayout, layout.compact],
  );

  return (
    <WorkflowCanvasCore
      theme={theme}
      layout={layout}
      hostId={host.id}
      workspaceId={workspaceId}
      cwd={cwd}
      initialFilePath={params?.filePath}
      navigation={navigation}
      onOpenBuilder={handleOpenBuilder}
      onTabTitleChange={setTitle}
    />
  );
}

function WorkspaceOptionRow({
  workspaceId,
  selected,
  theme,
  onSelect,
}: {
  workspaceId: string;
  selected: boolean;
  theme: PluginTheme;
  onSelect: (id: string) => void;
}) {
  const info = useWorkspace(workspaceId, (w) => ({
    name: w.title || w.name,
    directory: w.directory,
  }));
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => onSelect(workspaceId)}
      style={{
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: selected ? theme.colors.accent : theme.colors.border,
        backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
        gap: 2,
      }}
    >
      <Text style={{ fontSize: 13, fontWeight: "700", color: theme.colors.foreground }}>
        {info?.name || workspaceId}
      </Text>
      {info?.directory ? (
        <Text numberOfLines={1} style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
          {info.directory}
        </Text>
      ) : null}
    </Pressable>
  );
}

function ScopedScreenCanvas({
  workspaceId,
  theme,
  layout,
  host,
  filePath,
  navigation,
  onOpenBuilder,
}: PluginScreenProps & {
  workspaceId: string;
  filePath?: string;
  onOpenBuilder: (filePath?: string) => void;
}) {
  const wsInfo = useWorkspace(workspaceId, (w) => ({
    directory: w.directory,
    name: w.title || w.name,
  }));
  return (
    <WorkflowCanvasCore
      theme={theme}
      layout={layout}
      hostId={host.id}
      workspaceId={workspaceId}
      cwd={wsInfo?.directory}
      initialFilePath={filePath}
      navigation={navigation}
      onOpenBuilder={onOpenBuilder}
    />
  );
}

function ScopedScreenBuilder({
  workspaceId,
  theme,
  layout,
  filePath,
  onOpenCanvas,
}: {
  workspaceId: string;
  theme: PluginTheme;
  layout: PluginScreenProps["layout"];
  filePath?: string;
  onOpenCanvas: (filePath?: string) => void;
}) {
  const wsInfo = useWorkspace(workspaceId, (w) => ({
    directory: w.directory,
    name: w.title || w.name,
  }));
  return (
    <WorkflowBuilderCore
      theme={theme}
      layout={layout}
      workspaceId={workspaceId}
      cwd={wsInfo?.directory}
      initialFilePath={filePath}
      onOpenCanvas={onOpenCanvas}
    />
  );
}

export function WorkflowCanvasScreen(props: PluginScreenProps) {
  const { theme, layout, params } = props;
  const workspaceRefs = useWorkspaces();
  const [selectedWsId, setSelectedWsId] = useState<string | undefined>(params.workspaceId);
  const [wsPickerOpen, setWsPickerOpen] = useState(false);
  const [screenMode, setScreenMode] = useState<"canvas" | "builder">("canvas");
  const [activeFilePath, setActiveFilePath] = useState<string | undefined>(params.filePath);

  useEffect(() => {
    if (selectedWsId && workspaceRefs.some((w) => w.id === selectedWsId)) return;
    if (workspaceRefs.length > 0) {
      setSelectedWsId(workspaceRefs[0].id);
    }
  }, [workspaceRefs, selectedWsId]);

  const activeWsId = selectedWsId ?? workspaceRefs[0]?.id;

  const openBuilderInScreen = useCallback((fp?: string) => {
    setActiveFilePath(fp);
    setScreenMode("builder");
  }, []);

  const openCanvasInScreen = useCallback((fp?: string) => {
    setActiveFilePath(fp);
    setScreenMode("canvas");
  }, []);

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      {workspaceRefs.length > 1 && (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: layout.compact ? 10 : 14,
            paddingVertical: 6,
            backgroundColor: theme.colors.surface1,
            borderBottomWidth: 1,
            borderBottomColor: theme.colors.border,
          }}
        >
          <Text style={{ fontSize: 11, fontWeight: "700", color: theme.colors.foregroundMuted }}>
            Workspace
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => setWsPickerOpen(true)}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingHorizontal: 10,
              paddingVertical: 4,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
            }}
          >
            <Icon name="FolderGit2" size={13} color={theme.colors.accent} />
            <Text style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foreground }}>
              Switch Workspace ({workspaceRefs.length})
            </Text>
          </Pressable>
        </View>
      )}

      {screenMode === "builder" ? (
        activeWsId ? (
          <ScopedScreenBuilder
            key={activeWsId}
            workspaceId={activeWsId}
            theme={theme}
            layout={layout}
            filePath={activeFilePath}
            onOpenCanvas={openCanvasInScreen}
          />
        ) : (
          <WorkflowBuilderCore
            theme={theme}
            layout={layout}
            initialFilePath={activeFilePath}
            onOpenCanvas={openCanvasInScreen}
          />
        )
      ) : activeWsId ? (
        <ScopedScreenCanvas
          key={activeWsId}
          {...props}
          workspaceId={activeWsId}
          filePath={activeFilePath}
          onOpenBuilder={openBuilderInScreen}
        />
      ) : (
        <WorkflowCanvasCore
          theme={theme}
          layout={layout}
          hostId={props.host.id}
          initialFilePath={activeFilePath}
          navigation={props.navigation}
          onOpenBuilder={openBuilderInScreen}
        />
      )}

      <Modal title="Select Workspace" open={wsPickerOpen} onOpenChange={setWsPickerOpen}>
        <Modal.Content>
          <View style={{ gap: 8 }}>
            {workspaceRefs.map((ref) => (
              <WorkspaceOptionRow
                key={ref.id}
                workspaceId={ref.id}
                selected={ref.id === activeWsId}
                theme={theme}
                onSelect={(id) => {
                  if (id !== activeWsId) {
                    setActiveFilePath(undefined);
                  }
                  setSelectedWsId(id);
                  setWsPickerOpen(false);
                }}
              />
            ))}
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}
