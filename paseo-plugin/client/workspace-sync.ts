import type { RunMode, WorkflowDoc } from "../shared/contracts";
import type { FlowDirection } from "../shared/flow-layout";

export type WorkspaceSyncFocusSource = "canvas" | "builder" | "run" | null;

export interface WorkspaceDraftSyncState {
  doc?: WorkflowDoc | null;
  filePath?: string;
  dirty?: boolean;
  selectedProvider?: string;
  selectedStepId?: string | null;
  focusSource?: WorkspaceSyncFocusSource;
  // Persisted Canvas UI state across Builder <-> Canvas transitions
  canvasViewMode?: "flow" | "kanban";
  canvasDirection?: FlowDirection;
  canvasZoom?: number;
  canvasRunMode?: RunMode;
  canvasVarValues?: Record<string, string>;
  canvasRejectComments?: Record<string, string>;
  // Persisted Builder UI state across Builder <-> Canvas transitions
  builderModeTab?: "builder" | "yaml";
  builderRawYaml?: string;
  builderYamlError?: string | null;
  builderExpandedSteps?: Record<string, boolean>;
  revision: number;
}

export type WorkspaceSyncPatch = Partial<Omit<WorkspaceDraftSyncState, "revision">>;
export type WorkspaceSyncListener = (state: WorkspaceDraftSyncState) => void;

const stateByWorkspace = new Map<string, WorkspaceDraftSyncState>();
const listenersByWorkspace = new Map<string, Set<WorkspaceSyncListener>>();

function normalizeWorkspaceKey(key: string): string {
  const trimmed = key.trim();
  return trimmed.length > 0 ? trimmed : "default";
}

function createDefaultState(): WorkspaceDraftSyncState {
  return {
    doc: undefined,
    filePath: undefined,
    dirty: false,
    selectedProvider: undefined,
    selectedStepId: null,
    focusSource: null,
    canvasViewMode: undefined,
    canvasDirection: undefined,
    canvasZoom: undefined,
    canvasRunMode: undefined,
    canvasVarValues: undefined,
    canvasRejectComments: undefined,
    builderModeTab: undefined,
    builderRawYaml: undefined,
    builderYamlError: undefined,
    builderExpandedSteps: undefined,
    revision: 0,
  };
}

export function getWorkspaceSync(key: string): WorkspaceDraftSyncState {
  const normalized = normalizeWorkspaceKey(key);
  const current = stateByWorkspace.get(normalized);
  return current ? { ...current } : createDefaultState();
}

export function updateWorkspaceSync(
  key: string,
  patch: WorkspaceSyncPatch,
): WorkspaceDraftSyncState {
  const normalized = normalizeWorkspaceKey(key);
  const prev = stateByWorkspace.get(normalized) ?? createDefaultState();
  const next: WorkspaceDraftSyncState = {
    ...prev,
    ...patch,
    revision: prev.revision + 1,
  };
  stateByWorkspace.set(normalized, next);

  const listeners = listenersByWorkspace.get(normalized);
  if (listeners && listeners.size > 0) {
    const snapshot: WorkspaceDraftSyncState = { ...next };
    for (const listener of Array.from(listeners)) {
      try {
        listener(snapshot);
      } catch {
        // Isolate listener failures so peer panels stay synced.
      }
    }
  }

  return { ...next };
}

export function subscribeWorkspaceSync(
  key: string,
  listener: WorkspaceSyncListener,
): () => void {
  const normalized = normalizeWorkspaceKey(key);
  let listeners = listenersByWorkspace.get(normalized);
  if (!listeners) {
    listeners = new Set<WorkspaceSyncListener>();
    listenersByWorkspace.set(normalized, listeners);
  }
  listeners.add(listener);

  return () => {
    const current = listenersByWorkspace.get(normalized);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      listenersByWorkspace.delete(normalized);
    }
  };
}
