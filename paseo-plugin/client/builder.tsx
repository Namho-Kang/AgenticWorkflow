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
  workflowListRpc,
  workflowLoadRpc,
  workflowParseRpc,
  workflowProvidersRpc,
  workflowSaveRpc,
  workflowStringifyRpc,
} from "../shared/contracts";
import { isTrueBypass } from "../shared/flow-layout";
import type { WorkflowPanelParams } from "./canvas";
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

function splitFilenameParts(rawName: string): { base: string; ext: string } {
  const s = String(rawName || "");
  const dotIdx = s.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < s.length - 1 && !s.slice(dotIdx).includes("}")) {
    return { base: s.slice(0, dotIdx), ext: s.slice(dotIdx) };
  }
  return { base: s, ext: "" };
}

function joinFilenameParts(base: string, ext: string): string {
  const cleanBase = String(base || "");
  let cleanExt = String(ext || "").trim();
  if (cleanExt && !cleanExt.startsWith(".")) {
    cleanExt = `.${cleanExt}`;
  }
  return `${cleanBase}${cleanExt}`;
}

function appendVarToFilenameBase(base: string, varName: string): string {
  const token = `{${varName}}`;
  if (!base) return token;
  if (base.endsWith("_") || base.endsWith("-") || base.endsWith("/")) {
    return `${base}${token}`;
  }
  return `${base}_${token}`;
}

function slugifyId(raw: string): string {
  return (
    String(raw || "step")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || "step"
  );
}

function asArray<T>(val: T | T[] | undefined | null): T[] {
  if (!val) return [];
  return Array.isArray(val) ? val : [val];
}

function createEmptyStep(index: number, prevStepId?: string): WorkflowStep {
  const id = `step_${index + 1}`;
  return {
    id,
    name: `Step ${index + 1}`,
    trigger:
      index === 0
        ? { type: "manual" }
        : {
            type: "after_step",
            from: prevStepId ? [prevStepId] : [],
            join: "all",
          },
    inputs: [],
    executor: {
      agent: "orchestrator",
      model: "orchestrator",
      effort: "medium",
    },
    instructions: `Execute Step ${index + 1} cleanly and produce the expected outputs.`,
    verification: [],
    outputs: [],
    transitions: {
      on_pass: { goto: "END" },
    },
  };
}

function createStarterWorkflow(): WorkflowDoc {
  return {
    specVersion: "0.4",
    kind: "AgenticWorkflow",
    orchestration: "orchestrator",
    metadata: {
      id: "new_workflow",
      name: "New Workflow",
      version: "0.1.0",
    },
    workspace: {
      dir: ".",
      variables: ["feature"],
    },
    steps: [
      {
        id: "plan",
        name: "Plan",
        trigger: { type: "manual" },
        inputs: [],
        executor: { agent: "orchestrator", model: "orchestrator", effort: "medium" },
        instructions: "Draft a concise plan for {feature} and write plan_{feature}.md.",
        verification: [
          {
            id: "approve_plan",
            type: "human",
            message: "Review plan_{feature}.md before implementation?",
            decisions: {
              approve: { outcome: "pass" },
              reject: { outcome: "fail" },
            },
          },
        ],
        outputs: [{ name: "plan_{feature}.md", mode: "create" }],
        transitions: {
          on_pass: { goto: "implement" },
          on_fail: { goto: "plan", bounds: { max: 2 } },
        },
      },
      {
        id: "implement",
        name: "Implement",
        trigger: { type: "after_step", from: ["plan"], join: "all" },
        inputs: [{ name: "plan_{feature}.md", from: "plan", required: true }],
        executor: { agent: "orchestrator", model: "orchestrator", effort: "high" },
        instructions: "Implement the changes specified in plan_{feature}.md and verify tests pass.",
        verification: [
          {
            id: "tests",
            type: "deterministic",
            command: "npm test",
            expectExitCode: 0,
          },
        ],
        outputs: [],
        transitions: {
          on_pass: { goto: "END" },
          on_fail: {
            goto: "implement",
            bounds: { max: 2 },
            onExhausted: { goto: "HUMAN_ESCALATION" },
          },
        },
      },
    ],
  };
}

function computeLocalDiagnostics(doc: WorkflowDoc | null): WorkflowDiagnostic[] {
  if (!doc) return [];
  const diags: WorkflowDiagnostic[] = [];
  const steps = doc.steps ?? [];
  if (steps.length === 0) {
    diags.push({ severity: "error", path: "steps", message: "Workflow must have at least one step." });
  }
  const declaredVars = new Set(doc.workspace?.variables ?? []);
  const ids = new Set<string>();
  const isDash = doc.orchestration === "dashboard";

  for (const s of steps) {
    if (!s.id.trim()) {
      diags.push({ severity: "error", path: "steps", message: "A step is missing an id." });
      continue;
    }
    if (ids.has(s.id)) {
      diags.push({ severity: "error", path: `steps.${s.id}`, message: `Duplicate step id "${s.id}".` });
    }
    ids.add(s.id);
    if (!s.uses) {
      if (!(s.instructions || "").trim()) {
        diags.push({
          severity: "warning",
          path: `steps.${s.id}.instructions`,
          message: `Step "${s.name || s.id}" has empty instructions.`,
        });
      }
      if (isDash) {
        if (
          s.executor?.agent === "orchestrator" ||
          s.executor?.model === "orchestrator" ||
          s.executor?.effort === "orchestrator"
        ) {
          diags.push({
            severity: "error",
            path: `steps.${s.id}.executor`,
            message: `Step "${s.name || s.id}": Dashboard mode requires explicit agent, model, and effort.`,
          });
        }
        if ((s.verification ?? []).some((v) => v.type === "judge")) {
          diags.push({
            severity: "error",
            path: `steps.${s.id}.verification`,
            message: `Step "${s.name || s.id}": Judge gates are not supported in Dashboard mode.`,
          });
        }
      }
    }
    for (const art of [...(s.inputs ?? []), ...(s.outputs ?? [])]) {
      for (const m of String(art.name || "").matchAll(/\{([a-zA-Z0-9_]+)\}/g)) {
        if (!declaredVars.has(m[1])) {
          diags.push({
            severity: "error",
            path: `steps.${s.id}`,
            message: `Step "${s.name || s.id}": undeclared variable {${m[1]}}.`,
          });
        }
      }
    }
    for (const fe of asArray(s.transitions?.on_fail)) {
      if (
        fe.goto &&
        !TERMINAL_TARGETS.includes(fe.goto as (typeof TERMINAL_TARGETS)[number]) &&
        !(fe.bounds && fe.bounds.max >= 1)
      ) {
        diags.push({
          severity: "error",
          path: `steps.${s.id}.transitions.on_fail`,
          message: `Step "${s.name || s.id}": retry loop to "${fe.goto}" requires bounds.max >= 1.`,
        });
      }
    }
  }
  return diags;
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
  const [confirmDeleteStepId, setConfirmDeleteStepId] = useState<string | null>(null);
  const [newVarName, setNewVarName] = useState("");
  const [filePickerOpen, setFilePickerOpen] = useState(false);
  const [providerPickerOpen, setProviderPickerOpen] = useState(false);
  const [diagnosticsModalOpen, setDiagnosticsModalOpen] = useState(false);
  const [modelPickerStepId, setModelPickerStepId] = useState<string | null>(null);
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
    if (fixedFilePath) setSelectedFilePath(fixedFilePath);
    else if (initialFilePath) setSelectedFilePath(initialFilePath);
  }, [fixedFilePath, initialFilePath]);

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

  useEffect(() => {
    if (externalYaml) return;
    const files = listQuery.data?.files;
    if (!files || files.length === 0) return;
    if (!selectedFilePath) {
      setSelectedFilePath(files[0].filePath);
    }
  }, [externalYaml, listQuery.data?.files, selectedFilePath]);

  const loadQuery = useQuery({
    queryKey: ["agenticworkflow", "load", selectedFilePath ?? ""],
    queryFn: () => loadWorkflow({ filePath: selectedFilePath! }),
    enabled: !externalYaml && Boolean(selectedFilePath),
  });

  const providersQuery = useQuery({
    queryKey: ["agenticworkflow", "providers"],
    queryFn: () => fetchProviders({}),
  });

  const providers: ProviderSummary[] = providersQuery.data?.providers ?? [];
  useEffect(() => {
    if (selectedProvider || providers.length === 0) return;
    const available = providers.find((p) => p.available) ?? providers[0];
    if (available) setSelectedProvider(available.id);
  }, [providers, selectedProvider]);

  // Hydrate from loadQuery when switching files
  const lastLoadedPathRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (externalYaml !== undefined) return;
    if (!loadQuery.data) return;
    if (lastLoadedPathRef.current === loadQuery.data.filePath && dirty) return;
    lastLoadedPathRef.current = loadQuery.data.filePath;
    setDoc(loadQuery.data.doc);
    setRawYaml(loadQuery.data.yaml);
    setServerDiagnostics(loadQuery.data.diagnostics ?? []);
    setYamlError(null);
    setDirty(false);
    if (loadQuery.data.doc.steps.length > 0) {
      setExpandedSteps({ [loadQuery.data.doc.steps[0].id]: true });
    }
  }, [loadQuery.data, externalYaml, dirty]);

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

  // Publish live draft mutations to open split Canvas before Save
  useEffect(() => {
    if (builderDraftRev === 0 || !doc) return;
    updateWorkspaceSync(workspaceKey, {
      doc,
      filePath: activeFilePath,
      focusSource: "builder",
    });
  }, [builderDraftRev, doc, workspaceKey, activeFilePath]);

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

  // Subscribe to Canvas step clicks / running step focus -> auto-expand + scroll right to step
  useEffect(() => {
    const handleSync = (syncState: ReturnType<typeof getWorkspaceSync>) => {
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
      const next = updater(prev);
      setDirty(true);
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
      setBuilderDraftRev((r) => r + 1);
      toast.show("Workflow saved", { variant: "success" });
      void queryClient.invalidateQueries({ queryKey: ["agenticworkflow"] });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Failed to save workflow");
    },
  });

  const handleNewWorkflow = useCallback(() => {
    const starter = createStarterWorkflow();
    setSelectedFilePath(undefined);
    lastLoadedPathRef.current = undefined;
    setDoc(starter);
    setDirty(true);
    setBuilderDraftRev((r) => r + 1);
    setModeTab("builder");
    setExpandedSteps({ [starter.steps[0].id]: true });
    toast.show("Created new workflow draft", { variant: "info" });
  }, [toast]);

  const localDiagnostics = useMemo(() => computeLocalDiagnostics(doc), [doc]);
  const allDiagnostics = useMemo(() => {
    const seen = new Set<string>();
    const merged: WorkflowDiagnostic[] = [];
    for (const d of [...serverDiagnostics, ...localDiagnostics]) {
      const k = `${d.severity}:${d.path}:${d.message}`;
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

  // Precompute true-bypass skips, retry loops, and incoming edges
  const gutterInfo = useMemo(() => {
    const steps = doc?.steps ?? [];
    const bypassByStep = new Map<string, string[]>();
    const retryByStep = new Map<string, string[]>();
    const incomingByStep = new Map<string, string[]>();
    for (const s of steps) {
      incomingByStep.set(s.id, []);
    }
    for (const s of steps) {
      const skips: string[] = [];
      for (const pe of asArray(s.transitions?.on_pass)) {
        if (pe.goto && isTrueBypass(steps, s.id, pe.goto)) {
          skips.push(pe.when ? `↳ ${pe.goto} (${pe.when})` : `↳ skip → ${pe.goto}`);
        }
        if (pe.goto && pe.goto !== s.id && incomingByStep.has(pe.goto)) {
          incomingByStep.get(pe.goto)!.push(s.id);
        }
        if (Array.isArray(pe.parallel)) {
          for (const target of pe.parallel) {
            if (target && target !== s.id && incomingByStep.has(target)) {
              incomingByStep.get(target)!.push(s.id);
            }
          }
        }
      }
      if (skips.length > 0) bypassByStep.set(s.id, skips);

      const retries: string[] = [];
      for (const fe of asArray(s.transitions?.on_fail)) {
        if (fe.goto && !TERMINAL_TARGETS.includes(fe.goto as (typeof TERMINAL_TARGETS)[number])) {
          retries.push(`↺ ${fe.goto} (max ${fe.bounds?.max ?? 1})`);
          if (fe.goto !== s.id && incomingByStep.has(fe.goto)) {
            incomingByStep.get(fe.goto)!.push(s.id);
          }
        }
      }
      if (retries.length > 0) retryByStep.set(s.id, retries);
    }
    return { bypassByStep, retryByStep, incomingByStep };
  }, [doc?.steps]);

  const currentProviderObj = providers.find((p) => p.id === selectedProvider);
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
  const allTargets = [...stepIds, ...TERMINAL_TARGETS];
  const declaredVars = doc?.workspace?.variables ?? [];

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
                  onPress={() =>
                    onChangeName(
                      joinFilenameParts(appendVarToFilenameBase(parts.base, v), parts.ext),
                    )
                  }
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
            onPress={() => onOpenCanvas(selectedFilePath)}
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
            <View
              style={{
                flexDirection: compact ? "column" : "row",
                gap: 10,
              }}
            >
              <View style={{ flex: 1 }}>
                <Text style={labelStyle}>Workflow Name</Text>
                <TextInput
                  value={doc.metadata.name ?? ""}
                  onChangeText={(text) =>
                    updateDoc((prev) => ({
                      ...prev,
                      metadata: { ...prev.metadata, name: text },
                    }))
                  }
                  placeholder="Workflow Name"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={inputStyle}
                />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={labelStyle}>Workflow ID</Text>
                <TextInput
                  value={doc.metadata.id}
                  onChangeText={(text) =>
                    updateDoc((prev) => ({
                      ...prev,
                      metadata: { ...prev.metadata, id: slugifyId(text) },
                    }))
                  }
                  autoCapitalize="none"
                  placeholder="workflow_id"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={inputStyle}
                />
              </View>
            </View>

            <View
              style={{
                flexDirection: compact ? "column" : "row",
                gap: 10,
              }}
            >
              <View style={{ flex: 1 }}>
                <Text style={labelStyle}>Working Directory (workspace.dir)</Text>
                <TextInput
                  value={doc.workspace?.dir ?? "."}
                  onChangeText={(text) =>
                    updateDoc((prev) => ({
                      ...prev,
                      workspace: { ...(prev.workspace ?? {}), dir: text },
                    }))
                  }
                  autoCapitalize="none"
                  placeholder="."
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={inputStyle}
                />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={labelStyle}>Orchestration</Text>
                <View style={{ flexDirection: "row", gap: 6 }}>
                  {(["orchestrator", "dashboard"] as const).map((orch) => {
                    const active = (doc.orchestration ?? "orchestrator") === orch;
                    return (
                      <Pressable
                        key={orch}
                        accessibilityRole="button"
                        onPress={() =>
                          updateDoc((prev) => ({ ...prev, orchestration: orch }))
                        }
                        style={[btnStyle({ active }), { flex: 1, justifyContent: "center" }]}
                      >
                        <Text style={btnTextStyle({ active })}>{orch}</Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            </View>

            {/* Dynamic Variables */}
            <View style={{ gap: 6 }}>
              <Text style={labelStyle}>Dynamic Variables</Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
                {(doc.workspace?.variables ?? []).map((v) => (
                  <View
                    key={v}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      paddingHorizontal: 8,
                      paddingVertical: 4,
                      borderRadius: 99,
                      backgroundColor: theme.colors.surface2,
                      borderWidth: 1,
                      borderColor: theme.colors.accent,
                    }}
                  >
                    <Text style={{ fontSize: 11, fontWeight: "700", color: theme.colors.accent }}>
                      {`{${v}}`}
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Remove variable ${v}`}
                      onPress={() =>
                        updateDoc((prev) => ({
                          ...prev,
                          workspace: {
                            ...(prev.workspace ?? {}),
                            variables: (prev.workspace?.variables ?? []).filter((x) => x !== v),
                          },
                        }))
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
            </View>
          </View>

          {/* Step List with Left Skip Gutter (sky-blue / accent) & Right Retry Gutter (crimson / danger) */}
          {doc.steps.map((step, idx) => {
            const expanded = Boolean(expandedSteps[step.id]);
            const skipNotes = gutterInfo.bypassByStep.get(step.id) ?? [];
            const retryNotes = gutterInfo.retryByStep.get(step.id) ?? [];
            const passEdges = asArray(step.transitions?.on_pass);
            const failEdges = asArray(step.transitions?.on_fail);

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
                  {/* Left True-Bypass Skip Gutter */}
                  {!compact && (
                    <View
                      style={{
                        width: 10,
                        borderRadius: 5,
                        backgroundColor:
                          skipNotes.length > 0 ? theme.colors.accent : theme.colors.surface1,
                        borderWidth: 1,
                        borderColor:
                          skipNotes.length > 0 ? theme.colors.accent : theme.colors.border,
                        borderStyle: skipNotes.length > 0 ? "dashed" : "solid",
                      }}
                    />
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
                          {`${step.trigger?.type || "after_step"} · ${
                            step.uses
                              ? `uses ${step.uses}`
                              : `${step.executor?.agent || "orchestrator"} / ${step.executor?.model || "orchestrator"}`
                          }${step.execution?.mode === "for_each" ? " · for_each" : ""}`}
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
                        {/* Identity: Name + ID + Sub-workflow uses */}
                        <View style={{ flexDirection: compact ? "column" : "row", gap: 8 }}>
                          <View style={{ flex: 1 }}>
                            <Text style={labelStyle}>Step Name</Text>
                            <TextInput
                              value={step.name ?? ""}
                              onChangeText={(text) =>
                                updateStep(idx, (s) => ({ ...s, name: text }))
                              }
                              style={inputStyle}
                            />
                          </View>
                          <View style={{ flex: 1 }}>
                            <Text style={labelStyle}>Step ID</Text>
                            <TextInput
                              value={step.id}
                              autoCapitalize="none"
                              onChangeText={(text) => {
                                const newId = slugifyId(text);
                                const oldId = step.id;
                                updateDoc((prev) => ({
                                  ...prev,
                                  steps: prev.steps.map((st, sIdx) =>
                                    sIdx === idx ? { ...st, id: newId } : st,
                                  ),
                                }));
                                setExpandedSteps((prev) => ({
                                  ...prev,
                                  [oldId]: false,
                                  [newId]: true,
                                }));
                              }}
                              style={inputStyle}
                            />
                          </View>
                        </View>

                        {/* Trigger Section */}
                        {(() => {
                          const incomingSources = gutterInfo.incomingByStep.get(step.id) ?? [];
                          const hasIncomingTrigger = incomingSources.length > 0;
                          const currentTrigType =
                            step.trigger?.type ?? (idx === 0 ? "manual" : "after_step");
                          return (
                            <View style={{ gap: 6 }}>
                              <Text style={labelStyle}>Trigger</Text>
                              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                                {TRIGGER_TYPES.map((tType) => {
                                  const active = currentTrigType === tType;
                                  const disabled =
                                    tType === "after_step" && !hasIncomingTrigger && !active;
                                  return (
                                    <Pressable
                                      key={tType}
                                      accessibilityRole="button"
                                      disabled={disabled}
                                      onPress={() => {
                                        if (disabled) return;
                                        updateStep(idx, (s) => ({
                                          ...s,
                                          trigger: { ...(s.trigger ?? { type: tType }), type: tType },
                                        }));
                                      }}
                                      style={{
                                        ...btnStyle({ active }),
                                        opacity: disabled ? 0.45 : 1,
                                      }}
                                    >
                                      <Text style={btnTextStyle({ active })}>
                                        {disabled ? `${tType} (no incoming)` : tType}
                                      </Text>
                                    </Pressable>
                                  );
                                })}
                              </View>
                            </View>
                          );
                        })()}

                        <View style={{ gap: 6 }}>
                          {(step.trigger?.type ?? (idx === 0 ? "manual" : "after_step")) ===
                            "after_step" && (
                            <View style={{ gap: 6 }}>
                              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                                <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                                  Join:
                                </Text>
                                {(["all", "any"] as const).map((j) => {
                                  const active = (step.trigger?.join ?? "all") === j;
                                  return (
                                    <Pressable
                                      key={j}
                                      accessibilityRole="button"
                                      onPress={() =>
                                        updateStep(idx, (s) => ({
                                          ...s,
                                          trigger: {
                                            ...(s.trigger ?? { type: "after_step" }),
                                            join: j,
                                          },
                                        }))
                                      }
                                      style={btnStyle({ active })}
                                    >
                                      <Text style={btnTextStyle({ active })}>{j}</Text>
                                    </Pressable>
                                  );
                                })}
                              </View>
                              {stepIds.filter((sid) => sid !== step.id).length > 0 && (
                                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                                  {stepIds
                                    .filter((sid) => sid !== step.id)
                                    .map((sid) => {
                                      const fromList = step.trigger?.from ?? [];
                                      const active = fromList.includes(sid);
                                      return (
                                        <Pressable
                                          key={sid}
                                          accessibilityRole="button"
                                          onPress={() =>
                                            updateStep(idx, (s) => {
                                              const cur = s.trigger?.from ?? [];
                                              const next = cur.includes(sid)
                                                ? cur.filter((x) => x !== sid)
                                                : [...cur, sid];
                                              return {
                                                ...s,
                                                trigger: {
                                                  ...(s.trigger ?? { type: "after_step" }),
                                                  from: next,
                                                },
                                              };
                                            })
                                          }
                                          style={btnStyle({ active })}
                                        >
                                          <Text style={btnTextStyle({ active })}>
                                            {active ? `✓ ${sid}` : sid}
                                          </Text>
                                        </Pressable>
                                      );
                                    })}
                                </View>
                              )}
                            </View>
                          )}

                          {step.trigger?.type === "schedule" && (
                            <View style={{ flexDirection: compact ? "column" : "row", gap: 8 }}>
                              <View style={{ flex: 1 }}>
                                <Text style={labelStyle}>Cron</Text>
                                <TextInput
                                  value={step.trigger.cron ?? ""}
                                  onChangeText={(text) =>
                                    updateStep(idx, (s) => ({
                                      ...s,
                                      trigger: { ...(s.trigger ?? { type: "schedule" }), cron: text },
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
                                  value={step.trigger.timezone ?? ""}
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

                          {step.trigger?.type === "webhook" && (
                            <View style={{ flexDirection: compact ? "column" : "row", gap: 8 }}>
                              <View style={{ flex: 1 }}>
                                <Text style={labelStyle}>Webhook Path</Text>
                                <TextInput
                                  value={step.trigger.path ?? ""}
                                  onChangeText={(text) =>
                                    updateStep(idx, (s) => ({
                                      ...s,
                                      trigger: { ...(s.trigger ?? { type: "webhook" }), path: text },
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
                                  value={step.trigger.event ?? ""}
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
                        </View>

                        {/* Execution Mode (single | for_each) */}
                        <View style={{ gap: 6 }}>
                          <Text style={labelStyle}>Execution Mode</Text>
                          <View style={{ flexDirection: "row", gap: 6 }}>
                            {(["single", "for_each"] as const).map((mode) => {
                              const active = (step.execution?.mode ?? "single") === mode;
                              return (
                                <Pressable
                                  key={mode}
                                  accessibilityRole="button"
                                  onPress={() =>
                                    updateStep(idx, (s) => ({
                                      ...s,
                                      execution:
                                        mode === "single"
                                          ? undefined
                                          : {
                                              mode: "for_each",
                                              items: s.execution?.items ?? "",
                                              item_key: s.execution?.item_key ?? "items",
                                              dependency_field: s.execution?.dependency_field,
                                              max_concurrency: s.execution?.max_concurrency ?? 3,
                                            },
                                    }))
                                  }
                                  style={btnStyle({ active })}
                                >
                                  <Text style={btnTextStyle({ active })}>{mode}</Text>
                                </Pressable>
                              );
                            })}
                          </View>

                          {step.execution?.mode === "for_each" && (
                            <View style={{ gap: 8 }}>
                              <View style={{ flexDirection: compact ? "column" : "row", gap: 8 }}>
                                <View style={{ flex: 1 }}>
                                  <Text style={labelStyle}>Items Source</Text>
                                  <TextInput
                                    value={step.execution.items ?? ""}
                                    onChangeText={(text) =>
                                      updateStep(idx, (s) => ({
                                        ...s,
                                        execution: { ...(s.execution ?? { mode: "for_each" }), items: text },
                                      }))
                                    }
                                    placeholder="steps.plan.outputs.tasks.md"
                                    placeholderTextColor={theme.colors.foregroundMuted}
                                    style={inputStyle}
                                  />
                                </View>
                                <View style={{ flex: 1 }}>
                                  <Text style={labelStyle}>Item Key</Text>
                                  <TextInput
                                    value={step.execution.item_key ?? ""}
                                    onChangeText={(text) =>
                                      updateStep(idx, (s) => ({
                                        ...s,
                                        execution: {
                                          ...(s.execution ?? { mode: "for_each" }),
                                          item_key: text,
                                        },
                                      }))
                                    }
                                    placeholder="commits"
                                    placeholderTextColor={theme.colors.foregroundMuted}
                                    style={inputStyle}
                                  />
                                </View>
                              </View>
                              <View style={{ flexDirection: compact ? "column" : "row", gap: 8 }}>
                                <View style={{ flex: 1 }}>
                                  <Text style={labelStyle}>Dependency Field</Text>
                                  <TextInput
                                    value={step.execution.dependency_field ?? ""}
                                    onChangeText={(text) =>
                                      updateStep(idx, (s) => ({
                                        ...s,
                                        execution: {
                                          ...(s.execution ?? { mode: "for_each" }),
                                          dependency_field: text || undefined,
                                        },
                                      }))
                                    }
                                    placeholder="depends_on"
                                    placeholderTextColor={theme.colors.foregroundMuted}
                                    style={inputStyle}
                                  />
                                </View>
                                <View style={{ width: compact ? undefined : 130 }}>
                                  <Text style={labelStyle}>Max Concurrency</Text>
                                  <TextInput
                                    value={String(step.execution.max_concurrency ?? 3)}
                                    keyboardType="numeric"
                                    onChangeText={(text) => {
                                      const n = parseInt(text, 10);
                                      updateStep(idx, (s) => ({
                                        ...s,
                                        execution: {
                                          ...(s.execution ?? { mode: "for_each" }),
                                          max_concurrency: Number.isFinite(n) && n >= 1 ? n : 1,
                                        },
                                      }));
                                    }}
                                    style={inputStyle}
                                  />
                                </View>
                              </View>
                            </View>
                          )}
                        </View>

                        {/* Executor Section */}
                        <View style={{ gap: 6 }}>
                          <Text style={labelStyle}>Executor</Text>
                          <View style={{ flexDirection: compact ? "column" : "row", gap: 8 }}>
                            <View style={{ flex: 1 }}>
                              <Text style={labelStyle}>Agent</Text>
                              <TextInput
                                value={step.executor?.agent ?? "orchestrator"}
                                onChangeText={(text) =>
                                  updateStep(idx, (s) => ({
                                    ...s,
                                    executor: { ...(s.executor ?? {}), agent: text },
                                  }))
                                }
                                autoCapitalize="none"
                                style={inputStyle}
                              />
                            </View>
                            <View style={{ flex: 1 }}>
                              <Text style={labelStyle}>Model</Text>
                              <View style={{ flexDirection: "row", gap: 6 }}>
                                <TextInput
                                  value={step.executor?.model ?? "orchestrator"}
                                  onChangeText={(text) =>
                                    updateStep(idx, (s) => ({
                                      ...s,
                                      executor: { ...(s.executor ?? {}), model: text },
                                    }))
                                  }
                                  autoCapitalize="none"
                                  style={{ ...inputStyle, flex: 1 }}
                                />
                                {providerModels.length > 0 && (
                                  <Pressable
                                    accessibilityRole="button"
                                    onPress={() => setModelPickerStepId(step.id)}
                                    style={btnStyle()}
                                  >
                                    <Icon
                                      name="ChevronDown"
                                      size={13}
                                      color={theme.colors.foregroundMuted}
                                    />
                                  </Pressable>
                                )}
                              </View>
                            </View>
                          </View>

                          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                            <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                              Effort:
                            </Text>
                            {["orchestrator", ...providerEfforts].map((eff) => {
                              const active = (step.executor?.effort ?? "medium") === eff;
                              return (
                                <Pressable
                                  key={eff}
                                  accessibilityRole="button"
                                  onPress={() =>
                                    updateStep(idx, (s) => ({
                                      ...s,
                                      executor: { ...(s.executor ?? {}), effort: eff },
                                    }))
                                  }
                                  style={btnStyle({ active })}
                                >
                                  <Text style={btnTextStyle({ active })}>{eff}</Text>
                                </Pressable>
                              );
                            })}
                          </View>

                          <View style={{ flexDirection: compact ? "column" : "row", gap: 8 }}>
                            <View style={{ flex: 1 }}>
                              <Text style={labelStyle}>Reusable Sub-workflow (uses, optional)</Text>
                              <TextInput
                                value={step.uses ?? ""}
                                onChangeText={(text) =>
                                  updateStep(idx, (s) => ({ ...s, uses: text.trim() || undefined }))
                                }
                                autoCapitalize="none"
                                placeholder="e.g. ./sub-workflow.yaml"
                                placeholderTextColor={theme.colors.foregroundMuted}
                                style={inputStyle}
                              />
                            </View>
                            <View style={{ width: compact ? undefined : 130 }}>
                              <Text style={labelStyle}>Timeout (sec)</Text>
                              <TextInput
                                value={
                                  step.executor?.budget?.timeoutSec != null
                                    ? String(step.executor.budget.timeoutSec)
                                    : ""
                                }
                                keyboardType="numeric"
                                placeholder="none"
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
                          </View>
                        </View>

                        {/* Inputs */}
                        <View style={{ gap: 6 }}>
                          <View
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              justifyContent: "space-between",
                            }}
                          >
                            <Text style={labelStyle}>Inputs ({step.inputs?.length ?? 0})</Text>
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
                              <Text style={btnTextStyle()}>+ Input</Text>
                            </Pressable>
                          </View>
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
                                <TextInput
                                  value={inp.from ?? ""}
                                  onChangeText={(text) =>
                                    updateStep(idx, (s) => ({
                                      ...s,
                                      inputs: (s.inputs ?? []).map((x, j) =>
                                        j === iIdx ? { ...x, from: text || undefined } : x,
                                      ),
                                    }))
                                  }
                                  placeholder="from step"
                                  placeholderTextColor={theme.colors.foregroundMuted}
                                  style={{ ...inputStyle, flex: 1, minWidth: 96 }}
                                />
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
                                  style={{ ...inputStyle, flex: 1, minWidth: 110 }}
                                />
                                <Pressable
                                  accessibilityRole="button"
                                  onPress={() =>
                                    updateStep(idx, (s) => ({
                                      ...s,
                                      inputs: (s.inputs ?? []).map((x, j) =>
                                        j === iIdx ? { ...x, required: x.required === false } : x,
                                      ),
                                    }))
                                  }
                                  style={btnStyle({ active: inp.required !== false })}
                                >
                                  <Text style={btnTextStyle({ active: inp.required !== false })}>
                                    {inp.required === false ? "Optional" : "Required"}
                                  </Text>
                                </Pressable>
                              </View>
                            </View>
                          ))}
                        </View>

                        {/* Outputs */}
                        <View style={{ gap: 6 }}>
                          <View
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              justifyContent: "space-between",
                            }}
                          >
                            <Text style={labelStyle}>Outputs ({step.outputs?.length ?? 0})</Text>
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
                              <Text style={btnTextStyle()}>+ Output</Text>
                            </Pressable>
                          </View>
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
                                <Pressable
                                  accessibilityRole="button"
                                  onPress={() =>
                                    updateStep(idx, (s) => ({
                                      ...s,
                                      outputs: (s.outputs ?? []).map((x, j) =>
                                        j === oIdx
                                          ? { ...x, mode: x.mode === "update" ? "create" : "update" }
                                          : x,
                                      ),
                                    }))
                                  }
                                  style={btnStyle()}
                                >
                                  <Text style={btnTextStyle()}>{out.mode || "create"}</Text>
                                </Pressable>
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
                                style={inputStyle}
                              />
                            </View>
                          ))}
                        </View>

                        {/* Verification Gates */}
                        <View style={{ gap: 6 }}>
                          <View
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              justifyContent: "space-between",
                            }}
                          >
                            <Text style={labelStyle}>
                              Verification Gates ({step.verification?.length ?? 0})
                            </Text>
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
                              <Text style={btnTextStyle()}>+ Gate</Text>
                            </Pressable>
                          </View>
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
                                <View style={{ flexDirection: "row", gap: 4 }}>
                                  {GATE_TYPES.map((gt) => {
                                    const active = gate.type === gt;
                                    return (
                                      <Pressable
                                        key={gt}
                                        accessibilityRole="button"
                                        onPress={() =>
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
                                                            message: v.message ?? "Approve to continue?",
                                                            decisions: {
                                                              approve: { outcome: "pass" as const },
                                                              reject: { outcome: "fail" as const },
                                                            },
                                                          }),
                                                  }
                                                : v,
                                            ),
                                          }))
                                        }
                                        style={btnStyle({ active })}
                                      >
                                        <Text style={btnTextStyle({ active })}>{gt}</Text>
                                      </Pressable>
                                    );
                                  })}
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

                        {/* on_pass Transitions */}
                        <View style={{ gap: 6 }}>
                          <View
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              justifyContent: "space-between",
                            }}
                          >
                            <Text style={labelStyle}>On Pass Transitions ({passEdges.length})</Text>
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
                              <Text style={btnTextStyle()}>+ Pass Edge</Text>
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
                                  <View style={{ flexDirection: "row", gap: 4 }}>
                                    <Pressable
                                      accessibilityRole="button"
                                      onPress={() =>
                                        updateStep(idx, (s) => {
                                          const arr = asArray(s.transitions?.on_pass).map((pe, j) =>
                                            j === eIdx
                                              ? { when: pe.when, goto: pe.goto || "END" }
                                              : pe,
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
                                      style={btnStyle({ active: !isParallel })}
                                    >
                                      <Text style={btnTextStyle({ active: !isParallel })}>goto</Text>
                                    </Pressable>
                                    <Pressable
                                      accessibilityRole="button"
                                      onPress={() =>
                                        updateStep(idx, (s) => {
                                          const arr = asArray(s.transitions?.on_pass).map((pe, j) =>
                                            j === eIdx
                                              ? { when: pe.when, parallel: pe.parallel ?? [] }
                                              : pe,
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
                                      style={btnStyle({ active: isParallel })}
                                    >
                                      <Text style={btnTextStyle({ active: isParallel })}>
                                        ∥ parallel
                                      </Text>
                                    </Pressable>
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
                                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
                                    {allTargets.map((t) => {
                                      const active = edge.goto === t;
                                      return (
                                        <Pressable
                                          key={t}
                                          accessibilityRole="button"
                                          onPress={() =>
                                            updateStep(idx, (s) => {
                                              const arr = asArray(s.transitions?.on_pass).map(
                                                (pe, j) => (j === eIdx ? { ...pe, goto: t } : pe),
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
                                          <Text style={btnTextStyle({ active })}>{t}</Text>
                                        </Pressable>
                                      );
                                    })}
                                  </View>
                                ) : (
                                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
                                    {stepIds
                                      .filter((sid) => sid !== step.id)
                                      .map((sid) => {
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
                                              {active ? `✓ ${sid}` : sid}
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
                              <Text style={btnTextStyle()}>+ Fail Edge</Text>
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

                              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
                                {[...stepIds, "HUMAN_ESCALATION", "ABORT"].map((t) => {
                                  const active = fe.goto === t;
                                  return (
                                    <Pressable
                                      key={t}
                                      accessibilityRole="button"
                                      onPress={() =>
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
                                        })
                                      }
                                      style={btnStyle({ active })}
                                    >
                                      <Text style={btnTextStyle({ active })}>{t}</Text>
                                    </Pressable>
                                  );
                                })}
                              </View>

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
                                <View style={{ flex: 1 }}>
                                  <Text style={labelStyle}>Escalate Model</Text>
                                  <TextInput
                                    value={fe.escalate?.model ?? ""}
                                    onChangeText={(text) =>
                                      updateStep(idx, (s) => {
                                        const arr = asArray(s.transitions?.on_fail).map((x, j) =>
                                          j === fIdx
                                            ? {
                                                ...x,
                                                escalate:
                                                  text || x.escalate?.effort
                                                    ? { ...(x.escalate ?? {}), model: text || undefined }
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
                                      })
                                    }
                                    placeholder="optional model"
                                    placeholderTextColor={theme.colors.foregroundMuted}
                                    style={inputStyle}
                                  />
                                </View>
                                <View style={{ width: compact ? undefined : 100 }}>
                                  <Text style={labelStyle}>Escalate Effort</Text>
                                  <TextInput
                                    value={fe.escalate?.effort ?? ""}
                                    onChangeText={(text) =>
                                      updateStep(idx, (s) => {
                                        const arr = asArray(s.transitions?.on_fail).map((x, j) =>
                                          j === fIdx
                                            ? {
                                                ...x,
                                                escalate:
                                                  text || x.escalate?.model
                                                    ? { ...(x.escalate ?? {}), effort: text || undefined }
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
                                      })
                                    }
                                    placeholder="+1"
                                    placeholderTextColor={theme.colors.foregroundMuted}
                                    style={inputStyle}
                                  />
                                </View>
                              </View>

                              <View>
                                <Text style={labelStyle}>On Exhausted Goto</Text>
                                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
                                  {["", "HUMAN_ESCALATION", "ABORT", ...stepIds].map((t) => {
                                    const active = (fe.onExhausted?.goto ?? "") === t;
                                    return (
                                      <Pressable
                                        key={t || "none"}
                                        accessibilityRole="button"
                                        onPress={() =>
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
                                          })
                                        }
                                        style={btnStyle({ active })}
                                      >
                                        <Text style={btnTextStyle({ active })}>{t || "None"}</Text>
                                      </Pressable>
                                    );
                                  })}
                                </View>
                              </View>
                            </View>
                          ))}
                        </View>

                        {/* Instructions / Custom Instructions / Retry Instruction */}
                        <View style={{ gap: 8 }}>
                          <View>
                            <Text style={labelStyle}>Instructions</Text>
                            <TextInput
                              multiline
                              value={step.instructions ?? ""}
                              onChangeText={(text) =>
                                updateStep(idx, (s) => ({ ...s, instructions: text }))
                              }
                              textAlignVertical="top"
                              placeholder="Primary instructions for this step..."
                              placeholderTextColor={theme.colors.foregroundMuted}
                              style={{ ...inputStyle, minHeight: 68 }}
                            />
                          </View>

                          <View>
                            <Text style={labelStyle}>Custom Instructions (optional)</Text>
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
                              placeholder="Extra project-specific rules..."
                              placeholderTextColor={theme.colors.foregroundMuted}
                              style={{ ...inputStyle, minHeight: 46 }}
                            />
                          </View>

                          <View>
                            <Text style={labelStyle}>Retry Instruction (optional)</Text>
                            <TextInput
                              multiline
                              value={step.retry_instruction ?? ""}
                              onChangeText={(text) =>
                                updateStep(idx, (s) => ({
                                  ...s,
                                  retry_instruction: text || undefined,
                                }))
                              }
                              textAlignVertical="top"
                              placeholder="Guidance appended on retry attempts..."
                              placeholderTextColor={theme.colors.foregroundMuted}
                              style={{ ...inputStyle, minHeight: 46 }}
                            />
                          </View>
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
                                  updateDoc((prev) => ({
                                    ...prev,
                                    steps: prev.steps.filter((_, i) => i !== idx),
                                  }));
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

                  {/* Right Crimson Retry Loop Gutter */}
                  {!compact && (
                    <View
                      style={{
                        width: 10,
                        borderRadius: 5,
                        backgroundColor:
                          retryNotes.length > 0 ? theme.colors.statusDanger : theme.colors.surface1,
                        borderWidth: 1,
                        borderColor:
                          retryNotes.length > 0 ? theme.colors.statusDanger : theme.colors.border,
                        borderStyle: retryNotes.length > 0 ? "dashed" : "solid",
                      }}
                    />
                  )}
                </View>

                {/* + Insert Step Button Below */}
                <View style={{ alignItems: "center" }}>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      const newStep = createEmptyStep(doc.steps.length, step.id);
                      updateDoc((prev) => {
                        const next = [...prev.steps];
                        next.splice(idx + 1, 0, newStep);
                        return { ...prev, steps: next };
                      });
                      setExpandedSteps((prev) => ({ ...prev, [newStep.id]: true }));
                    }}
                    style={{
                      paddingHorizontal: 12,
                      paddingVertical: 4,
                      borderRadius: 99,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 11,
                        fontWeight: "600",
                        color: theme.colors.foregroundMuted,
                      }}
                    >
                      + Insert Step
                    </Text>
                  </Pressable>
                </View>
              </View>
            );
          })}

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
      <Modal title="Open Workflow" open={filePickerOpen} onOpenChange={setFilePickerOpen}>
        <Modal.Content>
          <View style={{ gap: 8 }}>
            {(listQuery.data?.files ?? []).map((wf) => {
              const active = wf.filePath === selectedFilePath;
              return (
                <Pressable
                  key={wf.filePath}
                  accessibilityRole="button"
                  onPress={() => {
                    lastLoadedPathRef.current = undefined;
                    setDirty(false);
                    setSelectedFilePath(wf.filePath);
                    setFilePickerOpen(false);
                  }}
                  style={{
                    padding: 12,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: active ? theme.colors.accent : theme.colors.border,
                    backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                    gap: 2,
                  }}
                >
                  <Text style={{ fontSize: 13, fontWeight: "700", color: theme.colors.foreground }}>
                    {wf.name}
                  </Text>
                  <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                    {`${wf.fileName} · ${wf.stepCount} steps`}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </Modal.Content>
      </Modal>

      {/* Provider Picker Modal */}
      <Modal
        title="Select Provider Catalog"
        open={providerPickerOpen}
        onOpenChange={setProviderPickerOpen}
      >
        <Modal.Content>
          <View style={{ gap: 8 }}>
            {providers.map((p) => {
              const active = p.id === selectedProvider;
              return (
                <Pressable
                  key={p.id}
                  accessibilityRole="button"
                  onPress={() => {
                    setSelectedProvider(p.id);
                    setProviderPickerOpen(false);
                  }}
                  style={{
                    padding: 12,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: active ? theme.colors.accent : theme.colors.border,
                    backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                    gap: 2,
                  }}
                >
                  <Text style={{ fontSize: 13, fontWeight: "700", color: theme.colors.foreground }}>
                    {p.name}
                  </Text>
                  <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                    {`${p.models.length} models · ${p.available ? "Available" : "Unavailable"}`}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </Modal.Content>
      </Modal>

      {/* Live Model Picker Modal */}
      <Modal
        title="Select Model"
        open={Boolean(modelPickerStepId)}
        onOpenChange={(open) => {
          if (!open) setModelPickerStepId(null);
        }}
      >
        <Modal.Content>
          <View style={{ gap: 6 }}>
            {["orchestrator", ...providerModels].map((m) => (
              <Pressable
                key={m}
                accessibilityRole="button"
                onPress={() => {
                  if (!modelPickerStepId || !doc) return;
                  const sIdx = doc.steps.findIndex((s) => s.id === modelPickerStepId);
                  if (sIdx >= 0) {
                    updateStep(sIdx, (s) => ({
                      ...s,
                      executor: { ...(s.executor ?? {}), model: m },
                    }));
                  }
                  setModelPickerStepId(null);
                }}
                style={{
                  padding: 10,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                }}
              >
                <Text style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foreground }}>
                  {m}
                </Text>
              </Pressable>
            ))}
          </View>
        </Modal.Content>
      </Modal>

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
