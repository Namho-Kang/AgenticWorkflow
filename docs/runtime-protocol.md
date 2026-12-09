# AgenticWorkflow v0.4 Runtime Event Protocol

Real-time wire protocol between workflow executors (orchestrator agents or CLI runners) and dashboards (such as AgenticWorkflow Studio).

Schema: [spec/events.schema.json](../spec/events.schema.json)

## 1. Event envelope

Every runtime event is a single JSON object. Transports may send it as:

- **SSE** (`GET /api/events` or `GET /api/events?runId=<id>`)
- **NDJSON** (one JSON object per line on stdout)
- **HTTP webhook / ingest** (`POST /api/runs/:runId/events`)

```json
{
  "protocolVersion": "0.4",
  "runId": "run_20261209_001",
  "seq": 3,
  "timestamp": "2026-12-09T08:00:02.120Z",
  "workflowId": "dev-review-test-loop",
  "stepId": "design",
  "type": "gate.waiting_human",
  "payload": {
    "gateId": "design_approval",
    "gateType": "human",
    "message": "Approve the architecture spec?"
  }
}
```

## 2. Standard event types

| Event | Scope | Meaning |
| --- | --- | --- |
| `run.started` | Run | Workflow execution began (`payload.mode`: `dry-run` or `live`) |
| `run.completed` | Run | Reached `END` |
| `run.failed` | Run | Stopped on unhandled failure or `ABORT` |
| `run.aborted` | Run | Stopped by user or external signal |
| `step.started` | Step | Step execution started (`payload.agent`, `payload.model`) |
| `step.log` | Step | Structured log line (`payload.level`, `payload.message`) |
| `step.passed` | Step | Step and all gates passed (`payload.durationMs`) |
| `step.failed` | Step | Step or a gate failed (`payload.durationMs`) |
| `branch.forked` | Step | Parallel fork started (`payload.targets`) |
| `branch.joined` | Step | Parallel branches converged at join step |
| `gate.checked` | Gate | Deterministic or judge gate finished (`payload.gateId`, `payload.ok`, `payload.exitCode`) |
| `gate.waiting_human` | Gate | Run paused waiting for human approval (`payload.gateId`, `payload.message`) |
| `gate.human_resolved` | Gate | Human submitted decision (`payload.decision`: `approve` or `reject`, optional `payload.comment`) |
| `loop.retrying` | Loop | Taking `on_fail` retry edge (`payload.from`, `payload.to`, `payload.attempt`, `payload.max`) |
| `loop.exhausted` | Loop | Retry `bounds.max` reached (`payload.terminal`: `HUMAN_ESCALATION` or `ABORT`) |

## 3. Local server HTTP / SSE endpoints (`scripts/serve.mjs`)

- `GET /api/events` — Subscribe to live SSE events (`?runId=<id>` to filter by run). Sends `event: <type>\ndata: <json>\n\n`.
- `POST /api/runs/:runId/events` — Ingest an event from an external agent or runner and broadcast it to all connected dashboards.
- `POST /api/runs/:runId/decision` — Submit a human gate decision (`{ "stepId": "design", "gateId": "design_approval", "decision": "approve", "comment": "" }`), which broadcasts `gate.human_resolved`.
- `GET /api/runs/:runId/decision?stepId=<id>` — Poll the latest human decision for a paused step (useful for CLI agents waiting on dashboard approval).

### Example: external agent streaming live progress to Studio

```bash
# 1. Start a step on the live canvas
curl -X POST http://127.0.0.1:9090/api/runs/run_1/events \
  -H "Content-Type: application/json" \
  -d '{"type":"step.started","workflowId":"dev-review-test-loop","stepId":"design","payload":{"agent":"architect-agent","model":"opus"}}'

# 2. Pause for human approval on the canvas card
curl -X POST http://127.0.0.1:9090/api/runs/run_1/events \
  -H "Content-Type: application/json" \
  -d '{"type":"gate.waiting_human","stepId":"design","payload":{"gateId":"design_approval","message":"Approve design spec?"}}'
```
