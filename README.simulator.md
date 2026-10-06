# Local Workers simulator

For a setup wizard, saved profiles, JSON conversations and terminal chat starting from an agent file, use [the agent file tester](README.tester.md).

Compiler 0.3.0 also supports live prompt templates, workflows, orchestration, bundles, connected Workers and event/cron entry points. See [Live execution](README.live.md) for contracts, commands and real-environment verification. Recompile earlier bundles for IR version 2.

Run commands from the repository root. Bun is terminal/file transport and launches Wrangler. Compilation, interpretation, reasoning, CEL RPC, ledger validation, encryption, and SQLite persistence execute in local Workers. Wrangler uses its supported Node host to start workerd; the launcher has no HTTP server or database implementation. Nothing here deploys a Worker or invokes Salesforce mutations.

## Install and run

```sh
git submodule update --init agentcode/agentscript-source-code
bun install --cwd agentcode
# Store a persistent 32-byte hex key in agentcode/.dev.vars as AGENTCODE_STATE_KEY.
# See agentcode/.dev.vars.example; local file values take precedence.

bun run agentcode -- compile \
  --source agentcode/test/fixtures/service.agent \
  --metadata-root agentcode/test/fixtures \
  --policy agentcode/test/fixtures/policy.json --out /tmp/agentcode-bundle

bun run agentcode -- run --bundle /tmp/agentcode-bundle/bundle.json \
  --context agentcode/test/fixtures/context.json \
  --actions agentcode/test/fixtures/actions.json \
  --messages agentcode/test/fixtures/messages.json --tenant synthetic-demo \
  --state-dir /tmp/agentcode-state --out /tmp/agentcode-conversation

bun run agentcode -- replay --fixture agentcode/agentcode-plan/tools/fixture.yaml \
  --out /tmp/agentcode-replay
bun run agentcode -- validate-trace --trace /tmp/agentcode-conversation/audit-ledger.yaml \
  --out /tmp/agentcode-validation
bun run agentcode -- compare-traces --actual /tmp/agentcode-conversation/audit-ledger.yaml \
  --expected /tmp/agentcode-conversation/audit-ledger.yaml --out /tmp/agentcode-comparison

bun run agentcode -- corpus --metadata-root agentcode/agents-example-1 --out /tmp/corpus-1
bun run agentcode -- corpus --metadata-root agentcode/agents-example-2 --out /tmp/corpus-2
bun run agentcode -- corpus --metadata-root agentcode/agents-example-3 --out /tmp/corpus-3
```

Keep the same encryption key and state directory for restart/resume. Expired sessions create a new session and rerun identity/risk initialization from the supplied channel context. Omit `--messages` for interactive input (`/exit`, `/handoff`), and add `--resume <printed-session-id>` to continue. `--reasoning <json-path>` overrides the scripted reasoning in the context file. Input paths are explicit; output directories contain private files with mode 0600. Losing the key prevents reading previous sessions. Never commit keys or real transcripts.

Every run/replay prints `conversation-summary.yaml`. Failed and interrupted runs also export status and completed turns. Synthetic runs additionally export `audit-ledger.yaml`; replay writes its validation report. Summaries contain initial/terminal state, phase skips, routing, action exposure and rechecks, simulated results, provenance mutations, confirmation, generators and failures. Non-synthetic exports redact content and retain decision evidence; content-bearing persistent state is AES-GCM encrypted. YAML is a view of the encrypted session; a separate append-only, HMAC-linked decision chain supplies integrity verification.

The simulator starts both Workers on `127.0.0.1`, with an ephemeral harness secret. Its service binding calls the existing n-cel `CelRpcService`; the public n-cel bearer-auth path is unchanged. CEL artifacts identify the actual WASM hash. Source, compiler, IR and CEL versions are pinned by the content-hashed bundle. Provider/model identifiers are pinned in encrypted session state and recorded on each inference/synthesis call.

## Contracts

`policy.json` is explicit simulation metadata, not inferred permission. It declares variable types, defaults, tiers and writers; topic extraction/visibility; subagent/action intersection; action schemas/bindings/assurance; source confirmation policy; interrupts, templates, budgets and retention. Class A source-silent confirmation defaults to required. Explicit legacy confirmation flags are preserved. Confirmation affirmations must be declared as normalized phrases in `provider.confirmationAffirmations`; a model flag alone cannot authorize dispatch.

The fixtures are explicitly synthetic. Simulation action registries require `mode: simulated-mock`, a seed, exact target URIs and declared output/fault fixtures. Missing targets, schemas or fixtures reject. Live prompt execution uses the separate `local-live` mode. Model extraction cannot write verified/authentication variables. Action outputs undergo schema and writer checks before committing; ownership checks precede disclosure. Money uses integer minor units.

Persistence uses local D1 SQLite, tenant/subject/message HMAC identifiers, per-session leases, transactional version checks, encrypted dedup responses and action intents. Live state is bounded at 256 KB; encrypted completed turns are stored separately and checked for sequence and closure when loaded. Content uses tenant-scoped subject keys wrapped with the environment key. Exports and inspection write content-free access logs. Subject erasure removes active content and its subject key while preserving the decision chain; exported files and external backups have their own retention scope. Uncertain interrupted intents never redispatch automatically. Idle expiry defaults to 24 hours, absolute expiry to seven days, content retention to 30 days (configurable downward), and content-free traces to 13 calendar months. Cleanup runs on local state access; there is no background cloud schedule.

## Workers AI

The CLI reads `AGENTCODE_STATE_KEY` and optional `CLOUDFLARE_ACCOUNT_ID` from `agentcode/.dev.vars`. Keep this ignored local file private and retain its encryption key when resuming sessions. Local file values take precedence, matching Wrangler; shell values apply to settings absent from the file.

For a synthetic hosted-model evaluation, change the explicit policy provider to `{"kind":"workers-ai","confirmationAffirmations":["yes"]}` and recompile. Authenticate Wrangler once before running:

```sh
bun run --cwd agentcode wrangler login
# Optional account selection if your Wrangler login has multiple accounts:
export CLOUDFLARE_ACCOUNT_ID='<account-id>'
```

The Worker pins `@cf/nvidia/nemotron-3-120b-a12b` and calls `env.AI.run` with named JSON schemas and thinking disabled. A bundle whose policy selects `workers-ai` automatically enables Wrangler's remote AI binding; scripted fixtures stay offline. The simulator Worker and SQLite remain local. The harness must leave Wrangler's `local` override unset for hosted mode: forcing it to `true` disables remote bindings. Wrangler manages authentication and account selection; no `WORKERS_AI_API_TOKEN` or model environment variable is needed. Non-interactive environments can use Wrangler's standard `CLOUDFLARE_API_TOKEN`. Missing bindings, provider failures and rate limits fail explicitly without scripted fallback. Real Nemotron inference and synthesis have been exercised with token usage recorded. Non-synthetic hosted processing requires explicit `provider.privacy.variables` classification for every string, list and object variable. The Worker masks classified values and detected names, emails and phone numbers before either operation; reverse tokens remain request-local, and replies can unmask only visible authorized values. Model usage counts are recorded when the provider returns them; scripted fixtures never substitute hosted measurements.

Run the real hosted acceptance check (requires Wrangler login and the private `.dev.vars` encryption key):

```sh
bun run --cwd agentcode test:hosted
# Optional persistent artifact directory:
bun run --cwd agentcode test:hosted /tmp/agentcode-real-test
```

This invokes real Nemotron inference and synthesis, exposes no actions, uses no scripted reasoning or action responses, validates the ledger, and independently reads/decrypts the local D1 session through a separate Wrangler CLI process. The script prints `conversation-summary.yaml`. Cloudflare inference usage is billable under your account. Bun only prepares inputs, launches Workers and checks outputs.

In the YAML, `provider` and `model` identify hosted inference; `modelCalls` records successful calls and actual token counts. `conversation` includes SessionInit followed by the user turn and generated reply. Phase 2 records the evidence-backed name extraction; phase 3 commits it; phase 4 exposes no actions; phase 5 records LLM synthesis with an empty `toolRounds`. `terminalState` must match the persisted name and turn counter. `outcome: COMPLETED` means the requested messages finished; `sessionStatus: OPEN` permits resuming. `executionMode: simulated-mock` and text provenance describe the simulation boundary, even though the model calls are real. No Salesforce action executes in this test.

## Verification

Workers AI binding and authentication follow [Cloudflare's Wrangler guide](https://developers.cloudflare.com/workers-ai/get-started/workers-wrangler/). The simulator runs locally, but model inference uses Cloudflare's hosted GPUs even under Wrangler local development. Binding contract tests use explicitly synthetic responses inside a test Worker and do not measure hosted model quality.

```sh
bun run --cwd agentcode typecheck:simulator
bun run --cwd agentcode test:simulator
```

Integration tests start real local workerd instances and exercise all three supplied example corpora, linked legacy metadata/schema resolution, authoritative `.agent` preference, Einstein rejection, CEL ledger replay, adversarial ledger changes, correction/refund/confirmation, denial, consent, action/provider faults, budgets, duplicate delivery, concurrency, tenant/subject isolation, restart recovery and trace tampering. A separate Wrangler CLI process reads SQLite; the checker independently unwraps subject keys and decrypts rows to verify native hook/output mutations, identity confirmation, refund state, counter and CAS version. Erasure checks query key, content, decision and access-log tables independently. These tests do not prove Salesforce runtime parity.

## Native source and replay fixtures

The supplied Salesforce parser lowers native ordered text/interpolation, conditions, deterministic runs and writes, action aliases, availability, transitions and full delegated reasoning into versioned IR with source spans. Before hooks run before joint inference; after hooks follow synthesis. Source `end_session` requires an explicit `end-session` template, persists termination, and ends CLI input; duplicate messages still return their original result. Source action targets, parameter types and required inputs must match explicit policy contracts. Lexically repeated action names can use scoped policy IDs such as `specialist.lookup`. Unsupported constructs produce diagnostics and loss reports; corpus diagnostics do not claim every corpus agent executes.

Identity-adjacent variables require `overwritePolicy: free` or `confirm`; the latter also requires an `identity-confirmation` template. Confirmed corrections consume a held value once. Secondary-intent operations can include `topicId`; validated operations stay in a store bounded at three topics until that topic is selected, or `flags.retractedIntents` clears it. A `pending-intent` template acknowledges deferred topics; otherwise the next inference input explicitly opens with the pending topic. Grounding and invalid tool selection each have one semantic repair within the shared five-call limit. Policy budgets can lower hard limits and cannot raise them.

Besides canonical ledger replay, `replay` accepts a self-contained JSON conversation fixture:

```json
{
  "fixtureVersion": 1,
  "mode": "conversation",
  "bundle": "<compiled bundle object>",
  "tenant": "<explicit synthetic tenant>",
  "context": "<context object>",
  "actions": "<simulation registry object>",
  "reasoning": "<scripted turns object>",
  "messages": "<ordered message array>"
}
```

The strings above describe object/array fields; actual fixtures contain those objects. This command executes turns in Workers, persists them, and writes both YAML views plus decision validation. Summaries verify terminal-state closure before export. Generate and run an executable fixture with the existing synthetic files:

```sh
bun -e 'const read=p=>JSON.parse(require("fs").readFileSync(p,"utf8"));const context=read("agentcode/test/fixtures/context.json");require("fs").writeFileSync("/tmp/agentcode-conversation-fixture.json",JSON.stringify({fixtureVersion:1,mode:"conversation",bundle:read("/tmp/agentcode-bundle/bundle.json"),tenant:"synthetic-demo",context,actions:read("agentcode/test/fixtures/actions.json"),reasoning:context.reasoning,messages:read("agentcode/test/fixtures/messages.json")}));'
bun run agentcode -- replay --fixture /tmp/agentcode-conversation-fixture.json \
  --state-dir /tmp/agentcode-replay-state --out /tmp/agentcode-conversation-replay
bun run agentcode -- erase-subject --tenant synthetic-demo \
  --subject synthetic-subject --state-dir /tmp/agentcode-state --out /tmp/agentcode-erasure
```

Use the actual context subject when erasing; tenant and subject are always explicit inputs.

## Departures and verification limits

Legacy planners resolve BotVersion links, topics, functions and schemas, including source-format metadata extensions. Natural-language policy stays in reasoning inputs; only explicit expressions compile to CEL. Unknown API versions, missing security metadata and unsupported constructs fail with diagnostics. Einstein returns `EINSTEIN_ENGINE_NOT_IMPLEMENTED` as requested.

n-cel WASM/RPC replaces the original CEL JavaScript proposal. Regex programs warm before the measured lifecycle because n-cel includes cold WASM initialization in evaluation timing; measured evaluations still fail closed above five milliseconds. Hosted model selection is explicit configuration. Grounding checks structured amount/date/reference evidence and consequential success claims; it does not certify arbitrary factual prose.

The ledger schema accepts additive local-live execution and provenance values. New native execution and held-operation evidence use the schema's extensible phase records; held operations appear as dropped from the canonical commit stream and retain their held lifecycle in phase evidence and the summary. Completed encrypted turns stay separate from bounded live state. Old root-key payloads remain readable for local migration; their pre-migration copies do not gain subject-key erasure retroactively.

A real hosted Nemotron greeting test passed, including extraction, grounded synthesis and an independent encrypted SQLite state check. This narrow acceptance check does not establish general model quality. No recorded Salesforce session was supplied; verified Salesforce runtime parity remains unclaimed. No public API, panel integration or cloud deployment is included. Repository sync requires a configured Git remote.
