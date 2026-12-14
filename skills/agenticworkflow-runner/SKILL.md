---
name: agenticworkflow-runner
description: Universal interpreter and orchestrator skill for executing, resuming, or inspecting any AgenticWorkflow YAML file (steps, dynamic variables, parallel tracks, for_each fan-out, verification gates, bounded retry loops, escalation, reusable sub-workflows, and live runtime events). Use whenever the user asks to run, execute, resume, or step through an AgenticWorkflow YAML file.
---

# AgenticWorkflow Runner Skill

You are executing a declarative **AgenticWorkflow** (`kind: AgenticWorkflow`) YAML file. Follow every contract in the YAML strictly: do not skip verification gates, do not ignore `bounds.max`, and do not silently merge distinct steps.

## 1. Load & initialize

1. Read the target workflow `.yaml` file in full.
2. Check `orchestration`:
   - `orchestrator` (default): You act as the orchestrator agent, spawning step executors and managing transitions.
   - `dashboard`: Explicit `agent`, `model`, and `effort` are required on every step, and `type: judge` gates are disallowed.
3. Resolve `workspace`:
   - `workspace.dir`: Default working directory for all step inputs and outputs unless overridden by an artifact's own `dir` or `path`.
   - `workspace.variables`: Dynamic placeholder names (e.g. `pcpb_id`, `ticket_id`).
     - Check `workspace.variableOptions` (and project list files such as `agenticworkflow.config.json`, `.agenticWorkflows/config.json`, `.agenticWorkflows/variables.json|txt`) for candidate value lists.
     - If any variable value was not provided by the user, **ask the user for the missing values before starting** (presenting any configured candidate options as selectable choices).
     - Substitute `{var}` across all input/output filenames and instructions (e.g. `FS_-_{pcpb_id}.pptx` -> `FS_-_NH00123.pptx`).
   - `workspace.assignees` / `step.assignee`: Optional human/team owner metadata. Report the step's `assignee` when pausing at `human` gates or summarizing step status.
4. Initialize run state:
   - Per-step status (`pending` | `running` | `passed` | `failed`)
   - Per-loop retry counter (`loop_id -> count`, initialized to `0`)
   - Per-step git commit baseline (`git rev-parse HEAD` before each step starts, if inside a git repo, so downstream `steps.<id>.commits` can be resolved accurately)
5. **Live dashboard reporting (optional)**: If a local AgenticWorkflow Studio server is running (e.g. `http://127.0.0.1:9090`), you may POST Runtime Event Protocol envelopes (`step.started`, `step.log`, `gate.waiting_human`, `step.passed`, `step.failed`, `loop.retrying`, `run.completed`) to `/api/runs/<runId>/events` and poll `/api/runs/<runId>/decision?stepId=<stepId>` on human gates.

## 1.5 Single-step & partial execution

Users may invoke a single step directly via chat (e.g., *"run only step `review` of `.agenticWorkflows/dev.yaml`"* or an installed per-step command such as `/wf-<id>-<stepId>` in Claude/OpenCode/Antigravity, `@wf-<id>-<stepId>` in Kiro, or `/prompts:wf-<id>-<stepId>` in Codex):

- **Single-step mode (`run only step <stepId>`)**:
  1. Load the workflow YAML, resolve `workspace.dir` and `workspace.variables` (prompting with `workspace.variableOptions` if any required variable is missing).
  2. Read required `inputs` for `<stepId>` from disk (`from`, `path`, or `dir || workspace.dir`). Reuse existing upstream outputs on disk; if a required input is missing, stop and report the missing file instead of fabricating it.
  3. Execute **only** `<stepId>` (honoring `executor`, `instructions`, `execution.mode: for_each`, `outputs`, and all `verification` gates).
  4. **Stop immediately after `<stepId>` finishes**: report pass/fail, produced output paths, and the YAML's next `on_pass` / `on_fail` target(s). Do **NOT** auto-advance to downstream steps unless the user explicitly asked to continue.
- **Run-from-step mode (`run from step <stepId>`)**:
  1. Start directly at `<stepId>`, reusing existing upstream outputs on disk.
  2. Continue normally through `transitions` (`on_pass`, `parallel`, `join`, `on_fail`) until `END`, a `human` gate, or escalation.

## 2. Step execution rules

### Trigger & join (`trigger`)
- `type: manual`: Start when invoked by the user. If a non-first step has `type: manual`, pause and ask the user to confirm before running it.
- `type: after_step`: Eligible once incoming predecessor(s) complete:
  - `join: all` (default): Wait until all active incoming parallel tracks finish.
  - `join: any`: Start as soon as the first incoming track finishes.
- `type: webhook` / `type: schedule`: Treat the invocation payload as `trigger.payload`.

### Inputs (`inputs`)
- Resolve each required input (`required !== false`) before running the step:
  - `from: steps.<prev>.outputs.<file>`: Read that file from `<prev>`'s effective output directory (`out.dir || workspace.dir`).
  - `path`: Read that exact file path.
  - Otherwise: Locate `<name>` in `inp.dir || workspace.dir`.
- Retry-only slots (`required: false` without `from`/`source`) are empty on first run and populated only when entering via an `on_fail.inject` edge.

### Reusable sub-workflow (`uses`)
- Load the referenced sub-workflow YAML file, pass `with` parameters as variables/inputs, execute it recursively with these same rules, and map its outputs back to this step.

### Executor (`executor`) & prompt (`instructions`)
- Invoke a dedicated subagent/worker matching `executor`:
  - `provider` (or `runtime`): If set (e.g., `codex`, `claude-code`, `kiro`, `antigravity`), route this step exclusively to that provider/host runtime; if omitted, use the active default provider. If the requested provider is unavailable, stop and report an error instead of silently switching providers.
  - `agent`: Use the named installed agent. If `orchestrator` (or `auto`), choose the best available specialist agent yourself.
  - `model`: Use the specified model. If `orchestrator`, choose appropriately.
  - `effort`: Use the specified reasoning effort (`none..max`, `ultracode`). If `orchestrator` (or `auto`), choose appropriately.
- Pass `instructions` verbatim (including `custom_instructions` if present).
- On retry (via `on_fail` loop):
  - Pass all injected feedback artifacts from `on_fail.inject`.
  - Append `retry_instruction` as the **last line** of the prompt.
  - Apply `on_fail.escalate` (`provider`, `model`, and/or `effort`, where `+1` steps up one effort tier) if present.

### Parallel per-item fan-out (`execution.mode: for_each`)
1. Extract work items from `execution.items`:
   - `steps.<id>.outputs.<file>`: Read that file and extract discrete items under section/field `execution.item_key` (e.g. `### Use Cases`, `### TEST Use Case`, JSON array key `tasks`).
   - `steps.<id>.commits`: Collect git commits created during step `<id>` (`git rev-list <start_sha>..HEAD`).
2. Spawn **1 independent subagent session per item**, passing the step prompt plus that single assigned item.
3. Respect `execution.max_concurrency` (default `3`).
4. If `execution.dependency_field` is set (e.g. `depends_on`), run independent items in parallel and wait for prerequisite items to finish before starting dependent ones.
5. If parallel sessions edit repository files, isolate each session in its own branch or git worktree and merge cleanly before advancing.

### Outputs (`outputs`)
- Verify every declared output file exists in `out.dir || workspace.dir` (or `out.path`).
- If `mode: update`, the step updates the existing input file in place.
- Steps with `outputs: []` produce workspace/git changes rather than a named artifact file.

## 3. Verification gates (`verification`)

Run every gate in order before taking `on_pass`:
1. `type: deterministic`: Run `command` (passes on `exitCode === (expectExitCode ?? 0)`) or evaluate `rule`. Capture stdout/stderr for `on_fail.inject`.
2. `type: judge` (`orchestrator` mode only): Have an AI reviewer evaluate the step's outputs against `rubric` / `rule` and return `PASS` or `FAIL` with specific feedback.
3. `type: human`: **Pause execution**, present `message` and the produced outputs (`show`) to the user, and wait for an explicit decision (`approve` -> pass, `reject` -> fail with feedback). Never auto-approve a `human` gate.

## 4. Transitions & bounded retry loops

### `on_pass`
- Single target (`goto: <stepId | END>`): Advance to `<stepId>` or finish (`END`).
- Parallel fork (`parallel: [step_a, step_b, ...]`): Launch all listed branches concurrently until they converge at a `join` step or `END`.
- Conditional list (`[{ when: ..., goto/parallel: ... }, { default: true, ... }]`): Evaluate `when` conditions top-to-bottom; take the first matching branch, or the `default: true` branch if none match.

### `on_fail`
- Evaluate `when` conditions top-to-bottom and take the first matching edge (or `default: true`).
- `goto: HUMAN_ESCALATION`: Pause and escalate to the user with full failure context.
- `goto: ABORT`: Terminate the workflow immediately and report the failure.
- `goto: <stepId>` (retry loop):
  1. Increment the counter for this edge (`edge.id` or `src->dst`).
  2. If `count > (edge.bounds?.max ?? 1)`: do NOT retry; immediately follow `edge.onExhausted.goto` (`HUMAN_ESCALATION` or `ABORT`).
  3. Otherwise: inject `edge.inject` values into the target step's retry slots, apply `edge.escalate` if present, append `retry_instruction`, and re-run the target step.

## 5. Reporting

At the end of the run (or upon pause/escalation), report:
- Final status (`END`, `HUMAN_ESCALATION`, `ABORT`, or paused at `human` gate)
- Executed steps, retry counts used, and produced output file paths
