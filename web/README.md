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
session, chat. Each turn shows: thinking trace, action calls with the AI's
full arguments JSON, raw AI exchange (exact prompt in, raw response out),
model calls with full request JSON (`agentforce`/`tools` collapsed, click to
expand), CEL gating tables, raw turn JSON.

Individual steps (run automatically by `preweb`):

- `bun run web:corpora` — regenerates `web/corpora.gen.ts` from the example
  corpora (61 sources) plus the n-cel WASM version pin
- `bun run web:build` — builds the SolidJS UI into `web/dist/`
- `bun run web:migrate` — applies D1 migrations to the local database

## API

- `GET /api/sources` — bundled agent sources
- `POST /api/sessions` — `{source, tenant?, subject?, channel?, timeZone?, actionMode?}` → session + init turn
- `POST /api/sessions/:id/messages` — `{text}` → turn + thinking
- `GET /api/sessions/:id/turns` — all turns so far
- `GET /api/sessions/:id/report` — full-turns.json download
- `GET /api/sessions/:id/bundle` — bundle.json download
- `GET /api/sessions/:id/inspect` — live worker state
- `DELETE /api/sessions/:id` — close session

## Limits

- Local development only (`wrangler dev`, never deployed): sessions live in
  isolate memory, so restarting dev — or any file save that triggers a reload
  — drops open sessions (state rows remain in the local D1).
- All web sessions share one local D1 (`agentcode-simulation`); rows are
  isolated by tenant/session keys.
- No auth: loopback only.
- The CLI tester (`tester.ts`) is unchanged and still backs the scripted gates.
  `formatThinking` lives in `cli/thinking.ts`, shared by both.
