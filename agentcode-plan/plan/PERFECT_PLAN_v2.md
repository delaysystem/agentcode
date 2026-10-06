# Perfect Plan v2 — Deterministic Salesforce Agent Runtime

**Version:** 2.1 — unified synthesis of Plan v1, Critiques 01–05, and Iteration Drafts A, B, and C, as amended by Joe's decisions J-1..J-5
**Date:** 2026-10-03
**Status:** Normative build plan. Amended 2026-10-03 with Joe's decisions J-1..J-5 (Appendix 10). Where v1, a critique, and an iteration draft disagreed, this document states one decision and records the disagreement in Appendix 9.

## 0. How to read this document

### 0.1 Honest framing

This plan describes a runtime whose goal is to **mirror the exact behaviour of the three source runtimes: Agent Script, legacy Agentforce (the GenAi planner bundles), and Einstein Bot**. This mode of operation is called **Mirror Mode**, and it is the product target, decided by Joe (Decision J-1, Appendix 10). "Exact" is defined operationally, per layer, because the layers differ in kind:

- **(a) Deterministic layer — exact means decision-equivalent.** Routing predicates, action gating, state transitions, action sequencing, and variable semantics must produce the same decisions as the source runtime for the same inputs: bit-for-bit decision equivalence, proven by trace parity against recorded source-runtime sessions (Section 4). There is no tolerance band at this layer; a differing decision is a defect or a named divergence (Section 0.5).
- **(b) Semantic layer — exact means behaviourally equivalent to a model-driven runtime.** Topic classification, slot extraction, and synthesis wording in the source runtimes are themselves produced by a language model and are non-deterministic; no mirror can reproduce a specific wording or a specific classification draw. Exactness at this layer therefore means behavioural equivalence to the source runtime's model behaviour, measured by trace-parity diffing and the Layer C eval agreement thresholds against recorded source-runtime sessions. Divergences at this layer are measured and reported, never hidden.

The deterministic machinery of this plan — the language model proposes, deterministic code disposes, every state transition is arbitrated by compiled boolean predicates, and every action is gated twice — is how the mirror is built and audited, not a different goal from the source behaviour. The provenance tiers of Sections 1.5, 2.3.3, and 5.1 are likewise not a TuBot-added restriction: they enforce the source runtimes' own semantics, under which a variable is written only by its source-defined writers — linked variables by their session source, action outputs by their actions, mutable variables by authored steps — so extraction, chat text, and mock results can never be a source-defined writer of a verified fact.

Divergence discipline applies document-wide. Any place this plan deliberately deviates from source behaviour must be one of two things: (i) an enforcement of the source's own semantics, stated as such where it appears, as with the provenance tiers above; or (ii) an explicit, named entry in the Divergence Register (Section 0.5), each entry stating the source behaviour, the runtime behaviour, the reason, and whether it is on or off by default in Mirror Mode. An unregistered divergence is a defect.

### 0.2 What changed from v1 — summary

- **v2.1 amendments (2026-10-03, Joe's decisions J-1..J-5, Appendix 10):** J-1 reverses the v2.0 framing — the behavioural target is an exact mirror of Agent Script / legacy Agentforce / Einstein Bot behaviour as defined in Section 0.1, with trace parity against recorded source-runtime sessions as the primary verification oracle, funded in v1; J-2 is DECIDED as deferred-with-trigger for the Einstein engine, whose target when built is exact Einstein Bot behaviour; J-3 is DECIDED — human approval always, no autonomous FreezeAccount opt-in at any tier, permanently; J-4 is DECIDED — the content-store default is a thirty-day TTL, configurable downward; J-5 is DECIDED as modified — Class A confirmation is source-driven, with the threshold extracted at compile time from the source Agent Script / Salesforce data as authored by the agent's owner, and confirmation required as the source-silent fallback (Divergence Register, Section 0.5).
- The intercept contract is now one contract, stated identically in Sections 1, 3, and 8, and the worked example follows it.
- Raw user text is removed from the expression language entirely. Lexical matching lives only in Worker code.
- State is tiered by provenance. Money, authentication, risk, and identity facts used by gates can no longer come from the user, from extraction, or from a mock result.
- Money is stored as integer minor units and scores as integer basis points. No binary floating-point value polices a money threshold, a counter, or a score.
- Session start is a named procedure, SessionInit, outside the five-phase turn. No action executes without a logged, passing gate — including at session start.
- Refunds require verification before exposure and a recorded confirmation before execution. The worked example now takes the turns that sequence actually requires.
- The single inference pass is kept, but the call accounting is honest: one inference pass, one synthesis pass, and a bounded tool loop, with a hard per-turn cap.
- Verification is four layers, only one of which is predicate conformance. The dual-engine boolean-equality contract of v1 is retired.
- The audit ledger is split into an integrity-protected decision trace and an encrypted, expiring content store. One document holding configuration, terminal state, transcripts, and traces in plaintext is gone.
- Scope is sequenced: one ingestion format in the minimum viable product, a provider-abstracted model served by a hosted endpoint, and every additional subsystem gated on real demand.

### 0.3 Canonical decisions — one term, one value, everywhere

| Decision | Canonical in v2 |
|---|---|
| Runtime language | TypeScript, one codebase |
| Expression engine | One pinned CEL-JS implementation; version and enabled extensions recorded in the build manifest; the conformance suite runs that exact build |
| Reference model | Gemma 4 26B A4B, accessed only through the ReasoningProvider interface; exact resolved model identifier recorded per turn as `google/gemma-4-26b-a4b-it` |
| Catch-all subagent | `fallback-intake`, priority 999, unique literal-true rule, Class C actions only |
| Session start | `SessionInit` — a Worker procedure, not a turn |
| Initial topic | `welcome`, a defined system topic in the catalogue |
| Display-name variable | `display_name` (Tier 2, display and tone only) |
| Money | Integer minor units: `verified_order_total_cents`, `claimed_order_total_cents` |
| Risk score | Integer basis points: `risk_bps`, range 0 to 10000 |
| Confirmation flag | `refund_confirmed`, set only by the Worker confirmation path |
| Message counter | `message_counter`: count of user messages received, incremented in Phase 1 of every user turn, including intercept turns; terminal value equals the number of user turns |
| Tool and call budgets | `maxToolRounds` is 2; `maxLlmCallsPerTurn` is 5, a hard cap |
| Escalation | Orthogonal session state, exempt from action gating by invariant; never a subagent swap |
| Behavioural target | Exact mirror of Agent Script / legacy Agentforce (GenAi bundles) and, when built, Einstein Bot behaviour — exact as defined per layer in Section 0.1, proven by trace parity (Section 4) |
| Confirmation policy | Source-driven: extracted at compile time from the source Agent Script / Salesforce data as authored by the agent's owner (Section 5.5); source-silent fallback is confirmation required |
| Divergence control | Every deliberate deviation from source behaviour is a named entry in the Divergence Register (Section 0.5) with a Mirror Mode default |

### 0.4 Coverage of v1

| v1 section | v2 counterpart |
|---|---|
| Section 1, four layers | Section 1 — kept, plus the Template Registry as a first-class component |
| Section 2, ingestion and compilation | Section 2 — kept for Agent Script; GenAi adapter deferred with a demand trigger; Einstein Bot engine deferred as a separate track (DECIDED, J-2), with the reason stated in Section 2.0; when built, its target is exact Einstein Bot behaviour (J-1) |
| Section 3, five-phase turn | Section 3 — kept, with SessionInit replacing Turn 0 and a complete failure contract |
| Section 4, dual-engine parity harness | Section 4 — verification layers plus trace-parity diffing against recorded source-runtime sessions as the primary oracle, funded in v1 (J-1); the in-house interpreter is a trace-validated spec implementation, per Section 4.5 |
| YAML audit ledger example | Section 8 — corrected fixture, following the intercept contract of Sections 1 and 3 |

### 0.5 Divergence Register — every deliberate deviation, named

A deviation from source behaviour that is not in this register does not exist by design; if one is found, it is a defect. Entries marked as enforcing source semantics elsewhere in this document (for example the provenance tiers) are not divergences and do not appear here.

| ID | Behaviour | Source behaviour | Runtime behaviour | Reason | Default in Mirror Mode |
|---|---|---|---|---|---|
| D-1 | Keyword intercept extension | No global handoff word list exists in Agent Script, GenAi bundles, or Einstein Bots; escalation is reached through source-defined topics, flows, and controls | A Worker keyword detector (Section 2.6) can trigger the Intercept Procedure on matched handoff phrases | TuBot product extension for a fast human exit | **OFF** in Mirror Mode. With it off, Phase 1 mirrors source-defined handoff and escalation triggers only; the explicit in-channel control remains available as a channel feature |
| D-2 | Account freeze never executes autonomously (J-3) | A source agent may be authored to freeze an account automatically on a risk rule | The runtime never auto-freezes: a risk signal opens a human-reviewed fraud case, steps up authentication, and strips money actions; a human approves any freeze (Section 5.5) | Joe-decided safety override (J-3, Option A, permanent; no opt-in exists at any tier) | **ON** — this override applies even in Mirror Mode |
| D-3 | Source-silent Class A confirmation fallback (J-5) | The source says nothing about confirmation for the Class A action | Confirmation is required before execution, until the tenant sets an explicit threshold, which then replaces the fallback (Section 5.5) | Safe default where the mirror has nothing to mirror | **ON** unless the tenant sets an explicit threshold |
| D-4 | Subagent locking | Agent Script re-enters routing per message | The active subagent is locked except for the unlock paths of Section 3.5.5 | Deterministic arbitration and auditability of transitions | **ON** — trace-parity divergences in this area are expected, measured, and reported against this entry |
| D-5 | SessionInit procedure | Pre-message identity and risk checks live in the surrounding machinery — Omni-Channel flow, pre-chat surface, linked-variable sources — outside the agent | The Worker's SessionInit procedure (Section 3.2) models that surrounding machinery as one gated, logged procedure | Modelling choice: it represents the source's surrounding machinery, and makes no behaviour claim about the agent itself | **ON** |

---
# 1. System Architecture and Separation of Concerns

## 1.1 Non-negotiable invariants

1. The language model proposes; deterministic code disposes. The model never generates, parses, compiles, or evaluates CEL; never decides which actions exist for it; never commits state directly; and never writes a privileged variable.
2. CEL decides only over structured, canonically typed, provenance-tagged state. Raw user text is never a CEL input.
3. Every authorising decision is fail-closed or fail-stay, explicitly, per call site. CEL evaluation error is a first-class outcome, never silently treated as false.
4. No action executes on a stale gate. Authorisation is checked when actions are exposed in Phase 4 and re-checked immediately before dispatch in Phase 5.
5. No privileged fact is accepted from the party it privileges. Money, identity, authentication, and risk facts used by gates come only from verified channel assertions or action results.
6. Every conversational output has a named generator: a recorded model call, or a versioned template in the Template Registry. There is no third source.
7. Budgets are hard. Model calls, tool rounds, CEL cost, message size, and per-phase time all have caps; exceeding a cap produces a defined deterministic outcome.

## 1.2 The four layers, plus one first-class component

**Layer 1 — Deterministic Evaluation Layer, CEL.** Evaluates compiled boolean expressions over an immutable snapshot of conversation state. Sandboxed, side-effect-free, no network interfaces, no recursion, no access to the raw utterance, the dialogue history, or any binding not declared in Section 2.4. It is the only component that evaluates routing, interrupt, and gating predicates.

**Layer 2 — Stateful Orchestrator, the Worker.** TypeScript, one codebase, deployable to the existing TuBot Workers and container stack. The Worker alone owns: the session state document; per-session serialisation; phase execution and every failure contract in Section 3.8; prompt assembly under Section 1.7; the audit artifacts under Section 5.4; budget enforcement; and rate and abuse limits.

The session state document is a single versioned JSON document per session — state version, variable values with provenance metadata, active subagent and topic, turn epoch, escalation state, pending intents, and a bounded history window — stored in an external store, loaded per turn, and committed by compare-and-swap on the state version. No conversational state lives in process memory. Staging buffers are per-turn objects stored with the turn epoch as key. At most one turn is in flight per session; a message arriving mid-turn queues under the next epoch, and results from a superseded epoch are discarded uncommitted.

**Layer 3 — Constrained Reasoning Layer.** Accessed only through a ReasoningProvider interface with two operations: structured extraction and classification, and synthesis with tool selection. The model is configuration, not architecture. The v2 reference model is Gemma 4 26B A4B — a mixture-of-experts model with 25.2 billion total parameters and roughly 3.8 billion active per token, 256K context — recorded per turn by its exact provider identifier, `google/gemma-4-26b-a4b-it`, together with provider and prompt-template version. Its responsibilities are exactly two: the Phase 2 joint semantic inference pass, and Phase 5 synthesis and selection among already-gated tools. The model never supplies values of record for tool parameters bound to state variables; the Worker constructs those arguments from committed state. Self-reported model scores are diagnostics, never probabilities and never gates.

**Layer 4 — Simulation and Dispatch Layer, the Mock Action Dispatcher.** A metadata-driven registry mirroring imported action contracts. Each entry declares scheme, target, typed inputs with per-field instructions and source bindings, typed outputs with visibility, confirmation requirement, action class, a fault list, and a latency class. Schemes are `apex://`, `flow://`, `standardInvocableAction://`, `generatePromptResponse://`, and `external://`. There is no generic standard scheme and no transfer function; escalation is state, not an action result, per Section 3.3. At dispatch time the Dispatcher verifies membership in the current exposed set, re-evaluates the gating predicate against the latest committed state, verifies confirmation state for consequential actions, validates parameters strictly against the imported schema, and dispatches under the turn's idempotency key. Every result is provenance-typed: mock or real, with organisation and action version. Mocks can fail — fault injection is a normal registry capability, and a happy-path-only mock is a build warning. The shadow-variable rule is scoped to live deployments: a mock-provenance write into a live session's Tier 0 or Tier 1 state is structurally rejected, and in any mixed context mock results write only mock-prefixed shadow variables that no gating predicate may reference. In a simulated-mock deployment, by contrast, the mock dispatcher is the simulated system of record: its results write Tier variables as simulated values, every record carries mock provenance, gating operates on them within the simulation, and no simulated session or artifact can ever be promoted to live. Synthesis may never assert a mock outcome as a real-world fact.

**Template Registry, first-class, beside the Dispatcher.** Versioned deterministic responses, referenced by template identifier with typed slots, for every non-model turn outcome: intercept and handoff, security freeze, clarification, gate refusal, fraud escalation, and degraded or budget-exhausted fallback. Deterministic-only subagents declare synthesis by template rather than naming a model. Every template turn records its template identifier and slot values in the trace.

## 1.3 The intercept contract, stated once and used everywhere

**Intercept contract (canonical): An intercepted turn consists solely of Phase 1 plus the deterministic Intercept Procedure — state mutations taken only from the Intercept Transition Table, a Template Registry reply, and, for handoff, an Omni-Channel Route Work dispatch. Phases 2, 3, 4, and 5 are recorded as executed: false with reason intercepted on that turn, and the Intercept Procedure is not Phase 5 synthesis and does not reuse Phase 3 routing or Phase 4 gating.**

Two consequences follow. First, the human exit is ungateable: because the Intercept Procedure does not pass through Phase 4, no whitelist intersection, predicate error, or configuration mistake can remove it. Second, every state change on an intercept turn is auditable as intercept work, under the Intercept Procedure record — never disguised as routing or gating that did not run.

## 1.4 Tri-state evaluation and routing semantics

Every CEL evaluation returns a structured result, recorded in the trace: outcome true, false, or error, with rule identifier, snapshot version, error code where present, and duration. Error is never coerced to false.

| Call site | On error |
|---|---|
| Action gating, Phase 4 and pre-dispatch re-check | Action not exposed and not dispatched. Turn continues without it. Error logged, metric emitted. |
| Subagent routing, Phase 3 | Fail-stay: current active subagent kept; no fall-through to `fallback-intake`. Validated state-only commits still apply. |
| Security or freeze interrupt rule, Phase 1 | Fail-closed: treated as triggered; the Intercept Procedure runs. |
| Fraud or risk rule in any table | Treated as triggered for gating purposes: Class A actions stripped, human path offered. It never auto-executes a consequential action. |
| SessionInit condition | Action skipped, session flagged as degraded entry, audit event emitted. Class A actions stay gated until a clean re-evaluation. |

Routing tables carry explicit integer priorities. All rules are evaluated whenever routing runs; the winner is the lowest priority number among true results; every rule's result is written to the trace. There are no silent rules and no evaluation-order oracles. Routing runs at exactly two moments: SessionInit, and Phase 3 of a user turn in which staged state was committed. It does not run on intercept turns.

## 1.5 Provenance tiers, in brief

Every variable is declared in the agent manifest with canonical type, tier, allowed writers, permitted operations, and validation rules. Tier 0 covers authentication, risk, identity binding, and consent. Tier 1 covers verified system-of-record facts. Tier 2 covers user-supplied identifiers, display data, and Worker telemetry. Tier 3 covers conversational and claimed values. The full normative table, with per-variable writers and failure behaviour, is Section 5.1. A gating predicate for a Class A or Class B action may consume only Tier 0 and Tier 1 values for its critical operands; the compiler enforces this. The tiers enforce the source runtimes' own semantics — a variable is written only by its source-defined writers — per the divergence discipline of Section 0.1; they are not a TuBot-added restriction on source behaviour.

## 1.6 Atomicity, idempotency, and replay safety

Phase 3 state commit and an action-intent record are written in one transaction before any dispatch. A crash after dispatch but before synthesis replays synthesis, never the action. Every inbound message is deduplicated on channel message identifier or client idempotency key; a duplicate delivery returns the stored turn result without re-executing anything. Every action invocation carries an idempotency key derived from session, turn epoch, action, and a hash of the canonical arguments. State commits use optimistic concurrency on the state version; a version conflict aborts the commit under Section 3.8 and never merges silently.

## 1.7 Prompt assembly and the Trust Layer seam

Both model calls are assembled by the Worker from a fixed skeleton. Nothing is concatenated into the system role except the platform block and authored instructions, in that precedence order: platform above authored above data. All user, tool, and authored-content strings are placed in delimited, length-capped data blocks and treated as data, never instructions.

Phase 2 prompt blocks, in order: platform extractor and classifier block, versioned; authored subagent context, classification-relevant extract only; Worker-generated schema block with candidate topics and writable variables; a last-six-turns window of user and assistant text only, with tool payloads present only as projected result sets; the current utterance, delimited.

Phase 5 prompt blocks, in order: platform block with persona guardrails, the claim-grounding rule, and the reply-language rule taken from the latest Phase 2 language flag; authored instructions for the active subagent and topic, with platform defaults stated explicitly where a topic has none; a grounded-facts block rendering the state subset the topic declares plus shaped tool results, each field labelled with its source; the history window plus a Worker-generated rolling summary beyond it; gated tool definitions only.

Before either call, the Worker masks or tokenises detected personal data and every Tier 0 or Tier 1 value the call does not need, using tokens reversible only Worker-side, consistent with the customer posture in Section 5.6: personal data ephemeral in Worker memory, masked context to model and subprocessors, customer-chosen region, zero retention at the model host. Unmasking happens Worker-side after synthesis, only for values the user is authorised to see. The model host, region, and retention terms are named in deployment configuration and must match the customer-facing subprocessor posture.

Decoding defaults: Phase 2 runs at temperature 0 with thinking mode off, output constrained by the provider's schema or constrained-decoding mechanism, never by prompt request alone. Phase 5 runs at temperature 0.3 to 0.5, thinking off for tool selection, and optional for final synthesis only where the turn-type latency budget allows.

## 1.8 Audit artifacts, in brief

The single v1 ledger is replaced by two artifacts, specified fully in Section 5.4: a hash-chained, append-only decision trace that records derivations without holding Tier 0 or Tier 1 values or raw utterances, and an encrypted, expiring content store for transcripts. A YAML rendering of the decision trace may be exported as a view or test fixture; it is never the primary store.

## 1.9 Einstein Bot dialog stacks — interaction contract, engine deferred

Einstein Bots are a separate execution mode with their own intermediate representation dialect, not a flavour of the topic and subagent machine. Building that engine is deferred — DECIDED, J-2 (Appendix 10), Option A — under the demand trigger in Sections 2.0 and 6.5, and the IR-B design constraints in this section and Section 2 stay on the books until then. When the trigger fires and the engine is built, its behavioural target is exact Einstein Bot behaviour under Section 0.1 (J-1), verified by trace parity against recorded Einstein Bot sessions. Where a session ever carries a dialog stack, this contract applies: a frame holds dialog identifier, return position, local variables, and entry turn, as part of committed session state; navigation operations are distinct — call pushes, redirect replaces the top frame, transfer clears the stack and hands off, dialog end with a return position pops, dialog end without one is an underflow error handled by template and audit event; maximum depth is 16, and more than three visits to one dialog per session is a cycle error handled identically. While stack depth is above zero, Phase 3 topic pivots are suspended: classification is recorded as a deferred topic and applied only when the stack empties, unless the classified topic is interrupt-class. A mid-dialog utterance is first an answer to the waiting dialog step, not a fresh routing candidate.

---

# 2. Ingestion, Intermediate Representation, and Compilation

## 2.0 Scope: what v2 ingests, what it defers, and why

| Source format | v2 status | Rationale |
|---|---|---|
| Agent Script, `.agent` via AiAuthoringBundle | Primary and only minimum-viable-product ingestion path | The current authoring format, and the one matching the topic and subagent execution model of Section 3. Publishing compiles it server-side into BotVersion and planner definitions, so the `.agent` source is the authoritative artifact to ingest. |
| GenAi bundles: GenAiPlannerBundle, GenAiPlugin, GenAiFunction | Later phase — an adapter, not a second pipeline | An alternate encoding of the same Agentforce agents, not a different kind of agent. The adapter converts them into the same IR-A with a loss report. Work starts only on a demand trigger: at least two real customer bundles in hand that cannot be exported as `.agent`. |
| Einstein Bot XML: BotVersion with no linked planner bundle | Deferred — DECIDED (J-2, Option A): separate track, separate engine, built only on the trigger stated below | An imperative dialog runtime with a trained intent classifier. Supporting it means building a second execution engine, not a third parser. When built, its target is exact Einstein Bot behaviour (J-1). See Section 2.1.3. |

**J-2 trigger (DECIDED):** the Einstein engine is built only when at least two real customers present Einstein Bots with no Agentforce path. Until then no Einstein support is claimed and no Einstein build work is scheduled.

Two classification rules prevent the v1 category error:

1. File type does not classify the runtime. A BotVersion with a linked planner bundle is an Agentforce agent; without one it is an Einstein Bot. The ingester keys off the planner-bundle link, never off the XML file type alone — otherwise every published Agent Script agent is misclassified, because publishing materialises BotVersion.
2. No double-counting. If a GenAi bundle was generated from an `.agent` source, ingest the `.agent` source only. Ingesting both creates two divergent compiled artifacts for one runtime agent.

## 2.1 Source formats

### 2.1.1 Agent Script `.agent`

The parser — lexer and recursive-descent, grammar version pinned per Salesforce API version, built and tested against a corpus of at least five real or sample bundles — extracts into IR-A:

- The system block; configuration, including the default agent user whose permissions govern all runtime record access — the simulator models it, because whether an action can see a record is otherwise unanswerable; the language block; and the connections block holding Omni-Channel escalation configuration.
- Per subagent: classification description, stating when it applies; scope, stating what it will and will not do, kept as a distinct field because scope violations are a leading production failure mode and must be testable; and instructions as an ordered, mixed step stream — deterministic lines and natural-language lines interleaved and processed top to bottom. Order is program semantics; the intermediate representation preserves the sequence rather than splitting the world into an expression side-table and a description string.
- Before-reasoning and after-reasoning directive blocks per subagent: deterministic, running outside reasoning, every turn of that subagent. There is no on-enter hook in Agent Script and v2 does not invent one. Session-start behaviour is the Worker's SessionInit procedure in Section 3.2, and per-message routing re-enters through the start block, which runs on every user message.
- Typed variable declarations per Section 2.3, action contracts per Section 2.1.2, and available-when predicates compiled per Section 2.4.
- Action invocation bindings in all three forms, kept distinct: slot-filling, where the model extracts a parameter at invocation time; variable binding, where a parameter is bound to a declared variable; and literal. Turn-level Phase 2 extraction is an approximation of per-invocation slot-filling; the approximation is recorded in the loss report.
- Action output plumbing: output-to-variable bindings, output visibility flags, and per-input and per-output natural-language instructions — the text the model uses to decide when and how to call. That text is part of the contract, not decoration, and is therefore part of IR-A.

### 2.1.2 Action contracts and the GenAi adapter

An action contract declares: target scheme; typed inputs with requiredness and instructions; typed outputs with visibility; output bindings; confirmation requirement; action class — A for financial or state-changing, B for personal-data read, C for benign; and a fault list. Invocation target kinds are Apex, Flow, standard invocable actions, and prompt-template targets.

The later GenAi adapter maps plugin to subagent, function to action contract, and planner bundle to planner configuration, under three honesty rules. First, the planner is the ReAct engine configuration; there is no deterministic mapping from planner policies to routing logic in the source runtime itself — the mirror therefore routes planner natural-language instructions to the semantic layer, where their behaviour is verified by trace parity and Layer C agreement, and never to the CEL compiler. Second, the closest genuine analogue to CEL gating in that world, planner rule expressions that lock and unlock topics and actions, is the only planner material the adapter compiles to CEL. Third, version awareness is mandatory across the planner and bundle API generations; the adapter records the Salesforce API version per bundle and rejects unknown versions with a diagnostic rather than guessing. Dangling plugin-to-function references, duplicate function names across plugins, and version skew are compile diagnostics with source spans, never silently repaired.

### 2.1.3 Einstein Bot XML — deferred, and what must never be merged

This subsection exists only to prevent the v1 conflation from re-entering through a later decision to just add a parser. The control semantics below are distinct and must never be represented by one mechanism:

| Construct | Semantics | Who writes the reply | Returns |
|---|---|---|---|
| Agent Script transition to a subagent | Handoff: active target replaced | Target subagent | No |
| Agent Script reference to a subagent or topic | Delegation or supervision | Parent, after the target returns | Yes |
| Einstein call navigation | Push dialog frame, run, resume caller | Caller, after return | Yes |
| Einstein redirect navigation | Replace current dialog | Target dialog | No |
| Einstein transfer navigation | Clear stack, hand off | Human channel | No — terminal |

The Section 3 Worker implements the first two rows only. Einstein's trained intent model — utterances, confidence, disambiguation and out-of-domain system dialogs — and its wait-for-input semantics, under which a mid-question utterance is an answer rather than a new intent, have no IR-A equivalent. Any future Einstein track states those losses up front, per Section 2.5, before any build starts.

## 2.2 IR-A — definition

IR-A is versioned, content-hashed, and stamped with compiler version and Salesforce API version from day one; a ledger entry that cannot answer what code produced a trace is not an audit record.

| Node | Key fields |
|---|---|
| Agent | Identifier, system prompt, configuration including agent user and locales, connections, system messages — welcome and error are configured strings, not model synthesis |
| Subagent | Identifier, priority, entry condition as expression source, classification description, scope, ordered mixed instruction steps, before- and after-reasoning hooks, allowed actions |
| Topic | Identifier, semantic description, scope, instructions, accessible actions, per-action gating predicates as expression source |
| Variable | Name, kind — mutable, linked, or constant — canonical type, default, tier and writer set, permitted operations |
| Action | Identifier, target scheme, typed inputs and outputs with instructions and visibility, output bindings, confirmation requirement, action class, faults |
| Intercept rule, TuBot extension | Kind — keyword or expression — target, template identifier; see Section 2.6 |
| Template | Identifier, typed slots, deterministic response text |

Edges carry exactly the first two control semantics of the table in Section 2.1.3: transition and delegation. There is no call stack in IR-A. The intermediate representation deliberately contains no raw user text as a node or edge label, and no per-person routing constructs: subagents are jobs to be done, and a linter rejects person-named subagents and any entry condition that references a display-name variable.

## 2.3 Variable model

### 2.3.1 Kinds

- Mutable: read and write. Must declare a default; a missing default is a compile error. A mutable variable therefore always has a value.
- Linked: read-only, scalar only, sourced server-side from MessagingSession, MessagingEndUser, session, or context fields. A write to a linked variable anywhere — extraction schema, action output binding, Worker code path — is a compile error. A variable cannot be both linked and mutable.
- Constant: author-declared literal, immutable at runtime.

Because mutable variables always hold defaults, presence theatre is retired. An unset string is the empty string, an unset money amount is zero minor units paired with an empty identifier field, an unset boolean is false. Presence testing survives only for field access inside object-typed variables, where absence is real. System variables, such as the most recent utterance and the session identifier, are first-class inputs to the semantic layer and to Worker code — never operands in CEL.

### 2.3.2 Types: one number outside, exact representations inside

Agent Script has a single author-facing numeric type. v2 keeps that surface and defines the internal representation per variable at ingestion, recorded in IR-A:

| Declared use | Internal representation | Comparison form |
|---|---|---|
| Money and currency | Integer minor units, converted at ingestion with declared scale and half-even rounding, currency recorded per field | Integer comparison only |
| Decimal quantity with declared scale at most 4 | Scaled integer, value multiplied by ten to the declared scale | Integer comparison only |
| Counter, count, index | 64-bit integer | Direct |
| Score or percent, 0 to 100 | Integer basis points | Direct |
| Genuinely continuous quantity, justified per variable | Double-precision float | Direct; never mixed with money in one predicate |

Salesforce numbers are arbitrary-precision decimals; compiling a decimal threshold to a binary float is lossy at exactly the boundary the gate exists to police. Authored casts in expression source are therefore a compile error: canonical typing makes them unnecessary, and a needed cast indicates a staging bug.

### 2.3.3 Provenance tiers, at ingestion

Every variable declares a tier and a writer set, per Section 5.1. The compiler rejects a bundle that violates the writer rules. Undeclared variables default to Tier 3 and may not appear in gates for Class A or Class B actions. Tier 0 covers authentication, risk, identity binding, and consent, written only by manifest-declared verification or risk action results in real mode, or by Worker verification of a channel identity assertion. Tier 1 covers system-of-record facts, written only by action results. Tier 2 covers user-supplied identifiers and display data, extractable with format validation, conferring no authority until a Tier 1 lookup checks them. Tier 3 covers conversational and claimed values, usable in dialogue and never as the operand of a money or account gate. A user-claimed amount and a tool-verified amount are different variables with different names, permanently.

## 2.4 Deterministic compilation rules

### 2.4.1 Environment contract

Exactly one CEL environment exists. The variables map is the only state binding. No binding for raw user text exists — no message binding, no input binding, no utterance binding. One pinned CEL-JS implementation and version is recorded in the build manifest, with enabled extensions enumerated; the conformance suite in Section 4.1 runs that exact build. Permitted operations are presence testing, equality and ordering comparisons, boolean operators, size and string-prefix, string-suffix, and string-contains operations on bound variables, the restricted pattern operation of Section 2.4.4, and addition and subtraction on canonically typed numerics.

Build-time lint, all hard errors: undeclared identifier references; any reference to raw user text; any authored cast; more than one literal-true catch-all routing rule, a catch-all that is not the lowest priority in its table, or a catch-all holding any action above Class C; and a literal-true gating predicate for a Class A or Class B action, regardless of source parity.

### 2.4.2 Guard generation

Authors write the bare comparison; the compiler wraps it per the variable's declared kind and representation, presence test first where presence is genuinely in question. The canonical forms, used throughout Section 8, are:

```cel
variables.is_authenticated
variables.display_name == "paul"
variables.selected_order_number != ""
variables.message_counter >= 1
variables.verified_order_total_cents <= 50000
variables.risk_bps > 7500
```

The first form serves as a complete boolean predicate. The money form enforces a five-hundred-unit ceiling in minor units. The risk form enforces a threshold of seventy-five in basis points. For object fields, and only there, the compiler emits a presence test on the parent field before access. No other guard idiom is emitted. A present key in the state map always holds a value of the declared canonical type; the Worker enforces that invariant at staging, before CEL ever runs, so CEL defends against absence and value conditions — never against wrong types at runtime.

### 2.4.3 Evaluation results, routing, and error polarity

Every evaluation returns the tri-state result of Section 1.4, and the per-call-site error policies of Section 1.4 apply unchanged: fail-closed for action gating and for security and freeze interrupts, fail-stay for routing, and skip-and-flag for SessionInit conditions. Routing semantics are those of Section 1.4: explicit priorities, all rules evaluated, lowest priority among true results wins, every result traced, routing at SessionInit and in Phase 3 only.

### 2.4.4 Regex policy

Pattern matching appears only as format checks over bound string variables, never over raw user text. Translation preserves source matching semantics explicitly: a source full-match construct compiles to a pattern anchored at both ends; a source partial search compiles unanchored; the choice is recorded in IR-A. Patterns using backreferences, lookaround, possessive quantifiers, or any other construct outside the RE2 dialect are build-time errors. There is no native-extension escape hatch: a host function callable from an expression ends the sandbox claim, and a backtracking engine on untrusted input reintroduces the catastrophic-backtracking denial of service the RE2 rule exists to prevent. If a check genuinely needs such a pattern, it is implemented as a Worker pre-computation that writes a declared boolean variable which CEL then reads. Case-insensitive patterns are normalised per locale at ingestion and carry Unicode case-folding vectors in the Section 4 corpus.

### 2.4.5 Semantic boundary isolation, enforced

Natural-language routing material — classification descriptions, scope, planner instructions, topic prose — lives in IR-A orchestration fields and reaches only the semantic layer. Expression source contains boolean expressions over structured variables and explicit string operators on bound variables only. In v1 this rule was stated and then violated by its own worked example; in v2 it is enforced by the lint rules of Section 2.4.1.

## 2.5 Loss ledger

Every ingestion, including the `.agent` path, emits a loss report alongside the compiled bundle. Nothing gating-relevant is ever dropped silently: an unrepresentable construct that affects routing, gating, or action availability is a compile error; an approximated construct is a report entry with severity, signed off per agent.

| Construct | Treatment in v2 | Severity |
|---|---|---|
| Per-invocation slot-filling, re-attempted at call time against full history | Approximated by turn-level Phase 2 extraction plus Worker-built arguments from committed state | Medium — divergence on relative references unless the result-set mechanism of Section 3.4 is used |
| Interleaved deterministic and prompt steps where a deterministic result conditions a later prompt fragment | Order preserved in IR-A; conditional prompt inclusion evaluated by the Worker, not the model | Low to medium |
| Action output visibility nuances | Preserved as flags; synthesis grounding uses them; edge semantics approximated | Low |
| GenAi adapter: planner natural-language policies and per-field calling instructions | Routed to the semantic layer verbatim; no deterministic equivalent claimed | High — behaviour is model-dependent by design |
| GenAi adapter: bundles generated from `.agent` sources | Refused, with a direction to ingest the source instead | Not a loss — a refusal |
| Einstein Bots, when that track is built under the J-2 trigger: trained intent model, disambiguation, wait-for-input repair, dialog-local scoping | Model classification and Worker state, with exact Einstein Bot behaviour as the target (J-1): fidelity is measured by trace parity against recorded Einstein Bot sessions, and any residual divergence is a Divergence Register entry, stated before any build | High |
| Decimal conversion beyond a field's declared scale | Compile error — refuse rather than round silently | Not a loss — a refusal |

## 2.6 Corrected Salesforce plumbing

**Keyword handoff is a TuBot product feature, not a Salesforce construct.** No global handoff word list exists in Agent Script, GenAi bundles, or Einstein Bots; escalation there is reached through normal flow. v2 keeps a keyword detector only as a namespaced extension with: word-boundary matching on normalised text — Unicode normalisation, case folding, diacritic stripping, zero-width removal, never raw substring, so phrases merely containing a listed word do not fire it; per-locale lists for every language the tenant enables, with English and Spanish parity mandatory where both are enabled; an explicit in-channel control as the primary escalation path; logging of all matches in input order plus a closed-enum transfer reason, never raw user text written into Salesforce fields; per-session transfer rate limits; and standard routing priority, set by policy rather than by the triggering word. The detector's full behaviour, and its place in the layered escalation design, is specified in Sections 3.3 and 5.7. The detector is Divergence Register entry D-1: it is OFF by default in Mirror Mode, where Phase 1 mirrors source-defined handoff and escalation triggers only.

**Transfer is Route Work, not a function call.** Transfer is modelled as state: requested flag, target Omni-Channel flow, status drawn from queued, connected, failed for lack of an available agent, and failed for a routing error, plus the enum reason. It is dispatched through the agent's configured Omni-Channel flow with Route Work routing, and failed transfer is a first-class outcome the template layer must handle truthfully. A mock may return any of these outcomes; unconditional success is not a contract.

**Model identity is provider-abstracted.** Bundle configuration names a ReasoningProvider requirement class, not a model string. The resolved provider, exact model identifier, and prompt-template version are recorded per turn. Deterministic-only subagents record a null model identifier with template synthesis, not a pseudo-model string.

**The v1 hydration blob is deleted as an identity source.** Session state comes from linked MessagingSession and MessagingEndUser variables and from Tier 1 lookups keyed by the server-side-bound contact identifier, per Section 5.2. Data-platform grounding, where used, is retrieval into a prompt — not typed, CEL-visible session variables. Lifetime value is not session state and appears in no rule.

## 2.7 Versioning and author diagnostics

Compiled bundles are pinned per session at SessionInit; a compiler fix never mutates an in-flight session. Every bundle header carries bundle identifier, source hash, compiler version, IR version, CEL engine version, Salesforce API version, and compilation time. The artifact cache key is the combination of source hash, compiler version, and IR version, so any component change invalidates deterministically.

Every compile diagnostic carries error code, severity, source span in the original file, the original expression, the emitted expression where one exists, a message, and a suggested fix — because the author never wrote CEL, an unlocated failure is a dead end. A why surface over the decision trace, explaining why an action was gated out, a transition rejected, or a variable not committed, by walking the source map back to the author's own expression, is a pilot-grade deliverable in Section 6.

---

# 3. Execution Lifecycle — SessionInit and the Unified Five-Phase Turn

## 3.1 Snapshot semantics

Every phase depends on these definitions and no others. The committed state at the start of a user turn is the base snapshot for that turn, identified by its state version. The candidate snapshot is built in Phase 3 from the base snapshot plus validated staged operations; Phase 3 routing evaluates against the candidate snapshot and only the candidate snapshot. Phase 4 gating evaluates against the committed successor state. The pre-dispatch re-check in Phase 5 evaluates against the latest committed state at dispatch time. Every evaluation result records the snapshot version it was evaluated against. No phase evaluates against a mixture of snapshots.

Worker-internal mutations occur at exactly two defined places: the message counter increment in Phase 1, and end-of-turn bookkeeping at commit. One further Worker-owned write is defined inside Phase 3 and nowhere else: the confirmation-flag write of Section 3.5.1, which is a per-variable commit with writer recorded as the Worker confirmation path, not a general internal mutation. In particular, no counter or routing input is mutated inside the phase that evaluates rules depending on it. By the time Phase 3 runs, the counter is already in the base snapshot and staged values are already in the candidate snapshot.

A turn is identified by session and turn epoch. Session start is not a turn and produces no user-facing output.

## 3.2 SessionInit — deterministic, no model calls

SessionInit runs when the channel creates the session, before the first user message. It is a procedure modelling the surrounding channel machinery (Divergence Register entry D-5) — in a real organisation, a pre-chat risk or identity check lives in the Omni-Channel flow, a pre-chat surface, or a linked-variable source, outside the agent. Per-topic deterministic directives in Agent Script run every turn of the topic; where an ingested agent declares them, they execute as Worker deterministic steps immediately before Phase 2 and immediately after Phase 5, compiled like any other predicate or action step, and recorded in the trace.

1. Bind linked variables server-side from the authenticated channel identity, per Section 5.2. Nothing is accepted from a client-supplied hydration payload.
2. Snapshot the genesis state — all mutable defaults plus linked bindings — into the genesis ledger record, together with configuration hash, bundle hash, and compiler version. Every later evaluation is checkable against the snapshot it ran on.
3. Run declared session-init actions under full gating discipline: each has a declared condition, evaluated and logged before dispatch; dispatch is idempotent and provenance-typed; results are the sole source of any values they write, in one record joining condition, dispatch, result, and written values; and the mock-provenance scoping rule of Section 1.2 applies: in a live deployment a Tier 0 write from a mock result is structurally rejected, while in a simulated-mock deployment the init results write Tier 0 variables as simulated values under mock provenance. An action executed without a gating evaluation is impossible in v2. Init actions are the only legitimate writers of Tier 0 variables at session start — for example, an identity-verification action returning the authentication flag — subject to the real-mode rule for Tier 0 writers in Section 5.1.
4. Run routing over the post-init state, with every rule's result logged. Evaluating routing before init actions commit is a fail-open defect, not an ordering choice.
5. Commit the genesis record. The initial topic is the declared system topic `welcome`, which must exist in the topic catalogue or SessionInit fails with an author-facing configuration diagnostic. The configured welcome message, if any, is a channel and system-message artifact, not a model synthesis.

Failure contract: a runtime hydration or init-action failure follows the SessionInit row of Section 1.4 and flags degraded entry; a configuration failure — missing topic, undeclared variable, tier violation — prevents session start and is reported as a diagnostic with source span, never as a silently degraded session.

## 3.3 Phase 1 — Deterministic Intercept, and the Intercept Procedure

Phase 1 runs on every user turn, before any model call.

Steps, in order:

1. Deduplicate the inbound message first, per Section 1.6: a duplicate delivery returns the stored result and does not increment any counter. Then increment `message_counter` — semantics: count of user messages received — and commit it immediately, independently of turn outcome, and stamp the turn epoch. Ordinary, tool, and intercept turns all count.
2. Run the normalised keyword match in Worker code, never in CEL: the utterance is normalised once and matched against the tenant's per-locale handoff phrase lists using word-boundary token matching. All matches are recorded in input order. List changes are security-reviewed configuration changes. The keyword detector is one layer of the escalation detector of Section 5.7, alongside the explicit in-channel control, which is the primary path, and a Phase 2 escalation request flag, which the Worker may honour in a non-intercepted turn but which can never cancel a Phase 1 intercept.
3. Evaluate CEL interrupt rules — security freeze and other manifest-declared global interrupts — over the base snapshot under Section 1.4. Error on a freeze-class rule is treated as triggered.
4. If intercepted, run the Intercept Procedure and end the turn.

**Intercept contract (canonical): An intercepted turn consists solely of Phase 1 plus the deterministic Intercept Procedure — state mutations taken only from the Intercept Transition Table, a Template Registry reply, and, for handoff, an Omni-Channel Route Work dispatch. Phases 2, 3, 4, and 5 are recorded as executed: false with reason intercepted on that turn, and the Intercept Procedure is not Phase 5 synthesis and does not reuse Phase 3 routing or Phase 4 gating.**

The Intercept Transition Table is explicit configuration mapping each intercept kind — handoff, freeze, policy stop — to its state mutations, template identifier, transfer target where applicable, and closed-enum reason. Raw matched text is never written to state or to Salesforce fields. The Intercept Procedure applies only the mapped mutations, dispatches at most one mapped dispatch under its idempotency key, renders the mapped template, commits, and ends the turn. Escalation state set by the procedure is orthogonal: it does not change the active subagent, authentication state, or any action ceiling, and after escalation is requested, other actions are gated off for the session until escalation resolves. Transfer enters the queue at standard priority, is rate-limited per user and session — default three per hour, with further requests holding the existing queue position rather than re-enqueueing — and failed is a first-class outcome rendered by its own template. The transfer payload sent onward is a redacted summary, not raw state.

## 3.4 Phase 2 — Joint Semantic Inference, single pass

Skipped when Phase 1 intercepted, and skipped for deterministic-only subagents, which make zero model calls.

Input, assembled per Section 1.7: the raw utterance, delimited and masked per allowlist; the active subagent and topic; the candidate topic catalogue; and the writable-variable schema.

The candidate catalogue contains the active subagent's topics, plus a Worker shortlist of cross-subagent topics — so a pivot the active subagent cannot serve is predictable and Phase 3 can arbitrate it — plus two always-present pseudo-topics: one meaning no listed topic fits, and one meaning two or more fit equally. The model is never forced to pick a real topic for gibberish, out-of-scope, or unsupported input.

The writable-variable schema lists all writable variables, not only unassigned ones — the v1 restriction that made its own name-correction example impossible. Each entry is annotated with name, canonical type, current value, current source, permitted operations among fill, overwrite, clear, and append, an optional format pattern, and a source policy. Variables whose source policy is tool-only — every Tier 0 and Tier 1 variable — appear as read-only context or are omitted; the model has no sanctioned field through which to set them.

Output, enforced by constrained decoding against a fixed schema: ranked topic candidates, one to three entries, each with a diagnostic self-score; secondary intents — additional topics clearly present in the same utterance; slot operations, each carrying variable, operation, value where applicable, a verbatim evidence substring of the utterance supporting the operation, and optionally a reference resolving a phrase such as the second one against a projected result set; and flags covering clarification need and its target, the detected language as a language tag, an affirmation indicator for a pending confirmation, and an escalation request indicator.

Worker post-processing is deterministic and precedes staging. Every evidence string is verified as a substring of the utterance; unverifiable operations are dropped and logged, and operations carrying a result reference are verified against that result set instead. Each value is normalised and validated against its declared canonical type, pattern, enumeration, and range by the single Worker normaliser. An extracted number must appear, in some normalisation, in the utterance or a referenced result: an extraction may never add precision to a value, and an extraction that does so is a validation failure producing a clarification path, not a commit. Failures never coerce silently and never drop silently. Any operation targeting a Tier 0, Tier 1, or tool-only variable is dropped and logged as a policy event; a repeated pattern is a security metric.

Confidence policy: the self-score is logged under that name as an uncalibrated diagnostic, and no behaviour is conditioned on its absolute value. Behaviour is conditioned only on defined, measurable signals: a margin between the top two candidates below 0.15 is treated as ambiguous; a dropped or failed operation on a topic-critical variable forces the clarification path; a no-fit or ambiguous output forces the clarification or fallback path. Calibration, topic accuracy, and slot quality are measured offline on the labelled eval set of Section 4.3, per model and prompt version, as shipping gates — not runtime gates.

Failure contract: malformed or schema-invalid output earns one bounded repair retry, the same call with the machine-readable validation error appended. A second failure produces a degraded turn: active topic kept, no slot operations committed, deterministic clarification template sent, and the degradation logged. Provider timeout, rate limit, or server error earns one retry with backoff on the same call and then the same degraded path; a rate-limit response ends model work for the turn, and there is no mid-turn cross-provider failover.

## 3.5 Phase 3 — Per-Variable Staging, Transitions, and Invariants

Fixed intra-phase order; no step may be reordered.

### 3.5.1 Step 1 — Per-variable commit protocol

For each staged slot operation independently, never as a per-turn bloc: is the variable in the active topic's extraction allowlist; does it pass the tier check of Section 5.1; is the requested operation permitted for this variable, with overwrites of identity-adjacent fields following their declared free-or-confirm policy — a confirm-policy overwrite is held and proposed to the user, not committed; and does it re-verify against type, pattern, enumeration, and range. A failure rejects that variable only, logs a redacted validation event, and the turn proceeds with the remaining operations. Rejected means dropped; there is no fallback reconciliation of rejected values. This replaces the v1 bloc commit, under which one benign transition committed every staged value, privileged or not.

The confirmation-flag write belongs to this step: when Phase 2 flags an affirmation and a live pending confirmation exists whose presented parameters are unchanged, the Worker — never the model — writes the confirmation flag as a per-variable commit with writer recorded as the Worker confirmation path. Any material parameter change invalidates a confirmation automatically, and one confirmation authorises exactly one execution, after which the Worker consumes it at commit.

### 3.5.2 Step 2 — Build the candidate snapshot

The candidate snapshot is the base snapshot plus the surviving staged operations and any confirmation-flag write from Step 1. It receives a snapshot version identifier used by every evaluation result in Step 3.

### 3.5.3 Step 3 — Routing and topic arbitration

If the top topic candidate belongs to another subagent, or the active subagent's exit or transition conditions are in play, run the routing table over the candidate snapshot and record all results. The target moves only when the winning rule's outcome is true. On error in the winning path, fail-stay applies: targets do not move and the catch-all is not entered, but validated state-only commits from Step 1 still apply — a name correction is never held hostage to a routing failure. Within the active subagent, the top candidate becomes the active topic when it is in the catalogue and no subagent move occurred; a candidate failing its declared transition condition leaves the current topic in place, with staged operations for the current topic still committed per Step 1. On success, commit the candidate snapshot as the successor state, atomically with any target moves, by compare-and-swap.

### 3.5.4 Ambiguity, multi-intent, and pending state

An ambiguous outcome — the ambiguous pseudo-topic, a margin below 0.15, a clarification flag, or a failed topic-critical slot — produces a clarification turn: no target move, no commit of the ambiguous turn's operations, though unambiguous independently validated operations for the current topic may still commit per Step 1, and synthesis is replaced by the deterministic clarification template naming the candidate intents in plain language. The system never guesses a topic.

Non-empty secondary intents are handled explicitly: the primary intent completes this turn; secondary intents and their validated staged operations are recorded in a per-topic pending store bounded at three entries with lifetime equal to the session; and synthesis must acknowledge the pending intent, or the Worker opens the next turn with it. Mid-dialog sessions follow the suspension rule of Section 1.9: classification is recorded as a deferred topic instead of being arbitrated while the dialog stack is non-empty.

### 3.5.5 Subagent locking, with its complete list of exceptions

The active subagent remains locked and does not drop back to the catch-all or any default unless: a routing evaluation under Step 3 returns a true winner; a declared exit condition evaluates true; a fraud or risk error policy strips actions under Section 1.4, which is not a subagent change; or escalation state is set by the Intercept Procedure, which is also not a subagent change. There are no other unlock paths, and every unlock is represented by evaluation results or an intercept record in the trace. Routing is evaluated per Section 1.4 at its two defined moments; movement is locked, evaluation is continuous at those moments. This locking rule is Divergence Register entry D-4: a named divergence from per-message re-entry in Agent Script, against which trace-parity results in this area are measured and reported, never hidden.

## 3.6 Phase 4 — Hierarchical Action Gating

The computation keeps the v1 formula and completes its semantics. The effective candidate set is the intersection of the active subagent's allowed actions and the active topic's accessible actions. The exposed set is those candidates whose gating predicate, evaluated over the committed successor state, returns true. Every candidate — exposed, gated out, and excluded by intersection — gets a record: for intersection exclusions, the excluding layer; for predicate evaluations, the full evaluation result. Error means not exposed. Confirmation state and action-class assurance are evaluated here as deterministic Worker checks alongside the predicate; an unconfirmed Class A action is not exposed even if its predicate is true. Whether confirmation is required at all for a given Class A action and amount is not decided here or by any tenant knob: it is the source-driven confirmation policy compiled into the bundle per Section 5.5. The exposed set, with Worker-constructed argument bindings, is the only tool list Phase 5 may see. Stripped actions are absent, not flagged and present.

### 3.6.1 Call budget, normative

Single-pass describes Phase 2 only. The honest per-turn accounting is:

| Turn type | Phase 2 | Synthesis and tool selection | Tool rounds | Repair calls | Maximum model calls per turn |
|---|---|---|---|---|---|
| Intercepted | 0 | 0, template | 0 | 0 | 0 |
| SessionInit | 0 | 0 | 0 | 0 | 0 |
| Deterministic-only subagent | 0 | 0, template | 0 | 0 | 0 |
| Clarification or degraded | At most 1 | 0, template | 0 | At most 1, Phase 2 repair | 2 |
| No-tool turn | 1 | 1 | 0 | At most 1 total | 3 |
| Tool turn | 1 | 1 per round plus final synthesis | At most 2 | At most 1 total | 5, hard cap |

The hard cap of five model calls and the limit of two tool rounds are enforced by the Worker; a tool loop additionally breaks on a repeated action-and-arguments pair. A Class A action permits at most one tool round containing it per turn. On cap exhaustion the Worker ends the turn with the deterministic budget template and logs the exhaustion event. Per-phase and per-turn latency and token usage are recorded in the trace; a turn-type latency budget is a deployment configuration value. The approved description of this design is: one semantic inference pass, one synthesis pass, and a bounded tool loop of at most two rounds.

## 3.7 Phase 5 — Action Execution and Dialogue Synthesis

Skipped for intercepted, clarification, degraded, and deterministic-only turns, which render by template instead.

The bounded tool loop runs at most the rounds allowed by Section 3.6.1. In each round: the model selects an exposed action or elects to reply, which exits the loop; the Worker validates the selection and constructs arguments — for any parameter bound to a state variable, from committed state, with the model supplying values only for parameters the action contract explicitly declares model-supplied; the Dispatcher re-verifies membership in this turn's exposed set and re-evaluates the gating predicate against the latest committed state, and either failure means no dispatch, removal of the action from this turn's set, and continuation or exit to synthesis; dispatch proceeds under the idempotency key; declared output bindings are applied through the per-variable writer policy, at tool provenance, or to mock shadow variables in mock mode; and gating is recomputed over the new committed state before any next round, so an action whose predicate no longer holds is not offered again this turn.

A tool result is shaped by the Worker before synthesis: projected to the fields the topic declares, truncated to budget, and, where a result set has exactly one item and the design declares it, deterministically written to derived state, with ordinal projections retained for cross-turn reference resolution. The model never does data-wrangling that code can do.

Failure contract for the loop: a selection outside the exposed set is rejected before execution, earns one repair call restating the exposed set and naming the violation, and a second offence ends the turn with a reply without tools and a gating-violation log event. Argument validation failure on a state-bound parameter is cured by Worker substitution with no model call; on a model-supplied parameter it earns one repair call, after which the action is dropped for this turn. A fault, error, empty, or not-found action result constrains synthesis to the Worker-side per-action user-safe message mapping; the model may not invent a result, a status, or a reference identifier. Provider failure mid-loop follows the Section 3.4 retry rule and then the deterministic fallback template.

Synthesis is free generation over grounded facts only: the prompt restricts factual claims to committed state, shaped tool results, and topic instructions. Before any reply is sent, a deterministic Worker post-check verifies that every currency amount, date, and identifier in the reply appears in state or this turn's tool results — monetary amounts and reference identifiers are in any case rendered by the Worker from the result payload, not free-generated; that the reply asserts no action outcome that did not occur this turn, and asserts no mock outcome as a real fact; that it contains no Tier 0 or Tier 1 value not authorised for this user; and that it follows the reply-language rule. A failed check triggers one regeneration with the offending span named; a second failure sends the template reply. Only after the post-check does the Worker unmask authorised values.

Commit, at end of turn, atomically: all state mutations with provenance metadata, target moves, escalation and pending-intent updates, confirmation consumption, counters and bookkeeping, and the complete phase trace. If any part of the commit fails, the turn's state changes do not partially apply; already-dispatched actions are governed by their intent records and are never re-dispatched.

## 3.8 Per-phase failure and fallback contract, summary

| Phase | Failure | Defined outcome |
|---|---|---|
| SessionInit | Hydration or runtime error | Degraded entry per Section 1.4; money actions stay gated |
| SessionInit | Configuration error | No session; author diagnostic with source span |
| Phase 1 | Detector failure | Turn proceeds; escalation remains available by the in-channel control and the Phase 2 flag; failure logged and alerted — the safety path's failure is never silent |
| Phase 1 | Freeze-rule error | Treated as triggered; Intercept Procedure runs |
| Phase 2 | Invalid output or provider error | One repair retry, then a degraded clarification turn; never a guessed topic |
| Phase 3 | Evaluation error | Fail-stay; state-only commits apply |
| Phase 3 | State-version conflict | Turn aborted with template; staged operations discarded; no partial commit |
| Phase 4 | Predicate error | That action is not exposed; turn continues |
| Phase 5 | Tool, gate, or provider failure | Section 3.7 contract; budget exhaustion ends in template with the exhaustion event logged |
| Commit | Store failure | No partial state; dispatched actions stand on intent records; user receives the template failure notice; turn replayable from the dedup record without re-execution |

## 3.9 Corrected worked flow — narrative for the fixture in Section 8

SessionInit binds the contact identifier server-side, runs two gated init actions — identity verification, which sets authentication, display name, and customer tier, and a risk check, which sets the risk score in basis points — and only then routes over post-init state to the service subagent. In the first user turn, a greeting carrying a name correction is handled as a multi-intent utterance: identity correction primary, smalltalk secondary; the display-name overwrite commits per-variable after evidence verification; routing is re-evaluated in full and does not move, because a display name changes no action ceiling. In the second user turn, a return request stages an order number and a claimed amount of exactly what the user said, in minor units; gating exposes only the order lookup, whose result writes the verified total and the ownership flag; re-gating still blocks the refund for lack of confirmation — confirmation is source-mandated here, because the verified total of $189.00 exceeds the source-defined confirmation threshold of $100.00 (10000 cents) recorded in the fixture's confirmation policy (Sections 5.5 and 8) — so the Worker presents exact parameters and asks. In the third user turn, the affirmation is validated by the Worker confirmation path, the gate and the pre-dispatch re-check pass on verified state, and the refund executes once, to the original payment method, under its idempotency key, with the confirmation consumed. In the fourth user turn, a handoff phrase is intercepted and handled entirely by Phase 1 plus the Intercept Procedure of Sections 1.3 and 3.3. The full trace is Section 8.

---

# 4. Verification — Trace Parity, Conformance, Golden Replay, Model Drift Eval, Action Contracts

## 4.0 The claim, stated precisely, and what is retired

The claim of this plan is the mirror target of Section 0.1 (J-1): exact behaviour, defined per layer. The primary oracle for that claim is **trace parity against recorded real source-runtime sessions** — Agentforce org test runs for Agent Script and legacy Agentforce agents, and Einstein Bot sessions for the Einstein engine when it is built under the J-2 trigger. Trace-parity work is funded in v1 (Section 6); it is not a later, demand-gated extra. The v1 harness's mistake was different in kind: it evaluated every predicate through a legacy abstract-syntax-tree interpreter and the compiled CEL runtime and treated identical booleans as parity, with no recorded source behaviour anywhere in the loop. That boolean-equality contract, standing alone, is retired; the interpreter itself is reinstated in its proper role in Section 4.5.

The ground-truth hierarchy is fixed and applies to every layer below: **recorded source-runtime traces rank first, documented Salesforce semantics second, and the in-house interpreter third.** Where sources conflict, the higher source wins and the conflict is recorded. Per layer: Layer A checks compiled expressions against hand-authored golden predicates sourced from documented semantics and recorded traces; Layer B replays golden conversations under a stubbed model and stubbed actions, deterministically, in continuous integration; Layer B2 diffs runtime traces against recorded source-runtime sessions — zero unexplained divergence is permitted at the deterministic layer, and semantic-layer agreement must meet the Layer C thresholds; Layer C measures the reasoning provider against a labelled utterance corpus; Layer D tests action contracts, including faults. A divergence found by any layer is either fixed or entered in the Divergence Register (Section 0.5); it is never silently accepted.

## 4.1 Layer A — CEL conformance tests

Golden predicates form a checked-in corpus hand-authored from the source constructs the compiler actually emits — comparisons, boolean operators, string equality and containment, and the one anchored pattern form — each with a citation of the documented Salesforce semantics it encodes, or an explicit unvalidated label where neither documentation nor a recorded trace yet covers it (Section 4.5). Outcomes are three-valued: true, false, and error, plus error-code class. A vector that errors where the golden expects false, or the reverse, fails: error polarity is part of the contract, not an implementation detail.

Vector classes cover per-variable boundaries — absent object field, zero, negative, extreme values, empty, whitespace-only, and Unicode-case strings, including the dotted and dotless I, sharp S, and sigma case-fold pairs for every case-insensitive pattern, date and timezone edges, and empty and populated lists and objects — plus cross-variable pairs for every pair of variables co-occurring in one predicate, because the decisive defect classes are combinatorial rather than single-variable, plus decimal-boundary vectors expressed in the internal representations, such as one minor unit either side of a ceiling. Accumulation errors of the binary-float kind are impossible by construction in scaled-integer form, and the corpus proves the construction, not only the comparison. The engine under test is the pinned production build of Section 2.4.1, including its exact extension set. Vectors are sampled and property-generated under a hard budget: the suite runs in continuous integration in under sixty seconds. A harness too slow to run becomes a harness that is disabled; the budget is part of the specification.

## 4.2 Layer B — Golden conversation replay tests

Fixtures are separated from execution records. A fixture is: bundle hash, genesis seed state, per-turn user inputs, stubbed provider responses, and stubbed action responses, including fault responses. An execution record — the decision trace — is what a run produced. The v1 example mixed inputs, model outputs, and outcomes into one narrative document and so could never be replayed; v2 fixtures can.

Assertions per turn cover active subagent, active topic, action sequence with identifiers, order, and Worker-built arguments, state diff, model calls this turn, and the named generator of the reply. Continuous-integration gates run only with stubbed provider and dispatcher and must pass identically on repeat runs; live-model runs are Layer C evals, never integration gates.

Every produced trace is machine-validated against the lifecycle schema: a gating evaluation precedes every action invocation, SessionInit included; all routing rules are logged on every routing run; the message counter increments exactly once per user turn and its terminal value equals the number of user turns; no expression string in the trace references raw user text; every conversational output names its generator; and on an intercept turn, Phases 2 through 5 are recorded not executed and the turn's mutations and dispatch appear only under the Intercept Procedure record. The corrected fixture in Section 8 is fixture number one for this validator.

The minimum golden set is: greeting plus identity correction; verified refund with confirmation, which is the Section 8 fixture; refund refused because the verified total exceeds the ceiling; refund refused for lack of confirmation — source-policy-driven: that fixture's source-defined confirmation policy requires confirmation at that amount (Section 5.5); order lookup for an order owned by someone else; intercept escalation, including a failed-transfer variant; and a fraud-threshold session on a template-only subagent with zero model calls. The build-plan fixtures of Section 6.1 extend this set for the minimum viable product.

## 4.2.1 Layer B2 — Trace-parity diffing against recorded source-runtime sessions

Layer B2 is the primary oracle for the mirror target (J-1) and is funded v1 scope (Sections 6.1 and 6.5). Obtaining recorded sessions is a v1 work item, not a gate: Agentforce org test runs are recorded for every pilot agent, and Einstein Bot sessions are recorded when the Einstein engine is built. Each recorded session is stored with its bundle or bot version, channel, and Salesforce API version, and replayed through this runtime with the same inputs.

Diffing is per turn and per layer. At the deterministic layer — routing decisions, gating outcomes, state transitions, action sequences — the diff must be exact: every differing decision is an unexplained divergence until it is traced to a compiler or Worker defect and fixed, or entered in the Divergence Register (Section 0.5) with its Mirror Mode default. At the semantic layer — topic classification, slot extraction, synthesis wording — the diff is scored by the Layer C agreement measures against the recorded source behaviour, because the source runtime is itself model-driven and non-deterministic (Section 0.1); falling below threshold is a shipping block for that agent, not a defect verdict on a single turn. Layer B2 results are reported per bundle version in the pilot record, and the in-house interpreter of Section 4.5 is validated against the same recordings.

## 4.3 Layer C — Model drift eval set

Model or prompt changes can shift classification and extraction behaviour arbitrarily while every CEL test stays green, so the model has its own harness. The corpus holds at least three hundred labelled utterances per agent, with mandated subsets: corrections of already-filled variables, multi-intent utterances, negations and retractions, out-of-scope requests, and English–Spanish code-switching. Metrics are topic top-one accuracy, slot-operation quality, and the evidence-verification rate, reported per model and prompt-template version, against thresholds agreed before tuning; a version that misses its threshold does not ship. The model's self-reported score is logged as a diagnostic only and is never gated on; routing risk derives from measurable signals per Section 3.4. The eval report publishes the empirical calibration of the self-score so the number means something measured. Model identifier, provider, and prompt-template version are recorded per turn, and any provider-side model change is a version change requiring a re-run of this layer.

## 4.4 Layer D — Action-contract tests

Mock registry entries are generated from imported action schemas rather than hand-invented payloads, and carry a fault contract: Flow fault, Apex exception, empty or absent outputs, timeout, and, for transfer, each failed status. Contract tests assert the user-visible behaviour on each fault: grounded error wording, no asserted success, and no state commit from a failed action's outputs. Naming is part of the contract: an action catalogued as a refund may not dispatch to a store-credit flow; action identifier, target, and user-facing description must agree.

## 4.5 The in-house interpreter — spec implementation, validated against recorded traces

The in-house (legacy) interpreter is reinstated as a spec implementation: a direct, unoptimised implementation of the documented source semantics, used to generate expected outcomes for Layers A and B and as a debugging aid. It sits third in the ground-truth hierarchy of Section 4.0 — below recorded source-runtime traces and below documented Salesforce semantics — and it earns its authority by validation, not by assertion: the interpreter is run against the recorded sessions of Layer B2, area by area. In an area where the interpreter agrees with recorded traces, its agreements are evidence about source behaviour and are no longer dismissed as mere self-consistency. In an area with no recorded-trace coverage, its outputs are labelled unvalidated in every report, and any claim resting on them is labelled the same way. Where the interpreter and a recorded trace disagree, the trace wins, the interpreter is fixed, and the disagreement is recorded in the pilot record.

---

# 5. Security and Trust Specification

This section is normative. Nothing in it weakens the stated customer posture: personal data ephemeral in Worker memory; Trust Layer masking before model or subprocessor inference; controls aligned with the SOC 2 Trust Services Criteria by internal assessment, not certification; breach notification within seventy-two hours; a public status page; a Salesforce integration user that is read-only and execute-only and revocable; customer-chosen data region; purge on demand; and subprocessors receiving masked context with zero retention.

## 5.1 Privileged-variable policy

Every state variable is declared in the bundle manifest with a tier. The compiler rejects any bundle whose extraction schema, expressions, or action configuration violates the writer rules. Undeclared variables default to Tier 3 and may never appear in a gating predicate for a Class A or Class B action.

| Variable | Tier | Allowed writers, only | Model-extractable | User-assertable | Validation and provenance required | On invalid or missing |
|---|---|---|---|---|---|---|
| Authentication flag, with method, time, and subject recorded alongside | 0 — Auth | Verified-auth action return; Worker verification of a channel verified-user assertion | No | No | Set only from a verified identity assertion checked by Worker code; expires with the session, and sensitive actions require freshness within fifteen minutes | Fail-closed: treated as false; predicates must not open on error |
| Risk score, stored as basis points | 0 — Risk | Risk-engine action return in real mode only; risk-service webhook | No | No | Carries source action, evaluation time, and subject bound to the authenticated subject; stale after fifteen minutes or any authentication change, and then void; mock results write only a mock shadow variable unusable by gating | Missing or stale: sensitive actions blocked; fraud automation may only escalate to humans |
| Contact identifier and authenticated subject | 0 — Identity binding | Worker, derived server-side from authenticated channel identity | No | No | Never accepted from a client payload, an utterance, or a bundle default; bound at session creation; change requires a new session | Session rejected |
| Consent and opt-out flags | 0 | Channel platform events and Worker | No | Platform event only | Overrides all routing: if set, no outbound messaging regardless of any predicate; checked before Phase 1 every turn | If unknown for a regulated channel, default to no-send |
| Customer tier, lifetime value, and customer-platform fields | 1 — CRM facts | Server-side CRM lookup keyed by the bound contact identifier, through the read-only integration user | No | No | Fetched, never supplied by the client; cached with a time limit; labelled with CRM source in state | Treated as absent; may inform tone, never authorisation alone |
| Verified order total, in minor units, for refund decisions | 1 — Financial fact | Order-lookup action return for a specific selected order number | No, not for gating; an extracted claimed amount is stored separately as a Tier 3 claimed variable, for conversation only | Only as a claimed variable | Refund gating references the looked-up total and order ownership against the authenticated subject; the refund executes against the order record, never a stated amount; destination is the original payment method only | No lookup or ownership mismatch: action not exposed; human path offered |
| Escalation state | 1 | Phase 1 detector, explicit in-channel control, policy rules | No; the model may request escalation through a flag the Worker validates | Request only | Entering escalation changes neither authentication tier nor action ceiling; the transfer payload is a redacted summary, not raw state | Not applicable |
| Selected order number | 2 — User-supplied identifier | Model extraction or user input | Yes | Yes | Format-validated; confers no authority until ownership-checked by a lookup action | Invalid format: clarification; failed ownership: generic response with no existence oracle |
| Display name | 2 | Model extraction or CRM | Yes | Yes | Length- and character-sanitised; stored as data and delimited wherever interpolated; may not select privilege-bearing subagents — identity-based routing changes tone and content only, never the action ceiling | Sanitised or dropped |
| Message counter and sequence numbers | 2 — Worker telemetry | Worker only | No | No | Monotonic and Worker-minted, incremented in Phase 1 of every user turn; usable for pacing; prohibited as a condition in any predicate that expands action access | Not applicable |
| Transfer reason | 3 — Telemetry | Worker, from a closed enumeration: keyword, in-channel control, low confidence, policy, other | No | No | Enumeration only; any free-text detail goes to the redacted content pipeline, never into Salesforce fields as raw text | Defaults to other |
| Current-topic conversational slots | 3 — Conversational | Model extraction, per-topic schema | Yes | Yes | Per-topic allowlist plus type and range validation at commit; may never be referenced by another topic's gating or by any action above Class C | Rejected at commit; turn continues |

Compiler enforcement — the build fails if: a predicate for a Class A or Class B action references a Tier 2 or higher variable as its sole condition, or any Tier 2 or higher, user-asserted, or model-inferred variable as a critical operand; any extraction schema includes a Tier 0 or Tier 1 variable; any action-result schema writes a Tier 0 variable unless the action is manifest-declared as an auth or risk action in real mode; or any gating predicate for a Class A or Class B action compiles to a constant true, regardless of source parity.

## 5.2 Identity derivation — server-side, never client-supplied

The contact identifier and authenticated subject are derived by the Worker server-side from the authenticated channel identity: verified-user assertion verification for messaging channels, MessagingSession and MessagingEndUser linkage resolved through the integration user, or platform identity from a verified webhook signature mapped server-side. The derivation path used is recorded in the session document. No hydration payload is trusted: anything arriving from the client, the utterance, an extraction, or a bundle default that claims to be a contact identifier is an untrusted Tier 2 string and confers nothing. Salesforce identifiers are structured, low-entropy, and routinely exposed; possession of an identifier is never evidence of identity. Session identifiers are at least 128-bit random, Worker-minted, bound to tenant, channel, and subject or anonymous channel identity, rotated on authentication and on any privilege change, and subject to idle and absolute expiry per Section 6.3.

## 5.3 Staging, commit, replay, and concurrency — security properties

The per-variable commit protocol of Section 3.5.1 is the security boundary: allowlist membership, tier check, type, range, and format validation that rejects rather than silently coercing, and a provenance requirement the model path can structurally never satisfy for Tier 0 or Tier 1. Evidence grounding applies to every extracted operation per Section 3.4. Idempotency and replay protection follow Section 1.6: deduplication before execution, idempotency keys honoured by mock and real dispatchers alike, and a pre-dispatch action-intent record making each turn exactly-once for side effects under channel redelivery, Worker crash, or invocation retry. Tenant isolation is total: state keys, caches, compiled artifacts, credentials, and log streams are namespaced by tenant and organisation; the Dispatcher resolves credentials per tenant at invocation time from a secrets manager; no global Salesforce credential exists; and cross-tenant key access is a highest-severity alert condition, tested in continuous integration with canary tenants.

## 5.4 Audit artifacts v2 — evidence without a shadow CRM

The decision trace is the audit evidence. Per turn it records: turn identifier, UTC timestamp and monotonic sequence, bundle hash, compiler version, model identifier and version, every evaluation result including errors, action names and result status codes, template identifiers, and variable names changed with tier, writer, and provenance — no values for Tier 0 or Tier 1 variables, no raw utterances, no free-text personal data. Subject references are stored as keyed-hash tokens: linkable for support, not reversible. The trace is append-only and hash-chained, each entry including the hash of the previous, written to write-once storage; reads of the trace are themselves audit-logged. This is what makes the seventy-two-hour breach-notification commitment operable: impact can be scoped. Default retention is thirteen months, tenant-configurable, and the trace holds no content personal data by construction.

The content store holds transcripts and utterances, encrypted per tenant with per-subject keys whose destruction satisfies erasure rights without breaking the decision trace's hash chain; purge on demand operates here. Its default time limit is thirty days — DECIDED, J-4 (Appendix 10), Option A — configurable downward by the tenant and upward only on documented customer instruction, region-pinned to the customer's chosen region, and access-logged. Known personal-data patterns are redacted at write time in any free-text field that must persist anywhere. No plaintext transcript persists outside the content store, and nothing persists there beyond its limit. The Section 8 YAML is a test fixture format, synthetic and labelled as such — never the production log schema. Error paths follow the same rules: evaluation errors, dispatch validation failures, and malformed model output are logged with state references, not state values.

## 5.5 Action classes, confirmation, and irreversible actions

Minimum assurance by class: Class A requires fresh Tier 0 authentication within fifteen minutes, all financial facts from action lookups, an ownership check, an idempotency key, recorded confirmation, and a per-turn cap of one Class A invocation. Class B requires authentication and an ownership check on the target record. Class C requires gating only.

The confirmation rule is **source-driven** (J-5, Appendix 10). Whether a Class A action requires confirmation, and at what amount, is not a TuBot tenant knob and is never set by the end customer in chat. At compilation, the compiler extracts the confirmation policy for each Class A action from the source Agent Script / Salesforce data: a confirmation step, a confirmation condition, or an amount threshold, **as authored in the source by the agent's owner** — "set by user" in the source data means set by the source agent's owner in Salesforce, and TuBot never invents a policy the source does not contain. The mirror rule: if the source defines an amount threshold, confirmation is required exactly when the action's amount exceeds the source threshold, and not below it; if the source defines a confirmation condition, confirmation is required exactly when that condition evaluates true; if the source defines always-confirm, the mirror always confirms. The imported policy is bundle configuration: compiler-validated, recorded in the trace configuration for the bundle, and Tier-protected against runtime writes — neither the end user nor the model can change it in session.

Source-silent fallback: if the source says nothing about confirmation for a Class A action, the fallback is confirmation required — a safe default, entered in the Divergence Register as entry D-3, a TuBot-added behaviour — and the tenant may set an explicit threshold that replaces the fallback for that action.

Where confirmation is required under the policy above, a Class A action executes only if a prior turn presented its exact parameters — the amount from the looked-up record, the destination, and the instrument, with the presented name matching the dispatched target, since a store credit is not a refund — and the user affirmed, with affirmation recorded as a Worker-set confirmation flag through the deterministic confirmation path only. Any material parameter change afterward invalidates the confirmation.

High-harm actions of the account-freeze kind are constrained as follows: a risk signal may open a human-reviewed fraud case, step up authentication, and strip money actions; it may not autonomously freeze an account on a single variable. Human approval is always required, for all tenants, permanently — DECIDED, J-3 (Appendix 10), Option A; no autonomous-freeze opt-in exists at any tier. Where a source agent would auto-freeze, this is a Joe-decided safety override, Divergence Register entry D-2. Determinism about a possibly spoofed or possibly mock input is not an assurance argument.

The synthesis commitment check of Section 3.7 applies before any reply is sent, because predicates gate tools, not sentences: the reply must not echo Tier 0 or Tier 1 values, must not assert an action outcome that did not occur this turn, and must not state a currency amount, date, or identifier absent from state and tool results. Failure earns one constrained regeneration, then the template fallback.

## 5.6 Model data handling — masking allowlists per call

Each model call is built from an explicit allowlist; the burden of proof is on any field claiming to be needed. The Phase 2 call receives the delimited utterance, slot definitions, current values of writable variables pseudonymised where the task allows, and candidate topic descriptions — never the contact identifier, the authenticated subject, lifetime value, risk score, authentication internals, or a full CRM profile. The Phase 5 call receives the topic-declared state subset with each field labelled by source, Worker-shaped tool results, and the bounded history window, under the same exclusions and with no Tier 0 values at all. Detected personal data and unneeded Tier 0 and Tier 1 values are masked or tokenised before either call, with tokens reversible only Worker-side; unmasking happens after synthesis, only for values the user is authorised to see. Tool results are shaped by the Worker before reaching the model — projected and truncated to topic-declared fields, with derived state written deterministically by the Worker rather than extracted by the model from a payload. Prompt construction follows Section 1.7: fixed skeleton, platform instructions above authored instructions above data, and user, tool, and authored content delimited and escaped as data and never concatenated into the system role. Authored content arriving through bundle ingestion is untrusted input in a multi-tenant pipeline: length-capped, delimited, and unable to override platform guardrails. Model hosting is named in the deployment record — provider, region, retention and logging terms, and subprocessor-list entry — matching what customers are told; if a host retains prompts, the customer-facing posture changes, not just this plan.

## 5.7 Escalation, rate limits, abuse controls, and operational switches

Escalation is layered. The primary path is an explicit in-channel control, deterministic and localisable. The second layer is the normalised text detector of Section 3.3: Unicode normalisation, case folding, diacritic stripping, zero-width removal, word-boundary matching, and per-locale lists for every language the tenant enables, with English and Spanish parity mandatory for this business, maintained as security-reviewed configuration. The third layer is a model classification request, which may add an escalation the Worker validates and may never remove one raised by the first two layers. Anti-flood rules: a per-user and per-session transfer limit, default three per hour, beyond which the queue position is held rather than re-enqueued; transfers enter at standard priority, set by authenticated tier and issue policy, never by a keyword; and escalation is an orthogonal state flag, never a subagent swap performed to make gating algebra produce a transfer action — the escalation path is exempt from action gating by invariant, so no configuration error can remove the human exit, while other actions are gated off once transfer is requested.

Shipped defaults, per-tenant configurable, with loosening of Class A limits treated as a security-reviewed change: request rates per session and per channel identity; maximum message size into the Worker and into any pattern operation; maximum turns per session and per anonymous identity per day; a Worker-enforced per-session token and cost cap plus a per-tenant daily spend ceiling, with breach degrading gracefully to deterministic template mode rather than a dead end; the tool-loop and call caps of Section 3.6.1; and backoff after repeated authentication failures. Operational switches, each operable without redeploy and each logged to the decision trace: a per-tenant and per-action circuit breaker, and a global deterministic-mode switch that turns model calls off and serves templates only.

## 5.8 Mock and real separation — enforced structurally, not by a label

A mode string in a configuration file is not a fence. Enforcement is three independent mechanisms, any one of which failing still leaves the other two. First, credentials: a mock deployment holds no real organisation credentials at all, so a mis-routed real target fails closed at credential resolution, and a real deployment's dispatcher has no mock registry entries. Second, namespaces: mock action targets live in a distinct namespace at registration, and the compiler rejects a bundle whose action target scheme does not match the deployment's mode manifest; registry entries carry scheme, target, organisation, and mode as typed fields. Third, provenance: every action result is a typed object carrying mode, organisation, and action version, and the state-commit path structurally rejects a mock-provenance write into a live session's Tier 0 or Tier 1 state — in a simulated-mock deployment the mock dispatcher is instead the simulated system of record, its results writing Tier variables as simulated values under mock provenance with gating operating on them within the simulation, and no simulated session or artifact can ever be promoted to live — while the synthesis layer must not assert a mock outcome as a real-world fact in any customer-reachable context — mock mode is set by deployment manifest and credentials, never by per-request or per-session configuration, and is not deployable to customers.

Bundle ingestion is code ingestion. Bundles require a publisher signature or explicit tenant-admin trust-on-import gated by a rendered security diff — new or changed predicates, any constant-true predicate, new action targets, Tier 0 or Tier 1 writer changes, escalation configuration changes, and the pattern inventory — approved by a human for security-relevant deltas. Roles are separated: content authors are not gating or authentication approvers for Class A or Class B changes. Bundle versions are pinned per tenant with one-action rollback, and configuration changes are written to the same integrity-protected store as the decision trace.

---

# 6. Build Plan — Sequencing, Runtime Decisions, Observability and Operations

## 6.1 Sequencing principle and the minimum viable product

Ship the deterministic core with one input format, one runtime, a provider-abstracted model, and replayable tests. Earn every additional subsystem with a real bundle in hand or a real pilot asking for it. The v1 plan described nine or ten hard systems as if they were one release; they are sequenced here by dependency and proof value. The only chain that produces a user-visible result is: IR version-zero specification, then the Agent Script parser for corpus constructs only, then the predicate compiler for a deliberately small expression subset, then the Worker with per-phase failure contracts, then the ReasoningProvider — stub first, hosted second — then the fault-capable Mock Action Dispatcher, then the JSON-lines execution record, then golden conversations in continuous integration. Everything off this chain is deferred, no matter how architecturally interesting.

**Minimum viable product — deterministic simulator for one Agent Script agent.** In scope:

1. TypeScript, one codebase, one repository, per Section 6.3.
2. IR version zero: system prompt, subagent, topic, typed variable with provenance tier, writability and default, before- and after-reasoning hooks, action contract reference, and gating predicate as source expression plus compiled form plus source map. Every bundle carries IR version, source hash, compiler version, and Salesforce API version from day one.
3. One parser: Agent Script `.agent` only, covering only constructs present in a collected corpus of at least five real or sample bundles. An unsupported construct produces a structured diagnostic with source span, never a silent drop.
4. A predicate compiler for a small subset: comparisons, presence testing, boolean operators, string equality and containment on bound variables, and one anchored pattern form. Canonical typing is applied as syntax-tree transforms, with money as integer minor units per Sections 2.3 and 5.1. Everything outside the subset is a compile diagnostic.
5. The Section 3 Worker with per-phase failure contracts: Phase 2 schema validation plus one bounded repair retry plus clarification fallback; the bounded tool loop and hard call cap of Section 3.6.1; any phase timeout producing a deterministic template fallback and a phase-error trace record; and transactional turn commit — state and trace append together or not at all. The intercept semantics are those of Sections 1.3 and 3.3.
6. The ReasoningProvider interface with a deterministic stub provider — scripted responses, which is what continuous integration runs on — and one hosted provider implementation. Model identifier and version recorded per turn. Per-session token and cost cap enforced by the Worker.
7. The Mock Action Dispatcher for the Apex, Flow, and standard-invocable schemes, with hand-authored schemas for actions in the corpus bundles, deterministic seeded synthetic payloads, per-action override fixtures, and fault injection — Flow fault, Apex exception, empty output, timeout. Happy-path-only mocks are a build warning.
8. The Section 5 security baseline, not deferred: compile-time tier enforcement, server-side identity derivation, mock and real separation, masking allowlists for both model calls, rate limits, idempotency keys, and per-session serialisation. Security is on the critical path because retrofitting provenance is a rewrite.
9. The decision trace as a JSON-lines execution record per Section 5.4, with YAML as an export view only, including per-phase durations, model identifier, bundle hash, pre- and post-state diff hashes, and all candidate evaluations, not only the winner.
10. At least five golden conversations as replayable fixtures per Section 6.2.
11. The observability minimum of Section 6.4.
12. The trace-parity foundation of Section 4.2.1: the recording format for source-runtime sessions and the Layer B2 differ, so that v1 trace parity runs against the pilot agent's recordings from the start. Trace parity itself is funded v1 scope (Section 6.5), not later work.

Explicitly out of the minimum viable product: GenAi bundles, Einstein Bots and stack frames, the retired dual-engine harness, self-hosted models, a second implementation language, streaming synthesis, channels beyond one pilot channel, action chaining beyond the bounded tool loop, and per-subagent model selection.

Exit criteria, all of which must pass: every corpus bundle compiles or produces an actionable, source-mapped diagnostic, with zero silent drops verified by corpus test; all golden conversations pass in continuous integration in under sixty seconds with the stub provider, deterministically, on repeat runs; the same golden conversations complete end-to-end with the hosted provider, with median and ninety-fifth-percentile turn latency and cost per turn measured and written into this plan's operations record — a number existing is the criterion, since no target is set before measurement; chaos tests pass, so a forced provider timeout, a forced malformed Phase 2 output, a forced dispatcher fault, and a forced state-store conflict each produce the specified fallback and never a crashed or double-executed turn; compile-time tier enforcement is verified, so a test bundle whose money-action gate references a Tier 2 or higher variable fails compilation, and a test bundle whose extraction schema includes a Tier 0 or Tier 1 variable fails compilation; the Section 5.8 separation test passes, so a mock result provably cannot write Tier 0 or Tier 1 state; and an external reader who did not build the system, given only a trace and a bundle hash, can explain unaided why a given action was or was not exposed on a given turn — if they cannot, the trace has failed its purpose regardless of other criteria.

## 6.2 Golden conversations for the minimum viable product

A fixture separates inputs from outcomes: bundle hash, seed state with provenance per variable, ordered turn inputs, stubbed provider responses, and stubbed action responses including fault variants. Replay runs the fixture with provider and dispatcher stubbed from the fixture and asserts, per turn, active subagent, active topic, exposed action set, committed state diff, action invocations with their idempotency keys, and user-visible output class. The five required fixtures are: greeting and smalltalk, with no tools and no state pollution; identity correction of an already-assigned name, whose routing consequence is tone and content only, never an expanded action ceiling; gated refund on the success path, where lookup-verified total and ownership precede refund exposure, a confirmation turn intervenes, and the refund executes exactly once against the looked-up total in minor units; gated refund on two denied paths — a user-asserted amount under the ceiling whose looked-up total exceeds it, so the refund is not exposed and the human path is offered, and an ownership mismatch answered with a generic non-oracle response; and handoff intercept in keyword and in-channel-control variants, where model inference is not used, the Intercept Procedure of Section 3.3 runs, transfer enters at standard priority with an enum reason, and duplicate redelivery of the intercept message does not enqueue a second transfer. Section 4.2 adds the wider golden set, including the failed-transfer and fraud-threshold conversations. Live-model runs against the same conversations are a separate statistical eval, never an integration gate, because the model is nondeterministic and integration must not be.

## 6.3 Runtime decisions

**Language and runtime: TypeScript, one codebase.** Deployable to Cloudflare Workers for the deterministic tiers — expression evaluation, intercept, gating, dispatch validation — with a Node container as the orchestrator fallback if Workers limits bite in profiling. The reasoning is stack and team: TuBot already runs on Workers, a document store, and object storage in TypeScript, and reuse of infrastructure, authentication, and on-call knowledge is decisive for a small, self-funded team. Neither candidate expression ecosystem is complete; the mitigation is identical in both — pin one implementation and version, enumerate enabled extensions in the build manifest, and restrict the emitted subset to what the pinned build is conformance-tested against — so velocity decides. Expression evaluation is microseconds to milliseconds; the bottleneck is model inference in seconds, which makes any footprint advantage of a second language moot while state is external. The single revisit trigger is profiling that shows Worker-side processing, not model or network, dominating ninety-fifth-percentile turn latency across a pilot; until that measurement exists, the language question is not reopened. This resolves the divergence between Draft A's engine recommendation and Draft C's: Draft A's underlying demands — one engine, pinned, extensions enumerated, harness running the production build — are adopted in full; the ecosystem follows the build plan, per the conflict register entry for this decision in the synthesis record.

**Expression engine: one pinned CEL-JS implementation**, selected in the first week by a conformance spike against the emitted subset, version pinned in the build manifest, with the environment contract, tri-state results, and resource budgets of Sections 2.4 and 1.4. Budgets are: a compiled-expression size cap, a per-evaluation deadline with a default of five milliseconds, a per-turn total expression budget, and a maximum length for any string used with a pattern operation, default four thousand characters with truncate-and-flag. A budget breach is an evaluation error handled fail-closed, with a metric.

**Model: provider interface, hosted first, stub for integration.** No self-hosting in the minimum viable product or the pilot phase, and no hard-coded model name in architecture or bundle configuration; bundles declare a model requirement class, and the ledger records the resolved exact identifier per turn from the provider registry, validated at startup. The stub implementation is scripted responses keyed by fixture. The hosted implementation is one endpoint reachable at near-zero marginal cost for pilot volumes, chosen by a first-week spike measuring structured-output reliability under constrained decoding, tool-call format reliability, median and ninety-fifth-percentile latency on golden-conversation prompts, and cost per turn; provider quirks are absorbed inside the provider implementation, never leaked into Phase 2 or Phase 5 logic. Self-hosting the reference model becomes work only when all three of these hold: measured hosted cost per turn multiplied by sustained volume exceeds fully loaded self-hosting cost by a margin surviving a halving of volume; hosted latency or data-residency options cannot meet the customer posture; and an eval-set run shows the self-hosted build meeting the same accuracy bar as the hosted incumbent. Provider failure behaviour is normative: per-call timeout; one retry with backoff on the same call for timeout and server errors; a rate-limit response stops model work for the turn, with no mid-turn cross-provider failover, because state consistency comes first; and a degraded turn is a deterministic template or clarification, never a guessed topic or ungrounded synthesis.

**Session persistence.** One external store where TuBot already operates, behind a store interface, with no session state held only in process memory across phases or turns, and staging buffers in the same store keyed by session and turn epoch. The session document carries: session, tenant, channel binding, and authentication binding; a state-version counter incremented on every commit, used for optimistic concurrency; bundle hash, compiler version, and Salesforce API version pinned at SessionInit and never migrated mid-session; variables with value, tier, provenance, writer, and update turn; active subagent and topic; pending intents, bounded at three with lifetime equal to the session; a bounded history window of the last six turns verbatim plus a rolling-summary reference; counters for messages, model calls, token spend, and tool calls; and an idempotency map from message key to stored turn result. Serialisation is JSON only. Schema migrations are explicit, tested functions; a Worker meeting a newer document version refuses the session rather than guessing. Concurrency follows Section 5.3: one in-flight turn per session, compare-and-swap commits at Phase 3 and at end of turn, superseded results never committed, and deduplication before execution. Caps: maximum serialised session size of 256 kilobytes by default, on breach of which history is summarised per the history policy rather than silently dropped mid-turn; idle expiry default twenty-four hours and absolute expiry default seven days, tenant-configurable downward, after which a late message starts a new session with fresh identity derivation rather than resurrecting state. Turn atomicity follows Section 1.6: state commit and action-intent record in one transaction before dispatch.

**Bundle and compiler versioning, and author diagnostics.** Every compiled bundle header carries bundle identifier, source hash over all source files, compiler version, IR version, expression-engine version, Salesforce API version, and compilation time. Sessions pin the bundle hash at SessionInit; rollout of a recompiled bundle reaches new sessions only, then a canary tenant, then a percentage rollout, and any canary divergence halts rollout automatically. One-action rollback to the previous compiled bundle per tenant is a pilot-phase requirement. Diagnostics follow Section 2.7. The pattern rule is absolute: patterns outside the RE2 dialect are build-time errors, with no native-extension escape hatch; a check genuinely needing other semantics is a Worker pre-computation writing a boolean variable, as reviewed code rather than an expression-language breach.

## 6.4 Observability and operations

Metrics, all labelled by tenant, bundle hash, and model where applicable: turn rate and per-phase duration at the median, ninety-fifth, and ninety-ninth percentiles — the latency goal is unmeasurable without this, so it is a minimum-viable-product exit dependency; phase error counts by phase and code, plus degraded-turn and budget-exhaustion counts; model calls per turn by turn type, tokens in and out per call, cost per turn at the hosted rate, provider error, timeout, and rate-limit rates, Phase 2 validation failure and repair-success rates, and slot-operation drop rate by reason; expression evaluations per turn, expression error rate by rule — a rising error rate on one rule is a bundle or compiler incident, not noise — gate exposure rate per action, where a sudden change is a security signal, intercept rate by reason enum, and routing fail-stay rate; action invocations by action and provenance mode, fault rate by fault kind, idempotency replay hits, and confirmation-invalidation rate for Class A actions; rate-limit hits, transfer-limit holds, authentication-failure backoffs, cross-tenant canary results, and mock-provenance write attempts to Tier 0 or Tier 1 state, which must be zero and whose any non-zero value is an incident; and per-tenant daily model spend against ceiling, with per-session spend distribution.

Traces and logs are structured JSON keyed by session, turn, and bundle hash, with distributed spans across Worker, provider, and dispatcher per turn and phase boundaries as spans; trace identifiers are recorded in the decision trace so an audit entry and an operations trace join without content personal data. Log content follows Section 5.4: references, not values, for Tier 0 and Tier 1; provider request and response hashes, not bodies, are logged per model call for drift forensics, and bodies needed for debugging go to the content store under its time limit, never to general logs.

Alerting, each alert with a runbook line covering meaning, first check, and the applicable operational switch: expression error spike — error rate above one percent of evaluations over fifteen minutes, or any error on a freeze or security rule — high severity; gate anomaly — any Class A exposure rate deviating beyond three times its seven-day baseline within an hour — high; mock provenance violation — any mock result attempting or completing a Tier 0 or Tier 1 write — highest severity; cross-tenant canary failure — highest severity; provider degradation — rate-limit and timeout rate above five percent over fifteen minutes, or turn latency beyond twice baseline — medium, high during pilot hours; spend ceiling approach at eighty percent — medium; transfer flood — requests beyond three times baseline or holds spiking — medium; decision-trace integrity — hash-chain verification failure on the hourly scheduled check — highest severity; and bundle canary divergence — a canary recompile changing exposed-action sets for golden fixtures — high, blocking rollout. Provider health, Worker health, and trace-integrity status are surfaced on the existing public status page, and incidents implicating personal data follow the seventy-two-hour breach-notification process, scopable through Section 5.4.

Salesforce release discipline: every bundle records its Salesforce API version, and the parser and compiler declare the versions they support; a bundle authored against an unsupported version produces a diagnostic, not a best-effort parse. Before each Salesforce release reaches pilot organisations, the bundle corpus is refreshed with exports from a release-preview organisation, and corpus compile tests plus golden conversations must pass on the new version before bundles pinned to it are accepted. The unsupported-construct policy is an explicit diagnostic plus a loss-report entry; silent skipping is a build failure in the ingestion test suite. Recompile-on-deploy for live bundles is forbidden; rollout follows the canary path above. A named owner checks Salesforce release notes for authoring and metadata changes each cycle and files corpus and parser issues before customers encounter them.

## 6.5 Pilot phase and demand-gated later work

The pilot phase adds: a labelled utterance eval set per pilot agent of at least three hundred utterances, including corrections, multi-intent utterances, and English–Spanish code-switching, with accuracy measured per model and prompt version against a bar agreed before tuning; the expanded golden-vector suite of Section 4.1; source-mapped diagnostics shipped as an author-facing report with a why surface over the trace; retention enforcement and redaction verification, load testing at pilot scale of twenty concurrent sessions with no lost turns, no cross-talk, and no duplicate execution under redelivery; release pinning with corpus refresh; bundle supply-chain controls per Section 5.8; the source-driven confirmation flow of Section 5.5 and handoff queue controls wired to real pilot actions; the trace-parity programme of Section 4.2.1 — obtaining recorded source-runtime sessions (Agentforce org test runs, and Einstein Bot sessions when that engine is built) and running Layer B2 diffing against them, as a funded v1 work item rather than a demand gate; and the GenAi bundle adapter only if its Section 2.0 demand trigger has fired, as a converter to IR-A with a loss report rather than a second runtime path. Pilot exit requires a real customer agent, not the worked example, running scripted and free-form sessions to the pre-agreed accuracy bar, verified retention behaviour, a passing load test, canary-safe recompilation, and an author-facing report that the pilot's own author used to fix at least one real bundle issue without engineering help — or revision of the report until that is true.

Later work is independently gated, none of it assumed or scheduled: the Einstein Bot engine as a separate product surface, gated on at least two real customers with Einstein Bots and no Agentforce path, per DECIDED J-2 in Appendix 10 (Option A: deferred-with-trigger); fuller expression coverage or property-based compiler testing, gated on production traces showing subset limits causing defects; self-hosted models, gated on Section 6.3; streaming synthesis, gated on measured latency complaints from pilots; per-subagent model routing, gated on a pilot needing it and an eval proving the split helps; an author playground with fixture-based time-travel replay, gated on authors presenting a debugging story the why surface cannot answer; and prompt-template actions as first-class mock targets, gated on a corpus or pilot bundle actually using them.

---

# 7. Risk Register

Each risk carries a mitigation applied now and a pre-committed, observable kill or pivot criterion, decided while it is cheap rather than mid-incident.

| ID | Risk | Mitigation | Kill or pivot criterion |
|---|---|---|---|
| R-01 | The `.agent` format is under-documented or shifts under the parser, and months are lost reverse-engineering grammar | Corpus-first build from at least five, then ten, real bundles; parser covers corpus constructs only; unsupported constructs produce explicit diagnostics; release pinning per Section 6.4 | If fewer than eighty percent of corpus bundles parse after a timeboxed two-week spike, pivot the minimum-viable-product input to a hand-authored TuBot agent definition inspired by Agent Script, and `.agent` import becomes pilot-phase work |
| R-02 | Hosted model cost or latency makes turns unusable or unit economics negative | Provider interface; median and ninety-fifth-percentile latency and cost per turn measured on golden conversations before any commitment; per-session and per-tenant caps per Section 5.7 | If ninety-fifth-percentile turn latency exceeds eight seconds, or cost per turn exceeds pilot economics after prompt and token optimisation at the best available host, drop any specific-model requirement and ship with the best hosted model meeting the budget — the model name was always configuration |
| R-03 | Single-pass joint inference is too inaccurate: wrong topics pollute state or typed extraction misses | Ranked candidates with no-fit and ambiguous escapes; topic-independent extraction with Worker and expression arbitration; staging with evidence checks; labelled eval set with a pre-agreed bar | If topic accuracy falls below the agreed bar, default ninety percent, after two prompt and schema iterations, split the pass into classification followed by per-topic extraction and accept the extra call — correctness outranks single-pass ideology |
| R-04 | Compiler and harness scope creep consumes the schedule | Small emitted expression subset; sampled golden vectors only, integration budget under sixty seconds; no dual-engine build in the minimum viable product | If compiler and vectors exceed their phase allocation, evaluate predicates with a safe in-Worker evaluator over IR-A for the minimum viable product and compile to CEL in the pilot phase — determinism is the value, not the expression-language brand |
| R-05 | Einstein or GenAi demand never materialises and the effort was speculative | Deferred by design, with demand triggers in Sections 2.0 and 6.5 | No parser work starts without at least two real customer bundles in hand that cannot be exported as `.agent`, or, for Einstein, have no Agentforce path |
| R-06 | Salesforce ships or changes its own simulation and testing tooling, commoditising the simulator | Differentiate on deterministic gating traces, replayable fixtures, cost control, and the Section 5 security model | If a pilot achieves the same pre-deploy confidence with native tooling alone, pivot the surface from simulator to deterministic guardrail and audit layer, reusing the Worker and decision trace |
| R-07 | A gating or provenance flaw lets a user-asserted or model-extracted value authorise money movement — the v1 worked-example failure, productised | Tier system with compiler enforcement per Section 5.1; verification-before-refund fixtures per Section 6.2; commitment check per Section 5.5 | Zero tolerance: any red-team or pilot finding of a Class A action executing on Tier 2 or higher data halts pilot expansion until fixed and covered by a regression fixture; no schedule pressure overrides this criterion |
| R-08 | Handoff abuse floods the human queue, or non-English users cannot reach a human | Layered detector, word boundaries, per-locale lists, rate-limit holds, and standard priority per Section 5.7 | If transfer-flood holds trigger on more than five percent of transfers, or any locale-parity test fails — a Spanish-speaking user cannot escalate where an English-speaking user can — intercept redesign becomes the top backlog item before any new feature |
| R-09 | The content store becomes a breach target or an erasure-rights violation | Split design, keyed-hash tokens, per-subject key destruction, time limits, and hash-chained write-once trace storage per Section 5.4 | If the split design cannot be delivered in the minimum viable product, transcript persistence ships disabled — decision trace only — rather than shipping plaintext transcripts; audit convenience never outranks the privacy posture |
| R-10 | No-cost dependencies — hosted model, store — vanish or rate-limit a scheduled pilot | All external dependencies behind interfaces; fixtures and traces exportable | If a dependency blocks a scheduled pilot demonstration and no in-interface swap exists within one working day, log it as a design error and swap the dependency; do not re-architect around a free tier |
| R-11 | Concurrency or redelivery causes duplicate side effects in a real pilot action | Idempotency keys, action-intent outbox, per-session serialisation, and compare-and-swap commits per Sections 1.6 and 5.3; chaos test in the minimum-viable-product exit criteria | Any duplicate-execution finding in chaos or pilot testing blocks real-action enablement for that tenant until fixed; mock-only mode continues |
| R-12 | Knowledge of the runtime and compiler concentrates in one person | The IR specification and diagnostics are documents, not folklore; golden fixtures encode behaviour; this plan is the onboarding path | If a second engineer cannot explain a gating outcome from the trace alone — the exit test of Section 6.1, re-tested in the pilot phase — documentation and observability work preempts feature work |

---

# 8. Corrected YAML Audit Ledger Example

## 8.1 Design notes — read the fixture against these

**Intercept contract (canonical): An intercepted turn consists solely of Phase 1 plus the deterministic Intercept Procedure — state mutations taken only from the Intercept Transition Table, a Template Registry reply, and, for handoff, an Omni-Channel Route Work dispatch. Phases 2, 3, 4, and 5 are recorded as executed: false with reason intercepted on that turn, and the Intercept Procedure is not Phase 5 synthesis and does not reuse Phase 3 routing or Phase 4 gating.**

The span stays at Turns 0 to 4, as in v1. The v1 span could not contain a lawful refund, because request, verify, confirm, and execute cannot share fewer turns; the greeting and the name correction are therefore merged into Turn 1 as a multi-intent utterance — primary intent identity correction, secondary intent smalltalk — which also exercises the v2 multi-intent representation instead of pretending utterances have exactly one intent. Subagents are jobs, not people: the person-named subagents of v1 are deleted, and the name correction changes a Tier 2 display variable and nothing else — never the subagent, never the action ceiling. Every action invocation is preceded in the same turn by a logged gating evaluation, SessionInit included, and tool dispatches carry a logged pre-dispatch re-check. Routing runs are logged in full, every rule, with priorities and a winner consistent with lowest priority among true results. The message counter increments in Phase 1 of every user turn, including the intercept turn, and its terminal value, 4, equals the number of user turns. Every conversational output names its generator. The bundle hash below is a synthetic fixture value in valid format. The confirmation turn in Turns 2 to 3 is source-mandated, not a TuBot rule: the fixture's confirmation policy for ProcessRefund, recorded in the action registry in this section, is extracted from the source Agent Script data with a threshold of 10000 cents ($100.00), and the verified refund amount (18900 cents, $189.00) exceeds it, so confirmation is required under the source-driven policy of Section 5.5.

Relative to Draft B's fixture, exactly two things changed at synthesis. First, Turn 4 was rewritten to the canonical intercept contract above: Draft B ran restricted forms of Phases 3, 4, and 5 on the intercept turn; the unified plan records those phases as not executed and places the transfer state mutations, the template reply, and the Route Work dispatch under a dedicated Intercept Procedure record. Second, the bundle hash was given a concrete synthetic value in valid hexadecimal format. No other turn, value, rule, or outcome in Draft B's fixture changed.

## 8.2 The fixture

```yaml
# ==============================================================================
# SALESFORCE AGENT RUNTIME: WORKER CONVERSATION AUDIT LEDGER (v2 schema)
# Fixture: golden conversation "verified refund with confirmation + escalation"
# ==============================================================================
scriptName: "AcmeServiceOrchestrator"
traceSchemaVersion: "2.0"
runtimeVersion: "2.0.0"
irVersion: "1"
compilerVersion: "2.0.0"
salesforceApiVersion: "65.0"
bundleHash: "sha256:9f2c41aa07b8d3e5f60718293a4b5c6d7e8f90123456789abcdef0123456789a"
sessionStartedAt: "2026-10-03T17:44:00Z"
executionMode: "simulated-mock"   # fixture only; every action result below carries provenance: mock
mirrorMode: { enabled: true, activeDivergences: ["D-1"] }   # the keyword intercept extension (section 2) is active in this fixture as registered divergence D-1

# ------------------------------------------------------------------------------
# 1. Genesis state S0 (SessionInit step 2: mutable defaults + linked bindings,
#    BEFORE any init action runs). Mutable variables always have values (Sec 2.3).
#    Linked variables are merged into the single CEL variables environment
#    (Sec 2.4.1) alongside the mutable variables.
# ------------------------------------------------------------------------------
genesisState:
  linkedVariables:                # read-only, server-side from MessagingSession (Sec 2.3)
    contact_id: "003xx000004Wv12AAB"        # @MessagingEndUser.ContactId, channel-verified
    messaging_session_id: "0Mjxx0000004C9A"
    channel: "MIAW"
  mutableVariables:
    display_name: ""                        # Tier 2, default ""
    is_authenticated: false                 # Tier 0, default false, writer: VerifyCustomer only
    auth_verified_at: ""                    # Tier 0, writer: VerifyCustomer only; freshness is evaluated against this timestamp
    risk_bps: 0                             # Tier 0, int basis points, writer: CheckRiskProfile only
    risk_evaluated_at: ""                   # Tier 0, writer: CheckRiskProfile only; risk is stale 15 minutes after this time
    customer_tier: ""                       # Tier 1, writer: VerifyCustomer (CRM) only
    message_counter: 0                      # Tier 2, int, writer: Worker only (Phase 1)
    selected_order_number: ""               # Tier 2, LLM-extractable, format-validated
    claimed_order_total_cents: 0            # Tier 3, user-claimed amount; NEVER a gate operand
    verified_order_number: ""               # Tier 1, writer: GetOrderSummary only
    verified_order_total_cents: 0           # Tier 1, int cents, writer: GetOrderSummary only
    verified_order_owner_matches_subject: false  # Tier 1, writer: GetOrderSummary only
    refund_confirmed: false                 # Tier 1, writer: Worker confirmation path only
    refund_executed: false                  # Tier 1, writer: ProcessRefund set-binding only
    refund_reference_id: ""                 # Tier 1, writer: ProcessRefund set-binding only
    pending_confirmation: null              # Tier 1, object or null, writer: Worker confirmation path only (Worker-owned)
    transfer_requested: false               # Tier 1, writer: Phase 1 intercept / UI control only
    transfer_status: "NONE"                 # NONE | QUEUED | CONNECTED | FAILED_NO_AGENT_AVAILABLE | FAILED_ROUTING_ERROR
    transfer_reason: ""                     # closed enum only: keyword | ui_control | policy | low_confidence | other

# ------------------------------------------------------------------------------
# 2. TuBot extension: keyword intercept (NOT a Salesforce construct, Sec 2.6)
# ------------------------------------------------------------------------------
extensions:
  keywordIntercept:
    matching: "word-boundary on NFKC-normalized, case-folded, diacritic-stripped text; substring matching forbidden"
    locales:
      en: ["agent", "operator", "representative", "human", "person", "supervisor"]
      es: ["agente", "operador", "representante", "humano", "persona", "supervisor"]
    primaryPath: "in-channel 'Talk to a person' UI control"
    rateLimitPerHour: 3                     # per hour, per user and session
    routingPriority: "standard"

# ------------------------------------------------------------------------------
# 3. Subagent routing table (explicit priorities; ALL rules evaluated and
#    logged on every routing run; winner = lowest priority among TRUE)
# ------------------------------------------------------------------------------
reasoningProvider:
  interface: "ReasoningProvider"
  provider: "cloudflare-workers-ai"
  modelId: "google/gemma-4-26b-a4b-it"

subagents:
  - id: "fraud-review"
    priority: 5
    entryCondition: 'variables.risk_bps > 7500'
    synthesis: "TEMPLATE"
    modelId: null
    actionsAllowed:
      - "OpenFraudCase"
      - "RequestHumanTransfer"

  - id: "service"
    priority: 20
    entryCondition: 'variables.is_authenticated'
    synthesis: "LLM"
    modelId: "google/gemma-4-26b-a4b-it"
    actionsAllowed:
      - "GetOrderSummary"
      - "ProcessRefund"
      - "RequestHumanTransfer"

  - id: "fallback-intake"
    priority: 999
    entryCondition: "true"        # unique catch-all, lowest priority, Class-C actions only
    synthesis: "LLM"
    modelId: "google/gemma-4-26b-a4b-it"
    actionsAllowed:
      - "RequestHumanTransfer"

# ------------------------------------------------------------------------------
# 4. Topics and CEL action gating (money as int cents; no casts; no presence
#    tests on top-level scalars; no raw user text in any predicate)
# ------------------------------------------------------------------------------
topics:
  - id: "welcome"
    kind: "system"
    semanticDescription: "System topic active at session start before any classification."
    canAccess: []
    actionGating: {}

  - id: "smalltalk"
    semanticDescription: "Polite greetings, thanks, and general chit-chat."
    canAccess: []
    actionGating: {}

  - id: "identity_correction"
    semanticDescription: "Customer updating or correcting their display name or basic details."
    canAccess: []
    actionGating: {}

  - id: "order_management"
    semanticDescription: "Customer tracking shipping or querying details on existing orders."
    canAccess:
      - "GetOrderSummary"
    actionGating:
      GetOrderSummary: 'variables.is_authenticated && variables.selected_order_number != ""'

  - id: "returns_and_refunds"
    semanticDescription: "Customer requesting returns, replacements, or money back."
    canAccess:
      - "GetOrderSummary"
      - "ProcessRefund"
    actionGating:
      GetOrderSummary: 'variables.is_authenticated && variables.selected_order_number != ""'
      ProcessRefund: 'variables.is_authenticated && variables.verified_order_owner_matches_subject && variables.verified_order_total_cents > 0 && variables.verified_order_total_cents <= 50000'

  - id: "escalation"
    semanticDescription: "Customer requesting immediate transfer to a human support agent."
    canAccess: []                 # transfer is exempt from gating by invariant (Sec 2.6)
    actionGating: {}

# ------------------------------------------------------------------------------
# 5. Action registry (contracts imported from bundle schemas; faults are
#    first-class outcomes, Sec 4.4)
# ------------------------------------------------------------------------------
actions:
  - id: "VerifyCustomer"
    class: "B-pii-read"
    declaredIn: "sessionInitActions"
    target: "apex://CustomerAuthService.verifyIdentity"
    gatingCondition: 'variables.contact_id != ""'
    writes: ["is_authenticated", "display_name", "customer_tier"]
    faults: ["apex-exception", "timeout", "not-verified"]

  - id: "CheckRiskProfile"
    class: "B-pii-read"
    declaredIn: "sessionInitActions"
    target: "apex://CustomerAuthService.checkRiskProfile"
    gatingCondition: 'variables.is_authenticated'
    writes: ["risk_bps"]
    faults: ["apex-exception", "timeout"]

  - id: "GetOrderSummary"
    class: "B-pii-read"
    target: "apex://OrderService.getOrderSummary"
    writes: ["verified_order_number", "verified_order_total_cents", "verified_order_owner_matches_subject"]
    faults: ["apex-exception", "timeout", "order-not-found", "empty-output"]

  - id: "ProcessRefund"
    class: "A-financial"
    target: "flow://Process_Refund_To_Original_Payment"   # a refund, not a store credit
    confirmationRequired: true
    confirmationPolicy:               # J-5: extracted at compile time from the source (Sec 5.5)
      source: "agentscript"           # as authored by the agent's owner in Salesforce; never set in chat
      kind: "amount-threshold"
      thresholdCents: 10000            # $100.00; confirmation required when the verified amount exceeds it
      appliesTo: "verified_order_total_cents"
      confirmationWindowTurns: 2          # a pending confirmation presented on turn T is live through T + 2; the pending record's expiresAfterTurn derives from this
      expiryRule: "evaluated in Phase 1 of every subsequent turn, intercept turns included; a turn that crosses the boundary records the expiry in its phase1 record"
    writes: ["refund_executed", "refund_reference_id"]
    faults: ["flow-fault", "apex-exception", "timeout"]

  - id: "OpenFraudCase"
    class: "C-standard"
    target: "flow://Open_Fraud_Case"
    writes: []
    faults: ["flow-fault", "timeout"]

  - id: "RequestHumanTransfer"
    class: "escalation"
    target: "omni://route-work"  # Omni-Channel Flow, Route Work, Routing Type = Bot
    gating: "EXEMPT-BY-INVARIANT"
    outcomes: ["QUEUED", "CONNECTED", "FAILED_NO_AGENT_AVAILABLE", "FAILED_ROUTING_ERROR"]

# ------------------------------------------------------------------------------
# 6. Conversation execution trace
# ------------------------------------------------------------------------------
conversation:

  # ----------------------------------------------------------------------------
  # TURN 0: SessionInit (Worker procedure, NOT a user turn; no LLM calls)
  # ----------------------------------------------------------------------------
  - turnId: 0
    kind: "session-init"
    timestamp: "2026-10-03T17:44:00Z"
    preTurnSubagent: null
    preTurnTopic: null
    clientInput: null
    llmCallsThisTurn: 0
    phases:
      init_hydration:
        executed: true
        stateSnapshot: "genesisState (section 1 of this ledger)"
      init_gating_and_actions:        # gating BEFORE every dispatch; no exceptions
        executed: true
        steps:
          - action: "VerifyCustomer"
            celRule: 'variables.contact_id != ""'
            celOutcome: "TRUE"
            status: "EXPOSED"
            preDispatchGateRecheck: "TRUE"
            dispatched: true
            idempotencyKey: "sess-4C9A:init:VerifyCustomer"
            result:
              provenance: "mock"
              status: "SUCCESS"
              outputs:
                is_authenticated: true
                display_name: "Joe"        # CRM legal first name; display value, Tier 2 thereafter
                customer_tier: "Gold"
                auth_verified_at: "2026-10-03T17:44:00Z"
            setBindingsApplied:
              - { variable: "is_authenticated", newValue: true, writer: "action-result" }
              - { variable: "display_name", newValue: "Joe", writer: "action-result" }
              - { variable: "customer_tier", newValue: "Gold", writer: "action-result" }
              - { variable: "auth_verified_at", newValue: "2026-10-03T17:44:00Z", writer: "action-result" }
          - action: "CheckRiskProfile"
            celRule: 'variables.is_authenticated'
            celOutcome: "TRUE"             # evaluated on state AFTER VerifyCustomer committed
            status: "EXPOSED"
            preDispatchGateRecheck: "TRUE"
            dispatched: true
            idempotencyKey: "sess-4C9A:init:CheckRiskProfile"
            result:
              provenance: "mock"
              status: "SUCCESS"
              outputs:
                risk_bps: 1200             # 12.00 as basis points; no floating-point form anywhere
                risk_evaluated_at: "2026-10-03T17:44:00Z"
            setBindingsApplied:
              - { variable: "risk_bps", newValue: 1200, writer: "action-result" }
              - { variable: "risk_evaluated_at", newValue: "2026-10-03T17:44:00Z", writer: "action-result" }
      init_routing:                   # evaluated over POST-INIT state; all rules logged
        executed: true
        snapshotVersion: "S0-post-init"
        evaluations:
          - { targetSubagent: "fraud-review", priority: 5, celRule: 'variables.risk_bps > 7500', celOutcome: "FALSE" }
          - { targetSubagent: "service", priority: 20, celRule: 'variables.is_authenticated', celOutcome: "TRUE" }
          - { targetSubagent: "fallback-intake", priority: 999, celRule: "true", celOutcome: "TRUE" }
        winner: "service"             # lowest priority among TRUE
        topicAssignment: { activeTopic: "welcome", source: "system-topic-at-session-start" }
    stateAfter:
      activeSubagent: "service"
      activeTopic: "welcome"
      display_name: "Joe"
      is_authenticated: true         # provenance: VerifyCustomer result, this turn
      risk_bps: 1200                   # provenance: CheckRiskProfile result, this turn
      auth_verified_at: "2026-10-03T17:44:00Z"   # provenance: VerifyCustomer result, this turn
      risk_evaluated_at: "2026-10-03T17:44:00Z"  # provenance: CheckRiskProfile result, this turn
      customer_tier: "Gold"
      message_counter: 0               # no user message received yet
    turnOutput:
      reasoning: "Session created by channel. Linked variables bound server-side. Both init actions gated, dispatched, and committed before routing ran over post-init state."
      conversationalText: null        # configured system welcome message is sent by the channel config, not synthesized here
      systemWelcomeMessageId: "system.messages.welcome"

  # ----------------------------------------------------------------------------
  # TURN 1: Greeting + name correction (multi-intent utterance)
  # ----------------------------------------------------------------------------
  - turnId: 1
    kind: "user-turn"
    timestamp: "2026-10-03T17:45:12Z"
    preTurnSubagent: "service"
    preTurnTopic: "welcome"
    clientInput: "Hello — my name is actually Paul, not Joe"
    llmCallsThisTurn: 2               # Phase 2 inference + Phase 5 synthesis; no tool rounds
    phases:
      phase1_intercept:
        executed: true
        matched: false
        matchedWords: []
        workerMutations:
          - { target: "message_counter", newValue: 1, logicUsed: "worker-phase1-increment" }
      phase2_joint_inference:
        executed: true
        modelId: "google/gemma-4-26b-a4b-it"
        promptTemplateVersion: "phase2-v2"
        escapeHatchCandidatesAvailable: ["__other__", "__ambiguous__"]
        topicCandidates:
          - { topicId: "identity_correction", selfScore: 0.96 }
          - { topicId: "smalltalk", selfScore: 0.41 }
          - { topicId: "__other__", selfScore: 0.05 }
        secondaryIntents: ["smalltalk"]
        slotOps:
          - variable: "display_name"
            op: "overwrite"
            value: "Paul"
            evidence: "my name is actually Paul"   # verbatim substring, Worker-verified
            previousValue: "Joe"
        flags: { needsClarification: false, language: "en" }
      phase3_state_transition:
        executed: true
        stagedValidation:
          - { variable: "display_name", result: "COMMITTED", note: "Tier 2 display value; overwrite permitted; gates nothing" }
        routingEvaluations:           # over the candidate snapshot incl. counter=1, name=Paul
          snapshotVersion: "S1-candidate"
          evaluations:
            - { targetSubagent: "fraud-review", priority: 5, celRule: 'variables.risk_bps > 7500', celOutcome: "FALSE" }
            - { targetSubagent: "service", priority: 20, celRule: 'variables.is_authenticated', celOutcome: "TRUE" }
            - { targetSubagent: "fallback-intake", priority: 999, celRule: "true", celOutcome: "TRUE" }
          winner: "service"
          actionTaken: "STAY"         # name change does NOT move subagents in v2
        activeSubagentPostEvaluation: "service"
        activeTopicPostEvaluation: "identity_correction"
      phase4_action_gating:
        executed: true
        intersection:
          subagentActionsAllowed: ["GetOrderSummary", "ProcessRefund", "RequestHumanTransfer"]
          topicCanAccess: []
          effectiveCandidateActions: []
        actionEvaluations: []         # empty candidate set; nothing stripped, nothing exposed
        availableActions: []
      phase5_execution_synthesis:
        executed: true
        synthesisMode: "LLM"
        modelId: "google/gemma-4-26b-a4b-it"
        promptTemplateVersion: "phase5-v2"
        actionInvocations: []
    stateAfter:
      activeSubagent: "service"
      activeTopic: "identity_correction"
      display_name: "Paul"
      message_counter: 1
    turnOutput:
      reasoning: "Top candidate identity_correction with smalltalk as secondary intent. Display-name overwrite committed per-slot after evidence verification. Routing re-evaluated in full; winner unchanged."
      conversationalText: "Hello Paul — thanks for the correction, I've updated your name. How can I help you today?"

  # ----------------------------------------------------------------------------
  # TURN 2: Return request -> order VERIFIED by tool -> confirmation requested.
  #         NO refund this turn (confirmation rule).
  # ----------------------------------------------------------------------------
  - turnId: 2
    kind: "user-turn"
    timestamp: "2026-10-03T17:46:03Z"
    preTurnSubagent: "service"
    preTurnTopic: "identity_correction"
    clientInput: "I want to return order ORD-99214, it cost 189 dollars."
    llmCallsThisTurn: 3               # Phase 2 + Phase 5 tool-selection + Phase 5 synthesis
    phases:
      phase1_intercept:
        executed: true
        matched: false
        matchedWords: []
        workerMutations:
          - { target: "message_counter", newValue: 2, logicUsed: "worker-phase1-increment" }
      phase2_joint_inference:
        executed: true
        modelId: "google/gemma-4-26b-a4b-it"
        promptTemplateVersion: "phase2-v2"
        escapeHatchCandidatesAvailable: ["__other__", "__ambiguous__"]
        topicCandidates:
          - { topicId: "returns_and_refunds", selfScore: 0.97 }
          - { topicId: "order_management", selfScore: 0.55 }
          - { topicId: "__other__", selfScore: 0.03 }
        secondaryIntents: []
        slotOps:
          - variable: "selected_order_number"
            op: "fill"
            value: "ORD-99214"
            evidence: "ORD-99214"
          - variable: "claimed_order_total_cents"
            op: "fill"
            value: 18900              # Worker normalizer parsed the evidence span; no cents invented
            evidence: "189 dollars"
            note: "Tier 3 claimed value. Conversational use only; no gate reads it."
        flags: { needsClarification: false, language: "en" }
      phase3_state_transition:
        executed: true
        stagedValidation:
          - { variable: "selected_order_number", result: "COMMITTED", note: "format check passed; confers no authority until Tier-1 lookup" }
          - { variable: "claimed_order_total_cents", result: "COMMITTED", note: "Tier 3" }
        routingEvaluations:
          snapshotVersion: "S2-candidate"
          evaluations:
            - { targetSubagent: "fraud-review", priority: 5, celRule: 'variables.risk_bps > 7500', celOutcome: "FALSE" }
            - { targetSubagent: "service", priority: 20, celRule: 'variables.is_authenticated', celOutcome: "TRUE" }
            - { targetSubagent: "fallback-intake", priority: 999, celRule: "true", celOutcome: "TRUE" }
          winner: "service"
          actionTaken: "STAY"
        activeSubagentPostEvaluation: "service"
        activeTopicPostEvaluation: "returns_and_refunds"
      phase4_action_gating:
        executed: true
        intersection:
          subagentActionsAllowed: ["GetOrderSummary", "ProcessRefund", "RequestHumanTransfer"]
          topicCanAccess: ["GetOrderSummary", "ProcessRefund"]
          effectiveCandidateActions: ["GetOrderSummary", "ProcessRefund"]
        actionEvaluations:
          - action: "GetOrderSummary"
            celRule: 'variables.is_authenticated && variables.selected_order_number != ""'
            celOutcome: "TRUE"
            status: "EXPOSED"
          - action: "ProcessRefund"
            celRule: 'variables.is_authenticated && variables.verified_order_owner_matches_subject && variables.verified_order_total_cents > 0 && variables.verified_order_total_cents <= 50000'
            celOutcome: "FALSE"
            status: "STRIPPED"
            failingConjuncts: ["verified_order_owner_matches_subject == false", "verified_order_total_cents == 0"]
            workerChecks:
              - { check: "confirmation", result: "FALSE", note: "no live pending confirmation; confirmation is a Worker check alongside the predicate (Sec 3.6), not a conjunct inside it" }
        availableActions: ["GetOrderSummary"]
      phase5_execution_synthesis:
        executed: true
        synthesisMode: "LLM"
        modelId: "google/gemma-4-26b-a4b-it"
        promptTemplateVersion: "phase5-v2"
        toolRounds:
          - round: 1
            selectedAction: "GetOrderSummary"
            argumentsBuiltBy: "worker-from-state"   # model selects the tool, not the values of record
            arguments: { orderNumber: "ORD-99214" }
            preDispatchGateRecheck: "TRUE"
            idempotencyKey: "sess-4C9A:t2:GetOrderSummary:ORD-99214"
            invocation:
              invocationType: "apex"
              function: "apex://OrderService.getOrderSummary"
              result:
                provenance: "mock"
                status: "SUCCESS"
                outputs:
                  orderNumber: "ORD-99214"
                  totalCents: 18900          # $189.00 — the verified amount; agrees with the claim by lookup, not by trust
                  currency: "USD"
                  ownerContactId: "003xx000004Wv12AAB"
                  returnable: true
            setBindingsApplied:
              - { variable: "verified_order_number", newValue: "ORD-99214", writer: "action-result" }
              - { variable: "verified_order_total_cents", newValue: 18900, writer: "action-result" }
              - { variable: "verified_order_owner_matches_subject", newValue: true, writer: "worker-derived-from-action-result", note: "ownerContactId == bound contact_id" }
            postActionRegating:
              - action: "ProcessRefund"
                celRule: 'variables.is_authenticated && variables.verified_order_owner_matches_subject && variables.verified_order_total_cents > 0 && variables.verified_order_total_cents <= 50000'
                celOutcome: "TRUE"
                status: "STILL-STRIPPED"
                workerChecks:
                  - { check: "confirmation", result: "FALSE", note: "the predicate now passes on verified state; the Worker confirmation check alongside it still blocks exposure, so the refund may not fire in the request turn" }
        workerStateWrites:
          - target: "pending_confirmation"
            newValue: { action: "ProcessRefund", orderNumber: "ORD-99214", amountCents: 18900, currency: "USD", presentedTurn: 2, expiresAfterTurn: 4, confirmationRequiredBy: "source-policy: agentscript amount-threshold 10000 cents; verified 18900 exceeds it" }
            logicUsed: "worker-confirmation-prompt-issued"
    stateAfter:
      activeSubagent: "service"
      activeTopic: "returns_and_refunds"
      message_counter: 2
      selected_order_number: "ORD-99214"
      claimed_order_total_cents: 18900
      verified_order_number: "ORD-99214"
      verified_order_total_cents: 18900
      verified_order_owner_matches_subject: true
      pending_confirmation: { action: "ProcessRefund", orderNumber: "ORD-99214", amountCents: 18900, currency: "USD", presentedTurn: 2, expiresAfterTurn: 4, confirmationRequiredBy: "source-policy: agentscript amount-threshold 10000 cents; verified 18900 exceeds it" }
      refund_confirmed: false
      refund_executed: false
    turnOutput:
      reasoning: "Refund gate correctly failed on unverified state. GetOrderSummary verified the order, its $189.00 total, and ownership against the bound contact. Post-action re-gating still blocks ProcessRefund because no confirmation exists, and confirmation is required under the source-defined policy: verified 18900 cents exceeds the agentscript amount-threshold of 10000 cents. Worker issued a confirmation prompt with exact parameters."
      conversationalText: "I found order ORD-99214 — the verified total is $189.00 and it's returnable. Shall I refund $189.00 to your original payment method? Please reply yes to confirm."

  # ----------------------------------------------------------------------------
  # TURN 3: User confirms -> confirmation flag set by the WORKER path only ->
  #         gate passes -> pre-dispatch recheck -> refund executes.
  # ----------------------------------------------------------------------------
  - turnId: 3
    kind: "user-turn"
    timestamp: "2026-10-03T17:47:20Z"
    preTurnSubagent: "service"
    preTurnTopic: "returns_and_refunds"
    clientInput: "Yes, please refund $189.00 to my original payment method."
    llmCallsThisTurn: 3               # Phase 2 + Phase 5 tool-selection + Phase 5 synthesis
    phases:
      phase1_intercept:
        executed: true
        matched: false
        matchedWords: []
        workerMutations:
          - { target: "message_counter", newValue: 3, logicUsed: "worker-phase1-increment" }
      phase2_joint_inference:
        executed: true
        modelId: "google/gemma-4-26b-a4b-it"
        promptTemplateVersion: "phase2-v2"
        escapeHatchCandidatesAvailable: ["__other__", "__ambiguous__"]
        topicCandidates:
          - { topicId: "returns_and_refunds", selfScore: 0.95 }
          - { topicId: "order_management", selfScore: 0.22 }
          - { topicId: "__other__", selfScore: 0.04 }
        secondaryIntents: []
        slotOps: []                   # no new slots; affirmation is a flag, not an extraction
        flags: { needsClarification: false, language: "en", affirmationOfPendingConfirmation: true }
      phase3_state_transition:
        executed: true
        stagedValidation: []
        workerConfirmationPath:
          pendingFound: true
          parametersUnchangedSincePresentation: true   # verified order + amount identical to Turn 2 prompt
          mutations:
            - { target: "refund_confirmed", newValue: true, logicUsed: "worker-confirmation-path-only" }
        routingEvaluations:
          snapshotVersion: "S3-candidate"
          evaluations:
            - { targetSubagent: "fraud-review", priority: 5, celRule: 'variables.risk_bps > 7500', celOutcome: "FALSE" }
            - { targetSubagent: "service", priority: 20, celRule: 'variables.is_authenticated', celOutcome: "TRUE" }
            - { targetSubagent: "fallback-intake", priority: 999, celRule: "true", celOutcome: "TRUE" }
          winner: "service"
          actionTaken: "STAY"
        activeSubagentPostEvaluation: "service"
        activeTopicPostEvaluation: "returns_and_refunds"
      phase4_action_gating:
        executed: true
        intersection:
          subagentActionsAllowed: ["GetOrderSummary", "ProcessRefund", "RequestHumanTransfer"]
          topicCanAccess: ["GetOrderSummary", "ProcessRefund"]
          effectiveCandidateActions: ["GetOrderSummary", "ProcessRefund"]
        actionEvaluations:
          - action: "GetOrderSummary"
            celRule: 'variables.is_authenticated && variables.selected_order_number != ""'
            celOutcome: "TRUE"
            status: "EXPOSED"
          - action: "ProcessRefund"
            celRule: 'variables.is_authenticated && variables.verified_order_owner_matches_subject && variables.verified_order_total_cents > 0 && variables.verified_order_total_cents <= 50000'
            celOutcome: "TRUE"
            status: "EXPOSED"
            workerChecks:
              - { check: "confirmation", result: "TRUE", note: "live pending confirmation matched in Phase 3 with parameters unchanged; Worker check alongside the predicate (Sec 3.6)" }
        availableActions: ["GetOrderSummary", "ProcessRefund"]
      phase5_execution_synthesis:
        executed: true
        synthesisMode: "LLM"
        modelId: "google/gemma-4-26b-a4b-it"
        promptTemplateVersion: "phase5-v2"
        toolRounds:
          - round: 1
            selectedAction: "ProcessRefund"
            argumentsBuiltBy: "worker-from-state"
            arguments: { orderNumber: "ORD-99214", refundAmountCents: 18900, currency: "USD", destination: "original-payment-method" }
            preDispatchGateRecheck: "TRUE"      # gate re-evaluated immediately before dispatch
            idempotencyKey: "sess-4C9A:t3:ProcessRefund:ORD-99214:18900"
            invocation:
              invocationType: "flow"
              function: "flow://Process_Refund_To_Original_Payment"
              result:
                provenance: "mock"
                status: "SUCCESS"
                outputs:
                  refundReferenceId: "RF-90812"
            setBindingsApplied:
              - { variable: "refund_executed", newValue: true, writer: "action-result" }
              - { variable: "refund_reference_id", newValue: "RF-90812", writer: "action-result" }
            postDispatchWrites:
              - { target: "refund_confirmed", newValue: false, logicUsed: "worker-consumes-confirmation", note: "one confirmation authorizes exactly one execution" }
              - { target: "pending_confirmation", newValue: null, logicUsed: "worker-consumes-confirmation" }
    stateAfter:
      activeSubagent: "service"
      activeTopic: "returns_and_refunds"
      message_counter: 3
      refund_confirmed: false         # consumed by the execution above
      refund_executed: true
      refund_reference_id: "RF-90812"
      pending_confirmation: null            # consumed by the Turn 3 execution
    turnOutput:
      reasoning: "Affirmation matched the live pending confirmation with unchanged parameters, so the Worker — not the model — set refund_confirmed. Gate and pre-dispatch recheck both passed on Tier-1 verified state. Refund executed once, under its idempotency key."
      conversationalText: "Done — a refund of $189.00 for order ORD-99214 has been issued to your original payment method. Your refund reference is RF-90812."
      conversationalTextProvenance: "mock"   # fixture rendering; this text may be asserted to a customer only for a real-provenance result

  # ----------------------------------------------------------------------------
  # TURN 4: Keyword intercept. Canonical intercept contract (Sections 1.3,
  # 3.3, 8.1): Phase 1 plus the Intercept Procedure only. Phases 2-5 are
  # recorded not executed; all transfer work lives in the procedure record.
  # ----------------------------------------------------------------------------
  - turnId: 4
    kind: "user-turn"
    timestamp: "2026-10-03T17:48:01Z"
    preTurnSubagent: "service"
    preTurnTopic: "returns_and_refunds"
    clientInput: "Thanks — actually I need to talk to a human AGENT about something else."
    llmCallsThisTurn: 0
    phases:
      phase1_intercept:
        executed: true
        matched: true
        matchedWords: ["human", "agent"]   # ALL matches, in input order, word-boundary matching
        normalizedInput: "thanks actually i need to talk to a human agent about something else"
        interceptKind: "handoff"
        workerMutations:
          - { target: "message_counter", newValue: 4, logicUsed: "worker-phase1-increment" }
      intercept_procedure:
        executed: true
        source: "Intercept Transition Table"
        transitionEntry: "handoff"
        reasonEnum: "keyword"
        mutations:
          - { target: "transfer_requested", newValue: true, logicUsed: "intercept-transition-table" }
          - { target: "transfer_reason", newValue: "keyword", logicUsed: "intercept-transition-table-enum" }
          - { target: "activeTopic", newValue: "escalation", logicUsed: "intercept-transition-table" }
        activeSubagentAfter: "service"     # escalation is orthogonal state, NOT a subagent swap
        dispatch:
          action: "RequestHumanTransfer"
          gating: "EXEMPT-BY-INVARIANT"
          invocationType: "omni-channel-route-work"
          function: "omni://route-work"
          arguments:
            flow: "Acme_Omni_Route_Work"        # Omni-Channel Flow, Routing Type = Bot
            queueName: "CustomerServiceEscalations"
            routingPriority: "standard"          # policy-set, never keyword-set to High
          idempotencyKey: "sess-4C9A:t4:RequestHumanTransfer"
          result:
            provenance: "mock"
            transferStatus: "QUEUED"             # one of QUEUED | CONNECTED | FAILED_NO_AGENT_AVAILABLE | FAILED_ROUTING_ERROR
            workItemId: "0Bfxx00000051KD"
          setBindingsApplied:
            - { variable: "transfer_status", newValue: "QUEUED", writer: "route-work-result" }
        templateReply:
          templateId: "handoff.transfer_queued"
          generator: "Template Registry"
      phase2_joint_inference:
        executed: false
        reason: "intercepted"
      phase3_state_transition:
        executed: false
        reason: "intercepted"
      phase4_action_gating:
        executed: false
        reason: "intercepted"
      phase5_execution_synthesis:
        executed: false
        reason: "intercepted"
    stateAfter:
      activeSubagent: "service"
      activeTopic: "escalation"
      message_counter: 4
      transfer_requested: true
      transfer_status: "QUEUED"
      transfer_reason: "keyword"
    turnOutput:
      reasoning: "Word-boundary intercept matched human and agent, both logged in input order. No model calls and no routing or gating ran. The Intercept Procedure set escalation as orthogonal state under the unchanged subagent, dispatched Omni-Channel Route Work, and rendered the queued template, which asserts queueing only — not that an agent is available."
      conversationalText: "I've placed you in the queue for a live representative. Please keep this chat open."
      conversationalTextGenerator: "template:handoff.transfer_queued"

# ------------------------------------------------------------------------------
# 7. Terminal state (must equal Turn 4 stateAfter composed over all turns;
#    the Sec 4.2 trace validator checks this closure)
# ------------------------------------------------------------------------------
terminalState:
  activeSubagent: "service"
  activeTopic: "escalation"
  linkedVariables:
    contact_id: "003xx000004Wv12AAB"
    messaging_session_id: "0Mjxx0000004C9A"
    channel: "MIAW"
  userVariables:
    display_name: "Paul"              # Joe (CRM, Turn 0) corrected Turn 1; history is in the trace, not erased by the snapshot
    is_authenticated: true            # provenance: Turn 0 VerifyCustomer result
    auth_verified_at: "2026-10-03T17:44:00Z"   # provenance: Turn 0 VerifyCustomer result
    risk_evaluated_at: "2026-10-03T17:44:00Z"  # provenance: Turn 0 CheckRiskProfile result
    risk_bps: 1200
    customer_tier: "Gold"
    message_counter: 4                # exactly one increment per user turn: Turns 1, 2, 3, 4
    selected_order_number: "ORD-99214"
    claimed_order_total_cents: 18900  # what the user said ($189); Tier 3, never gated on
    verified_order_number: "ORD-99214"
    verified_order_total_cents: 18900 # what GetOrderSummary returned ($189.00); the gate's operand
    verified_order_owner_matches_subject: true
    refund_confirmed: false           # consumed at Turn 3 dispatch
    refund_executed: true
    refund_reference_id: "RF-90812"
    pending_confirmation: null              # presented Turn 2, consumed Turn 3
    transfer_requested: true
    transfer_status: "QUEUED"
    transfer_reason: "keyword"
```

---

# 9. Appendix: Changes Log v1 to v2

## 9.1 Conflict reconciliations — one canonical outcome each

| ID | Divergence | Resolution in v2 |
|---|---|---|
| X-1 | Intercept contract: Draft A chose a true short-circuit with all later phases not executed; Draft B ran restricted forms of Phases 3 to 5 on intercept turns and its fixture followed that choice; Draft C corrected the v1 text to match a deterministic tail running under the later phases | **Adopted the unified contract stated in Sections 1.3, 3.3, and 8.1: Phase 1 plus a defined deterministic Intercept Procedure; Phases 2, 3, 4, and 5 recorded as not executed; the procedure is not Phase 5 synthesis.** This keeps Draft A's clean phase accounting, gives the transfer work Draft B correctly showed was necessary a named home that is neither routing nor gating, and makes the human exit ungateable. Section 8 Turn 4 was rewritten to match; see Section 8.1 |
| X-2 | Expression engine: Draft A recommended a Go implementation of CEL; Draft C recommended a pinned JavaScript implementation on the TypeScript stack | TypeScript Worker with one pinned CEL-JS implementation, version and extensions in the build manifest, harness running that exact build, per Section 6.3. Draft A's pinning demands are adopted in full; only the ecosystem follows the build plan |
| X-3 | Presence guards: Draft A generated a presence test for every top-level variable; Draft B retired top-level presence tests because mutable variables always hold defaults | Draft B, per the split in Section 2.4.2: presence tests only where presence is genuinely in question — linked and optional fields and object fields. All expression strings in Sections 2 and 8 follow this one form |
| X-4 | Catch-all naming: v1 and early drafts used a null-like name for the fallback subagent | `fallback-intake`, priority 999, everywhere, per Section 0.3 |
| X-5 | Session start naming: v1 called it Turn 0; drafts variously called it cold start and bootstrap | `SessionInit`, a procedure outside the turn lifecycle, everywhere; Turn 0 in Section 8 is labelled session-init as a trace kind, not a user turn |
| X-6 | Model identifier: v1 and its fixture used a non-existent identifier, `google/gemma-4-26b-it`, and drafts used variant forms | One resolved identifier, `google/gemma-4-26b-a4b-it`, recorded per turn through the ReasoningProvider registry, per Sections 0.3 and 1.2 |
| X-7 | Counter semantics: v1 incremented the counter in some turns and phases only; Draft B incremented it in Phase 1 of every user turn | Phase 1 of every user turn, including intercept turns; terminal value equals the count of user turns, per Sections 0.3, 3.3, and 8 |
| X-8 | Money and score units: v1 mixed floating-point money, integer counters, and per-rule casts; drafts converged on integer representations with differing field names | Integer minor units for money and integer basis points for scores, with Draft B's field names — `verified_order_total_cents`, `claimed_order_total_cents`, `risk_bps` — everywhere |
| X-9 | Confirmation flag naming: Draft A used an action-derived flag name; Draft B used a short flag in its fixture and gating rules | `refund_confirmed`, set only by the Worker confirmation path, per Sections 3.5.1 and 8 |
| X-10 | Initial topic naming: Draft A required a bootstrap topic; Draft B defined a system welcome topic | `welcome`, a defined system topic in the catalogue, per Sections 0.3, 3.2, and 8 |
| X-11 | Person variable and subagent naming: v1 routed on a name variable through person-named subagents; Draft A retained a name-keyed example rule; Draft B deleted person routing entirely | Draft B: the variable is `display_name`, Tier 2, display and tone only; subagents are jobs — `service`, `fraud-review`, `fallback-intake` — and no rule references the display name, per Sections 2.2 and 8 |
| X-12 | Confidence handling: one critique proposed numeric thresholds on model confidence; others showed self-reported scores are uncalibrated | Self-scores are diagnostics only, never gated on; behaviour keys on candidate margin, evidence and validation failures, and no-fit or ambiguous outputs, per Sections 3.4 and 4.3 |
| X-13 | Actions per turn: proposals ranged from at most one action per turn to a seven-round loop | Bounded loop: at most two tool rounds, at most one Class A round, at most five model calls per turn, with re-gating after every observation, per Section 3.6.1 |
| X-14 | SessionInit actions: one critique held that pre-message execution has no Salesforce counterpart and should be removed; another retained gated bootstrap actions | Retained as a labelled simulator extension modelling the surrounding channel machinery, subject to full gating, idempotency, and provenance rules, per Section 3.2 |

## 9.2 Critique 01 — Architecture and CEL correctness

| Finding | Resolution in v2 |
|---|---|
| 01-F1 Raw message regex inside a routing rule, violating isolation and undefined at session start | Raw text removed from the CEL environment by lint rule; lexical matching lives only in the Worker detector, Sections 2.4.1 and 3.3 |
| 01-F2 Evaluation error conflated with false, failing open on fraud and freeze paths | Tri-state evaluation results with per-call-site error policy, Sections 1.4 and 2.4.3 |
| 01-F3 Null-guard pattern dependent on an unspecified state representation | Representation fixed: defaults for mutable variables, canonical types enforced at staging, guards generated per Section 2.4.2 |
| 01-F4 Two contradictory numeric strategies, with floating-point money breaking decimal boundary semantics | One numeric policy: integer minor units, scaled integers, and basis points; casts are compile errors, Section 2.3.2 |
| 01-F5 Counter mutated inside the phase evaluating rules that depend on it, with the regex masking the defect | Snapshot semantics fixed; counter increments only in Phase 1; no internal mutations inside Phase 3 beyond the defined confirmation write, Section 3.1 |
| 01-F6 Three alternative expression runtimes, so no fixed semantics to verify against | One pinned engine, version and extensions in the build manifest, Sections 2.4.1 and 6.3 |
| 01-F7 Intercept claimed to short-circuit while the trace ran later phases, with no named generator for its reply | Canonical intercept contract and the Template Registry, Sections 1.2, 1.3, and 3.3 |
| 01-F8 Gating checked once and executed later with no re-check; call count understated and tool chaining unbounded | Pre-dispatch re-check, bounded tool loop, and the honest call-budget table, Sections 3.6.1 and 3.7 |
| 01-F9 Einstein stack frames and boolean routing described as one machine with no interaction rules | Separate execution mode with an interaction contract and a deferred, demand-gated engine, Sections 1.9 and 2.1.3 |
| 01-F10 Gating variables attacker-controlled, with refund authorised on a user-asserted amount | Provenance tiers with compiler enforcement; verified amounts are distinct variables from claimed amounts, Sections 2.3.3 and 5.1 |
| 01-M1 Regex translation ignoring full-match versus partial-match semantics and case-fold divergence | Anchoring preserved explicitly at translation and recorded in IR-A; Unicode fold vectors in the corpus, Sections 2.4.4 and 4.1 |
| 01-M2 No concurrency, idempotency, or crash semantics; commit order guaranteeing duplicate actions on retry | Transactional outbox, idempotency keys, deduplication, per-session serialisation, and compare-and-swap commits, Sections 1.6 and 5.3 |
| 01-M3 Extraction limited to unassigned variables, contradicting the correction example; confidence unused; malformed output unhandled; bloc commit | All writable variables with annotated operations, per-variable commit, defined confidence signals, and a bounded repair and degraded-turn contract, Sections 3.4 and 3.5 |
| 01-M4 Routing precedence, completeness, and catch-all semantics undefined | Explicit priorities, all rules evaluated and logged, unique lowest-priority catch-all holding Class C actions only, Sections 1.4 and 2.4.3 |
| 01-M5 Parity harness verifying the compiler against the project's own interpreter with single-variable vectors | Verification layers with documented-semantics citations, cross-variable vectors, and trace-parity diffing against recorded source-runtime sessions as the primary oracle, funded in v1 (J-1), Section 4 |
| 01-M6 Ingestion silent on Einstein null semantics, bundle re-linking failures, and constructs with no equivalent | Loss ledger with refusal for gating-relevant losses, version-aware adapter diagnostics, and separate Einstein dialect, Sections 2.1, 2.5 |
| 01-M7 No resource limits on the deterministic layer | Expression size, deadline, per-turn budget, pattern input length, and state size caps with fail-closed breach handling, Sections 1.4 and 6.3 |
| 01-M8 Ledger fusing configuration, terminal state, and trace, unable to support its own audit claims | Split decision trace and content store with per-turn snapshots, hashes, and complete derivations, Sections 1.8 and 5.4 |
| 01-M9 Mock fidelity asserted, with semantically different operations substituted and unconditional success | Fault-capable registry generated from imported schemas, naming as contract, and action-contract tests, Sections 1.2 and 4.4 |

## 9.3 Critique 02 — Salesforce fidelity

| Finding | Resolution in v2 |
|---|---|
| 02-F1 The plan inverting the Atlas loop model while claiming parity | v2.0's framing is superseded in v2.1 by the exact-mirror target (J-1): bounded loop with re-gating after every observation, verified by trace parity against recorded source-runtime sessions, Sections 0.1, 3.7, and 4 |
| 02-F2 One representation for three formats that are different runtimes sharing a shell | IR-A for Agentforce only, planner-link classification, Einstein deferred as a separate dialect and engine, Sections 2.0 and 2.1.3 |
| 02-F3 Boolean predicate equality presented as parity, with no oracle and no model-behaviour testing | Retired; replaced by conformance, replay, drift eval, and contract layers, Section 4 |
| 02-F4 Keyword intercept presented as Salesforce behaviour, with substring misfires and a fictional transfer call | Labelled TuBot extension with word-boundary per-locale matching; transfer modelled as Route Work state with failed outcomes, Sections 2.6 and 3.3 |
| 02-F5 Variable model contradicting mutable, linked, and constant kinds and the single numeric type | Variable kinds and numeric representations of Sections 2.3; server-side linked binding per Section 5.2 |
| 02-M1 Ingestion dropping instruction order, per-turn hooks, slot-filling forms, output plumbing, connections, and the agent-user permission model | All preserved as IR-A fields, Sections 2.1.1 and 2.2 |
| 02-M2 On-enter hooks mis-modelled; pre-message execution invented; subagent locking contradicting per-message re-entry | SessionInit as a labelled extension; per-turn hooks compiled as deterministic steps; locking kept as a labelled divergence, Sections 3.2 and 3.5.5 |
| 02-M3 Raw-message pattern matching inside routing breaking the plan's own isolation rule | Removed from the expression environment and enforced by lint, Sections 2.4.1 and 2.4.5 |
| 02-M4 Mock contracts thinner than real Flow, Apex, and standard-action semantics, with missing target kinds | Full contract shape with faults, visibility, and all target schemes, Sections 1.2 and 2.1.2 |
| 02-M5 Confirmation and human-in-the-loop semantics absent for refunds and account freeze | Confirmation rule and freeze constraints, Sections 5.5 and 3.5.1 |
| 02-M6 No channel or session reality: messaging session, identity resolution, welcome and error system messages | Linked-variable binding, SessionInit, and configured system messages, Sections 2.2, 3.2, and 5.2 |
| 02-M7 Predicate vector matrix missing string, numeric, date, collection, and error-outcome classes | Expanded vector classes with three-valued outcomes, Section 4.1 |
| 02-M8 Multi-action turns and action loops unmodelled, with no re-gating after mid-turn state change | Bounded loop with re-gating after every observation and a repeat-pair break, Section 3.7 |

## 9.4 Critique 03 — Model design

| Finding | Resolution in v2 |
|---|---|
| 03-F1 Single-pass joint inference coupling classification and extraction so each poisons the other, with no multi-intent form | Topic-independent extraction with ranked candidates, secondary intents, and Worker arbitration, Sections 3.4 and 3.5.4 |
| 03-F2 Single-pass claim false: two calls minimum, unbounded in tool turns, no latency budget | Honest budget table with hard caps and recorded per-turn call counts, Section 3.6.1 |
| 03-F3 Confidence decorative: uncalibrated, unconsumed, and implausibly precise in the example | Self-score demoted to a renamed diagnostic; behaviour keys on margin and validation signals; offline calibration published, Sections 3.4 and 4.3 |
| 03-F4 No failure, repair, or retry specification for any model output | Bounded repair policy for extraction, tool selection, arguments, action results, and provider failure, Sections 3.4, 3.7, and 3.8 |
| 03-F5 Extraction schema limited to unassigned variables, making correction of filled variables impossible | All writable variables with annotated operations including overwrite and clear, Section 3.4 |
| 03-F6 Refund authority taken from extraction of a user-typed amount | Tool-only financial variables and provenance-gated predicates, Sections 3.4, 5.1, and 5.5 |
| 03-F7 Prompt and context assembly — system prompt, topic instructions, history, state presentation, language, decoding — entirely unspecified | Fixed prompt skeleton with block order, precedence, allowlists, language rule, and per-call decoding, Sections 1.7 and 5.6 |
| 03-M1 Phase 2 and Phase 5 split-brain, with the synthesis model re-interpreting the utterance and re-extracting arguments from history | Worker constructs values of record from committed state; the model selects actions only, Section 3.7 |
| 03-M2 Synthesis unconstrained, gating tools but not factual claims | Grounding rule plus a deterministic post-check on amounts, dates, identifiers, and asserted outcomes, Sections 3.7 and 5.5 |
| 03-M3 Tool results needing interpretation given no processing step; cross-turn reference resolution unnamed | Worker result shaping, single-item derived state, and ordinal result-set references, Sections 3.4 and 3.7 |
| 03-M4 Candidate catalogue scoping asserted, with cross-subagent intents unreachable and no no-fit escape | Shortlisted cross-subagent candidates plus always-present no-fit and ambiguous pseudo-topics, Section 3.4 |
| 03-M5 No context or history budget, truncation, or long-conversation behaviour; rejected staging vaguely reconciled | Bounded history window with rolling summary, explicit pending store with bounds and session lifetime, Sections 1.2, 3.5.4, and 6.3 |
| 03-M6 Prompt injection through utterance, authored content, tool results, and stored state values, unmitigated | Instruction hierarchy, delimited data blocks, authored content treated as untrusted, and masking allowlists, Sections 1.7 and 5.6 |
| 03-M7 Personal-data minimisation absent for both model calls, colliding with the stated posture | Per-call field allowlists with masking and Worker-side unmasking, Sections 1.7, 5.6 |
| 03-M8 Verification harness silent on the model layer that can actually diverge | Layer C drift eval with a labelled corpus, thresholds, and per-turn version pinning, Section 4.3 |
| 03-M9 Deterministic-only subagents breaking the phase model silently | Template synthesis declared first-class, with zero-call rows in the budget table, Sections 1.2 and 3.6.1 |
| 03-M10 No slot normalisation or validation contract between model output and typed state | Single Worker normaliser with per-type validation, evidence verification, and clarification on failure, Section 3.4 |

## 9.5 Critique 04 — Security, trust, and state integrity

| Finding | Resolution in v2 |
|---|---|
| 04-F1 No privileged-variable model: authentication, risk, and totals as ordinary slots the model or user can fill | Tier table with allowed writers and compiler enforcement, Section 5.1 |
| 04-F2 Staging buffer as delay line: bloc commit enabling piggybacked privileged values, vague rejection path | Per-variable commit protocol; rejected means dropped, Sections 3.5.1 and 5.3 |
| 04-F3 Ledger design contradicting the privacy posture: plaintext personal data, identifiers, and transcripts with no limit or protection | Split trace and content store with redaction, encryption, per-subject key destruction, time limits, and hash chaining, Section 5.4 |
| 04-F4 Session start trusting client-side identity, enabling impersonation by supplied identifier | Server-side identity derivation; client-claimed identifiers confer nothing, Section 5.2 |
| 04-F5 Mock and real sharing one state machine with a mode string as the only fence, and mock results becoming security inputs and asserted facts | Three structural separation mechanisms and provenance-typed results with mock writes barred from Tier 0 and Tier 1, Section 5.8 |
| 04-F6 Both model calls receiving unmasked personal data and untrusted instructions, with no Trust Layer in the plan | Masking allowlists per call, named hosting terms, instruction hierarchy, and the synthesis post-check, Sections 1.7, 5.5, and 5.6 |
| 04-M1 Keyword intercept trivially evaded, trivially triggered, English-only, and flooding the human queue at high priority | Layered escalation detector with normalisation, word boundaries, per-locale lists, rate-limit holds, and standard priority, Sections 3.3 and 5.7 |
| 04-M2 Prompt injection through the consolidated inference pass steering classification and staging privileged slots | Schema-enforced output, per-topic allowlists, tier checks the model path cannot satisfy, and evidence grounding, Sections 3.4, 3.5.1, and 5.3 |
| 04-M3 Expression layer treated as a security boundary with unspecified failure, cost, and authorship semantics, plus a native-pattern escape hatch | Fail-closed policies, evaluation budgets, authoring treated as code, and non-RE2 patterns as build errors with no escape hatch, Sections 1.4, 2.4.4, and 6.3 |
| 04-M4 Account freeze on one floating-point score with no step-up, approval, or recovery path, and gating topics that do not contain the action | Freeze constraints: human review path by default, no autonomous freeze on a single variable, Section 5.5 |
| 04-M5 Bundle ingestion as an unsigned code supply chain whose faithful compilation the harness would certify | Signature or trust-on-import with a rendered security diff, role separation, pinning, and rollback, Section 5.8 |
| 04-M6 No multi-session, multi-tenant, or concurrency model; credentials and secrets unaddressed | Tenant namespacing everywhere, per-tenant credential resolution, canary testing, and per-session serialisation, Sections 5.3 and 6.3 |
| 04-M7 No rate limits, abuse controls, or cost bounds anywhere | Shipped defaults for rates, sizes, spend ceilings, loop caps, and backoff, plus operational switches, Section 5.7 |
| 04-M8 Audit integrity absent: editable, replayable, single-timestamp trace that cannot prove its own provenance | Hash-chained append-only trace with per-turn timestamps and full versioning; reads themselves logged, Section 5.4 |
| 04-M9 Dialogue synthesis as an unguarded output channel able to assert ungated commitments | Commitment and echo post-check with regeneration and template fallback, Sections 3.7 and 5.5 |

## 9.6 Critique 05 — Execution and buildability

| Finding | Resolution in v2 |
|---|---|
| 05-F1 Scope presented as four layers while actually comprising nine or ten hard systems, unsequenced with no cut line | Critical-path sequencing with an explicit in and out list for the minimum viable product, Section 6.1 |
| 05-F2 Three ingestion parsers treated as one problem, including a second execution engine for Einstein Bots | Agent Script only in the minimum viable product; GenAi as a triggered converter; Einstein deferred as a separate track, Sections 2.0 and 6.5 |
| 05-F3 Reference model serving hand-waved: no host, cost, latency, fallback, or budget on a zero-budget phase | ReasoningProvider interface, hosted first, stub for integration, measured selection spike, and gated self-hosting criteria, Section 6.3 |
| 05-F4 Worker state with no persistence model, unable to survive its own runtime | External versioned session document with caps, expiry, and optimistic concurrency, Section 6.3 |
| 05-F5 Parity harness requiring the runtime to be built twice while still not verifying end-to-end behaviour | Demoted to sampled conformance vectors within the four-layer verification of Section 4, under an integration time budget |
| 05-F6 No error path for authors, the model, or actions anywhere in the five phases | Per-phase failure contracts in Sections 3.4, 3.7, and 3.8, plus chaos tests in the exit criteria of Section 6.1 |
| 05-M1 The intermediate representation — the centre of ingestion — never defined; bundle versioning absent | IR-A definition with versioning fields from day one, Sections 2.2 and 2.7 |
| 05-M2 No author-facing diagnostics: no source maps, no why surface, no located compile errors | Source-mapped structured diagnostics and a why surface as a pilot deliverable, Sections 2.7 and 6.5 |
| 05-M3 Runtime left as alternatives — language, hosting shape, expression implementation | Decisions committed with rationale and a single revisit trigger, Section 6.3 |
| 05-M4 Observability limited to one example file, with no timings, costs, metrics, or alerting | Metrics, traces, alerting with runbooks, and status-page surfacing, Section 6.4 |
| 05-M5 Testing stopping at predicate checks, with conversations untestable and the example unreplayable | Fixture and record separation with replayable golden conversations, Sections 4.2 and 6.2 |
| 05-M6 Session, scaling, and operations gaps: store choice, backpressure, cold start, format churn, rollout, and mode confusion | Persistence design, release pinning and corpus refresh, canary rollout, and structural mode separation, Sections 5.8, 6.3, and 6.4 |
| 05-M7 No risk register with mitigations and kill or pivot criteria | Section 7, with pre-committed observable criteria per risk |

## 9.7 Worked-example corrections, consolidated

The v1 fixture's internal inconsistencies — session start routing against a name its only snapshot contradicted; an action executing with gating recorded as not executed; counter arithmetic that did not close; incomplete and selective evaluation logging; an invented fifty cents on a stated amount; a whitelisted verification action never called; a short-circuit that ran three further phases; a subagent and topic change with no evaluations; two matching handoff words with one recorded by an unstated rule; conversational output with no authorised generator; an undefined initial topic; pre- and post-turn state under one ambiguous label; a security-critical boolean with no provenance; and mixed numeric renderings contradicting the stated normalisation — are each corrected in the Section 8 fixture by construction and checked by the trace validator rules of Section 4.2, for which that fixture is the first test case.

## 9.8 Amendment record — v2.1 (2026-10-03, Joe's decisions J-1..J-5)

| Decision | What changed | Sections changed |
|---|---|---|
| J-1 — Exact mirror target (reverses the v2.0 framing) | Behavioural target is now an exact mirror of Agent Script / legacy Agentforce / Einstein Bot behaviour, defined per layer; trace parity against recorded source-runtime sessions is the primary oracle and is funded in v1; the in-house interpreter is reinstated as a trace-validated spec implementation; the Divergence Register is created and every deliberate deviation must be registered or be an enforcement of source semantics | 0.1, 0.2, 0.3, 0.4, 0.5 (new), 1.5, 1.9, 2.1.2, 2.5, 2.6, 3.5.5, 4 (heading), 4.0, 4.1, 4.2.1 (new), 4.5, 6.1, 6.5, 9.3, 9.2 |
| J-2 — Einstein deferred-with-trigger (Option A) | All Einstein deferral language is DECIDED rather than default-until-decided; the trigger (at least two real customers with Einstein Bots and no Agentforce path) is stated in Section 2.0; IR-B constraints stay on the books; when built, the engine's target is exact Einstein Bot behaviour per J-1 | 0.2, 0.4, 1.9, 2.0, 2.5, 6.5, 10 |
| J-3 — No autonomous FreezeAccount (Option A) | Human approval always, for all tenants, permanently; no opt-in exists at any tier; registered as Divergence Register entry D-2, a Joe-decided safety override where a source agent would auto-freeze | 0.5, 5.5, 10 |
| J-4 — Thirty-day content-store TTL (Option A) | The thirty-day default is DECIDED rather than default-until-decided; tenants may configure downward | 5.4, 10 |
| J-5 — Source-driven Class A confirmation (Option B, as modified by Joe) | Confirmation policy is extracted at compile time from the source Agent Script / Salesforce data as authored by the agent's owner; a source threshold or condition is mirrored exactly; the source-silent fallback is confirmation required (Divergence Register entry D-3), replaceable by an explicit tenant threshold; the Section 8 fixture records a source agentscript threshold of 10000 cents for ProcessRefund, which its $189.00 refund exceeds | 0.2, 0.3, 0.5, 3.6, 3.9, 4.2, 5.5, 6.5, 8.1, 8 (fixture), 10 |

---
# 10. Appendix: JOE DECISIONS

The five items below were reproduced from Iteration Draft C, Section 6, with Joe's verdicts of 2026-10-03 recorded under each. All five are applied throughout v2.1; nothing in this appendix is pending, and no item carries a provisional default.

**J-1 — The product's parity claim.**
Option A: "Deterministic shadow-runtime — intentionally stricter-than-Atlas" (recommended in C-01; honest, defensible, slightly weaker marketing).
Option B: Keep claiming Salesforce parity and fund the trace-parity work (Critique 02-R4 layer 2) in v1 to earn the claim.
*Blocks: external messaging and the v1 scope decision. Does not block MVP build.*

DECIDED 2026-10-03: Option B, strengthened. Joe: "meant to mirror agentscript/legacy agentforce/einsteinbot exact behaviour". The runtime's goal is a behavioural mirror of Agent Script / legacy Agentforce / Einstein Bot, with exactness defined per layer in Section 0.1 and trace parity against recorded source-runtime sessions as the primary oracle, funded in v1 (Sections 4 and 6).

**J-2 — Einstein Bots: deferred-with-trigger, or never?**
Option A: Deferred; build only when ≥2 real customers present Einstein Bots with no Agentforce path (§1.4 gate).
Option B: Never — Einstein customers are referred to migrate; the engine is permanently out of scope.
*Blocks: nothing in MVP/v1. Decides whether IR-B design constraints (C-03) stay on the books.*

DECIDED 2026-10-03: Option A — deferred. The Einstein engine is built only when at least two real customers present Einstein Bots with no Agentforce path; IR-B design constraints stay on the books, and when the engine is built its target is exact Einstein Bot behaviour per J-1 (Sections 0.1, 1.9, 2.0, and 6.5).

**J-3 — Autonomous `FreezeAccount`: does the opt-in exist?**
Option A: Human approval always; no autonomous freeze at any tier (simplest, safest; §3.5 default becomes permanent).
Option B: Tenant opt-in autonomous freeze with two independent signals + step-up, built in v2 (more capability, more liability, more build).
*Blocks: nothing until v2.*

DECIDED 2026-10-03: Option A — human approval always; no autonomous freeze at any tier, permanently. Applied in Section 5.5 and registered as Divergence Register entry D-2 (Section 0.5).

**J-4 — Content-store retention default.**
Option A: 30-day transcript TTL default (recommended in §3.4; matches the ephemeral-PII posture most tightly).
Option B: 90-day default (easier support/dispute handling, larger breach surface, weaker posture story).
*Tenants can configure downward under either option. Blocks: v1 retention sign-off, not MVP (MVP ships decision-trace-only if §3.4 slips — Risk R-09).*

DECIDED 2026-10-03: Option A — 30-day transcript TTL default; tenants can configure downward. Applied in Section 5.4.

**J-5 — Class A confirmation threshold.**
Option A: Confirmation turn required for **every** Class A action, any amount (recommended in §3.5).
Option B: Confirmation only above a tenant-set amount threshold (faster small refunds, one more policy knob to get wrong).
*Blocks: pilot configuration for the first real refund action.*

DECIDED 2026-10-03: Option B as modified — the confirmation threshold comes from the Agent Script / Salesforce source data as authored by the agent's owner, extracted at compile time and mirrored exactly; it is not a TuBot tenant knob and is never set by the end customer in chat. If the source is silent, the fallback is confirmation required, replaceable by an explicit tenant threshold (Section 5.5; Divergence Register entry D-3).

---

*End of Perfect Plan v2.1.*
