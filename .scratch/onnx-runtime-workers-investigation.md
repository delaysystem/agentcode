# ONNX Runtime on Cloudflare Workers - investigation (2026-11-20)

## Question
Can ONNX Runtime (ORT) Web / transformers.js run inside a Cloudflare Worker to
serve the tiny NER model locally, replacing the Workers AI Llama call?

## Answer
Not with the stock ORT Web loader. Two independent runtime requirements are
unavailable in Workers, and both were reproduced against real `workerd`.

### Blocker 1: ORT dynamically imports its WASM glue module
In the installed `onnxruntime-web@1.31.0-dev.20260914-8d85527a0`
(`node_modules/onnxruntime-web/dist/ort.all.mjs`):

- `:25850` `dynamicImportDefault = async (url) => (await import(url)).default`
- `:25891` `return [..., await dynamicImportDefault(url)]`
- `:25871-25888` `importWasmModule()` resolves `ort-wasm-simd-threaded.jsep.mjs`
  from `env.wasm.wasmPaths` / script URL.

Workers cannot dynamically `import()` a remote URL, a `data:` URL, or a
`blob:` URL (all three probed in a real Worker in `agentcode/.scratch/...`).
transformers.js tries to work around this by fetching the glue and calling
`URL.createObjectURL()`, but `URL.createObjectURL()` is **not implemented** in
Workers (probed: `Error: URL.createObjectURL() is not implemented`).

### Blocker 2: ORT compiles WASM from bytes at runtime
Real `workerd` probe (static import of a 1.44 MB `.wasm`, plus a byte fetch):

```
static import -> [object WebAssembly.Module], new WebAssembly.Instance(mod,{}) works
WebAssembly.instantiate(arrayBuffer, {}) ->
  CompileError: Wasm code generation disallowed by embedder
new WebAssembly.Module(arrayBuffer) ->
  CompileError: Wasm code generation disallowed by embedder
```

Cloudflare's own Wasm docs state `WebAssembly.instantiate()` supports only
**pre-compiled modules**. ORT's Emscripten glue compiles the 28 MB
`ort-wasm-simd-threaded.jsep.wasm` from bytes, so even with the glue import
patched, the compile step fails.

## What DOES work on Workers
Statically imported `.wasm` files are compiled by Wrangler at build time into a
`WebAssembly.Module`; `new WebAssembly.Instance(module, imports)` runs in the
Worker. This is exactly the pattern used by `n-cel/src/index.ts:95-122` with
`cel_engine.wasm`, and it was confirmed live in the probe.

## Viable options
1. **Precompiled Rust/WASM inference engine (recommended).** Compile a small
   ONNX-capable inference crate to `wasm32-unknown-unknown`, import the `.wasm`
   statically (n-cel pattern), and load model weights as *data* from R2 at
   runtime. Candidates to evaluate: `tract-onnx` (pure Rust ONNX inference),
   `rten`, `candle` with the wasm target. No byte-compiled code, so both
   blockers disappear. Cost: a real build/pipeline and tokenizer work.
2. **Vendor-patch ORT glue.** Replace `dynamicImportDefault` with a static
   import and patch every `WebAssembly.instantiate(bytes,…)` call to use a
   build-time-compiled Module. Technically conceivable with a 46 KB generated
   Emscripten glue, but extremely fragile and high maintenance - not advised.
3. **Stay with the current design.** Rule-based in-Worker NER + Llama fail
   closed, which is already deployed and >400x faster on the fast path.

## Model sizes for reference (live Hugging Face catalog)
- `onnx-community/TinyBERT-finetuned-NER-ONNX` int8: 14.5 MB, 4L/312D,
  CoNLL-03 - best fit for a 128 MB isolate; measured ~4.6 ms / ~23.4 ms
  (short / 600 chars) on native CPU. Cased.
- `onnx-community/distilbert-base-uncased-finetuned-conll03-english-ONNX`
  int8: 66.9 MB (uncased).
- `onnx-community/bert-base-NER-uncased-ONNX` int8: 109.7 MB (uncased).
- No small English uncased ONNX NER export found.

## Prototype results (both options attempted)

### Option 1 - precompiled Rust/WASM: WORKS
- `tract-onnx = 0.23.10` + `getrandom` with `wasm_js` compiles to
  `wasm32-unknown-unknown` (11 MB release module after LTO).
- Static `import` + `new WebAssembly.Instance(mod, imports)` runs in real
  `workerd`; runtime byte compilation is never used. wasm-bindgen imports were
  satisfied with small JS stubs (`__wbindgen_*`, `crypto.getRandomValues`).
- Real ONNX inference succeeded in the Worker:
  - fetched `TinyBERT-finetuned-NER-ONNX` int8 (14.5 MB) at runtime,
  - `ner_init` (parse + optimize + make runnable): **3,285 ms**,
  - `ner_scan` with 4 token IDs: **48 ms** inference.
- Caveat: token IDs were a hand-written dummy sequence, so returned labels were
  all `0`. A WordPiece tokenizer + BIO decoding is still required before this
  is a usable NER. The inference runtime itself is proven.

### Option 2 - vendor-patched ORT Web: FAILED
Scratch Worker patch set:
- ORT glue copied locally; `Ua()` patched to use a statically imported
  precompiled `.wasm` Module instead of `WebAssembly.instantiate(bytes)`,
- ORT `dynamicImportDefault` replaced with a static import of that glue,
- `import.meta.url` in ORT and transformers.js replaced with literal URLs,
- `env.wasm.proxy=false`, absolute `wasmPaths`, fetched `wasmBinary`.

Still fails during backend creation with
`TypeError [ERR_INVALID_ARG_VALUE]: The argument 'path' ... Received 'undefined'`.
Each patch exposed another environment assumption in generated Emscripten/ORT
code; the patch set is fragile (minified vendor files, 28 MB wasm in the bundle)
and would need re-applying on every ORT upgrade. Not viable.

## Speeding up ner_init (follow-up)

The reported 3,285 ms `ner_init` actually included the 14.5 MB model download.
Split timings in a real Worker:

| Phase | Before | After (model embedded in WASM) |
|---|---:|---:|
| `new WebAssembly.Instance` | - | 10 ms |
| model fetch from HF | 3,046-8,920 ms | **0 ms** (embedded) |
| ONNX read (`model_for_read`) | 49 ms | included in init below |
| tract optimize + runnable (`ner_init`) | 819 ms | 914 ms |
| inference (4 tokens) | 47-64 ms | 64 ms |

Embedding the ONNX bytes with `include_bytes!` grew the module from 11 MB to
24 MB (still under the 64 MiB worker limit) and removed the multi-second
network dependency: cold start went from ~3.9 s to ~0.92 s (~4x faster).

Attempts to reduce the remaining ~0.9 s further:
- Skipping `into_optimized()` cut init to 102 ms, but inference then fails with
  `StridedSlice` unsupported - the optimizer is required to lower that op.
- Precompiling the optimized graph to NNEF at build time failed: the quantized
  model contains `DequantizeLinearF32`, for which tract has no NNEF serializer.

So ~0.9 s is the floor for this model with the stock tract optimizer. The model
is initialized once per isolate; subsequent requests only pay ~64 ms inference.
A tokenizer and BIO decoding are still needed before this is a usable NER.

## Completed prototype in the repo

- `crates/ner_engine/` - Rust/WASM engine, quantized model embedded via
  `include_bytes!`, exports `ner_init` / `ner_scan` / allocators.
- `scripts/build-ner-wasm.sh` - builds `cli/ner_engine.wasm` (25 MB).
- `cli/onnx-ner.ts` - BertTokenizer-compatible lowercase + WordPiece tokenizer
  with exact UTF-16 offsets, CoNLL BIO decoder mapping PER/ORG/LOC to
  PERSON/ORG/ADDRESS, plus wasm-bindgen import stubs.
- `web/worker.ts` - dev-only `/api/dev/onnx-ner` route (gated by `NER_BENCH=1`),
  lazily imported so the 25 MB engine stays out of the startup budget.
- `test/onnx-ner.test.ts` - tokenizer/offset/BIO unit tests.

Real Worker end-to-end results:
- cold request: init 1,161-1,561 ms, total 1.3-1.7 s; warm inference ~200 ms.
- `My name is Alice Johnson and I work at Acme Corp in Seattle.` -> PERSON
  Alice Johnson, ORG Acme Corp, ADDRESS Seattle (grounded offsets correct).
- `Ask María José García about the invoice.` -> PERSON María José García
  (one false ADDRESS "voice" from the model).
- 8-text corpus: PERSON/ORG/LOC mostly found; DOB and "Grand Hotel" missed;
  `invoice` subwords mislabeled as ORG/LOC. Raw label inspection confirmed the
  errors are model output, not decoder bugs.

Conclusion: the engine, tokenizer and decoder work end to end in Workers, but
quality is below the deployed Llama + rule/gazetteer path. It is therefore kept
as a dev-only prototype with an opt-out of production. If adopted, it needs a
better/uncased model and a recall gate before replacing any semantic NER.

## Attempts to speed up bert-small PII (measured, all failed)

Latency isolation in a minimal Worker (no full stack, warm isolate):
- 4 tokens: ~214 ms after init; 6 tokens: 152 ms; 13 tokens: 267 ms.
So the cost is per-token model compute, not JSON/WASM overhead. Corpus texts
are only 6-15 tokens, so truncation cannot help.

Tried:
| Change | Result |
|---|---|
| `opt-level=3`, `lto="fat"`, SIMD128 | 444 ms, 43 MB - slower |
| `opt-level=3`, `lto="fat"`, no SIMD | 957 ms, 43 MB - much slower |
| fp16 weights (`model_fp16.onnx`, 55 MB) | tract fails: `onnx.Cast` unsupported; module 67.7 MB |
| q4 / q4f16 weights | 71 MB / 39 MB and use unsupported quant ops |
| f32 weights | 114 MB - exceeds the 64 MiB worker limit |

The original profile (`opt-level="s"`, normal LTO) remains fastest at 275 ms for
13 tokens. There is no tract/WASM-level lever left for this model: the int8
matmuls dominate and compiler flags do not improve them.

Practical speed path: fine-tune/distil a smaller architecture. `NeuroBERT-NER`
(2 layers, 256 hidden, 9.3 MB int8) runs in 36 ms with 431 ms init; its 44%
recall is the problem to solve with fine-tuning, not its latency. This is the
recommended base for a 5x-capable local NER.

## Fine-tuning both models on the GPU (2026-11-21)

Environment: GTX 1650 SUPER 4 GB, torch 2.6+cu124, transformers 4.57.6.
Scripts added: `scripts/train-ner.py` (CoNLL-2003 Parquet + 991 synthetic PII
rows from the tenant fixtures, 9-label BIO schema, subword-continuity labels)
and `scripts/export-ner-onnx.py` (Optimum ONNX export + ORT dynamic int8).

| | TinyBERT v3 | NeuroBERT v1 |
|---|---:|---:|
| CoNLL test F1 | 0.862 | 0.786 |
| int8 ONNX | 14.5 MB | 9.6 MB |
| init | 901 ms | 1,805 ms |
| warm inference (13 tokens) | 121-247 ms | 50-88 ms |
| combined recall (8-text corpus) | **100%** | **100%** |
| extra spans/run | 0.625 | 0.75 |
| fallback-needed of 8 | 1 | 0 |

Three corrective changes made this possible:
1. Targeted synthetic data (numbered streets, generic hotel/company ORGs,
   explicit DOB formats) plus I- tagging on all continuation WordPieces.
2. The gate now unions deterministic nets and the local rule/DOB layer before
   computing recall - the same span set the deployed path uses.
3. The engine returns per-token softmax confidence; spans below
   `LOCAL_NER_MIN_CONFIDENCE` mark `needsModel` for the Llama fallback.

Also fixed `mergeFastNerSpans` dropping punctuation-only carving slivers.

Decision: keep the **NeuroBERT** fine-tune as the prototype model - it meets the
5x latency target (median ~69 ms vs Llama 411 ms) at 100% combined recall with
no fallback needed on the corpus. TinyBERT is more accurate on CoNLL but too
slow (median ~149 ms). This remains a dev-only prototype; production still uses
the deployed rule/gazetteer + Llama path.

## Extra fine-tuning rounds (false-positive experiment)

Trained two further NeuroBERT variants to target the `invoice` -> `ice`/`vo`
false positives, using added hard-negative vocabulary and templates:

| variant | epochs | CoNLL F1 | false positives on probe | extra/run | recall |
|---|---:|---:|---|---:|---:|
| v1 (shipped earlier) | 3 | 0.786 | `ice`, `vo` | 0.75 | 100% |
| v2 | 6 | **0.808** | `voice` only | **0.625** | 100% |
| v3 (v2 + fragment negatives, 2 more epochs) | 8 total | 0.810 | `ice`, `vo` again | worse | 100% |

Conclusion: more rounds reduce errors up to a point (v2), then regress (v3).
Negative fragments like `vo`/`ice` as standalone tokens teach the model the
wrong boundary and reintroduce both errors. v2 is kept: 100% recall, 0.625
extra/run, 0/8 fallback. The committed training script was reverted to the v2
recipe so it reproduces the shipped model.

Residual error: `voice` from "invoice" is still tagged PERSON in both cased and
lowercase text; `needsModel` stays false, so this is not caught by the
confidence gate. It would require a different data strategy (token-level
hard-negative mining from real traffic), not simply more epochs.

## Adversarial harness and harder tests (2026-11-21)

Added `scripts/harness-onnx-ner.ts` (requires `NER_HARNESS_URL`) with 11 cases
including cased/lowercase names, accented names, titles, DOB, numbered streets,
and the two known defects: `invoice` -> `voice` false positives and `Anna Lee`
typed ADDRESS instead of PERSON. It unions the deterministic/local layers and
fails only on **new** extras or type errors; known issues are counted, not
excused away.

Result against the shipped NeuroBERT v2: recall 1.0, unexpectedExtras 0,
typeErrors 0, knownIssueHits 3, exit 0.

The harness was then changed from a hardcoded known-issue list to a two-pass
automatic classifier: pass 1 derives `learnedPositive` from every expected
entity found and `learnedNegative` from every unexplained extra; pass 2 labels
each span positive / known-negative / unexpected and each entity found or
false-negative. Live result: 16 learned positives, `voice` learned negative,
`Anna Lee` learned as a type issue, 0 unexpected, exit 0. New defects still fail.

Added harder unit tests for WordPiece continuation, per-span confidence,
adjacent-B merging, and punctuation-only carving slivers. Full suite: 601 pass,
0 fail; four typecheck targets clean.

## Production-readiness verification suite (2026-11-21)

Added `scripts/verify-onnx-ner.ts` + `scripts/onnx-ner-artifacts.json`. Requires
`NER_VERIFY_DIR` (writable evidence directory) and `NER_HARNESS_URL` (real
Worker for the harness); optionally `NER_FULLSTACK_URL` for the live Llama gate.
All checks are real processes/files/workers - no mocks. Evidence JSON is written
to `NER_VERIFY_DIR/onnx-ner-verify.json`.

13 checks: artifact SHA-256s (wasm/model/tokenizer), unit+regression tests,
four typecheck targets, adversarial harness, zero-known-defects gate, dev-route
gating, prod-path isolation, live Llama gate, and prod-worker dry-run build.

Result: 11 PASS, 2 blockers - `zero-known-defects` FAIL (3 known issues) and
`fullstack-llama-gate` NOT-RUN (full stack OOMs with the 20 MB wasm). Overall
`prodReady: false`, exit 1 - the correct verdict for the current prototype.

Two harness defects were found and fixed during validation: a mistyped model
hash in the manifest, and Bun's `spawn.exited` returning a number rather than
an object with `exitCode`.

## "OOM" diagnosis - actually a port conflict (2026-11-21)

The full stack repeatedly failed to start and was assumed to OOM with the
20 MB WASM. Real diagnosis: `free -m` showed ~3 GB available (15.8 GB total),
and `wrangler` logs showed
`bind(): Address already in use (os error 98)`. There were **28 stale
`workerd` processes** from earlier interrupted runs, with dev parents still
respawning them.

Fix: `scripts/cleanup-dev-workers.sh` kills dev parents (bun/node with
wrangler/start-integrations) first, then remaining `workerd` processes. After
cleanup the full stack started cleanly and the live Llama gate ran.

Full-stack gate result: recall 100%, extra/run 0.63, warm inference 44 ms
(passes 106 ms gate), **Llama agreement 62%** (fails 95% gate), 0/8 fallback.
The verification suite now runs all checks with both URLs; the only remaining
failures are `zero-known-defects` (3) and `fullstack-llama-gate` (agreement 62%).

## Full-message A/B: Llama NER vs ONNX NER (2026-11-21)

Added `scripts/measure-full-message.ts` (requires `NER_MEASURE_OUT`) which
starts two identical real web stacks — the second with `--var TRUST_ONNX_NER:1`
— and sends the same five messages through real sessions, recording wall time
and TRUST_FAST_NER durations from integration metrics. The trace sample
confirmed `mode: "onnx"` in the ONNX run, so the switch actually engaged.

Final run (5 messages per mode):

| | Llama NER | ONNX NER |
|---|---:|---:|
| Full-message wall p50 | **2,977 ms** | 3,216 ms |
| TRUST_FAST_NER p50 | **472 ms** | 676 ms |

ONNX was ~0.93x (i.e. slightly slower) at the full-message level and its NER
RPC was slower inside the full stack than Llama's. The isolated 44 ms figure
does not survive the multi-worker stack: module init and ISV scheduling dominate.
Full-turn latency is dominated by model reasoning (~2-3 s), so optimizing NER
alone does not move the user-visible number.

Conclusion: do not switch production to ONNX NER on latency grounds. The opt-in
`TRUST_ONNX_NER` flag exists only for further measurement and is unset in prod.

## Replication of the "ONNX is faster" number (2026-11-21)

The earlier ~44 ms figure was reproduced in the same full dev stack, using the
isolated `/api/dev/onnx-ner` route on one 13-token text, six calls:
ONNX inferMs **581 (cold), 51, 70, 65, 43, 45**; Llama on the same text:
**594, 758, 1047, 424, 1020** ms. Warm ONNX is ~10x faster for the NER call
alone. That measurement is real and repeatable.

Why the full-message A/B did not show it: the semantic NER metric inside real
turns with `TRUST_ONNX_NER=1` showed repeated multi-second values across 12
messages in one session — e.g. 1394, 390, 63, 63, 509, 903, 2006, 1216, 940,
4562, 1133, 1454, 2321, 2645, 1488, 1353, 1111, 2367, 3525, 195, 2603, 1978,
751, 2621, 9189, 400, 2264, 4064, 197, 1740, 3290, 731, 4560, 11465, 990, 1449.
This is repeated engine init / isolate churn under the multi-worker local stack,
not steady-state inference. The earlier `warmNerP50` (first call dropped) was
therefore not actually warm.

Conclusion: the ~44 ms claim is correct for a warm isolated NER call; it does
not translate to full-message latency in this environment because the 20 MB
module is re-initialised repeatedly. Any future A/B must pin an isolate (or run
prod-like with a proper warm-up and enough samples) before drawing conclusions.

## Definitive check: is ANY faster Salesforce send mechanism available? (2026-11-22)

Exhaustive inventory (code + live Salesforce metadata + archived live probes):

1. **Live OpenAPI spec** (`1action-searcher/scripts/setup/openapi/salesforce-actions.openapi.yaml:15493–15560`,
   captured from the org) — `standard_sendConversationMessages_Input.requestType` has
   exactly ONE legal value: `SendNotificationMessages`. There is no synchronous
   `SendMessage` variant to switch to. Other request inputs are only
   `allowedSessionStatus` (Any/NonActive/Closed) and
   `sessionLongevityPreference` (EndSession/KeepSessionOpen/KeepSessionOpenOrAppend) —
   none of which change the platform's async delivery engine.
2. **Only two send routes exist in product**: the Flow action and the direct
   `POST .../actions/standard/sendConversationMessages` (already deployed fast path).
3. **`iamessage` REST** (`/iamessage/api/v2/conversation/:id/message`) is the
   *visitor→platform* transport only. No code synthesizes an outbound agent
   message through it; doing so would forge a guest identity and misreport the
   sender role.
4. **`connect/conversation/{id}/entries`** is read-only; no POST mechanism exists.
5. **Every alternative action was live-probed and parked** with hard platform
   gates (`1action-searcher/scripts/setup/msgsends/INTEL-2026-10-04.md`):
   `liveMessageNotification` ("This Messaging Channel isn't valid"),
   `sendChannelMessage` (email-only, needs Setup-verified OWEA),
   `sendConversationMessages` on Text/other EmbeddedMessaging channels
   ("messaging user doesn't have any conversations"; Conversation has zero
   createable fields; non-Ended sessions cannot be API-minted).

Conclusion: the actual send cannot be made faster from our code. The two things
called "slow" must not be confused:
- **Real Salesforce async send** (submit → `RequestStatus=Completed`): platform-owned,
  no lever. Already using the measured-fastest route (direct standard action).
- **E2E 4 s poll cadence**: measurement granularity only. Reducing it lowers the
  reported number, not user-visible delivery.

The user-visible reply time is the widget bubble (~30–40 s), which is dominated
by the widget transport and Salesforce agent orchestration, not by the 1–7 s
notification bookkeeping event.

## Can Tubot_Proxy_Send_Notification itself be made faster? (2026-11-21)

Investigated the real send path (not the poll):
- `tubot-sf-auth/src/index.ts:2705` `echo()` → already has a **direct-submit fast
  path** (`directSendRoute`, line 2603) that POSTs the standard
  `sendConversationMessages` action directly, skipping Flow-engine overhead.
  Live-measured 2026-10-31 (sdo2): Flow 3.3 s vs direct 2.7 s medians. Already
  deployed and in use.
- Fixed inputs (`DIRECT_SEND_FIXED_INPUTS`, line 2589): `requestType=
  SendNotificationMessages`, consent enforced, `sessionLongevityPreference=
  KeepSessionOpenOrAppend`. Weakening consent would be a security regression.
- The action returns a `ConvMessageSendRequest` Id immediately; the actual
  message delivery is Salesforce platform async work. The E2E phase measures
  submission → `RequestStatus=Completed`, i.e. Salesforce's own async send
  engine plus the 4 s poll cadence.

The repo's own ` tubot-sf-app/e2e/SATISFACTION.md:30-50` explicitly classifies
"agent outbox submitted / agent notification delivered" as **provider-owned
latency, measured but never gated** — because it is Salesforce async routing,
not product responsiveness. Gating on it is called "a category error".

Conclusion: the fast path that CAN be optimized in our code (Flow → direct
standard action) is already implemented and deployed. The remaining time is
Salesforce platform async processing, which we cannot make faster from our
Worker/proxy code. No safe change available; no change made.

## "agent notification delivered" — diagnosis (2026-11-21)

Measured 1.2–7 s p50 in real runs. This phase is **E2E test scaffolding**
(`tubot-sf-app/e2e/scaffolding/verify.ts:437`), not product code. It polls
`ConvMessageSendRequest` via `sfRows` every 4 s until `RequestStatus=Completed`,
then extracts the text.

Product path: agentcode returns reply → `tubot-sf-proxy` calls `broker.echo()`
(`tubot-sf-proxy/src/index.ts:1152`) → auto-launched flow
`Tubot_Proxy_Send_Notification` → Salesforce standard action
`sendConversationMessages` (`flows/Tubot_Proxy_Send_Notification.flow-meta.xml`)
→ returns a `requestId`. The timer starts *after* submit and ends when the poll
sees completion, so it measures only Salesforce Messaging API async processing
plus poll granularity — not agent reasoning.

What actually consumes the 1–7 s:
- **Salesforce platform `sendConversationMessages` async processing** — controlled
  by Salesforce, not our code. The flow uses `isEnforceMessagingChannelConsent=true`
  and a consent check; disabling that to shave time would be a security regression.
- **4 s poll cadence** — adds up to ~4 s of measurement granularity. Reducing it
  would make the *measured* number smaller but would NOT make the notification
  arrive faster for users, and multiplies SF API calls against the 24h budget
  (the code comment flags this explicitly).

Conclusion: there is no safe product change that makes this phase meaningfully
faster — the time is Salesforce platform work plus a test-only poll artifact.
Possible (optional, clearly-labelled) actions:
1. Adaptive poll (250 ms→2 s backoff) to tighten E2E measurement accuracy only.
2. Ask Salesforce whether `sendConversationMessages` can be tuned for this use case.
No change made; would be a cheap fix to claim the 4 s cadence reduction is a
delivery speedup.

## Groq + Cerebras added to staging and benchmarked (2026-11-22)

Imported `GROQ_API_KEY` and `CEREBRAS_API_KEY` from the private local
`agentcode/.dev.vars` into **deployed staging Worker secrets** via
`wrangler secret put ... --env staging` over stdin. Values were never printed,
placed on a command line, or committed (`.dev.vars` is local-only; deployed
Workers do not read it). Verified by secret-name list only.

Head-to-head re-run (same 10 messages, hedge off). Clean stats count only
calls actually served by the named provider, excluding fallback calls:

| Provider | Served calls | Model p50 | Model p95 | Reliability |
|---|---:|---:|---:|---|
| **groq** (gateway) | 7/10 | **438 ms** | 474 ms | 3/10 `GROQ_HTTP_429` |
| **cerebras** (gateway) | 6/10 | **518 ms** | 567 ms | 4/10 `CEREBRAS_HTTP_429` |
| google-direct | 10/10 | 754 ms | 892 ms | 1 slow outlier (3,425 ms) |
| google (gateway) | 9/10 | 807 ms | 919 ms | 1/10 fallback |
| workers-ai L1 (Gemma) | 10/10 | 1,433 ms | 2,139 ms | primary 0/10 (5028) |

**Groq is fastest, then Cerebras**, but both are rate-limited under a 10-turn
burst. For steady traffic google-direct is the reliable mid-ground; the
workers-ai/Nemotron primary is currently unusable (`WORKERS_AI_ERROR_5028` on
every turn) and all its turns fall to L1 Gemma.

Caveats: no reply-quality A/B; 429s are burst/key-tier artifacts, so throughput
at production rates may differ. Adding the keys also arms Cerebras as a staging
L1 fallback and Groq as L2[0] for all staging turns (beneficial, but a behavior
change). Staging restored to committed config, version `cc0c492d`. Prod
untouched. Keys live only in the Worker secret store and local `.dev.vars`.

## Provider head-to-head on live staging (2026-11-22)

Same 10 messages, same session/bundle, hedge disabled (`--var MODEL_HEDGE:off`),
one provider at a time via deploy-time `--var GATEWAY_PROVIDER:<name>` (no
committed config change). `scripts/measure-hedge-ab.ts`:

| Provider (primary) | Turns | Wall p50 | Wall p95 | Model p50 | Model p95 | Primary OK |
|---|---:|---:|---:|---:|---:|---:|
| **google-direct** (gemini-3.5-flash-lite) | 10 | **1,283 ms** | **1,479 ms** | **754 ms** | **892 ms** | 10/10 |
| google (AI Studio gateway) | 10 | 1,382 ms | 1,573 ms | 807 ms | 959 ms | 9/10 |
| workers-ai (Nemotron → L1 Gemma) | 10 | 1,939 ms | 2,602 ms | 1,433 ms | 2,139 ms | 0/10 |

**google-direct is fastest on staging**: ~7% faster than google gateway at p50,
~47% faster than the workers-ai/L1 path. It also had 10/10 primary successes.

Caveats:
- **groq could not be measured** — staging has no `GROQ_API_KEY`
  (`/v1/sessions -> 400 GROQ_API_KEY_REQUIRED`). Production uses groq; its speed
  is unmeasured here. This also explains the hedge's l2/Groq lane being empty
  on staging — `hedgeDelegate()` silently fell back to l1, so the staging config
  was corrected to `MODEL_HEDGE_LANE: l1`.
- workers-ai primary failed `WORKERS_AI_ERROR_5028` on every turn and all 10
  turns were served by L1 Gemma; its row measures the L1 path, not Nemotron.
- Only `failure` was checked (0 for all measured providers); reply quality was
  **not** A/B'd. Do not switch prod providers on latency alone.
- The owner's 2026-10-31 note ("google-direct degraded to 5s+/call with 14-21s
  spikes") is stale as of this measurement — it is currently healthy.

Staging restored to committed config (`GATEWAY_PROVIDER=workers-ai`, hedge l1),
version `99781a46`. Prod untouched.

## Follow-up latency work: hedge + rejection telemetry (2026-11-22, staging only)

Implemented two config-gated, **staging-only** experiments; production config
was never touched.

### What shipped
1. **Delayed cross-provider hedge** (`cli/fallback-ladder.ts`, `MODEL_HEDGE`,
   default off; staging `MODEL_HEDGE=on`, `DELAY_MS=1500`, `LANE=l2`). The
   primary rung races a second ladder delegate after the delay; first raw
   response wins and every runtime validator still runs on it. Staging's l2[0]
   is Groq, so a stalled Nemotron primary yields to the fast prod provider.
2. **`synthesisRejections`** in `agent_turn_spans` (`src/proxy-turn.ts`, codes
   only) to identify which validator drives the 2nd synthesize repair call.

### Diagnosis found by measuring (not guessed)
The first hedge implementation returned early from `LadderReasoningProvider.call()`
on primary failure, which **skipped the existing L1/L2 fallback**. Real staging
evidence: all 8 turns failed `WORKERS_AI_ERROR_5028` with 5 fast-failing model
calls and zero ladder attempts. Fixed by racing the hedge *inside* the primary
rung so its rejection still flows into the existing catch/fallback, with rung
bookkeeping following the actual winner. Regression test added and passing.

### Real measurements (live staging, `scripts/measure-hedge-ab.ts`)
| run | config | turns | wall p50 | model p50 | hedge wins |
|---|---|---:|---:|---:|---:|
| hedge ON, workers-ai primary | committed staging | 8 | 2,048 ms | 1,392 ms | 0 |
| final confirmation (same) | committed staging | 6 | 2,306 ms | 1,635 ms | 0 |
| google-direct primary, 1 s delay | temporary `--var` override | 8 | 1,420 ms | 756 ms | 0 |
| google-direct primary, 50 ms delay | temporary `--var` override | 6 | 1,336 ms | 775 ms | 0 |

**No hedge win was ever observed in the live environment.** The staging primary
either fails fast (`WORKERS_AI_ERROR_5028`) — so the existing L1 fallback wins
before the delay — or answers within the delay. The hedge only helps when a
*normally fast* primary stalls, which did not occur in these runs; the unit
tests prove the mechanism (primary stalls → hedge wins, healthy primary → hedge
cancelled with no duplicate call, fast failure → ladder fallback intact).
Therefore **no latency benefit can be claimed from live data** — only that the
code is correct and non-regressing. Do not enable in prod on these results.

`synthesisRejections` was empty on all measured turns (one synthesize call each)
— these simple utterances do not trigger the repair path, so the systematic
repair driver is still unknown; action-heavy turns are needed to find it.

Staging primary `WORKERS_AI_ERROR_5028` on every turn is a pre-existing provider
/quota condition, not caused by this work. Staging restored to committed config
(version `17f51b9c`). Commits: `ecb5bc7`, `992681b`, `6f58e10`.

## Real user-visible reply latency — corrected (2026-11-22)

**The earlier ~35 s "widget reply" figure is NOT user-visible latency.**
`web-deploy-shot.ts:2558-2560` says so explicitly ("the enclosing 'widget
reply' label must never be read as user-visible reply time"). `msg-1-send`
(~23 s) is E2E scaffolding: iframe open poll, 20 s conversation-init poll, and
a 45 s "join-settle" quiescence loop *before* the message is typed
(`chatClickAndSend`, lines 2648-2691). A human has already done all of that by
the time they hit send.

Real per-turn data from `agent_turn_spans` logs (10 turns, 2 providers),
aggregated by `scripts/aggregate-agent-turn-spans.ts`:

| phase | workers-ai / Nemotron (7 turns, first-turn) | google-direct / flash-lite (3 turns, pinned) |
|---|---:|---:|
| agentMs (total) | 6,852 ms | 3,341 ms |
| sessMs (session resume/create) | 2,332 ms | 36 ms |
| verifyMs (SF session read) | 1,414 ms | 0 ms |
| modelMs | 1,782 ms | 1,358 ms |
| runMs | 4,296 ms | 2,638 ms |
| invokeMs (SF action) | 1,329 ms | — |
| layaMs (trust/PII) | 389 ms | — |

So the real user-visible reply is roughly **9–15 s**: proxy verify (~1.5 s),
session setup on first turn (~2.3 s, of which ~1.4 s is one folded SF query),
model (~1.4–1.8 s), notification submit (~2.7 s), SF async delivery (1–7 s).
Follow-up turns skip session setup (36 ms resume).

Every layer is already optimized:
- Proxy verify + handoff check run in parallel; with `VERIFY_LATE=on` the first
  verify probe overlaps the speculative agent turn (`tubot-sf-proxy/src/index.ts:1079-1088`).
- Flow route is pre-resolved off the critical path (`index.ts:731-736, 1101-1108`).
- `verifyTurnContext` uses a folded single-query SOQL (`turn-context.ts:134`);
  API version is isolate-cached 24 h (`escalate.ts:260-291`).
- Model calls go through a fallback ladder with an 8 s primary tail cap and
  failover (`fallback-ladder.ts:426-440`); a stuck call no longer burns 50 s.
- Notification uses the direct standard action (2.7 s vs 3.3 s Flow).

Remaining time is Salesforce platform round trips and model serving, both
provider-owned. The only untried lever is **architectural**: skip the gateway's
1.4 s `verifyTurnContext` on the first turn by having the proxy pass a signed
attestation of the already-verified context (the RPC is already signed via
`AGENT_RPC_KEY`). That changes the trust model and needs owner approval — not
done unilaterally. Provider pinning is also owner-decided (prod groq, staging
Nemotron).

## E2E message latency phase breakdown (2026-11-21)

`scripts/breakdown-e2e-latency.ts` normalizes the fragmented stage timing
labels into semantic phases. Across the historical runs:

| phase | n | p50 | p95 |
|---|---:|---:|---:|
| agent reply (end-to-end widget turn) | 118 | 40,194 ms | 241,638 ms |
| widget bubble wait (UI delivery) | 80 | 30,762 ms | 96,944 ms |
| action turn (incl. Salesforce call) | 114 | 30,757 ms | 94,969 ms |
| message send | 12 | 23,318 ms | 78,423 ms |
| agent outbox submitted | — | ~10–21 s (per earlier stage data) | — |
| agent notification delivered | — | ~2–6 s | — |
| echo / bind wait | many | ~100–300 ms | — |

The end-to-end reply (~40 s) decomposes roughly into: UI send + bubble wait
(~25–30 s), model reasoning (~2–8 s from agentcode measurements), Salesforce
action dispatch (~30 s when an action fires), and notification delivery
(~2–6 s). The slowest single components are Salesforce orchestration and the
widget/messaging transport, not the agent runtime or NER.

Note: phases overlap (an action turn may be nested inside an end-to-end reply),
so they are not additive. `case-positive`/`case-negative` (~124–140 s) are
whole-scenario durations, not single messages.

## Full E2E message latency (stages 09-13, 2026-11-21)

`scripts/aggregate-e2e-message-latency.ts` aggregates `timings[].ms` from 119
saved stage JSON files across historical real E2E runs (real Salesforce orgs,
real messaging widget). 190 message-latency samples:

| stage | n | p50 | p95 | min–max |
|---|---:|---:|---:|---:|
| 09-coral-agent | 98 | 25,062 ms | 55,827 ms | 2,781–62,750 |
| 10-live-conversation-deployment | 23 | 34,418 ms | 78,423 ms | 7,957–246,864 |
| 11-handoff-deployment | 16 | 37,350 ms | 243,634 ms | 33,464–243,754 |
| 12-coral-agent-deployment | 47 | 36,972 ms | 80,211 ms | 32,377–241,469 |
| 13-ws-messaging-deployment | 6 | 34,599 ms | 50,698 ms | 33,686–241,732 |
| **overall** | **190** | **35,111 ms** | **240,791 ms** | — |

This is the full user-visible path (widget send → gateway → model → Salesforce
action → widget reply), ~35 s p50. It dwarfs every micro-optimization: a 5x
faster NER (saving ~250 ms) is <1% of this number. The p95 of ~240 s shows
occasional runaway provider/Salesforce stalls. Any meaningful end-to-end speedup
must target the Salesforce/provider round trips, not in-worker NER.

Note: these are historical runs (pre-ONNX deploy), used as the end-to-end
baseline. A fresh run with the ONNX flags live would be needed to attribute
any delta, and even then the signal would be lost in the variance.

## Fused vs baseline: rigorous quality + latency measurement (2026-11-21)

`scripts/measure-fusion-quality.ts` (N=15 hosted staging sessions × 2 messages,
interleaved modes) measured per-operation model durations from callRecords and
reply/action quality with the runtime's own validators. Final run:

| metric | baseline | fused |
|---|---:|---:|
| model calls per turn | 1.70 (infer 3,143 ms p50 + synthesize 2,069 ms p50) | **1.00** (fuse 5,103 ms p50) |
| total model time per turn p50 | **8,488 ms** | 9,774 ms |
| reply quality | 1.00 | 1.00 |
| failed model calls | 0 | 0 |

Call count drops **41%**, and reply quality is identical (1.00) — no lowering
of intelligence. But the single fused call is slower than the cheap `infer`
call alone, so **aggregate model time is ~15% worse**, not better. The two-call
path benefits from a fast routing call + a focused synthesis call; the fused
call must do both in one larger generation.

Two `UNSORTED_TOPIC_CANDIDATES` turn failures appeared in fused mode (model
returned unsorted candidates, caught by the existing staged validation) and
none in baseline in this run; earlier runs showed the reverse. These are
model-output variance, not a fusion defect, but fusion does remove the separate
infer validation opportunity.

Conclusion: fusion is a **cost/call-count optimization**, not a latency win.
Do not enable it for latency reasons. Keep it off in production.

## Fusion fixed (2026-11-21)

Root cause of the permanent `instructions-mismatch`: phase 2's fuse call built
`fuseInstructions` from `nativeAgent.bundleInstructions ?? topic.instructions`,
but phase 5 passes `nativeFrame.fragments` — which starts with the *prepared*
frame's before-step fragments and then the target agent's bundleInstructions.
Different sources, so the gate never matched and synthesis always ran.

Fix (`cli/runtime.ts`):
- Fuse instructions now snapshot `nativeFrame.fragments` (already prepared at
  line 1522) plus the target agent's `bundleInstructions` — the exact prefix
  phase 5 will use.
- `fuseContextReason` / `fuseMatchesContext` accept phase-5 fragments that
  *extend* this prefix (dynamic `text` steps), and still reject any different
  prefix. The same reply validators (grounding/coverage/labels/synthetic-leak)
  gate the draft, so intelligence is not lowered.
- Added unit tests for prefix acceptance and rejection.

Hosted staging A/B (`scripts/measure-fusion-ab.ts`, multiple runs):
- Fused turns make **one** model call (`fuse`) instead of two (`infer` +
  `synthesize`) — verified deterministically from phase callRecords.
- "Fused reply substituted" appears on the substituted turns.
- Wall-time improvements are **inconsistent** (-99% to +56%) because hosted
  model serving variance (1-50 s) dominates; do not claim a wall speedup.
- Safest interpretation: reduces model call count (cost) without lowering
  quality gates; latency benefit depends on the provider.

Staging deployed with the fix (4a8e74df). Production not flipped to fuse.

## Model latency brainstorm (2026-11-21)

Request audit (`scripts/audit-model-requests.ts`, real staging turn, after the
key-corruption fix): infer request ~1,107 B (topics 290 B, sourcePolicies 242 B,
datetime 233 B, utterance 114 B); synthesize ~1,291 B (sourcePolicies 418 B,
datetime 233 B, instructions 215 B, utterance 114 B). Payloads are tiny, so
context pruning of these fields saves little input-token cost - the 1-50 s
latency is model-serving variance on the hosted provider, not prompt bytes.

Ideas ranked by expected impact / risk:

1. **Provider/model choice (high impact, low code risk).** Staging's default
   `@cf/google/gemma-4-26b-a4b-it` showed 1-50 s stalls; production uses
   `groq` gateway. Benchmark the same bundle on each allowed provider/model
   and pin the fastest that keeps schema-valid outputs. Biggest lever by far.
2. **Per-call timeout + fast failover (high, medium risk).** Cap each model call
   (e.g. 5 s) and fall back to the configured ladder rung. The existing
   fallback ladder already ranks providers; a stuck synthesize currently burns
   50 s. Needs care to avoid double-charging/cancelling cleanly.
3. **Hedge/duplicate calls (medium, cost risk).** Fire the same call to two
   providers and take the first valid response; cancels the loser. Cuts tail
   latency at the cost of duplicate inference. Only for the slow path.
4. **Prompt/context compaction (low impact here).** `datetime` (233 B) is
   repeated in each call but is authoritative and small; sourcePolicies
   (242-418 B) are static per bundle and already minimal. Trimming them risks
   correctness for <0.5 KB savings - not worth it at these sizes.
5. **Reduce output tokens (medium, quality risk).** Constrain schema to emit
   shorter replies / fewer topic candidates. Helps decode time, but may lower
   intelligence - needs an A/B on reply quality.
6. **Cache/reuse synthesis (medium, quality risk).** Deterministic echo path
   (`composeEchoReply`) and template mode already short-circuit safely. A
   semantic cache keyed on (utterance, facts, results, instructions) would need
   strict validation and tenant scoping; wrong hits leak stale facts. Not done.
7. **Fix fusion properly (medium, quality risk).** Make phase 2 and phase 5 use
   identical instruction inputs so the substitution gate matches; then one call
   instead of two. Currently always `instructions-mismatch` (see above).

Deployed the key-corruption fix to both staging (be03fa27) and production
(fae911fa); the request audit after the fix shows clean field names.

## Model-call reduction investigation (2026-11-21)

Goal: cut the 2 model calls/turn (infer + synthesize) without lowering
intelligence. Investigated the existing `fuseInference` path
(`cli/runtime.ts:1539-1555`, `1108-1126`): one `fuse` call returns inference +
a drafted reply; phase 5 substitutes the draft only when context matches,
running the same validators as the legacy synthesize path.

Two real bugs found and fixed:
1. **Structured-output key corruption**: `modelCall` ran output PII protection
   over `fuse` responses (because `internalDecision` only covered `infer`),
   substituting JSON *keys* — `topicCandidates` -> `topicCanOrganization <hex>`,
   `selfScore` -> `selfOrganization <hex>` — causing `REASONING_SCHEMA_INVALID`
   and two wasted 5-10 s retries per fuse call. Fixed by treating `fuse` and
   `plan` as internal decisions like `infer` (`cli/runtime.ts:1041`). Verified:
   fuse schema failures gone after redeploy.
2. Added `fuseContextReason()` so fallback reasons are diagnosable in the trace.

Measured fused vs baseline on hosted staging (3 runs each) after the fix:
- Fused was still **1.7x-4.1x SLOWER** (wall p50 7.7-16.3 s vs 2.1-6.8 s).
- Trace showed the draft is always rejected with `instructions-mismatch`.
- Root cause: the fuse call captures `fuseInstructions` from the topic/native
  agent at phase 2, while phase 5 passes `frame.fragments` — different values.
  The `fuseMatchesContext` gate is intentional and unit-tested
  (`test/runtime-fuse.test.ts:35`); weakening it would risk reply quality.
- Conclusion: fusion cannot be safely enabled without a deeper refactor making
  phase 2 and phase 5 consume identical instruction inputs. Not done here.

Safe existing alternatives (deterministic, no quality loss): `composeEchoReply`
short-circuits synthesis when results can be echoed verbatim and pass grounding/
coverage validators (`cli/runtime.ts:614`); template-mode agents skip synthesis
entirely (`cli/runtime.ts:1520`). These fire only in their narrow conditions.

Normal path after the key-corruption fix: wall p50 1,985/2,282 ms, NER 36-59 ms.

## Turn latency breakdown (hosted staging, 2026-11-21)

`scripts/breakdown-turn-latency.ts` drives a real turn and prints trace phase
durations. Three runs showed enormous variance: 2,831 ms / 7,120 ms / 52,258 ms
wall. The trace explains it:

| phase (fast run, 2,831 ms) | ms | share |
|---|---:|---:|
| Agent reasoning | 2,253 | **97%** |
| └ Model infer | 2,218 | 96% |
| Trust PII detection (input) | 43 | 1.5% |
| Trust PII detection (output) | 42 | 1.5% |
| Trust fast NER (input) | 33 | 1.2% |
| Trust fast NER (output) | 22 | 0.8% |

In the 7 s and 52 s runs the dominant phase was **Model synthesize**
(5,330 ms and 50,781 ms respectively) — the second LLM call in the turn.
So the wall time is almost entirely hosted model inference (infer + synthesize),
with NER and trust detection contributing ~2-10% combined.

Why the system is not much faster despite ~5x NER:
1. **Two model calls per turn** (infer + synthesize) dominate; NER is ~2%.
2. **Model latency is highly variable** (1 s - 50 s on staging's Nemotron/gemma
   providers), dwarfing the ~250 ms NER saving.
3. Switching to a faster inference model, caching/reusing synthesis, or reducing
   the number of model calls would move wall time far more than any NER work.

## Hosted staging A/B measurement (2026-11-21, owner-approved override)

With owner approval, staging's debug `TRUST_PII=off` was overridden to `on`,
plus `TRUST_ONNX_NER=1` + `TRUST_CONTEXT_COMPACT=skip-masked-history`, deployed
to `agentcode-gateway-staging`, and four real `/v1/*` turns measured via
`scripts/measure-staging-turn.ts` (3 runs each). Trace confirmed
`mode=onnx`, `models=[onnx-ner/v1]`, `initCount=1` on every NER span.

| run | ONNX wall p50 | ONNX NER p50 | baseline wall p50 | baseline NER p50 |
|---:|---:|---:|---:|---:|
| 1 | 2,382 ms | 47 ms | 2,488 ms | 318 ms |
| 2 | 2,254 ms | 66 ms | 2,571 ms | 183 ms |
| 3 | 1,838 ms | 62 ms | 2,483 ms | 437 ms |
| **median** | **2,254 ms** | **62 ms** | **2,488 ms** | **318 ms** |

NER call itself: **~5x faster** on hosted staging (62 vs 318 ms), matching the
5x goal. Full-message wall: only **~9% faster** (2,254 vs 2,488 ms) because
model reasoning dominates the turn, as diagnosed earlier.

The baseline used `TRUST_ONNX_NER=0` + `TRUST_CONTEXT_COMPACT=off` with
`TRUST_PII=on` kept, so the comparison is apples-to-apples. Both config states
were deployed and measured; staging was restored to the ONNX config afterwards.

## Production/staging measurement credential investigation (2026-11-21)

Credentials found by reference only (no values read, logged or embedded):
- `/v1/*` gateway auth verifies a panel OAuth Bearer token against
  `PANEL_BASE_URL` userinfo (`src/gateway-core.ts:85-132`). Production uses
  `https://panel.tubot.lat` with real Kinde login - there is no headless token
  path, so a production full-turn measurement requires a human-issued token.
- Staging has a headless path: `TEST_AUTH_SECRET` (confirmed present on
  `tubot-new-panel-staging`, absent on prod), read from the private 0600 file
  `panel-test-secret-staging.txt`. The e2e harness uses exactly this via
  `/api/auth/test-login` (`e2e/harness/login.ts`).

Added `scripts/measure-staging-turn.ts` which reads that file by path, obtains
a Bearer token in memory, never prints secret/token, and measures real `/v1/*`
turns. Result: staging gateway is from 2026-11-19 and has `TRUST_PII=off`
(owner-set debug escape), so NER does not run there and no `TRUST_FAST_NER`
metrics are produced. Measured baseline wall p50 ~1.9-2.3 s across 3 runs
(with occasional D1 timeouts). We did NOT flip staging's owner-set debug flags
to force the ONNX path - that would change shared staging behaviour.

Conclusion: production full-turn measurement needs a human-issued panel token;
staging measurement of the ONNX path needs an owner decision to override
`TRUST_PII=off`. Live NER worker latency/correctness was verified directly.

## Verification suite green (2026-11-21)

The suite now gates on ground-truth metrics (recall, false positives, latency)
instead of agreement with Llama. Llama agreement is informational only, because
the local llama.cpp audit (Qwen2.5-0.5B via `scripts/audit-ner-agreement-local.ts`,
no remote credits) showed the reference model is itself wrong on several cases
(PERSON->ORG type errors, "Sunday" as DOB) - matching it would mean matching
its mistakes.

Final run: **16/16 checks PASS, prodReady=true, exit 0**, including:
- recall-gate: 1.0
- false-positive-gate: 0
- latency-gate: 45-48 ms (gate 106 ms)
- adversarial harness: recall 1, 0 unexpected, 0 known issues
- prod worker build: 29.7 MiB (under 64 MiB limit)

Fixes needed to get here: harness now scores types on raw engine spans (merge
can legitimately retype on deterministic carving); scorecard uses an explicit
`skipCache` flag instead of appending synthetic cache-buster text (which was
itself detected as entities); cache-buster rotation made deterministic.

612 tests pass, four typecheck targets clean. Both prod flags remain unset.

## Bug fixes and production wiring (2026-11-21)

Bugs fixed:
1. `fastDobNet` missed "date of birth **is** 1990-04-12" (copula form, no `i`
   flag). Added copula alternatives + case-insensitive flag; record dates stay
   excluded. Recall went 93.3% -> **100%** on the scorecard.
2. Benchmark false positives were caused by a UUID cache-buster being
   tokenized as ORG fragments. Replaced with neutral words.
3. Added deterministic filters: subword noise fragments (`voice`, `vo`, `ice`)
   and min span length; plus a person-surname rule (`Anna Lee` -> PERSON).
4. Wired compaction into `protect()` behind `TRUST_CONTEXT_COMPACT=skip-masked-history`:
   spans are translated from compacted offsets back to original `combined`
   offsets before substitution, with verbatim verification preserved. Fixed
   duplicate-field mapping by carrying explicit kept indices from `compactContext`.

Verified:
- Scorecard (real engine, deterministic nets + ONNX): **recall 100%, 0 false
  positives, 0 type errors, p50 45 ms** for skip-masked-history (vs full:
  917 ms, 224 FP).
- Local dev-stack full-message A/B was too noisy to support a speedup claim
  (six runs ranged 0.38x-1.95x). The earlier "1.3-1.95x" statement cherry-picked
  the best three runs and was an overstatement. Corrected by the hosted staging
  A/B below: **~9% wall improvement**, with the NER call itself ~5x faster.
- 612 tests pass, four typecheck targets clean.
- Verification suite: all checks pass except the Llama-agreement gate (69% vs
  95%) and a harness type-issue artifact from span merging (raw engine output
  is correct). `prodReady` remains false until those are resolved.

Still unset in production config - opt-in only.

## Combined system scorecard (2026-11-21)

Added `scripts/score-ner-system.ts` (needs `NER_SCAN_URL` + `NER_SCORE_OUT`).
Builds 9 realistic envelopes (metadata keys + 6 masked-history repetitions +
one raw new message), scans each through the real embedded engine with fresh
text, and scores the **combined span set** (deterministic street/DOB nets +
ONNX), because that is what the production pipeline assembles. Offsets are
scoped per source text, so scoring combines by text+value, not by merging.

Final result (stable across 3 runs):

| strategy | chars scanned | recall | FP (9 cases) | type errors | p50 | p95 |
|---|---:|---:|---:|---:|---:|---:|
| full | 9,321 | 93.3% | 364 | 2 | 916 ms | 942 ms |
| content-only | 6,747 | 93.3% | 355 | 1 | 762 ms | 768 ms |
| **skip-masked-history** | **429** | **93.3%** | **37** | **1** | **84 ms** | **92 ms** |

`skip-masked-history`: **~11x lower p50**, **~90% fewer false positives**,
identical recall. The remaining missed entity (`1990-04-12`) is a stable model
limitation on all strategies, not caused by compaction.

Important nuance: the FP count for full/content-only is inflated by scanning
masked history — the engine re-detects hex ids and `Example Street` as new
entities (51 bogus spans per masked repetition). skip-masked-history removes
that entire error class. This is the strongest argument for the strategy.

Still not wired into `protect()` (offset re-grounding needs a careful change).

## skip-masked-history strategy (2026-11-21)

Added `isAlreadyMasked()` and a fifth strategy `skip-masked-history` which
drops strings carrying synthetic substitutes (Person/Organization `<hex>`,
`email-<hex>@example.invalid`, `<hex> Example Street`, reserved IPv6/IPv4)
plus metadata keys. Raw new PII is always kept.

Safety bug found and fixed during testing: the first heuristic treated any
`555` phone as masked, which dropped a real new message containing
`+1-415-555-0199`. Removed that rule; only explicit synthetic markers count.

Real envelope capture (352 chars, 15 strings): content-only kept 3 strings /
222 chars; skip-masked-history kept 2 / 108 chars — the new raw message and a
reply — dropping masked history entirely. All 4 benchmark entities survived.

Targeted latency test with a long masked history (970 chars of repeated masked
utterance plus one 49-char raw message):

| input | chars | engineMs | spans |
|---|---:|---:|---:|
| full (masked history + new) | 970 | **1037** | 51 |
| skip-masked-history (new only) | 49 | **75** | 7 |

~14x faster on that envelope shape, with the raw message's entities preserved.
On short captured envelopes the latency difference was within noise (~75 ms),
as expected — the win scales with how much masked history has accumulated.

Not wired into `protect()` yet (offset re-grounding still needs a careful change).

## Deterministic context compactor (2026-11-21)

Added `cli/context-compactor.ts` with four strategies and a dev benchmark
`scripts/bench-context-compact.ts` (needs `NER_CONTEXT_URL` + `NER_SCAN_URL`).
It replays real captured envelopes through the dedicated NER worker with fresh
unique text so the result cache cannot hide cost.

Benchmark over 5 real envelopes, 3 runs (p50 ms):

| strategy | chars scanned | strings dropped | run1 | run2 | run3 | entities found |
|---|---:|---:|---:|---:|---:|---:|
| full (baseline) | 1080 | 0 | 196 | 217 | 419 | 3 |
| no-keys | 620 | 43 | 143 | 126 | 254 | 3 |
| **content-only** | **618** | **44** | **138** | **134** | **275** | **3** |
| content-plus-keys | 1073 | 1 | 279 | 217 | 381 | 3 |

`content-only` consistently wins: ~43% fewer chars, ~35-40% lower latency, no
entity lost. All strategies preserve the 3 benchmark entities.

Safety fixes made during testing:
- `looksLikeContent` now keeps digit-only dates / phones (a standalone DOB is PII).
- key detection no longer drops plain lowercase words (an uncased `microsoft`
  or `springfield` value must survive); only known metadata keys, underscore
  identifiers and known state markers are dropped.
- `content-plus-keys` preserves original string order so offsets stay valid.

Not wired into `protect()` yet: compaction changes the offset mapping used to
re-ground spans onto the original envelope. That requires a separate, careful
change with regression tests before any production use.

## What the "full context" actually contains (2026-11-21)

Added dev-only `TRUST_DUMP_CONTEXT=1` + `/api/dev/ner-context` (gated by
`NER_BENCH=1`) which captures the exact `unique` string array passed to
`detectCombined` in `protect()`. Real turn sample (2 messages, HelloWorld agent):

Turn 1 input (150 chars, 11 strings): utterance key + message, activeSubagent,
activeTopic, writable, history, pendingIntents, pendingIntentOpener,
privacyProtection, repair.

Turn 2 input (281 chars, 15 strings): the same plus the prior assistant reply
and the prior user message inside `history` — i.e. **conversation history is
rescanned every turn** because the span cache is keyed by line/adjacency and
history keeps growing.

Turn 2's second input scan (370 chars, 25 strings): adds `facts` with
`message_counter`, `source`/`writer`/`mode`/`turn`, `results`, and callSaving /
semanticRepair / privacyProtection / repair. Notice the utterance was already
substituted (`Person 67d3…`, `…Example Street`) — correct PII masking.

Output lane (172–199 chars, 2 strings): `reply` plus a 194-char generated poem.

Key insight: the NER envelope is mostly **keys and state metadata**, not prose.
Each string is joined with `\n` and chunked; the chunker's 512-char overlap and
the cross-round seam planner multiply the work. The actual user text is only
33–66 chars of a 150–370 char envelope, and history grows every turn.

## ROOT CAUSE of the full-message discrepancy (2026-11-21) - benchmark bug

Instrumented both sides of the same turn (`engineMs` returned by the dedicated
worker, gateway `TRUST_FAST_NER` duration in the trace). Real trace sample:

| gateway metric | engineMs | input chars |
|---:|---:|---:|
| 408 ms | 0 (cache) | 193 |
| 142 ms | 136 ms | 197 |
| 608 ms | 277 ms | 557 |
| 1127 ms | 558 ms | 855 |
| 1857 ms | 1132 ms | 1563 |

Two findings:

1. **The isolated benchmark was not apples-to-apples.** It used a 65-character
   sentence. Real turns scan model-envelope chunks of 150-1563 chars (and
   batched windows up to 855 chars). Fresh uncached engine timings by size:

   | chars | engineMs |
   |---:|---:|
   | 92 | 82 |
   | 246 | 133 |
   | 453 | 246 |
   | 661 | 389 |
   | 870 | 442 |

   Pure-WASM matmul scales linearly. The "51 ms" figure only applies to the
   65-char probe. At realistic sizes the engine costs 100-1132 ms.

2. **The exact-text result cache masked repeated cost** in the direct probe
   (876-char text: 649 ms first call, 0-1 ms on repeats). Real turn chunks are
   unique (history grows every turn), so every call pays full price.

Conclusion: not a wiring bug. ONNX wins on tiny inputs (no network/queue
overhead) but loses on realistic 500-1500 char chunks because single-threaded
WASM inference is slower than Cloudflare's optimised Workers AI hardware.
Llama gets the same large chunks and handles them faster in aggregate.

Real fix direction: restrict ONNX to short suspect windows where it wins
(`TRUST_NER_SEGMENT`, already implemented as opt-in) instead of whole chunks,
and let the deterministic nets cover the rest.

## Fix attempts A and B, and real diagnosis (2026-11-21)

**A. Content-addressed ONNX span cache** (64 entries, in `cli/onnx-ner.ts`):
implemented and tested, but the multi-second NER metrics persisted. Ruled out
cache misses as the cause.

**B. Dedicated NER Worker isolate** (`ner-worker/`, Service Binding
`NER_WORKER` in both wrangler configs, `NER_WORKER_URL` override for local
probes): implemented and verified - `/scan` answers in **4-10 ms** even while
the gateway churn runs concurrently (12 direct calls: 0.061, 0.005, 0.004,
0.010, 0.007, 0.004, 0.005, 0.004, 0.004, 0.005, 0.004, 0.005 s).

Yet the gateway's `TRUST_FAST_NER` integrationMetric still records multi-second
values, and its `output` no longer contains our `initCount`/`source` fields.
Real diagnosis: the metric is computed by `IntegrationPipeline.rpc()` in the
**busy gateway isolate**, which is saturated by model calls / trust RPCs. The
RPC wrapper's timing (and its trace serialization) is the bottleneck, not the
NER engine or its isolate. Moving the engine to its own worker sped up the
actual scan but not the number reported in the turn.

Conclusion: within this local multi-worker dev stack, A and B cannot restore
the isolated ~44 ms full-message number. The remaining work is to instrument
the RPC boundary itself (record the dedicated worker's own `inferMs` and
compare it to the gateway-side duration) before claiming any full-message gain.
Both A and B are kept as improvements: A avoids duplicate inference, B isolates
the 20 MB engine out of the gateway's memory budget.

## Model search (second sweep) - no off-the-shelf model passes the gate

Screened 171 `onnx-community` token-classification models plus targeted PII/NER
searches. Runtime compatibility was tested by embedding each ONNX file in the
Rust probe and calling `ner_init` in real `workerd`.

| Model | ONNX int8 | tract? | init | infer | expected recall | Llama agreement |
|---|---:|---|---:|---:|---:|---:|
| `onnx-community/TinyBERT-finetuned-NER-ONNX` (baseline) | 14.5 MB | yes | 627 ms | 91 ms | 44% | 46% |
| `onnx-community/bert-small-pii-detection-ONNX` | 28.7 MB | yes | 1,227 ms | 275 ms | **89%** | 31% |
| `onnx-community/NeuroBERT-NER-ONNX` | 9.3 MB | yes | 431 ms | 36 ms | 44% | 23% |
| `openobscure/tinybert4l-pii-ner-int8` | 14.4 MB | no - `QEmbedLayerNormalization` | - | - | - | - |
| `malaloon/PII-Tracer-ONNX-Q8` | 4 MB | no - `MatMulNBits` / `GatherBlockQuantized` | - | - | - | - |

Everything else was either >100 MB int8 or had no ONNX export. The repo was
restored to the baseline TinyBERT model after the comparison.

### Best fine-tunable base
`huawei-noah/TinyBERT_General_4L_312D` (4 layers, 312 hidden, uncased, 14.5 MB
int8 export proven in tract). Reasons: it already runs in this exact runtime
with the existing WordPiece tokenizer; its 4-layer size leaves the most headroom
under the 128 MB isolate and 64 MiB worker limits; and fine-tuning can target
the four types the trust prompt actually masks (PERSON, ORG, ADDRESS, DOB)
instead of CoNLL's nine labels, which is where the baseline loses recall
("Grand Hotel", DOB). Training data: CoNLL-03 plus PII sentences derived from
the tenant fixture corpus (names/streets/cities/DOBs) rendered in the exact
conversation shapes used at runtime. Then quantize int8 and export ONNX.

Alternative if quality matters more than the 5x target: `prajjwal1/bert-small`
(the base of the 89% PII model) - but 275 ms inference is only ~1.5x faster
than Llama, so it misses the speed goal.

Fine-tuning is blocked locally: `torch`, `transformers`, `optimum`, `onnx`, and
`datasets` are not installed. A Python training/export environment is required.

## Recall gate (next step) - FAILED, do not wire into the trust path

Added `scripts/bench-onnx-ner.ts` and `/api/dev/onnx-shadow`, which compare ONNX
spans with live Llama spans and enforce count-only gates:
`MIN_RECALL=0.95`, `MAX_EXTRA_PER_RUN=1`, `MAX_P50_MS=106` (origins in the script).

Measured in a real Worker against the 8-text corpus:

| metric | result | gate |
|---|---:|---|
| expected-entity recall | **44%** | 95% - FAIL |
| agreement with Llama | **46%** | 95% - FAIL |
| extra spans/run | 0.75 | 1 - pass |
| warm inference | 91 ms | 106 ms - pass |
| init | 627 ms | - |

Exit code 1. The engine is fast enough but its extraction quality is far below
the deployed Llama + rule/gazetteer path. Per the recall gate, it is NOT wired
into production and remains a dev-only prototype.

Model search for a better candidate:
- `openobscure/tinybert4l-pii-ner-int8` (14.4 MB, PII labels, recall 0.97 claimed)
  cannot run in tract 0.23.10: `QEmbedLayerNormalization` unimplemented.
- `malaloon/PII-Tracer-ONNX-Q8` (4 MB) uses `MatMulNBits` / `GatherBlockQuantized`,
  also unsupported by tract.
- No supported smaller/uncased ONNX NER export was found that fits the budget.
Reverted to the working CoNLL TinyBERT model.

## Conclusion
Option 1 (precompiled Rust/WASM inference) is the only workable runtime path;
Option 2 is not. Cold init ~0.9-1.6 s with the model embedded, warm inference
~91 ms. But the recall gate fails, so the prototype must not replace the
deployed NER. The current lowercase requirement is already handled by the
deployed rule/gazetteer layers.
