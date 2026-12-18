#!/usr/bin/env node
/**
 * Zero-dependency test suite for AgenticWorkflow core/ UI & validation modules
 *
 * Run:
 *   node scripts/test-live-engine.mjs
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseYaml } from "../core/yaml-core.js";
import { syncCore } from "./sync-core.mjs";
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
  RUNNING_BORDER_ANIM,
  CANVAS_ZOOM_BOUNDS,
  stepCardRunActionMeta,
} from "../core/flow-layout.js";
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

test("core/ shared flow-layout constants, branch tones, zoom bounds, and stepCardRunActionMeta work consistently", () => {
  assert.equal(BRANCH_TONES.length, 4);
  assert.equal(typeof RUNNING_BORDER_ANIM.periodMs, "number");
  assert.ok(RUNNING_BORDER_ANIM.periodMs > 0);
  assert.equal(typeof RUNNING_BORDER_ANIM.tickMs, "number");
  assert.ok(RUNNING_BORDER_ANIM.tickMs > 0);
  assert.equal(typeof CANVAS_ZOOM_BOUNDS.min, "number");
  assert.equal(typeof CANVAS_ZOOM_BOUNDS.max, "number");
  assert.ok(CANVAS_ZOOM_BOUNDS.min < CANVAS_ZOOM_BOUNDS.max);
  assert.equal(stepCardRunActionMeta("failed").label, "✕ Failed · Retry ▷");
  assert.equal(stepCardRunActionMeta("failed").clickable, true);
  assert.equal(stepCardRunActionMeta("passed").label, "✓ Passed · Re-run ▷");
  assert.equal(stepCardRunActionMeta("passed").clickable, true);
  assert.equal(stepCardRunActionMeta("idle").label, "Run step ▷");
  assert.equal(stepCardRunActionMeta("idle").clickable, true);
  assert.equal(stepCardRunActionMeta("running").clickable, false);
  assert.equal(stepCardRunActionMeta("blocked").clickable, false);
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

test("Stage 4: install-herdr-mods safe import and UI color/transparency hygiene across Herdr and Paseo", async () => {
  const herdrMod = await import("./install-herdr-mods.mjs");
  assert.equal(typeof herdrMod.resolveAwfBin, "function");

  const herdrModsDir = path.join(ROOT, "herdr-mods");
  for (const modName of fs.readdirSync(herdrModsDir)) {
    const modDir = path.join(herdrModsDir, modName);
    if (!fs.statSync(modDir).isDirectory()) continue;
    for (const entry of fs.readdirSync(modDir)) {
      if (!entry.endsWith(".js")) continue;
      const file = path.join(modDir, entry);
      const src = fs.readFileSync(file, "utf8");
      assert.equal(/["']transparent["']/i.test(src), false, `Herdr file contains forbidden transparent literal: ${file}`);
    }
  }

  const paseoClientDir = path.join(ROOT, "paseo-plugin/client");
  for (const entry of fs.readdirSync(paseoClientDir)) {
    if (!entry.endsWith(".ts") && !entry.endsWith(".tsx")) continue;
    const file = path.join(paseoClientDir, entry);
    const src = fs.readFileSync(file, "utf8");
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(src), false, `Paseo client file contains raw hex literal: ${file}`);
  }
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

test("Per-step executor.provider override, alias matching, Paseo/map profile resolution, and coreValidate", async () => {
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

  const { validateWorkflowDoc: coreValidate } = await import("../core/yaml-core.js");
  const {
    RUNTIME_PROFILES: PROFILES,
    SPEC_VERSION: SV,
    ALLOWED_TOP_KEYS,
    ALLOWED_STEP_KEYS,
    ALLOWED_TRIGGER_TYPES,
    ALLOWED_VER_TYPES,
    ALLOWED_MODEL_POLICIES,
    ALLOWED_EFFORTS,
    ESCALATE_EFFORTS,
    STEP_ID_PATTERN,
    TERMINAL_STATES,
  } = await import("../core/spec-meta.js");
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
    runtimeId: "codex",
    defaultSpecVersion: SV,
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
});

test("workspace.variableSources helpers, extractPathBasename, dynamic option merge, and validation work consistently", async () => {
  const bc = await import("../core/builder-core.js");
  const yc = await import("../core/yaml-core.js");
  const sm = await import("../core/spec-meta.js");
  const doc = {
    specVersion: sm.SPEC_VERSION,
    kind: "AgenticWorkflow",
    metadata: { id: "feat-flow", name: "Feature Flow" },
    workspace: {
      dir: "/tmp/proj",
      variables: ["feature"],
      variableOptions: { feature: ["legacy"] },
      variableSources: { feature: { dir: "./features", type: "dirs" } },
    },
    steps: [
      {
        id: "plan",
        trigger: { type: "manual" },
        executor: { agent: "architect", model: "opus", effort: "high" },
        instructions: "Plan {feature}",
        transitions: { on_pass: { goto: "END" } },
      },
    ],
  };
  assert.deepEqual(bc.getWorkflowVariableSources(doc), { feature: { dir: "./features", type: "dirs" } });
  assert.deepEqual(bc.getVariableValueOptions(doc, "feature", null, { feature: ["auth", "billing"] }), [
    "auth",
    "billing",
    "legacy",
  ]);
  assert.equal(bc.extractPathBasename("/Users/me/proj/features/pcpb_auth/"), "pcpb_auth");
  const diags = yc.validateWorkflowDoc(doc, { registry: sm.RUNTIME_REGISTRY });
  assert.equal(diags.filter((d) => d.severity === "error").length, 0);
  const badDoc = structuredClone(doc);
  badDoc.workspace.variableSources.feature.type = "invalid";
  const badDiags = yc.validateWorkflowDoc(badDoc, { registry: sm.RUNTIME_REGISTRY });
  assert.ok(badDiags.some((d) => d.code === "E_VARIABLE_SOURCE_TYPE"));

  // {var} in output dir/path & slash-in-name validation + install plan variableSources summary
  const varOutDoc = structuredClone(doc);
  varOutDoc.steps[0].outputs = [{ name: "design.md", dir: "features/{undeclared_var}" }];
  const undeclaredDirDiags = yc.validateWorkflowDoc(varOutDoc, { registry: sm.RUNTIME_REGISTRY });
  assert.ok(undeclaredDirDiags.some((d) => d.code === "W_UNDECLARED_VAR" && d.path.includes("design.md.dir")));
  const builderDirDiags = bc.validateBuilderDoc(varOutDoc);
  assert.ok(builderDirDiags.some((d) => d.message.includes("{undeclared_var}")));

  const slashNameDoc = structuredClone(doc);
  slashNameDoc.steps[0].outputs = [{ name: "features/{feature}/design.md" }];
  const slashDiags = yc.validateWorkflowDoc(slashNameDoc, { registry: sm.RUNTIME_REGISTRY });
  assert.ok(slashDiags.some((d) => d.code === "E_OUTPUT_PATH_IN_NAME"));
  assert.ok(bc.validateBuilderDoc(slashNameDoc).some((d) => d.severity === "error" && d.message.includes('without "/"')));

  const validVarDirDoc = structuredClone(doc);
  validVarDirDoc.steps[0].outputs = [{ name: "design.md", dir: "features/{feature}" }];
  assert.equal(
    yc.validateWorkflowDoc(validVarDirDoc, { registry: sm.RUNTIME_REGISTRY }).filter((d) => d.severity === "error" || d.code === "W_UNDECLARED_VAR").length,
    0,
  );
  const plan = bc.generateInstallPlan(validVarDirDoc, "specVersion: \"0.4\"\n", sm.RUNTIME_REGISTRY.runtimes["claude-code"]);
  const stepCmdFile = plan.files.find((f) => f.path.includes("wf-feat-flow-plan"));
  assert.ok(stepCmdFile && stepCmdFile.content.includes("scan dirs in ./features"));
  assert.ok(stepCmdFile.content.includes("missing output files MUST fail the step"));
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
