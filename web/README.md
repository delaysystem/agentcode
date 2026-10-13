# Agent Web Tester (Worker)

SolidJS testing tool for agentcode sessions, served entirely by a Cloudflare
Worker under `wrangler dev`. Same engine as the CLI tester: simulator commands
(describe/compile/run) execute in-process, CEL evaluates in-process against the
bundled n-cel WASM build, corpora are bundled at build time, and reasoning goes
through the remote AI binding to Google AI Studio. No Bun runtime involved.

## Start

```sh
cd agentcode
bun run web        # corpora + UI build + D1 migrate, then wrangler dev
```

Then open http://127.0.0.1:3107/ in a browser, pick an agent source, start a
session, chat. Each turn has a collapsed execution trace: nested runtime
steps, latency bars, statuses, and independently expandable inputs and outputs.
Model attempts include the actual request and raw provider response. Raw turn
JSON remains available separately.

Individual steps (run automatically by `preweb`):

- `bun run web:corpora` — regenerates `web/corpora.gen.ts` from the example
  corpora (every `.agent`, `.legacyagent`, `genAiPlannerBundle` and
  `botVersion` file found dynamically, plus the n-cel WASM version pin)
- `bun run web:build` — builds the SolidJS UI into `web/dist/`
- `bun run web:migrate` — applies D1 migrations to the local database

## API

- `GET /api/sources` — bundled agent sources
- `POST /api/sessions` — `{source, tenant?, subject?, channel?, timeZone?, actionMode?}` → session + init turn
- `POST /api/sessions/:id/messages` — `{text}` → turn with execution trace
- `GET /api/sessions/:id/turns` — all turns so far
- `GET /api/sessions/:id/report` — full-turns.json download
- `GET /api/sessions/:id/bundle` — bundle.json download
- `GET /api/sessions/:id/inspect` — live worker state
- `DELETE /api/sessions/:id` — close session

## Limits

- Local development only (`wrangler dev`, never deployed). Encrypted sessions,
  registrations and execution traces survive restarts in local D1.
- All web sessions share one local D1 (`agentcode-simulation`); rows are
  isolated by tenant/session keys.
- No auth: loopback only.
- The core records every runtime operation as nested spans with durations and
  input/output references. Each turn's Execution trace starts collapsed, including
  failed turns. Input and Output panels open independently. Model attempts retain
  the exact provider exchange; credentials are redacted. Older turns without
  recorded spans retain their Raw turn JSON. CLI text output remains available.
