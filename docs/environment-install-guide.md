# AgenticWorkflow — Runtime Profiles & Installation Guide

`workflow.yaml` is a **portable, environment-neutral workflow specification**. Because each agent runtime exposes different model names, effort scales, and native file formats, AgenticWorkflow separates:

1. **Workflow Spec (`workflow.yaml`)** — steps, inputs, verification gates, outputs, and bounded transitions.
2. **Runtime Profiles (`runtime-profiles.json`)** — exact supported `models`, `efforts`, fallback rules, and install paths per runtime.
3. **Installer (`scripts/install-workflow.mjs` & Studio `Install` modal)** — compiles the workflow + runtime profile into native project files.

---

## 1. Quick Install via Local CLI (Zero Dependencies)

```bash
# List all 9 runtime profiles and their exact models/efforts
node scripts/install-workflow.mjs --list-runtimes

# Dry-run preview (shows resolved Model/Effort mapping + files)
node scripts/install-workflow.mjs --runtime claude-code --workflow workflow.yaml --dry-run

# Print generated file contents during dry-run
node scripts/install-workflow.mjs --runtime codex --workflow workflow.yaml --dry-run --print

# Install into the current repository (or pass --target /path/to/repo)
node scripts/install-workflow.mjs --runtime claude-code --workflow workflow.yaml --target .
```

You can also click **Install** in **AgenticWorkflow Studio (`index.html`)** to pick a target runtime, inspect every generated file, copy the CLI command, or download a self-contained `install-*.sh` script.

---

## 2. Supported Runtimes & Capability Matrix

Defined in [`runtime-profiles.json`](./runtime-profiles.json):

| Runtime ID | Name | Model Discovery | Supported Efforts | Installed Files |
| :--- | :--- | :--- | :--- | :--- |
| `portable` | Portable / Custom | Aggregates live-detected host & Ollama models *(custom allowed)* | `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` | `.agenticWorkflows/<id>.yaml` |
| `claude-code` | Claude Code | Live via `claude` CLI + `~/.claude.json` + evergreen aliases | `low`, `medium`, `high`, `xhigh`, `max` | `.agenticWorkflows/<id>.yaml`, `.claude/agents/<step>.md`, `CLAUDE.md` |
| `codex` | OpenAI Codex CLI | Live via `codex app-server` + `~/.codex/models_cache.json` + `config.toml` | `none`, `minimal`, `low`, `medium`, `high`, `xhigh` | `.agenticWorkflows/<id>.yaml`, `.codex/agents/<step>.toml`, `AGENTS.md` |
| `antigravity` | Antigravity | Live via `agy models` + settings | `low`, `medium`, `high`, `xhigh` | `.agents/skills/<id>/SKILL.md`, `.agents/skills/<id>/references/workflow.yaml` |
| `opencode` | OpenCode | Live via `opencode models` + `opencode.json` + Ollama | `low`, `medium`, `high`, `xhigh`, `max` | `.agenticWorkflows/<id>.yaml`, `.opencode/agents/<step>.md`, `AGENTS.md` |
| `hermes` | Hermes Agent | Live via `~/.hermes/config.yaml` + Ollama | `none`, `low`, `medium`, `high`, `xhigh`, `max` | `.agenticWorkflows/<id>.yaml`, `.hermes/skills/<id>/SKILL.md`, `.hermes/workflow-profile.yaml` |
| `kiro` | Kiro | Live via `~/.kiro/settings/cli.json` + `.kiro/agents/*.json` | `low`, `medium`, `high`, `xhigh`, `max` | `.agenticWorkflows/<id>.yaml`, `.kiro/steering/<id>.md`, `.kiro/agents/<step>.json` |
| `openbot` | Openbot | Live / custom | `none`, `low`, `medium`, `high`, `xhigh`, `max` | `.agenticWorkflows/<id>.yaml`, `.openbot/workflows/<id>.adapter.yaml` |
| `grokbot` | Grokbot | Live / custom | `low`, `medium`, `high`, `xhigh` | `.agenticWorkflows/<id>.yaml`, `.grokbot/workflows/<id>.adapter.yaml` |

---

## 3. Runtime-Specific Notes

### Claude Code (`--runtime claude-code`)
- Generates `.claude/agents/<step>.md` with YAML frontmatter (`name`, `description`, `model`, `effort`) and safely merges an idempotent workflow section into `CLAUDE.md` using marker comments (`<!-- agenticworkflow:<id>:start -->`).
- Supports `xhigh`, `max`, and `ultracode` (`xhigh` reasoning + autonomous multi-subagent orchestration via `/effort ultracode`).

### OpenAI Codex CLI (`--runtime codex`)
- Generates `.codex/agents/<step>.toml` with `name`, `description`, `model`, `model_reasoning_effort`, and `developer_instructions`, plus an idempotent section in `AGENTS.md`.
- Supports `none`, `minimal`, `low`, `medium`, `high`, and `xhigh`. Workflows declaring `max` or `ultracode` automatically fall back to `xhigh`.

### Antigravity (`--runtime antigravity`)
- Generates a self-contained skill bundle at `.agents/skills/<workflow-id>/SKILL.md` alongside `references/workflow.yaml`.
- Maps portable models to Antigravity subagent tiers (`pro`, `flash`, `flash_lite`, `inherit`).

### OpenCode (`--runtime opencode`)
- Generates `.opencode/agents/<step>.md` with `mode: subagent`, `model` (`provider/model`), `variant`, and `reasoningEffort`, plus an idempotent section in `AGENTS.md`.

### Hermes Agent (`--runtime hermes`)
- Generates an `agentskills.io`-compatible `.hermes/skills/<id>/SKILL.md` and `.hermes/workflow-profile.yaml` mapping each step's `agent`, `model`, and `effort`.

### Kiro (`--runtime kiro`)
- Generates `.kiro/steering/<id>.md` for persistent workflow rules and `.kiro/agents/<step>.json` per step.

### Openbot & Grokbot (`--runtime openbot` / `--runtime grokbot`)
- Installs `.agenticWorkflows/<id>.yaml` alongside `.<runtime>/workflows/<id>.adapter.yaml` with resolved step agent, model, and effort values.

---

## 4. Effort & Model Fallback Rules

When installing a workflow created for one runtime into another:
- **Exact match first**: If a step's `model` or `effort` is already supported by the target runtime, it is kept unchanged.
- **Alias / fallback mapping**: If not natively supported, `runtime-profiles.json` translates it cleanly (for example, `ultracode → xhigh` on Codex/OpenCode, `max → xhigh` on Codex/Grokbot, `claude-opus → opus` on Claude Code or `pro` on Antigravity).
- **Customizing profiles**: Edit `runtime-profiles.json` directly or pass `--profiles /path/to/custom-profiles.json` to `scripts/install-workflow.mjs`.
