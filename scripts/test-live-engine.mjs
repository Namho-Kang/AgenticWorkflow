#!/usr/bin/env node
/**
 * Zero-dependency test suite for core/live-engine.js
 *
 * Run:
 *   node scripts/test-live-engine.mjs
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseYaml } from "./install-workflow.mjs";
import { syncCore } from "./sync-core.mjs";
import { scanAllRuntimeAgents } from "./detect-env.mjs";
import { listMatches as runnerListMatches } from "./workflow-runner.mjs";
import {
  buildBuilderRenderTree,
  BRANCH_TONES,
  compileWorkflowToA2UI,
  compileWorkflowToOpenUI,
  buildRuntimeInstallSummary,
  normalizeAssignees,
  getWorkflowAssignees,
  getStepAssigneeOptions,
  formatStepAssigneeBadge,
  validateBuilderDoc,
  compileWorkflowToA2UIEnvelopes,
  compileWorkflowToOpenUILang,
  compileOpenUILibrarySpec,
  generateInstallPlan,
  mergeMarkedSection,
  normalizeRuntimeId,
  getStepExecutorProvider,
  resolveStepRuntimeProfile,
  formatStepProviderBadge,
} from "../core/builder-core.js";
import { RUNTIME_PROFILES } from "../core/spec-meta.js";
import {
  buildFlowLayout,
  computeWorkflowStepRanks,
  computeDagLayers,
  CARD_W,
  CARD_H,
} from "../core/flow-layout.js";
import {
  substituteVars,
  joinPath,
  resolveArtifactPath,
  buildStepPrompt,
  evaluateCondition,
  loadStepOutputsContext,
  selectPassEdge,
  selectFailEdge,
  resolveEscalatedExecutor,
  resolveInjectPayload,
  parseForEachItems,
  runWithConcurrencyAndDeps,
  buildJudgePrompt,
  parseJudgeVerdict,
  checkStepArtifacts,
  matchesCron,
  collectDownstreamSteps,
  executeWorkflowGraph,
  DRY_RUN_MIN_STEP_MS,
  DRY_RUN_MIN_SUBSTEP_MS,
  RUNNING_BORDER_ANIM,
  CANVAS_ZOOM_BOUNDS,
  waitMinimumDuration,
  stepCardRunActionMeta,
  buildRerunSeedState,
  formatMinuteBucket,
  globToRegExp,
  parseGitLogCommits,
  resolveSubworkflowCandidates,
  buildProviderInvocation,
  normalizeCheckpoint,
  createCheckpointPayload,
  DEFAULT_SHELL_GATE_TIMEOUT_MS,
  DEFAULT_STEP_TIMEOUT_SEC,
  MAX_TOTAL_EXECUTIONS,
  resolveStepProviderId,
} from "../core/live-engine.js";
import {
  dedupeStringList,
  parseKiroListModelsOutput,
  parseFrontmatter,
  parseAgentFileMeta,
  cleanWorkspaceVarName,
  parseWorkspaceListFile,
} from "../core/env-parsers.js";
import {
  getHerdrPalette,
  getFlowToneColors,
  getFlowPillStyles,
  getStepStatusStyle,
} from "../core/herdr-shared-ui.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function makeMemoryFs(files) {
  const map = new Map(Object.entries(files));
  return async (absPath) => (map.has(absPath) ? map.get(absPath) : null);
}

// ---------------------------------------------------------------------------
// 0. Environment & GPUI purity invariants
// ---------------------------------------------------------------------------

test("live-engine.js has ZERO imports and ZERO 'transparent' strings", () => {
  const src = fs.readFileSync(
    path.join(ROOT, "herdr-mods/agenticworkflow-canvas/live-engine.js"),
    "utf8"
  );
  assert.equal(/^\s*import\s+/m.test(src), false, "live-engine.js must have zero import statements");
  assert.equal(/node:[a-z]+/i.test(src), false, "live-engine.js must not reference node:* built-ins");
  assert.equal(/["']transparent["']/i.test(src), false, "live-engine.js must not contain 'transparent'");
});

// ---------------------------------------------------------------------------
// 1. substituteVars
// ---------------------------------------------------------------------------

test("substituteVars replaces {var} and nested ${{ ... }} expressions", () => {
  const extraCtx = {
    workspace: { artifactRoot: ".wf/artifacts/${{ run.id }}" },
    run: { id: "run-2026" },
    trigger: { payload: { requirement: "Add OAuth2 login", repo: "acme/app" } },
    steps: {
      design: { outputs: { design_doc: ".wf/artifacts/run-2026/design.md" } },
    },
  };

  assert.equal(
    substituteVars("Feature_Ticket_{ticket_id}.md", { ticket_id: "PROJ-42" }),
    "Feature_Ticket_PROJ-42.md"
  );
  assert.equal(
    substituteVars("${{ workspace.artifactRoot }}/design.md", {}, extraCtx),
    ".wf/artifacts/run-2026/design.md"
  );
  assert.equal(
    substituteVars(
      "Req: ${{ trigger.payload.requirement }} for {env} (${{ steps.design.outputs.design_doc }})",
      { env: "prod" },
      extraCtx
    ),
    "Req: Add OAuth2 login for prod (.wf/artifacts/run-2026/design.md)"
  );
  // Unresolved placeholders stay intact without corruption
  assert.equal(
    substituteVars("{unknown_var} and ${{ missing.expr }}", { other: "1" }, {}),
    "{unknown_var} and ${{ missing.expr }}"
  );
});

// ---------------------------------------------------------------------------
// 2. joinPath
// ---------------------------------------------------------------------------

test("joinPath handles POSIX joins, absolute overrides, ./, .., and trailing slashes", () => {
  assert.equal(joinPath("/repo", "design.md"), "/repo/design.md");
  assert.equal(joinPath("/repo/", "./docs/design.md"), "/repo/docs/design.md");
  assert.equal(joinPath("/repo/sub", "../design.md"), "/repo/design.md");
  assert.equal(joinPath("/repo", "/abs/path.md"), "/abs/path.md");
  assert.equal(joinPath(".", "./a/b.md"), "a/b.md");
  assert.equal(joinPath("/repo/", ""), "/repo");
  assert.equal(joinPath("/", "a"), "/a");
  assert.equal(joinPath("/", ""), "/");
});

// ---------------------------------------------------------------------------
// 3. resolveArtifactPath
// ---------------------------------------------------------------------------

test("resolveArtifactPath supports string, path, dir+name, and name-only without dropping name", () => {
  const vars = { ticket_id: "77" };
  const extraCtx = {
    workspace: { artifactRoot: ".wf/artifacts/${{ run.id }}" },
    run: { id: "r9" },
  };

  // String artifact
  assert.equal(resolveArtifactPath("notes/{ticket_id}.md", "/repo", vars), "/repo/notes/77.md");

  // Explicit path wins over name/dir
  assert.equal(
    resolveArtifactPath(
      { name: "design_doc.md", path: "${{ workspace.artifactRoot }}/design.md" },
      "/repo",
      vars,
      extraCtx
    ),
    "/repo/.wf/artifacts/r9/design.md"
  );

  // Relative dir + name (no path) -> never drops name!
  assert.equal(
    resolveArtifactPath({ name: "Feature_{ticket_id}.md", dir: "docs/tickets" }, "/repo", vars),
    "/repo/docs/tickets/Feature_77.md"
  );

  // Absolute dir + name (no path)
  assert.equal(
    resolveArtifactPath({ name: "Spec_{ticket_id}.md", dir: "/shared/specs" }, "/repo", vars),
    "/shared/specs/Spec_77.md"
  );

  // Name only (no path, no dir) -> joins cwd + name
  assert.equal(
    resolveArtifactPath({ name: "requirement.md" }, "/repo", vars),
    "/repo/requirement.md"
  );
});

// ---------------------------------------------------------------------------
// 4. buildStepPrompt
// ---------------------------------------------------------------------------

test("buildStepPrompt includes header, forEachItem, retry context, custom_instructions, retry_instruction, inputs/outputs, verification", () => {
  const doc = {
    metadata: { id: "wf-1", name: "Feature Delivery" },
    workspace: { artifactRoot: ".wf/artifacts/${{ run.id }}" },
  };
  const step = {
    id: "implement",
    name: "Implement Feature",
    instructions: "Implement ticket {ticket_id} cleanly.",
    custom_instructions: "Follow strict TypeScript rules for {ticket_id}.",
    retry_instruction: "Focus strictly on fixing the failing tests for {ticket_id}.",
    inputs: [
      { name: "Spec_{ticket_id}.md", dir: "docs", required: true },
      { name: "hints.md", required: false },
    ],
    outputs: [
      { name: "Plan_{ticket_id}.md", dir: "docs", mode: "update" },
      { name: "patch.diff", path: "${{ workspace.artifactRoot }}/changes.patch" },
    ],
    verification: [
      { id: "test_cmd", type: "deterministic", command: "npm test -- {ticket_id}", expectExitCode: 0 },
      { id: "lint_warn", type: "deterministic", command: "npm run lint-check", expectExitCode: 2 },
      { id: "ai_review", type: "judge", rule: "outputs.review.status == 'PASS'", rubric: "Zero regressions" },
    ],
  };

  const prompt = buildStepPrompt(step, doc, { ticket_id: "T-12" }, {
    cwd: "/work",
    extraCtx: { run: { id: "r5" } },
    forEachItem: { index: 1, total: 3, id: "uc-2", label: "UC-2: Billing", raw: "Handle Stripe webhook" },
    retryContext: {
      attempt: 2,
      max: 3,
      fromStep: "review",
      reason: "Missing edge-case test",
      humanComment: "Add null check on payload",
    },
    injectedFiles: [
      { slot: "review_doc.md", path: "/work/.wf/artifacts/r5/review.md", snippet: "status: FAIL\nMissing test." },
    ],
  });

  assert.match(prompt, /\[AgenticWorkflow: Feature Delivery \| Step: Implement Feature \(implement\)\]/);
  assert.match(prompt, /\[Item 2\/3: UC-2: Billing\]/);
  assert.match(prompt, /Handle Stripe webhook/);
  assert.match(prompt, /Retry Attempt 2\/3 \(triggered from review\)/);
  assert.match(prompt, /Failure detail: Missing edge-case test/);
  assert.match(prompt, /Reviewer comment: Add null check on payload/);
  assert.match(prompt, /review_doc\.md \(\/work\/\.wf\/artifacts\/r5\/review\.md\)/);
  assert.match(prompt, /status: FAIL/);
  assert.match(prompt, /Implement ticket T-12 cleanly\./);
  assert.match(prompt, /Follow strict TypeScript rules for T-12\./);
  assert.match(prompt, /\/work\/docs\/Spec_T-12\.md \(required\)/);
  assert.match(prompt, /\/work\/hints\.md \(optional — read if present, skip if missing\)/);
  assert.match(prompt, /\/work\/docs\/Plan_T-12\.md \(mode: update/);
  assert.match(prompt, /\/work\/\.wf\/artifacts\/r5\/changes\.patch/);
  assert.match(prompt, /npm test -- T-12 \(expectExitCode: 0\)/);
  assert.match(prompt, /npm run lint-check \(expectExitCode: 2\)/);
  assert.match(prompt, /rule: outputs\.review\.status == 'PASS'/);
  assert.match(prompt, /rubric: Zero regressions/);
  assert.match(prompt, /Retry Instruction:\nFocus strictly on fixing the failing tests for T-12\./);

  // Without retryContext, retry_instruction should NOT appear
  const freshPrompt = buildStepPrompt(step, doc, { ticket_id: "T-12" }, { cwd: "/work" });
  assert.equal(freshPrompt.includes("Focus strictly on fixing"), false);
});

// ---------------------------------------------------------------------------
// 5. evaluateCondition
// ---------------------------------------------------------------------------

test("evaluateCondition evaluates operators, precedence, Map/Object outputs, and markdown text fields", async () => {
  const ctx = {
    outputs: new Map([
      ["design_meta.json", { code_impact: "none", score: 92, tags: ["api", "security"], risky: false }],
      ["review_doc.md", "# Code Review\n**Status**: PASS\n- Issues: 0\nLGTM overall."],
    ]),
    steps: {
      tester: { outputs: { "test_report.json": { root_cause: "implementation_bug", passed: 10 } } },
    },
    verification: {
      build_check: { exitCode: 0, outcome: "pass", stderr: "" },
      test_suite: { exitCode: 1, outcome: "fail", stderr: "TypeError: x is undefined" },
    },
    vars: { env: "staging", retries: 2 },
    decision: { input: { code_impact: "required" } },
  };

  assert.equal(await evaluateCondition("outputs.design_meta.code_impact == 'none'", ctx), true);
  assert.equal(await evaluateCondition("outputs.design_meta.code_impact != 'required'", ctx), true);
  assert.equal(await evaluateCondition("outputs.design_meta.score >= 90 && !outputs.design_meta.risky", ctx), true);
  assert.equal(await evaluateCondition("outputs.design_meta.score < 50 || vars.env == 'staging'", ctx), true);
  assert.equal(await evaluateCondition("(outputs.design_meta.score > 95) || (vars.retries === 2 && vars.retries !== '2')", ctx), true);
  assert.equal(await evaluateCondition("outputs.design_meta.tags contains 'security'", ctx), true);
  assert.equal(await evaluateCondition("outputs.design_meta.code_impact in ['none', 'docs']", ctx), true);
  assert.equal(await evaluateCondition("!(outputs.design_meta.code_impact in ['required', 'breaking'])", ctx), true);
  assert.equal(await evaluateCondition("outputs.review_doc.status == 'PASS'", ctx), true);
  assert.equal(await evaluateCondition("outputs.review_doc contains 'LGTM'", ctx), true);
  assert.equal(await evaluateCondition("steps.tester.outputs.test_report.root_cause == 'implementation_bug'", ctx), true);
  assert.equal(await evaluateCondition("verification.test_suite.exitCode == 1 && verification.test_suite.stderr contains 'TypeError'", ctx), true);
  assert.equal(await evaluateCondition("outputs.missing_file.field == null", ctx), true);
  assert.equal(await evaluateCondition("outputs.missing_file.field === null", ctx), false);

  // Natural language judge rubric is not a valid expression -> returns null (inconclusive)
  assert.equal(await evaluateCondition("All design requirements implemented cleanly with zero regressions", ctx), null);
});

// ---------------------------------------------------------------------------
// 6. loadStepOutputsContext
// ---------------------------------------------------------------------------

test("loadStepOutputsContext loads JSON & Markdown outputs and tracks missingRequired", async () => {
  const step = {
    id: "design",
    outputs: [
      { name: "design_meta.json", path: ".wf/artifacts/r1/design_meta.json" },
      { name: "review_doc.md", path: ".wf/artifacts/r1/review.md" },
      { name: "missing_report.json", path: ".wf/artifacts/r1/missing.json" },
    ],
  };
  const readFile = makeMemoryFs({
    "/repo/.wf/artifacts/r1/design_meta.json": JSON.stringify({ code_impact: "none", components: 2 }),
    "/repo/.wf/artifacts/r1/review.md": "# Peer Review\nStatus: PASS\nSummary: Clean architecture.\n",
  });

  const loaded = await loadStepOutputsContext(step, "/repo", {}, readFile);
  assert.equal(loaded.byStem.design_meta.code_impact, "none");
  assert.equal(loaded.byName["design_meta.json"].components, 2);
  assert.equal(loaded.byStem.review_doc.status, "PASS");
  assert.match(String(loaded.byStem.review_doc), /Clean architecture/);
  assert.equal(loaded.missingRequired.length, 1);
  assert.equal(loaded.missingRequired[0].name, "missing_report.json");

  // Works directly inside evaluateCondition
  assert.equal(
    await evaluateCondition("outputs.design_meta.code_impact == 'none' && outputs.review_doc.status == 'PASS'", {
      outputs: loaded,
    }),
    true
  );
});

// ---------------------------------------------------------------------------
// 7 & 8. selectPassEdge & selectFailEdge (against real examples/workflow.yaml!)
// ---------------------------------------------------------------------------

test("selectPassEdge & selectFailEdge route examples/workflow.yaml accurately", async () => {
  const yamlText = fs.readFileSync(path.join(ROOT, "examples/workflow.yaml"), "utf8");
  const doc = parseYaml(yamlText);
  const designStep = doc.steps.find((s) => s.id === "design");
  const reviewStep = doc.steps.find((s) => s.id === "review");
  const testerStep = doc.steps.find((s) => s.id === "tester");

  // design on_pass: code_impact == 'none' -> tester
  const passNone = await selectPassEdge(designStep, {
    outputs: { design_meta: { code_impact: "none" } },
  });
  assert.equal(passNone.edge?.goto, "tester");
  assert.equal(passNone.matchedBy, "when");

  // design on_pass: code_impact == 'required' -> default -> implement
  const passReq = await selectPassEdge(designStep, {
    outputs: { design_meta: { code_impact: "required" } },
  });
  assert.equal(passReq.edge?.goto, "implement");
  assert.equal(passReq.matchedBy, "default");

  // review on_fail: single unconditional edge -> implement
  const reviewFail = await selectFailEdge(reviewStep, {});
  assert.equal(reviewFail.edge?.goto, "implement");
  assert.equal(reviewFail.matchedBy, "unconditional");

  // tester on_fail: root_cause == 'implementation_bug' -> implement
  const testerImplBug = await selectFailEdge(testerStep, {
    outputs: { "test_report.json": { root_cause: "implementation_bug" } },
  });
  assert.equal(testerImplBug.edge?.goto, "implement");
  assert.equal(testerImplBug.edge?.id, "test_impl_bug_loop");
  assert.equal(testerImplBug.matchedBy, "when");

  // tester on_fail: root_cause == 'design_flaw' -> design
  const testerDesignFlaw = await selectFailEdge(testerStep, {
    outputs: { test_report: { root_cause: "design_flaw" } },
  });
  assert.equal(testerDesignFlaw.edge?.goto, "design");
  assert.equal(testerDesignFlaw.edge?.id, "test_design_flaw_loop");
  assert.equal(testerDesignFlaw.matchedBy, "when");

  // tester on_fail: unmatched root_cause -> null
  const testerUnknown = await selectFailEdge(testerStep, {
    outputs: { test_report: { root_cause: "infra_outage" } },
  });
  assert.equal(testerUnknown.edge, null);
  assert.equal(testerUnknown.matchedBy, "none");

  // parallel fork on_pass
  const forkStep = {
    id: "plan",
    transitions: {
      on_pass: [
        { when: "vars.fast == true", goto: "quick" },
        { default: true, parallel: ["backend", "frontend"] },
      ],
    },
  };
  const forkRes = await selectPassEdge(forkStep, { vars: { fast: false } });
  assert.deepEqual(forkRes.edge?.parallel, ["backend", "frontend"]);
  assert.equal(forkRes.matchedBy, "default");
});

// ---------------------------------------------------------------------------
// 9. resolveEscalatedExecutor
// ---------------------------------------------------------------------------

test("resolveEscalatedExecutor bumps effort on '+1', clamps at max, overrides model without mutating step", () => {
  const step = { id: "impl", executor: { agent: "coder", model: "claude-sonnet", effort: "medium" } };
  const claudeProfile = { efforts: ["low", "medium", "high", "xhigh", "max"] };

  const bumped = resolveEscalatedExecutor(step, { escalate: { effort: "+1" } }, claudeProfile);
  assert.equal(bumped.effort, "high");
  assert.equal(bumped.model, "claude-sonnet");
  assert.equal(step.executor.effort, "medium", "must not mutate original step.executor");

  // Default effort scale when runtimeProfile is empty
  const bumpedDefault = resolveEscalatedExecutor(
    { executor: { effort: "high" } },
    { escalate: { effort: "+1", model: "claude-opus" } }
  );
  assert.equal(bumpedDefault.effort, "xhigh");
  assert.equal(bumpedDefault.model, "claude-opus");

  // Clamp at top of scale
  const clamped = resolveEscalatedExecutor(
    { executor: { effort: "max" } },
    { escalate: { effort: "+1" } },
    claudeProfile
  );
  assert.equal(clamped.effort, "max");

  // Explicit effort value
  const explicit = resolveEscalatedExecutor(
    step,
    { escalate: { effort: "ultracode", model: "opus" } },
    claudeProfile
  );
  assert.equal(explicit.effort, "ultracode");
  assert.equal(explicit.model, "opus");
});

// ---------------------------------------------------------------------------
// 10. resolveInjectPayload
// ---------------------------------------------------------------------------

test("resolveInjectPayload resolves outputs.*, verification.*.stderr, and verification.*.input.comment", async () => {
  const step = {
    id: "review",
    outputs: [{ name: "review_doc.md", path: ".wf/artifacts/r1/review.md" }],
  };
  const failEdge = {
    goto: "implement",
    inject: {
      "review_doc.md": "outputs.review_doc.md",
      "build_error.log": "verification.build_check.stderr",
      "human_feedback.md": "verification.design_approval.input.comment",
    },
  };
  const readFile = makeMemoryFs({
    "/repo/.wf/artifacts/r1/review.md": "Status: FAIL\nSQL injection risk in query builder.",
  });

  const payload = await resolveInjectPayload(failEdge, {
    step,
    cwd: "/repo",
    readFile,
    verificationResults: {
      build_check: { exitCode: 1, stderr: "Error: Cannot find module './auth.js'" },
      design_approval: { outcome: "fail", input: {} },
    },
    humanComment: "Please decouple auth from billing.",
  });

  assert.equal(payload.injectedFiles.length, 3);
  assert.equal(payload.lines.length, 3);

  const reviewInj = payload.injectedFiles.find((f) => f.slot === "review_doc.md");
  assert.equal(reviewInj.path, "/repo/.wf/artifacts/r1/review.md");
  assert.match(reviewInj.snippet, /SQL injection risk/);

  const buildInj = payload.injectedFiles.find((f) => f.slot === "build_error.log");
  assert.equal(buildInj.path, null);
  assert.match(buildInj.snippet, /Cannot find module/);

  const humanInj = payload.injectedFiles.find((f) => f.slot === "human_feedback.md");
  assert.equal(humanInj.snippet, "Please decouple auth from billing.");
});

// ---------------------------------------------------------------------------
// 11. parseForEachItems (JSON array, JSON object + item_key, Markdown headings & bullets)
// ---------------------------------------------------------------------------

test("parseForEachItems parses JSON array, JSON object + dependency_field, and Markdown sections", async () => {
  const doc = {
    steps: [
      {
        id: "plan",
        outputs: [
          { name: "use_cases.md", dir: "docs" },
          { name: "tasks.json", dir: "docs" },
          { name: "flat.json", dir: "docs" },
        ],
      },
    ],
  };

  const mdContent = [
    "# Feature Plan",
    "",
    "## Overview",
    "High level notes.",
    "",
    "## Use Cases",
    "",
    "#### UC-1: User Auth",
    "Build OAuth2 login endpoint.",
    "",
    "#### UC-2: Token Refresh",
    "- depends_on: UC-1",
    "Add rotating refresh tokens.",
    "",
    "#### UC-3: Billing Sync",
    "- depends_on: [UC-1, UC-2]",
    "Sync customer billing portal.",
    "",
    "## Risks",
    "- Some risk",
  ].join("\n");

  const jsonObjContent = JSON.stringify({
    tasks: [
      { id: "db", title: "Setup DB", requires: [] },
      { id: "api", title: "Build API", requires: ["db"] },
      { id: "ui", title: "Build UI", requires: ["api"] },
    ],
  });

  const jsonArrContent = JSON.stringify(["mod-a", "mod-b"]);

  const mdBullets = [
    "## Modules",
    "- core: Shared utilities",
    "- cli: Command line tool (depends_on: core)",
  ].join("\n");

  const readFile = makeMemoryFs({
    "/repo/docs/use_cases.md": mdContent,
    "/repo/docs/tasks.json": jsonObjContent,
    "/repo/docs/flat.json": jsonArrContent,
    "/repo/modules.md": mdBullets,
  });

  // 1. Markdown sub-headings with item_key + dependency_field
  const mdItems = await parseForEachItems(
    {
      id: "impl",
      execution: {
        mode: "for_each",
        items: "steps.plan.outputs.use_cases.md",
        item_key: "use_cases",
        dependency_field: "depends_on",
      },
    },
    doc,
    "/repo",
    {},
    readFile
  );
  assert.equal(mdItems.length, 3);
  assert.equal(mdItems[0].id, "UC-1");
  assert.deepEqual(mdItems[0].dependsOn, []);
  assert.equal(mdItems[1].id, "UC-2");
  assert.deepEqual(mdItems[1].dependsOn, ["UC-1"]);
  assert.equal(mdItems[2].id, "UC-3");
  assert.deepEqual(mdItems[2].dependsOn, ["UC-1", "UC-2"]);

  // 2. JSON object with item_key & custom dependency_field
  const jsonObjItems = await parseForEachItems(
    {
      id: "impl",
      execution: {
        mode: "for_each",
        items: "steps.plan.outputs.tasks",
        item_key: "tasks",
        dependency_field: "requires",
      },
    },
    doc,
    "/repo",
    {},
    readFile
  );
  assert.equal(jsonObjItems.length, 3);
  assert.equal(jsonObjItems[1].id, "api");
  assert.equal(jsonObjItems[1].label, "Build API");
  assert.deepEqual(jsonObjItems[1].dependsOn, ["db"]);
  assert.deepEqual(jsonObjItems[2].dependsOn, ["api"]);

  // 3. JSON top-level array
  const jsonArrItems = await parseForEachItems(
    { id: "impl", execution: { mode: "for_each", items: "steps.plan.outputs.flat.json" } },
    doc,
    "/repo",
    {},
    readFile
  );
  assert.deepEqual(
    jsonArrItems.map((x) => x.id),
    ["mod-a", "mod-b"]
  );

  // 4. Direct Markdown path with bullet items
  const bulletItems = await parseForEachItems(
    {
      id: "impl",
      execution: { mode: "for_each", items: "modules.md", item_key: "Modules", dependency_field: "depends_on" },
    },
    doc,
    "/repo",
    {},
    readFile
  );
  assert.equal(bulletItems.length, 2);
  assert.equal(bulletItems[0].id, "core");
  assert.equal(bulletItems[1].id, "cli");
  assert.deepEqual(bulletItems[1].dependsOn, ["core"]);
});

// ---------------------------------------------------------------------------
// 12. runWithConcurrencyAndDeps
// ---------------------------------------------------------------------------

test("runWithConcurrencyAndDeps enforces dependency order, maxConcurrency, failure propagation, and cycle safety", async () => {
  const items = [
    { id: "A", label: "A", dependsOn: [] },
    { id: "B", label: "B", dependsOn: [] },
    { id: "C", label: "C", dependsOn: [] },
    { id: "D", label: "D", dependsOn: ["A", "B"] },
    { id: "E", label: "E", dependsOn: ["D"] },
  ];

  let active = 0;
  let peak = 0;
  const finishOrder = [];
  const startTimes = {};
  const finishTimes = {};
  let tick = 0;

  const res = await runWithConcurrencyAndDeps(items, {
    maxConcurrency: 2,
    runItem: async (item) => {
      active += 1;
      peak = Math.max(peak, active);
      startTimes[item.id] = ++tick;
      await new Promise((r) => setTimeout(r, 15));
      finishTimes[item.id] = ++tick;
      finishOrder.push(item.id);
      active -= 1;
      return { ok: true, id: item.id };
    },
  });

  assert.equal(res.allPassed, true);
  assert.equal(res.failedItems.length, 0);
  assert.equal(res.results.length, 5);
  assert.ok(peak <= 2, `peak concurrency ${peak} exceeded limit 2`);
  assert.ok(startTimes.D > finishTimes.A && startTimes.D > finishTimes.B, "D must start after A and B finish");
  assert.ok(startTimes.E > finishTimes.D, "E must start after D finishes");

  // Dependency failure propagation (independent item still passes)
  const failRun = await runWithConcurrencyAndDeps(
    [
      { id: "root", dependsOn: [] },
      { id: "child", dependsOn: ["root"] },
      { id: "indep", dependsOn: [] },
    ],
    {
      maxConcurrency: 2,
      runItem: async (item) => {
        if (item.id === "root") return { ok: false, reason: "boom" };
        return { ok: true };
      },
    }
  );
  assert.equal(failRun.allPassed, false);
  assert.equal(failRun.results[0].ok, false);
  assert.equal(failRun.results[1].ok, false);
  assert.equal(failRun.results[1].skipped, true);
  assert.equal(failRun.results[2].ok, true);
  assert.equal(failRun.failedItems.length, 2);

  // Cycle detection terminates cleanly instead of hanging
  const cycleRun = await runWithConcurrencyAndDeps(
    [
      { id: "X", dependsOn: ["Y"] },
      { id: "Y", dependsOn: ["X"] },
    ],
    {
      maxConcurrency: 2,
      runItem: async () => ({ ok: true }),
    }
  );
  assert.equal(cycleRun.allPassed, false);
  assert.equal(cycleRun.failedItems.length, 2);
});

// ---------------------------------------------------------------------------
// 13. buildJudgePrompt & parseJudgeVerdict
// ---------------------------------------------------------------------------

test("buildJudgePrompt & parseJudgeVerdict handle rubric, ANSI codes, and echoed prompt templates", () => {
  const gate = {
    id: "review_gate",
    type: "judge",
    rule: "outputs.review_doc.status == 'PASS'",
    rubric: "All requirements for {ticket_id} satisfied with zero regressions.",
  };
  const step = {
    id: "review",
    name: "Peer Review",
    outputs: [{ name: "review_doc.md", dir: "artifacts" }],
  };

  const prompt = buildJudgePrompt(gate, step, "/repo", { ticket_id: "T-9" }, "review_doc: looks solid");
  assert.match(prompt, /Gate: review_gate/);
  assert.match(prompt, /outputs\.review_doc\.status == 'PASS'/);
  assert.match(prompt, /All requirements for T-9 satisfied/);
  assert.match(prompt, /\/repo\/artifacts\/review_doc\.md/);
  assert.match(prompt, /VERDICT: PASS/);

  // Simulated terminal output containing the echoed prompt template BEFORE the real verdict + ANSI codes
  const terminalOutput = [
    prompt,
    "",
    "Reviewing /repo/artifacts/review_doc.md...",
    "\x1b[31m**VERDICT**: FAIL\x1b[0m",
    "REASON: Missing validation for empty input.",
  ].join("\n");

  const failVerdict = parseJudgeVerdict(terminalOutput);
  assert.equal(failVerdict.verdict, "FAIL");
  assert.equal(failVerdict.passed, false);
  assert.equal(failVerdict.reason, "Missing validation for empty input.");

  const passVerdict = parseJudgeVerdict("All checks look great.\nVERDICT: PASS\nREASON: Clean implementation.");
  assert.equal(passVerdict.verdict, "PASS");
  assert.equal(passVerdict.passed, true);
  assert.equal(passVerdict.reason, "Clean implementation.");

  const unknownVerdict = parseJudgeVerdict("Still thinking...");
  assert.equal(unknownVerdict.verdict, "UNKNOWN");
  assert.equal(unknownVerdict.passed, false);
});

// ---------------------------------------------------------------------------
// 14. checkStepArtifacts
// ---------------------------------------------------------------------------

test("checkStepArtifacts checks required/optional inputs, outputs, and wildcard listMatches", async () => {
  const step = {
    id: "implement",
    inputs: [
      { name: "design.md", dir: "docs", required: true },
      { name: "missing_req.md", required: true },
      { name: "optional_hint.md", required: false },
      { name: "Ticket_*.md", dir: "tickets", required: true },
    ],
    outputs: [
      { name: "patch.diff", path: ".wf/changes.patch" },
      { name: "summary.md", dir: "docs" },
    ],
  };

  const readFile = makeMemoryFs({
    "/repo/docs/design.md": "# Design",
    "/repo/.wf/changes.patch": "diff --git a/x b/x",
  });
  const listMatches = async (dir, pattern) =>
    dir === "/repo/tickets" && pattern === "Ticket_*.md" ? ["Ticket_1.md"] : [];

  const result = await checkStepArtifacts(step, "/repo", {}, readFile, { listMatches });
  assert.deepEqual(
    result.presentInputs.map((x) => x.name),
    ["design.md", "Ticket_*.md"]
  );
  assert.deepEqual(
    result.missingInputs.map((x) => x.name),
    ["missing_req.md"]
  );
  assert.deepEqual(
    result.presentOutputs.map((x) => x.name),
    ["patch.diff"]
  );
  assert.deepEqual(
    result.missingOutputs.map((x) => x.name),
    ["summary.md"]
  );
});

// ---------------------------------------------------------------------------
// Bonus: matchesCron
// ---------------------------------------------------------------------------

test("matchesCron evaluates 5-field expressions, ranges, steps, dow 0/7, and IANA timezone", () => {
  // 2026-06-14 is a Sunday (UTC 09:15)
  const sunUtc = new Date("2026-06-14T09:15:00Z");
  assert.equal(matchesCron("15 9 * * 0", sunUtc, "UTC"), true);
  assert.equal(matchesCron("15 9 * * 7", sunUtc, "UTC"), true);
  assert.equal(matchesCron("*/5 9-12 14 6 0,6", sunUtc, "UTC"), true);
  assert.equal(matchesCron("16 9 * * 0", sunUtc, "UTC"), false);
  // Asia/Seoul is UTC+9 -> 18:15 on Sunday
  assert.equal(matchesCron("15 18 * * 0", sunUtc, "Asia/Seoul"), true);
  assert.equal(matchesCron("invalid cron", sunUtc, "UTC"), false);
});

// ---------------------------------------------------------------------------
// 15. collectDownstreamSteps (parallel fork + join retry reset)
// ---------------------------------------------------------------------------

test("collectDownstreamSteps clears all downstream parallel + join steps on retry without following on_fail", () => {
  // Graph modeled after pcpb-feature-flow:
  // plan -> [design_proposal -> implement -> code_review, test_analysis -> test_implement -> test_review] -> test -> END
  const steps = [
    {
      id: "plan",
      transitions: {
        on_pass: [{ parallel: ["design_proposal", "test_analysis"] }],
      },
    },
    {
      id: "design_proposal",
      transitions: { on_pass: [{ goto: "implement" }] },
    },
    {
      id: "implement",
      transitions: { on_pass: [{ goto: "code_review" }] },
    },
    {
      id: "code_review",
      transitions: {
        on_pass: [{ goto: "test" }],
        on_fail: [{ goto: "implement" }],
      },
    },
    {
      id: "test_analysis",
      transitions: { on_pass: [{ goto: "test_implement" }] },
    },
    {
      id: "test_implement",
      transitions: { on_pass: [{ goto: "test_review" }] },
    },
    {
      id: "test_review",
      transitions: {
        on_pass: [{ goto: "test" }],
        on_fail: [{ goto: "test_implement" }],
      },
    },
    {
      id: "test",
      trigger: { type: "after_step", steps: ["code_review", "test_review"], join: "all" },
      transitions: {
        on_pass: [{ goto: "END" }],
        on_fail: [{ goto: "plan" }],
      },
    },
  ];

  // Retry back to `plan` must include plan + both parallel tracks + join node `test`, never `END`
  const fromPlan = collectDownstreamSteps(steps, "plan");
  assert.deepEqual(
    Array.from(fromPlan).sort(),
    [
      "code_review",
      "design_proposal",
      "implement",
      "plan",
      "test",
      "test_analysis",
      "test_implement",
      "test_review",
    ]
  );
  assert.equal(fromPlan.has("END"), false);

  // Simulate clearing completedSteps & startedSteps from attempt #1
  const completedSteps = new Set([
    "plan",
    "design_proposal",
    "implement",
    "code_review",
    "test_analysis",
    "test_implement",
    "test_review",
  ]);
  const startedSteps = new Set([...completedSteps, "test"]);
  for (const id of fromPlan) {
    completedSteps.delete(id);
    startedSteps.delete(id);
  }
  assert.equal(completedSteps.size, 0);
  assert.equal(startedSteps.size, 0);

  // Retry back to `implement` clears ONLY implement -> code_review -> test (must NOT follow test.on_fail -> plan)
  const fromImpl = collectDownstreamSteps(steps, "implement");
  assert.deepEqual(Array.from(fromImpl).sort(), ["code_review", "implement", "test"]);

  // Terminal startStepId yields empty Set
  assert.equal(collectDownstreamSteps(steps, "END").size, 0);

  // Cycle in on_pass terminates cleanly
  const cyclic = [
    { id: "a", transitions: { on_pass: [{ goto: "b" }] } },
    { id: "b", transitions: { on_pass: [{ goto: "a" }] } },
  ];
  assert.deepEqual(Array.from(collectDownstreamSteps(cyclic, "a")).sort(), ["a", "b"]);
});

// ---------------------------------------------------------------------------
// 16. parseForEachItems with steps.<id>.commits (extraCtx.steps & listCommits)
// ---------------------------------------------------------------------------

test("parseForEachItems supports steps.<id>.commits via extraCtx.steps and extraCtx.listCommits", async () => {
  const step = {
    id: "code_review",
    execution: {
      mode: "for_each",
      items: "steps.implement.commits",
      max_concurrency: 3,
    },
  };
  const doc = { steps: [{ id: "implement" }, step] };
  const readFile = makeMemoryFs({});

  // 1. Via extraCtx.steps.implement.commits (strings, tab-separated full SHA, and objects)
  const fromSteps = await parseForEachItems(step, doc, "/repo", {}, readFile, {
    steps: {
      implement: {
        commits: [
          "abc1234 feat: add oauth login",
          "deadbeef1234567890abcdef1234567890abcdef\tfix: handle null token",
          { sha: "0123456789abcdef", subject: "refactor: extract session store" },
          { sha: "fedcba9", message: "test: add auth specs\n\nDetailed body line" },
        ],
      },
    },
  });

  assert.equal(fromSteps.length, 4);
  assert.deepEqual(fromSteps[0], {
    id: "abc1234",
    label: "abc1234 feat: add oauth login",
    raw: { sha: "abc1234", subject: "feat: add oauth login" },
    dependsOn: [],
  });
  assert.deepEqual(fromSteps[1], {
    id: "deadbee",
    label: "deadbee fix: handle null token",
    raw: {
      sha: "deadbeef1234567890abcdef1234567890abcdef",
      subject: "fix: handle null token",
    },
    dependsOn: [],
  });
  assert.deepEqual(fromSteps[2], {
    id: "0123456",
    label: "0123456 refactor: extract session store",
    raw: { sha: "0123456789abcdef", subject: "refactor: extract session store" },
    dependsOn: [],
  });
  assert.deepEqual(fromSteps[3], {
    id: "fedcba9",
    label: "fedcba9 test: add auth specs",
    raw: { sha: "fedcba9", subject: "test: add auth specs" },
    dependsOn: [],
  });

  // 2. Via extraCtx.listCommits(producerId) callback when steps.<id>.commits is absent
  let seenProducer = null;
  const fromCallback = await parseForEachItems(step, doc, "/repo", {}, readFile, {
    listCommits: async (producerId) => {
      seenProducer = producerId;
      return [{ sha: "99aabbccdd", subject: "chore: wire callback commits" }];
    },
  });
  assert.equal(seenProducer, "implement");
  assert.equal(fromCallback.length, 1);
  assert.deepEqual(fromCallback[0], {
    id: "99aabbc",
    label: "99aabbc chore: wire callback commits",
    raw: { sha: "99aabbccdd", subject: "chore: wire callback commits" },
    dependsOn: [],
  });

  // 3. Direct "commits" and "git.commits" shorthand
  const directItems = await parseForEachItems(
    { id: "review", execution: { mode: "for_each", items: "git.commits" } },
    doc,
    "/repo",
    {},
    readFile,
    { git: { commits: ["cafe123 docs: update README"] } }
  );
  assert.equal(directItems.length, 1);
  assert.equal(directItems[0].id, "cafe123");
  assert.equal(directItems[0].label, "cafe123 docs: update README");
});

// ---------------------------------------------------------------------------
// 17. Wildcard Feature_Ticket_*.md matching in checkStepArtifacts, loadStepOutputsContext & workflow-runner
// ---------------------------------------------------------------------------

test("checkStepArtifacts & loadStepOutputsContext resolve Feature_Ticket_*.md via listMatches", async () => {
  const step = {
    id: "plan",
    inputs: [{ name: "Feature_Ticket_*.md", dir: "tickets", required: true }],
    outputs: [{ name: "Feature_Ticket_*.md", dir: "tickets" }],
  };

  const readFile = makeMemoryFs({
    "/repo/tickets/Feature_Ticket_PROJ-108.md": "# Feature Ticket\nStatus: PASS\nScope: Auth\n",
  });
  const listMatches = async (dir, pattern) =>
    dir === "/repo/tickets" && pattern === "Feature_Ticket_*.md"
      ? ["Feature_Ticket_PROJ-108.md"]
      : [];

  const artRes = await checkStepArtifacts(step, "/repo", {}, readFile, { listMatches });
  assert.deepEqual(
    artRes.presentInputs.map((x) => x.name),
    ["Feature_Ticket_*.md"]
  );
  assert.equal(artRes.missingInputs.length, 0);
  assert.deepEqual(
    artRes.presentOutputs.map((x) => x.name),
    ["Feature_Ticket_*.md"]
  );
  assert.equal(artRes.missingOutputs.length, 0);

  // loadStepOutputsContext also resolves wildcard outputs via extraCtx.listMatches
  const loaded = await loadStepOutputsContext(step, "/repo", {}, readFile, { listMatches });
  assert.equal(loaded.missingRequired.length, 0);
  assert.equal(loaded.byName["Feature_Ticket_*.md"].status, "PASS");
  assert.equal(loaded.byName["Feature_Ticket_PROJ-108.md"].scope, "Auth");

  // Also test scripts/workflow-runner.mjs real fs.readdirSync listMatches helper
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "awf-glob-test-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "Feature_Ticket_PROJ-42.md"), "# Ticket 42\nStatus: PASS\n");
    fs.writeFileSync(path.join(tmpDir, "Feature_Ticket_PROJ-99.md"), "# Ticket 99\n");
    fs.writeFileSync(path.join(tmpDir, "Other_Note.md"), "# Note\n");

    const matched = await runnerListMatches(tmpDir, "Feature_Ticket_*.md");
    assert.deepEqual(matched, [
      path.join(tmpDir, "Feature_Ticket_PROJ-42.md"),
      path.join(tmpDir, "Feature_Ticket_PROJ-99.md"),
    ]);

    const realRead = async (p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null);
    const fsArtifacts = await checkStepArtifacts(
      { id: "s", inputs: [{ name: "Feature_Ticket_*.md", required: true }], outputs: [] },
      tmpDir,
      {},
      realRead,
      { listMatches: runnerListMatches }
    );
    assert.equal(fsArtifacts.presentInputs.length, 1);
    assert.equal(fsArtifacts.missingInputs.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 18. executeWorkflowGraph — 10 Core Topology Tests + Ancestor Rollback & Resume
// ---------------------------------------------------------------------------

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

test("DAG Topology 1: Linear chain A -> B -> C -> END", async () => {
  const doc = {
    steps: [
      { id: "A", transitions: { on_pass: { goto: "B" } } },
      { id: "B", transitions: { on_pass: { goto: "C" } } },
      { id: "C", transitions: { on_pass: { goto: "END" } } },
    ],
  };

  const order = [];
  const res = await executeWorkflowGraph(doc, {
    runStep: async (step) => {
      order.push(step.id);
      return { outcome: "passed" };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.aborted, false);
  assert.equal(res.terminal, "END");
  assert.deepEqual(order, ["A", "B", "C"]);
  assert.deepEqual(res.completedSteps.sort(), ["A", "B", "C"]);
  assert.equal(res.stepRunCounts.get("A"), 1);
  assert.equal(res.stepRunCounts.get("B"), 1);
  assert.equal(res.stepRunCounts.get("C"), 1);
});

test("DAG Topology 2: Conditional bypass/skip (examples/workflow.yaml design -> tester skips implement -> review with zero deadlock)", async () => {
  const yamlText = fs.readFileSync(path.join(ROOT, "examples/workflow.yaml"), "utf8");
  const doc = parseYaml(yamlText);

  // Path A: code_impact == 'none' -> design bypasses implement & review straight to tester
  const bypassOrder = [];
  const joinReadyEvents = [];
  const bypassRes = await executeWorkflowGraph(doc, {
    runStep: async (step) => {
      bypassOrder.push(step.id);
      if (step.id === "design") {
        return {
          outcome: "passed",
          evalCtx: { outputs: { design_meta: { code_impact: "none" } } },
        };
      }
      return { outcome: "passed" };
    },
    onJoinReady: (joinStep, joinMode, arrivedParents) => {
      joinReadyEvents.push({ id: joinStep.id, joinMode, arrivedParents });
    },
  });

  assert.equal(bypassRes.ok, true);
  assert.equal(bypassRes.terminal, "END");
  assert.deepEqual(bypassOrder, ["design", "tester"]);
  assert.equal(joinReadyEvents.length, 1);
  assert.equal(joinReadyEvents[0].id, "tester");
  assert.deepEqual(joinReadyEvents[0].arrivedParents, ["design"]);

  // Path B: code_impact == 'required' -> design -> implement -> review -> tester (zero deadlock)
  const fullOrder = [];
  const fullRes = await executeWorkflowGraph(doc, {
    runStep: async (step) => {
      fullOrder.push(step.id);
      if (step.id === "design") {
        return {
          outcome: "passed",
          evalCtx: { outputs: { design_meta: { code_impact: "required" } } },
        };
      }
      return { outcome: "passed" };
    },
  });

  assert.equal(fullRes.ok, true);
  assert.equal(fullRes.terminal, "END");
  assert.deepEqual(fullOrder, ["design", "implement", "review", "tester"]);
});

test("DAG Topology 3: 2-way parallel fork + join: all (pcpb-feature-flow staggered async timings, test fires once after both)", async () => {
  const doc = {
    steps: [
      { id: "plan", transitions: { on_pass: { parallel: ["design_proposal", "test_analysis"] } } },
      { id: "design_proposal", transitions: { on_pass: { goto: "implement" } } },
      { id: "implement", transitions: { on_pass: { goto: "code_review" } } },
      { id: "code_review", transitions: { on_pass: { goto: "test" } } },
      { id: "test_analysis", transitions: { on_pass: { goto: "test_implement" } } },
      { id: "test_implement", transitions: { on_pass: { goto: "test_review" } } },
      { id: "test_review", transitions: { on_pass: { goto: "test" } } },
      {
        id: "test",
        trigger: { type: "after_step", from: ["code_review", "test_review"], join: "all" },
        transitions: { on_pass: { goto: "END" } },
      },
    ],
  };

  // Track 1 takes longer than Track 2
  const delays = {
    plan: 5,
    design_proposal: 20,
    implement: 25,
    code_review: 20,
    test_analysis: 5,
    test_implement: 10,
    test_review: 5,
    test: 5,
  };
  let tick = 0;
  const starts = {};
  const finishes = {};
  const counts = {};
  const forks = [];
  const joinWaits = [];
  const joinReadies = [];

  const res = await executeWorkflowGraph(doc, {
    runStep: async (step) => {
      counts[step.id] = (counts[step.id] || 0) + 1;
      starts[step.id] = ++tick;
      await delay(delays[step.id] || 5);
      finishes[step.id] = ++tick;
      return { outcome: "passed" };
    },
    onFork: (fromStep, targets) => forks.push({ from: fromStep.id, targets }),
    onJoinWait: (joinStep, waitingParents) => joinWaits.push({ id: joinStep.id, waitingParents }),
    onJoinReady: (joinStep, joinMode, arrivedParents) =>
      joinReadies.push({ id: joinStep.id, joinMode, arrivedParents }),
  });

  assert.equal(res.ok, true);
  assert.equal(res.terminal, "END");
  assert.equal(counts.test, 1, "test must run exactly once");
  assert.ok(starts.test > finishes.code_review, "test must start after code_review finishes");
  assert.ok(starts.test > finishes.test_review, "test must start after test_review finishes");
  assert.deepEqual(forks, [{ from: "plan", targets: ["design_proposal", "test_analysis"] }]);
  assert.equal(joinWaits.length, 1);
  assert.equal(joinWaits[0].id, "test");
  assert.deepEqual(joinWaits[0].waitingParents, ["code_review"]);
  assert.equal(joinReadies.length, 1);
  assert.equal(joinReadies[0].joinMode, "all");
  assert.deepEqual(joinReadies[0].arrivedParents.sort(), ["code_review", "test_review"]);
});

test("DAG Topology 4: 2-way parallel fork + join: any (faster branch fires join immediately; slower never double-fires)", async () => {
  const doc = {
    steps: [
      { id: "start", transitions: { on_pass: { parallel: ["fast", "slow"] } } },
      { id: "fast", transitions: { on_pass: { goto: "merge" } } },
      { id: "slow", transitions: { on_pass: { goto: "merge" } } },
      {
        id: "merge",
        trigger: { type: "after_step", from: ["fast", "slow"], join: "any" },
        transitions: { on_pass: { goto: "END" } },
      },
    ],
  };

  let tick = 0;
  const starts = {};
  const finishes = {};
  const counts = {};
  const joinReadies = [];

  const res = await executeWorkflowGraph(doc, {
    runStep: async (step) => {
      counts[step.id] = (counts[step.id] || 0) + 1;
      starts[step.id] = ++tick;
      await delay(step.id === "slow" ? 50 : 5);
      finishes[step.id] = ++tick;
      return { outcome: "passed" };
    },
    onJoinReady: (joinStep, joinMode, arrivedParents) =>
      joinReadies.push({ id: joinStep.id, joinMode, arrivedParents }),
  });

  assert.equal(res.ok, true);
  assert.equal(res.terminal, "END");
  assert.equal(counts.merge, 1, "join: any must fire merge exactly once");
  assert.ok(starts.merge > finishes.fast, "merge starts after fast finishes");
  assert.ok(starts.merge < finishes.slow, "merge starts BEFORE slow finishes");
  assert.equal(joinReadies.length, 1);
  assert.equal(joinReadies[0].joinMode, "any");
  assert.deepEqual(joinReadies[0].arrivedParents, ["fast"]);
});

test("DAG Topology 5: 3-way partial join (plan -> [A, B, C], A+B -> J1, J1+C -> J2)", async () => {
  const doc = {
    steps: [
      { id: "plan", transitions: { on_pass: { parallel: ["A", "B", "C"] } } },
      { id: "A", transitions: { on_pass: { goto: "J1" } } },
      { id: "B", transitions: { on_pass: { goto: "J1" } } },
      {
        id: "J1",
        trigger: { type: "after_step", from: ["A", "B"], join: "all" },
        transitions: { on_pass: { goto: "J2" } },
      },
      { id: "C", transitions: { on_pass: { goto: "J2" } } },
      {
        id: "J2",
        trigger: { type: "after_step", from: ["J1", "C"], join: "all" },
        transitions: { on_pass: { goto: "END" } },
      },
    ],
  };

  // Run 1: A & B finish fast, C is slow -> J1 MUST start BEFORE C finishes, J2 starts after both J1 & C
  const delays1 = { plan: 2, A: 8, B: 12, J1: 5, C: 55, J2: 5 };
  let tick1 = 0;
  const starts1 = {};
  const finishes1 = {};
  const counts1 = {};

  const res1 = await executeWorkflowGraph(doc, {
    runStep: async (step) => {
      counts1[step.id] = (counts1[step.id] || 0) + 1;
      starts1[step.id] = ++tick1;
      await delay(delays1[step.id]);
      finishes1[step.id] = ++tick1;
      return { outcome: "passed" };
    },
  });

  assert.equal(res1.ok, true);
  assert.equal(counts1.J1, 1);
  assert.equal(counts1.J2, 1);
  assert.ok(starts1.J1 > finishes1.A && starts1.J1 > finishes1.B, "J1 waits for A and B");
  assert.ok(starts1.J1 < finishes1.C, "J1 starts BEFORE slow C finishes");
  assert.ok(starts1.J2 > finishes1.J1 && starts1.J2 > finishes1.C, "J2 waits for both J1 and C");

  // Run 2: C finishes FIRST, then A, then B -> J2 parks waiting for J1 while J1 parks waiting for B
  const delays2 = { plan: 2, C: 5, A: 20, B: 40, J1: 10, J2: 5 };
  let tick2 = 0;
  const starts2 = {};
  const finishes2 = {};
  const counts2 = {};

  const res2 = await executeWorkflowGraph(doc, {
    runStep: async (step) => {
      counts2[step.id] = (counts2[step.id] || 0) + 1;
      starts2[step.id] = ++tick2;
      await delay(delays2[step.id]);
      finishes2[step.id] = ++tick2;
      return { outcome: "passed" };
    },
  });

  assert.equal(res2.ok, true);
  assert.equal(counts2.J1, 1);
  assert.equal(counts2.J2, 1);
  assert.ok(starts2.J1 > finishes2.A && starts2.J1 > finishes2.B);
  assert.ok(starts2.J2 > finishes2.J1 && starts2.J2 > finishes2.C);
});

test("DAG Topology 6: Nested parallel fork (plan -> [A, B], A -> [A1, A2] -> A_join, A_join + B -> Final)", async () => {
  const doc = {
    steps: [
      { id: "plan", transitions: { on_pass: { parallel: ["A", "B"] } } },
      { id: "A", transitions: { on_pass: { parallel: ["A1", "A2"] } } },
      { id: "A1", transitions: { on_pass: { goto: "A_join" } } },
      { id: "A2", transitions: { on_pass: { goto: "A_join" } } },
      {
        id: "A_join",
        trigger: { type: "after_step", from: ["A1", "A2"], join: "all" },
        transitions: { on_pass: { goto: "Final" } },
      },
      { id: "B", transitions: { on_pass: { goto: "Final" } } },
      {
        id: "Final",
        trigger: { type: "after_step", from: ["A_join", "B"], join: "all" },
        transitions: { on_pass: { goto: "END" } },
      },
    ],
  };

  const delays = { plan: 2, A: 5, B: 10, A1: 15, A2: 30, A_join: 5, Final: 5 };
  let tick = 0;
  const starts = {};
  const finishes = {};
  const counts = {};

  const res = await executeWorkflowGraph(doc, {
    runStep: async (step) => {
      counts[step.id] = (counts[step.id] || 0) + 1;
      starts[step.id] = ++tick;
      await delay(delays[step.id]);
      finishes[step.id] = ++tick;
      return { outcome: "passed" };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.terminal, "END");
  for (const id of ["plan", "A", "B", "A1", "A2", "A_join", "Final"]) {
    assert.equal(counts[id], 1, `${id} must execute exactly once`);
  }
  assert.ok(starts.A_join > finishes.A1 && starts.A_join > finishes.A2);
  assert.ok(starts.Final > finishes.A_join && starts.Final > finishes.B);
});

test("DAG Topology 7: Retry inside one parallel branch (code_review fails once -> implement -> passes -> joins test with test_review)", async () => {
  const doc = {
    steps: [
      { id: "plan", transitions: { on_pass: { parallel: ["design_proposal", "test_analysis"] } } },
      { id: "design_proposal", transitions: { on_pass: { goto: "implement" } } },
      { id: "implement", transitions: { on_pass: { goto: "code_review" } } },
      {
        id: "code_review",
        transitions: {
          on_pass: { goto: "test" },
          on_fail: { id: "cr_retry", goto: "implement", bounds: { max: 2 } },
        },
      },
      { id: "test_analysis", transitions: { on_pass: { goto: "test_implement" } } },
      { id: "test_implement", transitions: { on_pass: { goto: "test_review" } } },
      { id: "test_review", transitions: { on_pass: { goto: "test" } } },
      {
        id: "test",
        trigger: { type: "after_step", from: ["code_review", "test_review"], join: "all" },
        transitions: { on_pass: { goto: "END" } },
      },
    ],
  };

  // Track 2 finishes early and waits at `test` while Track 1 fails `code_review` once and retries `implement`!
  const counts = {};
  const retryContexts = [];
  const resetCalls = [];
  let joinArrived = null;

  const res = await executeWorkflowGraph(doc, {
    runStep: async (step, { retryContext }) => {
      counts[step.id] = (counts[step.id] || 0) + 1;
      if (retryContext) retryContexts.push({ step: step.id, retryContext });
      if (step.id === "design_proposal" || step.id === "implement") await delay(15);
      else await delay(3);

      if (step.id === "code_review" && counts.code_review === 1) {
        return { outcome: "failed", reason: "lint error in auth.ts" };
      }
      return { outcome: "passed" };
    },
    onResetDownstream: (targetId, downstreamSet) => {
      resetCalls.push({ targetId, downstream: Array.from(downstreamSet).sort() });
    },
    onJoinReady: (joinStep, joinMode, arrivedParents) => {
      if (joinStep.id === "test") joinArrived = arrivedParents;
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.terminal, "END");
  assert.equal(counts.plan, 1);
  assert.equal(counts.design_proposal, 1);
  assert.equal(counts.implement, 2, "implement should run twice (initial + retry)");
  assert.equal(counts.code_review, 2, "code_review should run twice");
  assert.equal(counts.test_analysis, 1, "sibling track must NOT be re-run");
  assert.equal(counts.test_implement, 1);
  assert.equal(counts.test_review, 1);
  assert.equal(counts.test, 1, "test joins once after retry succeeds");
  assert.equal(retryContexts.length, 1);
  assert.equal(retryContexts[0].step, "implement");
  assert.equal(retryContexts[0].retryContext.attempt, 1);
  assert.equal(retryContexts[0].retryContext.reason, "lint error in auth.ts");
  assert.deepEqual(resetCalls, [
    { targetId: "implement", downstream: ["code_review", "implement", "test"] },
  ]);
  assert.deepEqual(joinArrived.sort(), ["code_review", "test_review"]);
});

test("DAG Topology 8: Retry jumping back ABOVE the fork (test fails once -> plan -> re-forks -> waits for BOTH fresh branches -> test runs again)", async () => {
  const doc = {
    steps: [
      { id: "plan", transitions: { on_pass: { parallel: ["implement", "test_implement"] } } },
      { id: "implement", transitions: { on_pass: { goto: "code_review" } } },
      { id: "code_review", transitions: { on_pass: { goto: "test" } } },
      { id: "test_implement", transitions: { on_pass: { goto: "test_review" } } },
      { id: "test_review", transitions: { on_pass: { goto: "test" } } },
      {
        id: "test",
        trigger: { type: "after_step", from: ["code_review", "test_review"], join: "all" },
        transitions: {
          on_pass: { goto: "END" },
          on_fail: { id: "test_to_plan", goto: "plan", bounds: { max: 2 } },
        },
      },
    ],
  };

  const counts = {};
  const trace = [];
  const res = await executeWorkflowGraph(doc, {
    runStep: async (step) => {
      counts[step.id] = (counts[step.id] || 0) + 1;
      trace.push(`${step.id}#${counts[step.id]}`);
      await delay(step.id === "implement" ? 15 : 5);
      if (step.id === "test" && counts.test === 1) {
        return { outcome: "failed", reason: "integration failure, replan required" };
      }
      return { outcome: "passed" };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.terminal, "END");
  for (const id of ["plan", "implement", "code_review", "test_implement", "test_review", "test"]) {
    assert.equal(counts[id], 2, `${id} must execute exactly twice across the full fork retry`);
  }
  // Verify test#2 ran AFTER BOTH code_review#2 and test_review#2
  assert.ok(trace.indexOf("test#2") > trace.indexOf("code_review#2"));
  assert.ok(trace.indexOf("test#2") > trace.indexOf("test_review#2"));
  assert.equal(res.retryCounts.get("test_to_plan"), 1);

  // Also test CONCURRENT ancestor rollback while sibling is still running (epoch supersession!)
  const concurrentDoc = {
    steps: [
      { id: "plan", transitions: { on_pass: { parallel: ["A", "B"] } } },
      {
        id: "A",
        transitions: {
          on_pass: { goto: "J" },
          on_fail: { id: "a_to_plan", goto: "plan", bounds: { max: 1 } },
        },
      },
      { id: "B", transitions: { on_pass: { goto: "J" } } },
      {
        id: "J",
        trigger: { type: "after_step", from: ["A", "B"], join: "all" },
        transitions: { on_pass: { goto: "END" } },
      },
    ],
  };

  const cCounts = {};
  const epochsSeen = [];
  const cRes = await executeWorkflowGraph(concurrentDoc, {
    runStep: async (step, { epoch }) => {
      cCounts[step.id] = (cCounts[step.id] || 0) + 1;
      epochsSeen.push({ step: step.id, run: cCounts[step.id], epoch });
      if (step.id === "A" && cCounts.A === 1) {
        await delay(5);
        return { outcome: "failed", reason: "bad plan detected early" };
      }
      if (step.id === "B" && cCounts.B === 1) {
        // Stale epoch-0 B finishes AFTER A already bumped epoch and restarted plan!
        await delay(40);
        return { outcome: "passed" };
      }
      await delay(10);
      return { outcome: "passed" };
    },
  });

  assert.equal(cRes.ok, true);
  assert.equal(cRes.terminal, "END");
  assert.equal(cCounts.plan, 2);
  assert.equal(cCounts.A, 2);
  assert.equal(cCounts.B, 2);
  assert.equal(cCounts.J, 1, "J must run exactly once in epoch 1 (stale epoch 0 B must NOT trigger J)");
  const jRun = epochsSeen.find((e) => e.step === "J");
  assert.equal(jRun.epoch, 1);
});

test("DAG Topology 9: Asymmetric conditional exit inside fork (Branch A arrives at Join, Branch B conditionally exits to END -> Join unblocks)", async () => {
  const doc = {
    steps: [
      { id: "fork", transitions: { on_pass: { parallel: ["branchA", "branchB"] } } },
      { id: "branchA", transitions: { on_pass: { goto: "Join" } } },
      {
        id: "branchB",
        transitions: {
          on_pass: [
            { when: "vars.skipJoin == true", goto: "END" },
            { default: true, goto: "Join" },
          ],
        },
      },
      {
        id: "Join",
        trigger: { type: "after_step", from: ["branchA", "branchB"], join: "all" },
        transitions: { on_pass: { goto: "END" } },
      },
    ],
  };

  // Branch A arrives at Join FIRST (parks waiting for branchB), then branchB exits to END -> Join unblocks!
  const order = [];
  const joinWaits = [];
  const joinReadies = [];
  const res = await executeWorkflowGraph(doc, {
    runStep: async (step) => {
      await delay(step.id === "branchB" ? 30 : 5);
      order.push(step.id);
      return { outcome: "passed", evalCtx: { vars: { skipJoin: true } } };
    },
    onJoinWait: (joinStep, waiting) => joinWaits.push({ id: joinStep.id, waiting }),
    onJoinReady: (joinStep, mode, arrived) => joinReadies.push({ id: joinStep.id, mode, arrived }),
  });

  assert.equal(res.ok, true);
  assert.equal(res.terminal, "END");
  assert.deepEqual(order, ["fork", "branchA", "branchB", "Join"]);
  assert.equal(joinWaits.length, 1);
  assert.deepEqual(joinWaits[0].waiting, ["branchB"]);
  assert.equal(joinReadies.length, 1);
  assert.deepEqual(joinReadies[0].arrived, ["branchA"]);
});

test("DAG Topology 10: Self-retry loop + diamond (implement fails twice against bounds.max: 2, succeeds on 3rd attempt, continues cleanly)", async () => {
  const doc = {
    steps: [
      { id: "design", transitions: { on_pass: { parallel: ["implement", "docs"] } } },
      {
        id: "implement",
        bounds: { max: 5 },
        transitions: {
          on_pass: { goto: "verify" },
          on_fail: {
            id: "build_retry",
            goto: "implement",
            bounds: { max: 2 },
            onExhausted: { goto: "HUMAN_ESCALATION" },
          },
        },
      },
      { id: "docs", transitions: { on_pass: { goto: "verify" } } },
      {
        id: "verify",
        trigger: { type: "after_step", from: ["implement", "docs"], join: "all" },
        transitions: { on_pass: { goto: "END" } },
      },
    ],
  };

  let implAttempts = 0;
  const counts = {};
  const retries = [];

  const res = await executeWorkflowGraph(doc, {
    runStep: async (step, { retryContext }) => {
      counts[step.id] = (counts[step.id] || 0) + 1;
      await delay(5);
      if (step.id === "implement") {
        implAttempts += 1;
        if (implAttempts <= 2) {
          return { outcome: "failed", reason: `build failed #${implAttempts}` };
        }
        assert.equal(retryContext.attempt, 2);
        return { outcome: "passed" };
      }
      return { outcome: "passed" };
    },
    onRetry: (info) => {
      retries.push({ attempt: info.attempt, max: info.max, reason: info.reason });
      return {
        attempt: info.attempt,
        max: info.max,
        fromStep: info.fromStep.id,
        reason: info.reason,
      };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.terminal, "END");
  assert.equal(counts.design, 1);
  assert.equal(counts.implement, 3, "implement runs 3 times (2 failures + 3rd pass)");
  assert.equal(counts.docs, 1);
  assert.equal(counts.verify, 1, "diamond join verify fires once after both implement & docs pass");
  assert.equal(retries.length, 2);
  assert.equal(res.retryCounts.get("build_retry"), 2);
  assert.equal(res.stepRunCounts.get("implement"), 3);
});

test("executeWorkflowGraph supports Resume fast-forward across parallel forks, onExhausted actions, and step.bounds.max", async () => {
  // 1. Resume fast-forward: plan & branchA already completed -> only branchB and Join run!
  const resumeDoc = {
    steps: [
      { id: "plan", transitions: { on_pass: { parallel: ["branchA", "branchB"] } } },
      { id: "branchA", transitions: { on_pass: { goto: "Join" } } },
      { id: "branchB", transitions: { on_pass: { goto: "Join" } } },
      {
        id: "Join",
        trigger: { type: "after_step", from: ["branchA", "branchB"], join: "all" },
        transitions: { on_pass: { goto: "END" } },
      },
    ],
  };

  const ranSteps = [];
  const skippedSteps = [];
  const resumeRes = await executeWorkflowGraph(resumeDoc, {
    initialCompletedSteps: ["plan", "branchA"],
    onResumeSkip: async (step) => {
      skippedSteps.push(step.id);
      return { nextPass: await selectPassEdge(step, {}) };
    },
    runStep: async (step) => {
      ranSteps.push(step.id);
      await delay(5);
      return { outcome: "passed" };
    },
  });

  assert.equal(resumeRes.ok, true);
  assert.deepEqual(skippedSteps, ["plan", "branchA"]);
  assert.deepEqual(ranSteps, ["branchB", "Join"]);

  // 2. onExhausted -> 'continue' overrides failure and advances on_pass
  const exhDoc = {
    steps: [
      {
        id: "check",
        transitions: {
          on_pass: { goto: "done" },
          on_fail: { id: "chk_loop", goto: "check", bounds: { max: 1 }, onExhausted: { goto: "HUMAN_ESCALATION" } },
        },
      },
      { id: "done", transitions: { on_pass: { goto: "END" } } },
    ],
  };
  let exhCalled = false;
  const exhOrder = [];
  const exhRes = await executeWorkflowGraph(exhDoc, {
    runStep: async (step) => {
      exhOrder.push(step.id);
      return { outcome: step.id === "check" ? "failed" : "passed", reason: "still red" };
    },
    onExhausted: async ({ target, max }) => {
      exhCalled = true;
      assert.equal(target, "HUMAN_ESCALATION");
      assert.equal(max, 1);
      return "continue";
    },
  });
  assert.equal(exhCalled, true);
  assert.equal(exhRes.ok, true);
  assert.deepEqual(exhOrder, ["check", "check", "done"]);

  // 3. step.bounds.max enforcement
  const boundsDoc = {
    steps: [
      {
        id: "loop",
        bounds: { max: 2 },
        transitions: {
          on_pass: { goto: "END" },
          on_fail: { goto: "loop" },
        },
      },
    ],
  };
  let boundsHit = false;
  const boundsRes = await executeWorkflowGraph(boundsDoc, {
    runStep: async () => ({ outcome: "failed", reason: "nope" }),
    onBoundsExceeded: async ({ step, max }) => {
      boundsHit = true;
      assert.equal(step.id, "loop");
      assert.equal(max, 2);
      return "abort";
    },
  });
  assert.equal(boundsHit, true);
  assert.equal(boundsRes.ok, false);
  assert.equal(boundsRes.terminal, "ABORT");
  assert.equal(boundsRes.stepRunCounts.get("loop"), 2);
});

test("buildBuilderRenderTree groups parallel and conditional forks cleanly without dropping or duplicating steps", async () => {
  // 1. PCPB parallel fork topology (interleaved YAML order)
  const pcpbDoc = {
    steps: [
      { id: "fs_analysis", name: "FS Analysis", transitions: { on_pass: { goto: "plan" } } },
      { id: "plan", name: "Plan", transitions: { on_pass: { parallel: ["design_proposal", "test_analysis"] } } },
      { id: "design_proposal", name: "Design Proposal", transitions: { on_pass: { goto: "implement" } } },
      { id: "test_analysis", name: "Test Analysis", transitions: { on_pass: { goto: "test_implement" } } },
      { id: "implement", name: "Implement", transitions: { on_pass: { goto: "code_review" } } },
      { id: "code_review", name: "Code Review", transitions: { on_pass: { goto: "test" }, on_fail: { goto: "implement", bounds: { max: 2 } } } },
      { id: "test_implement", name: "Test Implement", transitions: { on_pass: { goto: "test_review" } } },
      { id: "test_review", name: "Test Review", transitions: { on_pass: { goto: "test" }, on_fail: { goto: "test_implement", bounds: { max: 2 } } } },
      { id: "test", name: "Test", trigger: { type: "after_step", from: ["code_review", "test_review"], join: "all" }, transitions: { on_pass: { goto: "END" } } },
    ],
  };
  const pcpbTree = buildBuilderRenderTree(pcpbDoc);
  assert.equal(pcpbTree.items.length, 4); // fs_analysis, plan, fork, test
  assert.equal(pcpbTree.items[0].type, "step");
  assert.equal(pcpbTree.items[0].stepId, "fs_analysis");
  assert.equal(pcpbTree.items[1].type, "step");
  assert.equal(pcpbTree.items[1].stepId, "plan");
  assert.equal(pcpbTree.items[2].type, "fork");
  assert.equal(pcpbTree.items[2].kind, "parallel");
  assert.equal(pcpbTree.items[2].joinStepId, "test");
  assert.equal(pcpbTree.items[2].branches.length, 2);
  assert.deepEqual(pcpbTree.items[2].branches[0].stepIds, ["design_proposal", "implement", "code_review"]);
  assert.deepEqual(pcpbTree.items[2].branches[1].stepIds, ["test_analysis", "test_implement", "test_review"]);
  assert.equal(pcpbTree.items[3].type, "step");
  assert.equal(pcpbTree.items[3].stepId, "test");
  assert.equal(pcpbTree.items[3].joinBanner?.joinMode, "all");
  assert.deepEqual(pcpbTree.items[3].joinBanner?.fromStepIds, ["code_review", "test_review"]);

  // Every step emitted exactly once
  const pcpbSeen = [];
  for (const it of pcpbTree.items) {
    if (it.type === "step") pcpbSeen.push(it.stepId);
    else for (const br of it.branches) pcpbSeen.push(...br.stepIds);
  }
  assert.equal(pcpbSeen.length, pcpbDoc.steps.length);
  assert.equal(new Set(pcpbSeen).size, pcpbDoc.steps.length);

  // 2. Conditional bypass (examples/workflow.yaml)
  const exampleYaml = fs.readFileSync(path.join(ROOT, "examples", "workflow.yaml"), "utf8");
  const exampleDoc = parseYaml(exampleYaml);
  const exTree = buildBuilderRenderTree(exampleDoc);
  assert.equal(exTree.items.length, 3); // design, conditional fork, tester
  assert.equal(exTree.items[1].type, "fork");
  assert.equal(exTree.items[1].kind, "conditional");
  assert.equal(exTree.items[1].joinStepId, "tester");
  assert.equal(exTree.items[1].branches[0].isDirectBypass, true);
  assert.deepEqual(exTree.items[1].branches[1].stepIds, ["implement", "review"]);
  assert.equal(exTree.items[2].stepId, "tester");

  // 3. Linear chain produces zero fork blocks
  const linearDoc = {
    steps: [
      { id: "a", transitions: { on_pass: { goto: "b" } } },
      { id: "b", transitions: { on_pass: { goto: "END" } } },
    ],
  };
  const linTree = buildBuilderRenderTree(linearDoc);
  assert.equal(linTree.items.every((it) => it.type === "step"), true);
  assert.deepEqual(linTree.items.map((it) => it.stepId), ["a", "b"]);
});

test("core/ shared timing, visual constants, and A2UI/OpenUI/Runtime exporters work consistently", async () => {
  assert.equal(DRY_RUN_MIN_STEP_MS, 3000);
  assert.equal(DRY_RUN_MIN_SUBSTEP_MS, 1000);
  assert.equal(RUNNING_BORDER_ANIM.periodMs, 1800);
  assert.equal(CANVAS_ZOOM_BOUNDS.min, 0.5);
  assert.equal(CANVAS_ZOOM_BOUNDS.max, 1.6);
  assert.equal(BRANCH_TONES.length, 4);

  // waitMinimumDuration respects abort immediately and waits full target when not aborted
  let aborted = false;
  const abortedRes = await waitMinimumDuration(Date.now(), 500, {
    isAborted: () => aborted,
    sleepFn: async () => {
      aborted = true;
    },
    sliceMs: 50,
  });
  assert.equal(abortedRes, true);

  const t0 = Date.now();
  const completedAborted = await waitMinimumDuration(t0, 40, { sliceMs: 20 });
  assert.equal(completedAborted, false);
  assert.ok(Date.now() - t0 >= 30);

  const sample = {
    specVersion: "0.4",
    kind: "AgenticWorkflow",
    metadata: { id: "demo-flow", name: "Demo Flow" },
    steps: [
      { id: "plan", name: "Plan", executor: { agent: "planner", model: "opus", effort: "high" }, verification: [{ id: "g1", type: "human", message: "Approve?" }] },
      { id: "impl", name: "Implement", executor: { agent: "coder", model: "sonnet", effort: "medium" } },
    ],
  };
  const a2ui = JSON.parse(compileWorkflowToA2UI(sample));
  assert.equal(a2ui.surfaceId, "agenticworkflow_demo_flow");
  assert.ok(a2ui.components.some((c) => c.component === "Button" && c.action?.name === "approveStep"));
  const openui = compileWorkflowToOpenUI(sample);
  assert.ok(openui.includes('Heading("Demo Flow", 1)'));
  assert.ok(openui.includes('approveStep'));
  const rtGuide = buildRuntimeInstallSummary(sample, "claude-code");
  assert.ok(rtGuide.includes("--runtime claude-code"));
});

test("buildRerunSeedState & stepCardRunActionMeta handle mid-graph and post-fork reruns cleanly", async () => {
  assert.equal(stepCardRunActionMeta("passed").label, "✓ Passed · Re-run ▷");
  assert.equal(stepCardRunActionMeta("passed").clickable, true);
  assert.equal(stepCardRunActionMeta("failed").label, "✕ Failed · Retry ▷");
  assert.equal(stepCardRunActionMeta("failed").clickable, true);
  assert.equal(stepCardRunActionMeta("idle").label, "Run step ▷");
  assert.equal(stepCardRunActionMeta("running").clickable, false);
  assert.equal(stepCardRunActionMeta("blocked").clickable, false);

  const diamondDoc = {
    steps: [
      { id: "fs_analysis", transitions: { on_pass: [{ parallel: ["design", "test_analysis"] }] } },
      { id: "design", transitions: { on_pass: [{ goto: "implement" }] } },
      { id: "implement", transitions: { on_pass: [{ goto: "code_review" }] } },
      { id: "code_review", transitions: { on_pass: [{ goto: "test" }], on_fail: [{ id: "cr_retry", goto: "implement" }] } },
      { id: "test_analysis", transitions: { on_pass: [{ goto: "test_review" }] } },
      { id: "test_review", transitions: { on_pass: [{ goto: "test" }], on_fail: [{ id: "tr_retry", goto: "test_analysis" }] } },
      { id: "test", trigger: { type: "after_step", from: ["code_review", "test_review"], join: "all" }, transitions: { on_pass: [{ goto: "END" }] } },
    ],
  };

  const prev = {
    stepStatus: {
      fs_analysis: "passed",
      design: "passed",
      implement: "passed",
      code_review: "failed",
      test_analysis: "passed",
      test_review: "passed",
      test: "idle",
    },
    stepAgents: {
      fs_analysis: { agentId: "ag_fs" },
      design: { agentId: "ag_des" },
      implement: { agentId: "ag_imp" },
      test_review: { agentId: "ag_tr" },
    },
    stepRunCounts: { fs_analysis: 1, design: 1, implement: 2, test_review: 1 },
    retryCounts: { "code_review->implement": 1, cr_retry: 1, tr_retry: 2 },
  };

  // Mid-workflow rerun from `implement`: preserves upstream + sibling branch, clears downstream
  const seed = buildRerunSeedState(diamondDoc, "implement", prev);
  assert.equal(seed.isPartialRerun, true);
  assert.deepEqual(seed.completedSteps.sort(), ["design", "fs_analysis", "test_analysis", "test_review"]);
  assert.equal(seed.stepStatus.fs_analysis, "passed");
  assert.equal(seed.stepStatus.design, "passed");
  assert.equal(seed.stepStatus.test_review, "passed");
  assert.equal(seed.stepStatus.implement, "idle");
  assert.equal(seed.stepStatus.code_review, "idle");
  assert.equal(seed.stepStatus.test, "idle");
  assert.deepEqual(Object.keys(seed.stepAgents).sort(), ["design", "fs_analysis", "test_review"]);
  assert.deepEqual(seed.retryCounts, { tr_retry: 2 });

  // Execute graph from `implement` with seeded completed steps: must run implement -> code_review -> test -> END without deadlocking join:all
  const executed = [];
  const res = await executeWorkflowGraph(diamondDoc, {
    startStepId: "implement",
    initialCompletedSteps: seed.completedSteps,
    initialStepRunCounts: seed.stepRunCounts,
    initialRetryCounts: seed.retryCounts,
    runStep: async (step) => {
      executed.push(step.id);
      return { outcome: "passed" };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.terminal, "END");
  assert.deepEqual(executed, ["implement", "code_review", "test"]);
  assert.deepEqual(res.completedSteps.sort(), [
    "code_review",
    "design",
    "fs_analysis",
    "implement",
    "test",
    "test_analysis",
    "test_review",
  ]);

  // Full run from start (no startStepId or entry step) clears everything
  const fullSeed = buildRerunSeedState(diamondDoc, null, prev);
  assert.equal(fullSeed.isPartialRerun, false);
  assert.deepEqual(fullSeed.completedSteps, []);
  assert.equal(fullSeed.stepStatus.fs_analysis, "idle");

  const entrySeed = buildRerunSeedState(diamondDoc, "fs_analysis", prev);
  assert.equal(entrySeed.isPartialRerun, false);
  assert.deepEqual(entrySeed.completedSteps, []);
});

test("workspace.assignees roster and step.assignee helpers & diagnostics work consistently", async () => {
  assert.deepEqual(normalizeAssignees("Alice, Bob, Alice,  , @qa "), ["Alice", "Bob", "@qa"]);
  assert.deepEqual(normalizeAssignees(["Namho", "  Namho ", "QA"]), ["Namho", "QA"]);

  const doc = {
    specVersion: "0.4",
    kind: "AgenticWorkflow",
    metadata: { id: "team-flow", name: "Team Flow" },
    workspace: { dir: ".", assignees: ["Alice", "Bob"] },
    steps: [
      { id: "plan", name: "Plan", assignee: "Alice", executor: { agent: "planner", effort: "medium" }, instructions: "Plan", transitions: { on_pass: { goto: "impl" } } },
      { id: "impl", name: "Impl", assignee: "Charlie", executor: { agent: "coder", effort: "medium" }, instructions: "Impl", transitions: { on_pass: { goto: "END" } } },
    ],
  };

  assert.deepEqual(getWorkflowAssignees(doc), ["Alice", "Bob"]);
  assert.equal(formatStepAssigneeBadge(doc.steps[0]), "Alice");
  assert.deepEqual(
    getStepAssigneeOptions(doc, doc.steps[0]).map((o) => o.value),
    ["", "Alice", "Bob"],
  );
  // Unlisted assignee preserved in dropdown options so YAML data is never dropped
  assert.deepEqual(
    getStepAssigneeOptions(doc, doc.steps[1]),
    [
      { value: "", label: "Unassigned" },
      { value: "Alice", label: "Alice" },
      { value: "Bob", label: "Bob" },
      { value: "Charlie", label: "Charlie (unlisted)" },
    ],
  );
  const diags = validateBuilderDoc(doc);
  assert.equal(
    diags.some((d) => d.severity === "warning" && d.path === "steps.impl.assignee"),
    true,
  );
  assert.equal(
    diags.some((d) => d.path === "steps.plan.assignee"),
    false,
  );
});

test("scanAllRuntimeAgents detects agents across Kiro, Claude, Codex, Antigravity, OpenCode, Hermes, Openbot, Grokbot", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "awf-all-agents-"));
  const fakeHome = path.join(tmpRoot, "home");
  const projDir = path.join(tmpRoot, "my-repo");
  try {
    fs.mkdirSync(path.join(projDir, ".kiro", "agents"), { recursive: true });
    fs.mkdirSync(path.join(projDir, ".claude", "agents"), { recursive: true });
    fs.mkdirSync(path.join(projDir, ".codex", "agents"), { recursive: true });
    fs.mkdirSync(path.join(projDir, ".gemini", "agents"), { recursive: true });
    fs.mkdirSync(path.join(projDir, ".opencode", "agents"), { recursive: true });
    fs.mkdirSync(path.join(projDir, ".hermes", "agents"), { recursive: true });
    fs.mkdirSync(path.join(projDir, ".openbot", "agents"), { recursive: true });
    fs.mkdirSync(path.join(projDir, ".grokbot", "agents"), { recursive: true });
    fs.mkdirSync(path.join(projDir, ".agenticWorkflows"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".kiro", "agents"), { recursive: true });

    fs.writeFileSync(
      path.join(projDir, ".kiro", "agents", "backend-dev.md"),
      "---\nname: backend-dev\nmodel: claude-sonnet-4.6\n---\nBackend specialist\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(projDir, ".kiro", "agents", "qa.json"),
      JSON.stringify({ name: "qa-tester", model: "claude-haiku-4.5" }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(fakeHome, ".kiro", "agents", "global-arch.md"),
      "---\nname: global-architect\n---\nGlobal architect\n",
      "utf8",
    );
    fs.writeFileSync(path.join(projDir, ".kiro", "agents", "README.md"), "# ignore\n", "utf8");

    fs.writeFileSync(path.join(projDir, ".claude", "agents", "reviewer.md"), "---\nname: code-reviewer\n---\n", "utf8");
    fs.writeFileSync(path.join(projDir, ".codex", "agents", "fixer.toml"), 'name = "bug-fixer"\nmodel = "o3"\n', "utf8");
    fs.writeFileSync(path.join(projDir, ".codex", "config.toml"), '[agents.planner]\nmodel = "gpt-5"\n', "utf8");
    fs.writeFileSync(path.join(projDir, ".gemini", "agents", "designer.md"), "---\nname: ui-designer\n---\n", "utf8");
    fs.writeFileSync(path.join(projDir, ".opencode", "agents", "doc.md"), "---\nname: doc-writer\n---\n", "utf8");
    fs.writeFileSync(path.join(projDir, "opencode.json"), JSON.stringify({ agent: { architect: { model: "sonnet" } } }), "utf8");
    fs.writeFileSync(path.join(projDir, ".hermes", "agents", "ops.md"), "---\nname: ops-bot\n---\n", "utf8");
    fs.writeFileSync(path.join(projDir, ".openbot", "agents", "ob.md"), "---\nname: ob-agent\n---\n", "utf8");
    fs.writeFileSync(path.join(projDir, ".grokbot", "agents", "gb.md"), "---\nname: gb-agent\n---\n", "utf8");

    const fromRoot = scanAllRuntimeAgents(projDir, fakeHome);
    assert.deepEqual(fromRoot.runtimes.kiro.agents.sort(), [
      "backend-dev",
      "global-architect",
      "qa-tester",
    ]);
    assert.deepEqual(fromRoot.runtimes.kiro.models.sort(), [
      "claude-haiku-4.5",
      "claude-sonnet-4.6",
    ]);
    assert.deepEqual(fromRoot.runtimes["claude-code"].agents, ["code-reviewer"]);
    assert.deepEqual(fromRoot.runtimes.codex.agents.sort(), ["bug-fixer", "planner"]);
    assert.deepEqual(fromRoot.runtimes.antigravity.agents, ["ui-designer"]);
    assert.deepEqual(fromRoot.runtimes.opencode.agents.sort(), ["architect", "doc-writer"]);
    assert.deepEqual(fromRoot.runtimes.hermes.agents, ["ops-bot"]);
    assert.deepEqual(fromRoot.runtimes.openbot.agents, ["ob-agent"]);
    assert.deepEqual(fromRoot.runtimes.grokbot.agents, ["gb-agent"]);
    assert.ok(fromRoot.runtimes.portable.agents.includes("backend-dev"));
    assert.ok(fromRoot.runtimes.portable.agents.includes("bug-fixer"));

    // Scanning from <project>/.agenticWorkflows must still discover <project>/.kiro/agents
    const fromSub = scanAllRuntimeAgents(path.join(projDir, ".agenticWorkflows"), fakeHome);
    assert.deepEqual(fromSub.runtimes.kiro.agents.sort(), [
      "backend-dev",
      "global-architect",
      "qa-tester",
    ]);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("parseKiroListModelsOutput parses plain-text and JSON outputs from `kiro-cli chat --list-models`", async () => {
  const { parseKiroListModelsOutput } = await import("./detect-env.mjs");

  const plain = [
    "Available models (* = default):",
    "auto 1.00x credits Models chosen by task for optimal usage",
    "\x1b[32m* claude-sonnet-4.6\x1b[0m 1.30x credits Claude Sonnet 4.6 model with 1M context window",
    "claude-opus-4.6 2.20x credits Claude Opus 4.6 model with 1M context window",
    "gpt-5.6-sol 2.40x credits Experimental preview",
  ].join("\n");
  const parsedPlain = parseKiroListModelsOutput(plain);
  assert.deepEqual(parsedPlain.models, [
    "auto",
    "claude-sonnet-4.6",
    "claude-opus-4.6",
    "gpt-5.6-sol",
  ]);
  assert.equal(parsedPlain.defaultModel, "claude-sonnet-4.6");

  const jsonArr = JSON.stringify([
    { id: "auto", isDefault: false },
    { id: "claude-opus-4.6", isDefault: true },
    { name: "claude-sonnet-4.6" },
  ]);
  const parsedJson = parseKiroListModelsOutput(jsonArr);
  assert.deepEqual(parsedJson.models, ["auto", "claude-opus-4.6", "claude-sonnet-4.6"]);
  assert.equal(parsedJson.defaultModel, "claude-opus-4.6");

  const empty = parseKiroListModelsOutput("Error: not authenticated\n");
  assert.deepEqual(empty.models, []);
  assert.equal(empty.defaultModel, null);
});

test("scanWorkspaceLists & variableOptions/assignee catalog helpers work consistently", async () => {
  const { scanWorkspaceLists } = await import("./detect-env.mjs");
  const {
    getVariableValueOptions,
    getStepAssigneeOptions,
    getStepChatCommand,
    normalizeVariableOptions,
  } = await import("../core/builder-core.js");
  const { validateWorkflowDoc } = await import("./validate-workflow.mjs");

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "awf-lists-test-"));
  const fakeHome = path.join(tmpRoot, "home");
  const projDir = path.join(tmpRoot, "proj");
  try {
    fs.mkdirSync(path.join(projDir, ".agenticWorkflows"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".agenticworkflow"), { recursive: true });

    fs.writeFileSync(
      path.join(projDir, "agenticworkflow.config.json"),
      JSON.stringify({
        assignees: ["Alice", "Bob"],
        variables: ["ticket_id", "env"],
        variableOptions: { env: ["dev", "staging", "prod"] },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(projDir, ".agenticWorkflows", "assignees.txt"),
      "# Team QA\nQA Lead\nBob\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(projDir, ".agenticWorkflows", "variables.txt"),
      "region=us-east,ap-northeast\nrelease_tag\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(fakeHome, ".agenticworkflow", "assignees.txt"),
      "Global Ops\n",
      "utf8",
    );

    const lists = scanWorkspaceLists(path.join(projDir, ".agenticWorkflows"), fakeHome);
    assert.deepEqual(lists.assignees, ["Alice", "Bob", "QA Lead", "Global Ops"]);
    assert.deepEqual(lists.variables, ["ticket_id", "env", "region", "release_tag"]);
    assert.deepEqual(lists.variableOptions.env, ["dev", "staging", "prod"]);
    assert.deepEqual(lists.variableOptions.region, ["us-east", "ap-northeast"]);
    assert.ok(lists.sources.length >= 3);

    const doc = {
      specVersion: "0.4",
      kind: "AgenticWorkflow",
      metadata: { id: "demo", name: "Demo" },
      workspace: {
        dir: ".",
        variables: ["env", "ticket_id"],
        variableOptions: { env: ["local", "dev"] },
        assignees: ["Alice"],
      },
      steps: [
        {
          id: "plan",
          name: "Plan",
          assignee: "Alice",
          trigger: { type: "manual" },
          executor: { agent: "orchestrator", model: "orchestrator", effort: "medium" },
          instructions: "Plan it.",
          outputs: [{ name: "plan_{env}.md" }],
          transitions: { on_pass: { goto: "END" } },
        },
      ],
    };

    assert.deepEqual(normalizeVariableOptions(doc.workspace.variableOptions), { env: ["local", "dev"] });
    assert.deepEqual(getVariableValueOptions(doc, "env", lists.variableOptions), ["local", "dev", "staging", "prod"]);
    const asgOpts = getStepAssigneeOptions(doc, doc.steps[0], lists.assignees).map((o) => o.value);
    assert.deepEqual(asgOpts, ["", "Alice", "Bob", "QA Lead", "Global Ops"]);

    const diagsOk = validateWorkflowDoc(doc, { strict: true });
    assert.equal(diagsOk.filter((d) => d.severity === "error").length, 0);

    const badDoc = {
      ...doc,
      workspace: { ...doc.workspace, variableOptions: { ghost_var: ["x"] } },
    };
    const diagsWarn = validateWorkflowDoc(badDoc, { strict: true });
    assert.ok(diagsWarn.some((d) => d.code === "W_VARIABLE_OPTION_UNDECLARED"));

    // Per-step chat commands & install-workflow generation
    assert.deepEqual(getStepChatCommand("demo", "plan", "claude-code"), {
      command: "/wf-demo-plan",
      filePath: ".claude/commands/wf-demo-plan.md",
    });
    assert.deepEqual(getStepChatCommand("demo", "plan", "kiro"), {
      command: "@wf-demo-plan",
      filePath: ".kiro/prompts/wf-demo-plan.md",
    });
    assert.deepEqual(getStepChatCommand("demo", "plan", "antigravity"), {
      command: "/wf-demo-plan",
      filePath: ".agents/workflows/wf-demo-plan.md",
    });

    const { generateInstallPlan, installWorkflowToTarget } = await import("./install-workflow.mjs");
    const { createBlankWorkflow } = await import("../core/builder-core.js");
    const seeded = createBlankWorkflow("0.4", lists);
    assert.deepEqual(seeded.workspace.assignees, ["Alice", "Bob", "QA Lead", "Global Ops"]);
    assert.deepEqual(seeded.workspace.variables, ["ticket_id", "env", "region", "release_tag"]);
    assert.deepEqual(seeded.workspace.variableOptions.env, ["dev", "staging", "prod"]);

    const registry = JSON.parse(fs.readFileSync(path.resolve("spec/runtime-profiles.json"), "utf8"));
    const kiroPlan = generateInstallPlan(doc, "specVersion: '0.4'\n", registry.runtimes.kiro);
    const kiroPaths = kiroPlan.files.map((f) => f.path);
    assert.ok(kiroPaths.includes(".kiro/prompts/wf-demo.md"));
    assert.ok(kiroPaths.includes(".kiro/prompts/wf-demo-plan.md"));
    const claudePlan = generateInstallPlan(doc, "specVersion: '0.4'\n", registry.runtimes["claude-code"]);
    const claudePaths = claudePlan.files.map((f) => f.path);
    assert.ok(claudePaths.includes(".claude/commands/wf-demo.md"));
    assert.ok(claudePaths.includes(".claude/commands/wf-demo-plan.md"));

    // 1-click installWorkflowToTarget writes workflow + steering + per-step commands
    const installOutDir = path.join(tmpRoot, "installed-target");
    const installed = installWorkflowToTarget({
      doc,
      rawYaml: "specVersion: '0.4'\nkind: AgenticWorkflow\n",
      runtimeId: "kiro",
      targetDir: installOutDir,
    });
    assert.ok(installed.filesWritten.includes(".kiro/prompts/wf-demo-plan.md"));
    assert.ok(fs.existsSync(path.join(installOutDir, ".kiro/prompts/wf-demo-plan.md")));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Stage 2 SSOT: core/spec-meta.js, core/yaml-core.js, and unified builder rewiring", async () => {
  const specMeta = await import("../core/spec-meta.js");
  const { parseYaml: coreParseYaml, stringifyYaml: coreStringifyYaml, validateWorkflowDoc: coreValidate } =
    await import("../core/yaml-core.js");
  const { deleteStepAndRewire, insertStepAndRewire, computeBuilderGraph } =
    await import("../core/builder-core.js");

  const wfSchema = JSON.parse(fs.readFileSync(path.resolve("spec/workflow.schema.json"), "utf8"));
  const rtProfiles = JSON.parse(fs.readFileSync(path.resolve("spec/runtime-profiles.json"), "utf8"));
  const evSchema = JSON.parse(fs.readFileSync(path.resolve("spec/events.schema.json"), "utf8"));

  assert.equal(specMeta.SPEC_VERSION, wfSchema.properties.specVersion.default);
  assert.deepEqual(specMeta.VALID_EVENT_TYPES, evSchema.properties.type.enum);
  assert.deepEqual(specMeta.STANDARD_EFFORTS, rtProfiles.standardEfforts);
  assert.ok(specMeta.RUNTIME_PROFILES["claude-code"].efforts.includes("ultracode"));

  // Block scalar blank lines + sequence chomp indicators + lossless round-trip
  const advancedYaml = `
specVersion: "${specMeta.SPEC_VERSION}"
kind: AgenticWorkflow
metadata:
  id: roundtrip-test
  name: "Roundtrip Test"
  version: "1.0.0"
workspace:
  dir: "."
  variables: [ticket_id]
  variableOptions:
    ticket_id: ["T-1", "T-2"]
  assignees: [Alice]
  artifactRoot: ".wf/artifacts/\${{ run.id }}"
steps:
  - id: start
    name: Start
    assignee: Alice
    trigger:
      type: manual
      or_after_step: [review]
      inputsSchema:
        note: { type: string }
    executor:
      agent: claude
      model: opus
      effort: ultracode
      budget:
        timeoutSec: 120
        maxTokens: 16000
    instructions: |-
      Line one

      Line two after blank
    outputs:
      - name: items_{ticket_id}.json
    transitions:
      on_pass:
        goto: fanout
  - id: fanout
    name: Fanout
    trigger:
      type: after_step
      from: [start]
    execution:
      mode: for_each
      items: steps.start.outputs.items_{ticket_id}.json
      item_key: tasks
      max_concurrency: 2
    uses: ./sub/worker.yaml
    with:
      src: steps.start.outputs.items_{ticket_id}.json
    bounds:
      max: 3
    transitions:
      on_pass:
        goto: review
  - id: review
    name: Review
    trigger:
      type: after_step
      from: [fanout]
    inputs:
      - name: items_{ticket_id}.json
        from: steps.start.outputs.items_{ticket_id}.json
    executor:
      agent: claude
      model: sonnet
      effort: high
    instructions: >-
      Folded block

      line
    transitions:
      on_pass:
        goto: END
      on_fail:
        id: retry_start
        goto: start
        bounds:
          min: 1
          max: 2
        escalate:
          model: opus
          effort: ultracode
        invalidate_ephemeral_inputs: true
        onExhausted:
          goto: HUMAN_ESCALATION
`;
  const parsedAdv = coreParseYaml(advancedYaml);
  assert.equal(parsedAdv.steps[0].instructions, "Line one\n\nLine two after blank");
  assert.ok(parsedAdv.steps[2].instructions.includes("Folded block"));
  const serializedAdv = coreStringifyYaml(parsedAdv);
  const reparsedAdv = coreParseYaml(serializedAdv);
  assert.equal(reparsedAdv.steps[0].instructions, "Line one\n\nLine two after blank");
  assert.deepEqual(reparsedAdv.steps[1].with, { src: "steps.start.outputs.items_{ticket_id}.json" });
  assert.equal(reparsedAdv.steps[1].uses, "./sub/worker.yaml");
  assert.equal(reparsedAdv.steps[1].bounds.max, 3);
  assert.equal(reparsedAdv.steps[2].transitions.on_fail.escalate.effort, "ultracode");
  assert.equal(reparsedAdv.steps[2].transitions.on_fail.invalidate_ephemeral_inputs, true);

  // Strict validation with claude-code + ultracode must pass cleanly (0 errors/warnings)
  const ultracodeDiags = coreValidate(reparsedAdv, {
    registry: specMeta.RUNTIME_REGISTRY,
    runtimeId: "claude-code",
    defaultSpecVersion: specMeta.SPEC_VERSION,
  });
  assert.deepEqual(ultracodeDiags, []);

  // Error codes & semantic validation consistency
  const invalidDoc = {
    specVersion: "bad",
    kind: "Wrong",
    metadata: {},
    steps: [
      {
        id: "s1",
        executor: { agent: "a", model: "m", effort: "turbo" },
        instructions: "hi",
        inputs: [{ name: "file_{undecl}.md" }],
        uses: undefined,
        transitions: {
          on_pass: [{ goto: "s2" }, { goto: "END" }],
          on_fail: {
            goto: "s1",
            bounds: { min: 5, max: 2 },
            escalate: { effort: "bogus" },
          },
        },
      },
      {
        id: "s2",
        uses: "./sub.yaml",
        with: { x: "steps.missing_step.outputs.a.md" },
        execution: { mode: "for_each", items: "steps.s1.outputs.missing.json" },
        transitions: { on_pass: { goto: "END" } },
      },
    ],
  };
  const invCodes = new Set(coreValidate(invalidDoc, { registry: specMeta.RUNTIME_REGISTRY }).map((d) => d.code));
  for (const expected of [
    "E_SPEC_VERSION",
    "E_KIND",
    "E_METADATA_ID",
    "E_EFFORT_INVALID",
    "E_WITH_STEP_REF",
    "E_FOREACH_OUT_REF",
    "E_EDGE_BOUNDS_RANGE",
    "E_ESCALATE_EFFORT",
    "W_PASS_BRANCH_UNGUARDED",
    "W_UNDECLARED_VAR",
  ]) {
    assert.ok(invCodes.has(expected), `Expected diagnostic code ${expected}, got ${[...invCodes].join(", ")}`);
  }

  // Unified deleteStepAndRewire & insertStepAndRewire
  const branchDoc = {
    specVersion: specMeta.SPEC_VERSION,
    kind: "AgenticWorkflow",
    metadata: { id: "rewire-test", name: "Rewire Test" },
    steps: [
      {
        id: "fork",
        name: "Fork",
        trigger: { type: "manual" },
        executor: { agent: "orchestrator", model: "orchestrator", effort: "medium" },
        instructions: "",
        transitions: { on_pass: { parallel: ["branch_a", "branch_b"] } },
      },
      {
        id: "branch_a",
        name: "Branch A",
        trigger: { type: "after_step", from: ["fork"] },
        executor: { agent: "orchestrator", model: "orchestrator", effort: "medium" },
        instructions: "",
        outputs: [{ name: "a_out.json" }],
        transitions: { on_pass: { goto: "join_step" } },
      },
      {
        id: "branch_b",
        name: "Branch B",
        trigger: { type: "after_step", from: ["fork"] },
        executor: { agent: "orchestrator", model: "orchestrator", effort: "medium" },
        instructions: "",
        transitions: { on_pass: { goto: "join_step" } },
      },
      {
        id: "join_step",
        name: "Join Step",
        trigger: { type: "after_step", from: ["branch_a", "branch_b"], join: "any" },
        inputs: [{ name: "a_out.json", from: "steps.branch_a.outputs.a_out.json" }],
        execution: { mode: "for_each", items: "steps.branch_a.outputs.a_out.json" },
        executor: { agent: "orchestrator", model: "orchestrator", effort: "medium" },
        instructions: "",
        transitions: { on_pass: { goto: "after_join" } },
      },
      {
        id: "after_join",
        name: "After Join",
        trigger: { type: "after_step", from: ["join_step"] },
        executor: { agent: "orchestrator", model: "orchestrator", effort: "medium" },
        instructions: "",
        transitions: { on_pass: { goto: "END" } },
      },
    ],
  };

  // Delete branch_a -> must fallback to branch_a's own on_pass ("join_step"), NOT next array step ("branch_b"), and clean inputs[].from & execution.items!
  const afterDelA = deleteStepAndRewire(branchDoc, 1);
  const forkAfterDelA = afterDelA.steps.find((s) => s.id === "fork");
  // Fork previously had parallel: [branch_a, branch_b]; replacing branch_a with join_step would merge track with join_step, wait: deduplicated parallel targets stay distinct ([join_step, branch_b]) or check join_step inputs cleaned:
  const joinAfterDelA = afterDelA.steps.find((s) => s.id === "join_step");
  assert.equal(joinAfterDelA.inputs[0].from, undefined);
  assert.equal(joinAfterDelA.execution.items, "");
  assert.ok(forkAfterDelA.transitions.on_pass);

  // Delete join_step -> must preserve join: "any" onto after_join
  const afterDelJoin = deleteStepAndRewire(branchDoc, 3);
  const afterJoinStep = afterDelJoin.steps.find((s) => s.id === "after_join");
  assert.equal(afterJoinStep.trigger.join, "any");

  // Insert inBranch on branch_a -> splices branch_a -> newStep -> join_step and preserves branch_b in join_step.trigger.from
  const { doc: inBrDoc, newStep: inBrStep } = insertStepAndRewire(branchDoc, 1, { inBranch: true });
  assert.equal(inBrDoc.steps.find((s) => s.id === "branch_a").transitions.on_pass.goto, inBrStep.id);
  assert.equal(inBrStep.transitions.on_pass.goto, "join_step");
  const joinFromInBr = inBrDoc.steps.find((s) => s.id === "join_step").trigger.from;
  assert.ok(joinFromInBr.includes(inBrStep.id) && joinFromInBr.includes("branch_b"));

  // Prepend at index -1
  const { doc: prepDoc, newStep: prepStep } = insertStepAndRewire(branchDoc, -1);
  assert.equal(prepDoc.steps[0].id, prepStep.id);
  assert.equal(prepStep.trigger.type, "manual");
  assert.equal(prepStep.transitions.on_pass.goto, "fork");

  const graph = computeBuilderGraph(branchDoc.steps, { excludeForkLanes: true });
  assert.ok(graph.forkSourceIds.has("fork"));
  assert.ok(graph.forkStepIds.has("branch_a") && graph.forkStepIds.has("branch_b"));
});

test("Stage 3: Vixie cron matcher, timezone minute bucket, and shared live-engine utilities", () => {
  // DOM + DOW OR semantics: Jan 15 2026 is Thursday (dow=4)
  const jan15ThuUtc = new Date("2026-01-15T09:30:00Z");
  assert.equal(matchesCron("30 9 15 jan mon", jan15ThuUtc, "UTC"), true, "DOM matches -> OR passes");
  assert.equal(matchesCron("30 9 20 jan thu", jan15ThuUtc, "UTC"), true, "DOW matches -> OR passes");
  assert.equal(matchesCron("30 9 20 jan mon", jan15ThuUtc, "UTC"), false);
  // Sunday wrap-around 5-0 matches Fri/Sat/Sun (Jun 14 2026 is Sunday)
  assert.equal(matchesCron("15 9 * * fri-sun", new Date("2026-06-14T09:15:00Z"), "UTC"), true);
  assert.equal(formatMinuteBucket(new Date("2026-06-14T23:45:00Z"), "Asia/Seoul"), "2026-06-15 08:45");

  assert.equal(globToRegExp("Feature_*.md").test("Feature_42.md"), true);
  assert.equal(globToRegExp("Feature_*.md").test("Other_42.md"), false);
  assert.deepEqual(parseGitLogCommits("abc123\tfeat: x\ndef456 fix y"), [
    { sha: "abc123", subject: "feat: x" },
    { sha: "def456", subject: "fix y" },
  ]);
  const subCands = resolveSubworkflowCandidates("review", { baseDir: "/wf", cwd: "/repo", repoRoot: "/tool" });
  assert.ok(subCands.includes("/wf/review.yaml") && subCands.includes("/repo/.agenticWorkflows/review.yaml"));
});

test("Stage 3: buildProviderInvocation and canonical checkpoint normalization", () => {
  const step = { id: "s1", executor: { agent: "reviewer", model: "opus", effort: "high" } };
  const kiroInv = buildProviderInvocation("kiro", "/usr/local/bin/kiro-cli", step, "Do review", {
    shortName: "Kiro",
    efforts: ["low", "medium", "high"],
  }, { headlessDirect: true });
  assert.equal(kiroInv.kind, "kiro");
  assert.ok(kiroInv.argv.includes("--no-interactive") && kiroInv.argv.includes("--trust-all-tools"));

  const aliasInv = buildProviderInvocation("claude-code", "claude", { executor: { model: "sonnet-latest", effort: "medium" } }, "Hi", {
    shortName: "Claude",
    models: ["claude-sonnet-4-5"],
    modelAliasMap: { "sonnet-latest": "claude-sonnet-4-5" },
    efforts: ["low", "medium", "high"],
  }, { headlessDirect: true });
  assert.equal(aliasInv.model, "claude-sonnet-4-5");
  assert.equal(aliasInv.warnings.length, 0);

  const warnInv = buildProviderInvocation("claude-code", "claude", { executor: { model: "unknown-x" } }, "Hi", {
    shortName: "Claude",
    models: ["claude-sonnet-4-5"],
  });
  assert.equal(warnInv.model, "");
  assert.equal(warnInv.warnings.length, 1);

  const legCp = normalizeCheckpoint({
    runId: "r1",
    workflowId: "wf1",
    status: "done",
    stepTerminals: { plan: { agentId: "a1" } },
    edgeRetryCounts: { "a->b": 2 },
  });
  assert.equal(legCp.status, "completed");
  assert.deepEqual(legCp.stepAgents, { plan: { agentId: "a1" } });
  assert.deepEqual(legCp.retryCounts, { "a->b": 2 });

  const canon = createCheckpointPayload({
    workflowId: "wf1",
    runId: "r2",
    status: "done",
    retryCounts: new Map([["e1", 1]]),
    completedSteps: new Set(["plan"]),
  });
  assert.equal(canon.status, "completed");
  assert.deepEqual(canon.completedSteps, ["plan"]);
  assert.deepEqual(canon.retryCounts, { e1: 1 });
  assert.equal("edgeRetryCounts" in canon, false);
});

test("Stage 3: core/flow-layout.js produces 0-hex layouts, DAG layers, and labels", () => {
  assert.equal(CARD_W, 264);
  assert.equal(CARD_H, 152);
  const wf = {
    steps: [
      { id: "start", name: "Start", trigger: { type: "manual" }, transitions: { on_pass: [{ parallel: ["a", "b"] }] } },
      { id: "a", name: "Branch A", transitions: { on_pass: { goto: "join" } } },
      { id: "b", name: "Branch B", transitions: { on_pass: { goto: "join" }, on_fail: { goto: "b", bounds: { max: 2 } } } },
      { id: "join", name: "Join", trigger: { type: "after_step", from: ["a", "b"], join: "all" }, transitions: { on_pass: { goto: "END" } } },
    ],
  };
  const ranks = computeWorkflowStepRanks(wf.steps);
  assert.equal(ranks.labelByStep.get("start"), "1");
  assert.equal(ranks.labelByStep.get("a"), "2A");
  assert.equal(ranks.labelByStep.get("b"), "2B");
  const layers = computeDagLayers(wf.steps);
  assert.equal(layers.length, 3);
  assert.deepEqual(layers[1].map((s) => s.id), ["a", "b"]);

  const layoutTD = buildFlowLayout(wf, "TD");
  const layoutLR = buildFlowLayout(wf, "LR", { viewMode: "yaml" });
  assert.equal(layoutTD.nodes.length, 4);
  assert.ok(layoutTD.totalWidth > 0 && layoutLR.totalHeight > 0);
  assert.equal(/#[0-9a-f]{3,8}/i.test(JSON.stringify(layoutTD)), false, "flow-layout output must contain 0 hex colors");
});

test("Stage 3: canonical A2UI/OpenUI compilers and generateInstallPlan across runtimes", () => {
  const wf = {
    specVersion: "0.4",
    kind: "AgenticWorkflow",
    metadata: { id: "demo-stage3", name: "Demo Stage 3" },
    workspace: { variables: ["ticket_id"] },
    steps: [
      { id: "plan", name: "Plan", trigger: { type: "manual" }, executor: { agent: "planner", modelPolicy: "reasoning", effort: "high" }, outputs: [{ name: "plan_{ticket_id}.md" }], transitions: { on_pass: { goto: "END" } } },
    ],
  };
  const envelopes = compileWorkflowToA2UIEnvelopes(wf);
  assert.equal(envelopes.length, 3);
  assert.equal(envelopes[0].createSurface.surfaceId, "demo-stage3");
  const openui = compileWorkflowToOpenUILang(wf);
  assert.ok(openui.includes('VariableInput("ticket_id"'));
  const libSpec = compileOpenUILibrarySpec(wf);
  assert.equal(libSpec.root, "Stack");

  assert.equal(normalizeRuntimeId("gemini"), "antigravity");
  assert.equal(normalizeRuntimeId("Kiro CLI"), "kiro");
  for (const rtId of ["claude-code", "kiro", "hermes", "antigravity"]) {
    const profile = RUNTIME_PROFILES[rtId];
    const plan = generateInstallPlan(wf, "specVersion: \"0.4\"\n", profile, { runtimes: RUNTIME_PROFILES });
    assert.ok(plan.files.some((f) => f.path.endsWith(".yaml")));
    assert.ok(plan.files.some((f) => f.path.includes("plan")));
  }
  const merged = mergeMarkedSection("# Doc\n", "awf:demo", "Hello");
  assert.ok(merged.includes("<!-- awf:demo:start -->"));
  const mergedAgain = mergeMarkedSection(merged, "awf:demo", "Updated");
  assert.equal(mergedAgain.includes("Hello"), false);
  assert.ok(mergedAgain.includes("Updated"));
});

test("Stage 4: env-parsers, live-engine policy constants, and safe CLI module imports", async () => {
  assert.deepEqual(dedupeStringList([" a ", "b", "a", "", null, "b"]), ["a", "b"]);

  const kiroParsed = parseKiroListModelsOutput(
    "* claude-sonnet-4.5 (default)\n- claude-opus-4\n  auto\n"
  );
  assert.deepEqual(kiroParsed.models, ["claude-sonnet-4.5", "claude-opus-4", "auto"]);
  assert.equal(kiroParsed.defaultModel, "claude-sonnet-4.5");

  const fm = parseFrontmatter("---\nname: \"planner\"\ndescription: Design spec\nmodel: sonnet\n---\n# Body\n");
  assert.equal(fm.name, "planner");
  assert.equal(fm.description, "Design spec");
  assert.equal(fm.model, "sonnet");

  const metaMd = parseAgentFileMeta("---\nname: reviewer\nmodel: opus\n---\nReviews PRs", "ignored.md");
  assert.equal(metaMd.name, "reviewer");
  assert.equal(metaMd.model, "opus");
  const metaJson = parseAgentFileMeta('{"name":"coder","description":"Writes code","model":"gpt-5"}', "fallback.json");
  assert.equal(metaJson.name, "coder");

  assert.equal(cleanWorkspaceVarName(" ${ticket_id} "), "ticket_id");
  assert.equal(cleanWorkspaceVarName("{branch_name}"), "branch_name");

  const acc = { assignees: [], variables: [], variableOptions: {} };
  const okCfg = parseWorkspaceListFile(
    JSON.stringify({ assignees: ["alice", "alice"], variables: ["{ticket_id}"], variableOptions: { env: ["dev", "prod"] } }),
    "config.json",
    "config",
    acc
  );
  assert.equal(okCfg, true);
  assert.deepEqual(dedupeStringList(acc.assignees), ["alice"]);
  assert.deepEqual(dedupeStringList(acc.variables), ["ticket_id", "env"]);
  assert.deepEqual(acc.variableOptions.env, ["dev", "prod"]);

  assert.equal(DEFAULT_SHELL_GATE_TIMEOUT_MS, 60000);
  assert.equal(DEFAULT_STEP_TIMEOUT_SEC, 300);
  assert.equal(MAX_TOTAL_EXECUTIONS, 200);

  const skillMod = await import("./install-skill.mjs");
  const herdrInstallMod = await import("./install-herdr-mods.mjs");
  assert.equal(typeof skillMod, "object");
  assert.equal(typeof herdrInstallMod, "object");
});

test("Stage 4: herdr-shared-ui palette & status helpers contain zero transparent strings", () => {
  const defaultPal = getHerdrPalette({});
  const themedPal = getHerdrPalette({
    background: "#101216",
    foreground: "#eef2f6",
    accent: "#2288ff",
    idle: "#00cc88",
    working: "#44aaff",
    blocked: "#ffaa00",
    ansi1: "#ff4455",
  });
  assert.equal(themedPal.bg, "#101216");
  assert.equal(themedPal.fg, "#eef2f6");
  assert.equal(themedPal.accent, "#2288ff");
  assert.equal(themedPal.success, "#00cc88");
  assert.equal(themedPal.warning, "#ffaa00");
  assert.equal(themedPal.danger, "#ff4455");

  const tones = getFlowToneColors(defaultPal);
  assert.equal(tones.stroke.fail, defaultPal.danger);
  assert.equal(tones.stroke.skip, defaultPal.skip);
  const pills = getFlowPillStyles(defaultPal);
  assert.equal(pills.start.bg, defaultPal.surfaceAlt);
  assert.equal(pills.abort.border, defaultPal.danger);

  assert.equal(getStepStatusStyle("running", themedPal).badge?.text, "● Running");
  assert.equal(getStepStatusStyle("blocked", themedPal).badge?.text, "⚠ Input");
  assert.equal(getStepStatusStyle("passed", themedPal).badge?.text, "✓ Pass");
  assert.equal(getStepStatusStyle("failed", themedPal).badge?.text, "✕ Fail");
  assert.equal(getStepStatusStyle("waiting_human", themedPal, { isEscalated: true }).badge?.text, "Escalate?");
  assert.equal(getStepStatusStyle("waiting_human", themedPal, { isEscalated: false }).badge?.text, "Approve?");
  assert.equal(getStepStatusStyle("idle", themedPal, { hasHumanGate: true }).badge?.text, "Human Gate");
  assert.equal(getStepStatusStyle("idle", themedPal, { hasGate: true }).badge?.text, "Gate");
  assert.equal(getStepStatusStyle("idle", themedPal, { isSelected: true }).borderColor, themedPal.accent);

  const herdrUiSource = fs.readFileSync(path.join(ROOT, "core", "herdr-shared-ui.js"), "utf8");
  assert.equal(/transparent/i.test(herdrUiSource), false);
  assert.equal(/transparent/i.test(JSON.stringify({ defaultPal, themedPal, tones, pills })), false);
});

test("Per-step executor.provider override, alias matching, Paseo/map profile resolution, validation, and escalate.provider", async () => {
  const stepExplicit = { id: "review", executor: { provider: "codex", effort: "high" } };
  const stepInherit = { id: "impl", executor: { provider: "default", effort: "medium" } };
  const stepAlias = { id: "qa", executor: { runtime: "agy", effort: "high" } };
  const stepCustom = { id: "custom", executor: { provider: "my-private-host", effort: "medium" } };

  assert.equal(getStepExecutorProvider(stepExplicit), "codex");
  assert.equal(getStepExecutorProvider(stepInherit), "");
  assert.equal(getStepExecutorProvider(stepAlias), "agy");
  assert.equal(getStepExecutorProvider(stepCustom), "my-private-host");

  const runtimesMap = {
    "claude-code": { id: "claude-code", name: "Claude Code", shortName: "Claude Code", efforts: ["low", "medium", "high", "ultracode"], models: ["sonnet", "opus"] },
    codex: { id: "codex", name: "OpenAI Codex CLI", shortName: "Codex", efforts: ["none", "minimal", "low", "medium", "high", "xhigh"], models: ["gpt-5.4"] },
    antigravity: { id: "antigravity", name: "Antigravity", shortName: "Antigravity", efforts: ["low", "medium", "high", "xhigh"], models: [] },
    kiro: { id: "kiro", name: "Kiro", shortName: "Kiro", efforts: ["low", "medium", "high"], models: ["claude-sonnet-4.5"] },
  };
  const paseoList = [
    { id: "claude", name: "Claude Code", available: true, models: ["claude-sonnet"], efforts: ["low", "medium", "high"] },
    { id: "codex", name: "Codex", available: true, models: ["gpt-5.4"], efforts: ["low", "medium", "high", "xhigh"] },
  ];

  // Live-engine alias & unmatched preservation
  const res1 = resolveStepProviderId({ id: "a", executor: { provider: "claude-code" } }, "codex", paseoList);
  assert.deepEqual(res1, { requested: "claude-code", resolvedId: "claude", explicit: true, matched: true });
  const res2 = resolveStepProviderId({ id: "b", executor: { provider: "agy" } }, "codex", Object.values(runtimesMap));
  assert.deepEqual(res2, { requested: "agy", resolvedId: "antigravity", explicit: true, matched: true });
  const res3 = resolveStepProviderId({ id: "c", executor: { provider: "kiro-cli" } }, "claude-code", Object.values(runtimesMap));
  assert.deepEqual(res3, { requested: "kiro-cli", resolvedId: "kiro", explicit: true, matched: true });
  const res4 = resolveStepProviderId(stepCustom, "claude-code", Object.values(runtimesMap));
  assert.deepEqual(res4, { requested: "my-private-host", resolvedId: "my-private-host", explicit: true, matched: false });
  const res5 = resolveStepProviderId(stepInherit, "claude-code", Object.values(runtimesMap));
  assert.deepEqual(res5, { requested: "claude-code", resolvedId: "claude-code", explicit: false, matched: true });

  // Builder-core map + Paseo list profile resolution + badge formatting
  const profCodex = resolveStepRuntimeProfile(stepExplicit, "claude-code", runtimesMap);
  assert.equal(profCodex.runtimeId, "codex");
  assert.equal(profCodex.profile?.shortName, "Codex");
  assert.equal(profCodex.explicit, true);
  assert.equal(profCodex.matched, true);

  const profPaseo = resolveStepRuntimeProfile({ id: "s", executor: { provider: "claude-code" } }, "codex", paseoList);
  assert.equal(profPaseo.runtimeId, "claude");
  assert.equal(profPaseo.profile?.name, "Claude Code");

  assert.equal(formatStepProviderBadge(stepExplicit, runtimesMap), "Codex");
  assert.equal(formatStepProviderBadge(stepInherit, runtimesMap), "");
  assert.equal(formatStepProviderBadge(stepCustom, runtimesMap), "my-private-host");

  // Escalation carries escalate.provider
  const escalated = resolveEscalatedExecutor(
    { id: "impl", executor: { provider: "kiro", model: "claude-sonnet-4.5", effort: "medium" } },
    { escalate: { provider: "claude-code", model: "opus", effort: "+1" } },
    runtimesMap["claude-code"]
  );
  assert.equal(escalated.provider, "claude-code");
  assert.equal(escalated.model, "opus");
  assert.equal(escalated.effort, "high");

  // Strict per-step effort validation against step's own executor.provider
  const { validateWorkflowDoc: coreValidate } = await import("../core/yaml-core.js");
  const { RUNTIME_PROFILES: PROFILES, SPEC_VERSION: SV, ALLOWED_TOP_KEYS, ALLOWED_STEP_KEYS, ALLOWED_TRIGGER_TYPES, ALLOWED_VER_TYPES, ALLOWED_MODEL_POLICIES, ALLOWED_EFFORTS, ESCALATE_EFFORTS, STEP_ID_PATTERN, TERMINAL_STATES } = await import("../core/spec-meta.js");
  const mixedDoc = {
    specVersion: SV,
    kind: "AgenticWorkflow",
    metadata: { id: "mixed-providers", name: "Mixed Providers" },
    steps: [
      {
        id: "implement",
        trigger: { type: "manual" },
        executor: { provider: "claude-code", agent: "coder", model: "opus", effort: "ultracode" },
        instructions: "Implement on Claude Code with ultracode.",
        transitions: { on_pass: { goto: "review" } },
      },
      {
        id: "review",
        trigger: { type: "after_step", from: ["implement"] },
        executor: { provider: "codex", agent: "reviewer", model: "gpt-5.4", effort: "xhigh" },
        instructions: "Review on Codex with xhigh.",
        transitions: { on_pass: { goto: "END" } },
      },
    ],
  };
  const diags = coreValidate(mixedDoc, {
    registry: { runtimes: PROFILES },
    runtimeId: "codex", // Global default is codex (which does NOT have ultracode), but implement overrides to claude-code!
    allowedTopKeys: ALLOWED_TOP_KEYS,
    allowedStepKeys: ALLOWED_STEP_KEYS,
    allowedTriggerTypes: ALLOWED_TRIGGER_TYPES,
    allowedVerTypes: ALLOWED_VER_TYPES,
    allowedModelPolicies: ALLOWED_MODEL_POLICIES,
    allowedEfforts: ALLOWED_EFFORTS,
    escalateEfforts: ESCALATE_EFFORTS,
    stepIdPattern: STEP_ID_PATTERN,
    terminalStates: TERMINAL_STATES,
  });
  assert.equal(diags.filter((d) => d.code === "W_RUNTIME_EFFORT_FALLBACK").length, 0, `Unexpected effort fallback warning: ${JSON.stringify(diags)}`);
  assert.equal(diags.filter((d) => d.severity === "error").length, 0, `Unexpected validation error: ${JSON.stringify(diags)}`);

  // Schema validator accepts executor.provider + escalate.provider
  const { validateWorkflowDoc: strictSchemaValidate } = await import("./validate-workflow.mjs");
  const strictDoc = {
    ...mixedDoc,
    steps: [
      mixedDoc.steps[0],
      {
        ...mixedDoc.steps[1],
        transitions: {
          on_pass: { goto: "END" },
          on_fail: { goto: "implement", bounds: { max: 2 }, escalate: { provider: "claude-code", effort: "ultracode" }, onExhausted: { goto: "HUMAN_ESCALATION" } },
        },
      },
    ],
  };
  const strictDiags = strictSchemaValidate(strictDoc, { strict: true });
  const strictErrors = strictDiags.filter((d) => d.severity === "error");
  assert.equal(strictErrors.length, 0, `Schema/strict validation errors: ${JSON.stringify(strictErrors)}`);

  const emptyProvDoc = {
    ...mixedDoc,
    steps: [
      { ...mixedDoc.steps[0], executor: { provider: "", effort: "medium" } },
      mixedDoc.steps[1],
    ],
  };
  const emptyProvDiags = coreValidate(emptyProvDoc, {
    registry: { runtimes: PROFILES },
    runtimeId: "codex",
    allowedTopKeys: ALLOWED_TOP_KEYS,
    allowedStepKeys: ALLOWED_STEP_KEYS,
    allowedTriggerTypes: ALLOWED_TRIGGER_TYPES,
    allowedVerTypes: ALLOWED_VER_TYPES,
    allowedModelPolicies: ALLOWED_MODEL_POLICIES,
    allowedEfforts: ALLOWED_EFFORTS,
    escalateEfforts: ESCALATE_EFFORTS,
    stepIdPattern: STEP_ID_PATTERN,
    terminalStates: TERMINAL_STATES,
  });
  assert.ok(emptyProvDiags.some((d) => d.code === "E_EXECUTOR_PROVIDER"));
});

test("core/ single source of truth is 100% synced to Web, Herdr, and Paseo (no drift)", async () => {
  const res = syncCore({ checkOnly: true, quiet: true });
  assert.equal(res.ok, true, `Out-of-sync targets: ${res.drifted.join(", ")}. Run node scripts/sync-core.mjs`);
});

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

let passed = 0;
let failed = 0;

for (const t of tests) {
  try {
    await t.fn();
    passed += 1;
    console.log(`  PASS  ${t.name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL  ${t.name}`);
    console.error(`        ${err?.stack || err}`);
  }
}

console.log(`\nResults: ${passed} passed, ${failed} failed (${tests.length} total)`);
if (failed > 0) process.exit(1);
