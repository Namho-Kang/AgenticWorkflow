# AGENTS.md

Instructions for AI coding agents entering this repository.

## Overview

AgenticWorkflow is a zero-dependency YAML workflow specification, browser studio (`index.html`), native Herdr GPUI mods (`herdr-mods/`), cross-platform Paseo plugin (`paseo-plugin/`), headless CLI/daemon runner (`scripts/workflow-runner.mjs`), CLI validator/installer, and two universal agent skills (`skills/agenticworkflow-author/SKILL.md` for creating/editing YAML and `skills/agenticworkflow-runner/SKILL.md` for executing it).

All root Node.js scripts under `scripts/` use built-in modules only. Do not run `npm install` in the repository root or add third-party packages to root scripts (`paseo-plugin/` manages its own Paseo SDK dependencies separately, with `paseo-plugin/node_modules/` gitignored).

## Repository layout

```text
index.html                         Single-file web studio (Flow + Kanban + Visual Builder + YAML, GitHub Pages entry)
install.sh                         Selective sparse-checkout installer for macOS/Linux (--web | --herdr | --paseo | --skills | --all)
install.ps1                        Selective sparse-checkout installer for Windows PowerShell (-Mode web|herdr|paseo|skills|all)
core/
  builder-core.js                  SINGLE SOURCE OF TRUTH for Builder domain rules, auto-prompt, retry appendix, graph & step rewiring
  builder-core.d.ts                TypeScript declarations for core/builder-core.js
  live-engine.js                   SINGLE SOURCE OF TRUTH for DAG scheduler & live execution engine
spec/
  workflow.schema.json             JSON Schema (Draft 2020-12) for AgenticWorkflow (single source of truth for specVersion)
  events.schema.json               JSON Schema for the Runtime Event Protocol (SSE / NDJSON)
  runtime-profiles.json            Runtime capabilities, model/effort mappings, install paths
herdr-mods/
  agenticworkflow-canvas/          Native Herdr GPUI Canvas mod (Flow + Kanban + Live Engine + triggers + resume)
  agenticworkflow-builder/         Native Herdr GPUI Visual Builder & editable YAML mod
paseo-plugin/                      Cross-platform Paseo native plugin (React Native client + Node server runner)
examples/
  workflow.yaml                    Reference workflow (design -> implement -> review -> test)
  env-profile.example.json         Sample static host environment profile
skills/
  agenticworkflow-author/SKILL.md    Skill for authoring, editing, and validating workflow YAML files
  agenticworkflow-runner/SKILL.md    Skill for executing and orchestrating any workflow YAML
scripts/
  serve.mjs                        Local HTTP server (/api/fs, /api/workflows/run, /api/events, /api/checkpoint, /api/triggers)
  workflow-runner.mjs              Headless CLI & cron/webhook trigger daemon (--once, --daemon, --list-triggers)
  detect-env.mjs                   Real-time scanner for installed agent CLIs and live model lists
  spec-version.mjs                 Reads specVersion single source of truth from spec/workflow.schema.json
  yaml-json.mjs                    Lossless YAML <-> JSON & folder scan helper for Herdr mods
  sync-core.mjs                    Syncs canonical core/ modules to index.html, herdr-mods/, and paseo-plugin/ (--check drift guard)
  validate-workflow.mjs            Static and semantic YAML/graph validator
  test-live-engine.mjs             Unit test suite for the unified DAG scheduler & live execution engine
  install-workflow.mjs             Installs a specific workflow YAML into a target project
  install-skill.mjs                Installs author & runner skills into provider directories
  install-herdr-mods.mjs           Installs Herdr GPUI mods into ~/.config/herdr-app/mods/
  setup.mjs                        One-shot setup (core sync + env detect + skills + Herdr + Paseo)
  export-ui.mjs                    Converts a workflow YAML to Google A2UI or Thesys OpenUI
docs/
  environment-install-guide.md     Runtime capability matrix and manual setup notes
  runtime-protocol.md              Real-time SSE/NDJSON event protocol and human decision API
```

## Installing the AgenticWorkflow skills

Install `agenticworkflow-author` and `agenticworkflow-runner` so you (or other agents in the workspace) can both create and run any `AgenticWorkflow` YAML file:

```bash
# Auto-detect installed providers and install both skills into the current project
node scripts/install-skill.mjs

# Install both skills into all supported providers in the current project
node scripts/install-skill.mjs --all

# Install globally into user home provider directories (~/.claude, ~/.codex, ~/.kiro, etc.)
node scripts/install-skill.mjs --all --global

# Install only one skill (--skill author | runner | all) or specific providers
node scripts/install-skill.mjs --skill author --provider claude-code,kiro --target /path/to/project

# Preview without writing files
node scripts/install-skill.mjs --all --dry-run
```

Provider install paths (`<skill>` = `agenticworkflow-author` and `agenticworkflow-runner`):

- `claude-code`: `.claude/skills/<skill>/SKILL.md` (global: `~/.claude/skills/<skill>/SKILL.md`)
- `codex`: `.codex/skills/<skill>/SKILL.md` (global: `~/.codex/skills/<skill>/SKILL.md`)
- `antigravity`: `.agents/skills/<skill>/SKILL.md` (global: `~/.gemini/config/skills/<skill>/SKILL.md`)
- `opencode`: `.opencode/skills/<skill>/SKILL.md` (global: `~/.config/opencode/skills/<skill>/SKILL.md`)
- `hermes`: `.hermes/skills/<skill>/SKILL.md` (global: `~/.hermes/skills/<skill>/SKILL.md`)
- `kiro`: `.kiro/steering/<skill>.md` (global: `~/.kiro/steering/<skill>.md`)

## Installing a specific workflow into a project

```bash
# List supported runtimes
node scripts/install-workflow.mjs --list-runtimes

# Dry run
node scripts/install-workflow.mjs --runtime claude-code --workflow examples/workflow.yaml --dry-run

# Install into a target repository
node scripts/install-workflow.mjs --runtime claude-code --workflow examples/workflow.yaml --target /path/to/project
```

## Validation, UI export, and local server

```bash
# Validate a workflow file (strict mode checks schema, refs, loop bounds, orphan slots)
node scripts/validate-workflow.mjs examples/workflow.yaml --strict

# Export a workflow to Google A2UI or Thesys OpenUI
node scripts/export-ui.mjs --format a2ui --workflow examples/workflow.yaml --out ./workflow.a2ui.json
node scripts/export-ui.mjs --format openui --workflow examples/workflow.yaml --out ./workflow.openui

# Start the local Studio server
node scripts/serve.mjs --port 9090
```

## Authoring & executing an AgenticWorkflow file

- To create or edit a workflow YAML: read `skills/agenticworkflow-author/SKILL.md`.
- To run or resume a workflow YAML: read `skills/agenticworkflow-runner/SKILL.md`. Key rules:

1. Substitute `{variable}` placeholders in input and output paths from `workspace.variables`.
2. Respect `trigger` (`manual`, `after_step`, `join: all | any`), `transitions.on_pass` (`goto`, `parallel`, conditional `when`), and `transitions.on_fail` (`bounds.max`, `inject`, `onExhausted`).
3. For `execution.mode: for_each`, fan out one worker per item up to `max_concurrency`, honoring `dependency_field` if set.
4. Never skip `verification` gates (`deterministic`, `judge`, `human`). Pause and ask the user on `human` gates before taking `on_pass`.

## Working in this repository

- **Single Source of Truth (`core/`)**: Never duplicate shared Builder or Engine logic in `index.html`, `herdr-mods/`, or `paseo-plugin/`. Edit `core/builder-core.js` or `core/live-engine.js`, then run `node scripts/sync-core.mjs` (and verify with `node scripts/sync-core.mjs --check`).
- Keep `env-profile.json`, `local-workflows/`, and `paseo-plugin/node_modules/` untracked (all in `.gitignore`).
- Keep workflows stored in `.agenticWorkflows/<id>.yaml`; never hardcode `specVersion`, model versions, or shell paths.
- After editing `index.html`, check inline script syntax with `node -e` and test the local server.
- After editing `herdr-mods/`, reinstall with `node scripts/install-herdr-mods.mjs` and verify with `herdr-app check`.
- After editing `paseo-plugin/`, run `npx tsc --noEmit` inside `paseo-plugin/` and reload via `paseo plugin reload agenticworkflow`.
- After editing `spec/`, `scripts/`, or `live-engine.js`, run `node scripts/test-live-engine.mjs`, `node scripts/validate-workflow.mjs examples/workflow.yaml --strict`, and dry-run `scripts/install-workflow.mjs` and `scripts/install-skill.mjs`.
