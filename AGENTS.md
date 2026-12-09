# AGENTS.md

Instructions for AI coding agents entering this repository.

## Overview

AgentWorkflow v0.4 is a zero-dependency YAML workflow specification, browser studio (`index.html`), CLI validator/installer, and universal execution skill (`skills/agentworkflow/SKILL.md`).

All Node.js scripts use built-in modules only. Do not run `npm install` or add third-party packages.

## Repository layout

```text
index.html                         Single-file web studio (GitHub Pages entry)
spec/
  workflow.schema.json             JSON Schema (Draft 2020-12) for AgentWorkflow v0.4
  events.schema.json               JSON Schema for the v0.4 Runtime Event Protocol (SSE / NDJSON)
  runtime-profiles.json            Runtime capabilities, model/effort mappings, install paths
examples/
  workflow.v0.4.yaml               Reference v0.4 workflow (design -> implement -> review -> test)
  env-profile.example.json         Sample static host environment profile
skills/
  agentworkflow/SKILL.md           Universal interpreter skill for executing any v0.4 workflow
scripts/
  serve.mjs                        Local HTTP server (/api/fs, /api/run-step, /api/local-workflows)
  detect-env.mjs                   Scans installed agent CLIs and models into env-profile.json
  validate-workflow.mjs            Static and semantic YAML/graph validator
  install-workflow.mjs             Installs a specific workflow YAML into a target project
  install-skill.mjs                Installs skills/agentworkflow/SKILL.md into provider directories
  export-ui.mjs                    Converts a workflow YAML to Google A2UI or Thesys OpenUI
docs/
  environment-install-guide.md     Runtime capability matrix and manual setup notes
  runtime-protocol.md              Real-time SSE/NDJSON event protocol and human decision API
```

## Installing the AgentWorkflow skill

Install `skills/agentworkflow/SKILL.md` so you (or other agents in the workspace) can interpret and run any `AgentWorkflow v0.4` YAML file:

```bash
# Auto-detect installed providers and install into the current project
node scripts/install-skill.mjs

# Install into all supported providers in the current project
node scripts/install-skill.mjs --all

# Install globally into user home provider directories (~/.claude, ~/.codex, ~/.kiro, etc.)
node scripts/install-skill.mjs --all --global

# Install for specific providers only
node scripts/install-skill.mjs --provider claude-code,kiro --target /path/to/project

# Preview without writing files
node scripts/install-skill.mjs --all --dry-run
```

Provider install paths:

- `claude-code`: `.claude/skills/agentworkflow/SKILL.md` (global: `~/.claude/skills/agentworkflow/SKILL.md`)
- `codex`: `.codex/skills/agentworkflow/SKILL.md` (global: `~/.codex/skills/agentworkflow/SKILL.md`)
- `antigravity`: `.agents/skills/agentworkflow/SKILL.md` (global: `~/.gemini/antigravity/skills/agentworkflow/SKILL.md`)
- `opencode`: `.opencode/skills/agentworkflow/SKILL.md` (global: `~/.config/opencode/skills/agentworkflow/SKILL.md`)
- `hermes`: `.hermes/skills/agentworkflow/SKILL.md` (global: `~/.hermes/skills/agentworkflow/SKILL.md`)
- `kiro`: `.kiro/steering/agentworkflow.md` (global: `~/.kiro/steering/agentworkflow.md`)

## Installing a specific workflow into a project

```bash
# List supported runtimes
node scripts/install-workflow.mjs --list-runtimes

# Dry run
node scripts/install-workflow.mjs --runtime claude-code --workflow examples/workflow.v0.4.yaml --dry-run

# Install into a target repository
node scripts/install-workflow.mjs --runtime claude-code --workflow examples/workflow.v0.4.yaml --target /path/to/project
```

## Validation, UI export, and local server

```bash
# Validate a workflow file (strict mode checks schema, refs, loop bounds, orphan slots)
node scripts/validate-workflow.mjs examples/workflow.v0.4.yaml --strict

# Export a workflow to Google A2UI or Thesys OpenUI
node scripts/export-ui.mjs --format a2ui --workflow examples/workflow.v0.4.yaml --out ./workflow.a2ui.json
node scripts/export-ui.mjs --format openui --workflow examples/workflow.v0.4.yaml --out ./workflow.openui

# Start the local Studio server
node scripts/serve.mjs --port 9090
```

## Executing an AgentWorkflow v0.4 file

Read `skills/agentworkflow/SKILL.md` before running any workflow YAML. Key rules:

1. Substitute `{variable}` placeholders in input and output paths from `workspace.variables`.
2. Respect `trigger` (`manual`, `after_step`, `join: all | any`), `transitions.on_pass` (`goto`, `parallel`, conditional `when`), and `transitions.on_fail` (`bounds.max`, `inject`, `onExhausted`).
3. For `execution.mode: for_each`, fan out one worker per item up to `max_concurrency`, honoring `dependency_field` if set.
4. Never skip `verification` gates (`deterministic`, `judge`, `human`). Pause and ask the user on `human` gates before taking `on_pass`.

## Working in this repository

- Keep `env-profile.json` and `local-workflows/` untracked (both are in `.gitignore`).
- After editing `index.html`, check inline script syntax with `node -e` and test the local server.
- After editing `spec/` or `scripts/`, run `node scripts/validate-workflow.mjs examples/workflow.v0.4.yaml --strict` and dry-run `scripts/install-workflow.mjs` and `scripts/install-skill.mjs`.
