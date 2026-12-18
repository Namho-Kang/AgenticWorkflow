import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  WorkflowDocSchema,
  type ArtifactFileInfo,
  workflowArtifactReadRpc,
  workflowArtifactsInspectRpc,
  workflowEventsSub,
  workflowFsListRpc,
  workflowHumanDecisionRpc,
  workflowInstallRpc,
  workflowListRpc,
  workflowLoadRpc,
  workflowMarkStepDoneRpc,
  workflowParseRpc,
  workflowProvidersRpc,
  workflowResetRunRpc,
  workflowResolveVariablesRpc,
  workflowRunRpc,
  workflowRunStateRpc,
  workflowSaveRpc,
  workflowStopRpc,
  workflowStringifyRpc,
  workflowTriggerActionRpc,
  workflowTriggersRpc,
  type FsEntrySchema,
  type ResumableRun,
  type RunSnapshot,
  type ScheduleTriggerInfo,
  type WebhookTriggerInfo,
  type WorkflowDiagnostic,
  type WorkflowDoc,
  type WorkflowSummary,
} from "./shared/contracts";
import { SPEC_VERSION } from "./shared/spec-meta";
import {
  AwfBridgeManager,
  buildProviderCatalogPayload,
  deriveWorkspaceKey,
  resolveWorkspaceCwd,
} from "./server/bridge";
import type { z } from "zod";

type FsEntry = z.infer<typeof FsEntrySchema>;

export default function contribute(server: PluginServerContext) {
  const bridge = new AwfBridgeManager();

  server.handle(workflowListRpc, async (input, ctx) => {
    const cwd = await resolveWorkspaceCwd(ctx.paseo, input);
    const workspaceKey = deriveWorkspaceKey({ workspaceId: input.workspaceId, cwd });
    bridge.trackPaseo(workspaceKey, ctx.paseo);

    return bridge.call<{
      cwd: string;
      folder: string;
      files: WorkflowSummary[];
      resumable?: ResumableRun | null;
    }>("workflow.list", {
      workspaceKey,
      workspaceId: input.workspaceId,
      cwd,
    });
  });

  server.handle(workflowLoadRpc, async (input) => {
    return bridge.call<{
      filePath: string;
      yaml: string;
      doc: WorkflowDoc;
      diagnostics: WorkflowDiagnostic[];
    }>("workflow.load", { filePath: input.filePath });
  });

  server.handle(workflowSaveRpc, async (input, ctx) => {
    const cwd = await resolveWorkspaceCwd(ctx.paseo, { cwd: input.cwd });
    return bridge.call<{
      filePath: string;
      yaml: string;
      doc: WorkflowDoc;
      diagnostics: WorkflowDiagnostic[];
    }>("workflow.save", {
      filePath: input.filePath,
      cwd,
      doc: input.doc,
      yaml: input.yaml,
    });
  });

  server.handle(workflowParseRpc, async (input) => {
    try {
      const res = await bridge.call<{
        doc: Record<string, unknown> | null;
        error?: string;
        diagnostics: WorkflowDiagnostic[];
      }>("workflow.parse", { yaml: input.yaml });

      if (!res?.doc || typeof res.doc !== "object" || Array.isArray(res.doc)) {
        return {
          doc: null,
          error: res?.error || "YAML root must be a mapping object.",
          diagnostics: res?.diagnostics || [],
        };
      }

      const rec = res.doc;
      const meta =
        rec.metadata && typeof rec.metadata === "object" && !Array.isArray(rec.metadata)
          ? (rec.metadata as Record<string, unknown>)
          : {};
      const candidate = {
        ...rec,
        specVersion:
          typeof rec.specVersion === "string" && rec.specVersion.trim()
            ? rec.specVersion.trim()
            : SPEC_VERSION,
        kind:
          typeof rec.kind === "string" && rec.kind.trim()
            ? rec.kind.trim()
            : "AgenticWorkflow",
        metadata: {
          ...meta,
          id: typeof meta.id === "string" && meta.id.trim() ? meta.id.trim() : "untitled",
        },
        steps: Array.isArray(rec.steps) ? rec.steps : [],
      };
      const checked = WorkflowDocSchema.safeParse(candidate);
      if (!checked.success) {
        return {
          doc: null,
          error: checked.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
          diagnostics: res.diagnostics || [],
        };
      }
      return {
        doc: checked.data as WorkflowDoc,
        diagnostics: res.diagnostics || [],
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        doc: null,
        error: message,
        diagnostics: [{ severity: "error", path: "yaml", message }],
      };
    }
  });

  server.handle(workflowStringifyRpc, async (input) => {
    return bridge.call<{ yaml: string }>("workflow.stringify", { doc: input.doc });
  });

  server.handle(workflowProvidersRpc, async (input, ctx) => {
    const cwd =
      input?.workspaceId || input?.cwd
        ? await resolveWorkspaceCwd(ctx.paseo, {
            workspaceId: input.workspaceId,
            cwd: input.cwd,
          })
        : undefined;
    if (cwd) {
      bridge.trackPaseo(deriveWorkspaceKey({ workspaceId: input?.workspaceId, cwd }), ctx.paseo);
    }
    return bridge.getProvidersAndLists(ctx.paseo, cwd);
  });

  server.handle(workflowRunRpc, async (input, ctx) => {
    const cwd = await resolveWorkspaceCwd(ctx.paseo, {
      workspaceId: input.workspaceId,
      cwd: input.cwd,
    });
    const workspaceKey =
      (input.workspaceKey && input.workspaceKey.trim()) ||
      deriveWorkspaceKey({
        workspaceId: input.workspaceId,
        cwd,
      });
    return bridge.startRun({
      paseo: ctx.paseo,
      workspaceKey,
      workspaceId: input.workspaceId,
      cwd,
      filePath: input.filePath,
      doc: input.doc,
      mode: input.mode,
      provider: input.provider,
      varValues: input.varValues,
      startStepId: input.startStepId,
      resume: input.resume,
    });
  });

  server.handle(workflowStopRpc, async (input) => {
    return bridge.stopRun({
      workspaceKey: input.workspaceKey,
      runId: input.runId,
    });
  });

  server.handle(workflowResetRunRpc, async (input) => {
    return bridge.resetRun(input.workspaceKey);
  });

  server.handle(workflowFsListRpc, async (input, ctx) => {
    const cwd = await resolveWorkspaceCwd(ctx.paseo, {
      workspaceId: input.workspaceId,
      cwd: input.cwd,
    });
    return bridge.call<{
      path: string;
      parent: string | null;
      home: string;
      cwd: string;
      entries: FsEntry[];
      error?: string;
    }>("fs.list", {
      cwd,
      path: input.path,
    });
  });

  server.handle(workflowMarkStepDoneRpc, async (input) => {
    return bridge.call<{ ok: boolean }>("run.mark_step_done", {
      workspaceKey: input.workspaceKey,
      stepId: input.stepId,
      outcome: input.outcome,
    });
  });

  server.handle(workflowHumanDecisionRpc, async (input) => {
    return bridge.call<{ ok: boolean }>("run.human_decision", {
      workspaceKey: input.workspaceKey,
      stepId: input.stepId,
      decision: input.decision,
      comment: input.comment,
    });
  });

  server.handle(workflowRunStateRpc, async (input, ctx) => {
    const cached = bridge.getSnapshot(input.workspaceKey);
    if (
      cached &&
      (!input.workflowId ||
        !cached.workflowId ||
        cached.workflowId === input.workflowId ||
        cached.status === "running" ||
        cached.status === "waiting_human")
    ) {
      return { snapshot: cached };
    }
    const cwd =
      input.workspaceId || input.cwd
        ? await resolveWorkspaceCwd(ctx.paseo, {
            workspaceId: input.workspaceId,
            cwd: input.cwd,
          })
        : undefined;
    return bridge.call<{ snapshot: RunSnapshot | null }>("run.state", {
      workspaceKey: input.workspaceKey,
      cwd,
      workflowId: input.workflowId,
      filePath: input.filePath,
    });
  });

  server.handle(workflowTriggersRpc, async (input, ctx) => {
    const cwd = await resolveWorkspaceCwd(ctx.paseo, {
      workspaceId: input.workspaceId,
      cwd: input.cwd,
    });
    const workspaceKey =
      input.workspaceKey || deriveWorkspaceKey({ workspaceId: input.workspaceId, cwd });
    bridge.trackPaseo(workspaceKey, ctx.paseo);
    return bridge.call<{
      schedules: ScheduleTriggerInfo[];
      webhooks: WebhookTriggerInfo[];
      autoScheduleEnabled?: boolean;
      webhookBaseUrl?: string | null;
    }>("triggers.list", {
      workspaceKey,
      cwd,
    });
  });

  server.handle(workflowTriggerActionRpc, async (input, ctx) => {
    const cwd = await resolveWorkspaceCwd(ctx.paseo, {
      workspaceId: input.workspaceId,
      cwd: input.cwd,
    });
    const workspaceKey =
      input.workspaceKey || deriveWorkspaceKey({ workspaceId: input.workspaceId, cwd });
    bridge.trackPaseo(workspaceKey, ctx.paseo);

    if (input.action === "toggle-schedule") {
      return bridge.call<{
        ok: boolean;
        autoScheduleEnabled: boolean;
        message?: string;
      }>("triggers.toggle_schedule", {
        workspaceKey,
        cwd,
        enabled: input.enabled,
      });
    }

    let providersCatalog: Record<string, unknown> | undefined;
    if (input.mode === "live") {
      const { providers } = await bridge.getProvidersAndLists(ctx.paseo, cwd);
      providersCatalog = buildProviderCatalogPayload(providers);
    }
    return bridge.call<{
      ok: boolean;
      autoScheduleEnabled: boolean;
      runId?: string;
      message?: string;
    }>("triggers.test", {
      workspaceKey,
      workspaceId: input.workspaceId,
      workspaceCwd: cwd,
      filePath: input.filePath,
      doc: input.doc,
      mode: input.mode,
      provider: input.provider,
      providersCatalog,
    });
  });

  server.handle(workflowResolveVariablesRpc, async (input, ctx) => {
    const cwd = await resolveWorkspaceCwd(ctx.paseo, {
      workspaceId: input.workspaceId,
      cwd: input.cwd,
    });
    return bridge.call<{
      ok: boolean;
      baseDir?: string;
      options: Record<string, string[]>;
      resolvedDirs: Record<string, string>;
    }>("variables.resolve", {
      cwd,
      baseDir: input.baseDir,
      variableSources: input.variableSources,
    });
  });

  server.handle(workflowArtifactsInspectRpc, async (input, ctx) => {
    const cwd = await resolveWorkspaceCwd(ctx.paseo, {
      workspaceId: input.workspaceId,
      cwd: input.cwd,
    });
    return bridge.call<{
      ok: boolean;
      stepId: string;
      stepName: string;
      cwd: string;
      inputs: ArtifactFileInfo[];
      outputs: ArtifactFileInfo[];
      error?: string;
    }>("artifacts.inspect", {
      cwd,
      doc: input.doc,
      stepId: input.stepId,
      varValues: input.varValues,
    });
  });

  server.handle(workflowArtifactReadRpc, async (input, ctx) => {
    const cwd = await resolveWorkspaceCwd(ctx.paseo, {
      workspaceId: input.workspaceId,
      cwd: input.cwd,
    });
    return bridge.call<{
      ok: boolean;
      exists: boolean;
      path: string;
      sizeBytes?: number | null;
      isBinary?: boolean;
      truncated?: boolean;
      content?: string | null;
      error?: string;
    }>("artifacts.read", {
      cwd,
      path: input.path,
      maxBytes: input.maxBytes,
    });
  });

  server.handle(workflowInstallRpc, async (input, ctx) => {
    const cwd = await resolveWorkspaceCwd(ctx.paseo, {
      workspaceId: input.workspaceId,
      cwd: input.cwd,
    });
    return bridge.call<{
      ok: boolean;
      runtimeId: string;
      targetDir: string;
      filesWritten: string[];
      error?: string;
    }>("workflow.install", {
      cwd,
      runtimeId: input.runtimeId,
      doc: input.doc,
      yaml: input.yaml,
    });
  });

  // Non-async handler returning void keeps the subscription open until ctx.signal aborts.
  server.handle(workflowEventsSub, (input, ctx) => {
    bridge.trackPaseo(input.workspaceKey, ctx.paseo);
    bridge.subscribe(
      input.workspaceKey,
      (snapshot) => {
        void ctx.push(snapshot);
      },
      ctx.signal,
    );
  });

  return async () => {
    await bridge.dispose();
  };
}
