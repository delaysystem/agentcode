# Agent integrations

SolidUI and the authenticated curl gateway share persisted session controls. New sessions enable input/output PII protection and toxicity blocking; Laya starts off. Needle is commented out. Existing sessions retain their previous behavior. Changes apply to the next turn; paused dependencies must finish before settings change.

```json
{
  "integrations": {
    "laya": false,
    "routingRules": "",
    "inputPii": true,
    "inputToxicity": true,
    "outputPii": true,
    "outputToxicity": true
  }
}
```

Pass this object in session creation. Needle settings, controls, RPC bindings, and runtime hooks are commented out. Requests cannot activate Needle.

<!-- Needle integration disabled.
Pass this object in session creation. Needle accepts `off`, `activate`, and `execute`. Activation narrows eligible tools through Needle RPC and pauses external actions for a caller-supplied, schema-validated result. Execute mode requires a live policy and an authorized live adapter; unavailable adapters fail explicitly. Prompt actions still run in activation mode. Connected external agents are blocked in activation mode. After any caller-supplied activation result, switching that session back to live execution is prohibited; start a new session so fabricated preview facts cannot authorize real mutations.
-->

The protection pipeline replaces personal data with stable descriptive substitutes at model boundaries, including object keys and numeric identifiers. For example, an email becomes a unique address at `example.invalid`. Models are instructed to preserve these values. The encrypted session holds the restoration mapping; user-facing replies and validated action arguments receive the original values. Mappings never appear in snapshots. Enabled protection services fail closed on errors or timeouts. Model traces retain protected values; failed raw model exchanges are withheld. Snapshots and turns expose bounded integration timings without payloads. Integration deadlines respect the remaining turn budget, and caches stay scoped to the active session. Consent restrictions prevent outbound protection or handoff calls.

Input moderation checks user messages and model-bound conversation data. Output moderation checks model decisions before action execution and final replies before delivery. Privacy category S7 is allowed inside the protection service because ordinary personal details must be maskable; other safety categories remain subject to the service's blocking policy.

## Curl settings and resume

Use the same authenticated session endpoint as existing gateway requests. `AGENTCODE_URL`, `AGENTCODE_TOKEN`, and `SESSION_ID` refer to the active gateway, panel token, and session. Fetch the current revision before changing integrations:

```bash
curl --fail-with-body "$AGENTCODE_URL/v1/sessions/$SESSION_ID" \
  -H "Authorization: Bearer $AGENTCODE_TOKEN"
```

Write the chosen revision and settings to a JSON file, then PATCH it:

```json
{
  "revision": 3,
  "integrations": {
    "laya": true,
    "routingRules": "When the user requests a human, route to support. Otherwise continue."
  }
}
```

```bash
curl --fail-with-body -X PATCH "$AGENTCODE_URL/v1/sessions/$SESSION_ID" \
  -H "Authorization: Bearer $AGENTCODE_TOKEN" \
  -H 'Content-Type: application/json' --data-binary @integration-settings.json
```

A Laya recommendation sets `sessionStatus: "HANDOFF_PAUSED"` and supplies `handoff.channel`. It pauses autonomous execution; it does not deliver messages to an external human channel. Disabling Laya leaves the pause intact. Resume with a PATCH body containing `{"revision":CURRENT_REVISION,"resumeHandoff":true}`, the SolidUI resume button, or an exact user message `RESUME` (trimmed, case-insensitive). A resume message is persisted and deduplicated like other turns.

## Definition routing rules

Session rules override definition rules. Define a JSON string in an AgentScript comment:

```text
# @laya-routing "When the user requests a human, route to support. Otherwise continue."
```

For XML, use the same annotation in a comment:

```xml
<!-- @laya-routing "When the user requests a human, route to support. Otherwise continue." -->
```

An explicit policy can also supply `handoffRoutingRules`. Enabling Laya with empty effective rules is rejected.

## RPC service contracts

The gateway and local web Worker bind `LAYA` to `LayaRpc` and `TRUST_LAYER` to `TrustLayerWorkerEntrypoint`. Production and staging explicitly bind the same stateless service methods; session state and mappings stay in their separate Agentcode databases. Laya provider credentials and origin are server-owned and cannot be overridden by session settings.

<!-- Unrequested Salesforce action adapter and RPC execution transport disabled.
Non-prompt live actions resolve their adapter from `policy.resolvers[action.target]`. Adapters require explicit authorized tenants, input/output schemas, and the existing credential checks for HTTP or binding transports. A Workers RPC adapter uses:

```json
{
  "kind": "rpc",
  "binding": "AUTHORIZED_ACTIONS",
  "tenants": ["configured-tenant"],
  "inputSchema": {"type":"object"},
  "outputSchema": {"type":"object"}
}
```

Bind that name to the real, authorized action Worker. Its `invoke({tenant, identity, arguments, idempotencyKey, target})` method receives a server-bound actor ID, opaque subject reference, and session channel in `identity`. It must authorize the actor, tenant, and action target, deduplicate the idempotency key, execute the real action, and return the declared action outputs. Agentcode revalidates outputs and records the execution intent. An uncertain invocation is never automatically repeated. This change does not provision Salesforce credentials or create an action Worker.

RPC-connected receivers must also honor the propagated `integrations` and `modelBudget` fields on the invocation. 
-->

Connected agents that receive protected-session data must declare `modelProtection: "agentcode-v1"` in their configured target. The updated Agentcode connected-worker handler accepts protection settings through the authenticated `X-Agentcode-Integrations` header and protects its own model calls. Do not mark an older or incompatible receiver as supporting this contract.

## Run and verify

```bash
bun run typecheck:gateway
bun run typecheck:web
bun run typecheck:simulator
bun run web
```

`bun run dev` (also `bun run web`) builds SolidUI, migrates its D1 database, and starts SolidUI, Laya, Trust Layer, and tubot-sf-auth together in one Wrangler process. Each Worker loads secrets from its own config directory. Trust Layer’s custom Rust/WASM build runs from its project directory. The multiworker `wrangler dev` step runs under Node (its proxy control channel hangs under Bun); everything else stays on Bun. Use `bun run gateway:dev` for the gateway alone. Configure the existing local secrets in each project. Remote AI and Laya access must be available. No mocks substitute for missing services.

With the local web Worker running:

```bash
bun run test:integrations
```

The test uses a real email from `AGENTCODE_TEST_EMAIL` or the repository's Git identity. It independently reads and decrypts real local D1 state to verify persisted settings and mappings. Set `AGENTCODE_BASE_URL` and `AGENTCODE_TEST_STATE` when using a different port or persistence directory. It covers default settings, input protection and blocking, stale revisions, durable handoff, and both resume paths. Browser interaction still requires browser verification.

Deploy the edited Laya Worker before the edited Agentcode gateway so its named RPC entrypoint exists. Keep production deployment and commits behind the `AGENTS.md` live-verification gate.

### Curl end-to-end regression gate

Run `bun run test:integrations:curl` against an already-running local stack,
or `bun run test:integrations:ci` to build, migrate, start and stop the stack.
Every HTTP request uses the curl binary without mutation retries. The suite
checks invalid settings and IDs, UTF-8 limits, stale revisions, real input
blocking, both protection lanes, each toggle independently, disabled RPC,
model-request privacy, duplicate messages, Laya non-escalation/escalation,
durable pauses, and message/PATCH resume. Independent Wrangler D1 reads verify
persisted state. Hosted inference decisions must satisfy assertions; provider
errors fail the run. Output moderation is exercised on real model output;
this suite does not claim deterministic unsafe-output generation coverage.

The parent `.github/workflows/agentcode-integrations.yml` runs these checks in CI
and gates deployment. Configure the real credentials described in
`../docs/ci-secrets.md`; missing secrets fail rather than skip. Test databases
and raw model traces are never uploaded as CI artifacts.

The CI runner builds and migrates in separate phases, assigns an available
Worker port, and shares a fresh temporary D1 directory with the independent
Wrangler reader. It removes that directory on exit. Known startup error codes
are printed without Worker configuration or model payloads. A `MIGRATE_D1_FAILED`
error containing `EPERM` means the execution environment denies local sockets;
run the same command on the CI runner or a host that permits Worker processes.
The rejected-request check compares with the session's initial turn count,
which includes its real initialization turn.

`bun run dev -- --port 3107 --persist-to ./web-data` forwards the same absolute
persistence path to migration and runtime. E2E starts this launcher with prepared
assets and an isolated database. `--prepared` is internal to that runner.
