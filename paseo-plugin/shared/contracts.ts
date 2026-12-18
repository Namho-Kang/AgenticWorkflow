import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

// ---------------------------------------------------------------------------
// AgenticWorkflow YAML Document Schemas (aligned with spec/workflow.schema.json)
// ---------------------------------------------------------------------------

export const TerminalStateSchema = z.enum(["END", "ABORT", "HUMAN_ESCALATION"]);
export type TerminalState = z.infer<typeof TerminalStateSchema>;

export const BoundsSchema = z
  .object({
    min: z.number().int().min(0).optional(),
    max: z.number().int().min(1),
    scope: z.enum(["per_run", "per_attempt", "global"]).optional(),
  })
  .passthrough();
export type WorkflowBounds = z.infer<typeof BoundsSchema>;

export const TriggerSchema = z
  .object({
    type: z.enum(["manual", "after_step", "webhook", "schedule"]),
    from: z.array(z.string()).optional(),
    join: z.enum(["all", "any"]).optional(),
    or_after_step: z.array(z.string()).optional(),
    cron: z.string().optional(),
    timezone: z.string().optional(),
    event: z.string().optional(),
    path: z.string().optional(),
    inputsSchema: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  })
  .passthrough();
export type WorkflowTrigger = z.infer<typeof TriggerSchema>;

export const InputArtifactSchema = z
  .object({
    name: z.string(),
    type: z.string().optional(),
    from: z.string().optional(),
    source: z.string().optional(),
    dir: z.string().optional(),
    path: z.string().optional(),
    required: z.boolean().optional(),
  })
  .passthrough();
export type WorkflowInputArtifact = z.infer<typeof InputArtifactSchema>;

export const OutputArtifactSchema = z
  .object({
    name: z.string(),
    type: z.string().optional(),
    mode: z.enum(["create", "update"]).optional(),
    dir: z.string().optional(),
    path: z.string().optional(),
  })
  .passthrough();
export type WorkflowOutputArtifact = z.infer<typeof OutputArtifactSchema>;

export const ExecutorBudgetSchema = z.object({
  timeoutSec: z.number().int().min(0).optional(),
  maxTokens: z.number().int().min(1).optional(),
});
export type WorkflowExecutorBudget = z.infer<typeof ExecutorBudgetSchema>;

export const ExecutorSchema = z
  .object({
    agent: z.string().optional(),
    role: z.string().optional(),
    provider: z.string().optional(),
    runtime: z.string().optional(),
    model: z.string().optional(),
    modelPolicy: z.enum(["fast", "balanced", "reasoning"]).optional(),
    effort: z.string().optional(),
    budget: ExecutorBudgetSchema.optional(),
  })
  .passthrough();
export type WorkflowExecutor = z.infer<typeof ExecutorSchema>;

export const VerificationDecisionSchema = z.object({
  outcome: z.enum(["pass", "fail"]),
  inputSchema: z.record(z.string(), z.unknown()).optional(),
});
export type VerificationDecision = z.infer<typeof VerificationDecisionSchema>;

export const VerificationGateSchema = z
  .object({
    id: z.string(),
    type: z.enum(["deterministic", "judge", "human"]),
    command: z.string().optional(),
    expectExitCode: z.number().int().optional(),
    rule: z.string().optional(),
    rubric: z.string().optional(),
    message: z.string().optional(),
    prompt: z.string().optional(),
    show: z.array(z.string()).optional(),
    decisions: z.record(z.string(), VerificationDecisionSchema).optional(),
  })
  .passthrough();
export type VerificationGate = z.infer<typeof VerificationGateSchema>;

export const ExecutionConfigSchema = z
  .object({
    mode: z.enum(["single", "for_each"]).optional(),
    items: z.string().optional(),
    item_key: z.string().optional(),
    dependency_field: z.string().optional(),
    max_concurrency: z.number().int().min(1).optional(),
  })
  .passthrough();
export type WorkflowExecutionConfig = z.infer<typeof ExecutionConfigSchema>;

export const PassEdgeSchema = z
  .object({
    id: z.string().optional(),
    when: z.string().optional(),
    default: z.boolean().optional(),
    goto: z.string().optional(),
    parallel: z.array(z.string()).optional(),
  })
  .passthrough();
export type PassEdge = z.infer<typeof PassEdgeSchema>;

export const EscalateSchema = z
  .object({
    provider: z.string().optional(),
    model: z.string().optional(),
    effort: z.string().optional(),
  })
  .passthrough();
export type EscalateConfig = z.infer<typeof EscalateSchema>;

const ScalarStringValueSchema = z
  .union([z.string(), z.number(), z.boolean()])
  .transform((v) => String(v));

export const FailEdgeSchema = z
  .object({
    id: z.string().optional(),
    when: z.string().optional(),
    default: z.boolean().optional(),
    goto: z.string(),
    bounds: BoundsSchema.optional(),
    inject: z.record(z.string(), ScalarStringValueSchema).optional(),
    escalate: EscalateSchema.optional(),
    invalidate_ephemeral_inputs: z.boolean().optional(),
    onExhausted: z
      .union([
        z.string().transform((goto) => ({ goto })),
        z.object({ goto: z.string() }).passthrough(),
      ])
      .optional(),
  })
  .passthrough();
export type FailEdge = z.infer<typeof FailEdgeSchema>;

export const TransitionsSchema = z
  .object({
    on_pass: z.union([PassEdgeSchema, z.array(PassEdgeSchema)]).optional(),
    on_fail: z.union([FailEdgeSchema, z.array(FailEdgeSchema)]).optional(),
  })
  .passthrough();
export type WorkflowTransitions = z.infer<typeof TransitionsSchema>;

export const WorkflowStepSchema = z
  .object({
    id: z.string(),
    name: z.string().optional(),
    assignee: z.string().optional(),
    uses: z.string().optional(),
    with: z.record(z.string(), ScalarStringValueSchema).optional(),
    bounds: BoundsSchema.optional(),
    trigger: TriggerSchema.optional(),
    execution: ExecutionConfigSchema.optional(),
    instructions: z.string().optional(),
    custom_instructions: z.string().optional(),
    retry_instruction: z.string().optional(),
    inputs: z.array(InputArtifactSchema).optional(),
    executor: ExecutorSchema.optional(),
    verification: z.array(VerificationGateSchema).optional(),
    outputs: z.array(OutputArtifactSchema).optional(),
    transitions: TransitionsSchema.optional(),
  })
  .passthrough();
export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;

export const WorkflowMetadataSchema = z
  .object({
    id: z.string(),
    name: z.string().optional(),
    version: z.string().optional(),
    description: z.string().optional(),
  })
  .passthrough();
export type WorkflowMetadata = z.infer<typeof WorkflowMetadataSchema>;

export const VariableSourceSchema = z.object({
  dir: z.string().optional(),
  type: z.enum(["dirs", "files", "entries"]).optional(),
  pattern: z.string().optional(),
  stripExtension: z.boolean().optional(),
});
export type VariableSource = z.infer<typeof VariableSourceSchema>;

export const WorkflowWorkspaceSchema = z
  .object({
    dir: z.string().optional(),
    variables: z.array(z.string()).optional(),
    variableOptions: z.record(z.string(), z.array(z.string())).optional(),
    variableSources: z.record(z.string(), VariableSourceSchema).optional(),
    assignees: z.array(z.string()).optional(),
    artifactRoot: z.string().optional(),
  })
  .passthrough();
export type WorkflowWorkspace = z.infer<typeof WorkflowWorkspaceSchema>;

export const WorkflowDocSchema = z
  .object({
    specVersion: z.string(),
    kind: z.string(),
    orchestration: z.enum(["orchestrator", "dashboard"]).optional(),
    metadata: WorkflowMetadataSchema,
    workspace: WorkflowWorkspaceSchema.optional(),
    steps: z.array(WorkflowStepSchema),
  })
  .passthrough();
export type WorkflowDoc = z.infer<typeof WorkflowDocSchema>;

// ---------------------------------------------------------------------------
// Runtime / UI Shared Contracts
// ---------------------------------------------------------------------------

export const WorkflowDiagnosticSchema = z.object({
  severity: z.string(),
  code: z.string().optional(),
  path: z.string(),
  message: z.string(),
});
export type WorkflowDiagnostic = z.infer<typeof WorkflowDiagnosticSchema>;

export const WorkflowSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  filePath: z.string(),
  fileName: z.string(),
  triggerType: z.string(),
  stepCount: z.number().int(),
});
export type WorkflowSummary = z.infer<typeof WorkflowSummarySchema>;

export const ResumableRunSchema = z.object({
  workflowId: z.string(),
  filePath: z.string(),
  runId: z.string(),
  updatedAt: z.string(),
});
export type ResumableRun = z.infer<typeof ResumableRunSchema>;

export const StepStatusSchema = z.enum([
  "idle",
  "running",
  "blocked",
  "waiting_human",
  "passed",
  "failed",
]);
export type StepStatus = z.infer<typeof StepStatusSchema>;

export const RunLogLevelSchema = z.enum(["info", "success", "warn", "error"]);
export type RunLogLevel = z.infer<typeof RunLogLevelSchema>;

export const RunLogEntrySchema = z.object({
  ts: z.string(),
  stepId: z.string().nullable().optional(),
  msg: z.string(),
  level: RunLogLevelSchema,
});
export type RunLogEntry = z.infer<typeof RunLogEntrySchema>;

export const StepTerminalRefSchema = z.object({
  agentId: z.string(),
  title: z.string(),
  provider: z.string(),
  model: z.string().nullable().optional(),
});
export type StepTerminalRef = z.infer<typeof StepTerminalRefSchema>;

export const StepEscalationInfoSchema = z.object({
  model: z.string().optional(),
  effort: z.string().optional(),
  attempt: z.number().int().optional(),
});
export type StepEscalationInfo = z.infer<typeof StepEscalationInfoSchema>;

export const HumanPromptInfoSchema = z.object({
  gateId: z.string().optional(),
  message: z.string(),
  show: z.array(z.string()).optional(),
});
export type HumanPromptInfo = z.infer<typeof HumanPromptInfoSchema>;

export const RunModeSchema = z.enum(["dry-run", "live"]);
export type RunMode = z.infer<typeof RunModeSchema>;

export const RunLifecycleStatusSchema = z.enum([
  "idle",
  "running",
  "waiting_human",
  "completed",
  "failed",
  "aborted",
]);
export type RunLifecycleStatus = z.infer<typeof RunLifecycleStatusSchema>;

export const RunSnapshotSchema = z.object({
  runId: z.string(),
  workflowId: z.string(),
  filePath: z.string().nullable().optional(),
  mode: RunModeSchema,
  status: RunLifecycleStatusSchema,
  selectedProvider: z.string().nullable().optional(),
  stepStatus: z.record(z.string(), StepStatusSchema),
  stepAgents: z.record(z.string(), StepTerminalRefSchema),
  stepEscalation: z.record(z.string(), StepEscalationInfoSchema),
  humanPrompts: z.record(z.string(), HumanPromptInfoSchema).optional(),
  logs: z.array(RunLogEntrySchema),
  varValues: z.record(z.string(), z.string()),
  resumable: z.boolean(),
  updatedAt: z.string(),
});
export type RunSnapshot = z.infer<typeof RunSnapshotSchema>;

export const ProviderSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  available: z.boolean(),
  models: z.array(z.string()),
  efforts: z.array(z.string()),
  agents: z.array(z.string()).optional(),
  defaultModel: z.string().nullable().optional(),
});
export type ProviderSummary = z.infer<typeof ProviderSummarySchema>;

export const ScheduleTriggerInfoSchema = z.object({
  workflowId: z.string(),
  workflowName: z.string(),
  filePath: z.string(),
  stepId: z.string(),
  cron: z.string(),
  timezone: z.string().nullable().optional(),
});
export type ScheduleTriggerInfo = z.infer<typeof ScheduleTriggerInfoSchema>;

export const WebhookTriggerInfoSchema = z.object({
  workflowId: z.string(),
  workflowName: z.string(),
  filePath: z.string(),
  stepId: z.string(),
  path: z.string(),
  event: z.string().nullable().optional(),
});
export type WebhookTriggerInfo = z.infer<typeof WebhookTriggerInfoSchema>;

// ---------------------------------------------------------------------------
// Paseo RPC & Subscription Contracts
// ---------------------------------------------------------------------------

export const workflowListRpc = defineRpc({
  name: "workflow.list",
  input: z.object({
    workspaceId: z.string().optional(),
    cwd: z.string().optional(),
  }),
  output: z.object({
    cwd: z.string(),
    folder: z.string(),
    files: z.array(WorkflowSummarySchema),
    resumable: ResumableRunSchema.nullable().optional(),
  }),
});

export const workflowLoadRpc = defineRpc({
  name: "workflow.load",
  input: z.object({
    filePath: z.string(),
  }),
  output: z.object({
    filePath: z.string(),
    yaml: z.string(),
    doc: WorkflowDocSchema,
    diagnostics: z.array(WorkflowDiagnosticSchema),
  }),
});

export const workflowSaveRpc = defineRpc({
  name: "workflow.save",
  input: z.object({
    filePath: z.string().optional(),
    cwd: z.string().optional(),
    doc: WorkflowDocSchema.optional(),
    yaml: z.string().optional(),
  }),
  output: z.object({
    filePath: z.string(),
    yaml: z.string(),
    doc: WorkflowDocSchema,
    diagnostics: z.array(WorkflowDiagnosticSchema),
  }),
});

export const workflowParseRpc = defineRpc({
  name: "workflow.parse",
  input: z.object({
    yaml: z.string(),
  }),
  output: z.object({
    doc: WorkflowDocSchema.nullable(),
    error: z.string().optional(),
    diagnostics: z.array(WorkflowDiagnosticSchema),
  }),
});

export const workflowStringifyRpc = defineRpc({
  name: "workflow.stringify",
  input: z.object({
    doc: WorkflowDocSchema,
  }),
  output: z.object({
    yaml: z.string(),
  }),
});

export const WorkspaceListsSchema = z.object({
  projectDir: z.string().optional(),
  assignees: z.array(z.string()),
  variables: z.array(z.string()),
  variableOptions: z.record(z.string(), z.array(z.string())),
  sources: z.array(z.string()),
});
export type WorkspaceLists = z.infer<typeof WorkspaceListsSchema>;

export const workflowProvidersRpc = defineRpc({
  name: "workflow.providers",
  input: z.object({
    workspaceId: z.string().optional(),
    cwd: z.string().optional(),
  }),
  output: z.object({
    providers: z.array(ProviderSummarySchema),
    workspaceLists: WorkspaceListsSchema.optional(),
  }),
});

export const workflowRunRpc = defineRpc({
  name: "workflow.run",
  input: z.object({
    workspaceKey: z.string().optional(),
    workspaceId: z.string().optional(),
    cwd: z.string().optional(),
    filePath: z.string().optional(),
    doc: WorkflowDocSchema,
    mode: RunModeSchema,
    provider: z.string().optional(),
    varValues: z.record(z.string(), z.string()).optional(),
    startStepId: z.string().optional(),
    resume: z.boolean().optional(),
  }),
  output: z.object({
    runId: z.string(),
    snapshot: RunSnapshotSchema,
  }),
});

export const workflowStopRpc = defineRpc({
  name: "workflow.stop",
  input: z.object({
    runId: z.string().optional(),
    workspaceKey: z.string(),
  }),
  output: z.object({
    ok: z.boolean(),
    snapshot: RunSnapshotSchema.nullable().optional(),
  }),
});

export const workflowMarkStepDoneRpc = defineRpc({
  name: "workflow.mark-step-done",
  input: z.object({
    workspaceKey: z.string(),
    stepId: z.string(),
    outcome: z.enum(["passed", "failed"]),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const workflowHumanDecisionRpc = defineRpc({
  name: "workflow.human-decision",
  input: z.object({
    workspaceKey: z.string(),
    stepId: z.string(),
    decision: z.enum(["approve", "reject"]),
    comment: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const workflowRunStateRpc = defineRpc({
  name: "workflow.run-state",
  input: z.object({
    workspaceKey: z.string(),
    workspaceId: z.string().optional(),
    cwd: z.string().optional(),
    workflowId: z.string().optional(),
    filePath: z.string().optional(),
  }),
  output: z.object({
    snapshot: RunSnapshotSchema.nullable(),
  }),
});

export const workflowTriggersRpc = defineRpc({
  name: "workflow.triggers",
  input: z.object({
    cwd: z.string().optional(),
    workspaceKey: z.string().optional(),
    workspaceId: z.string().optional(),
  }),
  output: z.object({
    schedules: z.array(ScheduleTriggerInfoSchema),
    webhooks: z.array(WebhookTriggerInfoSchema),
    autoScheduleEnabled: z.boolean().optional(),
    webhookBaseUrl: z.string().nullable().optional(),
  }),
});

export const workflowTriggerActionRpc = defineRpc({
  name: "workflow.trigger-action",
  input: z.object({
    workspaceKey: z.string(),
    workspaceId: z.string().optional(),
    cwd: z.string().optional(),
    filePath: z.string().optional(),
    action: z.enum(["toggle-schedule", "test-trigger"]),
    enabled: z.boolean().optional(),
    mode: RunModeSchema.optional(),
    provider: z.string().optional(),
    doc: WorkflowDocSchema.optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    autoScheduleEnabled: z.boolean(),
    runId: z.string().optional(),
    message: z.string().optional(),
  }),
});

export const workflowResetRunRpc = defineRpc({
  name: "workflow.reset-run",
  input: z.object({
    workspaceKey: z.string(),
  }),
  output: z.object({
    ok: z.boolean(),
    snapshot: RunSnapshotSchema.nullable(),
  }),
});

export const FsEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  type: z.enum(["dir", "file"]),
});

export const workflowFsListRpc = defineRpc({
  name: "workflow.fs-list",
  input: z.object({
    path: z.string().optional(),
    cwd: z.string().optional(),
    workspaceId: z.string().optional(),
  }),
  output: z.object({
    path: z.string(),
    parent: z.string().nullable(),
    home: z.string(),
    cwd: z.string(),
    entries: z.array(FsEntrySchema),
    error: z.string().optional(),
  }),
});

export const workflowResolveVariablesRpc = defineRpc({
  name: "workflow.resolve-variables",
  input: z.object({
    workspaceId: z.string().optional(),
    cwd: z.string().optional(),
    baseDir: z.string().optional(),
    variableSources: z.record(z.string(), VariableSourceSchema),
  }),
  output: z.object({
    ok: z.boolean(),
    baseDir: z.string().optional(),
    options: z.record(z.string(), z.array(z.string())),
    resolvedDirs: z.record(z.string(), z.string()),
  }),
});

export const ArtifactFileInfoSchema = z.object({
  name: z.string(),
  displayName: z.string(),
  resolvedPath: z.string(),
  relativePath: z.string(),
  exists: z.boolean(),
  sizeBytes: z.number().nullable().optional(),
  isBinary: z.boolean().optional(),
  required: z.boolean().nullable().optional(),
  mode: z.string().nullable().optional(),
  from: z.string().nullable().optional(),
  source: z.string().nullable().optional(),
  matchedPaths: z.array(z.string()).optional(),
});
export type ArtifactFileInfo = z.infer<typeof ArtifactFileInfoSchema>;

export const workflowArtifactsInspectRpc = defineRpc({
  name: "workflow.artifacts-inspect",
  input: z.object({
    workspaceId: z.string().optional(),
    cwd: z.string().optional(),
    doc: WorkflowDocSchema,
    stepId: z.string(),
    varValues: z.record(z.string(), z.string()).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    stepId: z.string(),
    stepName: z.string(),
    cwd: z.string(),
    inputs: z.array(ArtifactFileInfoSchema),
    outputs: z.array(ArtifactFileInfoSchema),
    error: z.string().optional(),
  }),
});

export const workflowArtifactReadRpc = defineRpc({
  name: "workflow.artifact-read",
  input: z.object({
    workspaceId: z.string().optional(),
    cwd: z.string().optional(),
    path: z.string(),
    maxBytes: z.number().int().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    exists: z.boolean(),
    path: z.string(),
    sizeBytes: z.number().nullable().optional(),
    isBinary: z.boolean().optional(),
    truncated: z.boolean().optional(),
    content: z.string().nullable().optional(),
    error: z.string().optional(),
  }),
});

export const workflowInstallRpc = defineRpc({
  name: "workflow.install",
  input: z.object({
    workspaceId: z.string().optional(),
    cwd: z.string().optional(),
    runtimeId: z.string().optional(),
    doc: WorkflowDocSchema,
    yaml: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    runtimeId: z.string(),
    targetDir: z.string(),
    filesWritten: z.array(z.string()),
    error: z.string().optional(),
  }),
});

export const workflowEventsSub = defineSubscription({
  name: "workflow.events",
  input: z.object({
    workspaceKey: z.string(),
  }),
  event: RunSnapshotSchema,
});
