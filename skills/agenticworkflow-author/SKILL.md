---
name: agenticworkflow-author
description: Author, design, edit, and validate AgenticWorkflow YAML files (steps, dynamic variables, parallel tracks, for_each fan-out, verification gates, bounded retry loops, and sub-workflows). Use whenever the user asks to create, write, design, convert, modify, or fix an AgenticWorkflow YAML file.
---

# AgenticWorkflow Authoring Skill

Write clean, valid **AgenticWorkflow** (`kind: AgenticWorkflow`) YAML files that pass strict schema/graph validation and open cleanly in AgenticWorkflow Studio. Use the current `specVersion` from `spec/workflow.schema.json`.

## 1. Required top-level skeleton

```yaml
specVersion: "0.4"
kind: AgenticWorkflow
metadata:
  id: my-workflow-id
  name: My Workflow Name
  version: 0.1.0
  description: Short summary of what this workflow does.
orchestration: orchestrator # or: dashboard
workspace:
  dir: "" # Optional default directory for step inputs/outputs
  variables:
    - ticket_id # Dynamic {ticket_id} placeholders used in filenames
    - env
  variableOptions:
    env: [dev, staging, prod] # Optional selectable candidate value list per variable
  assignees:
    - Alice # Optional team roster selectable as step.assignee
steps:
  - id: step_one
    name: Step One
    assignee: Alice # Optional owner selected from workspace.assignees
    trigger:
      type: manual
    inputs:
      - name: input_{ticket_id}.md
        required: true
    executor:
      provider: claude-code # Optional per-step host/provider override (omit to use active default)
      agent: orchestrator   # or a specific agent name
      model: orchestrator   # or a concrete model name
      effort: medium        # none | minimal | low | medium | high | xhigh | max | orchestrator
    verification:
      - id: step_one_approval
        type: human
        message: Approve this step output?
        decisions:
          approve:
            outcome: pass
          reject:
            outcome: fail
    outputs:
      - name: output_{ticket_id}.md
    transitions:
      on_pass:
        goto: END
    instructions: |-
      1. Objective
         - Explain clearly what the agent must do in this step.
      2. Inputs to Read
         - Read `input_{ticket_id}.md`.
      3. Required Outputs
         - Produce `output_{ticket_id}.md`.
```

## 2. Core authoring rules

1. **Step IDs, Names & Assignees**:
   - `id`: unique identifier matching `^[a-zA-Z0-9][a-zA-Z0-9_-]*$` (lowercase snake_case recommended, e.g. `Design Proposal` -> `design_proposal`). Cannot be `END`, `ABORT`, or `HUMAN_ESCALATION`.
   - Do not include step numbers in `name` (use `Implement`, not `1. Implement`).
   - To assign human/team owners per step, define the team roster in `workspace.assignees: [Alice, Bob]` and set `assignee: Alice` on individual steps.
   - To provide selectable candidate lists for variables in Run UIs, add `workspace.variableOptions: { env: [dev, staging, prod] }`. Shared project lists can also be auto-loaded from `agenticworkflow.config.json`, `.agenticWorkflows/config.json`, `.agenticWorkflows/assignees.txt|json`, or `.agenticWorkflows/variables.txt|json`.
2. **Orchestration mode & per-step provider (`orchestration`, `executor.provider`)**:
   - `orchestrator` (default): Allows `agent: orchestrator`, `model: orchestrator`, `effort: orchestrator`, and `type: judge` (AI Review) gates.
   - `dashboard`: Every step MUST specify a concrete `agent`, `model`, and `effort` (no `orchestrator` values), and `type: judge` gates are disallowed.
   - `executor.provider` (optional): Override the AI runtime/provider for an individual step (e.g., `claude-code`, `codex`, `kiro`, `antigravity`) so implementation and review steps can run on different hosts/providers in the same workflow. Omit to inherit the runner's active default provider. Also supports optional `on_fail.escalate.provider` on retry.
3. **Inputs & Outputs (`inputs`, `outputs`)**:
   - Every file `name` MUST include a file extension (e.g. `.md`, `.json`, `.pptx`). Do not use deprecated `type: file/markdown` or `text/markdown`.
   - Pass outputs from a previous step via `from: steps.<prev_step_id>.outputs.<filename>`.
   - To modify an existing input file in place, add `mode: update` on the output entry with the exact same `name`.
   - Code-only steps that produce git commits instead of named files may use `outputs: []`.
   - Retry-only input slots (filled only by `on_fail.inject`) MUST have `required: false` and NO `from` or `source`.
   - Every `{var}` placeholder used in filenames must be declared in `workspace.variables`.
4. **Instructions (`instructions`)**:
   - Every non-sub-workflow step MUST have non-empty `instructions` (use YAML block scalar `|-`).
   - If a step uses `uses: ./path/to/sub-workflow.yaml` (reusable sub-workflow), omit `executor` and `instructions`, and pass parameters via `with: {}`.
5. **Parallel tracks & Joins**:
   - Fork concurrently with `transitions.on_pass.parallel: [step_a, step_b]`.
   - Combine conditional branches with a default parallel fork using a list:
     ```yaml
     transitions:
       on_pass:
         - when: "review.scope == 'test_only'"
           goto: test_analysis
         - default: true
           parallel:
             - design_proposal
             - test_analysis
     ```
   - Converge parallel tracks at a downstream step with `trigger: { type: after_step, from: [track_a_end, track_b_end], join: all }` (`join: all` or `join: any`).
6. **Per-item parallel fan-out (`execution.mode: for_each`)**:
   ```yaml
   execution:
     mode: for_each
     items: steps.plan.outputs.use_cases.md # or: steps.implement.commits
     item_key: "### Use Cases"              # section heading or JSON array key (use "commits" for git commits)
     dependency_field: ""                   # optional, e.g. "depends_on"
     max_concurrency: 3
   ```
   - When a step reads `execution.items` from an upstream file, state the exact required heading/key format in the upstream step's `instructions`.
7. **Verification gates (`verification`)**:
   - `deterministic`: `{ id, type: deterministic, command: "npm test", expectExitCode: 0 }`
   - `judge` (`orchestrator` mode only): `{ id, type: judge, rubric: "..." }`
   - `human`: `{ id, type: human, message: "...", decisions: { approve: { outcome: pass }, reject: { outcome: fail } } }`
   - Gates are optional (`verification: []` is valid).
8. **Bounded retry loops (`transitions.on_fail`)**:
   - Every `on_fail` edge targeting a step ID (not `END`, `ABORT`, or `HUMAN_ESCALATION`) MUST include `bounds: { max: <>=1> }` and `onExhausted: { goto: HUMAN_ESCALATION | ABORT }`.
   - If a step has multiple `on_fail` edges, put a `when` condition on each branch and a final `default: true` fallback.
   - When retrying a step, add `retry_instruction` on the target step if special retry guidance is needed.

## 3. Pre-save validation checklist

Before finishing, verify all of the following (and run `node scripts/validate-workflow.mjs <file> --strict` if inside the AgenticWorkflow repo):

- [ ] `specVersion` (matching `spec/workflow.schema.json`) and `kind: AgenticWorkflow` are set.
- [ ] Every step has a unique `id`, non-empty `instructions` (unless `uses`), and valid `transitions.on_pass` (`goto`, `parallel`, or conditional list).
- [ ] Every `from: steps.<id>.outputs.<name>` references an existing step and output name.
- [ ] Every non-terminal `on_fail` loop has `bounds.max >= 1` and `onExhausted.goto`.
- [ ] Every file `name` has an extension, and every `{var}` is listed in `workspace.variables`.
- [ ] In `dashboard` mode, no step uses `orchestrator` for `agent`/`model`/`effort` and no `type: judge` gate exists.
