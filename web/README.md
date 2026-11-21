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

## Hosted sandbox (sandbox.tubot.lat)

The same worker deploys as `agentcode-web-sandbox` (`env.sandbox` in
`wrangler.web.jsonc`) behind the `sandbox.tubot.lat` custom domain:

```sh
bun run web:corpora && bun run web:build
npx wrangler deploy --config wrangler.web.jsonc --env sandbox
```

Secrets (per env, never in vars): `AGENTCODE_STATE_KEY`, `GOOGLE_API_KEY`,
`SF_AUTH_CALLER_KEY`, `SEARCHER_CALLER_KEY`.
Set each with `npx wrangler secret put --config wrangler.web.jsonc --env
sandbox <NAME>`. The sandbox shares the staging D1 (`agentcode-gateway-staging`)
and staging sf-auth; sessions stay isolated by tenant/session keys.
(`SF_AUTH_CALLER_KEY` here equals the `AUTH_CALLER_KEY_AGENTCODE_NEXT`
rotation slot on `tubot-sf-auth-staging`, so staging keeps its own key.)

Access is guarded at the Cloudflare edge by a Zero Trust Access application
on `sandbox.tubot.lat` with a service-token-only policy (no interactive
login). The worker sets `TRUST_ACCESS_EDGE=true` and `workers_dev=false`, so
the Access-guarded custom domain is the only entry point; there is no unlock
screen and no worker-side key. Every request must carry the service token:

```sh
curl -H "CF-Access-Client-Id: <id>" -H "CF-Access-Client-Secret: <secret>" \
  https://sandbox.tubot.lat/api/sources
```

Browsers cannot send these headers natively, so use a header-injecting
extension (e.g. ModHeader with both headers on `sandbox.tubot.lat`). To
rotate: create a new service token, swap the policy to it, delete the old one.
To add interactive login later, add an identity rule (e.g. email OTP) to the
same policy. Localhost needs no token.

## Limits

- Local dev (`wrangler dev`) or the Access-guarded sandbox above; never an
  open deployment. Encrypted sessions, registrations and execution traces
  survive restarts in local D1.
- All web sessions share one local D1 (`agentcode-simulation`); rows are
  isolated by tenant/session keys.
- No auth: loopback only.
- The core records every runtime operation as nested spans with durations and
  input/output references. Each turn's Execution trace starts collapsed, including
  failed turns. Input and Output panels open independently. Model attempts retain
  the exact provider exchange; credentials are redacted. Older turns without
  recorded spans retain their Raw turn JSON. CLI text output remains available.
