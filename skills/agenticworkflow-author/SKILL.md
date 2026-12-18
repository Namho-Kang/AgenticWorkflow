---
name: agenticworkflow-author
description: Author, design, edit, and validate AgenticWorkflow YAML files (steps, dynamic variables & folder/file variableSources, parallel tracks, for_each fan-out, verification gates, bounded retry loops, per-step providers, and sub-workflows). Use whenever the user asks to create, write, design, convert, modify, or fix an AgenticWorkflow YAML file.
---

# AgenticWorkflow Authoring Skill

Write clean, valid **AgenticWorkflow** (`kind: AgenticWorkflow`) YAML files that pass strict schema/graph validation and open cleanly in AgenticWorkflow Studio, Herdr, and Paseo. Use the current `specVersion` from `spec/workflow.schema.json`.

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
  dir: "" # Optional default directory for step inputs/outputs (may include {var}, e.g. features/{feature})
  variables:
    - feature    # Dynamic {feature} placeholder used in filenames or dir/path
    - ticket_id  # Dynamic {ticket_id} placeholder
    - env
  variableSources:
    feature:
      dir: ./features       # Dynamically scans folder/file names into selectable variable options
      type: dirs            # dirs | files | entries (default: dirs)
      # pattern: "*"        # Optional glob filter (e.g. "*.md")
      # stripExtension: false
  variableOptions:
    env: [dev, staging, prod] # Optional static candidate value list per variable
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
        dir: features/{feature} # Optional per-artifact folder override (supports {var})
        required: true
    executor:
      provider: claude-code # Optional per-step host/provider override (omit to use active default)
      agent: orchestrator   # or a specific agent name
      model: orchestrator   # or a concrete model name
      effort: medium        # none | minimal | low | medium | high | xhigh | max | orchestrator
      # budget:
      #   timeoutSec: 0     # Omit or 0 for unlimited (default). Set > 0 only when an explicit timeout is needed.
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
        dir: features/{feature} # Resolves to features/{feature}/output_{ticket_id}.md on disk
    transitions:
      on_pass:
        goto: END
    instructions: |-
      1. Objective
         - Explain clearly what the agent must do in this step.
      2. Inputs to Read
         - Read `input_{ticket_id}.md` in `features/{feature}`.
      3. Required Outputs
         - Produce `output_{ticket_id}.md` in `features/{feature}`.
```

## 2. Core authoring rules

1. **Step IDs, Names, Variables & Assignees**:
   - `id`: unique identifier matching `^[a-zA-Z0-9][a-zA-Z0-9_-]*$` (lowercase snake_case recommended, e.g. `Design Proposal` -> `design_proposal`). Cannot be `END`, `ABORT`, or `HUMAN_ESCALATION`.
   - Do not include step numbers in `name` (use `Implement`, not `1. Implement`).
   - **Dynamic directory/file variable scanning (`workspace.variableSources`)**: When a variable should match existing project subfolders or files (e.g. feature folders under `./features`), declare the variable in `workspace.variables` and configure `workspace.variableSources.<var>: { dir: "./features", type: "dirs" }` (`type`: `dirs` | `files` | `entries`, optional `pattern` and `stripExtension`).
   - **Static variable choices (`workspace.variableOptions`)**: Add `workspace.variableOptions: { env: [dev, staging, prod] }` for fixed dropdown options. Shared project lists can also be auto-loaded from `agenticworkflow.config.json`, `.agenticWorkflows/config.json`, `.agenticWorkflows/assignees.txt|json`, or `.agenticWorkflows/variables.txt|json`.
   - **Assignees**: Define team owners in `workspace.assignees: [Alice, Bob]` and set `assignee: Alice` on individual steps.
2. **Orchestration mode, per-step provider & timeout policy (`orchestration`, `executor`)**:
   - `orchestrator` (default): Allows `agent: orchestrator`, `model: orchestrator`, `effort: orchestrator`, and `type: judge` (AI Review) gates.
   - `dashboard`: Every step MUST specify a concrete `agent`, `model`, and `effort` (no `orchestrator` values), and `type: judge` gates are disallowed.
   - `executor.provider` (optional): Override the AI runtime/provider for an individual step (e.g., `claude-code`, `codex`, `kiro`, `antigravity`, `opencode`, `hermes`) so implementation and review steps can run on different hosts/providers in the same workflow. Omit to inherit the runner's active default provider. Also supports optional `on_fail.escalate.provider` on retry.
   - `executor.budget.timeoutSec` (optional): Execution time is **unlimited by default** when `budget.timeoutSec` is omitted or `0`. Never hardcode an arbitrary 5-minute (`300`) timeout unless the user explicitly wants a step timeout.
3. **Inputs & Outputs — including `{var}` in filenames and folder paths (`inputs`, `outputs`)**:
   - Every artifact `name` MUST be a **filename with a file extension** (e.g. `design.md`, `FS_-_{pcpb_id}.pptx`, `report_{env}.json`) and **MUST NOT contain `/` path separators** (because downstream steps reference it as `from: steps.<prev_step_id>.outputs.<name>`). Do not use deprecated `type: file/markdown` or `text/markdown`.
   - **Three valid ways to include `{var}` in `outputs` (and `inputs`)**:
     1. **In the filename (`name`)**:
        ```yaml
        outputs:
          - name: Design_Proposal_{feature}.md
        ```
     2. **In the directory (`dir` on the artifact, or `workspace.dir` for the whole workflow)**:
        ```yaml
        outputs:
          - name: design.md
            dir: features/{feature} # Saves to features/{feature}/design.md
        ```
     3. **In an explicit file path (`path`)**:
        ```yaml
        outputs:
          - name: design.md
            path: docs/{feature}/design.md
        ```
   - Every `{var}` placeholder used in `workspace.dir` or in any input/output `name`, `dir`, or `path` MUST be declared in `workspace.variables`.
   - Pass outputs from a previous step via `from: steps.<prev_step_id>.outputs.<name>` (using the upstream output's `name`, e.g. `steps.design_step.outputs.design.md`).
   - To modify an existing input file in place, add `mode: update` on the output entry with the exact same `name`.
   - **Strict live output & contract verification**: In `live` runs, the runtime verifies that **every** file declared in `step.outputs`:
     1. Exists as a regular file on disk and is **non-empty** (0-byte files, whitespace-only text files, directories, invalid JSON, and empty JSON `[]` / `{}` / `null` fail unless `allowEmpty: true`).
     2. Is **freshly written/updated** in this step (a stale untouched file left over from a previous run with identical mtime, size, and content hash fails unless `allowUnchanged: true`).
     3. Satisfies any declared output contract fields: `minBytes`, `minItems`, `maxItems`, `itemKey`, and `requiredSections` (e.g., `minItems: 3` + `itemKey: hypotheses` guarantees at least 3 hypotheses exist).
     4. Automatically satisfies any downstream `for_each` step consuming `steps.<step_id>.outputs.<name>` (at least `min_items`, default `1`, and at most `max_items`).
     Only declare files in `outputs` that the step's `instructions` explicitly require writing to disk, and use `outputs: []` for code-only steps that produce git commits instead of named artifact files.
   - Retry-only input slots (filled only by `on_fail.inject`) MUST have `required: false` and NO `from` or `source`. Required disk inputs (`required != false` without `source`) are checked before step execution in `live` mode and must exist and be non-empty (unless `allowEmpty: true`).
4. **Instructions (`instructions`)**:
   - Every non-sub-workflow step MUST have non-empty `instructions` (use YAML block scalar `|-`) that clearly state the exact output filenames/paths (including `{var}` placeholders when used) the agent must write to disk before finishing.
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
     min_items: 1                           # optional (default 1 in live mode; set 0 to allow empty)
     max_items: 20                          # optional upper bound on item count
   ```
   - When a step reads `execution.items` from an upstream file, state the exact required heading/key format in the upstream step's `instructions`. In `live` mode, `for_each` fails if fewer than `min_items` (default `1`) or more than `max_items` items are extracted.
   - **Combining `for_each` + `uses:` (run a sub-workflow once per item / UC)**: You can combine `execution.mode: for_each` with `uses: ./sub-workflow.yaml` and `with:`! Each item receives `{item.id}`, `{item.label}`, `{item.raw}`, `{item.i}`, `{item.total}` (plus `item_id`, `item_label`, `item_index`, `item_total`, `item` variables automatically), and `with:` maps them into sub-workflow variables (e.g. `with: { uc_id: "{item.id}", uc_title: "{item.label}" }`). Per-item outputs can also use `{item.id}` in `name`/`dir`/`path`.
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

Before finishing, verify all of the following (and run `awf validate <file> --strict` if `awf` is installed):

- [ ] `specVersion` (matching `spec/workflow.schema.json`) and `kind: AgenticWorkflow` are set.
- [ ] Every step has a unique `id`, non-empty `instructions` (unless `uses`), and valid `transitions.on_pass` (`goto`, `parallel`, or conditional list).
- [ ] Every `from: steps.<id>.outputs.<name>` references an existing step and output `name`.
- [ ] Every non-terminal `on_fail` loop has `bounds.max >= 1` and `onExhausted.goto`.
- [ ] Every artifact `name` is a filename with an extension (no `/`), folder paths use `dir` / `path` / `workspace.dir`, and every `{var}` used in `workspace.dir` or artifact `name`/`dir`/`path` is listed in `workspace.variables`.
- [ ] In `dashboard` mode, no step uses `orchestrator` for `agent`/`model`/`effort` and no `type: judge` gate exists.
