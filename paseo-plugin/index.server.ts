import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  WorkflowDocSchema,
  workflowEventsSub,
  workflowHumanDecisionRpc,
  workflowListRpc,
  workflowLoadRpc,
  workflowMarkStepDoneRpc,
  workflowParseRpc,
  workflowProvidersRpc,
  workflowRunRpc,
  workflowRunStateRpc,
  workflowSaveRpc,
  workflowStopRpc,
  workflowStringifyRpc,
  workflowTriggerActionRpc,
  workflowTriggersRpc,
  type WorkflowDoc,
} from "./shared/contracts";
import {
  WorkflowRunnerManager,
  deriveWorkspaceKey,
  listProviders,
  resolveWorkspaceCwd,
} from "./server/runner";
import {
  discoverTriggers,
  discoverWorkflows,
  getDefaultSpecVersion,
  loadResumableRun,
  loadWorkflowFile,
  parseYaml,
  saveWorkflowAtomic,
  stringifyYaml,
  validateWorkflowDoc,
} from "./server/yaml";

export default function contribute(server: PluginServerContext) {
  const runner = new WorkflowRunnerManager();
  runner.startCronScheduler(20_000);
  runner.startWebhookServer();

  server.handle(workflowListRpc, async (input, ctx) => {
    const cwd = await resolveWorkspaceCwd(ctx.paseo, input);
    const workspaceKey = deriveWorkspaceKey({ workspaceId: input.workspaceId, cwd });
    runner.trackWorkspace(workspaceKey, cwd, input.workspaceId, ctx.paseo);

    const discovered = discoverWorkflows(cwd);
    const resumable = loadResumableRun(cwd);

    return {
      cwd: discovered.cwd,
      folder: discovered.folder,
      files: discovered.files,
      resumable,
    };
  });

  server.handle(workflowLoadRpc, async (input) => {
    return loadWorkflowFile(input.filePath);
  });

  server.handle(workflowSaveRpc, async (input, ctx) => {
    const cwd = await resolveWorkspaceCwd(ctx.paseo, { cwd: input.cwd });
    return saveWorkflowAtomic({
      filePath: input.filePath,
      cwd,
      doc: input.doc,
      yaml: input.yaml,
    });
  });

  server.handle(workflowParseRpc, async (input) => {
    try {
      const parsed = parseYaml(input.yaml);
      const diagnostics = validateWorkflowDoc(parsed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {
          doc: null,
          error: "YAML root must be a mapping object.",
          diagnostics,
        };
      }
      const rec = parsed as Record<string, unknown>;
      const meta =
        rec.metadata && typeof rec.metadata === "object" && !Array.isArray(rec.metadata)
          ? (rec.metadata as Record<string, unknown>)
          : {};
      const candidate = {
        ...rec,
        specVersion:
          typeof rec.specVersion === "string" && rec.specVersion.trim()
            ? rec.specVersion.trim()
            : getDefaultSpecVersion(),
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
          diagnostics,
        };
      }
      return {
        doc: checked.data as WorkflowDoc,
        diagnostics,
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
    return { yaml: stringifyYaml(input.doc) };
  });

  server.handle(workflowProvidersRpc, async (_input, ctx) => {
    const providers = await listProviders(ctx.paseo);
    return { providers };
  });

  server.handle(workflowRunRpc, async (input, ctx) => {
    const cwd = await resolveWorkspaceCwd(ctx.paseo, {
      workspaceId: input.workspaceId,
      cwd: input.cwd,
    });
    const workspaceKey = deriveWorkspaceKey({
      workspaceId: input.workspaceId,
      cwd: input.cwd,
    });
    return runner.startRun({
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
    return { ok: runner.stopRun(input.workspaceKey, input.runId) };
  });

  server.handle(workflowMarkStepDoneRpc, async (input) => {
    return { ok: runner.markStepDone(input.workspaceKey, input.stepId, input.outcome) };
  });

  server.handle(workflowHumanDecisionRpc, async (input) => {
    return {
      ok: runner.submitHumanDecision(
        input.workspaceKey,
        input.stepId,
        input.decision,
        input.comment,
      ),
    };
  });

  server.handle(workflowRunStateRpc, async (input) => {
    return { snapshot: runner.getSnapshot(input.workspaceKey) };
  });

  server.handle(workflowTriggersRpc, async (input, ctx) => {
    const cwd = await resolveWorkspaceCwd(ctx.paseo, {
      workspaceId: input.workspaceId,
      cwd: input.cwd,
    });
    const workspaceKey =
      input.workspaceKey || deriveWorkspaceKey({ workspaceId: input.workspaceId, cwd });
    runner.trackWorkspace(workspaceKey, cwd, input.workspaceId, ctx.paseo);
    const discovered = discoverTriggers(cwd);
    return {
      ...discovered,
      autoScheduleEnabled: runner.isAutoScheduleEnabled(workspaceKey, cwd),
      webhookBaseUrl: runner.getWebhookBaseUrl(),
    };
  });

  server.handle(workflowTriggerActionRpc, async (input, ctx) => {
    const cwd = await resolveWorkspaceCwd(ctx.paseo, {
      workspaceId: input.workspaceId,
      cwd: input.cwd,
    });
    const workspaceKey =
      input.workspaceKey || deriveWorkspaceKey({ workspaceId: input.workspaceId, cwd });
    runner.trackWorkspace(workspaceKey, cwd, input.workspaceId, ctx.paseo);

    if (input.action === "toggle-schedule") {
      const autoScheduleEnabled = runner.toggleAutoSchedule(
        workspaceKey,
        input.enabled,
        cwd,
      );
      return {
        ok: true,
        autoScheduleEnabled,
        message: autoScheduleEnabled
          ? "Auto-schedule enabled for this workspace."
          : "Auto-schedule paused for this workspace.",
      };
    }

    return runner.testTrigger({
      paseo: ctx.paseo,
      workspaceKey,
      workspaceId: input.workspaceId,
      cwd,
      filePath: input.filePath,
      doc: input.doc,
      mode: input.mode,
      provider: input.provider,
    });
  });

  // Non-async handler returning void keeps the subscription open until ctx.signal aborts.
  server.handle(workflowEventsSub, (input, ctx) => {
    runner.subscribe(input.workspaceKey, (snapshot) => ctx.push(snapshot), ctx.signal);
  });

  return async () => {
    await runner.dispose();
  };
}
