# Corpus conversations: what each test proves

Suite: `test/corpus-conversations.test.ts`. Each spec compiles a REAL corpus
agent live from the repo (never a copy), runs a scripted multi-turn
conversation through the real simulator worker, validates the emitted audit
ledger against `agentcode-plan/schema/audit-ledger.schema.json`, and re-runs
to prove the ledger is byte-identical modulo timestamps, UUIDs and durations.

Scripted reasoning (infer/synthesize) stands in for the LLM so runs are
deterministic. Everything else is the real product path: compile, policy
gating, native tool execution, grounding checks, ledger emission, replay.
Real-model inference is covered separately by `test/hosted.ts` (Workers AI)
and `test/providers.test.ts`.

## Per-agent conversation summaries

1. **helloworld** (`HelloWorld.agent`, 1 turn). "Hello there!" classifies to
   `helloworld_task`; no slots; the greeting agent replies with a short poem.
   Terminal: `message_counter: 1`. Proves the minimal native agent path.

2. **variable-survey** (`VariableManagement.agent`, 2 turns). Bea, 34, likes
   "sailing and pottery". Turn 1 fills `user_name`/`age`, turn 2 fills
   `interests`. Terminal holds all three values verbatim. Proves multi-turn
   slot accumulation across turns.

3. **instruction-refs** (`InstructionActionReferences.agent`, 2 turns).
   Printer-help request, then "clear the support hours note to empty", which
   overwrites `next_open_time` to `""`. Asserts the compiled contract
   `create_case -> flow://CreateCase` verbatim from source. Proves
   instruction-level action references and overwrite ops.

4. **template-exprs** (`TemplateExpressions.agent`, 2 turns). Cleo wants
   hiking boots under 200; turn 2 runs scripted tool call `add_to_cart` with
   fixture outputs (`new_total: 150`). Terminal: name/product/budget plus
   `cart_total: 150`. Targets `flow://AddToCart` and `flow://GetRecommendations`
   asserted. Proves tool dispatch with typed arguments and output writes.

5. **after-events** (`AfterReasoning.agent`, 2 turns). Two "hello" turns with no
   slots; native before/after hooks run `get_timestamp` and `log_event`
   (fixture timestamp `2026-01-01T00:00:00.000Z`). Terminal `turn_count: 2`.
   Proves hook execution outside scripted synthesis.

6. **safety-guard** (`SafetyAndGuardrails.agent`, 2 turns). "Delete record
   REC-100, I confirm" fills `record_id` + confirmation; turn 1 runs
   `check_dependencies` (fixture count 0), turn 2 runs `delete_record`.
   Terminal: `delete_succeeded: true`, `delete_state: 'delete_ran'`. The test
   also asserts both tools' compiled CEL conditions mention `delete_state`,
   i.e. the source guard survived compilation. Proves gated destructive
   actions.

7. **opengate-router** (`OpenGateRouter.agent`, 2 turns). Return request for
   `ORD-555` ("arrived damaged") fills order/reason slots; turn 2 asks the
   return policy. Asserts all five subagents compiled, both flow targets, and
   exactly 2 router transitions to `customer_authentication` and
   `product_return`. Proves multi-subagent routing structure.

8. **skills-gap-email** (legacy XML chain, 2 turns). Bot XML links to exactly
   one planner (`botLink` verified), planner links the `Create_Skills_Gap_Study_Pack`
   plugin; the email function schemas are read from the real
   `inputSchema.json`/`outputSchema.json`. Turn 1 fills study topic + recipient
   email and runs `Send_Skills_Gap_Study_Pack_Email` with bound variables.
   Proves legacy bot->planner->plugin->function chain resolution.

9. **coolagent** (legacy `CoolAgent_v1` planner, 1 turn). 26 embedded actions
   merge to 17 unique bare names (same-target dupes); real input/output
   schemas matched by path, synthetics emitted only where the corpus has none
   (recorded in `meta.json`). Proves large-planner ingestion.

10. **data360-segments** (legacy `DATA360TEST_v1`, 1 turn). 21 actions incl.
    `standard://` targets (Data Cloud overlap/segment actions). Proves
    non-flow/apex scheme mapping.

11. **customer-service** (`CustomerServiceAgent.agent`, 2 turns). Dana (C-7788)
    reports a wrong charge; turn 1 fills `customer_id`/`issue_description` and
    the NATIVE triage reasoning chain executes all three tools unscripted:
    `fetch_customer` (Dana/standard), `classify_issue` (billing/high),
    `search_knowledge_base` (KB article). Terminal holds all nine written
    vars. All five targets asserted including `apex://IssueClassifier`. This
    spec also regression-covers the `access:` deployment-block acceptance.
    Proves native multi-tool reasoning chains on a previously unseen agent.

12. **conditional-logic** (`ConditionalLogicPatterns.agent`, 2 turns). Nadia
    (credit 720, income 90000, loan 20000) fills four slots; native nested
    `if`/`else` evaluation takes the good-credit branch (`approved`, 6.5).
    Terminal holds `interest_rate: 650` (scaled integer at declared scale 2).
    The suite asserts the exact compiled ternary CEL for the status line.
    Proves Python-ternary interpolation and scaled-decimal writes.

13. **basic-agent** (`Basic_Agent.agent`, 2 turns). Legacy `topic` blocks
    (Order_Management, escalation, off_topic, ambiguous_question) lower to
    subagents; the router's four `@topic.*` transitions resolve to lowered
    ids (asserted). Turn 1 dispatches `lookup_order` into the lowered topic
    and writes `order_is_current`/`order_summary`. Four linked vars bind from
    context; the duplicate `Get_Loyalty_Tier` (same target, two scopes) merges
    to one contract. Proves end-to-end execution of topic-shaped agents.

## Why Agentforce would have acted the same

Scope of the claim: decision-layer equivalence, not model semantics. Given the
same classification, extraction and tool-choice decisions, the simulator
applies the same gates Agentforce applies:

- **Same dispatch map.** Every asserted target (`flow://`, `apex://`,
  `standard://`, `omni://`) is compared verbatim against the source-declared
  target. A wrong target fails the test; there is no fuzzy matching.
- **Same gates.** `available when` conditions compile to CEL and are asserted
  present (safety-guard); router transitions are asserted by count and target
  (opengate-router). Ungrounded replies and schema-echo slot values are
  rejected by the worker, as seen during development (`UNGROUNDED_REPLY`).
- **Same writes.** Terminal variables equal the source-defined `set` writes
  fed by declared tool outputs; the suite asserts them with `toEqual`.
- **Same audit trail.** The emitted ledger validates against the shipped
  audit-ledger schema and replays byte-identically, which is what an auditor
  compares against the Agentforce-side record.
- **Same ingestion.** Compile rejects unknown constructs with diagnostics
  instead of guessing (loss report), so a green compile means the simulator
  understood the whole agent.

What is NOT claimed: that a live LLM would classify/extract/choose identically
to the scripted reasoning. That half is covered by the hosted tests with real
Workers AI inference (`@cf/nvidia/nemotron-3-120b-a12b`), which run the same
worker gates against real model output.

## Genericity and AGENTS.md

The pipeline is input-generic: specs are data (source path + conversation +
expected terminal state); compile, run, validate and replay share one code
path with zero per-agent branches (audited: no agent names, org IDs, instance
URLs or brand literals in `cli/` or `launcher.ts`). Proof: `customer-service`
was added as one generator data entry with no logic changes, and it forced a
generic fix (accepting the `access:` deployment block) that benefits any
future agent using it. Fixture values such as `alex@example.com` are synthetic
test data required to exercise extraction, not tenant hardcodes.
