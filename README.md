# AgenticWorkflow

Build, visualize, and run multi-step AI agent workflows in plain YAML.

Try the studio in your browser: https://namho-kang.github.io/AgenticWorkflow/

## What you can do

- Design step-by-step pipelines with parallel branches, verification gates, human approval checkpoints, and bounded retry loops.
- Test individual steps or the full workflow right on the canvas in dry-run or live mode.
- Export workflows to your agent runtime (Claude Code, Codex, Antigravity, OpenCode, Hermes, Kiro) or to Google A2UI / Thesys OpenUI.

## Run locally

Requires Node.js (no `npm install` needed):

```bash
git clone https://github.com/Namho-Kang/AgenticWorkflow.git
cd AgenticWorkflow
node scripts/serve.mjs --port 9090
```

Open `http://127.0.0.1:9090` in your browser. Running locally detects your installed agent CLIs, lets you pick local folders, and runs shell verification gates on your machine.

## Let your AI agent author and run workflows

Install the `agenticworkflow-author` and `agenticworkflow-runner` skills so your coding agent can both create and execute `AgenticWorkflow v0.4` YAML files:

```bash
# Project-local install for all detected providers
node scripts/install-skill.mjs --all

# Global install (user home directory)
node scripts/install-skill.mjs --all --global
```

If you are an AI agent working in this repository, read [AGENTS.md](./AGENTS.md).

## License

MIT
