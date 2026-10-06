# Coder Handoff — TuBot Salesforce Agent Runtime

Everything you need to build the runtime, nothing else. The critique history and superseded drafts are deliberately excluded — some of them describe designs that were reversed, and following them would be a bug.

## Read in this order

1. **01 — The Plan / DEFINITIVE_PLAN.md** — the plan in prose. The design, the five-phase turn, gating and provenance rules, the audit ledger contract, and 21 edge case scenarios your implementation must handle. It ends with a complete worked example: a five-turn conversation audit ledger in YAML.
2. **01 — The Plan / PERFECT_PLAN_v2.md** — the full normative specification (v2.1). When the prose plan leaves a detail open, this document decides it. Its divergence register (§0.5) lists the five places TuBot intentionally differs from Salesforce behaviour; everything else mirrors the source runtime.

## Contracts and acceptance tests

- **02 — Schema & Validation / audit-ledger.schema.json** — JSON Schema (Draft 2020-12) for the conversation audit ledger. Anything that emits or reads a ledger must conform. Money is integer minor units everywhere, including action arguments and outputs.
- **02 — Schema & Validation / validate_schema.py** — validates the ledger in the plan against the schema. Run it against your own emitted ledgers.
- **03 — Verification Tools / trace_check.py** — re-evaluates every CEL rule in the worked ledger against its recorded state and checks routing, gating, counters, and terminal-state closure. Your trace validator must implement the same rules; the cross-field invariants JSON Schema cannot express live here.
- **03 — Verification Tools / probe_schema.py** and **test_patches.py** — adversarial mutant suites for the schema. All mutants must reject.
- **03 — Verification Tools / fixture.yaml** and **trace_check_results.json** — the worked ledger extracted on its own, and the expected validator results (19 pass, 0 fail, 1 by-design warning).

Current state: the fixture validates against the schema with zero errors and passes the trace validator. If your build changes the ledger format, the schema version and these fixtures change with it — never the other way around.
