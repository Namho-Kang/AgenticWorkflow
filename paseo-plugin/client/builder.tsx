import {
  type PluginHostProps,
  type PluginWorkspacePanelProps,
  useRpc,
  useWorkspace,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import {
  type FailEdge,
  type PassEdge,
  type ProviderSummary,
  type VerificationGate,
  type WorkflowDiagnostic,
  type WorkflowDoc,
  type WorkflowInputArtifact,
  type WorkflowOutputArtifact,
  type WorkflowStep,
  type WorkflowTrigger,
  workflowFsListRpc,
  workflowInstallRpc,
  workflowListRpc,
  workflowLoadRpc,
  workflowParseRpc,
  workflowProvidersRpc,
  workflowSaveRpc,
  workflowStringifyRpc,
} from "../shared/contracts";
import {
  slugifyId,
  asArray,
  generateStructuredStepPrompt as buildAutoPromptPreview,
  getDefaultRetryAppendix,
  syncAutoStepInstructions,
  createBlankWorkflow,
  createEmptyStep,
  computeBuilderGraph,
  deleteStepAndRewire,
  insertStepAndRewire,
  buildBuilderRenderTree,
  compileWorkflowToA2UI,
  compileWorkflowToOpenUI,
  buildRuntimeInstallSummary,
  normalizeAssignees,
  normalizeVariableNames,
  normalizeVariableOptions,
  getWorkflowVariableSources,
  getVariableSource,
  getWorkflowVariables,
  getWorkflowAssignees,
  getStepAssigneeOptions,
  formatStepAssigneeBadge,
  getStepExecutorProvider,
  resolveStepRuntimeProfile,
  formatStepProviderBadge,
  splitBaseAndExt as splitFilenameParts,
  joinBaseAndExt as joinFilenameParts,
} from "../shared/builder-core";
import {
  ALLOWED_EFFORTS,
  ALLOWED_MODEL_POLICIES,
  ALLOWED_STEP_KEYS,
  ALLOWED_TOP_KEYS,
  ALLOWED_TRIGGER_TYPES,
  ALLOWED_VER_TYPES,
  ESCALATE_EFFORTS,
  RUNTIME_REGISTRY,
  SPEC_VERSION,
  SPEC_VERSION_PATTERN,
  STEP_ID_PATTERN,
  TERMINAL_STATES,
} from "../shared/spec-meta";
import { validateWorkflowDoc } from "../shared/yaml-core";
import type { WorkflowPanelParams } from "./canvas";
import { ProviderPickerModal, WorkflowPickerModal } from "./shared-ui";
import {
  getWorkspaceSync,
  subscribeWorkspaceSync,
  updateWorkspaceSync,
} from "./workspace-sync";

const TERMINAL_TARGETS = ["END", "HUMAN_ESCALATION", "ABORT"] as const;
const TRIGGER_TYPES = ["manual", "after_step", "webhook", "schedule"] as const;
const GATE_TYPES = ["deterministic", "judge", "human"] as const;
const FALLBACK_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const FILENAME_EXT_PRESETS = [".md", ".json", ".yaml", ".txt", ".diff", ".pptx"] as const;

function appendVarToFilenameBase(base: string, varName: string): string {
  const token = `{${varName}}`;
  if (!base) return token;
  if (base.endsWith("_") || base.endsWith("-") || base.endsWith("/")) {
    return `${base}${token}`;
  }
  return `${base}_${token}`;
}

function computeLocalDiagnostics(doc: WorkflowDoc | null): WorkflowDiagnostic[] {
  if (!doc) return [];
  return validateWorkflowDoc(doc, {
    registry: RUNTIME_REGISTRY,
    defaultSpecVersion: SPEC_VERSION,
    specVersionPattern: SPEC_VERSION_PATTERN,
    stepIdPattern: STEP_ID_PATTERN,
    terminalStates: TERMINAL_STATES,
    allowedTopKeys: ALLOWED_TOP_KEYS,
    allowedStepKeys: ALLOWED_STEP_KEYS,
    allowedTriggerTypes: ALLOWED_TRIGGER_TYPES,
    allowedVerTypes: ALLOWED_VER_TYPES,
    allowedModelPolicies: ALLOWED_MODEL_POLICIES,
    allowedEfforts: ALLOWED_EFFORTS,
    escalateEfforts: ESCALATE_EFFORTS,
  });
}

export interface WorkflowBuilderCoreProps {
  theme: PluginTheme;
  layout: PluginHostProps["layout"];
  workspaceId?: string;
  cwd?: string;
  initialFilePath?: string;
  fixedFilePath?: string;
  externalYaml?: string;
  onExternalSave?: (yaml: string, doc: WorkflowDoc) => Promise<void> | void;
  onOpenCanvas?: (filePath?: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onTabTitleChange?: (title: string | null) => void;
  hideWorkflowPicker?: boolean;
}

export function WorkflowBuilderCore({
  theme,
  layout,
  workspaceId,
  cwd,
  initialFilePath,
  fixedFilePath,
  externalYaml,
  onExternalSave,
  onOpenCanvas,
  onDirtyChange,
  onTabTitleChange,
  hideWorkflowPicker = false,
}: WorkflowBuilderCoreProps) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const compact = layout.compact;

  const listWorkflows = useRpc(workflowListRpc);
  const loadWorkflow = useRpc(workflowLoadRpc);
  const saveWorkflow = useRpc(workflowSaveRpc);
  const parseYamlRpc = useRpc(workflowParseRpc);
  const stringifyDocRpc = useRpc(workflowStringifyRpc);
  const fetchProviders = useRpc(workflowProvidersRpc);
  const installWorkflowRpc = useRpc(workflowInstallRpc);
  const listFs = useRpc(workflowFsListRpc);

  const [modeTab, setModeTab] = useState<"builder" | "yaml">("builder");
  const [selectedFilePath, setSelectedFilePath] = useState<string | undefined>(
    fixedFilePath || initialFilePath,
  );
  const [doc, setDoc] = useState<WorkflowDoc | null>(null);
  const [rawYaml, setRawYaml] = useState<string>("");
  const [yamlError, setYamlError] = useState<string | null>(null);
  const [serverDiagnostics, setServerDiagnostics] = useState<WorkflowDiagnostic[]>([]);
  const [dirty, setDirty] = useState(false);
  const [selectedProvider, setSelectedProvider] = useState<string | undefined>(undefined);
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({});
  const [forkFilter, setForkFilter] = useState<Record<string, "all" | number>>({});
  const [confirmDeleteStepId, setConfirmDeleteStepId] = useState<string | null>(null);
  const [newVarName, setNewVarName] = useState("");
  const [newAssigneeName, setNewAssigneeName] = useState("");
  const [filePickerOpen, setFilePickerOpen] = useState(false);
  const [providerPickerOpen, setProviderPickerOpen] = useState(false);
  const [diagnosticsModalOpen, setDiagnosticsModalOpen] = useState(false);
  const [customAgentSteps, setCustomAgentSteps] = useState<Record<string, boolean>>({});
  const [customModelSteps, setCustomModelSteps] = useState<Record<string, boolean>>({});
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [importYamlDraft, setImportYamlDraft] = useState("");
  const [importError, setImportError] = useState<string | null>(null);
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [exportTab, setExportTab] = useState<"yaml" | "runtime" | "a2ui" | "openui">("yaml");
  const [exportYamlText, setExportYamlText] = useState("");
  const [fsPickerState, setFsPickerState] = useState<{
    title: string;
    currentPath: string;
    onSelect: (dir: string) => void;
  } | null>(null);
  const [selectModal, setSelectModal] = useState<{
    title: string;
    currentValue: string;
    options: Array<{ value: string; label: string; disabled?: boolean }>;
    onSelect: (value: string) => void;
  } | null>(null);
  const [extPickerTarget, setExtPickerTarget] = useState<{
    kind: "inputs" | "outputs";
    stepIdx: number;
    itemIdx: number;
    currentExt: string;
  } | null>(null);
  const [customExtDraft, setCustomExtDraft] = useState("");
  const [builderDraftRev, setBuilderDraftRev] = useState(0);

  const parseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollRef = useRef<ScrollView | null>(null);
  const stepYOffsetsRef = useRef<Map<string, number>>(new Map());
  const docRef = useRef<WorkflowDoc | null>(null);
  const pendingScrollStepIdRef = useRef<string | null>(null);
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastCanvasSyncRevRef = useRef<number>(-1);

  docRef.current = doc;

  useEffect(() => {
    if (fixedFilePath) {
      setSelectedFilePath(fixedFilePath);
      return;
    }
    if (initialFilePath) {
      const synced = getWorkspaceSync(workspaceId || cwd || "default");
      if (synced.doc && synced.dirty && synced.filePath !== initialFilePath) {
        return;
      }
      setSelectedFilePath(initialFilePath);
    }
  }, [fixedFilePath, initialFilePath, workspaceId, cwd]);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => {
    if (!onTabTitleChange) return;
    if (doc?.metadata?.name) {
      onTabTitleChange(`Builder: ${doc.metadata.name}`);
    } else {
      onTabTitleChange(null);
    }
  }, [doc?.metadata?.name, onTabTitleChange]);

  const listQuery = useQuery({
    queryKey: ["agenticworkflow", "list", workspaceId ?? "", cwd ?? ""],
    queryFn: () => listWorkflows({ workspaceId, cwd }),
    enabled: !externalYaml,
  });

  const effectiveCwd = cwd || listQuery.data?.cwd;
  const workspaceKey = workspaceId || effectiveCwd || "default";
  const activeFilePath = fixedFilePath ?? selectedFilePath;

  const fsListQuery = useQuery({
    queryKey: ["agenticworkflow", "fs-list", workspaceKey, fsPickerState?.currentPath ?? ""],
    queryFn: () =>
      listFs({
        path: fsPickerState?.currentPath || undefined,
        cwd: effectiveCwd,
        workspaceId,
      }),
    enabled: Boolean(fsPickerState),
  });

  // Restore unsaved draft, YAML tab, expanded steps & selected host/provider when remounting Builder
  const hydratedFromSyncKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (externalYaml !== undefined) return;
    if (hydratedFromSyncKeyRef.current === workspaceKey) return;
    hydratedFromSyncKeyRef.current = workspaceKey;
    const synced = getWorkspaceSync(workspaceKey);
    if (synced.selectedProvider) {
      setSelectedProvider(synced.selectedProvider);
    }
    if (synced.builderModeTab) {
      setModeTab(synced.builderModeTab);
    }
    if (typeof synced.builderRawYaml === "string" && synced.builderRawYaml.length > 0 && synced.dirty) {
      setRawYaml(synced.builderRawYaml);
      setYamlError(synced.builderYamlError ?? null);
    }
    if (synced.builderExpandedSteps && Object.keys(synced.builderExpandedSteps).length > 0) {
      setExpandedSteps(synced.builderExpandedSteps);
    }
    if (synced.doc && synced.dirty) {
      const matchesTarget =
        !fixedFilePath || !synced.filePath || synced.filePath === fixedFilePath;
      if (matchesTarget) {
        setSelectedFilePath(synced.filePath);
        lastLoadedPathRef.current = synced.filePath;
        setDoc(synced.doc);
        setDirty(true);
        if (!synced.builderYamlError) setYamlError(null);
        if (
          (!synced.builderExpandedSteps || Object.keys(synced.builderExpandedSteps).length === 0) &&
          synced.doc.steps.length > 0
        ) {
          const focusId =
            synced.selectedStepId && synced.doc.steps.some((s) => s.id === synced.selectedStepId)
              ? synced.selectedStepId
              : synced.doc.steps[0].id;
          setExpandedSteps({ [focusId]: true });
        }
      }
    }
  }, [workspaceKey, externalYaml, fixedFilePath]);

  // Persist Builder UI state (modeTab, rawYaml, yamlError, expandedSteps) across Canvas <-> Builder switches
  useEffect(() => {
    if (externalYaml !== undefined) return;
    if (hydratedFromSyncKeyRef.current !== workspaceKey) return;
    updateWorkspaceSync(workspaceKey, {
      builderModeTab: modeTab,
      builderRawYaml: dirty ? rawYaml : undefined,
      builderYamlError: dirty ? yamlError : null,
      builderExpandedSteps: expandedSteps,
    });
  }, [workspaceKey, externalYaml, modeTab, rawYaml, yamlError, dirty, expandedSteps]);

  useEffect(() => {
    if (externalYaml) return;
    const files = listQuery.data?.files;
    if (!files || files.length === 0) return;
    const synced = getWorkspaceSync(workspaceKey);
    if (dirty || doc || (synced.doc && synced.dirty)) return;
    if (!selectedFilePath) {
      setSelectedFilePath(files[0].filePath);
    }
  }, [externalYaml, listQuery.data?.files, selectedFilePath, dirty, doc, workspaceKey]);

  const loadQuery = useQuery({
    queryKey: ["agenticworkflow", "load", selectedFilePath ?? ""],
    queryFn: () => loadWorkflow({ filePath: selectedFilePath! }),
    enabled: !externalYaml && Boolean(selectedFilePath),
  });

  const providersQuery = useQuery({
    queryKey: ["agenticworkflow", "providers", workspaceId ?? "", effectiveCwd ?? ""],
    queryFn: () => fetchProviders({ workspaceId, cwd: effectiveCwd }),
  });

  const providers: ProviderSummary[] = providersQuery.data?.providers ?? [];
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

  // Hydrate from loadQuery when switching files (never clobber unsaved dirty draft!)
  const lastLoadedPathRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (externalYaml !== undefined) return;
    if (!loadQuery.data) return;
    if (dirty) return;
    const synced = getWorkspaceSync(workspaceKey);
    if (synced.doc && synced.dirty && (!synced.filePath || synced.filePath === loadQuery.data.filePath)) {
      return;
    }
    if (lastLoadedPathRef.current === loadQuery.data.filePath && doc) return;
    lastLoadedPathRef.current = loadQuery.data.filePath;
    setDoc(loadQuery.data.doc);
    setRawYaml(loadQuery.data.yaml);
    setServerDiagnostics(loadQuery.data.diagnostics ?? []);
    setYamlError(null);
    setDirty(false);
    if (loadQuery.data.doc.steps.length > 0) {
      const syncedExpanded = getWorkspaceSync(workspaceKey).builderExpandedSteps;
      const hasValidSynced =
        syncedExpanded &&
        loadQuery.data.doc.steps.some((s) => Boolean(syncedExpanded[s.id]));
      setExpandedSteps(
        hasValidSynced ? syncedExpanded : { [loadQuery.data.doc.steps[0].id]: true },
      );
    }
  }, [loadQuery.data, externalYaml, dirty, doc, workspaceKey]);

  // Hydrate from externalYaml (used by File Panel)
  const lastExternalYamlRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (externalYaml === undefined) return;
    if (lastExternalYamlRef.current === externalYaml) return;
    lastExternalYamlRef.current = externalYaml;
    setRawYaml(externalYaml);
    void parseYamlRpc({ yaml: externalYaml })
      .then((res) => {
        if (res.doc) {
          setDoc(res.doc);
          setYamlError(null);
          if (res.doc.steps.length > 0) {
            setExpandedSteps((prev) =>
              Object.keys(prev).length > 0 ? prev : { [res.doc!.steps[0].id]: true },
            );
          }
        } else if (res.error) {
          setYamlError(res.error);
        }
        setServerDiagnostics(res.diagnostics ?? []);
        setDirty(false);
      })
      .catch((err) => {
        setYamlError(err instanceof Error ? err.message : "YAML parse error");
      });
  }, [externalYaml, parseYamlRpc]);

  useEffect(() => {
    return () => {
      if (parseTimerRef.current) clearTimeout(parseTimerRef.current);
      if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
    };
  }, []);

  // Publish live draft mutations to open split Canvas (and persist across Canvas <-> Builder switches)
  useEffect(() => {
    if (builderDraftRev === 0 || !doc) return;
    updateWorkspaceSync(workspaceKey, {
      doc,
      filePath: activeFilePath,
      dirty,
      focusSource: "builder",
    });
  }, [builderDraftRev, doc, workspaceKey, activeFilePath, dirty]);

  const scrollToStepInBuilder = useCallback((stepId: string) => {
    const y = stepYOffsetsRef.current.get(stepId);
    if (typeof y === "number") {
      scrollRef.current?.scrollTo({ y: Math.max(0, y - 8), animated: true });
      pendingScrollStepIdRef.current = null;
      return true;
    }
    pendingScrollStepIdRef.current = stepId;
    return false;
  }, []);

  // Subscribe to Canvas step clicks / running step focus + shared host/provider selection
  useEffect(() => {
    const handleSync = (syncState: ReturnType<typeof getWorkspaceSync>) => {
      if (syncState.selectedProvider) {
        setSelectedProvider((prev) =>
          prev === syncState.selectedProvider ? prev : syncState.selectedProvider,
        );
      }
      if (syncState.revision === lastCanvasSyncRevRef.current) return;
      if (syncState.focusSource !== "canvas" || !syncState.selectedStepId) return;
      lastCanvasSyncRevRef.current = syncState.revision;

      const targetId = syncState.selectedStepId;
      const currentDoc = docRef.current;
      if (currentDoc && !currentDoc.steps.some((s) => s.id === targetId)) return;

      setExpandedSteps((prev) => (prev[targetId] ? prev : { ...prev, [targetId]: true }));
      if (modeTab !== "builder") {
        pendingScrollStepIdRef.current = targetId;
        return;
      }

      const scrolledNow = scrollToStepInBuilder(targetId);
      if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
      scrollTimerRef.current = setTimeout(() => {
        const latestY = stepYOffsetsRef.current.get(targetId);
        if (typeof latestY === "number") {
          scrollRef.current?.scrollTo({ y: Math.max(0, latestY - 8), animated: true });
          pendingScrollStepIdRef.current = null;
        } else if (!scrolledNow) {
          pendingScrollStepIdRef.current = targetId;
        }
      }, 80);
    };

    const initial = getWorkspaceSync(workspaceKey);
    if (initial.focusSource === "canvas" && initial.selectedStepId) {
      handleSync(initial);
    }

    return subscribeWorkspaceSync(workspaceKey, handleSync);
  }, [workspaceKey, modeTab, scrollToStepInBuilder]);

  const updateDoc = useCallback((updater: (prev: WorkflowDoc) => WorkflowDoc) => {
    setDoc((prev) => {
      if (!prev) return prev;
      const next = syncAutoStepInstructions(updater(prev));
      setDirty(true);
      setRawYaml("");
      setYamlError(null);
      return next;
    });
    setBuilderDraftRev((r) => r + 1);
  }, []);

  const updateStep = useCallback(
    (stepIndex: number, updater: (step: WorkflowStep) => WorkflowStep) => {
      updateDoc((prev) => {
        const steps = prev.steps.map((s, i) => (i === stepIndex ? updater(s) : s));
        return { ...prev, steps };
      });
    },
    [updateDoc],
  );

  const handleSwitchToYaml = useCallback(async () => {
    setModeTab("yaml");
    if (!doc) return;
    try {
      const res = await stringifyDocRpc({ doc });
      setRawYaml(res.yaml);
      setYamlError(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to serialize YAML");
    }
  }, [doc, stringifyDocRpc, toast]);

  const handleRawYamlChange = useCallback(
    (text: string) => {
      setRawYaml(text);
      setDirty(true);
      if (parseTimerRef.current) clearTimeout(parseTimerRef.current);
      parseTimerRef.current = setTimeout(() => {
        void parseYamlRpc({ yaml: text })
          .then((res) => {
            if (res.doc) {
              setDoc(res.doc);
              setYamlError(null);
              setBuilderDraftRev((r) => r + 1);
            } else {
              setYamlError(res.error || "Invalid YAML");
            }
            setServerDiagnostics(res.diagnostics ?? []);
          })
          .catch((err) => {
            setYamlError(err instanceof Error ? err.message : "Parse error");
          });
      }, 350);
    },
    [parseYamlRpc],
  );

  const saveMutation = useMutation({
    mutationFn: async () => {
      if (modeTab === "yaml") {
        const parsed = await parseYamlRpc({ yaml: rawYaml });
        if (!parsed.doc) {
          throw new Error(parsed.error || "Cannot save invalid YAML");
        }
        if (onExternalSave) {
          await onExternalSave(rawYaml, parsed.doc);
          return {
            filePath: selectedFilePath || "",
            yaml: rawYaml,
            doc: parsed.doc,
            diagnostics: parsed.diagnostics,
          };
        }
        return saveWorkflow({
          filePath: selectedFilePath,
          cwd: effectiveCwd,
          yaml: rawYaml,
        });
      }
      if (!doc) throw new Error("No workflow to save");
      if (onExternalSave) {
        const str = await stringifyDocRpc({ doc });
        await onExternalSave(str.yaml, doc);
        return {
          filePath: selectedFilePath || "",
          yaml: str.yaml,
          doc,
          diagnostics: computeLocalDiagnostics(doc),
        };
      }
      return saveWorkflow({
        filePath: selectedFilePath,
        cwd: effectiveCwd,
        doc,
      });
    },
    onSuccess: (res) => {
      if (res.filePath) {
        setSelectedFilePath(res.filePath);
        lastLoadedPathRef.current = res.filePath;
      }
      setDoc(res.doc);
      setRawYaml(res.yaml);
      setServerDiagnostics(res.diagnostics ?? []);
      setYamlError(null);
      setDirty(false);
      updateWorkspaceSync(workspaceKey, {
        doc: res.doc,
        filePath: res.filePath || activeFilePath,
        dirty: false,
        focusSource: "builder",
      });
      setBuilderDraftRev((r) => r + 1);
      toast.show("Workflow saved", { variant: "success" });
      void queryClient.invalidateQueries({ queryKey: ["agenticworkflow"] });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Failed to save workflow");
    },
  });

  const handleNewWorkflow = useCallback(() => {
    const starter = createBlankWorkflow(undefined, workspaceLists);
    setSelectedFilePath(undefined);
    lastLoadedPathRef.current = undefined;
    setDoc(starter);
    setDirty(true);
    updateWorkspaceSync(workspaceKey, {
      doc: starter,
      filePath: undefined,
      dirty: true,
      selectedStepId: starter.steps[0]?.id ?? null,
      focusSource: "builder",
    });
    setBuilderDraftRev((r) => r + 1);
    setModeTab("builder");
    setExpandedSteps({ [starter.steps[0].id]: true });
    toast.show("Created new workflow draft", { variant: "info" });
  }, [toast, workspaceKey, workspaceLists]);

  const localDiagnostics = useMemo(() => computeLocalDiagnostics(doc), [doc]);
  const allDiagnostics = useMemo(() => {
    const seen = new Set<string>();
    const merged: WorkflowDiagnostic[] = [];
    for (const d of [...serverDiagnostics, ...localDiagnostics]) {
      const k = `${d.severity}:${d.code || ""}:${d.path}`;
      if (!seen.has(k)) {
        seen.add(k);
        merged.push(d);
      }
    }
    return merged;
  }, [serverDiagnostics, localDiagnostics]);

  const errorCount = allDiagnostics.filter((d) => d.severity === "error").length;
  const warningCount = allDiagnostics.filter((d) => d.severity !== "error").length;

  const allExpanded = useMemo(() => {
    const steps = doc?.steps ?? [];
    if (steps.length === 0) return false;
    return steps.every((s) => Boolean(expandedSteps[s.id]));
  }, [doc?.steps, expandedSteps]);

  const toggleCollapseAll = useCallback(() => {
    const steps = doc?.steps ?? [];
    if (allExpanded) {
      setExpandedSteps({});
    } else {
      const next: Record<string, boolean> = {};
      steps.forEach((s) => {
        next[s.id] = true;
      });
      setExpandedSteps(next);
    }
  }, [doc?.steps, allExpanded]);

  // Precompute true-bypass skips, retry loops, lane routing, parallel peers, and incoming edges via shared core
  const gutterInfo = useMemo(() => computeBuilderGraph(doc?.steps ?? []), [doc?.steps]);
  const renderTree = useMemo(() => buildBuilderRenderTree(doc), [doc]);
  const branchAccents = useMemo(
    () => [
      theme.colors.accent,
      theme.colors.statusSuccess,
      theme.colors.statusWarning,
      theme.colors.statusDanger,
    ],
    [
      theme.colors.accent,
      theme.colors.statusSuccess,
      theme.colors.statusWarning,
      theme.colors.statusDanger,
    ],
  );

  const currentProviderObj = providers.find((p) => p.id === selectedProvider);
  const providerAgents = currentProviderObj?.agents ?? [];
  const providerModels = currentProviderObj?.models ?? [];
  const providerEfforts =
    currentProviderObj && currentProviderObj.efforts.length > 0
      ? currentProviderObj.efforts
      : FALLBACK_EFFORTS;

  const btnStyle = useCallback(
    (opts?: { primary?: boolean; active?: boolean; danger?: boolean }): ViewStyle => ({
      flexDirection: "row",
      alignItems: "center",
      gap: 5,
      paddingHorizontal: compact ? 8 : 10,
      paddingVertical: compact ? 5 : 6,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: opts?.danger
        ? theme.colors.statusDanger
        : opts?.primary || opts?.active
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
    (opts?: { primary?: boolean; active?: boolean; danger?: boolean }): TextStyle => ({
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

  const inputStyle: TextStyle = useMemo(
    () => ({
      backgroundColor: theme.colors.surface2,
      borderWidth: 1,
      borderColor: theme.colors.border,
      borderRadius: 6,
      paddingHorizontal: 8,
      paddingVertical: compact ? 5 : 6,
      fontSize: 12,
      color: theme.colors.foreground,
    }),
    [theme.colors, compact],
  );

  const labelStyle: TextStyle = useMemo(
    () => ({
      fontSize: 11,
      fontWeight: "700",
      color: theme.colors.foregroundMuted,
      marginBottom: 3,
    }),
    [theme.colors],
  );

  const stepIds = (doc?.steps ?? []).map((s) => s.id);
  const declaredVars = normalizeVariableNames([
    ...(doc?.workspace?.variables ?? []),
    ...(workspaceLists?.variables ?? []),
  ]);

  const applyArtifactExt = useCallback(
    (kind: "inputs" | "outputs", stepIdx: number, itemIdx: number, nextExt: string) => {
      updateStep(stepIdx, (s) => {
        if (kind === "inputs") {
          return {
            ...s,
            inputs: (s.inputs ?? []).map((x, j) => {
              if (j !== itemIdx) return x;
              const parts = splitFilenameParts(x.name);
              return { ...x, name: joinFilenameParts(parts.base, nextExt) };
            }),
          };
        }
        return {
          ...s,
          outputs: (s.outputs ?? []).map((x, j) => {
            if (j !== itemIdx) return x;
            const parts = splitFilenameParts(x.name);
            return { ...x, name: joinFilenameParts(parts.base, nextExt) };
          }),
        };
      });
    },
    [updateStep],
  );

  const renderSplitFilenameEditor = (
    kind: "inputs" | "outputs",
    stepIdx: number,
    itemIdx: number,
    rawName: string,
    onChangeName: (nextName: string) => void,
  ) => {
    const parts = splitFilenameParts(rawName);
    const missingExt = Boolean(parts.base.trim()) && !parts.ext;

    return (
      <View style={{ flex: 1, minWidth: 160, gap: 5 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
          <TextInput
            value={parts.base}
            onChangeText={(text) => {
              if (!parts.ext) {
                const autoExt = text.match(/^(.+?)(\.[a-zA-Z0-9]{1,8})$/);
                if (autoExt && !autoExt[2].includes("}")) {
                  onChangeName(joinFilenameParts(autoExt[1], autoExt[2]));
                  return;
                }
              }
              onChangeName(joinFilenameParts(text, parts.ext));
            }}
            autoCapitalize="none"
            placeholder={kind === "inputs" ? "file_name" : "artifact_name"}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={{ ...inputStyle, flex: 1, minWidth: 96 }}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Select file extension"
            onPress={() => {
              setCustomExtDraft(parts.ext);
              setExtPickerTarget({
                kind,
                stepIdx,
                itemIdx,
                currentExt: parts.ext,
              });
            }}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 3,
              paddingHorizontal: 8,
              paddingVertical: compact ? 5 : 6,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: missingExt
                ? theme.colors.statusDanger
                : parts.ext
                  ? theme.colors.accent
                  : theme.colors.border,
              backgroundColor: theme.colors.surface2,
              minWidth: 62,
              justifyContent: "space-between",
            }}
          >
            <Text
              style={{
                fontSize: 11,
                fontWeight: "700",
                fontFamily: "monospace",
                color: missingExt
                  ? theme.colors.statusDanger
                  : parts.ext
                    ? theme.colors.accent
                    : theme.colors.foregroundMuted,
              }}
            >
              {parts.ext || ".ext"}
            </Text>
            <Icon name="ChevronDown" size={11} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>

        {declaredVars.length > 0 && (
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
            <Text
              style={{
                fontSize: 10,
                fontWeight: "600",
                color: theme.colors.foregroundMuted,
              }}
            >
              + var:
            </Text>
            {declaredVars.map((v) => {
              const used = parts.base.includes(`{${v}}`);
              return (
                <Pressable
                  key={`${kind}-${stepIdx}-${itemIdx}-var-${v}`}
                  accessibilityRole="button"
                  accessibilityLabel={`Append variable ${v}`}
                  onPress={() => {
                    onChangeName(
                      joinFilenameParts(appendVarToFilenameBase(parts.base, v), parts.ext),
                    );
                    if (!(doc?.workspace?.variables ?? []).includes(v)) {
                      const catalogOpts = normalizeVariableOptions(workspaceLists?.variableOptions ?? {});
                      updateDoc((prev) => {
                        const nextVars = normalizeVariableNames([
                          ...(prev.workspace?.variables ?? []),
                          v,
                        ]);
                        const nextOpts = normalizeVariableOptions(prev.workspace?.variableOptions);
                        if (catalogOpts[v]?.length) {
                          nextOpts[v] = normalizeAssignees([...(nextOpts[v] ?? []), ...catalogOpts[v]]);
                        }
                        const ws = { ...(prev.workspace ?? {}), variables: nextVars };
                        if (Object.keys(nextOpts).length > 0) ws.variableOptions = nextOpts;
                        return { ...prev, workspace: ws };
                      });
                    }
                  }}
                  style={{
                    paddingHorizontal: 6,
                    paddingVertical: 2,
                    borderRadius: 99,
                    backgroundColor: theme.colors.surface2,
                    borderWidth: 1,
                    borderColor: used ? theme.colors.accent : theme.colors.border,
                  }}
                >
                  <Text
                    style={{
                      fontSize: 10,
                      fontWeight: "700",
                      fontFamily: "monospace",
                      color: used ? theme.colors.accent : theme.colors.foregroundMuted,
                    }}
                  >
                    {`_{${v}}`}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        )}

        {missingExt && (
          <Text style={{ fontSize: 10, color: theme.colors.statusDanger }}>
            Select a file extension (e.g. .md, .json, .yaml)
          </Text>
        )}
      </View>
    );
  };

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      {/* Builder Toolbar */}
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
        {/* Builder | YAML segmented toggle */}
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
            onPress={() => setModeTab("builder")}
            style={{
              paddingHorizontal: 10,
              paddingVertical: compact ? 5 : 6,
              backgroundColor:
                modeTab === "builder" ? theme.colors.accent : theme.colors.surface1,
            }}
          >
            <Text
              style={{
                fontSize: compact ? 11 : 12,
                fontWeight: "700",
                color:
                  modeTab === "builder"
                    ? theme.colors.accentForeground
                    : theme.colors.foreground,
              }}
            >
              Builder
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => void handleSwitchToYaml()}
            style={{
              paddingHorizontal: 10,
              paddingVertical: compact ? 5 : 6,
              backgroundColor:
                modeTab === "yaml" ? theme.colors.accent : theme.colors.surface1,
            }}
          >
            <Text
              style={{
                fontSize: compact ? 11 : 12,
                fontWeight: "700",
                color:
                  modeTab === "yaml"
                    ? theme.colors.accentForeground
                    : theme.colors.foreground,
              }}
            >
              YAML
            </Text>
          </Pressable>
        </View>

        {!hideWorkflowPicker && (
          <>
            <Pressable
              accessibilityRole="button"
              onPress={handleNewWorkflow}
              style={btnStyle()}
            >
              <Text style={btnTextStyle()}>+ New</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => setFilePickerOpen(true)}
              style={btnStyle()}
            >
              <Icon name="FileCode" size={13} color={theme.colors.accent} />
              <Text numberOfLines={1} style={{ ...btnTextStyle(), maxWidth: compact ? 110 : 170 }}>
                {doc?.metadata?.name || "Workflows"}
              </Text>
              <Icon name="ChevronDown" size={12} color={theme.colors.foregroundMuted} />
            </Pressable>
          </>
        )}

        <Pressable
          accessibilityRole="button"
          onPress={() => setProviderPickerOpen(true)}
          style={btnStyle()}
        >
          <Icon name="Cpu" size={13} color={theme.colors.foregroundMuted} />
          <Text numberOfLines={1} style={{ ...btnTextStyle(), maxWidth: compact ? 80 : 120 }}>
            {currentProviderObj?.name || selectedProvider || "Provider"}
          </Text>
        </Pressable>

        {modeTab === "builder" && (
          <Pressable
            accessibilityRole="button"
            onPress={toggleCollapseAll}
            style={btnStyle()}
          >
            <Text style={btnTextStyle()}>{allExpanded ? "Collapse all" : "Expand all"}</Text>
          </Pressable>
        )}

        <Pressable
          accessibilityRole="button"
          onPress={() => {
            setImportYamlDraft("");
            setImportError(null);
            setImportModalOpen(true);
          }}
          style={btnStyle()}
        >
          <Text style={btnTextStyle()}>Import</Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          onPress={() => {
            if (activeFilePath) {
              void loadWorkflow({ filePath: activeFilePath })
                .then((res) => {
                  setDoc(res.doc);
                  setRawYaml(res.yaml);
                  setYamlError(null);
                  setDirty(false);
                  setBuilderDraftRev((v) => v + 1);
                  toast.show("Restored workflow from disk", { variant: "info" });
                })
                .catch((err) => {
                  toast.error(err instanceof Error ? err.message : "Failed to restore workflow");
                });
            } else {
              handleNewWorkflow();
            }
          }}
          style={btnStyle()}
        >
          <Text style={btnTextStyle()}>Reset</Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          onPress={() => {
            if (!doc) return;
            setExportTab("yaml");
            void stringifyDocRpc({ doc })
              .then((res) => {
                setExportYamlText(res.yaml);
                setExportModalOpen(true);
              })
              .catch(() => {
                setExportYamlText(rawYaml);
                setExportModalOpen(true);
              });
          }}
          disabled={!doc}
          style={btnStyle()}
        >
          <Text style={btnTextStyle()}>Export</Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          onPress={() => saveMutation.mutate()}
          disabled={saveMutation.isPending || (!doc && modeTab === "builder")}
          style={btnStyle({ primary: true })}
        >
          <Icon name="Save" size={13} color={theme.colors.accentForeground} />
          <Text style={btnTextStyle({ primary: true })}>
            {saveMutation.isPending ? "Saving..." : dirty ? "Save *" : "Save"}
          </Text>
        </Pressable>

        {/* Step count + Validation status pill */}
        <Pressable
          accessibilityRole="button"
          onPress={() => setDiagnosticsModalOpen(true)}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            paddingHorizontal: 8,
            paddingVertical: 5,
            borderRadius: 99,
            backgroundColor: theme.colors.surface2,
            borderWidth: 1,
            borderColor:
              errorCount > 0 || yamlError
                ? theme.colors.statusDanger
                : warningCount > 0
                  ? theme.colors.statusWarning
                  : theme.colors.statusSuccess,
          }}
        >
          <Text
            style={{
              fontSize: 11,
              fontWeight: "700",
              color:
                errorCount > 0 || yamlError
                  ? theme.colors.statusDanger
                  : warningCount > 0
                    ? theme.colors.statusWarning
                    : theme.colors.statusSuccess,
            }}
          >
            {yamlError
              ? "✕ YAML Error"
              : errorCount > 0
                ? `${doc?.steps.length ?? 0} steps · ${errorCount} err`
                : warningCount > 0
                  ? `${doc?.steps.length ?? 0} steps · ${warningCount} warn`
                  : `${doc?.steps.length ?? 0} steps · ✓ Valid`}
          </Text>
        </Pressable>

        {onOpenCanvas && (
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              if (modeTab === "yaml" && rawYaml.trim()) {
                if (parseTimerRef.current) {
                  clearTimeout(parseTimerRef.current);
                  parseTimerRef.current = null;
                }
                void parseYamlRpc({ yaml: rawYaml })
                  .then((res) => {
                    if (res.doc) {
                      setDoc(res.doc);
                      updateWorkspaceSync(workspaceKey, {
                        doc: res.doc,
                        filePath: selectedFilePath,
                        dirty,
                        focusSource: "builder",
                      });
                    }
                  })
                  .finally(() => onOpenCanvas(selectedFilePath));
                return;
              }
              onOpenCanvas(selectedFilePath);
            }}
            style={btnStyle()}
          >
            <Icon name="GitBranch" size={13} color={theme.colors.foreground} />
            <Text style={btnTextStyle()}>◨ Canvas</Text>
          </Pressable>
        )}
      </View>

      {/* Main Content */}
      {modeTab === "yaml" ? (
        <View style={{ flex: 1, padding: compact ? 10 : 14, gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <Text style={{ fontSize: 11.5, color: theme.colors.foregroundMuted }}>
              Editable YAML — synced with Builder & Canvas
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                void parseYamlRpc({ yaml: rawYaml })
                  .then(async (parsed) => {
                    if (!parsed.doc) {
                      setYamlError(parsed.error || "Cannot format invalid YAML");
                      return;
                    }
                    const formatted = await stringifyDocRpc({ doc: parsed.doc });
                    setDoc(parsed.doc);
                    setRawYaml(formatted.yaml);
                    setYamlError(null);
                    setServerDiagnostics(parsed.diagnostics);
                    setDirty(true);
                    toast.show("YAML formatted", { variant: "success" });
                  })
                  .catch((err) => {
                    toast.error(err instanceof Error ? err.message : "Format failed");
                  });
              }}
              style={btnStyle()}
            >
              <Text style={btnTextStyle()}>Format</Text>
            </Pressable>
          </View>
          {yamlError && (
            <View
              style={{
                padding: 10,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.statusDanger,
                backgroundColor: theme.colors.surface1,
              }}
            >
              <Text style={{ fontSize: 12, fontWeight: "700", color: theme.colors.statusDanger }}>
                YAML Parse Error: {yamlError}
              </Text>
            </View>
          )}
          <TextInput
            multiline
            value={rawYaml}
            onChangeText={handleRawYamlChange}
            autoCapitalize="none"
            autoCorrect={false}
            textAlignVertical="top"
            placeholder="Paste or edit AgenticWorkflow YAML..."
            placeholderTextColor={theme.colors.foregroundMuted}
            style={{
              flex: 1,
              backgroundColor: theme.colors.surface1,
              borderWidth: 1,
              borderColor: yamlError ? theme.colors.statusDanger : theme.colors.border,
              borderRadius: 8,
              padding: 12,
              fontSize: 12,
              fontFamily: "monospace",
              color: theme.colors.foreground,
            }}
          />
        </View>
      ) : !doc ? (
        <View
          style={{
            flex: 1,
            alignItems: "center",
            justifyContent: "center",
            padding: 24,
            gap: 10,
          }}
        >
          <Text style={{ fontSize: 14, fontWeight: "700", color: theme.colors.foreground }}>
            No workflow loaded
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={handleNewWorkflow}
            style={btnStyle({ primary: true })}
          >
            <Text style={btnTextStyle({ primary: true })}>+ Create Starter Workflow</Text>
          </Pressable>
        </View>
      ) : (
        <ScrollView
          ref={scrollRef}
          style={{ flex: 1 }}
          contentContainerStyle={{
            padding: compact ? 10 : 16,
            gap: 12,
            paddingBottom: 40,
          }}
        >
          {/* Workflow Metadata & Workspace Settings Card */}
          <View
            style={{
              backgroundColor: theme.colors.surface1,
              borderWidth: 1,
              borderColor: theme.colors.border,
              borderRadius: 10,
              padding: compact ? 10 : 14,
              gap: 10,
            }}
          >
            <View style={{ gap: 4 }}>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                <Text style={labelStyle}>Workflow Name</Text>
                <View
                  style={{
                    paddingHorizontal: 7,
                    paddingVertical: 2,
                    borderRadius: 5,
                    backgroundColor: theme.colors.surface0,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                  }}
                >
                  <Text
                    style={{
                      fontSize: 10,
                      fontFamily: "monospace",
                      color: theme.colors.foregroundMuted,
                    }}
                  >
                    {`ID: ${doc.metadata.id || "workflow"}`}
                  </Text>
                </View>
              </View>
              <TextInput
                value={doc.metadata.name ?? ""}
                onChangeText={(text) =>
                  updateDoc((prev) => ({
                    ...prev,
                    metadata: {
                      ...prev.metadata,
                      name: text,
                      id: slugifyId(text).replace(/_/g, "-"),
                    },
                  }))
                }
                placeholder="Workflow title"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={inputStyle}
              />
            </View>

            <View
              style={{
                flexDirection: compact ? "column" : "row",
                gap: 10,
              }}
            >
              <View style={{ flex: 1 }}>
                <Text style={labelStyle}>Working dir</Text>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <TextInput
                    value={doc.workspace?.dir ?? ""}
                    onChangeText={(text) =>
                      updateDoc((prev) => ({
                        ...prev,
                        workspace: { ...(prev.workspace ?? {}), dir: text },
                      }))
                    }
                    autoCapitalize="none"
                    placeholder="Default directory for all steps (optional)"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={{ ...inputStyle, flex: 1 }}
                  />
                  <Pressable
                    accessibilityRole="button"
                    onPress={() =>
                      setFsPickerState({
                        title: "Select Working Directory",
                        currentPath: doc.workspace?.dir || effectiveCwd || "",
                        onSelect: (chosen) =>
                          updateDoc((prev) => ({
                            ...prev,
                            workspace: { ...(prev.workspace ?? {}), dir: chosen },
                          })),
                      })
                    }
                    style={btnStyle()}
                  >
                    <Text style={btnTextStyle()}>Browse…</Text>
                  </Pressable>
                </View>
              </View>
              <View style={{ flex: 1 }}>
                <Text style={labelStyle}>Run mode (Orchestration)</Text>
                {(() => {
                  const curOrch = doc.orchestration ?? "orchestrator";
                  const orchOpts = [
                    { value: "orchestrator", label: "Orchestrator Agent" },
                    { value: "dashboard", label: "Dashboard / Human" },
                  ];
                  const curLabel =
                    orchOpts.find((o) => o.value === curOrch)?.label ?? curOrch;
                  return (
                    <Pressable
                      accessibilityRole="button"
                      onPress={() =>
                        setSelectModal({
                          title: "Run mode",
                          currentValue: curOrch,
                          options: orchOpts,
                          onSelect: (val) =>
                            updateDoc((prev) => ({
                              ...prev,
                              orchestration: val as "orchestrator" | "dashboard",
                            })),
                        })
                      }
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        paddingHorizontal: 10,
                        paddingVertical: 7,
                        borderRadius: 6,
                        borderWidth: 1,
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surface0,
                        gap: 6,
                      }}
                    >
                      <Text
                        numberOfLines={1}
                        style={{ flex: 1, fontSize: 12, color: theme.colors.foreground }}
                      >
                        {curLabel}
                      </Text>
                      <Icon name="ChevronDown" size={13} color={theme.colors.foregroundMuted} />
                    </Pressable>
                  );
                })()}
              </View>
            </View>

            {/* Dynamic Variables */}
            <View style={{ gap: 6 }}>
              <Text style={labelStyle}>Dynamic Variables</Text>
              {(() => {
                const wfVars = getWorkflowVariables(doc);
                const wfVarOpts = normalizeVariableOptions(doc.workspace?.variableOptions);
                const wfVarSources = getWorkflowVariableSources(doc);
                const catalogVars = normalizeVariableNames(workspaceLists?.variables ?? []);
                const catalogVarOpts = normalizeVariableOptions(workspaceLists?.variableOptions ?? {});
                const missingCatalogVars = catalogVars.filter((v) => !wfVars.includes(v));
                const updateVarSource = (
                  vKey: string,
                  dirVal: string,
                  typeVal: "dirs" | "files" | "entries",
                ) => {
                  updateDoc((prev) => {
                    const nextSources = getWorkflowVariableSources(prev);
                    const cleanDir = dirVal.trim();
                    if (cleanDir) {
                      nextSources[vKey] = {
                        ...(nextSources[vKey] ?? {}),
                        dir: cleanDir,
                        type: typeVal,
                      };
                    } else {
                      delete nextSources[vKey];
                    }
                    const ws = { ...(prev.workspace ?? {}) };
                    if (Object.keys(nextSources).length > 0) ws.variableSources = nextSources;
                    else delete ws.variableSources;
                    return { ...prev, workspace: ws };
                  });
                };
                return (
                  <View style={{ gap: 6 }}>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
                      {wfVars.map((v) => {
                        const opts = wfVarOpts[v] ?? [];
                        const src = wfVarSources[v];
                        const srcType: "dirs" | "files" | "entries" = src?.type ?? "dirs";
                        const inherited = opts.length === 0 ? (catalogVarOpts[v] ?? []) : [];
                        return (
                          <View
                            key={v}
                            style={{
                              flexDirection: "row",
                              flexWrap: "wrap",
                              alignItems: "center",
                              gap: 6,
                              paddingHorizontal: 8,
                              paddingVertical: 4,
                              borderRadius: 8,
                              backgroundColor: theme.colors.surface2,
                              borderWidth: 1,
                              borderColor: theme.colors.accent,
                            }}
                          >
                            <Text style={{ fontSize: 11, fontWeight: "700", color: theme.colors.accent }}>
                              {`{${v}}`}
                            </Text>
                            <TextInput
                              value={opts.join(", ")}
                              onChangeText={(txt) => {
                                const nextOpts = normalizeAssignees(txt);
                                updateDoc((prev) => {
                                  const nextMap = normalizeVariableOptions(prev.workspace?.variableOptions);
                                  if (nextOpts.length > 0) nextMap[v] = nextOpts;
                                  else delete nextMap[v];
                                  const ws = { ...(prev.workspace ?? {}) };
                                  if (Object.keys(nextMap).length > 0) ws.variableOptions = nextMap;
                                  else delete ws.variableOptions;
                                  return { ...prev, workspace: ws };
                                });
                              }}
                              placeholder={inherited.length > 0 ? `list: ${inherited.join(", ")}` : "options: a, b"}
                              placeholderTextColor={theme.colors.foregroundMuted}
                              style={{
                                ...inputStyle,
                                minWidth: 88,
                                paddingVertical: 2,
                                paddingHorizontal: 6,
                                fontSize: 11,
                              }}
                            />
                            <TextInput
                              value={src?.dir ?? ""}
                              onChangeText={(txt) => updateVarSource(v, txt, srcType)}
                              placeholder="folder (e.g. ./features)"
                              autoCapitalize="none"
                              placeholderTextColor={theme.colors.foregroundMuted}
                              style={{
                                ...inputStyle,
                                minWidth: 112,
                                paddingVertical: 2,
                                paddingHorizontal: 6,
                                fontSize: 11,
                              }}
                            />
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={`Browse folder source for ${v}`}
                              onPress={() =>
                                setFsPickerState({
                                  title: `Parent folder for {${v}}`,
                                  currentPath: src?.dir || doc.workspace?.dir || effectiveCwd || "",
                                  onSelect: (dir) => updateVarSource(v, dir, srcType),
                                })
                              }
                              style={{
                                paddingHorizontal: 6,
                                paddingVertical: 2,
                                borderRadius: 5,
                                borderWidth: 1,
                                borderColor: theme.colors.border,
                                backgroundColor: theme.colors.surface1,
                              }}
                            >
                              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>📁</Text>
                            </Pressable>
                            {src?.dir ? (
                              <Pressable
                                accessibilityRole="button"
                                onPress={() => {
                                  const order: Array<"dirs" | "files" | "entries"> = ["dirs", "files", "entries"];
                                  const nextType = order[(order.indexOf(srcType) + 1) % order.length];
                                  updateVarSource(v, src.dir, nextType);
                                }}
                                style={{
                                  paddingHorizontal: 6,
                                  paddingVertical: 2,
                                  borderRadius: 5,
                                  borderWidth: 1,
                                  borderColor: theme.colors.border,
                                  backgroundColor: theme.colors.surface1,
                                }}
                              >
                                <Text style={{ fontSize: 10.5, fontWeight: "600", color: theme.colors.foregroundMuted }}>
                                  {srcType === "dirs" ? "Folders" : srcType === "files" ? "Files" : "All"}
                                </Text>
                              </Pressable>
                            ) : null}
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={`Remove variable ${v}`}
                              onPress={() =>
                                updateDoc((prev) => {
                                  const nextMap = normalizeVariableOptions(prev.workspace?.variableOptions);
                                  delete nextMap[v];
                                  const nextSources = getWorkflowVariableSources(prev);
                                  delete nextSources[v];
                                  const ws = {
                                    ...(prev.workspace ?? {}),
                                    variables: (prev.workspace?.variables ?? []).filter((x) => x !== v),
                                  };
                                  if (Object.keys(nextMap).length > 0) ws.variableOptions = nextMap;
                                  else delete ws.variableOptions;
                                  if (Object.keys(nextSources).length > 0) ws.variableSources = nextSources;
                                  else delete ws.variableSources;
                                  return { ...prev, workspace: ws };
                                })
                              }
                            >
                              <Text style={{ fontSize: 11, fontWeight: "700", color: theme.colors.foregroundMuted }}>
                                ✕
                              </Text>
                            </Pressable>
                          </View>
                        );
                      })}
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <TextInput
                          value={newVarName}
                          onChangeText={setNewVarName}
                          placeholder="var_name"
                          autoCapitalize="none"
                          placeholderTextColor={theme.colors.foregroundMuted}
                          style={{ ...inputStyle, minWidth: 100 }}
                        />
                        <Pressable
                          accessibilityRole="button"
                          onPress={() => {
                            const clean = slugifyId(newVarName);
                            if (!clean) return;
                            updateDoc((prev) => {
                              const vars = prev.workspace?.variables ?? [];
                              if (vars.includes(clean)) return prev;
                              return {
                                ...prev,
                                workspace: { ...(prev.workspace ?? {}), variables: [...vars, clean] },
                              };
                            });
                            setNewVarName("");
                          }}
                          style={btnStyle()}
                        >
                          <Text style={btnTextStyle()}>+ Add</Text>
                        </Pressable>
                      </View>
                    </View>
                    {catalogVars.length > 0 && (
                      <View style={{ maxWidth: 260 }}>
                        <Pressable
                          accessibilityRole="button"
                          onPress={() =>
                            setSelectModal({
                              title: "Load Variable from Project List",
                              currentValue: "",
                              options: [
                                ...(missingCatalogVars.length > 0
                                  ? [{ value: "__ALL__", label: `+ Load all missing (${missingCatalogVars.length})` }]
                                  : [{ value: "__SYNC_OPTS__", label: "↻ Sync option lists" }]),
                                ...catalogVars.map((v) => ({
                                  value: v,
                                  label: `${wfVars.includes(v) ? "✓ " : "+ "}{${v}}${catalogVarOpts[v]?.length ? ` [${catalogVarOpts[v].slice(0, 3).join(", ")}${catalogVarOpts[v].length > 3 ? "…" : ""}]` : ""}`,
                                })),
                              ],
                              onSelect: (picked: string) => {
                                if (!picked) return;
                                const toAdd = picked === "__ALL__" || picked === "__SYNC_OPTS__" ? catalogVars : [picked];
                                updateDoc((prev) => {
                                  const nextVars = normalizeVariableNames([
                                    ...(prev.workspace?.variables ?? []),
                                    ...toAdd,
                                  ]);
                                  const nextOpts = normalizeVariableOptions(prev.workspace?.variableOptions);
                                  for (const v of toAdd) {
                                    if (catalogVarOpts[v]?.length) {
                                      nextOpts[v] = normalizeAssignees([...(nextOpts[v] ?? []), ...catalogVarOpts[v]]);
                                    }
                                  }
                                  const ws = { ...(prev.workspace ?? {}), variables: nextVars };
                                  if (Object.keys(nextOpts).length > 0) ws.variableOptions = nextOpts;
                                  return { ...prev, workspace: ws };
                                });
                              },
                            })
                          }
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "space-between",
                            paddingHorizontal: 10,
                            paddingVertical: 6,
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: theme.colors.border,
                            backgroundColor: theme.colors.surface0,
                            gap: 6,
                          }}
                        >
                          <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
                            {`Load list (${catalogVars.length})…`}
                          </Text>
                          <Icon name="ChevronDown" size={12} color={theme.colors.foregroundMuted} />
                        </Pressable>
                      </View>
                    )}
                  </View>
                );
              })()}
            </View>

            <View style={{ gap: 6 }}>
              <Text style={labelStyle}>Assignees (Team Roster)</Text>
              {(() => {
                const wfAssignees = getWorkflowAssignees(doc);
                const catalogAssignees = normalizeAssignees(workspaceLists?.assignees ?? []);
                const missingCatalogAssignees = catalogAssignees.filter((m) => !wfAssignees.includes(m));
                return (
                  <View style={{ gap: 6 }}>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
                      {wfAssignees.map((member) => (
                        <View
                          key={member}
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            gap: 5,
                            paddingHorizontal: 8,
                            paddingVertical: 4,
                            borderRadius: 99,
                            backgroundColor: theme.colors.surface2,
                            borderWidth: 1,
                            borderColor: theme.colors.border,
                          }}
                        >
                          <Icon name="User" size={11} color={theme.colors.foregroundMuted} />
                          <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.foreground }}>
                            {member}
                          </Text>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={`Remove assignee ${member}`}
                            onPress={() =>
                              updateDoc((prev) => {
                                const next = getWorkflowAssignees(prev).filter((x) => x !== member);
                                const ws = { ...(prev.workspace ?? {}) };
                                if (next.length > 0) ws.assignees = next;
                                else delete ws.assignees;
                                return {
                                  ...prev,
                                  workspace: Object.keys(ws).length > 0 ? ws : undefined,
                                };
                              })
                            }
                          >
                            <Text style={{ fontSize: 11, fontWeight: "700", color: theme.colors.foregroundMuted }}>
                              ✕
                            </Text>
                          </Pressable>
                        </View>
                      ))}
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <TextInput
                          value={newAssigneeName}
                          onChangeText={setNewAssigneeName}
                          placeholder="Alice, QA"
                          placeholderTextColor={theme.colors.foregroundMuted}
                          style={{ ...inputStyle, minWidth: 110 }}
                        />
                        <Pressable
                          accessibilityRole="button"
                          onPress={() => {
                            const incoming = normalizeAssignees(newAssigneeName);
                            if (incoming.length === 0) return;
                            updateDoc((prev) => {
                              const next = normalizeAssignees([
                                ...getWorkflowAssignees(prev),
                                ...incoming,
                              ]);
                              return {
                                ...prev,
                                workspace: { ...(prev.workspace ?? {}), assignees: next },
                              };
                            });
                            setNewAssigneeName("");
                          }}
                          style={btnStyle()}
                        >
                          <Text style={btnTextStyle()}>+ Add</Text>
                        </Pressable>
                      </View>
                    </View>
                    {catalogAssignees.length > 0 && (
                      <View style={{ maxWidth: 260 }}>
                        <Pressable
                          accessibilityRole="button"
                          onPress={() =>
                            setSelectModal({
                              title: "Load Assignee from Project List",
                              currentValue: "",
                              options: [
                                ...(missingCatalogAssignees.length > 0
                                  ? [{ value: "__ALL__", label: `+ Load all (${missingCatalogAssignees.length})` }]
                                  : []),
                                ...catalogAssignees.map((m) => ({
                                  value: m,
                                  label: `${wfAssignees.includes(m) ? "✓ " : "+ "}${m}`,
                                })),
                              ],
                              onSelect: (picked: string) => {
                                if (!picked) return;
                                const incoming = picked === "__ALL__" ? catalogAssignees : [picked];
                                updateDoc((prev) => {
                                  const next = normalizeAssignees([
                                    ...getWorkflowAssignees(prev),
                                    ...incoming,
                                  ]);
                                  return {
                                    ...prev,
                                    workspace: { ...(prev.workspace ?? {}), assignees: next },
                                  };
                                });
                              },
                            })
                          }
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "space-between",
                            paddingHorizontal: 10,
                            paddingVertical: 6,
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: theme.colors.border,
                            backgroundColor: theme.colors.surface0,
                            gap: 6,
                          }}
                        >
                          <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
                            {`Load list (${catalogAssignees.length})…`}
                          </Text>
                          <Icon name="ChevronDown" size={12} color={theme.colors.foregroundMuted} />
                        </Pressable>
                      </View>
                    )}
                  </View>
                );
              })()}
            </View>
          </View>

          {/* Step List with Fork/Join grouping (1 + 2-column when collapsed) & Left Skip / Right Retry Gutters */}
          {(() => {
            const renderStepCard = (
              step: WorkflowStep,
              idx: number,
              opts?: { inFork?: boolean; hideBottomConnector?: boolean },
            ) => {
            const inFork = Boolean(opts?.inFork);
            const hideBottomConnector = Boolean(opts?.hideBottomConnector);
            const expanded = Boolean(expandedSteps[step.id]);
            const skipNotes = gutterInfo.bypassByStep.get(step.id) ?? [];
            const retryNotes = gutterInfo.retryByStep.get(step.id) ?? [];
            const passEdges = asArray(step.transitions?.on_pass);
            const failEdges = asArray(step.transitions?.on_fail);
            const parallelPeers = gutterInfo.parallelPeersByStep.get(step.id) ?? new Set<string>();
            const upstreamSteps = doc.steps.filter(
              (s, sIdx) => sIdx < idx && !parallelPeers.has(s.id),
            );
            const prevSteps = doc.steps.filter(
              (s, sIdx) => sIdx <= idx && !parallelPeers.has(s.id),
            );
            const forwardSteps = doc.steps.filter(
              (s, sIdx) => sIdx > idx && !parallelPeers.has(s.id),
            );
            const incomingEdges = gutterInfo.incomingByStep.get(step.id) ?? [];
            const incomingPassCount = incomingEdges.filter((x) => x.kind === "pass").length;

            const renderDropdown = (
              title: string,
              currentValue: string,
              options: Array<{ value: string; label: string; disabled?: boolean }>,
              onSelect: (value: string) => void,
              placeholder = "Select…",
            ) => {
              const matched = options.find((o) => o.value === currentValue);
              const display = matched?.label || currentValue || placeholder;
              return (
                <Pressable
                  accessibilityRole="button"
                  onPress={() =>
                    setSelectModal({ title, currentValue, options, onSelect })
                  }
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    paddingHorizontal: 10,
                    paddingVertical: 7,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                    gap: 6,
                  }}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      flex: 1,
                      fontSize: 12,
                      color:
                        matched || currentValue
                          ? theme.colors.foreground
                          : theme.colors.foregroundMuted,
                    }}
                  >
                    {display}
                  </Text>
                  <Icon name="ChevronDown" size={13} color={theme.colors.foregroundMuted} />
                </Pressable>
              );
            };

            return (
              <View
                key={`${step.id}-${idx}`}
                onLayout={(e) => {
                  const y = e.nativeEvent.layout.y;
                  stepYOffsetsRef.current.set(step.id, y);
                  if (pendingScrollStepIdRef.current === step.id) {
                    pendingScrollStepIdRef.current = null;
                    scrollRef.current?.scrollTo({ y: Math.max(0, y - 8), animated: true });
                  }
                }}
                style={{ gap: 6 }}
              >
                <View style={{ flexDirection: "row", alignItems: "stretch", gap: 6 }}>
                  {/* Left True-Bypass Skip Gutter (dashed sky-blue lane arrows on wide layouts) */}
                  {!compact && !inFork && gutterInfo.skipLanes.length > 0 && (
                    <View
                      style={{
                        width: gutterInfo.skipLanes.length * 16 + 10,
                        position: "relative",
                      }}
                    >
                      {gutterInfo.skipLanes.map((lane, si) => {
                        const laneRight = si * 16 + 10;
                        if (lane.srcIdx === idx) {
                          return (
                            <View
                              key={`sk-src-${si}`}
                              style={{
                                position: "absolute",
                                right: 0,
                                top: 24,
                                bottom: -8,
                                width: laneRight,
                                borderLeftWidth: 2,
                                borderTopWidth: 2,
                                borderStyle: "dashed",
                                borderColor: theme.colors.accent,
                                borderTopLeftRadius: 6,
                              }}
                            />
                          );
                        }
                        if (lane.dstIdx === idx) {
                          return (
                            <View
                              key={`sk-dst-${si}`}
                              style={{
                                position: "absolute",
                                right: 0,
                                top: -8,
                                height: 32,
                                width: laneRight,
                                borderLeftWidth: 2,
                                borderBottomWidth: 2,
                                borderStyle: "dashed",
                                borderColor: theme.colors.accent,
                                borderBottomLeftRadius: 6,
                                justifyContent: "flex-end",
                                alignItems: "flex-end",
                              }}
                            >
                              <Text
                                style={{
                                  fontSize: 10,
                                  lineHeight: 10,
                                  color: theme.colors.accent,
                                  marginBottom: -5,
                                  marginRight: -2,
                                }}
                              >
                                ▶
                              </Text>
                            </View>
                          );
                        }
                        if (lane.srcIdx < idx && idx < lane.dstIdx) {
                          return (
                            <View
                              key={`sk-mid-${si}`}
                              style={{
                                position: "absolute",
                                right: laneRight - 2,
                                top: -8,
                                bottom: -8,
                                width: 2,
                                borderLeftWidth: 2,
                                borderStyle: "dashed",
                                borderColor: theme.colors.accent,
                              }}
                            />
                          );
                        }
                        return null;
                      })}
                    </View>
                  )}

                  {/* Step Editor Card */}
                  <View
                    style={{
                      flex: 1,
                      backgroundColor: theme.colors.surface1,
                      borderWidth: 1,
                      borderColor: expanded ? theme.colors.accent : theme.colors.border,
                      borderRadius: 10,
                      overflow: "hidden",
                    }}
                  >
                    {/* Step Header */}
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => {
                        const willExpand = !expandedSteps[step.id];
                        setExpandedSteps((prev) => ({ ...prev, [step.id]: willExpand }));
                        if (willExpand) {
                          updateWorkspaceSync(workspaceKey, {
                            selectedStepId: step.id,
                            focusSource: "builder",
                          });
                        }
                      }}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        paddingHorizontal: 12,
                        paddingVertical: 10,
                        backgroundColor: theme.colors.surface2,
                        gap: 8,
                      }}
                    >
                      <View style={{ flex: 1, gap: 2 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <Text
                            style={{
                              fontSize: 10,
                              fontWeight: "800",
                              color: theme.colors.accent,
                            }}
                          >
                            {`#${idx + 1}`}
                          </Text>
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
                            style={{
                              fontSize: 11,
                              color: theme.colors.foregroundMuted,
                              fontFamily: "monospace",
                            }}
                          >
                            {step.id}
                          </Text>
                        </View>
                        <Text
                          numberOfLines={1}
                          style={{ fontSize: 11, color: theme.colors.foregroundMuted }}
                        >
                          {(() => {
                            const provBadge = !step.uses
                              ? formatStepProviderBadge(step, providers)
                              : "";
                            return `${step.trigger?.type || "after_step"} · ${
                              step.uses
                                ? `uses ${step.uses}`
                                : `${provBadge ? `[${provBadge}] ` : ""}${step.executor?.agent || "orchestrator"} / ${step.executor?.model || "orchestrator"}`
                            }${step.execution?.mode === "for_each" ? " · for_each" : ""}${
                              formatStepAssigneeBadge(step) ? ` · ${formatStepAssigneeBadge(step)}` : ""
                            }`;
                          })()}
                        </Text>
                        {(skipNotes.length > 0 || retryNotes.length > 0) && (
                          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 2 }}>
                            {skipNotes.map((txt, si) => (
                              <Text
                                key={`sk-${si}`}
                                style={{
                                  fontSize: 10,
                                  fontWeight: "700",
                                  color: theme.colors.accent,
                                }}
                              >
                                {txt}
                              </Text>
                            ))}
                            {retryNotes.map((txt, ri) => (
                              <Text
                                key={`rt-${ri}`}
                                style={{
                                  fontSize: 10,
                                  fontWeight: "700",
                                  color: theme.colors.statusDanger,
                                }}
                              >
                                {txt}
                              </Text>
                            ))}
                          </View>
                        )}
                      </View>

                      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                        {idx > 0 && (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel="Move step up"
                            onPress={() =>
                              updateDoc((prev) => {
                                const next = [...prev.steps];
                                const [moved] = next.splice(idx, 1);
                                next.splice(idx - 1, 0, moved);
                                return { ...prev, steps: next };
                              })
                            }
                            style={{ padding: 4 }}
                          >
                            <Icon name="ArrowUp" size={14} color={theme.colors.foregroundMuted} />
                          </Pressable>
                        )}
                        {idx < doc.steps.length - 1 && (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel="Move step down"
                            onPress={() =>
                              updateDoc((prev) => {
                                const next = [...prev.steps];
                                const [moved] = next.splice(idx, 1);
                                next.splice(idx + 1, 0, moved);
                                return { ...prev, steps: next };
                              })
                            }
                            style={{ padding: 4 }}
                          >
                            <Icon name="ArrowDown" size={14} color={theme.colors.foregroundMuted} />
                          </Pressable>
                        )}
                        <Icon
                          name={expanded ? "ChevronUp" : "ChevronDown"}
                          size={15}
                          color={theme.colors.foregroundMuted}
                        />
                      </View>
                    </Pressable>

                    {/* Expanded Step Editor Body */}
                    {expanded && (
                      <View style={{ padding: compact ? 10 : 12, gap: 12 }}>
                        {/* Step Name (ID shown as read-only badge, matching Web & Herdr) */}
                        <View style={{ gap: 4 }}>
                          <View
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: 8,
                            }}
                          >
                            <Text style={labelStyle}>Step name</Text>
                            <View
                              style={{
                                paddingHorizontal: 7,
                                paddingVertical: 2,
                                borderRadius: 5,
                                backgroundColor: theme.colors.surface0,
                                borderWidth: 1,
                                borderColor: theme.colors.border,
                              }}
                            >
                              <Text
                                style={{
                                  fontSize: 10,
                                  fontFamily: "monospace",
                                  color: theme.colors.foregroundMuted,
                                }}
                              >
                                {`ID: ${step.id}`}
                              </Text>
                            </View>
                          </View>
                          <TextInput
                            value={step.name ?? ""}
                            onChangeText={(text) =>
                              updateStep(idx, (s) => ({ ...s, name: text }))
                            }
                            placeholder="e.g. Architecture & Design"
                            placeholderTextColor={theme.colors.foregroundMuted}
                            style={inputStyle}
                          />
                        </View>

                        {/* Assignee dropdown (selected from workspace.assignees + project roster) */}
                        <View style={{ gap: 4 }}>
                          <Text style={labelStyle}>Assignee</Text>
                          {renderDropdown(
                            "Step Assignee",
                            formatStepAssigneeBadge(step),
                            getStepAssigneeOptions(doc, step, workspaceLists?.assignees),
                            (val) => {
                              const clean = String(val || "").trim();
                              updateDoc((prev) => {
                                const nextSteps = prev.steps.map((s, sIdx) => {
                                  if (sIdx !== idx) return s;
                                  if (clean) return { ...s, assignee: clean };
                                  const nextStep = { ...s };
                                  delete nextStep.assignee;
                                  return nextStep;
                                });
                                if (!clean) return { ...prev, steps: nextSteps };
                                const existingRoster = getWorkflowAssignees(prev);
                                const nextRoster = existingRoster.includes(clean)
                                  ? existingRoster
                                  : normalizeAssignees([...existingRoster, clean]);
                                return {
                                  ...prev,
                                  workspace: { ...(prev.workspace ?? {}), assignees: nextRoster },
                                  steps: nextSteps,
                                };
                              });
                            },
                            "Unassigned",
                          )}
                        </View>

                        {/* Run as (AI Agent vs Sub-workflow) + Execution Mode + for_each + uses/with */}
                        {(() => {
                          const isSubworkflow = step.uses !== undefined;
                          const isForEach = step.execution?.mode === "for_each";
                          const upstreamOutputs: Array<{
                            ref: string;
                            label: string;
                            stepId: string;
                            name: string;
                            dir?: string;
                          }> = [];
                          for (const us of upstreamSteps) {
                            for (const o of us.outputs ?? []) {
                              if (!o?.name) continue;
                              upstreamOutputs.push({
                                ref: `steps.${us.id}.outputs.${o.name}`,
                                label: `${us.name || us.id} → ${o.name}`,
                                stepId: us.id,
                                name: o.name,
                                dir: o.dir,
                              });
                            }
                          }
                          const feItems = String(step.execution?.items || "").trim();
                          const commitsMatch = feItems.match(/^steps\.([a-zA-Z0-9_-]+)\.commits$/);
                          const matchedOut = upstreamOutputs.find((ao) => ao.ref === feItems);
                          const feSourceKind: "file" | "commits" | "custom" = commitsMatch
                            ? "commits"
                            : matchedOut || (!feItems && upstreamOutputs.length > 0)
                              ? "file"
                              : "custom";

                          return (
                            <View style={{ gap: 8 }}>
                              <View style={{ flexDirection: compact ? "column" : "row", gap: 8 }}>
                                <View style={{ flex: 1 }}>
                                  <Text style={labelStyle}>Run as</Text>
                                  {renderDropdown(
                                    "Run as",
                                    isSubworkflow ? "subworkflow" : "agent",
                                    [
                                      { value: "agent", label: "Run an AI agent" },
                                      { value: "subworkflow", label: "Call another workflow" },
                                    ],
                                    (kind) =>
                                      updateStep(idx, (s) => {
                                        if (kind === "subworkflow") {
                                          return { ...s, uses: s.uses ?? "" };
                                        }
                                        const nextStep: WorkflowStep = {
                                          ...s,
                                          executor: s.executor ?? {
                                            agent: "orchestrator",
                                            model: "orchestrator",
                                            effort: "medium",
                                          },
                                        };
                                        delete nextStep.uses;
                                        delete nextStep.with;
                                        return nextStep;
                                      }),
                                  )}
                                </View>
                                <View style={{ flex: 1 }}>
                                  <Text style={labelStyle}>Execution mode</Text>
                                  {renderDropdown(
                                    "Execution mode",
                                    isForEach ? "for_each" : "single",
                                    [
                                      { value: "single", label: "Single run" },
                                      { value: "for_each", label: "Multiple parallel runs" },
                                    ],
                                    (mode) =>
                                      updateStep(idx, (s) => ({
                                        ...s,
                                        execution:
                                          mode === "single"
                                            ? undefined
                                            : {
                                                mode: "for_each",
                                                items:
                                                  s.execution?.items ||
                                                  upstreamOutputs[0]?.ref ||
                                                  "",
                                                item_key: s.execution?.item_key || "items",
                                                dependency_field: s.execution?.dependency_field,
                                                max_concurrency:
                                                  s.execution?.max_concurrency ?? 3,
                                              },
                                      })),
                                  )}
                                </View>
                              </View>

                              {isForEach && (
                                <View
                                  style={{
                                    padding: 8,
                                    borderRadius: 8,
                                    borderWidth: 1,
                                    borderColor: theme.colors.accent,
                                    backgroundColor: theme.colors.surface0,
                                    gap: 8,
                                  }}
                                >
                                  <Text
                                    style={{
                                      fontSize: 11,
                                      fontWeight: "700",
                                      color: theme.colors.accent,
                                    }}
                                  >
                                    ⚡ Parallel runs per item
                                  </Text>
                                  <View style={{ flexDirection: compact ? "column" : "row", gap: 8 }}>
                                    <View style={{ flex: 1 }}>
                                      <Text style={labelStyle}>Split work by</Text>
                                      {renderDropdown(
                                        "Split work by",
                                        feSourceKind,
                                        [
                                          { value: "file", label: "File from previous step" },
                                          {
                                            value: "commits",
                                            label: "Git commits from previous step",
                                          },
                                          { value: "custom", label: "Custom source" },
                                        ],
                                        (kind) =>
                                          updateStep(idx, (s) => {
                                            const cur = s.execution ?? { mode: "for_each" as const };
                                            if (kind === "commits") {
                                              const firstPrev = upstreamSteps[0]?.id;
                                              return {
                                                ...s,
                                                execution: {
                                                  ...cur,
                                                  items: firstPrev
                                                    ? `steps.${firstPrev}.commits`
                                                    : "",
                                                  item_key: "commits",
                                                },
                                              };
                                            }
                                            if (kind === "file") {
                                              return {
                                                ...s,
                                                execution: {
                                                  ...cur,
                                                  items: upstreamOutputs[0]?.ref || "",
                                                  item_key:
                                                    cur.item_key === "commits"
                                                      ? ""
                                                      : (cur.item_key ?? ""),
                                                },
                                              };
                                            }
                                            return {
                                              ...s,
                                              execution: {
                                                ...cur,
                                                items: cur.items || "steps.plan.outputs.tasks.md",
                                              },
                                            };
                                          }),
                                      )}
                                    </View>
                                    <View style={{ flex: 1 }}>
                                      {feSourceKind === "commits" ? (
                                        <>
                                          <Text style={labelStyle}>Which step&apos;s commits?</Text>
                                          {renderDropdown(
                                            "Which step's commits?",
                                            feItems,
                                            [
                                              { value: "", label: "Select step…" },
                                              ...upstreamSteps.map((ps) => ({
                                                value: `steps.${ps.id}.commits`,
                                                label: ps.name || ps.id,
                                              })),
                                            ],
                                            (val) =>
                                              updateStep(idx, (s) => ({
                                                ...s,
                                                execution: {
                                                  ...(s.execution ?? { mode: "for_each" }),
                                                  items: val,
                                                  item_key: "commits",
                                                },
                                              })),
                                            "Select step…",
                                          )}
                                        </>
                                      ) : feSourceKind === "file" ? (
                                        <>
                                          <Text style={labelStyle}>Which file?</Text>
                                          {renderDropdown(
                                            "Which file?",
                                            feItems,
                                            [
                                              { value: "", label: "Select file…" },
                                              ...upstreamOutputs.map((ao) => ({
                                                value: ao.ref,
                                                label: ao.label,
                                              })),
                                            ],
                                            (val) =>
                                              updateStep(idx, (s) => ({
                                                ...s,
                                                execution: {
                                                  ...(s.execution ?? { mode: "for_each" }),
                                                  items: val,
                                                },
                                              })),
                                            "Select file…",
                                          )}
                                        </>
                                      ) : (
                                        <>
                                          <Text style={labelStyle}>Source expression</Text>
                                          <TextInput
                                            value={feItems}
                                            onChangeText={(text) =>
                                              updateStep(idx, (s) => ({
                                                ...s,
                                                execution: {
                                                  ...(s.execution ?? { mode: "for_each" }),
                                                  items: text,
                                                },
                                              }))
                                            }
                                            autoCapitalize="none"
                                            placeholder="steps.plan.outputs.use_cases.md"
                                            placeholderTextColor={theme.colors.foregroundMuted}
                                            style={inputStyle}
                                          />
                                        </>
                                      )}
                                    </View>
                                  </View>

                                  {feSourceKind !== "commits" && (
                                    <View style={{ gap: 4 }}>
                                      <Text style={labelStyle}>Section or list inside file</Text>
                                      <TextInput
                                        value={step.execution?.item_key ?? ""}
                                        onChangeText={(text) =>
                                          updateStep(idx, (s) => ({
                                            ...s,
                                            execution: {
                                              ...(s.execution ?? { mode: "for_each" }),
                                              item_key: text,
                                            },
                                          }))
                                        }
                                        placeholder="e.g. ### Use Cases, tasks"
                                        placeholderTextColor={theme.colors.foregroundMuted}
                                        style={inputStyle}
                                      />
                                    </View>
                                  )}

                                  <View style={{ flexDirection: compact ? "column" : "row", gap: 8 }}>
                                    <View style={{ flex: 1 }}>
                                      <Text style={labelStyle}>Max parallel</Text>
                                      <TextInput
                                        value={String(step.execution?.max_concurrency ?? 3)}
                                        keyboardType="numeric"
                                        onChangeText={(text) => {
                                          const n = parseInt(text, 10);
                                          updateStep(idx, (s) => ({
                                            ...s,
                                            execution: {
                                              ...(s.execution ?? { mode: "for_each" }),
                                              max_concurrency:
                                                Number.isFinite(n) && n >= 1 ? n : 1,
                                            },
                                          }));
                                        }}
                                        style={inputStyle}
                                      />
                                    </View>
                                    <View style={{ flex: 1 }}>
                                      <Text style={labelStyle}>Dependency field name</Text>
                                      <TextInput
                                        value={step.execution?.dependency_field ?? ""}
                                        onChangeText={(text) =>
                                          updateStep(idx, (s) => ({
                                            ...s,
                                            execution: {
                                              ...(s.execution ?? { mode: "for_each" }),
                                              dependency_field: text || undefined,
                                            },
                                          }))
                                        }
                                        autoCapitalize="none"
                                        placeholder="depends_on (optional)"
                                        placeholderTextColor={theme.colors.foregroundMuted}
                                        style={inputStyle}
                                      />
                                    </View>
                                  </View>
                                </View>
                              )}

                              {isSubworkflow && (
                                <View
                                  style={{
                                    padding: 8,
                                    borderRadius: 8,
                                    borderWidth: 1,
                                    borderColor: theme.colors.border,
                                    backgroundColor: theme.colors.surface0,
                                    gap: 8,
                                  }}
                                >
                                  <View style={{ gap: 4 }}>
                                    <Text style={labelStyle}>Workflow to call</Text>
                                    <TextInput
                                      value={step.uses ?? ""}
                                      onChangeText={(text) =>
                                        updateStep(idx, (s) => ({ ...s, uses: text }))
                                      }
                                      autoCapitalize="none"
                                      placeholder="./.agenticWorkflows/qa-pipeline.yaml"
                                      placeholderTextColor={theme.colors.foregroundMuted}
                                      style={inputStyle}
                                    />
                                  </View>

                                  <View style={{ gap: 6 }}>
                                    <View
                                      style={{
                                        flexDirection: "row",
                                        alignItems: "center",
                                        justifyContent: "space-between",
                                      }}
                                    >
                                      <Text style={labelStyle}>Parameters (with)</Text>
                                      <Pressable
                                        accessibilityRole="button"
                                        onPress={() =>
                                          updateStep(idx, (s) => {
                                            const cur =
                                              s.with && typeof s.with === "object"
                                                ? { ...s.with }
                                                : {};
                                            let n = Object.keys(cur).length + 1;
                                            while (`param_${n}` in cur) n += 1;
                                            cur[`param_${n}`] = "";
                                            return { ...s, with: cur };
                                          })
                                        }
                                        style={btnStyle()}
                                      >
                                        <Text style={btnTextStyle()}>+ Param</Text>
                                      </Pressable>
                                    </View>
                                    {Object.entries(step.with ?? {}).map(([wk, wv], wIdx) => (
                                      <View
                                        key={`with-${wIdx}`}
                                        style={{
                                          flexDirection: "row",
                                          alignItems: "center",
                                          gap: 6,
                                        }}
                                      >
                                        <TextInput
                                          value={wk}
                                          onChangeText={(nextKey) => {
                                            const trimmed = nextKey.trim();
                                            if (!trimmed || trimmed === wk) return;
                                            updateStep(idx, (s) => {
                                              const next: Record<string, string> = {};
                                              for (const [k, v] of Object.entries(s.with ?? {})) {
                                                next[k === wk ? trimmed : k] = String(v ?? "");
                                              }
                                              return { ...s, with: next };
                                            });
                                          }}
                                          autoCapitalize="none"
                                          placeholder="param_key"
                                          placeholderTextColor={theme.colors.foregroundMuted}
                                          style={{ ...inputStyle, flex: 1, fontFamily: "monospace" }}
                                        />
                                        <TextInput
                                          value={String(wv ?? "")}
                                          onChangeText={(text) =>
                                            updateStep(idx, (s) => ({
                                              ...s,
                                              with: { ...(s.with ?? {}), [wk]: text },
                                            }))
                                          }
                                          placeholder="value or {var}"
                                          placeholderTextColor={theme.colors.foregroundMuted}
                                          style={{ ...inputStyle, flex: 1, fontFamily: "monospace" }}
                                        />
                                        <Pressable
                                          accessibilityRole="button"
                                          onPress={() =>
                                            updateStep(idx, (s) => {
                                              const next = { ...(s.with ?? {}) };
                                              delete next[wk];
                                              return {
                                                ...s,
                                                with:
                                                  Object.keys(next).length > 0 ? next : undefined,
                                              };
                                            })
                                          }
                                          style={btnStyle()}
                                        >
                                          <Text style={btnTextStyle()}>✕</Text>
                                        </Pressable>
                                      </View>
                                    ))}
                                  </View>
                                </View>
                              )}
                            </View>
                          );
                        })()}

                        {/* Trigger Section */}
                        {(() => {
                          const hasIncomingTrigger = incomingEdges.length > 0;
                          const currentTrigType =
                            step.trigger?.type ?? (idx === 0 ? "manual" : "after_step");
                          const triggerOptions = [
                            { value: "manual", label: "Manual start (Human trigger)" },
                            {
                              value: "after_step",
                              label: hasIncomingTrigger
                                ? "After previous step completes"
                                : "After previous step completes (no incoming step)",
                              disabled: !hasIncomingTrigger && currentTrigType !== "after_step",
                            },
                            { value: "webhook", label: "Webhook event" },
                            { value: "schedule", label: "Scheduled (Cron)" },
                          ];
                          const joinOptions = [
                            { value: "all", label: "Wait for all (join: all)" },
                            { value: "any", label: "Start on first (join: any)" },
                          ];
                          const curOrAfter = step.trigger?.or_after_step?.[0] ?? "";
                          const orAfterOptions = [
                            { value: "", label: "None" },
                            ...upstreamSteps.map((us) => ({
                              value: us.id,
                              label: `${us.name || us.id} (${us.id})`,
                            })),
                          ];
                          return (
                            <View style={{ gap: 6 }}>
                              <Text style={labelStyle}>1. Start trigger</Text>
                              {renderDropdown(
                                "Start trigger",
                                currentTrigType,
                                triggerOptions,
                                (val) =>
                                  updateStep(idx, (s) => ({
                                    ...s,
                                    trigger: {
                                      ...(s.trigger ?? { type: val as WorkflowTrigger["type"] }),
                                      type: val as WorkflowTrigger["type"],
                                    },
                                  })),
                              )}

                              {currentTrigType === "after_step" && (
                                <View style={{ gap: 6 }}>
                                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
                                    {incomingEdges.length > 0 ? (
                                      incomingEdges.map((inc, ii) => (
                                        <View
                                          key={`inc-${inc.stepId}-${ii}`}
                                          style={{
                                            paddingHorizontal: 7,
                                            paddingVertical: 3,
                                            borderRadius: 5,
                                            backgroundColor: theme.colors.surface2,
                                            borderWidth: 1,
                                            borderColor:
                                              inc.kind === "fail"
                                                ? theme.colors.statusDanger
                                                : theme.colors.accent,
                                          }}
                                        >
                                          <Text
                                            style={{
                                              fontSize: 10,
                                              fontWeight: "600",
                                              color:
                                                inc.kind === "fail"
                                                  ? theme.colors.statusDanger
                                                  : theme.colors.accent,
                                            }}
                                          >
                                            {`← ${inc.stepName} (${inc.kind === "fail" ? "retry" : "pass"})`}
                                          </Text>
                                        </View>
                                      ))
                                    ) : (
                                      <Text
                                        style={{
                                          fontSize: 11,
                                          color: theme.colors.foregroundMuted,
                                        }}
                                      >
                                        No step transitions here yet
                                      </Text>
                                    )}
                                  </View>

                                  {incomingPassCount >= 2 && (
                                    <View style={{ gap: 4 }}>
                                      <Text style={labelStyle}>Join branches</Text>
                                      {renderDropdown(
                                        "Join branches",
                                        step.trigger?.join ?? "all",
                                        joinOptions,
                                        (val) =>
                                          updateStep(idx, (s) => ({
                                            ...s,
                                            trigger: {
                                              ...(s.trigger ?? { type: "after_step" }),
                                              join: val as "all" | "any",
                                            },
                                          })),
                                      )}
                                    </View>
                                  )}
                                </View>
                              )}

                              {currentTrigType === "schedule" && (
                                <View style={{ flexDirection: compact ? "column" : "row", gap: 8 }}>
                                  <View style={{ flex: 1 }}>
                                    <Text style={labelStyle}>Cron</Text>
                                    <TextInput
                                      value={step.trigger?.cron ?? ""}
                                      onChangeText={(text) =>
                                        updateStep(idx, (s) => ({
                                          ...s,
                                          trigger: {
                                            ...(s.trigger ?? { type: "schedule" }),
                                            cron: text,
                                          },
                                        }))
                                      }
                                      placeholder="0 9 * * 1-5"
                                      placeholderTextColor={theme.colors.foregroundMuted}
                                      style={inputStyle}
                                    />
                                  </View>
                                  <View style={{ flex: 1 }}>
                                    <Text style={labelStyle}>Timezone</Text>
                                    <TextInput
                                      value={step.trigger?.timezone ?? ""}
                                      onChangeText={(text) =>
                                        updateStep(idx, (s) => ({
                                          ...s,
                                          trigger: {
                                            ...(s.trigger ?? { type: "schedule" }),
                                            timezone: text || undefined,
                                          },
                                        }))
                                      }
                                      placeholder="UTC"
                                      placeholderTextColor={theme.colors.foregroundMuted}
                                      style={inputStyle}
                                    />
                                  </View>
                                </View>
                              )}

                              {currentTrigType === "webhook" && (
                                <View style={{ flexDirection: compact ? "column" : "row", gap: 8 }}>
                                  <View style={{ flex: 1 }}>
                                    <Text style={labelStyle}>Webhook Path</Text>
                                    <TextInput
                                      value={step.trigger?.path ?? ""}
                                      onChangeText={(text) =>
                                        updateStep(idx, (s) => ({
                                          ...s,
                                          trigger: {
                                            ...(s.trigger ?? { type: "webhook" }),
                                            path: text,
                                          },
                                        }))
                                      }
                                      placeholder="/hooks/pr-opened"
                                      placeholderTextColor={theme.colors.foregroundMuted}
                                      style={inputStyle}
                                    />
                                  </View>
                                  <View style={{ flex: 1 }}>
                                    <Text style={labelStyle}>Event</Text>
                                    <TextInput
                                      value={step.trigger?.event ?? ""}
                                      onChangeText={(text) =>
                                        updateStep(idx, (s) => ({
                                          ...s,
                                          trigger: {
                                            ...(s.trigger ?? { type: "webhook" }),
                                            event: text || undefined,
                                          },
                                        }))
                                      }
                                      placeholder="pull_request.opened"
                                      placeholderTextColor={theme.colors.foregroundMuted}
                                      style={inputStyle}
                                    />
                                  </View>
                                </View>
                              )}

                              {upstreamSteps.length > 0 && currentTrigType !== "after_step" && (
                                <View style={{ gap: 4 }}>
                                  <Text style={labelStyle}>
                                    Or after previous step (optional fallback)
                                  </Text>
                                  {renderDropdown(
                                    "Or after previous step",
                                    curOrAfter,
                                    orAfterOptions,
                                    (val) =>
                                      updateStep(idx, (s) => ({
                                        ...s,
                                        trigger: {
                                          ...(s.trigger ?? { type: currentTrigType }),
                                          or_after_step: val ? [val] : undefined,
                                        },
                                      })),
                                    "None",
                                  )}
                                </View>
                              )}
                            </View>
                          );
                        })()}

                        {/* 2. Inputs */}
                        {(() => {
                          const upstreamOutputs: Array<{
                            stepId: string;
                            stepName: string;
                            name: string;
                            dir?: string;
                          }> = [];
                          for (const us of upstreamSteps) {
                            for (const o of us.outputs ?? []) {
                              if (!o?.name) continue;
                              upstreamOutputs.push({
                                stepId: us.id,
                                stepName: us.name || us.id,
                                name: o.name,
                                dir: o.dir,
                              });
                            }
                          }
                          return (
                            <View style={{ gap: 6 }}>
                              <View
                                style={{
                                  flexDirection: "row",
                                  alignItems: "center",
                                  justifyContent: "space-between",
                                  flexWrap: "wrap",
                                  gap: 6,
                                }}
                              >
                                <Text style={labelStyle}>
                                  {step.inputs?.length ? `2. Inputs (${step.inputs.length})` : "2. Inputs"}
                                </Text>
                                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                                  {upstreamOutputs.length > 0 && (
                                    <Pressable
                                      accessibilityRole="button"
                                      onPress={() =>
                                        setSelectModal({
                                          title: "Add input from previous step",
                                          currentValue: "",
                                          options: upstreamOutputs.map((uo, uIdx) => ({
                                            value: String(uIdx),
                                            label: `${uo.stepName} → ${uo.name}`,
                                          })),
                                          onSelect: (val) => {
                                            const picked = upstreamOutputs[Number(val)];
                                            if (!picked) return;
                                            updateStep(idx, (s) => ({
                                              ...s,
                                              inputs: [
                                                ...(s.inputs ?? []),
                                                {
                                                  name: picked.name,
                                                  from: picked.stepId,
                                                  ...(picked.dir ? { dir: picked.dir } : {}),
                                                  required: true,
                                                },
                                              ],
                                            }));
                                          },
                                        })
                                      }
                                      style={btnStyle()}
                                    >
                                      <Text style={btnTextStyle()}>+ From previous step…</Text>
                                    </Pressable>
                                  )}
                                  <Pressable
                                    accessibilityRole="button"
                                    onPress={() =>
                                      updateStep(idx, (s) => ({
                                        ...s,
                                        inputs: [
                                          ...(s.inputs ?? []),
                                          { name: "input.md", required: true },
                                        ],
                                      }))
                                    }
                                    style={btnStyle()}
                                  >
                                    <Text style={btnTextStyle()}>+ External file</Text>
                                  </Pressable>
                                </View>
                              </View>
                              {(step.inputs ?? []).length === 0 && (
                                <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                                  No required inputs on first run
                                </Text>
                              )}
                              {(step.inputs ?? []).map((inp: WorkflowInputArtifact, iIdx) => (
                                <View
                                  key={`in-${iIdx}`}
                                  style={{
                                    padding: 8,
                                    borderRadius: 8,
                                    borderWidth: 1,
                                    borderColor: theme.colors.border,
                                    backgroundColor: theme.colors.surface0,
                                    gap: 6,
                                  }}
                                >
                                  <View
                                    style={{
                                      flexDirection: "row",
                                      alignItems: "flex-start",
                                      gap: 6,
                                    }}
                                  >
                                    {renderSplitFilenameEditor(
                                      "inputs",
                                      idx,
                                      iIdx,
                                      inp.name,
                                      (nextName) =>
                                        updateStep(idx, (s) => ({
                                          ...s,
                                          inputs: (s.inputs ?? []).map((x, j) =>
                                            j === iIdx ? { ...x, name: nextName } : x,
                                          ),
                                        })),
                                    )}
                                    <Pressable
                                      accessibilityRole="button"
                                      onPress={() =>
                                        updateStep(idx, (s) => ({
                                          ...s,
                                          inputs: (s.inputs ?? []).filter((_, j) => j !== iIdx),
                                        }))
                                      }
                                      style={btnStyle()}
                                    >
                                      <Text style={btnTextStyle()}>✕</Text>
                                    </Pressable>
                                  </View>
                                  <View
                                    style={{
                                      flexDirection: "row",
                                      flexWrap: "wrap",
                                      alignItems: "center",
                                      gap: 6,
                                    }}
                                  >
                                    <View style={{ flex: 1, minWidth: 110 }}>
                                      {renderDropdown(
                                        "Input source step",
                                        inp.from ?? "",
                                        [
                                          { value: "", label: "External / None" },
                                          ...upstreamSteps.map((us) => ({
                                            value: us.id,
                                            label: `from ${us.name || us.id}`,
                                          })),
                                        ],
                                        (val) =>
                                          updateStep(idx, (s) => ({
                                            ...s,
                                            inputs: (s.inputs ?? []).map((x, j) =>
                                              j === iIdx ? { ...x, from: val || undefined } : x,
                                            ),
                                          })),
                                        "External / None",
                                      )}
                                    </View>
                                    <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flex: 1, minWidth: 140 }}>
                                      <TextInput
                                        value={inp.dir ?? ""}
                                        onChangeText={(text) =>
                                          updateStep(idx, (s) => ({
                                            ...s,
                                            inputs: (s.inputs ?? []).map((x, j) =>
                                              j === iIdx ? { ...x, dir: text.trim() || undefined } : x,
                                            ),
                                          }))
                                        }
                                        placeholder={`dir (${doc.workspace?.dir || "workspace.dir"})`}
                                        placeholderTextColor={theme.colors.foregroundMuted}
                                        style={{ ...inputStyle, flex: 1, minWidth: 90 }}
                                      />
                                      <Pressable
                                        accessibilityRole="button"
                                        onPress={() =>
                                          setFsPickerState({
                                            title: `Input Dir (${inp.name || "artifact"})`,
                                            currentPath: inp.dir || doc.workspace?.dir || effectiveCwd || "",
                                            onSelect: (chosen) =>
                                              updateStep(idx, (s) => ({
                                                ...s,
                                                inputs: (s.inputs ?? []).map((x, j) =>
                                                  j === iIdx ? { ...x, dir: chosen || undefined } : x,
                                                ),
                                              })),
                                          })
                                        }
                                        style={btnStyle()}
                                      >
                                        <Text style={btnTextStyle()}>…</Text>
                                      </Pressable>
                                    </View>
                                    <View style={{ minWidth: 108 }}>
                                      {renderDropdown(
                                        "Input requirement",
                                        inp.required === false ? "optional" : "required",
                                        [
                                          { value: "required", label: "Always required" },
                                          { value: "optional", label: "Optional (if present)" },
                                        ],
                                        (val) =>
                                          updateStep(idx, (s) => ({
                                            ...s,
                                            inputs: (s.inputs ?? []).map((x, j) =>
                                              j === iIdx ? { ...x, required: val === "required" } : x,
                                            ),
                                          })),
                                      )}
                                    </View>
                                  </View>
                                </View>
                              ))}
                            </View>
                          );
                        })()}

                        {/* 3. Agent, model & effort (only when Run as == AI agent) */}
                        {step.uses === undefined &&
                          (() => {
                            const isDash = doc.orchestration === "dashboard";
                            const curProviderRaw = getStepExecutorProvider(step);
                            const stepProviderRes = resolveStepRuntimeProfile(
                              step,
                              selectedProvider,
                              providers,
                            );
                            const stepProviderObj =
                              (stepProviderRes.profile as ProviderSummary | null | undefined) ??
                              currentProviderObj;
                            const stepAgents = stepProviderObj?.agents ?? [];
                            const stepModels = stepProviderObj?.models ?? [];
                            const stepEfforts =
                              stepProviderObj && stepProviderObj.efforts.length > 0
                                ? stepProviderObj.efforts
                                : FALLBACK_EFFORTS;
                            const defaultProvLabel =
                              currentProviderObj?.name || selectedProvider || "Auto";
                            const providerOpts = [
                              { value: "", label: `Default (${defaultProvLabel})` },
                              ...providers.map((p) => ({
                                value: p.id,
                                label: `${p.name}${p.available ? "" : " (unavailable)"}`,
                              })),
                              ...(curProviderRaw && !stepProviderRes.matched
                                ? [{ value: curProviderRaw, label: `${curProviderRaw} (custom)` }]
                                : []),
                            ];
                            const selectedProvVal = curProviderRaw
                              ? stepProviderRes.matched
                                ? stepProviderRes.runtimeId
                                : curProviderRaw
                              : "";

                            const curAgent = String(step.executor?.agent ?? (isDash ? "" : "orchestrator")).trim();
                            const isOrchAgent = !curAgent || curAgent === "orchestrator" || curAgent === "auto";
                            const isCustomAgent =
                              Boolean(customAgentSteps[step.id]) ||
                              (!isOrchAgent && !stepAgents.includes(curAgent));
                            const agentOpts = [
                              ...(!isDash
                                ? [{ value: "orchestrator", label: "Auto (orchestrator decides)" }]
                                : []),
                              ...stepAgents.map((a) => ({ value: a, label: a })),
                              { value: "__custom__", label: "Custom agent…" },
                            ];

                            const curModel = String(step.executor?.model ?? (isDash ? "" : "orchestrator")).trim();
                            const isOrchModel = !curModel || curModel === "orchestrator";
                            const isCustomModel =
                              Boolean(customModelSteps[step.id]) ||
                              (!isOrchModel && !stepModels.includes(curModel));
                            const modelOpts = [
                              ...(!isDash
                                ? [{ value: "orchestrator", label: "Auto (orchestrator decides)" }]
                                : []),
                              ...stepModels.map((m) => ({ value: m, label: m })),
                              { value: "__custom__", label: "Custom model…" },
                            ];

                            const curEffort = step.executor?.effort ?? "medium";
                            const effortOpts = [
                              ...(!isDash
                                ? [{ value: "orchestrator", label: "Auto (orchestrator decides)" }]
                                : []),
                              ...stepEfforts.map((eff) => ({ value: eff, label: eff })),
                            ];

                            return (
                              <View style={{ gap: 8 }}>
                                <Text style={labelStyle}>3. Agent, model &amp; effort</Text>
                                <View style={{ gap: 4 }}>
                                  <Text style={labelStyle}>Provider / Host</Text>
                                  {renderDropdown(
                                    "Provider / Host",
                                    selectedProvVal,
                                    providerOpts,
                                    (val) => {
                                      updateStep(idx, (s) => {
                                        const nextExec: NonNullable<WorkflowStep["executor"]> = {
                                          ...(s.executor ?? { effort: "medium" }),
                                        };
                                        if (val) nextExec.provider = val;
                                        else delete nextExec.provider;
                                        delete nextExec.runtime;
                                        return { ...s, executor: nextExec };
                                      });
                                    },
                                    `Default (${defaultProvLabel})`,
                                  )}
                                </View>
                                <View style={{ flexDirection: compact ? "column" : "row", gap: 8 }}>
                                  <View style={{ flex: 1, gap: 4 }}>
                                    <Text style={labelStyle}>Agent</Text>
                                    {renderDropdown(
                                      "Agent",
                                      isCustomAgent ? "__custom__" : curAgent || "orchestrator",
                                      agentOpts,
                                      (val) => {
                                        if (val === "__custom__") {
                                          setCustomAgentSteps((prev) => ({ ...prev, [step.id]: true }));
                                          if (isOrchAgent) {
                                            updateStep(idx, (s) => ({
                                              ...s,
                                              executor: { ...(s.executor ?? {}), agent: "" },
                                            }));
                                          }
                                        } else {
                                          setCustomAgentSteps((prev) => ({ ...prev, [step.id]: false }));
                                          updateStep(idx, (s) => ({
                                            ...s,
                                            executor: { ...(s.executor ?? {}), agent: val },
                                          }));
                                        }
                                      },
                                    )}
                                    {isCustomAgent && (
                                      <TextInput
                                        value={isOrchAgent ? "" : curAgent}
                                        onChangeText={(text) =>
                                          updateStep(idx, (s) => ({
                                            ...s,
                                            executor: { ...(s.executor ?? {}), agent: text },
                                          }))
                                        }
                                        autoCapitalize="none"
                                        placeholder="Custom agent name"
                                        placeholderTextColor={theme.colors.foregroundMuted}
                                        style={inputStyle}
                                      />
                                    )}
                                  </View>

                                  <View style={{ flex: 1, gap: 4 }}>
                                    <Text style={labelStyle}>Model</Text>
                                    {renderDropdown(
                                      "Model",
                                      isCustomModel ? "__custom__" : curModel || "orchestrator",
                                      modelOpts,
                                      (val) => {
                                        if (val === "__custom__") {
                                          setCustomModelSteps((prev) => ({ ...prev, [step.id]: true }));
                                          if (isOrchModel) {
                                            updateStep(idx, (s) => ({
                                              ...s,
                                              executor: { ...(s.executor ?? {}), model: "" },
                                            }));
                                          }
                                        } else {
                                          setCustomModelSteps((prev) => ({ ...prev, [step.id]: false }));
                                          updateStep(idx, (s) => ({
                                            ...s,
                                            executor: { ...(s.executor ?? {}), model: val },
                                          }));
                                        }
                                      },
                                    )}
                                    {isCustomModel && (
                                      <TextInput
                                        value={isOrchModel ? "" : curModel}
                                        onChangeText={(text) =>
                                          updateStep(idx, (s) => ({
                                            ...s,
                                            executor: { ...(s.executor ?? {}), model: text },
                                          }))
                                        }
                                        autoCapitalize="none"
                                        placeholder="Custom model name"
                                        placeholderTextColor={theme.colors.foregroundMuted}
                                        style={inputStyle}
                                      />
                                    )}
                                  </View>

                                  <View style={{ flex: 1, gap: 4 }}>
                                    <Text style={labelStyle}>Effort</Text>
                                    {renderDropdown(
                                      "Effort",
                                      curEffort,
                                      effortOpts,
                                      (eff) =>
                                        updateStep(idx, (s) => ({
                                          ...s,
                                          executor: { ...(s.executor ?? {}), effort: eff },
                                        })),
                                    )}
                                  </View>
                                </View>

                                <View style={{ flexDirection: compact ? "column" : "row", gap: 8 }}>
                                  <View style={{ flex: 1 }}>
                                    <Text style={labelStyle}>Timeout (sec)</Text>
                                    <TextInput
                                      value={
                                        step.executor?.budget?.timeoutSec != null && step.executor.budget.timeoutSec > 0
                                          ? String(step.executor.budget.timeoutSec)
                                          : ""
                                      }
                                      keyboardType="numeric"
                                      placeholder="unlimited"
                                      placeholderTextColor={theme.colors.foregroundMuted}
                                      onChangeText={(text) => {
                                        const n = parseInt(text, 10);
                                        updateStep(idx, (s) => ({
                                          ...s,
                                          executor: {
                                            ...(s.executor ?? {}),
                                            budget:
                                              Number.isFinite(n) && n >= 1
                                                ? { ...(s.executor?.budget ?? {}), timeoutSec: n }
                                                : undefined,
                                          },
                                        }));
                                      }}
                                      style={inputStyle}
                                    />
                                  </View>
                                  <View style={{ flex: 1 }}>
                                    <Text style={labelStyle}>Max total runs (bounds.max)</Text>
                                    <TextInput
                                      value={step.bounds?.max != null ? String(step.bounds.max) : ""}
                                      keyboardType="numeric"
                                      placeholder="unlimited"
                                      placeholderTextColor={theme.colors.foregroundMuted}
                                      onChangeText={(text) => {
                                        const n = parseInt(text, 10);
                                        updateStep(idx, (s) => ({
                                          ...s,
                                          bounds:
                                            Number.isFinite(n) && n >= 1
                                              ? { ...(s.bounds ?? {}), max: n }
                                              : undefined,
                                        }));
                                      }}
                                      style={inputStyle}
                                    />
                                  </View>
                                </View>
                              </View>
                            );
                          })()}

                        {/* 3b. Auto-generated prompt + Retry appendix + Additional instructions */}
                        {step.uses === undefined && (
                          <View style={{ gap: 8 }}>
                            <View style={{ gap: 4 }}>
                              <View
                                style={{
                                  flexDirection: "row",
                                  alignItems: "center",
                                  justifyContent: "space-between",
                                }}
                              >
                                <Text style={labelStyle}>3b. Auto-generated prompt</Text>
                                <Text
                                  style={{
                                    fontSize: 10,
                                    fontFamily: "monospace",
                                    color: theme.colors.foregroundMuted,
                                  }}
                                >
                                  Auto-synced · Read-only
                                </Text>
                              </View>
                              <View
                                style={{
                                  padding: 8,
                                  borderRadius: 6,
                                  borderWidth: 1,
                                  borderColor: theme.colors.border,
                                  backgroundColor: theme.colors.surface0,
                                }}
                              >
                                <Text
                                  selectable
                                  style={{
                                    fontSize: 11,
                                    fontFamily: "monospace",
                                    color: theme.colors.foregroundMuted,
                                  }}
                                >
                                  {buildAutoPromptPreview(step, doc)}
                                </Text>
                              </View>
                            </View>

                            {(gutterInfo.retryTargetIds.has(step.id) ||
                              Boolean(step.retry_instruction)) && (
                              <View style={{ gap: 4 }}>
                                <View
                                  style={{
                                    flexDirection: "row",
                                    alignItems: "center",
                                    justifyContent: "space-between",
                                  }}
                                >
                                  <Text
                                    style={{
                                      fontSize: 11,
                                      fontWeight: "600",
                                      color: theme.colors.statusDanger,
                                    }}
                                  >
                                    Appended as last line on retry loop
                                  </Text>
                                  <Text
                                    style={{
                                      fontSize: 10,
                                      fontFamily: "monospace",
                                      color: theme.colors.statusDanger,
                                    }}
                                  >
                                    Auto-synced · Read-only
                                  </Text>
                                </View>
                                <View
                                  style={{
                                    padding: 8,
                                    borderRadius: 6,
                                    borderWidth: 1,
                                    borderColor: theme.colors.statusDanger,
                                    backgroundColor: theme.colors.surface0,
                                  }}
                                >
                                  <Text
                                    selectable
                                    style={{
                                      fontSize: 11,
                                      fontFamily: "monospace",
                                      color: theme.colors.statusDanger,
                                    }}
                                  >
                                    {getDefaultRetryAppendix(step, doc)}
                                  </Text>
                                </View>
                              </View>
                            )}

                            <View style={{ gap: 4 }}>
                              <Text style={labelStyle}>Additional instructions (optional)</Text>
                              <TextInput
                                multiline
                                value={step.custom_instructions ?? ""}
                                onChangeText={(text) =>
                                  updateStep(idx, (s) => ({
                                    ...s,
                                    custom_instructions: text || undefined,
                                  }))
                                }
                                textAlignVertical="top"
                                placeholder="Add extra rules, coding conventions, or domain constraints..."
                                placeholderTextColor={theme.colors.foregroundMuted}
                                style={{ ...inputStyle, minHeight: 54 }}
                              />
                            </View>
                          </View>
                        )}

                        {/* 4. Verification gates */}
                        <View style={{ gap: 6 }}>
                          <View
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              justifyContent: "space-between",
                              flexWrap: "wrap",
                              gap: 6,
                            }}
                          >
                            <Text style={labelStyle}>
                              {step.uses !== undefined
                                ? "4. Verification gates (optional)"
                                : "4. Verification gates"}
                            </Text>
                            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
                              <Pressable
                                accessibilityRole="button"
                                onPress={() =>
                                  updateStep(idx, (s) => ({
                                    ...s,
                                    verification: [
                                      ...(s.verification ?? []),
                                      {
                                        id: `gate_${(s.verification?.length ?? 0) + 1}`,
                                        type: "deterministic",
                                        command: "npm test",
                                        expectExitCode: 0,
                                      },
                                    ],
                                  }))
                                }
                                style={btnStyle()}
                              >
                                <Text style={btnTextStyle()}>+ Shell Command</Text>
                              </Pressable>
                              {doc.orchestration !== "dashboard" && (
                                <Pressable
                                  accessibilityRole="button"
                                  onPress={() =>
                                    updateStep(idx, (s) => ({
                                      ...s,
                                      verification: [
                                        ...(s.verification ?? []),
                                        {
                                          id: `gate_${(s.verification?.length ?? 0) + 1}`,
                                          type: "judge",
                                          rubric: "Verify outputs meet all requirements.",
                                        },
                                      ],
                                    }))
                                  }
                                  style={btnStyle()}
                                >
                                  <Text style={btnTextStyle()}>+ AI Review</Text>
                                </Pressable>
                              )}
                              <Pressable
                                accessibilityRole="button"
                                onPress={() =>
                                  updateStep(idx, (s) => ({
                                    ...s,
                                    verification: [
                                      ...(s.verification ?? []),
                                      {
                                        id: `gate_${(s.verification?.length ?? 0) + 1}`,
                                        type: "human",
                                        message: "Approve to continue?",
                                        decisions: {
                                          approve: { outcome: "pass" as const },
                                          reject: { outcome: "fail" as const },
                                        },
                                      },
                                    ],
                                  }))
                                }
                                style={btnStyle()}
                              >
                                <Text style={btnTextStyle()}>+ Human Approval</Text>
                              </Pressable>
                            </View>
                          </View>
                          {(step.verification ?? []).length === 0 && (
                            <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                              No verification gates (optional)
                            </Text>
                          )}
                          {(step.verification ?? []).map((gate: VerificationGate, gIdx) => (
                            <View
                              key={`gate-${gIdx}`}
                              style={{
                                padding: 8,
                                borderRadius: 8,
                                borderWidth: 1,
                                borderColor: theme.colors.border,
                                backgroundColor: theme.colors.surface0,
                                gap: 6,
                              }}
                            >
                              <View
                                style={{
                                  flexDirection: "row",
                                  alignItems: "center",
                                  justifyContent: "space-between",
                                  gap: 6,
                                  flexWrap: "wrap",
                                }}
                              >
                                <View style={{ flex: 1, minWidth: 150 }}>
                                  {renderDropdown(
                                    "Verification gate type",
                                    gate.type,
                                    [
                                      { value: "deterministic", label: "Shell command (deterministic)" },
                                      ...(doc.orchestration !== "dashboard"
                                        ? [{ value: "judge", label: "AI Review (judge)" }]
                                        : []),
                                      { value: "human", label: "Human Approval (human)" },
                                    ],
                                    (val) => {
                                      const gt = val as VerificationGate["type"];
                                      updateStep(idx, (s) => ({
                                        ...s,
                                        verification: (s.verification ?? []).map((v, j) =>
                                          j === gIdx
                                            ? {
                                                id: v.id,
                                                type: gt,
                                                ...(gt === "deterministic"
                                                  ? { command: v.command ?? "", expectExitCode: 0 }
                                                  : gt === "judge"
                                                    ? { rubric: v.rubric ?? "", rule: v.rule }
                                                    : {
                                                        message:
                                                          v.message ?? "Approve to continue?",
                                                        decisions: {
                                                          approve: { outcome: "pass" as const },
                                                          reject: { outcome: "fail" as const },
                                                        },
                                                      }),
                                              }
                                            : v,
                                        ),
                                      }));
                                    },
                                  )}
                                </View>
                                <Pressable
                                  accessibilityRole="button"
                                  onPress={() =>
                                    updateStep(idx, (s) => ({
                                      ...s,
                                      verification: (s.verification ?? []).filter((_, j) => j !== gIdx),
                                    }))
                                  }
                                  style={btnStyle()}
                                >
                                  <Text style={btnTextStyle()}>✕</Text>
                                </Pressable>
                              </View>

                              {gate.type === "deterministic" && (
                                <View style={{ flexDirection: compact ? "column" : "row", gap: 6 }}>
                                  <TextInput
                                    value={gate.command ?? ""}
                                    onChangeText={(text) =>
                                      updateStep(idx, (s) => ({
                                        ...s,
                                        verification: (s.verification ?? []).map((v, j) =>
                                          j === gIdx ? { ...v, command: text } : v,
                                        ),
                                      }))
                                    }
                                    placeholder="Shell command (e.g. npm test)"
                                    placeholderTextColor={theme.colors.foregroundMuted}
                                    style={{ ...inputStyle, flex: 1 }}
                                  />
                                  <TextInput
                                    value={String(gate.expectExitCode ?? 0)}
                                    keyboardType="numeric"
                                    onChangeText={(text) => {
                                      const code = parseInt(text, 10);
                                      updateStep(idx, (s) => ({
                                        ...s,
                                        verification: (s.verification ?? []).map((v, j) =>
                                          j === gIdx
                                            ? { ...v, expectExitCode: Number.isFinite(code) ? code : 0 }
                                            : v,
                                        ),
                                      }));
                                    }}
                                    placeholder="exit 0"
                                    placeholderTextColor={theme.colors.foregroundMuted}
                                    style={{ ...inputStyle, width: compact ? undefined : 72 }}
                                  />
                                </View>
                              )}

                              {gate.type === "judge" && (
                                <View style={{ gap: 6 }}>
                                  <TextInput
                                    value={gate.rule ?? ""}
                                    onChangeText={(text) =>
                                      updateStep(idx, (s) => ({
                                        ...s,
                                        verification: (s.verification ?? []).map((v, j) =>
                                          j === gIdx ? { ...v, rule: text || undefined } : v,
                                        ),
                                      }))
                                    }
                                    placeholder="Optional deterministic rule expression"
                                    placeholderTextColor={theme.colors.foregroundMuted}
                                    style={inputStyle}
                                  />
                                  <TextInput
                                    value={gate.rubric ?? ""}
                                    onChangeText={(text) =>
                                      updateStep(idx, (s) => ({
                                        ...s,
                                        verification: (s.verification ?? []).map((v, j) =>
                                          j === gIdx ? { ...v, rubric: text } : v,
                                        ),
                                      }))
                                    }
                                    multiline
                                    placeholder="AI review rubric..."
                                    placeholderTextColor={theme.colors.foregroundMuted}
                                    style={{ ...inputStyle, minHeight: 44 }}
                                  />
                                </View>
                              )}

                              {gate.type === "human" && (
                                <TextInput
                                  value={gate.message ?? ""}
                                  onChangeText={(text) =>
                                    updateStep(idx, (s) => ({
                                      ...s,
                                      verification: (s.verification ?? []).map((v, j) =>
                                        j === gIdx ? { ...v, message: text } : v,
                                      ),
                                    }))
                                  }
                                  placeholder="Approval prompt message..."
                                  placeholderTextColor={theme.colors.foregroundMuted}
                                  style={inputStyle}
                                />
                              )}
                            </View>
                          ))}
                        </View>

                        {/* 5. Outputs */}
                        {(() => {
                          const existingOutNames = new Set((step.outputs ?? []).map((o) => o.name));
                          const modifiableInputs = (step.inputs ?? []).filter(
                            (inp) => inp.name && !existingOutNames.has(inp.name),
                          );
                          return (
                            <View style={{ gap: 6 }}>
                              <View
                                style={{
                                  flexDirection: "row",
                                  alignItems: "center",
                                  justifyContent: "space-between",
                                  flexWrap: "wrap",
                                  gap: 6,
                                }}
                              >
                                <Text style={labelStyle}>
                                  {step.outputs?.length ? `5. Outputs (${step.outputs.length})` : "5. Outputs"}
                                </Text>
                                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                                  {modifiableInputs.length > 0 && (
                                    <Pressable
                                      accessibilityRole="button"
                                      onPress={() =>
                                        setSelectModal({
                                          title: "Mark input file as modified in place",
                                          currentValue: "",
                                          options: modifiableInputs.map((mi, mIdx) => ({
                                            value: String(mIdx),
                                            label: mi.name,
                                          })),
                                          onSelect: (val) => {
                                            const picked = modifiableInputs[Number(val)];
                                            if (!picked) return;
                                            updateStep(idx, (s) => ({
                                              ...s,
                                              outputs: [
                                                ...(s.outputs ?? []),
                                                {
                                                  name: picked.name,
                                                  mode: "update",
                                                  ...(picked.dir ? { dir: picked.dir } : {}),
                                                },
                                              ],
                                            }));
                                          },
                                        })
                                      }
                                      style={btnStyle()}
                                    >
                                      <Text style={btnTextStyle()}>+ Modify input…</Text>
                                    </Pressable>
                                  )}
                                  <Pressable
                                    accessibilityRole="button"
                                    onPress={() =>
                                      updateStep(idx, (s) => ({
                                        ...s,
                                        outputs: [
                                          ...(s.outputs ?? []),
                                          { name: "output.md", mode: "create" },
                                        ],
                                      }))
                                    }
                                    style={btnStyle()}
                                  >
                                    <Text style={btnTextStyle()}>+ New file</Text>
                                  </Pressable>
                                </View>
                              </View>
                              {(step.outputs ?? []).length === 0 && (
                                <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                                  No file outputs (e.g. code / git commits)
                                </Text>
                              )}
                              {(step.outputs ?? []).map((out: WorkflowOutputArtifact, oIdx) => (
                                <View
                                  key={`out-${oIdx}`}
                                  style={{
                                    padding: 8,
                                    borderRadius: 8,
                                    borderWidth: 1,
                                    borderColor: theme.colors.border,
                                    backgroundColor: theme.colors.surface0,
                                    gap: 6,
                                  }}
                                >
                                  <View
                                    style={{
                                      flexDirection: "row",
                                      alignItems: "flex-start",
                                      gap: 6,
                                    }}
                                  >
                                    {renderSplitFilenameEditor(
                                      "outputs",
                                      idx,
                                      oIdx,
                                      out.name,
                                      (nextName) =>
                                        updateStep(idx, (s) => ({
                                          ...s,
                                          outputs: (s.outputs ?? []).map((x, j) =>
                                            j === oIdx ? { ...x, name: nextName } : x,
                                          ),
                                        })),
                                    )}
                                    <View style={{ minWidth: 96 }}>
                                      {renderDropdown(
                                        "Output mode",
                                        out.mode || "create",
                                        [
                                          { value: "create", label: "Create" },
                                          { value: "update", label: "Update" },
                                        ],
                                        (val) =>
                                          updateStep(idx, (s) => ({
                                            ...s,
                                            outputs: (s.outputs ?? []).map((x, j) =>
                                              j === oIdx
                                                ? { ...x, mode: val as "create" | "update" }
                                                : x,
                                            ),
                                          })),
                                      )}
                                    </View>
                                    <Pressable
                                      accessibilityRole="button"
                                      onPress={() =>
                                        updateStep(idx, (s) => ({
                                          ...s,
                                          outputs: (s.outputs ?? []).filter((_, j) => j !== oIdx),
                                        }))
                                      }
                                      style={btnStyle()}
                                    >
                                      <Text style={btnTextStyle()}>✕</Text>
                                    </Pressable>
                                  </View>
                                  <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                                    <TextInput
                                      value={out.dir ?? ""}
                                      onChangeText={(text) =>
                                        updateStep(idx, (s) => ({
                                          ...s,
                                          outputs: (s.outputs ?? []).map((x, j) =>
                                            j === oIdx ? { ...x, dir: text.trim() || undefined } : x,
                                          ),
                                        }))
                                      }
                                      placeholder={`dir override (${doc.workspace?.dir || "workspace.dir"})`}
                                      placeholderTextColor={theme.colors.foregroundMuted}
                                      style={{ ...inputStyle, flex: 1 }}
                                    />
                                    <Pressable
                                      accessibilityRole="button"
                                      onPress={() =>
                                        setFsPickerState({
                                          title: `Output Dir (${out.name || "artifact"})`,
                                          currentPath: out.dir || doc.workspace?.dir || effectiveCwd || "",
                                          onSelect: (chosen) =>
                                            updateStep(idx, (s) => ({
                                              ...s,
                                              outputs: (s.outputs ?? []).map((x, j) =>
                                                j === oIdx ? { ...x, dir: chosen || undefined } : x,
                                              ),
                                            })),
                                        })
                                      }
                                      style={btnStyle()}
                                    >
                                      <Text style={btnTextStyle()}>…</Text>
                                    </Pressable>
                                  </View>
                                </View>
                              ))}
                            </View>
                          );
                        })()}

                        {/* on_pass Transitions */}
                        <View style={{ gap: 6 }}>
                          <View
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              justifyContent: "space-between",
                            }}
                          >
                            <Text style={labelStyle}>Next step (on pass)</Text>
                            <Pressable
                              accessibilityRole="button"
                              onPress={() =>
                                updateStep(idx, (s) => {
                                  const next: PassEdge[] = [...asArray(s.transitions?.on_pass), { goto: "END" }];
                                  return {
                                    ...s,
                                    transitions: {
                                      ...(s.transitions ?? {}),
                                      on_pass: next.length === 1 ? next[0] : next,
                                    },
                                  };
                                })
                              }
                              style={btnStyle()}
                            >
                              <Text style={btnTextStyle()}>+ Add condition</Text>
                            </Pressable>
                          </View>

                          {passEdges.map((edge, eIdx) => {
                            const isParallel = Array.isArray(edge.parallel);
                            return (
                              <View
                                key={`pe-${eIdx}`}
                                style={{
                                  padding: 8,
                                  borderRadius: 8,
                                  borderWidth: 1,
                                  borderColor: theme.colors.border,
                                  backgroundColor: theme.colors.surface0,
                                  gap: 6,
                                }}
                              >
                                <View
                                  style={{
                                    flexDirection: "row",
                                    alignItems: "center",
                                    justifyContent: "space-between",
                                    gap: 6,
                                  }}
                                >
                                  <View style={{ flex: 1 }}>
                                    {renderDropdown(
                                      "Transition mode",
                                      isParallel ? "parallel" : "goto",
                                      [
                                        { value: "goto", label: "Single next step (goto)" },
                                        {
                                          value: "parallel",
                                          label:
                                            forwardSteps.length >= 2 || isParallel
                                              ? "Run steps in parallel (∥)"
                                              : "Run in parallel (needs 2+ next steps)",
                                          disabled: forwardSteps.length < 2 && !isParallel,
                                        },
                                      ],
                                      (mode) =>
                                        updateStep(idx, (s) => {
                                          const arr = asArray(s.transitions?.on_pass).map((pe, j) =>
                                            j === eIdx
                                              ? mode === "parallel"
                                                ? {
                                                    when: pe.when,
                                                    parallel:
                                                      pe.parallel && pe.parallel.length > 0
                                                        ? pe.parallel
                                                        : forwardSteps
                                                            .slice(0, 2)
                                                            .map((fs) => fs.id),
                                                  }
                                                : {
                                                    when: pe.when,
                                                    goto: pe.goto || forwardSteps[0]?.id || "END",
                                                  }
                                              : pe,
                                          );
                                          return {
                                            ...s,
                                            transitions: {
                                              ...(s.transitions ?? {}),
                                              on_pass: arr.length === 1 ? arr[0] : arr,
                                            },
                                          };
                                        }),
                                    )}
                                  </View>
                                  <Pressable
                                    accessibilityRole="button"
                                    onPress={() =>
                                      updateStep(idx, (s) => {
                                        const arr = asArray(s.transitions?.on_pass).filter(
                                          (_, j) => j !== eIdx,
                                        );
                                        return {
                                          ...s,
                                          transitions: {
                                            ...(s.transitions ?? {}),
                                            on_pass:
                                              arr.length === 0
                                                ? undefined
                                                : arr.length === 1
                                                  ? arr[0]
                                                  : arr,
                                          },
                                        };
                                      })
                                    }
                                    style={btnStyle()}
                                  >
                                    <Text style={btnTextStyle()}>✕</Text>
                                  </Pressable>
                                </View>

                                {!isParallel ? (
                                  renderDropdown(
                                    "Next step (on pass)",
                                    edge.goto ?? "END",
                                    [
                                      ...forwardSteps.map((fs) => ({
                                        value: fs.id,
                                        label: `${fs.name || fs.id} (${fs.id})`,
                                      })),
                                      { value: "END", label: "✓ Complete Workflow (END)" },
                                    ],
                                    (t) =>
                                      updateStep(idx, (s) => {
                                        const arr = asArray(s.transitions?.on_pass).map((pe, j) =>
                                          j === eIdx ? { ...pe, goto: t } : pe,
                                        );
                                        return {
                                          ...s,
                                          transitions: {
                                            ...(s.transitions ?? {}),
                                            on_pass: arr.length === 1 ? arr[0] : arr,
                                          },
                                        };
                                      }),
                                  )
                                ) : (
                                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
                                    {forwardSteps.map((fs) => {
                                      const sid = fs.id;
                                      const cur = edge.parallel ?? [];
                                      const active = cur.includes(sid);
                                      return (
                                        <Pressable
                                          key={sid}
                                          accessibilityRole="button"
                                          onPress={() =>
                                            updateStep(idx, (s) => {
                                              const arr = asArray(s.transitions?.on_pass).map(
                                                (pe, j) => {
                                                  if (j !== eIdx) return pe;
                                                  const list = pe.parallel ?? [];
                                                  const next = list.includes(sid)
                                                    ? list.filter((x) => x !== sid)
                                                    : [...list, sid];
                                                  return { ...pe, parallel: next };
                                                },
                                              );
                                              return {
                                                ...s,
                                                transitions: {
                                                  ...(s.transitions ?? {}),
                                                  on_pass: arr.length === 1 ? arr[0] : arr,
                                                },
                                              };
                                            })
                                          }
                                          style={btnStyle({ active })}
                                        >
                                          <Text style={btnTextStyle({ active })}>
                                            {active ? `✓ ${fs.name || sid}` : fs.name || sid}
                                          </Text>
                                        </Pressable>
                                      );
                                    })}
                                  </View>
                                )}

                                <TextInput
                                  value={edge.when ?? ""}
                                  onChangeText={(text) =>
                                    updateStep(idx, (s) => {
                                      const arr = asArray(s.transitions?.on_pass).map((pe, j) =>
                                        j === eIdx ? { ...pe, when: text || undefined } : pe,
                                      );
                                      return {
                                        ...s,
                                        transitions: {
                                          ...(s.transitions ?? {}),
                                          on_pass: arr.length === 1 ? arr[0] : arr,
                                        },
                                      };
                                    })
                                  }
                                  placeholder="Optional when condition (e.g. scope == 'ui')"
                                  placeholderTextColor={theme.colors.foregroundMuted}
                                  style={inputStyle}
                                />
                              </View>
                            );
                          })}
                        </View>

                        {/* on_fail Transitions */}
                        <View style={{ gap: 6 }}>
                          <View
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              justifyContent: "space-between",
                            }}
                          >
                            <Text style={labelStyle}>On Fail Transitions ({failEdges.length})</Text>
                            <Pressable
                              accessibilityRole="button"
                              onPress={() =>
                                updateStep(idx, (s) => {
                                  const next: FailEdge[] = [
                                    ...asArray(s.transitions?.on_fail),
                                    { goto: s.id, bounds: { max: 2 } },
                                  ];
                                  return {
                                    ...s,
                                    transitions: {
                                      ...(s.transitions ?? {}),
                                      on_fail: next.length === 1 ? next[0] : next,
                                    },
                                  };
                                })
                              }
                              style={btnStyle()}
                            >
                              <Text style={btnTextStyle()}>↺ Add retry loop</Text>
                            </Pressable>
                          </View>

                          {failEdges.map((fe, fIdx) => (
                            <View
                              key={`fe-${fIdx}`}
                              style={{
                                padding: 8,
                                borderRadius: 8,
                                borderWidth: 1,
                                borderColor: theme.colors.statusDanger,
                                backgroundColor: theme.colors.surface0,
                                gap: 6,
                              }}
                            >
                              <View
                                style={{
                                  flexDirection: "row",
                                  alignItems: "center",
                                  justifyContent: "space-between",
                                }}
                              >
                                <Text
                                  style={{
                                    fontSize: 11,
                                    fontWeight: "700",
                                    color: theme.colors.statusDanger,
                                  }}
                                >
                                  Retry / Fail Target
                                </Text>
                                <Pressable
                                  accessibilityRole="button"
                                  onPress={() =>
                                    updateStep(idx, (s) => {
                                      const arr = asArray(s.transitions?.on_fail).filter(
                                        (_, j) => j !== fIdx,
                                      );
                                      return {
                                        ...s,
                                        transitions: {
                                          ...(s.transitions ?? {}),
                                          on_fail:
                                            arr.length === 0
                                              ? undefined
                                              : arr.length === 1
                                                ? arr[0]
                                                : arr,
                                        },
                                      };
                                    })
                                  }
                                  style={btnStyle()}
                                >
                                  <Text style={btnTextStyle()}>✕</Text>
                                </Pressable>
                              </View>

                              {renderDropdown(
                                "Retry / Fail Target",
                                fe.goto ?? "HUMAN_ESCALATION",
                                [
                                  ...prevSteps.map((ps) => ({
                                    value: ps.id,
                                    label: `${ps.name || ps.id}${ps.id === step.id ? " [self retry]" : ""}`,
                                  })),
                                  { value: "HUMAN_ESCALATION", label: "⚠ Escalate to Human" },
                                  { value: "ABORT", label: "✕ Abort Workflow" },
                                ],
                                (t) =>
                                  updateStep(idx, (s) => {
                                    const arr = asArray(s.transitions?.on_fail).map((x, j) =>
                                      j === fIdx ? { ...x, goto: t } : x,
                                    );
                                    return {
                                      ...s,
                                      transitions: {
                                        ...(s.transitions ?? {}),
                                        on_fail: arr.length === 1 ? arr[0] : arr,
                                      },
                                    };
                                  }),
                              )}

                              <View style={{ flexDirection: compact ? "column" : "row", gap: 6 }}>
                                <View style={{ width: compact ? undefined : 90 }}>
                                  <Text style={labelStyle}>Max Retries</Text>
                                  <TextInput
                                    value={String(fe.bounds?.max ?? 2)}
                                    keyboardType="numeric"
                                    onChangeText={(text) => {
                                      const n = parseInt(text, 10);
                                      updateStep(idx, (s) => {
                                        const arr = asArray(s.transitions?.on_fail).map((x, j) =>
                                          j === fIdx
                                            ? {
                                                ...x,
                                                bounds: {
                                                  ...(x.bounds ?? { max: 1 }),
                                                  max: Number.isFinite(n) && n >= 1 ? n : 1,
                                                },
                                              }
                                            : x,
                                        );
                                        return {
                                          ...s,
                                          transitions: {
                                            ...(s.transitions ?? {}),
                                            on_fail: arr.length === 1 ? arr[0] : arr,
                                          },
                                        };
                                      });
                                    }}
                                    style={inputStyle}
                                  />
                                </View>
                                {(() => {
                                  const rawEscTarget =
                                    (doc.steps ?? []).find((s) => s && s.id === fe.goto) ?? step;
                                  const escProbeStep: WorkflowStep = fe.escalate?.provider
                                    ? {
                                        ...rawEscTarget,
                                        executor: {
                                          ...(rawEscTarget.executor ?? { effort: "medium" }),
                                          provider: fe.escalate.provider,
                                        },
                                      }
                                    : rawEscTarget;
                                  const escProvRes = resolveStepRuntimeProfile(
                                    escProbeStep,
                                    selectedProvider,
                                    providers,
                                  );
                                  const escProviderObj =
                                    (escProvRes.profile as ProviderSummary | null | undefined) ??
                                    currentProviderObj;
                                  const escModels = escProviderObj?.models ?? providerModels;
                                  const escEfforts =
                                    escProviderObj && escProviderObj.efforts.length > 0
                                      ? escProviderObj.efforts
                                      : providerEfforts;
                                  return (
                                    <>
                                <View style={{ flex: 1 }}>
                                  <Text style={labelStyle}>Escalate Model</Text>
                                  {renderDropdown(
                                    "Escalate Model",
                                    fe.escalate?.model ?? "",
                                    [
                                      { value: "", label: "Keep same model" },
                                      ...escModels.map((m) => ({ value: m, label: m })),
                                    ],
                                    (val) =>
                                      updateStep(idx, (s) => {
                                        const arr = asArray(s.transitions?.on_fail).map((x, j) =>
                                          j === fIdx
                                            ? {
                                                ...x,
                                                escalate:
                                                  val || x.escalate?.effort || x.escalate?.provider
                                                    ? { ...(x.escalate ?? {}), model: val || undefined }
                                                    : undefined,
                                              }
                                            : x,
                                        );
                                        return {
                                          ...s,
                                          transitions: {
                                            ...(s.transitions ?? {}),
                                            on_fail: arr.length === 1 ? arr[0] : arr,
                                          },
                                        };
                                      }),
                                    "Keep same model",
                                  )}
                                </View>
                                <View style={{ flex: 1 }}>
                                  <Text style={labelStyle}>Escalate Effort</Text>
                                  {renderDropdown(
                                    "Escalate Effort",
                                    fe.escalate?.effort ?? "",
                                    [
                                      { value: "", label: "Keep same effort" },
                                      { value: "+1", label: "+1 level (auto step-up)" },
                                      ...escEfforts.map((e) => ({ value: e, label: e })),
                                    ],
                                    (val) =>
                                      updateStep(idx, (s) => {
                                        const arr = asArray(s.transitions?.on_fail).map((x, j) =>
                                          j === fIdx
                                            ? {
                                                ...x,
                                                escalate:
                                                  val || x.escalate?.model || x.escalate?.provider
                                                    ? {
                                                        ...(x.escalate ?? {}),
                                                        effort: val || undefined,
                                                      }
                                                    : undefined,
                                              }
                                            : x,
                                        );
                                        return {
                                          ...s,
                                          transitions: {
                                            ...(s.transitions ?? {}),
                                            on_fail: arr.length === 1 ? arr[0] : arr,
                                          },
                                        };
                                      }),
                                    "Keep same effort",
                                  )}
                                </View>
                                    </>
                                  );
                                })()}
                              </View>

                              <View style={{ gap: 4 }}>
                                <Text style={labelStyle}>On Exhausted Goto</Text>
                                {renderDropdown(
                                  "On Exhausted Goto",
                                  fe.onExhausted?.goto ?? "",
                                  [
                                    { value: "", label: "None" },
                                    { value: "HUMAN_ESCALATION", label: "⚠ Escalate to Human" },
                                    { value: "ABORT", label: "✕ Abort Workflow" },
                                    ...prevSteps.map((ps) => ({
                                      value: ps.id,
                                      label: ps.name || ps.id,
                                    })),
                                  ],
                                  (t) =>
                                    updateStep(idx, (s) => {
                                      const arr = asArray(s.transitions?.on_fail).map((x, j) =>
                                        j === fIdx
                                          ? { ...x, onExhausted: t ? { goto: t } : undefined }
                                          : x,
                                      );
                                      return {
                                        ...s,
                                        transitions: {
                                          ...(s.transitions ?? {}),
                                          on_fail: arr.length === 1 ? arr[0] : arr,
                                        },
                                      };
                                    }),
                                  "None",
                                )}
                              </View>

                              <View style={{ gap: 4 }}>
                                <Text style={labelStyle}>Condition (when, optional)</Text>
                                <TextInput
                                  value={fe.when ?? ""}
                                  onChangeText={(text) =>
                                    updateStep(idx, (s) => {
                                      const arr = asArray(s.transitions?.on_fail).map((x, j) =>
                                        j === fIdx ? { ...x, when: text || undefined } : x,
                                      );
                                      return {
                                        ...s,
                                        transitions: {
                                          ...(s.transitions ?? {}),
                                          on_fail: arr.length === 1 ? arr[0] : arr,
                                        },
                                      };
                                    })
                                  }
                                  autoCapitalize="none"
                                  placeholder="e.g. verification.tests.exitCode != 0"
                                  placeholderTextColor={theme.colors.foregroundMuted}
                                  style={inputStyle}
                                />
                              </View>

                              {/* on_fail.inject key-value mappings */}
                              <View style={{ gap: 6 }}>
                                <View
                                  style={{
                                    flexDirection: "row",
                                    alignItems: "center",
                                    justifyContent: "space-between",
                                  }}
                                >
                                  <Text style={labelStyle}>
                                    Inject on Retry ({Object.keys(fe.inject ?? {}).length})
                                  </Text>
                                  <Pressable
                                    accessibilityRole="button"
                                    onPress={() =>
                                      updateStep(idx, (s) => {
                                        const arr = asArray(s.transitions?.on_fail).map((x, j) => {
                                          if (j !== fIdx) return x;
                                          const cur = { ...(x.inject ?? {}) };
                                          const n = Object.keys(cur).length + 1;
                                          cur[`feedback_${n}`] = "verification.stderr";
                                          return { ...x, inject: cur };
                                        });
                                        return {
                                          ...s,
                                          transitions: {
                                            ...(s.transitions ?? {}),
                                            on_fail: arr.length === 1 ? arr[0] : arr,
                                          },
                                        };
                                      })
                                    }
                                    style={btnStyle()}
                                  >
                                    <Text style={btnTextStyle()}>+ Inject</Text>
                                  </Pressable>
                                </View>
                                {Object.entries(fe.inject ?? {}).map(([ik, iv], iIdx) => (
                                  <View
                                    key={`inj-${iIdx}`}
                                    style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
                                  >
                                    <TextInput
                                      value={ik}
                                      onChangeText={(nextKey) => {
                                        const trimmed = nextKey.trim();
                                        if (!trimmed || trimmed === ik) return;
                                        updateStep(idx, (s) => {
                                          const arr = asArray(s.transitions?.on_fail).map((x, j) => {
                                            if (j !== fIdx) return x;
                                            const next: Record<string, string> = {};
                                            for (const [k, v] of Object.entries(x.inject ?? {})) {
                                              next[k === ik ? trimmed : k] = String(v);
                                            }
                                            return { ...x, inject: next };
                                          });
                                          return {
                                            ...s,
                                            transitions: {
                                              ...(s.transitions ?? {}),
                                              on_fail: arr.length === 1 ? arr[0] : arr,
                                            },
                                          };
                                        });
                                      }}
                                      autoCapitalize="none"
                                      placeholder="key"
                                      placeholderTextColor={theme.colors.foregroundMuted}
                                      style={{ ...inputStyle, flex: 1, fontFamily: "monospace" }}
                                    />
                                    <TextInput
                                      value={String(iv ?? "")}
                                      onChangeText={(text) =>
                                        updateStep(idx, (s) => {
                                          const arr = asArray(s.transitions?.on_fail).map((x, j) =>
                                            j === fIdx
                                              ? {
                                                  ...x,
                                                  inject: { ...(x.inject ?? {}), [ik]: text },
                                                }
                                              : x,
                                          );
                                          return {
                                            ...s,
                                            transitions: {
                                              ...(s.transitions ?? {}),
                                              on_fail: arr.length === 1 ? arr[0] : arr,
                                            },
                                          };
                                        })
                                      }
                                      autoCapitalize="none"
                                      placeholder="outputs.review.report.md"
                                      placeholderTextColor={theme.colors.foregroundMuted}
                                      style={{ ...inputStyle, flex: 1.4, fontFamily: "monospace" }}
                                    />
                                    <Pressable
                                      accessibilityRole="button"
                                      onPress={() =>
                                        updateStep(idx, (s) => {
                                          const arr = asArray(s.transitions?.on_fail).map((x, j) => {
                                            if (j !== fIdx) return x;
                                            const next = { ...(x.inject ?? {}) };
                                            delete next[ik];
                                            return {
                                              ...x,
                                              inject:
                                                Object.keys(next).length > 0 ? next : undefined,
                                            };
                                          });
                                          return {
                                            ...s,
                                            transitions: {
                                              ...(s.transitions ?? {}),
                                              on_fail: arr.length === 1 ? arr[0] : arr,
                                            },
                                          };
                                        })
                                      }
                                      style={btnStyle()}
                                    >
                                      <Text style={btnTextStyle()}>✕</Text>
                                    </Pressable>
                                  </View>
                                ))}
                              </View>
                            </View>
                          ))}
                        </View>

                        {/* Step Card Footer Actions: Delete with confirmation */}
                        <View
                          style={{
                            flexDirection: "row",
                            justifyContent: "flex-end",
                            gap: 8,
                            paddingTop: 6,
                            borderTopWidth: 1,
                            borderTopColor: theme.colors.border,
                          }}
                        >
                          {confirmDeleteStepId === step.id ? (
                            <>
                              <Pressable
                                accessibilityRole="button"
                                onPress={() => setConfirmDeleteStepId(null)}
                                style={btnStyle()}
                              >
                                <Text style={btnTextStyle()}>Cancel</Text>
                              </Pressable>
                              <Pressable
                                accessibilityRole="button"
                                onPress={() => {
                                  updateDoc((prev) => deleteStepAndRewire(prev, idx));
                                  setConfirmDeleteStepId(null);
                                }}
                                style={btnStyle({ danger: true })}
                              >
                                <Text style={btnTextStyle({ danger: true })}>Confirm Delete</Text>
                              </Pressable>
                            </>
                          ) : (
                            <Pressable
                              accessibilityRole="button"
                              onPress={() => setConfirmDeleteStepId(step.id)}
                              style={btnStyle()}
                            >
                              <Icon name="Trash2" size={13} color={theme.colors.statusDanger} />
                              <Text
                                style={{
                                  fontSize: 11,
                                  fontWeight: "600",
                                  color: theme.colors.statusDanger,
                                }}
                              >
                                Delete Step
                              </Text>
                            </Pressable>
                          )}
                        </View>
                      </View>
                    )}
                  </View>

                  {/* Right Crimson Retry Loop Gutter (dashed lane arrows on wide layouts) */}
                  {!compact && !inFork && gutterInfo.retryLanes.length > 0 && (
                    <View
                      style={{
                        width: gutterInfo.retryLanes.length * 16 + 10,
                        position: "relative",
                      }}
                    >
                      {gutterInfo.retryLanes.map((lane, ri) => {
                        const laneLeft = ri * 16 + 10;
                        if (lane.srcIdx === idx && lane.dstIdx === idx) {
                          return (
                            <View
                              key={`rt-self-${ri}`}
                              style={{
                                position: "absolute",
                                left: 0,
                                top: 14,
                                height: 28,
                                width: laneLeft,
                                borderRightWidth: 2,
                                borderTopWidth: 2,
                                borderBottomWidth: 2,
                                borderStyle: "dashed",
                                borderColor: theme.colors.statusDanger,
                                borderTopRightRadius: 6,
                                borderBottomRightRadius: 6,
                                justifyContent: "flex-start",
                                alignItems: "flex-start",
                              }}
                            >
                              <Text
                                style={{
                                  fontSize: 10,
                                  lineHeight: 10,
                                  color: theme.colors.statusDanger,
                                  marginTop: -6,
                                  marginLeft: -2,
                                }}
                              >
                                ◀
                              </Text>
                            </View>
                          );
                        }
                        if (lane.srcIdx === idx) {
                          return (
                            <View
                              key={`rt-src-${ri}`}
                              style={{
                                position: "absolute",
                                left: 0,
                                top: -8,
                                height: 36,
                                width: laneLeft,
                                borderRightWidth: 2,
                                borderBottomWidth: 2,
                                borderStyle: "dashed",
                                borderColor: theme.colors.statusDanger,
                                borderBottomRightRadius: 6,
                              }}
                            />
                          );
                        }
                        if (lane.dstIdx === idx) {
                          return (
                            <View
                              key={`rt-dst-${ri}`}
                              style={{
                                position: "absolute",
                                left: 0,
                                top: 18,
                                bottom: -8,
                                width: laneLeft,
                                borderRightWidth: 2,
                                borderTopWidth: 2,
                                borderStyle: "dashed",
                                borderColor: theme.colors.statusDanger,
                                borderTopRightRadius: 6,
                                justifyContent: "flex-start",
                                alignItems: "flex-start",
                              }}
                            >
                              <Text
                                style={{
                                  fontSize: 10,
                                  lineHeight: 10,
                                  color: theme.colors.statusDanger,
                                  marginTop: -6,
                                  marginLeft: -2,
                                }}
                              >
                                ◀
                              </Text>
                            </View>
                          );
                        }
                        if (lane.dstIdx < idx && idx < lane.srcIdx) {
                          return (
                            <View
                              key={`rt-mid-${ri}`}
                              style={{
                                position: "absolute",
                                left: laneLeft - 2,
                                top: -8,
                                bottom: -8,
                                width: 2,
                                borderRightWidth: 2,
                                borderStyle: "dashed",
                                borderColor: theme.colors.statusDanger,
                              }}
                            />
                          );
                        }
                        return null;
                      })}
                    </View>
                  )}
                </View>

                {/* Between-step connector arrow with centered + button (matches Web & Herdr) */}
                {!hideBottomConnector && idx < doc.steps.length - 1 && (
                  <View style={{ alignItems: "center", paddingVertical: 2 }}>
                    <View
                      style={{
                        width: 2,
                        height: 10,
                        backgroundColor: theme.colors.border,
                      }}
                    />
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Insert step between"
                      onPress={() => {
                        const inserted = insertStepAndRewire(doc, idx);
                        updateDoc(() => inserted.doc);
                        setExpandedSteps((prev) => ({ ...prev, [inserted.newStep.id]: true }));
                      }}
                      style={{
                        width: 22,
                        height: 22,
                        borderRadius: 11,
                        borderWidth: 1,
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surface1,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 13,
                          fontWeight: "700",
                          lineHeight: 15,
                          color: theme.colors.foregroundMuted,
                        }}
                      >
                        +
                      </Text>
                    </Pressable>
                    <View
                      style={{
                        width: 2,
                        height: 8,
                        backgroundColor: theme.colors.border,
                      }}
                    />
                    <Text
                      style={{
                        fontSize: 9,
                        lineHeight: 9,
                        color: theme.colors.foregroundMuted,
                      }}
                    >
                      ▼
                    </Text>
                  </View>
                )}
              </View>
            );
            };

            return renderTree.items.map((item, itemIdx) => {
              const nextItem = renderTree.items[itemIdx + 1] ?? null;
              if (item.type === "step") {
                const step = doc.steps[item.stepIndex];
                if (!step) return null;
                const nextIsForkFromHere =
                  nextItem?.type === "fork" && nextItem.sourceStepId === step.id;
                return (
                  <View key={`tree-step-${step.id}-${item.stepIndex}`} style={{ gap: 4 }}>
                    {item.joinBanner ? (
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 10,
                          paddingTop: 8,
                          paddingBottom: 4,
                        }}
                      >
                        <View style={{ flex: 1, height: 1, backgroundColor: theme.colors.border }} />
                        <Text
                          numberOfLines={1}
                          style={{
                            fontSize: 11.5,
                            fontWeight: "500",
                            color: theme.colors.foregroundMuted,
                          }}
                        >
                          {`Join (${item.joinBanner.joinMode}) · ${item.joinBanner.fromStepNames.join(", ")}`}
                        </Text>
                        <View style={{ flex: 1, height: 1, backgroundColor: theme.colors.border }} />
                      </View>
                    ) : null}
                    {renderStepCard(step, item.stepIndex, {
                      hideBottomConnector: nextIsForkFromHere || itemIdx === renderTree.items.length - 1,
                    })}
                    {nextIsForkFromHere ? (
                      <View style={{ alignItems: "center" }}>
                        <View
                          style={{
                            width: 1,
                            height: 12,
                            backgroundColor: theme.colors.border,
                          }}
                        />
                      </View>
                    ) : null}
                  </View>
                );
              }

              // Fork Card + per-Branch Cards with restrained branch accents (theme tokens only)
              const rawFilter = forkFilter[item.id];
              const activeFilter: "all" | number =
                typeof rawFilter === "number" && rawFilter >= 0 && rawFilter < item.branches.length
                  ? rawFilter
                  : "all";
              const visibleBranches =
                activeFilter === "all"
                  ? item.branches
                  : [item.branches[activeFilter]].filter(Boolean);

              return (
                <View
                  key={`tree-fork-${item.id}`}
                  style={{
                    borderRadius: 12,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                    padding: compact ? 10 : 12,
                    gap: 10,
                  }}
                >
                  {/* Fork Header + Segmented Branch Filter */}
                  <View style={{ gap: 8 }}>
                    <Text
                      numberOfLines={1}
                      style={{
                        fontSize: 12,
                        fontWeight: "500",
                        color: theme.colors.foregroundMuted,
                        paddingHorizontal: 2,
                      }}
                    >
                      {`${item.kind === "parallel" ? "Parallel" : "Conditional"} from ${item.sourceStepName} · ${item.branches.length} branches`}
                    </Text>

                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => setForkFilter((prev) => ({ ...prev, [item.id]: "all" }))}
                        style={{
                          paddingHorizontal: 10,
                          paddingVertical: 5,
                          borderRadius: 7,
                          borderWidth: 1,
                          borderColor:
                            activeFilter === "all" ? theme.colors.foreground : theme.colors.border,
                          backgroundColor:
                            activeFilter === "all" ? theme.colors.surface2 : theme.colors.surface1,
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 11.5,
                            fontWeight: activeFilter === "all" ? "600" : "500",
                            color:
                              activeFilter === "all"
                                ? theme.colors.foreground
                                : theme.colors.foregroundMuted,
                          }}
                        >
                          {`All (${item.totalStepCount})`}
                        </Text>
                      </Pressable>
                      {item.branches.map((br) => {
                        const accent = branchAccents[br.index % branchAccents.length];
                        const isSelTab = activeFilter === br.index;
                        return (
                          <Pressable
                            key={`ftab-${item.id}-${br.index}`}
                            accessibilityRole="button"
                            onPress={() =>
                              setForkFilter((prev) => ({ ...prev, [item.id]: br.index }))
                            }
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              gap: 6,
                              paddingHorizontal: 10,
                              paddingVertical: 5,
                              borderRadius: 7,
                              borderWidth: 1,
                              borderColor: isSelTab ? theme.colors.foreground : theme.colors.border,
                              backgroundColor: isSelTab ? theme.colors.surface2 : theme.colors.surface1,
                            }}
                          >
                            <View
                              style={{
                                width: 6,
                                height: 6,
                                borderRadius: 3,
                                backgroundColor: accent,
                              }}
                            />
                            <Text
                              numberOfLines={1}
                              style={{
                                fontSize: 11.5,
                                fontWeight: isSelTab ? "600" : "500",
                                color: isSelTab
                                  ? theme.colors.foreground
                                  : theme.colors.foregroundMuted,
                              }}
                            >
                              {`${br.label} (${br.stepIds.length})`}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>

                  {/* Per-Branch Cards (uniform 1px colored border, zero left accent stripe) */}
                  <View style={{ gap: 10 }}>
                    {visibleBranches.map((br) => {
                      const accent = branchAccents[br.index % branchAccents.length];
                      return (
                        <View
                          key={`fcol-${item.id}-${br.index}`}
                          style={{
                            position: "relative",
                            overflow: "hidden",
                            borderRadius: 10,
                            borderWidth: 1,
                            borderColor: accent,
                            backgroundColor: theme.colors.surface1,
                            padding: 10,
                            gap: 8,
                          }}
                        >
                          <View
                            pointerEvents="none"
                            style={{
                              position: "absolute",
                              top: 0,
                              right: 0,
                              bottom: 0,
                              left: 0,
                              backgroundColor: accent,
                              opacity: 0.05,
                            }}
                          />
                          {/* Branch Header */}
                          <View
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: 8,
                              paddingHorizontal: 2,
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
                                  width: 6,
                                  height: 6,
                                  borderRadius: 3,
                                  backgroundColor: accent,
                                }}
                              />
                              <Text
                                style={{
                                  fontSize: 11.5,
                                  fontWeight: "500",
                                  color: theme.colors.foregroundMuted,
                                }}
                              >
                                {`Branch ${br.index + 1} ·`}
                              </Text>
                              <Text
                                numberOfLines={1}
                                style={{
                                  fontSize: 12.5,
                                  fontWeight: "600",
                                  color: theme.colors.foreground,
                                  flex: 1,
                                }}
                              >
                                {br.label}
                              </Text>
                            </View>
                            {br.condition ? (
                              <Text
                                numberOfLines={1}
                                style={{
                                  fontSize: 11,
                                  color: theme.colors.foregroundMuted,
                                  fontFamily: "monospace",
                                  maxWidth: 140,
                                }}
                              >
                                {br.condition}
                              </Text>
                            ) : null}
                          </View>

                          {/* Branch Steps */}
                          {br.isDirectBypass ? (
                            <View style={{ paddingVertical: 4, gap: 2 }}>
                              <Text style={{ fontSize: 12, color: theme.colors.foreground }}>
                                {`Direct to ${br.exitTargetName}`}
                              </Text>
                              {br.condition ? (
                                <Text
                                  style={{
                                    fontSize: 11,
                                    color: theme.colors.foregroundMuted,
                                    fontFamily: "monospace",
                                  }}
                                >
                                  {`when: ${br.condition}`}
                                </Text>
                              ) : null}
                            </View>
                          ) : (
                            <View style={{ gap: 4 }}>
                              {br.stepIndices.map((sIdx, pos) => {
                                const st = doc.steps[sIdx];
                                if (!st) return null;
                                return (
                                  <View key={`fstep-${item.id}-${br.index}-${st.id}`}>
                                    {renderStepCard(st, sIdx, {
                                      inFork: true,
                                      hideBottomConnector: true,
                                    })}
                                    {pos < br.stepIndices.length - 1 ? (
                                      <View style={{ alignItems: "center", paddingVertical: 2 }}>
                                        <View
                                          style={{
                                            width: 1,
                                            height: 8,
                                            backgroundColor: theme.colors.border,
                                          }}
                                        />
                                        <Pressable
                                          accessibilityRole="button"
                                          accessibilityLabel="Insert step in branch"
                                          onPress={() => {
                                            const inserted = insertStepAndRewire(doc, sIdx, { inBranch: true });
                                            updateDoc(() => inserted.doc);
                                            setExpandedSteps((prev) => ({
                                              ...prev,
                                              [inserted.newStep.id]: true,
                                            }));
                                          }}
                                          style={{
                                            width: 20,
                                            height: 20,
                                            borderRadius: 10,
                                            borderWidth: 1,
                                            borderColor: theme.colors.border,
                                            backgroundColor: theme.colors.surface0,
                                            alignItems: "center",
                                            justifyContent: "center",
                                          }}
                                        >
                                          <Text
                                            style={{
                                              fontSize: 12,
                                              fontWeight: "600",
                                              lineHeight: 14,
                                              color: theme.colors.foregroundMuted,
                                            }}
                                          >
                                            +
                                          </Text>
                                        </Pressable>
                                        <View
                                          style={{
                                            width: 1,
                                            height: 6,
                                            backgroundColor: theme.colors.border,
                                          }}
                                        />
                                        <Text
                                          style={{
                                            fontSize: 8,
                                            lineHeight: 8,
                                            color: theme.colors.foregroundMuted,
                                          }}
                                        >
                                          ▼
                                        </Text>
                                      </View>
                                    ) : (
                                      <View style={{ alignItems: "center", paddingTop: 6 }}>
                                        <Pressable
                                          accessibilityRole="button"
                                          onPress={() => {
                                            const inserted = insertStepAndRewire(doc, sIdx, { inBranch: true });
                                            updateDoc(() => inserted.doc);
                                            setExpandedSteps((prev) => ({
                                              ...prev,
                                              [inserted.newStep.id]: true,
                                            }));
                                          }}
                                          style={btnStyle()}
                                        >
                                          <Text style={btnTextStyle()}>+ Add Step to Branch</Text>
                                        </Pressable>
                                      </View>
                                    )}
                                  </View>
                                );
                              })}
                            </View>
                          )}

                          {/* Quiet Branch Exit Line */}
                          <View style={{ alignItems: "flex-end", paddingHorizontal: 2 }}>
                            <Text
                              style={{
                                fontSize: 11,
                                color: theme.colors.foregroundMuted,
                                fontFamily: "monospace",
                              }}
                            >
                              {item.joinStepId
                                ? `→ ${item.joinStepName || item.joinStepId}`
                                : `→ ${br.exitTargetName || "END"}`}
                            </Text>
                          </View>
                        </View>
                      );
                    })}
                  </View>
                </View>
              );
            });
          })()}

          {doc.steps.length > 0 && (
            <View style={{ alignItems: "center", paddingTop: 4 }}>
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  const appended = insertStepAndRewire(doc, doc.steps.length - 1);
                  updateDoc(() => appended.doc);
                  setExpandedSteps((prev) => ({ ...prev, [appended.newStep.id]: true }));
                }}
                style={btnStyle()}
              >
                <Text style={btnTextStyle()}>+ Add Step</Text>
              </Pressable>
            </View>
          )}

          {doc.steps.length === 0 && (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                const first = createEmptyStep(0);
                updateDoc((prev) => ({ ...prev, steps: [first] }));
                setExpandedSteps({ [first.id]: true });
              }}
              style={[btnStyle({ primary: true }), { alignSelf: "center" }]}
            >
              <Text style={btnTextStyle({ primary: true })}>+ Add First Step</Text>
            </Pressable>
          )}
        </ScrollView>
      )}

      {/* Workflow Picker Modal */}
      <WorkflowPickerModal
        theme={theme}
        title="Open Workflow"
        open={filePickerOpen}
        onOpenChange={setFilePickerOpen}
        files={listQuery.data?.files ?? []}
        folder={listQuery.data?.folder}
        selectedFilePath={selectedFilePath}
        showTriggerMeta={false}
        onSelect={(wf) => {
          lastLoadedPathRef.current = undefined;
          setDirty(false);
          setSelectedFilePath(wf.filePath);
          updateWorkspaceSync(workspaceKey, {
            doc: undefined,
            filePath: wf.filePath,
            dirty: false,
            focusSource: "builder",
          });
        }}
      />

      {/* Provider Picker Modal */}
      <ProviderPickerModal
        theme={theme}
        title="Select Provider Catalog"
        open={providerPickerOpen}
        onOpenChange={setProviderPickerOpen}
        providers={providers}
        selectedProvider={selectedProvider}
        showDefaultModel={false}
        onSelect={(p) => {
          setSelectedProvider(p.id);
          updateWorkspaceSync(workspaceKey, { selectedProvider: p.id });
        }}
      />

      {/* File Extension Picker Modal */}
      <Modal
        title="File Extension"
        open={Boolean(extPickerTarget)}
        onOpenChange={(open) => {
          if (!open) setExtPickerTarget(null);
        }}
      >
        <Modal.Content>
          <View style={{ gap: 12 }}>
            <View style={{ gap: 6 }}>
              <Text style={labelStyle}>Common Extensions</Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {FILENAME_EXT_PRESETS.map((ext) => {
                  const active = extPickerTarget?.currentExt === ext;
                  return (
                    <Pressable
                      key={ext}
                      accessibilityRole="button"
                      onPress={() => {
                        if (!extPickerTarget) return;
                        applyArtifactExt(
                          extPickerTarget.kind,
                          extPickerTarget.stepIdx,
                          extPickerTarget.itemIdx,
                          ext,
                        );
                        setExtPickerTarget(null);
                      }}
                      style={btnStyle({ active })}
                    >
                      <Text
                        style={{
                          ...btnTextStyle({ active }),
                          fontFamily: "monospace",
                        }}
                      >
                        {ext}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <View style={{ gap: 6 }}>
              <Text style={labelStyle}>Custom Extension</Text>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <TextInput
                  value={customExtDraft}
                  onChangeText={setCustomExtDraft}
                  autoCapitalize="none"
                  placeholder=".csv, .ts, .html"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={{ ...inputStyle, flex: 1, fontFamily: "monospace" }}
                />
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    if (!extPickerTarget) return;
                    applyArtifactExt(
                      extPickerTarget.kind,
                      extPickerTarget.stepIdx,
                      extPickerTarget.itemIdx,
                      customExtDraft,
                    );
                    setExtPickerTarget(null);
                  }}
                  style={btnStyle({ primary: true })}
                >
                  <Text style={btnTextStyle({ primary: true })}>Apply</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    if (!extPickerTarget) return;
                    applyArtifactExt(
                      extPickerTarget.kind,
                      extPickerTarget.stepIdx,
                      extPickerTarget.itemIdx,
                      "",
                    );
                    setExtPickerTarget(null);
                  }}
                  style={btnStyle()}
                >
                  <Text style={btnTextStyle()}>Clear</Text>
                </Pressable>
              </View>
            </View>
          </View>
        </Modal.Content>
      </Modal>

      {/* Import YAML Modal */}
      <Modal
        title="Import Workflow YAML"
        open={importModalOpen}
        onOpenChange={setImportModalOpen}
      >
        <Modal.Content>
          <View style={{ gap: 10 }}>
            <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
              Paste an AgenticWorkflow YAML document below to load it into the Builder.
            </Text>
            <TextInput
              multiline
              value={importYamlDraft}
              onChangeText={(t) => {
                setImportYamlDraft(t);
                setImportError(null);
              }}
              autoCapitalize="none"
              autoCorrect={false}
              textAlignVertical="top"
              placeholder={"specVersion: \"0.4\"\nkind: AgenticWorkflow\n..."}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={{
                ...inputStyle,
                minHeight: 180,
                fontFamily: "monospace",
              }}
            />
            {importError && (
              <Text style={{ fontSize: 11, color: theme.colors.statusDanger }}>{importError}</Text>
            )}
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
              <Pressable
                accessibilityRole="button"
                onPress={() => setImportModalOpen(false)}
                style={btnStyle()}
              >
                <Text style={btnTextStyle()}>Cancel</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  if (!importYamlDraft.trim()) {
                    setImportError("Paste YAML content first.");
                    return;
                  }
                  void parseYamlRpc({ yaml: importYamlDraft })
                    .then((res) => {
                      if (res.doc) {
                        setDoc(res.doc);
                        setRawYaml(importYamlDraft);
                        setYamlError(null);
                        setServerDiagnostics(res.diagnostics);
                        setDirty(true);
                        setBuilderDraftRev((v) => v + 1);
                        setImportModalOpen(false);
                        toast.show("Imported workflow YAML", { variant: "success" });
                      } else {
                        setImportError(res.error || "Invalid workflow YAML.");
                      }
                    })
                    .catch((err) => {
                      setImportError(err instanceof Error ? err.message : String(err));
                    });
                }}
                style={btnStyle({ primary: true })}
              >
                <Text style={btnTextStyle({ primary: true })}>Import YAML</Text>
              </Pressable>
            </View>
          </View>
        </Modal.Content>
      </Modal>

      {/* Export Workflow Modal (YAML / Runtime / A2UI / OpenUI from shared core/builder-core.js) */}
      <Modal
        title="Export Workflow"
        open={exportModalOpen}
        onOpenChange={setExportModalOpen}
      >
        <Modal.Content>
          <View style={{ gap: 10 }}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {(
                [
                  { id: "yaml", label: "YAML" },
                  { id: "runtime", label: "Runtime" },
                  { id: "a2ui", label: "A2UI" },
                  { id: "openui", label: "OpenUI" },
                ] as const
              ).map((tab) => (
                <Pressable
                  key={tab.id}
                  accessibilityRole="button"
                  onPress={() => setExportTab(tab.id)}
                  style={btnStyle({ active: exportTab === tab.id })}
                >
                  <Text style={btnTextStyle({ active: exportTab === tab.id })}>{tab.label}</Text>
                </Pressable>
              ))}
            </View>
            <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
              {exportTab === "runtime"
                ? "Install workflow YAML and per-step chat commands directly into this workspace, or copy the guide below."
                : "Select and copy the generated output below."}
            </Text>
            {exportTab === "runtime" && (
              <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
                <Pressable
                  accessibilityRole="button"
                  onPress={async () => {
                    if (!doc) return;
                    try {
                      const res = await installWorkflowRpc({
                        workspaceId,
                        cwd: effectiveCwd,
                        runtimeId: selectedProvider || "claude-code",
                        doc,
                        yaml: exportYamlText || undefined,
                      });
                      if (!res.ok) {
                        toast.error(res.error || "Install failed");
                        return;
                      }
                      toast.show(
                        `Installed ${res.filesWritten.length} file(s) for ${res.runtimeId} into ${res.targetDir}`,
                        { variant: "info" },
                      );
                      setExportModalOpen(false);
                    } catch (err) {
                      toast.error(err instanceof Error ? err.message : "Install failed");
                    }
                  }}
                  style={btnStyle({ active: true })}
                >
                  <Text style={btnTextStyle({ active: true })}>Install to Project</Text>
                </Pressable>
              </View>
            )}
            <ScrollView
              style={{
                maxHeight: 280,
                padding: 10,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              }}
            >
              <Text
                selectable
                style={{
                  fontSize: 11,
                  fontFamily: "monospace",
                  color: theme.colors.foreground,
                }}
              >
                {exportTab === "a2ui"
                  ? compileWorkflowToA2UI(doc)
                  : exportTab === "openui"
                    ? compileWorkflowToOpenUI(doc)
                    : exportTab === "runtime"
                      ? buildRuntimeInstallSummary(doc, selectedProvider || "claude-code")
                      : exportYamlText}
              </Text>
            </ScrollView>
          </View>
        </Modal.Content>
      </Modal>

      {/* Server Directory Browser Modal */}
      <Modal
        title={fsPickerState?.title || "Select Directory"}
        open={Boolean(fsPickerState)}
        onOpenChange={(open) => {
          if (!open) setFsPickerState(null);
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
              {fsListQuery.data?.path || fsPickerState?.currentPath || effectiveCwd || ""}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {fsListQuery.data?.parent ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() =>
                    setFsPickerState((prev) =>
                      prev && fsListQuery.data?.parent
                        ? { ...prev, currentPath: fsListQuery.data.parent }
                        : prev,
                    )
                  }
                  style={btnStyle()}
                >
                  <Text style={btnTextStyle()}>↑ Up</Text>
                </Pressable>
              ) : null}
              {fsListQuery.data?.cwd ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() =>
                    setFsPickerState((prev) =>
                      prev && fsListQuery.data?.cwd
                        ? { ...prev, currentPath: fsListQuery.data.cwd }
                        : prev,
                    )
                  }
                  style={btnStyle()}
                >
                  <Text style={btnTextStyle()}>Workspace</Text>
                </Pressable>
              ) : null}
              {fsListQuery.data?.home ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() =>
                    setFsPickerState((prev) =>
                      prev && fsListQuery.data?.home
                        ? { ...prev, currentPath: fsListQuery.data.home }
                        : prev,
                    )
                  }
                  style={btnStyle()}
                >
                  <Text style={btnTextStyle()}>Home</Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  const chosen = fsListQuery.data?.path || fsPickerState?.currentPath || "";
                  if (fsPickerState && chosen) {
                    fsPickerState.onSelect(chosen);
                  }
                  setFsPickerState(null);
                }}
                style={btnStyle({ primary: true })}
              >
                <Text style={btnTextStyle({ primary: true })}>Select this folder</Text>
              </Pressable>
            </View>
            {fsListQuery.data?.error ? (
              <Text style={{ fontSize: 11.5, color: theme.colors.statusDanger }}>
                {fsListQuery.data.error}
              </Text>
            ) : null}
            <ScrollView style={{ maxHeight: 260 }} contentContainerStyle={{ gap: 4 }}>
              {(fsListQuery.data?.entries ?? [])
                .filter((ent) => ent.type === "dir")
                .map((ent) => (
                  <Pressable
                    key={ent.path}
                    accessibilityRole="button"
                    onPress={() =>
                      setFsPickerState((prev) =>
                        prev ? { ...prev, currentPath: ent.path } : prev,
                      )
                    }
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      paddingHorizontal: 10,
                      paddingVertical: 8,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      style={{
                        flex: 1,
                        fontSize: 12,
                        fontFamily: "monospace",
                        color: theme.colors.foreground,
                      }}
                    >
                      {ent.name}
                    </Text>
                    <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>→</Text>
                  </Pressable>
                ))}
            </ScrollView>
          </View>
        </Modal.Content>
      </Modal>

      {/* Shared Dropdown Select Modal */}
      <Modal
        title={selectModal?.title || "Select"}
        open={Boolean(selectModal)}
        onOpenChange={(open) => {
          if (!open) setSelectModal(null);
        }}
      >
        <Modal.Content>
          <ScrollView style={{ maxHeight: 340 }} contentContainerStyle={{ gap: 6 }}>
            {(selectModal?.options ?? []).map((opt) => {
              const selected = selectModal?.currentValue === opt.value;
              const disabled = Boolean(opt.disabled);
              return (
                <Pressable
                  key={`${opt.value}-${opt.label}`}
                  accessibilityRole="button"
                  disabled={disabled}
                  onPress={() => {
                    if (disabled || !selectModal) return;
                    selectModal.onSelect(opt.value);
                    setSelectModal(null);
                  }}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    paddingHorizontal: 12,
                    paddingVertical: 10,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: selected ? theme.colors.accent : theme.colors.border,
                    backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
                    opacity: disabled ? 0.45 : 1,
                    gap: 8,
                  }}
                >
                  <Text
                    style={{
                      flex: 1,
                      fontSize: 13,
                      fontWeight: selected ? "700" : "500",
                      color: selected ? theme.colors.accent : theme.colors.foreground,
                    }}
                  >
                    {opt.label}
                  </Text>
                  {selected && <Icon name="Check" size={14} color={theme.colors.accent} />}
                </Pressable>
              );
            })}
          </ScrollView>
        </Modal.Content>
      </Modal>

      {/* Diagnostics Modal */}
      <Modal
        title="Workflow Validation"
        open={diagnosticsModalOpen}
        onOpenChange={setDiagnosticsModalOpen}
      >
        <Modal.Content>
          <View style={{ gap: 8 }}>
            {yamlError ? (
              <Text style={{ fontSize: 12, color: theme.colors.statusDanger }}>{yamlError}</Text>
            ) : allDiagnostics.length === 0 ? (
              <Text style={{ fontSize: 13, color: theme.colors.statusSuccess }}>
                ✓ Workflow passed all validation checks.
              </Text>
            ) : (
              allDiagnostics.map((d, i) => (
                <View
                  key={`${d.path}-${i}`}
                  style={{
                    padding: 10,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor:
                      d.severity === "error"
                        ? theme.colors.statusDanger
                        : theme.colors.statusWarning,
                    backgroundColor: theme.colors.surface1,
                    gap: 2,
                  }}
                >
                  <Text
                    style={{
                      fontSize: 11,
                      fontWeight: "700",
                      color:
                        d.severity === "error"
                          ? theme.colors.statusDanger
                          : theme.colors.statusWarning,
                    }}
                  >
                    {`${d.severity.toUpperCase()} · ${d.path}`}
                  </Text>
                  <Text style={{ fontSize: 12, color: theme.colors.foreground }}>{d.message}</Text>
                </View>
              ))
            )}
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}

export function WorkflowBuilderPanel({
  theme,
  layout,
  workspaceId,
  params,
  tab,
}: PluginWorkspacePanelProps<WorkflowPanelParams>) {
  const cwd = useWorkspace(workspaceId, (w) => w.directory) ?? undefined;
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const { setTitle, setModified } = tab;

  const handleOpenCanvas = useCallback(
    (filePath?: string) => {
      const target = {
        panelId: "workflow-canvas",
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
    <WorkflowBuilderCore
      theme={theme}
      layout={layout}
      workspaceId={workspaceId}
      cwd={cwd}
      initialFilePath={params?.filePath}
      onOpenCanvas={handleOpenCanvas}
      onDirtyChange={setModified}
      onTabTitleChange={setTitle}
    />
  );
}
