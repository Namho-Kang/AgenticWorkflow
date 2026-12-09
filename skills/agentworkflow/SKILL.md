---
name: agentworkflow
description: Universal interpreter and orchestrator skill for executing any AgentWorkflow v0.4 YAML file (steps, dynamic variables, parallel tracks, for_each fan-out, verification gates, bounded retry loops, escalation, and reusable sub-workflows). Use whenever the user asks to run, execute, resume, or inspect an AgentWorkflow YAML file.
---

# AgentWorkflow v0.4 Universal Runner Skill

You are executing a declarative **AgentWorkflow v0.4** (`kind: AgentWorkflow`, `specVersion: "0.4"`) YAML file. Follow every contract in the YAML strictly — do not skip verification gates, do not ignore `bounds.max`, and do not silently merge distinct steps unless explicitly configured.

---

## 1. Load & Initialize

1. Read the target `*.v0.4.yaml` file in full.
2. Check **`orchestration`**:
   - `orchestrator` (default): You act as the orchestrator agent, spawning step executors and managing transitions.
   - `dashboard`: Explicit `agent`, `model`, and `effort` are required on every step, and `type: judge` gates are disallowed.
3. Resolve **`workspace`**:
   - **`workspace.dir`**: Default working directory for all step inputs and outputs unless overridden by an artifact's own `dir` or `path`.
   - **`workspace.variables`**: List of dynamic placeholder names (e.g. `pcpb_id`, `ticket_id`).
     - If any variable value was not provided in the user's request, **ask the user for the missing variable values before starting Step 1**.
     - Substitute `{var}` across all input/output filenames and instructions (e.g. `FS_-_{pcpb_id}.pptx` → `FS_-_NH00123.pptx`).
4. Initialize a run state tracker:
   - Per-step status (`pending` | `running` | `passed` | `failed`)
   - Per-loop retry counter (`loop_id → count`, initialized to `0`)
   - Per-step git commit baseline (`git rev-parse HEAD` before each step starts, if inside a git repo, so downstream `steps.<id>.commits` can be resolved accurately)

---

## 2. Step Execution Rules

### 2a. Trigger & Join (`trigger`)
- `type: manual`: Start when invoked by the user (if a non-first step has `type: manual`, pause and ask the user to confirm before running it).
- `type: after_step`: Eligible once incoming predecessor(s) complete:
  - If multiple parallel tracks converge on this step:
    - `join: all` (default): Wait until **all** active incoming tracks finish.
    - `join: any`: Start as soon as the **first** incoming track finishes.
- `type: webhook` / `type: schedule`: Treat the user's invocation payload as `trigger.payload`.

### 2b. Inputs (`inputs`)
- Resolve each required input (`required !== false`) before running the step:
  - If `from: steps.<prev>.outputs.<file>`: read that output file from `<prev>`'s effective output directory (`out.dir || workspace.dir`).
  - If `path` is set: read that exact file path.
  - Otherwise: locate `<name>` in `inp.dir || workspace.dir`.
- Retry-only slots (`required: false` without `from`/`source`) are empty on first run and populated ONLY when entering via an `on_fail.inject` edge.

### 2c. Reusable Sub-Workflow (`uses`)
- If the step declares **`uses`**, load the referenced sub-workflow YAML file, pass `with` parameters as variables/inputs, execute it recursively using these same rules, and map its outputs back to this step.

### 2d. Executor (`executor`) & Prompt (`instructions`)
- For standard agent steps, invoke a dedicated subagent/worker matching `executor`:
  - **`agent`**: Use the named installed agent. If `orchestrator` (or `auto`), choose the best available specialist agent yourself.
  - **`model`**: Use the specified model. If `orchestrator`, choose the appropriate model yourself.
  - **`effort`**: Use the specified reasoning effort (`none..max`, `ultracode`). If `orchestrator` (or `auto`), choose appropriately.
- Pass the step's **`instructions`** verbatim (which already includes `custom_instructions` if set).
- **On retry** (when re-entering this step via an `on_fail` loop):
  - Pass all injected feedback artifacts from `on_fail.inject`.
  - Append **`retry_instruction`** as the **last line** of the prompt.
  - If the `on_fail` edge specifies **`escalate`** (`model` and/or `effort`), upgrade the subagent's model/effort accordingly (`+1` steps up one effort tier).

### 2e. Parallel Per-Item Fan-Out (`execution.mode: for_each`)
When `execution.mode === "for_each"`:
1. Extract the list of work items from **`execution.items`**:
   - `steps.<id>.outputs.<file>`: read that file and extract discrete items under section/field **`execution.item_key`** (e.g. `### Use Cases`, `### TEST Use Case`, JSON array key `tasks`).
   - `steps.<id>.commits`: collect the git commits created during step `<id>` (`git rev-list <start_sha>..HEAD`).
2. Spawn **1 independent subagent session per item**, passing the step prompt + that single assigned item.
3. Respect **`execution.max_concurrency`** (default `3`).
4. If **`execution.dependency_field`** is set (e.g. `depends_on`), run independent items in parallel and wait for prerequisite items to finish before starting dependent ones.
5. **Code-editing safety**: If parallel sessions modify repository files, isolate each session in its own branch/worktree (e.g. `Workspace: "branch"` or git worktree) and merge cleanly before proceeding.

### 2f. Outputs (`outputs`)
- Verify every declared output file exists in `out.dir || workspace.dir` (or `out.path`).
- If `mode: update`, the step updates the existing input file in place rather than creating a separate copy.
- Steps with `outputs: []` produce workspace/git changes (e.g. commits) rather than a single named artifact file.

---

## 3. Verification Gates (`verification`)

Run every gate in order **before** advancing to `on_pass`:
1. **`type: deterministic`**: Run `command` (passes on `exitCode === (expectExitCode ?? 0)`) or evaluate `rule`. Capture stderr/stdout for potential `on_fail.inject`.
2. **`type: judge`** (AI Review, `orchestrator` mode only): Have an AI reviewer evaluate the step's outputs against `rubric` / `rule` and return `PASS` or `FAIL` with specific feedback.
3. **`type: human`** (Human Approval): **Pause execution**, present `message` and the step's produced outputs (`show`) to the user, and wait for the user's explicit decision (`approve` → pass, `reject` → fail with user feedback). Never auto-approve a `human` gate.

If **all** gates pass (or `verification` is empty), follow `transitions.on_pass`. If **any** gate fails, follow `transitions.on_fail`.

---

## 4. Transitions, Parallel Tracks & Bounded Retry Loops

### `on_pass`
- **Single target (`goto: <stepId | END>`)**: Proceed to `<stepId>` or finish (`END`).
- **Parallel fork (`parallel: [step_a, step_b, ...]`)**: Launch all listed branches concurrently as independent parallel tracks until they converge at a `join` step or `END`.
- **Conditional list (`[{ when: ..., goto/parallel: ... }, { default: true, ... }]`)**: Evaluate `when` conditions top-to-bottom; take the **first matching branch**, or the **`default: true`** branch if none match.

### `on_fail`
- Select the first matching `on_fail` edge (evaluating `when` if present).
- If `goto` is `HUMAN_ESCALATION` → pause and escalate to the user with full failure context.
- If `goto` is `ABORT` → terminate the workflow immediately and report the failure.
- If `goto` is a step ID (retry loop):
  1. Increment the loop counter for this edge (`edge.id` or `src->dst`).
  2. If `count > (edge.bounds?.max ?? 1)`: **do NOT retry** — immediately follow **`edge.onExhausted.goto`** (`HUMAN_ESCALATION` or `ABORT`).
  3. Otherwise: inject `edge.inject` values into the target step's retry slots, apply `edge.escalate` if present, append `retry_instruction`, and re-run the target step.

---

## 5. Reporting

At the end of the run (or upon pause/escalation), report:
- Final status (`END`, `HUMAN_ESCALATION`, `ABORT`, or paused at `human` gate)
- Executed steps, retry counts used, and produced output file paths
