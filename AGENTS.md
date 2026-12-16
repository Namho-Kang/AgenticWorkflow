# AGENTS.md

Instructions for AI coding agents entering this repository.

## Overview

AgenticWorkflow is a YAML workflow specification and unified runtime suite: a compiled Rust backend binary (`awf` under `rust/`, serving the HTTP/SSE Studio backend, headless CLI & cron/webhook trigger daemon, detached Herdr worker, Paseo stdio RPC bridge, YAML/schema validator, runtime/skill installer, environment scanner, and A2UI/OpenUI exporter), browser studio (`index.html`), native Herdr GPUI mods (`herdr-mods/`), cross-platform Paseo plugin (`paseo-plugin/`), and two universal agent skills (`skills/agenticworkflow-author/SKILL.md` for creating/editing YAML and `skills/agenticworkflow-runner/SKILL.md` for executing it).

All remaining Node.js utility scripts under `scripts/` (`sync-core.mjs`, `test-live-engine.mjs`, `install-herdr-mods.mjs`, `setup.mjs`) use built-in modules only. Do not run `npm install` in the repository root or add third-party packages to root scripts (`paseo-plugin/` manages its own Paseo SDK dependencies separately, with `paseo-plugin/node_modules/` gitignored, and `rust/target/` holds compiled Rust build artifacts gitignored).

## Repository layout

```text
index.html                         Single-file web studio (Flow + Kanban + Visual Builder + YAML, GitHub Pages entry)
install.sh                         Selective sparse-checkout installer for macOS/Linux (--web | --herdr | --paseo | --skills | --all)
install.ps1                        Selective sparse-checkout installer for Windows PowerShell (-Mode web|herdr|paseo|skills|all)
core/
  builder-core.js                  SINGLE SOURCE OF TRUTH for Builder domain rules, auto-prompt, retry appendix, graph & step rewiring
  builder-core.d.ts                TypeScript declarations for core/builder-core.js
  flow-layout.js                   SINGLE SOURCE OF TRUTH for DAG layout, branch tones, RUNNING_BORDER_ANIM, zoom bounds, step run badges
  flow-layout.d.ts                 TypeScript declarations for core/flow-layout.js
  herdr-shared-ui.js               Shared palette and status helpers for Herdr GPUI mods (zero transparent strings)
  spec-meta.js                     Shared schema/profile constants derived from spec/
  spec-meta.d.ts                   TypeScript declarations for core/spec-meta.js
  yaml-core.js                     Shared browser/UI YAML parser, stringifier & validator
  yaml-core.d.ts                   TypeScript declarations for core/yaml-core.js
rust/
  Cargo.toml                       Unified Rust binary crate (`awf`)
  src/
    main.rs                        CLI entrypoint (`serve`, `run`, `daemon`, `triggers`, `validate`, `env`, `yaml`, `checkpoint`, `install`, `export`, `bridge`)
    server.rs                      HTTP + SSE Studio server (`/api/health`, `/api/fs`, `/api/workflows/run`, `/api/events`, `/api/checkpoint`, `/api/triggers`)
    bridge.rs                      NDJSON JSON-RPC 2.0 stdio daemon for Paseo plugin (`paseo.agents` reverse-RPC)
    detached.rs                    Detached execution worker & IPC control files for Herdr GPUI mod
    env_detect.rs                  Real-time scanner for installed agent CLIs and live model lists
    installer.rs                   Runtime/skill installers + A2UI & OpenUI exporters
    yaml_doc.rs                    Lossless YAML <-> JSON parser, folder scanner & strict validator
    triggers.rs                    Cron/webhook workflow trigger discovery
    spec.rs                        Embedded single source of truth from spec/, examples/, and skills/
    engine/                        DAG scheduler, expressions, prompts, transitions, for_each, cron, checkpoints, CLI/Herdr executors, live runner
  tests/                           Rust unit, DAG topology, HTTP/SSE server, detached run & stdio bridge integration tests
spec/
  workflow.schema.json             JSON Schema (Draft 2020-12) for AgenticWorkflow (single source of truth for specVersion)
  events.schema.json               JSON Schema for the Runtime Event Protocol (SSE / NDJSON)
  runtime-profiles.json            Runtime capabilities, model/effort mappings, install paths
herdr-mods/
  agenticworkflow-canvas/          Native Herdr GPUI Canvas mod (Flow + Kanban + detached `awf` engine + triggers + resume)
  agenticworkflow-builder/         Native Herdr GPUI Visual Builder & editable YAML mod
paseo-plugin/                      Cross-platform Paseo native plugin (React Native client + Node stdio bridge to `awf`)
examples/
  workflow.yaml                    Reference workflow (design -> implement -> review -> test)
  env-profile.example.json         Sample static host environment profile
skills/
  agenticworkflow-author/SKILL.md    Skill for authoring, editing, and validating workflow YAML files
  agenticworkflow-runner/SKILL.md    Skill for executing and orchestrating any workflow YAML
scripts/
  sync-core.mjs                    Syncs canonical core/ UI modules to index.html, herdr-mods/, and paseo-plugin/ (--check drift guard)
  test-live-engine.mjs             Unit test suite for core/ UI/validation modules & SSOT sync checks
  install-herdr-mods.mjs           Installs Herdr GPUI mods into ~/.config/herdr-app/mods/
  setup.mjs                        One-shot setup (`awf` build/install + core sync + env detect + skills + Herdr + Paseo)
docs/
  environment-install-guide.md     Runtime capability matrix and manual setup notes
  runtime-protocol.md              Real-time SSE/NDJSON event protocol and human decision API
```

## Installing the AgenticWorkflow skills

Install `agenticworkflow-author` and `agenticworkflow-runner` so you (or other agents in the workspace) can both create and run any `AgenticWorkflow` YAML file:

```bash
# Auto-detect installed providers and install both skills into the current project
awf install skill

# Install both skills into all supported providers in the current project
awf install skill --all

# Install globally into user home provider directories (~/.claude, ~/.codex, ~/.kiro, etc.)
awf install skill --all --global

# Install only one skill (--skill author | runner | all) or specific providers
awf install skill --skill author --provider claude-code,kiro --target /path/to/project

# Preview without writing files
awf install skill --all --dry-run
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
awf install workflow --list-runtimes

# Dry run
awf install workflow --runtime claude-code --workflow examples/workflow.yaml --dry-run

# Install into a target repository
awf install workflow --runtime claude-code --workflow examples/workflow.yaml --target /path/to/project
```

## Validation, UI export, and local server

```bash
# Validate a workflow file (strict mode checks schema, refs, loop bounds, orphan slots)
awf validate examples/workflow.yaml --strict

# Export a workflow to Google A2UI or Thesys OpenUI
awf export --format a2ui --workflow examples/workflow.yaml --out ./workflow.a2ui.json
awf export --format openui --workflow examples/workflow.yaml --out ./workflow.openui

# Start the local Studio server
awf serve --port 9090
```

## Authoring & executing an AgenticWorkflow file

- To create or edit a workflow YAML: read `skills/agenticworkflow-author/SKILL.md`.
- To run or resume a workflow YAML: read `skills/agenticworkflow-runner/SKILL.md`. Key rules:

1. Substitute `{variable}` placeholders in input and output paths from `workspace.variables`.
2. Respect `trigger` (`manual`, `after_step`, `join: all | any`), `transitions.on_pass` (`goto`, `parallel`, conditional `when`), and `transitions.on_fail` (`bounds.max`, `inject`, `onExhausted`).
3. For `execution.mode: for_each`, fan out one worker per item up to `max_concurrency`, honoring `dependency_field` if set.
4. Never skip `verification` gates (`deterministic`, `judge`, `human`). Pause and ask the user on `human` gates before taking `on_pass`.

## Working in this repository

- **Single Source of Truth (`core/` & `rust/`)**: Never duplicate shared Builder/UI layout logic across `index.html`, `herdr-mods/`, or `paseo-plugin/` (edit `core/*.js` then run `node scripts/sync-core.mjs` and verify with `node scripts/sync-core.mjs --check`), and never duplicate execution engine/server/YAML/validation logic outside `rust/`.
- Keep `env-profile.json`, `local-workflows/`, `rust/target/`, and `paseo-plugin/node_modules/` untracked (all in `.gitignore`).
- Keep workflows stored in `.agenticWorkflows/<id>.yaml`; never hardcode `specVersion`, model versions, or shell paths.
- After editing `index.html`, check inline script syntax with `node -e` and test the local server (`awf serve`).
- After editing `herdr-mods/`, reinstall with `node scripts/install-herdr-mods.mjs` and verify with `herdr-app check`.
- After editing `paseo-plugin/`, run `npx tsc --noEmit` inside `paseo-plugin/` and reload via `paseo plugin reload agenticworkflow`.
- After editing `rust/`, `spec/`, `examples/`, `skills/`, or `core/`, run `cargo test --manifest-path rust/Cargo.toml`, `cargo build --release --manifest-path rust/Cargo.toml`, install `awf` (`cp rust/target/release/awf ~/.local/bin/awf`), run `node scripts/sync-core.mjs --check`, `node scripts/test-live-engine.mjs`, `awf validate examples/workflow.yaml --strict`, and dry-run `awf install workflow` and `awf install skill`.
