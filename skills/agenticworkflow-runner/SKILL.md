---
name: agenticworkflow-runner
description: Universal interpreter and orchestrator skill for executing, resuming, stopping, or inspecting any AgenticWorkflow YAML file (steps, dynamic variables & folder/file variableSources, parallel tracks, for_each fan-out, strict output verification, verification gates, bounded retry loops, escalation, reusable sub-workflows, and live runtime events). Use whenever the user asks to run, execute, resume, or step through an AgenticWorkflow YAML file.
---

# AgenticWorkflow Runner Skill

You are executing a declarative **AgenticWorkflow** (`kind: AgenticWorkflow`) YAML file. Follow every contract in the YAML strictly: do not skip output existence checks or verification gates, do not ignore `bounds.max`, and do not silently merge distinct steps.

## 1. Load & initialize

1. Read the target workflow `.yaml` file in full.
2. Check `orchestration`:
   - `orchestrator` (default): You act as the orchestrator agent, spawning step executors and managing transitions.
   - `dashboard`: Explicit `agent`, `model`, and `effort` are required on every step, and `type: judge` gates are disallowed.
3. Resolve `workspace`:
   - `workspace.dir`: Default working directory for all step inputs and outputs unless overridden by an artifact's own `dir` or `path` (supports `{var}` placeholders such as `features/{feature}`).
   - `workspace.variables`: Dynamic placeholder names (e.g. `feature`, `pcpb_id`, `ticket_id`).
     - Resolve candidate options from **both**:
       1. `workspace.variableSources`: Dynamically scan each configured `dir` on disk (`type: dirs` for subdirectories, `files` for files, or `entries` for both; apply optional `pattern` glob and `stripExtension: true`).
       2. `workspace.variableOptions` (and project list files such as `agenticworkflow.config.json`, `.agenticWorkflows/config.json`, `.agenticWorkflows/variables.json|txt`).
     - If any variable value was not provided by the user, **ask the user for the missing values before starting** (presenting discovered `variableSources` entries and `variableOptions` as selectable choices).
     - Substitute `{var}` across `workspace.dir`, every input/output `name`, `dir`, and `path`, `instructions`, `custom_instructions`, `retry_instruction`, and gate `command` / `message` (e.g. `dir: features/{feature}` + `name: design_{ticket_id}.md` -> `features/auth/design_NH123.md`).
   - `workspace.assignees` / `step.assignee`: Optional human/team owner metadata. Report the step's `assignee` when pausing at `human` gates or summarizing step status.
4. Initialize run state:
   - Per-step status (`idle` | `running` | `waiting_human` | `passed` | `failed`)
   - Per-loop retry counter (`loop_id -> count`, initialized to `0`)
   - Per-step git commit baseline (`git rev-parse HEAD` before each step starts, if inside a git repo, so downstream `steps.<id>.commits` can be resolved accurately)
5. **Live dashboard reporting (optional)**: If a local AgenticWorkflow Studio server is running (e.g. `http://127.0.0.1:9090`), you may POST Runtime Event Protocol envelopes (`step.started`, `step.log`, `gate.waiting_human`, `step.passed`, `step.failed`, `loop.retrying`, `run.completed`, `run.failed`, `run.aborted`) to `/api/runs/<runId>/events` and poll `/api/runs/<runId>/decision?stepId=<stepId>` on human gates.

## 1.5 Single-step & partial execution

Users may invoke a single step directly via chat (e.g., *"run only step `review` of `.agenticWorkflows/dev.yaml`"* or an installed per-step command such as `/wf-<id>-<stepId>` in Claude/OpenCode/Antigravity, `@wf-<id>-<stepId>` in Kiro, or `/prompts:wf-<id>-<stepId>` in Codex):

- **Single-step mode (`run only step <stepId>`)**:
  1. Load the workflow YAML, resolve `workspace.dir` and `workspace.variables` (scanning `workspace.variableSources` and `workspace.variableOptions` if any required variable is missing).
  2. Read required `inputs` for `<stepId>` from disk (`from`, `path`, or `dir || workspace.dir`, with `{var}` substituted). Reuse existing upstream outputs on disk; if a required input is missing, stop and report the missing file instead of fabricating it.
  3. Execute **only** `<stepId>` (honoring `executor`, `instructions`, `execution.mode: for_each`, strict `outputs` existence verification, and all `verification` gates).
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
- Resolve each required input (`required !== false`) with `{var}` substituted before running the step:
  - `from: steps.<prev>.outputs.<file>`: Read that file from `<prev>`'s effective output location (`out.path`, or `(out.dir || workspace.dir)/out.name`).
  - `path`: Read that exact resolved file path.
  - Otherwise: Locate `<name>` in `inp.dir || workspace.dir`.
- Retry-only slots (`required: false` without `from`/`source`) are empty on first run and populated only when entering via an `on_fail.inject` edge.

### Reusable sub-workflow (`uses`)
- Load the referenced sub-workflow YAML file, pass `with` parameters as variables/inputs, execute it recursively with these same rules, and map its outputs back to this step.

### Executor (`executor`), prompt (`instructions`) & non-stop contract
- Invoke a dedicated subagent/worker matching `executor`:
  - `provider` (or `runtime`): If set (e.g., `codex`, `claude-code`, `kiro`, `antigravity`, `opencode`, `hermes`), route this step exclusively to that provider/host runtime; if omitted, use the active default provider. If the requested provider is unavailable, stop and report an error instead of silently switching providers.
  - `agent`: Use the named installed agent. If `orchestrator` (or `auto`), choose the best available specialist agent yourself.
  - `model`: Use the specified model. If `orchestrator`, choose appropriately.
  - `effort`: Use the specified reasoning effort (`none..max`, `ultracode`). If `orchestrator` (or `auto`), choose appropriately.
  - `budget.timeoutSec`: Unlimited by default when omitted or `0`; only enforce a timeout when `timeoutSec > 0`.
- Pass `instructions` verbatim (including `custom_instructions` if present), with `{var}` placeholders resolved.
- **Anti-stall / Non-stop execution rule**: Step workers must actually complete the task and write all declared `outputs` to disk. Never treat a turn that stops after merely describing temporary tool/server issues or announcing future plans ("I will check when tools reconnect") as a completed step; if genuinely blocked, fail the step immediately with the blocker reason.
- **User Stop / Cancel**: If the user stops the workflow or interrupts/cancels the active agent session, terminate active child processes/agents immediately, settle any `running` / `blocked` / `waiting_human` step status back to `idle` (never `passed`), and abort the run (`ABORT`) without auto-retrying via `on_fail`.
- On retry (via `on_fail` loop):
  - Pass all injected feedback artifacts from `on_fail.inject`.
  - Append `retry_instruction` as the **last line** of the prompt.
  - Apply `on_fail.escalate` (`provider`, `model`, and/or `effort`, where `+1` steps up one effort tier) if present.

### Parallel per-item fan-out (`execution.mode: for_each`)
1. Extract work items from `execution.items`:
   - `steps.<id>.outputs.<file>`: Read that file and extract discrete items under section/field `execution.item_key` (e.g. `### Use Cases`, `### TEST Use Case`, JSON array key `tasks`).
   - `steps.<id>.commits`: Collect git commits created during step `<id>` (`git rev-list <start_sha>..HEAD`).
2. Enforce item count bounds in `live` mode: fail if `items.length < (execution.min_items ?? 1)` (never silently pass on 0 items unless `min_items: 0` is explicitly set) or if `execution.max_items` is exceeded.
3. If the step ALSO declares `uses: <sub-workflow.yaml>`, execute that sub-workflow **once per item** (never skip `for_each`!), substituting `with:` and `uses` with per-item `{item.id}`, `{item.label}`, `{item.raw}`, `{item.i}`, `{item.total}` (and passing `item_id`/`item_label`/`item` variables automatically). Otherwise spawn **1 independent subagent session per item**, passing the step prompt plus that single assigned item.
4. If any output path uses `{item.id}` / `{item.*}`, snapshot and verify that output per item immediately after each item completes.
4. Respect `execution.max_concurrency` (default `3`).
5. If `execution.dependency_field` is set (e.g. `depends_on`), run independent items in parallel and wait for prerequisite items to finish before starting dependent ones. Fail cleanly on circular/unsatisfied dependencies.
6. If parallel sessions edit repository files, isolate each session in its own branch or git worktree and merge cleanly before advancing.

### Pre-flight inputs & Outputs (`inputs`, `outputs`) — strict live verification
- **Pre-flight (`live` mode)**: Before spawning a step executor, reject any unresolved `{var}` placeholders in input/output paths, and verify every required disk input (`required != false` without `source`) exists as a regular file and is non-empty (unless `allowEmpty: true`).
- **Pre-step snapshot (`live` mode)**: Snapshot existing declared output files (`mtime`, byte length, content hash) before running the step so untouched stale files from a previous run can be detected.
- **Post-step verification (`live` mode)**: Resolve every declared output's target path on disk (`out.path`, or `(out.dir || workspace.dir)/out.name`, with all `{var}` placeholders substituted), and verify ALL of the following before marking the step `passed`:
  1. **Existence & regular file**: File exists on disk as a regular file (binary artifacts like `.pptx`, `.pdf`, `.png` are recognized alongside UTF-8 text files; directories and broken symlinks fail).
  2. **Freshness**: Unless `allowUnchanged: true`, an output that already existed before the step ran MUST have been updated (identical `mtime` + size + content hash fails as a stale file from a previous run).
  3. **Non-empty & valid format**: Unless `allowEmpty: true`, 0-byte files, whitespace-only text files, invalid JSON, and empty JSON (`null`, `[]`, `{}`) fail. Enforce `minBytes` if set.
  4. **Content & item contracts**: Enforce `requiredSections`, `minItems`, and `maxItems` (using `itemKey` when set) on the output artifact, AND automatically enforce any downstream `for_each` step's `min_items` (default `1`) / `max_items` when it consumes `steps.<step_id>.outputs.<name>`.
- **Never mark a step `passed` if any check above fails.** Mark the step **failed** (`step.failed`) with the exact failure reason(s) and follow `transitions.on_fail` (or abort if no `on_fail` is defined).
- Steps with `outputs: []` produce workspace/git changes rather than a named artifact file.

## 3. Verification gates (`verification`)

Run every gate in order before taking `on_pass` (only after all declared `outputs` exist on disk):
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

At the end of the run (or upon pause/escalation/abort), report:
- Final status (`END`, `HUMAN_ESCALATION`, `ABORT`, or paused at `human` gate), ensuring no cancelled/stopped step remains in `running`
- Executed steps, retry counts used, and verified output file paths on disk
