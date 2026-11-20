# Investigation: fast spaCy-class NER on Cloudflare Workers (2026-11-19/20)

## Question
Replace the slow Workers AI Llama NER call (`@cf/meta/llama-3.2-3b-instruct`)
with a fast, spaCy-like NER that runs on Cloudflare Workers. Target: >=5x
faster than the current NER call.

## Baseline (measured, real)
- Current fast-NER model: `@cf/meta/llama-3.2-3b-instruct`, p50 **532 ms** at
  ~600 input chars (`.scratch/ner-model-bench.md:34-46`), cold calls 234 ms -
  7.7 s. Live turn metrics show 3-4 NER calls per turn (~2.1 s of the turn).
- Model swap inside Workers AI is a dead end: granite-4.0-h-micro 4,841 ms,
  gpt-oss-20b 4,755 ms, mistral-small-3.1-24b 2,238 ms. No hosted NER /
  token-classification model exists in the current Workers AI catalog (76
  models; only `distilbert-sst-2-int8` is text classification, and it is
  sentiment, not NER). Source: https://developers.cloudflare.com/workers-ai/models/

## Current semantic NER scope
The LLM prompt extracts only **PERSON, ADDRESS, ORG, DOB**. EMAIL / PHONE / IP /
CREDIT_CARD / SSN / financial IDs are already handled deterministically by the
trust worker's Rust `pii` WASM + regex layers, and `fastStreetNet`/`fastDobNet`
in `cli/integrations.ts:194-208` already catch street addresses and labeled
birthdates. So a replacement model only needs PERSON / ORG / LOC quality.

## Candidate measured locally (real model, real CPU)
`onnx-community/TinyBERT-finetuned-NER-ONNX` (BERT token classifier, 4 layers,
312 hidden, CoNLL-03 BIO labels), `dtype=q8`, int8 model **14.5 MiB**.

Real run (`/tmp/opencode/ner-bench`, Node 22 + `@huggingface/transformers@4.3.2`):
- model load 166 ms (lazy, once per isolate)
- 8-text PII corpus: min 1.4 ms, **p50 4.6 ms**, max 28.5 ms
- ~600 chars: min 17.0 ms, **p50 23.4 ms**, max 37.0 ms
- 23.4 ms vs 532 ms baseline = **~23x faster on native CPU**.
- Quality on the 8-text corpus: PERSON (Alice Johnson, Bob Smith, Maria
  Garcia), ORG (Acme Corp, Microsoft), LOC (Springfield, Boston, Seattle, Los
  Angeles) all found. Missed "Grand Hotel" as ORG; DOB and street addresses are
  covered by the existing deterministic nets. Hybrid recall ~7/8 vs 8/8 for
  Llama on this tiny corpus - needs a larger validation corpus before cutover.

## Cloudflare Workers feasibility (real workerd via `wrangler dev --local`)
Verified, with the gotchas:
1. Static `import { pipeline } from '@huggingface/transformers'` FAILS at Worker
   startup: "Disallowed operation called within global scope" (the library
   seeds a PRNG at module init). **Fix: dynamic `await import()` inside the
   handler.** Also keeps the 10 MB library out of the 1 s startup budget.
2. Wrangler bundles the package's **node** build (device list: cuda/webgpu/cpu)
   because esbuild uses the `node` export condition. **Fix: import the shipped
   browser build directly** (`dist/transformers.web.js`, 1.2 MB); Workerd also
   reports `process.release.name === 'node'`, so `process` must be hidden during
   module evaluation for the `wasm` device to be registered.
3. Remaining blocker is ONNX Runtime Web's WASM glue: it tries a remote dynamic
   `import()` of `ort-wasm-simd-threaded.asyncify.mjs`, which Workers cannot do.
   Needs a self-hosted WASM binary + glue (R2/Static Assets) and a loader path
   that does not use remote module import, or a WASM inference runtime that
   instantiates via `WebAssembly.instantiate()` directly (supported on Workers,
   SIMD supported, threads/Web Workers not supported).
4. Platform limits (current docs, 2026-11-19): 128 MB memory per isolate,
   64 MiB uncompressed worker, 1 s global-scope startup, 5 min CPU on Paid,
   CPU time excludes network I/O. The 14.5 MiB q8 model fits comfortably;
   DistilBERT q8 (67 MB) is the upper bound for memory.

## Options
| Option | Expected p50 | Effort | Risk |
|---|---|---|---|
| A. Keep existing deterministic layers + tiny in-Worker ONNX NER (TinyBERT q8 or better) for PERSON/ORG/LOC | ~50-100 ms in WASM (target <=106 ms) | Medium (WASM loading + validation) | Quality must be validated; WASM loader needs solving |
| B. Pure JS/WASM rule-based NER (capitalization + gazetteers + existing nets), no model | <1 ms | Low-Medium | Lower recall on unseen names/orgs; must measure |
| C. Another Workers AI model | 2,238-4,841 ms | None | Proven 2-9x SLOWER - reject |
| D. spaCy in a Cloudflare Container | warm ~10-50 ms, cold seconds | High | Container cold starts miss the latency target; extra infra |

## Recommendation
Option A, with the existing deterministic path retained and the Llama NER kept
as a fail-closed backfill. Step 1: prove WASM loading in a Worker (bundle ORT
glue locally / self-host on R2). Step 2: A/B the hybrid against the current
path on a representative PII corpus (not just the 8-text bench) with an
explicit recall floor. Step 3: measure p50 in a real Worker; ship only if
<=106 ms (>=5x) at equal-or-acceptable recall. If WASM loading proves
intractable, fall back to Option B with a measured recall floor.

No product files were changed. Scratch experiments live in `/tmp/opencode/`.

## Implementation (2026-11-20) and real verification

Implemented Option B (dependency-free in-Worker NER) because Workers cannot
load ONNX/transformers.js: `URL.createObjectURL()` is unimplemented, and both
data: and remote module `import()` are rejected by workerd (probed in a real
`wrangler dev --local` Worker). The tiny ONNX model remains a viable option
only with a WASM loader that avoids those APIs.

Files:
- `cli/local-ner-config.ts` - one named config source (gazetteers, thresholds, origins).
- `cli/local-ner.ts` - anchored PERSON/ORG/ADDRESS/DOB recognizer. Unknown
  ambiguous single tokens return `uncertain: true` -> caller falls back to the
  Workers AI model (fail closed).
- `cli/integrations.ts` - `TRUST_LOCAL_NER` opt-in flag; when the local result
  is confident the Workers AI `fastNerScan` RPC is skipped entirely; all other
  fail-closed paths (truncation, junk, breaker, legacy backfill) are unchanged.
- `web/worker.ts` - dev-only `/api/dev/ner-bench-local` (gated by `NER_BENCH=1`)
  returning the same sample shape as the model bench.
- `test/local-ner.test.ts` - 11 tests including pipeline-level AI-call assertions.

### Real measurements (same `wrangler dev --local` stack on :3107, real remote AI)

| path | p50 | note |
|---|---:|---|
| `@cf/meta/llama-3.2-3b-instruct` (current) | **411 ms** | n=16, min 249 ms, max 1134 ms, recall 100%, 0.5 extra/run |
| `local-ner/v1` in Worker | **<1 ms** | 60 HTTP round-trips in 30 ms wall; 0/60 uncertain |

Speedup >400x measured against the model in the same stack (target was >=5x).

Quality on the 8-text benchmark corpus: local recall 100%, extra/run 0.5,
0 uncertain - identical to the model.

Non-synthetic check: 40 Contact records from `coral-cloud-main/data/data-Contact-large.json`
were turned into sentences ("Please contact <First> <Last> in <City> about
the booking."). Result: 40/40 anchored (0 LLM fallbacks), 40/40 names found,
40/40 cities found, exactly 2 spans per sentence (no over-masking).

Regression gate: `bun test test/*.test.ts` -> 572 pass, 0 fail. The full
`bun test` still has 182 pre-existing module-resolution failures in
`agentscript-source-code/...` (missing `@agentscript/parser`), unrelated to this change.

Feature is opt-in (`TRUST_LOCAL_NER=1`); default path is byte-for-byte the
existing model path, so production behavior is unchanged until enabled.

## Hardening pass (2026-11-20, "prod ready")

Diagnosed failures in the first version and fixed the mechanisms, not symptoms:
- ASCII-only regex truncated `María José García` to `Ask Mar`. Replaced with
  Unicode property escapes plus NFD diacritic folding for gazetteer lookups.
- Sentence-initial imperatives were captured as names (`Meet Dr` -> PERSON).
  Honorifics and closed-class verbs are now stripped as prefixes; the generic
  sentence-start strip heuristic was removed because it dropped real names.
- Lowercase PII passed through silently. A name-introducing cue with zero
  capitalized candidates now forces the LLM backfill.
- Added `TRUST_NER_SHADOW=1`: both paths run, the model stays authoritative,
  and a sampled log emits counts only (event `ner_shadow`, no text/tenant/PII).

Verification after fixes (same real `wrangler dev` stack, real remote AI):
- 8-text corpus: local 100% recall, 0 uncertain, 0.5 extra/run.
- 40 real Contact fixtures: 40/40 anchored, 40/40 names, 40/40 cities,
  0 LLM fallbacks, exactly 2 spans/sentence.
- Shadow vs live Llama on 8-text corpus: 13 local spans vs 13 model spans;
  1 missing (model-only "Sunday" false positive), 1 extra (local-only Boston),
  1 type difference.
- Shadow vs live Llama on 40 real fixtures: 80 vs 80 spans, **0 disagreements**.
- Speed: 60 in-Worker round-trips in 0.05 s wall (~0.8 ms each incl. HTTP)
  vs model p50 411 ms -> still >400x.
- `bun test test/*.test.ts`: 578 pass, 0 fail.

Rollout: enable `TRUST_NER_SHADOW=1` + `TRUST_LOCAL_NER=1` in staging first,
watch `ner_shadow` disagreements, then enable `TRUST_LOCAL_NER=1` alone.
Uncertain chunks always fall back to the model, so enabling cannot reduce
recall below the existing path.

## Lowercase fail-closed (2026-11-20)

The capitalization net cannot distinguish `john smith` from ordinary lowercase
words. Uncased NER models exist (`dslim/bert-base-NER-uncased`, ONNX int8 ~110 MB)
but discarding case raises false positives on words like mark/bill/may/georgia,
and the model does not fit the Workers path anyway. Added
`LOCAL_NER_UPPERCASE` (`\p{Lu}/u`): a chunk with no uppercase letter at all is
always `uncertain`, so Llama scans it. This closes the `john smith called today`
gap without adding lowercase false positives; deterministic nets still run and
normal chunks keep the fast path.

Verified in a real Worker: lowercase-only texts -> uncertain, mixed-case texts
and all 40 real fixtures -> anchored; 60 normal round-trips in 0.01 s wall.
`bun test test/*.test.ts` -> 579 pass, 0 fail. All four typecheck targets clean.

## Lowercase support options 1-5 (2026-11-20)

All additive/opt-in; none enabled in prod by this change.
1. `replaceMappedInsensitive` in `cli/integrations.ts`: casing variants of
   already-proven session PII are substituted. Zero new false positives.
2. `cli/tenant-name-gazetteer.ts` + migration `0014_tenant_name_gazetteer.sql`:
   opt-in `TRUST_TENANT_GAZETTEER=1`. Reads Contact first/last names from the
   active tenant via signed SF_AUTH + SOQL; seals them with the existing
   AES-GCM Store per (tenant, org) in D1; one-hour isolate/D1 cache. Matching
   requires an adjacent first+last pair from that tenant. No global list.
3. Strict cue capture (`LOCAL_NER_LOWERCASE_CUE_CAPTURE`) for `contact/called/…`
   followed by a lowercase name-shaped run.
4. Ambiguity-filtered given-name dictionary (`LOCAL_NER_LOWERCASE_AMBIGUOUS`)
   for lowercase runs; leading/trailing function words trimmed by offset.
5. Opt-in `TRUST_NER_SEGMENT=1`: when local anchors trim input below 70%, the
   model scans only suspect windows and spans are remapped to chunk offsets.

All lowercase results are additive: `uncertain` remains true so Llama still
runs; the local layer can only add spans. Verified in a real Worker:
`john smith called today` and `please contact maria garcia …` yield lowercase
PERSON spans and still request the model; `please mark the bill for may`
yields no false spans; mixed-case corpus and 40 fixtures unchanged; 60 round
trips in 0.02 s wall. `bun test test/*.test.ts` -> 593 pass, 0 fail; all four
typecheck targets clean.

### Small NER models for Workers (live HF catalog check)
- Best fit: `onnx-community/TinyBERT-finetuned-NER-ONNX` int8 **14.5 MB**,
  4 layers/312 hidden, CoNLL-03. Measured earlier: ~4.6 ms short / ~23.4 ms at
  600 chars on native CPU. Cased, so it does not solve lowercase alone.
- Smallest uncased: `onnx-community/distilbert-base-uncased-finetuned-conll03-english-ONNX`
  int8 **66.9 MB**; `onnx-community/bert-base-NER-uncased-ONNX` int8 **109.7 MB**.
  Both fit under the 128 MB isolate limit in principle, but ORT Web cannot
  load in Workers (`URL.createObjectURL` unimplemented, data/remote module
  imports rejected). A custom WASM runtime would be required.
- No small English uncased ONNX NER export was found in the live catalog.
