import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  WorkflowDocSchema,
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
  scanWorkspaceLists,
} from "./server/runner";
import {
  getStepChatCommand,
  getWorkflowVariables,
  normalizeVariableOptions,
} from "./shared/builder-core";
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

  server.handle(workflowProvidersRpc, async (input, ctx) => {
    const cwd =
      input?.workspaceId || input?.cwd
        ? await resolveWorkspaceCwd(ctx.paseo, {
            workspaceId: input.workspaceId,
            cwd: input.cwd,
          })
        : undefined;
    const providers = await listProviders(ctx.paseo, cwd);
    const workspaceLists = scanWorkspaceLists(cwd);
    return { providers, workspaceLists };
  });

  server.handle(workflowRunRpc, async (input, ctx) => {
    const cwd = await resolveWorkspaceCwd(ctx.paseo, {
      workspaceId: input.workspaceId,
      cwd: input.cwd,
    });
    const workspaceKey = deriveWorkspaceKey({
      workspaceId: input.workspaceId,
      cwd,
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

  server.handle(workflowResetRunRpc, async (input) => {
    const snapshot = runner.resetRun(input.workspaceKey);
    return { ok: true, snapshot };
  });

  server.handle(workflowFsListRpc, async (input, ctx) => {
    const cwd = await resolveWorkspaceCwd(ctx.paseo, {
      workspaceId: input.workspaceId,
      cwd: input.cwd,
    });
    const home = os.homedir();
    const rawPath = String(input.path || "").trim();
    const expanded =
      rawPath === "~"
        ? home
        : rawPath.startsWith("~/") || rawPath.startsWith("~\\")
          ? path.join(home, rawPath.slice(2))
          : rawPath;
    let targetDir = expanded ? path.resolve(expanded) : cwd;
    try {
      while (!fs.existsSync(targetDir)) {
        const up = path.dirname(targetDir);
        if (up === targetDir) break;
        targetDir = up;
      }
      if (fs.existsSync(targetDir) && !fs.statSync(targetDir).isDirectory()) {
        targetDir = path.dirname(targetDir);
      }
      const dirents = fs.readdirSync(targetDir, { withFileTypes: true });
      const entries = dirents
        .filter((d) => !d.name.startsWith(".") || d.name === ".agenticWorkflows")
        .map((d) => ({
          name: d.name,
          path: path.join(targetDir, d.name),
          type: d.isDirectory() ? ("dir" as const) : ("file" as const),
        }))
        .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
      const parent = path.dirname(targetDir);
      return {
        path: targetDir,
        parent: parent !== targetDir ? parent : null,
        home,
        cwd,
        entries,
      };
    } catch (err) {
      return {
        path: targetDir,
        parent: null,
        home,
        cwd,
        entries: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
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

  server.handle(workflowInstallRpc, async (input, ctx) => {
    try {
      const rawCwd = await resolveWorkspaceCwd(ctx.paseo, {
        workspaceId: input.workspaceId,
        cwd: input.cwd,
      });
      let targetDir = rawCwd;
      const base = path.basename(targetDir);
      if (base === ".agenticWorkflows" || base === "local-workflows") {
        targetDir = path.dirname(targetDir);
      }
      const rawRt = String(input.runtimeId || "claude-code").toLowerCase();
      const runtimeId = rawRt.includes("kiro")
        ? "kiro"
        : rawRt.includes("codex")
          ? "codex"
          : rawRt.includes("opencode")
            ? "opencode"
            : rawRt.includes("gemini") || rawRt.includes("antigravity") || rawRt === "agy"
              ? "antigravity"
              : rawRt.includes("hermes")
                ? "hermes"
                : "claude-code";

      const doc = input.doc;
      const yamlText = (input.yaml && input.yaml.trim() ? input.yaml : stringifyYaml(doc)).trimEnd() + "\n";
      const wfId = String(doc.metadata?.id || "workflow").replace(/[^a-zA-Z0-9_-]/g, "-");
      const wfName = doc.metadata?.name || wfId;
      const workflowRel = `.agenticWorkflows/${wfId}.yaml`;
      const wfVars = getWorkflowVariables(doc);
      const wfVarOpts = normalizeVariableOptions(doc.workspace?.variableOptions);
      const varSummary = wfVars
        .map((v) => `\`{${v}}\`${wfVarOpts[v]?.length ? ` (options: ${wfVarOpts[v].join(", ")})` : ""}`)
        .join(", ");

      const filesWritten: string[] = [];
      const writeTargetFile = (relPath: string, content: string) => {
        const dest = path.join(targetDir, relPath);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, content, "utf8");
        filesWritten.push(relPath);
      };

      // 1. Source-of-truth workflow YAML
      writeTargetFile(workflowRel, yamlText);

      // 2. Full workflow command (except hermes which uses SKILL.md)
      const fullCmd = getStepChatCommand(wfId, "", runtimeId);
      if (runtimeId !== "hermes") {
        const fullMd = [
          "---",
          `description: ${JSON.stringify(`Run the full "${wfName}" AgenticWorkflow (${workflowRel}).`)}`,
          "---",
          "",
          `# Run Workflow: ${wfName} (\`${wfId}\`)`,
          "",
          `Read \`${workflowRel}\` in full and execute it strictly using the \`agenticworkflow-runner\` rules.`,
          "",
          "- If `$ARGUMENTS` contains `step=<id>` (or a single step ID), run ONLY that step and stop.",
          "- If `$ARGUMENTS` contains `from=<id>`, start from step `<id>` and continue to `END`.",
          "- Parse any `key=value` variable pairs from `$ARGUMENTS`.",
          ...(wfVars.length > 0 ? [`- Workspace variables: ${varSummary}. Ask the user for any missing values before starting.`] : []),
          "",
          "## Steps",
          ...doc.steps.map((s) => {
            const c = getStepChatCommand(wfId, s.id, runtimeId);
            return `- \`${s.id}\` (${s.name || s.id}) — single-step command: \`${c.command}\``;
          }),
          "",
        ].join("\n");
        writeTargetFile(fullCmd.filePath, fullMd);
      }

      // 3. Per-step single-step chat command files
      for (const s of doc.steps) {
        const c = getStepChatCommand(wfId, s.id, runtimeId);
        const stepMd = [
          "---",
          `description: ${JSON.stringify(`Run ONLY step "${s.name || s.id}" (${s.id}) from ${wfName} (${wfId}).`)}`,
          "---",
          "",
          `# Run Single Step: ${s.name || s.id} (\`${s.id}\`)`,
          "",
          `Execute **ONLY** step \`${s.id}\` from \`${workflowRel}\` (workflow: **${wfName}**).`,
          "",
          "## Single-Step Rules",
          `1. Load \`${workflowRel}\` and locate step \`${s.id}\`.`,
          "2. If the user passed arguments (`$ARGUMENTS`), parse any `key=value` variable overrides from them.",
          wfVars.length > 0
            ? `3. Resolve required workspace variables before running: ${varSummary}. Ask the user for any missing variable value.`
            : "3. No dynamic workspace variables are required for this workflow.",
          ...(s.assignee ? [`4. Step assignee: \`${s.assignee}\`.`] : []),
          "5. Reuse any upstream input files already on disk. If a required input file is missing, report the missing path and ask before fabricating it.",
          "6. Execute this step, produce its outputs, and run ALL declared `verification` gates (`deterministic`, `judge`, `human`).",
          "7. **STOP after this step finishes.** Report pass/fail, produced outputs, and the next `on_pass` / `on_fail` transition target — do **NOT** automatically continue to downstream steps unless the user explicitly asks to run from this step onwards.",
          "",
          ...(s.instructions ? ["## Instructions", "", s.instructions, ""] : []),
        ].join("\n");
        writeTargetFile(c.filePath, stepMd);
      }

      return { ok: true, runtimeId, targetDir, filesWritten };
    } catch (err) {
      return {
        ok: false,
        runtimeId: input.runtimeId || "claude-code",
        targetDir: "",
        filesWritten: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  // Non-async handler returning void keeps the subscription open until ctx.signal aborts.
  server.handle(workflowEventsSub, (input, ctx) => {
    runner.subscribe(input.workspaceKey, (snapshot) => ctx.push(snapshot), ctx.signal);
  });

  return async () => {
    await runner.dispose();
  };
}
