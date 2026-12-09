# AgenticWorkflow v0.4 — Runtime Profiles & Installation Guide

`workflow.v0.4.yaml` is a **portable, environment-neutral workflow specification**. Because each agent runtime exposes different model names, effort scales, and native file formats, AgenticWorkflow separates:

1. **Workflow Spec (`workflow.v0.4.yaml`)** — steps, inputs, verification gates, outputs, and bounded transitions.
2. **Runtime Profiles (`runtime-profiles.json`)** — exact supported `models`, `efforts`, fallback rules, and install paths per runtime.
3. **Installer (`scripts/install-workflow.mjs` & Studio `Install` modal)** — compiles the workflow + runtime profile into native project files.

---

## 1. Quick Install via Local CLI (Zero Dependencies)

```bash
# List all 9 runtime profiles and their exact models/efforts
node scripts/install-workflow.mjs --list-runtimes

# Dry-run preview (shows resolved Model/Effort mapping + files)
node scripts/install-workflow.mjs --runtime claude-code --workflow workflow.v0.4.yaml --dry-run

# Print generated file contents during dry-run
node scripts/install-workflow.mjs --runtime codex --workflow workflow.v0.4.yaml --dry-run --print

# Install into the current repository (or pass --target /path/to/repo)
node scripts/install-workflow.mjs --runtime claude-code --workflow workflow.v0.4.yaml --target .
```

You can also click **Install** in **AgenticWorkflow Studio (`index.html`)** to pick a target runtime, inspect every generated file, copy the CLI command, or download a self-contained `install-*.sh` script.

---

## 2. Supported Runtimes & Capability Matrix

Defined in [`runtime-profiles.json`](./runtime-profiles.json):

| Runtime ID | Name | Built-in Model Options *(custom allowed)* | Supported Efforts | Installed Files |
| :--- | :--- | :--- | :--- | :--- |
| `portable` | Portable / Custom | `claude-opus`, `claude-sonnet`, `claude-haiku`, `gpt-5.6-sol`, `gpt-5.2-codex`, `gemini-2.5-pro`, `gemini-2.5-flash`, `grok-4` | `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` | `.workflows/<id>.v0.4.yaml` |
| `claude-code` | Claude Code | `sonnet`, `opus`, `haiku`, `fable`, `best`, `opusplan`, `sonnet[1m]`, `opus[1m]` | `low`, `medium`, `high`, `xhigh`, `max`, `ultracode` | `.workflows/<id>.v0.4.yaml`, `.claude/agents/<step>.md`, `CLAUDE.md` |
| `codex` | OpenAI Codex CLI | `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.2-codex`, `gpt-5-codex`, `o3` | `none`, `minimal`, `low`, `medium`, `high`, `xhigh` | `.workflows/<id>.v0.4.yaml`, `.codex/agents/<step>.toml`, `AGENTS.md` |
| `antigravity` | Antigravity | `inherit`, `pro`, `flash`, `flash_lite` | `low`, `medium`, `high` *(advisory)* | `.agents/skills/<id>/SKILL.md`, `.agents/skills/<id>/references/workflow.v0.4.yaml` |
| `opencode` | OpenCode | `anthropic/claude-opus`, `anthropic/claude-sonnet`, `anthropic/claude-haiku`, `openai/gpt-5`, `openai/gpt-5.2-codex`, `google/gemini-2.5-pro`, `deepseek/deepseek-r1` | `low`, `medium`, `high`, `xhigh`, `max` | `.workflows/<id>.v0.4.yaml`, `.opencode/agents/<step>.md`, `AGENTS.md` |
| `hermes` | Hermes Agent | `claude-opus`, `claude-sonnet`, `gpt-5`, `gemini-2.5-pro`, `local/custom` | `none`, `low`, `medium`, `high`, `xhigh`, `max` | `.workflows/<id>.v0.4.yaml`, `.hermes/skills/<id>/SKILL.md`, `.hermes/workflow-profile.yaml` |
| `kiro` | Kiro | `auto`, `claude-opus`, `claude-sonnet`, `claude-haiku` | `low`, `medium`, `high` | `.workflows/<id>.v0.4.yaml`, `.kiro/steering/<id>.md`, `.kiro/agents/<step>.json` |
| `openbot` | Openbot | `fast`, `balanced`, `reasoning`, `claude-sonnet`, `gpt-5` | `none`, `low`, `medium`, `high`, `xhigh`, `max` | `.workflows/<id>.v0.4.yaml`, `.openbot/workflows/<id>.adapter.yaml` |
| `grokbot` | Grokbot | `grok-4`, `grok-4-fast`, `grok-3`, `grok-3-mini` | `low`, `medium`, `high`, `xhigh` | `.workflows/<id>.v0.4.yaml`, `.grokbot/workflows/<id>.adapter.yaml` |

---

## 3. Runtime-Specific Notes

### Claude Code (`--runtime claude-code`)
- Generates `.claude/agents/<step>.md` with YAML frontmatter (`name`, `description`, `model`, `effort`) and safely merges an idempotent workflow section into `CLAUDE.md` using marker comments (`<!-- agenticworkflow:<id>:start -->`).
- Supports `xhigh`, `max`, and `ultracode` (`xhigh` reasoning + autonomous multi-subagent orchestration via `/effort ultracode`).

### OpenAI Codex CLI (`--runtime codex`)
- Generates `.codex/agents/<step>.toml` with `name`, `description`, `model`, `model_reasoning_effort`, and `developer_instructions`, plus an idempotent section in `AGENTS.md`.
- Supports `none`, `minimal`, `low`, `medium`, `high`, and `xhigh`. Workflows declaring `max` or `ultracode` automatically fall back to `xhigh`.

### Antigravity (`--runtime antigravity`)
- Generates a self-contained skill bundle at `.agents/skills/<workflow-id>/SKILL.md` alongside `references/workflow.v0.4.yaml`.
- Maps portable models to Antigravity subagent tiers (`pro`, `flash`, `flash_lite`, `inherit`).

### OpenCode (`--runtime opencode`)
- Generates `.opencode/agents/<step>.md` with `mode: subagent`, `model` (`provider/model`), `variant`, and `reasoningEffort`, plus an idempotent section in `AGENTS.md`.

### Hermes Agent (`--runtime hermes`)
- Generates an `agentskills.io`-compatible `.hermes/skills/<id>/SKILL.md` and `.hermes/workflow-profile.yaml` mapping each step's `agent`, `model`, and `effort`.

### Kiro (`--runtime kiro`)
- Generates `.kiro/steering/<id>.md` for persistent workflow rules and `.kiro/agents/<step>.json` per step.

### Openbot & Grokbot (`--runtime openbot` / `--runtime grokbot`)
- Installs `.workflows/<id>.v0.4.yaml` alongside `.<runtime>/workflows/<id>.adapter.yaml` with resolved step agent, model, and effort values.

---

## 4. Effort & Model Fallback Rules

When installing a workflow created for one runtime into another:
- **Exact match first**: If a step's `model` or `effort` is already supported by the target runtime, it is kept unchanged.
- **Alias / fallback mapping**: If not natively supported, `runtime-profiles.json` translates it cleanly (for example, `ultracode → xhigh` on Codex/OpenCode, `max → xhigh` on Codex/Grokbot, `claude-opus → opus` on Claude Code or `pro` on Antigravity).
- **Customizing profiles**: Edit `runtime-profiles.json` directly or pass `--profiles /path/to/custom-profiles.json` to `scripts/install-workflow.mjs`.
