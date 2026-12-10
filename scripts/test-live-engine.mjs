#!/usr/bin/env node
/**
 * Zero-dependency test suite for herdr-mods/agenticworkflow-canvas/live-engine.js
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
import { listMatches as runnerListMatches } from "./workflow-runner.mjs";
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
} from "../herdr-mods/agenticworkflow-canvas/live-engine.js";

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
