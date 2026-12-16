# AgenticWorkflow

Build, visualize, and run multi-step AI agent workflows in plain YAML.

Try the studio in your browser: https://namho-kang.github.io/AgenticWorkflow/

## What you can do

- Design step-by-step pipelines with parallel branches, conditional `when` routing, `for_each` fan-out, reusable sub-workflows (`uses`/`with`), verification gates (`deterministic`, `judge`, `human`), bounded retry loops with model/effort escalation, and `schedule` / `webhook` triggers.
- Visualize and run workflows in **Flow** (`TD` / `LR`) or **Kanban** (`Planned` / `Ongoing` / `Done`) view, in dry-run or live mode, with checkpoint resume.
- Use the same YAML workflow across **Web Studio**, **Herdr Desktop App** (native GPUI mods), **Paseo** (native cross-platform plugin for desktop & mobile), or the **headless CLI/daemon runner**.
- Export workflows to your agent runtime (Claude Code, Codex, Antigravity, OpenCode, Hermes, Kiro) or to Google A2UI / Thesys OpenUI.

## Run locally

### Web Studio
Build the `awf` Rust binary (zero Node backend dependencies) and start the local server:

```bash
git clone https://github.com/Namho-Kang/AgenticWorkflow.git
cd AgenticWorkflow
cargo build --release --manifest-path rust/Cargo.toml
mkdir -p ~/.local/bin && cp rust/target/release/awf ~/.local/bin/awf
awf serve --port 9090
```

Open `http://127.0.0.1:9090` in your browser. Running locally detects your installed agent CLIs and models, manages `.agenticWorkflows/` folders, and runs live agent sessions, cron/webhook triggers, and shell verification gates on your machine.

### Headless CLI / Trigger Daemon

```bash
# Run a workflow once
awf run --once examples/workflow.yaml

# Run cron schedules & webhook triggers as a background daemon
awf daemon --dir .agenticWorkflows
```

### Herdr Desktop App Mods

```bash
node scripts/install-herdr-mods.mjs
```

Installs the native `agenticworkflow-canvas` and `agenticworkflow-builder` GPUI mods into `~/.config/herdr-app/mods/`.

### Paseo Plugin

The cross-platform Paseo plugin lives in `paseo-plugin/` (canvas, Kanban, visual builder, YAML editor, and live Paseo agent execution for desktop & mobile). See [paseo-plugin/OVERVIEW.md](./paseo-plugin/OVERVIEW.md) for details.

## Let your AI agent author and run workflows

Install the `agenticworkflow-author` and `agenticworkflow-runner` skills so your coding agent can both create and execute AgenticWorkflow YAML files:

```bash
# Project-local install for all detected providers
awf install skill --all

# Global install (user home directory)
awf install skill --all --global
```

If you are an AI agent working in this repository, read [AGENTS.md](./AGENTS.md).

## License

MIT
