import type { WorkflowDoc } from "../shared/contracts";

export type WorkspaceSyncFocusSource = "canvas" | "builder" | "run" | null;

export interface WorkspaceDraftSyncState {
  doc?: WorkflowDoc | null;
  filePath?: string;
  dirty?: boolean;
  selectedProvider?: string;
  selectedStepId?: string | null;
  focusSource?: WorkspaceSyncFocusSource;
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
