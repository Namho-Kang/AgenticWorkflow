AgenticWorkflow adds a visual YAML workflow builder, an interactive DAG canvas, and a multi-agent workflow runner to Paseo. It lets you design, validate, and run multi-step agent pipelines with verification gates, conditional branches, parallel forks, and bounded retry loops directly inside a workspace.

## How it works

The plugin registers two workspace panels, Workflow Canvas and Workflow Builder, along with a file panel for `.yaml` and `.yml` files, a standalone screen, Command Center actions, and a `/workflow` slash command. You can split Workflow Canvas and Workflow Builder side by side while editing a workflow.

In dry-run mode, the runner steps through transitions and prints prompts without creating agents. In live mode, the daemon creates a Paseo agent for each executed step using the selected provider, model, and effort level, sends the rendered step prompt, and tracks progress in real time. Completed step agents remain open in the workspace so you can inspect their conversation at any time.

## Setup and requirements

- Requires Paseo `>=0.20.3` on macOS, Linux, or Windows.
- Live runs require at least one configured agent provider in Paseo. Available providers, models, and effort options are queried dynamically from the daemon.
- Workflows are discovered in `.agenticWorkflows/`, `local-workflows/`, and `examples/workflow.yaml` inside the active workspace. New or edited workflows save to `.agenticWorkflows/<id>.yaml`.

## Capabilities and limits

- Supports `manual`, `after_step`, `schedule`, and `webhook` triggers, `for_each` item fan-out with dependency ordering and concurrency limits, `deterministic`, `judge`, and `human` verification gates, retry escalation, and `uses` sub-workflow composition.
- Saves run checkpoints to `.agenticWorkflows/.runs/latest.json` so interrupted runs can resume from the last checkpoint.
- Runs deterministic verification commands and git commit lookups inside the selected workspace directory on the daemon host.
- Reads and writes only workspace workflow files, declared step artifacts, and run checkpoints; it does not send data to external services outside the configured Paseo agent providers.
- Scheduled triggers run only while the Paseo daemon and plugin are active.
