# Agentcode Gateway

A secure Worker gateway in front of the agent runtime. Drive any bundled
agent script with plain `curl`, receive real-time turns over SSE (default) or
a PartyKit WebSocket room, and deliver inbound events through signed
webhooks. A `tubot-new-panel` account is required: every `/v1/*` call carries
that account's OAuth Bearer token, and the tenant is always derived from the
token — never from a request field.

## Base URL

Local: `http://127.0.0.1:8792` (see below). Deployed workers expose the same
paths on their `workers.dev` hostname or custom domain.

## 1. Get a token

Production and staging use the normal panel login (Kinde). For headless
testing against a staging panel that sets `TEST_AUTH_SECRET`:

```sh
PANEL=https://staging-panel.tubot.lat
TOKEN=$(curl -s -X POST $PANEL/api/auth/test-login \
  -H 'Content-Type: application/json' \
  -d '{"test_secret":"<staging secret>","user_id":"ci-user","team_id":"ci-team"}' | jq -r .access_token)
```

Never set `TEST_AUTH_SECRET` on production.

## 2. Chat with an agent script over curl

Every mutating call needs `Idempotency-Key: sha256:<64 hex>`; replays with
the same key and body return the recorded response, changed bodies fail.

```sh
GW=http://127.0.0.1:8792
SCRIPT=examples/runtime-status/status.agent
KEY() { printf 'sha256:'; openssl rand -hex 32; }

# List available agent script paths.
curl -s $GW/v1/scripts -H "Authorization: Bearer $TOKEN" | jq .scripts[0:3]

# Create a session. agentScript is required (or X-Agent-Script header).
# New sessions default to input/output PII and toxicity protection on
# (Laya off); pass "integrations" to override for the session's topology.
SESSION=$(curl -s -X POST $GW/v1/sessions \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $(KEY)" \
  -d "{\"agentScript\":\"$SCRIPT\",\"subject\":\"alice\",\"channel\":\"curl\"}")
echo $SESSION | jq '{id, sessionStatus}'
ID=$(echo $SESSION | jq -r .id)

# Send a message; add "entry" to run a workflow or action directly.
curl -s -X POST $GW/v1/sessions/$ID/messages \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $(KEY)" \
  -d '{"id":"msg-1","text":"Report the current runtime database status.",
       "entry":{"kind":"workflow","target":"status_report",
                "inputs":{"question":"Report the current runtime database status."}}}' \
  | jq '{sessionStatus, turn: .turn.turnOutput}'

# Inspect, page history, close.
curl -s $GW/v1/sessions/$ID -H "Authorization: Bearer $TOKEN" | jq .summary
curl -s "$GW/v1/sessions/$ID/turns?after=-1" -H "Authorization: Bearer $TOKEN" | jq .turns[0].turn.turnId
curl -s -X DELETE $GW/v1/sessions/$ID -H "Authorization: Bearer $TOKEN"
```

## 2b. Salesforce saved agents (D1) over curl

When the gateway holds an `SF_AUTH_CALLER_KEY`, sessions can run an
Agentforce agentscript saved in Salesforce D1 instead of a bundled corpus
path. The gateway signs every sf-auth call with a per-org HMAC envelope
(`agentcode` caller id); the team scope always comes from your panel token.

```sh
# List saved agents for one org (15-18 char Salesforce org id).
curl -s "$GW/v1/sf-agents?org=00Dxx0000000001EAE" \
  -H "Authorization: Bearer $TOKEN" | jq .agents

# Create a session from a saved agent. Exactly one of agentScript/sfAuth;
# linked values come from your connected session (see web /api/source-setup).
curl -s -X POST $GW/v1/sessions \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $(KEY)" \
  -d '{"sfAuth":{"org":"00Dxx0000000001EAE","agent":"ServiceAgent"},
       "actionMode":"console","subject":"alice","channel":"curl",
       "linked":{"@MessagingSession.MessagingEndUserId":"e2e-test"}}' \
  | jq '{id, agentScript}'

# Errors: 400 both sources / bad org / agent missing, 404 unknown agent,
# 413 agent too large, 503 sf-auth not configured or unreachable.
```

## 3. Stubs (console actions)

Create the session with `"actionMode":"console","mockWait":true`. When an
action needs a real-world result the turn pauses instead of executing:

```json
{ "sessionStatus": "AWAITING_STUB",
  "pendingAction": { "id": "…", "action": "Status", "outputSchema": { … } } }
```

Answer with the schema-valid output (a wrong shape returns 400 and keeps the
pause), or omit `output` to re-check:

```sh
curl -s -X POST $GW/v1/sessions/$ID/continuations \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $(KEY)" \
  -d '{"pendingId":"<pending id>","output":[{"sessions":1,"latest_version":1}]}' \
  | jq '{sessionStatus, summary: .turn.entryOutputs.summary}'
```

## 4. Real-time: SSE (default) and PartyKit WebSocket

```sh
# Server-sent events: open first, then send messages; a "turn" event arrives.
curl -N $GW/v1/sessions/$ID/stream -H "Authorization: Bearer $TOKEN"

# WebSocket room (PartyKit Durable Object). Browsers cannot set headers, so
# the token travels as ?access_token= here; curl clients may use either.
websocat "ws://127.0.0.1:8792/parties/session-room/$ID?access_token=$TOKEN"
# > {"type":"ping"}                       -> {"type":"pong","at":…}
# > {"type":"message","id":"m-2","text":"…"} -> {"type":"turn",…} broadcast
# > {"type":"continuation","pendingId":"…","output":{…}}
```

## 5. Webhooks

Register a channel (returns the secret once when generated):

```sh
CH=$(curl -s -X POST $GW/v1/channels \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $(KEY)" \
  -d '{"channel":"support-hook","agentScript":"'$SCRIPT'",
       "subject":"hook-user","callbackUrl":"https://ops.example.com/agent-cb"}')
echo $CH | jq '{webhookPath, webhookSecret}'
```

Channels accept the same `"integrations"` object as session creation; it
becomes the policy for that channel's webhook/cron conversation sessions
(omitted means the secure session default). `GET /v1/channels` reports each
channel's stored policy, or `null` when it predates the setting.

Inbound events are HMAC-signed (`X-Webhook-Timestamp` unix seconds,
`X-Webhook-Signature: sha256=hmac(secret, timestamp + "." + rawBody)`),
acknowledged with `202`, executed from the Queue, published to the session
room, and forwarded to your callback URL with the same signature scheme plus
an `Idempotency-Key`. Duplicate event ids are deduplicated. A
`payload.text` becomes a chat turn, a `payload.continuation` resumes a stub,
anything else is delivered to matching agent triggers (`POST /v1/events`
does the same synchronously for panel-authed callers).

```sh
TS=$(date +%s); BODY='{"id":"evt-1","type":"message.received",
  "occurredAt":"2026-10-13T00:00:00.000Z","payload":{"text":"Hello"}}'
SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$SECRET")
curl -s -o /dev/null -w '%{http_code}\n' -X POST $GW$WEBHOOK_PATH \
  -H 'Content-Type: application/json' \
  -H "X-Webhook-Timestamp: $TS" -H "X-Webhook-Signature: sha256=$SIG" \
  -d "$BODY"
```

## 6. Local development

```sh
cd agentcode
bunx wrangler d1 migrations apply STATE --local --persist-to /tmp/gw-state
bun run gateway:dev -- --port 8792 --ip 127.0.0.1 --persist-to /tmp/gw-state \
  --var PANEL_BASE_URL:http://127.0.0.1:8791
```

(`bun run dev` starts the SolidUI + Laya + Trust Layer stack instead; see
[integration controls](README.integrations.md).)

Secrets (never in `wrangler.jsonc`): `AGENTCODE_STATE_KEY` (32-byte hex),
`GROQ_API_KEY`, `GOOGLE_API_KEY`, `CEREBRAS_API_KEY` (L1 fallback). Vars: `PANEL_BASE_URL`, `GATEWAY_PROVIDER`
(`groq` default; `google`, `google-direct`, or `workers-ai`), `GATEWAY_RATE_LIMIT_PER_MIN`.

## 7. Verification

`bun test/gateway-live.ts` boots a real panel Worker (staging
`test-login`, Kinde bypassed by a throwaway secret) plus this gateway with
real local D1, then asserts auth, tenant isolation, sessions, stubs, SSE,
WebSocket, webhooks with signed callbacks, blind D1 checks, and erasure.

See [integration controls](README.integrations.md) for Laya handoff and resume, and independent input/output PII and toxicity switches over Workers RPC. Needle is commented out.
