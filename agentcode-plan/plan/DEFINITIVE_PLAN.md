# The Definitive Plan

A deterministic runtime that mirrors the exact behaviour of Salesforce agents.

## Purpose and Behavioural Target

This plan describes a runtime that executes Salesforce agents outside Salesforce while mirroring their exact behaviour. The agents are authored in three source forms: Agent Script; legacy Agentforce, expressed as planner bundles, plugins, and functions; and Einstein Bot. Exactness is defined per layer. At the deterministic layer it means decision equivalence: routing, gating, state transitions, action sequencing, and variable semantics produce the same outcomes as the source runtime for the same inputs, with no tolerance band, and a differing decision is a defect unless it is a deliberate deviation named in this plan. At the semantic layer it means behavioural equivalence to the source runtime's own model behaviour, because classification, extraction, and wording there are themselves model-produced. Equivalence there is measured against recorded source-runtime sessions, by trace comparison and agreement thresholds on labelled corpora.

The founding principle is the separation of deterministic execution from model inference. The model proposes and deterministic code disposes: every state transition is arbitrated by compiled boolean predicates, every action is gated before it is offered and again before it runs, and the model works only inside boundaries deterministic code has drawn. Where this design deliberately deviates from source behaviour, the deviation is named where it occurs, with its reason and default stated. An unnamed deviation is a defect. The operating configuration that holds these defaults is Mirror Mode, and the deliberate deviations are five: the keyword handoff detector, an extension that is off in Mirror Mode; the rule that an account freeze never executes autonomously, a safety override that is on in every mode; the confirmation required where the source is silent on confirmation, on unless the tenant sets an explicit threshold; subagent locking, on, against the source's practice of re-entering routing on every message; and the session initialisation procedure, which models the channel machinery that surrounds the source agent rather than any behaviour of the agent itself.

## Architecture

The runtime has four layers and one supporting component. The first is a deterministic evaluation layer built on Google Common Expression Language, evaluating compiled boolean expressions over an immutable snapshot of conversation state; it is sandboxed and side-effect-free, has no network interfaces, permits no recursion, sees nothing beyond its declared state bindings, and alone evaluates routing, interrupt, and gating predicates. The second is the Worker, a stateful TypeScript orchestrator that owns session state, serialises turns, executes the phases of a turn and their failure behaviours, assembles prompts, enforces budgets, and writes the audit record. The third is a constrained reasoning layer: a language model reached only through a provider interface with two operations, structured extraction and classification, and synthesis with tool selection. The current reference model behind that interface is Gemma 4 26B A4B; the model is configuration rather than architecture, and the resolved model and provider are recorded on every turn. The fourth is an action dispatcher, a metadata-driven collection of action contracts mirroring the imported Salesforce contracts for Apex classes, Flows, standard invocable actions, prompt templates, and external targets. Beside it sits a template store holding versioned deterministic responses with typed slots for outcomes that must not be improvised.

Certain invariants hold across all layers. The model never generates, parses, compiles, or evaluates expressions, never decides which actions exist for it, never commits state directly, and never writes a privileged variable. Every action is gated twice, once when the turn's available actions are computed and once immediately before dispatch, against the latest committed state. Raw user text never enters the expression language; lexical matching over user text happens only in Worker code. Every conversational output has a named generator, a recorded model call or a versioned template. Budgets for model calls, tool rounds, expression cost, message size, and time per phase are hard caps with defined outcomes on breach.

## State and Provenance

All conversation state lives in a single versioned document per session, held in an external store, loaded at each turn's start, and committed by compare-and-swap on its version counter. No state lives in process memory across phases or turns. At most one turn is in flight per session; a message arriving mid-turn queues under the next turn, and results from a superseded turn are discarded. Extracted values sit in a per-turn staging buffer and reach committed state only through the commit protocol below.

Every variable is declared with a canonical type, a provenance tier, allowed writers, permitted operations, and validation rules, and the compiler rejects any bundle violating those writer rules. A variable is written only by its source-defined writers, so a fact can never be created by the party it would privilege. The highest tier holds authentication, risk, identity binding, and consent. Authentication and identity binding are written only by verified identity assertions checked by Worker code; the risk score is written only by a manifest-declared risk action in real mode or by the risk service, carries its source, its subject, and its evaluation time with it, and is void once fifteen minutes have passed or authentication has changed, with sensitive actions blocked and fraud handling limited to escalation to humans while no fresh score stands. The next holds verified system-of-record facts, written only by action results. The next holds user-supplied identifiers, display data, and Worker telemetry, extractable and format-validated but conferring no authority until a lookup checks them. The lowest holds conversational and claimed values, usable in dialogue and never as an operand of a money or account gate. A user-claimed amount and a tool-verified amount are different variables permanently, and consequential gating predicates may consume only the two highest tiers for their critical operands. Consent and opt-out flags stand apart from ordinary state: they are written only by channel platform events and the Worker, they are checked before the first phase of every turn, and where one is set no outbound message is sent regardless of any predicate, routing result, or instruction; where consent is unknown for a regulated channel, the default is not to send.

Identity is derived by the Worker server-side from the authenticated channel identity, through verified channel assertions or through the linkage between the messaging session and its end user resolved through the integration user. Nothing arriving from the client, an utterance, an extraction, or a bundle default is accepted as an identity, because possession of a Salesforce identifier is never evidence of identity. Session identifiers are Worker-minted, bound to tenant, channel, and subject, and rotated on authentication and on any privilege change.

Numbers are represented exactly. Money is stored as integer minor units, converted at ingestion with a declared scale and half-even rounding with currency recorded per field, and compared only as integers, because the source numeric type is arbitrary-precision decimal and a binary float loses precision at exactly the boundary a gate exists to police. Counters are sixty-four-bit integers; scores and percentages are integer basis points; floating point is permitted only for a genuinely continuous quantity, justified per variable, and never mixed with money in one predicate. Mutable variables always declare a default and therefore always hold a value; linked variables are read-only and sourced server-side, and any attempted write to one is a compilation error.

## Ingestion and Compilation

Ingestion normalises the source formats into a single intermediate representation, from which expressions and static tables are compiled. Agent Script is the primary path: its parser extracts the system prompt, the configuration including the default agent user whose permissions govern record access, subagent declarations with classification descriptions and scope statements kept distinct, each subagent's ordered instruction steps, directive blocks, typed variable declarations, action contracts with input and output bindings and per-field calling instructions, and availability predicates. Instruction order is program semantics and is preserved. Legacy Agentforce bundles are an alternate encoding of the same agents, handled later by an adapter converting plugins into subagents and functions into action contracts; planner material expressed as natural-language policy belongs to the semantic layer, and only planner rule expressions are compiled as expressions. The adapter records each bundle's Salesforce API version and refuses unknown versions with a diagnostic.

Einstein Bot is a different, imperative runtime with a call stack: a transition replaces the active target and does not return, a delegation returns control to its parent, and an Einstein dialog call pushes a frame, a redirect replaces the top frame, and a transfer clears the stack and hands off. The Einstein engine is a separate engine, deferred until at least two real customers present Einstein Bots with no Agentforce path; when built, its target is exact Einstein behaviour. Where a session carries a dialog stack, its frames are committed state, each frame holding the dialog identifier, the return position, its local variables, and the turn it was entered on; the stack's maximum depth is sixteen, more than three visits to one dialog in a session is a cycle error, and a dialog ending without a return position is an underflow error, both handled by template and audit event; and topic changes are suspended while the stack is non-empty, unless the classified topic is of interrupt class, in which case the intercept proceeds and the suspension resumes after it. A bundle generated from an Agent Script source is refused for ingestion as a bundle, so one agent never becomes two divergent compiled artifacts.

The intermediate representation contains an agent node, subagent and topic nodes carrying descriptions, scope, instructions, allowed actions, and gating predicates in source form, variable nodes, action nodes carrying typed inputs and outputs, confirmation requirements, action class, and fault behaviour, intercept rules, and templates. Its edges carry only transition and delegation semantics; it contains no call stack, no raw user text as any label, and no routing by person, and a linter rejects person-named subagents and any routing rule referencing a display-name variable. Every compiled bundle is versioned, content-hashed, and stamped with compiler and API versions, and sessions pin the bundle they started with.

Compilation follows fixed rules. There is exactly one expression environment, a single map of variables, with no binding for raw user text. Authors write bare comparisons and the compiler adds the guards each variable's kind requires, in practice presence testing only for fields inside object-typed variables. Authored casts are compilation errors, because canonical typing makes them unnecessary. Every evaluation returns true, false, or error, and error is never treated as false: gating errors leave the action unexposed, routing errors leave the current subagent in place, and errors on security and freeze rules are treated as triggered. Patterns are format checks over bound variables, never over raw text, with source full-match and partial-search semantics preserved explicitly; any pattern using backreferences, lookaround, or another construct outside the RE2 dialect is a build-time error with no escape hatch, because a host function callable from an expression would end the sandbox claim and a backtracking engine reintroduces catastrophic-backtracking denial of service. A check needing such a pattern is written as reviewed Worker code computing a declared boolean variable. Natural-language material lives only in representation fields reaching the semantic layer. Each routing table has exactly one catch-all rule, holding only benign actions at the lowest priority. Nothing affecting routing, gating, or action availability is dropped silently: unrepresentable constructs are compilation errors, approximations are entered in a loss report to the author with severity, and every diagnostic carries an error code, a source span, the original and emitted expressions, and a suggested fix.

## The Turn Lifecycle

Every turn is evaluated against defined snapshots and no mixture of them. The committed state at a user turn's start is its base snapshot; a candidate snapshot is built from the base plus validated staged operations; routing evaluates against the candidate; gating evaluates against the committed successor state; and the re-check before dispatch evaluates against the latest committed state, with every evaluation recording its snapshot. Worker-owned writes happen at defined moments only: the counter increment at a turn's start, the confirmation write inside the state phase, and bookkeeping at the final commit. Inbound messages are deduplicated on their channel identifier before anything executes, so a redelivery returns the stored result, and every dispatch carries an idempotency key derived from session, turn, action, and arguments.

A session begins with a deterministic initialisation procedure that makes no model calls. Where an ingested agent declares before-reasoning or after-reasoning directive blocks for a subagent, those directives are not session-start behaviour: they execute as deterministic Worker steps on every turn of that subagent, the before-reasoning block immediately before the inference phase and the after-reasoning block immediately after the execution phase, and each execution is recorded in the trace. It binds linked variables server-side, snapshots the genesis state of defaults and bindings with the bundle and configuration hashes, runs any declared initialisation actions under full gating discipline, each condition evaluated and logged before dispatch and its results the sole source of the values it writes, and only then runs routing over the post-initialisation state, because evaluating routing before initialisation commits would be a fail-open defect. The session opens on a declared system welcome topic, and the configured welcome message is a channel artifact. A runtime failure flags a degraded entry in which money actions stay gated; a configuration failure prevents the session and is reported as an author diagnostic.

The first phase of a user turn is a deterministic intercept, before any model call. The message counter is incremented and committed immediately, since all turns count. Interrupt expressions for security freezes and other declared interrupts are evaluated over the base snapshot, with an error on a freeze-class rule treated as triggered. Handoff detection mirrors the triggers the source defines; alongside them, an explicit in-channel control is the primary escalation path, and a product keyword detector on normalised text with word-boundary matching and per-language phrase lists is an extension off in the default mirrored configuration. An intercepted turn consists solely of this phase plus a defined deterministic intercept procedure: state changes come only from an explicit transition table mapping each intercept kind to its mutations, template, transfer target, and reason from a closed set; the reply is rendered from a template; and a handoff is dispatched as Omni-Channel Route Work, whose status may be queued, connected, or failed, with failure rendered truthfully by its own template. The later phases are recorded as not executed. Escalation set this way is orthogonal state: it changes neither the active subagent, nor the authentication state, nor the action ceiling the session's configuration grants in principle, but once a transfer has been requested every other action is gated off for the session until the escalation resolves. Transfers enter at standard priority, and requests are limited to three per user and per session per hour, beyond which further requests hold the existing queue position rather than re-enqueueing.

The second phase is a single joint semantic inference pass, skipped on intercepted turns and on deterministic-only subagents. The Worker assembles the delimited utterance, the active subagent and topic, a candidate topic catalogue, and the full writable-variable schema. The catalogue holds the active subagent's topics, a shortlist of cross-subagent topics, and two standing pseudo-topics meaning that no listed topic fits and that two or more fit equally. The schema lists all writable variables rather than only unassigned ones, each annotated with type, current value and source, permitted operations among fill, overwrite, clear, and append, an optional format pattern, and a source policy; tool-only variables appear as read-only context or not at all. The model returns, under constrained decoding against a fixed schema, ranked topic candidates, secondary intents, slot operations each supported by a verbatim evidence substring, and flags covering clarification need, detected language, affirmation of a pending confirmation, and an escalation request. Worker post-processing verifies every evidence string as an actual substring, validates every value against its declared type, pattern, enumeration, and range, and drops and logs operations that fail or target unwritable variables. An extraction may never add precision: a number absent from the utterance or a referenced result is a validation failure, not a commit. The model's self-reported score is an uncalibrated diagnostic and gates nothing; a margin between the top two candidates below 0.15 is ambiguous, and a failed operation on a topic-critical variable forces clarification. A malformed response earns one bounded repair attempt; a second failure produces a degraded turn that keeps the current topic, commits nothing, and sends a deterministic clarification template.

The third phase stages state and arbitrates transitions. Each staged operation is committed independently under a fixed protocol checking membership in the active topic's extraction allowlist, the variable's tier, whether the operation is permitted for that variable, with overwrites of identity-adjacent fields held and proposed to the user where their policy requires confirmation, and re-verification against type and range; a failure rejects that variable only. When the inference flags an affirmation and a live pending confirmation exists with unchanged parameters, the Worker alone writes the confirmation flag in this phase; any later material change invalidates it automatically, and one confirmation authorises exactly one execution. Routing is then evaluated over the candidate snapshot: routing runs at session initialisation and in this phase of any turn in which staged state was committed, the confirmation-flag write counting as such a commit, and it does not run on intercepted turns; all rules are evaluated and recorded, the winner is the true rule with the lowest priority number, and on error nothing moves and the catch-all is not entered, while validated state-only commits still stand. Ambiguity produces a clarification turn with no guessed topic, secondary intents are kept in a small pending store and taken up next turn, and the active subagent otherwise remains locked — itself a named deviation from the source, which re-enters routing on every message, adopted for deterministic arbitration and measured openly in trace parity — moving only on a winning routing evaluation, a declared exit condition, a fraud policy that strips actions, or escalation, which is not a subagent change.

The fourth phase computes which actions exist for the turn. The candidate set is the intersection of the actions the active subagent allows and the actions the active topic can access; the exposed set is those candidates whose gating predicate returns true over the committed state, with an error meaning not exposed. Confirmation state and action-class assurance are checked alongside the predicate, so an action requiring confirmation is not exposed without it. Every candidate receives a record stating which layer decided its fate, and the exposed set with Worker-constructed argument bindings is the only tool list the model may see.

The fifth phase executes actions and synthesises the reply in a bounded tool loop. In each round the model selects an exposed action or elects to reply; the Worker constructs arguments from committed state for any parameter bound to a variable, leaving only contract-declared free parameters to the model; the dispatcher re-verifies membership in the exposed set and re-evaluates the gating predicate against the latest committed state before dispatching under the idempotency key; output bindings are applied under the writer rules; and gating is recomputed before any further round. Tool results are shaped by the Worker before synthesis, projected to declared fields and truncated to budget, with ordinal projections retained so later references to a result item resolve. A selection outside the exposed set is rejected before execution and earns one repair attempt, then the turn ends with a reply without tools. An argument failure is handled by where the argument was bound: a value bound to a state variable is replaced by the Worker from committed state at no model cost, while a value the contract left to the model earns one repair attempt and, failing again, the action is dropped for this turn. A failed, empty, or not-found result constrains the reply to a per-action user-safe message mapping, and the model may not invent a result. Synthesis is generation over grounded facts only, drawn from committed state, shaped tool results, and topic instructions; before any reply is sent, monetary amounts and reference identifiers are rendered by the Worker from the result payload rather than generated by the model, and a deterministic post-check verifies that every remaining amount, date, and identifier in the reply appears in state or in this turn's results, that it asserts no outcome that did not occur and no simulated outcome as a real fact, that it exposes no unauthorised privileged value, and that it follows the reply-language rule, with one regeneration on failure and a template reply after a second failure; authorised values are unmasked only after the check passes. The turn then commits atomically: state mutations with provenance, target moves, escalation and pending-intent updates, confirmation consumption, and the complete phase record, with no partial application if any part fails.

The call budget follows from this shape. A turn with no tool use makes two model calls, one inference pass and one synthesis, and at most three when its single repair call is spent; a tool turn makes at most five model calls and at most two tool rounds, with at most one tool round containing a consequential action; clarification and degraded turns make at most two calls; and intercepted turns, initialisation, and deterministic-only subagents make none. Repair calls are budgeted once per turn across all phases, not once per phase: a turn that spends its repair in the inference phase has none left for the execution phase, and every maximum in this paragraph already includes that single repair allowance. Exhausting the budget ends the turn with a deterministic template and a recorded exhaustion event. Failure behaviour is defined per phase: a routing error holds position, a state-version conflict aborts the turn with staged operations discarded, a gating error hides only the affected action, a commit failure leaves dispatched actions standing on their intent records, and any phase that exceeds its time budget ends in a deterministic template fallback with a phase-error record in the trace. A failure of the intercept detector never fails silently and never blocks the turn: the turn proceeds, escalation remains available through the in-channel control and the inference phase's escalation flag, and the failure is logged and alerted, because the safety path's failure is the one failure this design refuses to hide.

## Confirmation and High-Harm Actions

Actions carry a class that sets their minimum assurance. The highest class, covering financial and state-changing actions, requires authentication fresh within fifteen minutes, every financial fact taken from an action lookup, an ownership check, an idempotency key, recorded confirmation where the policy requires it, and a cap of one such invocation per turn. The middle class, covering personal-data reads, requires authentication and an ownership check. The lowest class requires gating only.

Confirmation policy is not a knob of this runtime and is never set by the end customer. At compilation, the compiler extracts the policy for each consequential action from the source Agent Script and Salesforce data, exactly as the agent's owner authored it: a confirmation step, a confirmation condition, or an amount threshold. The mirror follows the source exactly: where the source sets a threshold, confirmation is required precisely when the amount exceeds it and not below it; where it defines a confirmation condition, confirmation is required precisely when the condition holds; and where it requires confirmation always, the runtime confirms always. The imported policy is bundle configuration, validated at compile time and protected against runtime writes, so neither user nor model can move a threshold mid-session. Where the source is silent, confirmation is required by default, as a stated safe deviation, unless the tenant sets an explicit threshold for that action, which then replaces the default. Where confirmation is required, the action executes only if an earlier turn presented its exact parameters, meaning the amount from the looked-up record, the destination, and the instrument, with the presented action matching the dispatched action since a store credit is not a refund, and the user affirmed through the Worker confirmation path alone. A material change to any parameter afterward voids the confirmation, and each confirmation authorises exactly one execution.

High-harm actions are constrained beyond confirmation. An account freeze always requires human approval and never runs autonomously at any tier or under any tenant setting: a risk signal may open a human-reviewed fraud case, step up authentication, and strip money actions, but it may not freeze an account on a single variable, and this restraint holds even where a source agent is authored to freeze automatically, as a named safety deviation. No irreversible action executes on asserted facts: its operands come from verified lookups, its confirmation is the recorded one, and its dispatch is idempotent.

## Verification

Verification rests on a fixed order of authority. Recorded sessions from the real source runtimes rank first, documented Salesforce semantics second, and an in-house interpreter third; where sources conflict, the higher source wins and the conflict is recorded. The interpreter is a direct implementation of the documented semantics, validated area by area against recorded traces, with unvalidated areas labelled as such in every report.

Expression conformance compares the compiled expressions against hand-authored golden predicates whose expected outcomes come from documented semantics and recorded traces, each carrying its citation or unvalidated label. Outcomes are three-valued, so a vector that errors where the golden expects a plain false fails. Vectors cover per-variable boundaries including absence, zero, negative and extreme values, empty and whitespace strings, Unicode case-folding edges, and date and timezone edges, together with cross-variable pairs for variables co-occurring in one predicate and decimal boundaries one minor unit either side of a ceiling; the suite runs against the exact pinned engine build and completes in continuous integration in under a minute. Golden conversation replay keeps fixtures separate from execution records: a fixture is the bundle hash, the seeded genesis state, the ordered inputs, and stubbed model and action responses including faults, and replay asserts the subagent, topic, action sequence, state change, model call count, and reply generator for every turn, deterministically. Every produced trace is machine-checked, so a gating evaluation precedes every action invocation, every routing rule is logged, the message counter closes at exactly the number of user turns, no expression references raw user text, and every reply names its generator.

Trace parity is the primary oracle for the mirroring target. Recorded source-runtime sessions from real Agentforce test runs are replayed through this runtime with the same inputs and compared turn by turn. At the deterministic layer the comparison must be exact, and every differing decision is an unexplained divergence until traced to a defect and fixed or named openly as a deliberate deviation; at the semantic layer the comparison is scored by the agreement measures below, and falling under threshold blocks that agent from shipping. Model evaluation maintains a labelled corpus of at least three hundred utterances per agent, with mandated subsets for corrections of already-filled variables, multi-intent utterances, negations and retractions, out-of-scope requests, and English and Spanish code-switching, and reports topic accuracy, slot-operation quality, and evidence-verification rate per model and prompt version against thresholds agreed before tuning; a version that misses its threshold does not ship, and any provider-side model change requires a fresh run. Action-contract tests complete the programme: mock entries are generated from imported schemas, fault behaviour is exercised for flow faults, exceptions, empty outputs, timeouts, and every failed transfer status, and the tests assert grounded error wording, no asserted success, and no state committed from a failed action's outputs.

## Security and Trust

The trust posture is stated plainly and nothing in the runtime weakens it: personal data is ephemeral in Worker memory, context passed to models and subprocessors is masked, controls are aligned with the SOC 2 Trust Services Criteria by internal assessment rather than certification, breach notification is committed within seventy-two hours, a public status page reports service health, the Salesforce integration user is read-only and execute-only and revocable, data region is chosen by the customer, and subprocessors receive masked context with zero retention.

Each model call is assembled by the Worker from a fixed skeleton under an explicit allowlist, with platform instructions above authored instructions above data, and no user, tool, or authored string ever concatenated into the system role, since authored content arriving through ingestion is untrusted input and is length-capped, delimited, and unable to override platform guardrails. The inference call receives the delimited utterance, variable definitions, current values of writable variables pseudonymised where the task allows, and candidate topic descriptions, and never receives the contact identifier, the authenticated subject, lifetime value, risk score, or authentication internals; the synthesis call receives only the state subset the topic declares, each field labelled with its source, plus shaped tool results and the bounded history window, with no highest-tier values at all. Detected personal data and unneeded privileged values are masked or tokenised before either call, and unmasking happens after synthesis and the reply post-check, only for values the user is authorised to see. The inference pass runs at zero temperature with output enforced by constrained decoding, and synthesis runs at a moderate temperature.

Audit evidence is split in two. The decision trace is an append-only, hash-chained record in write-once storage, holding per turn the identifiers and timestamps, the bundle hash and compiler and model versions, every evaluation result including errors, action names and result statuses, and the names of changed variables with tier, writer, and provenance; it holds no privileged values, no raw utterances, and no free-text personal data by construction, subject references are keyed hashes that support can link but no reader can reverse, reads of the trace are logged, and it is retained for thirteen months by default. Transcripts live separately in an encrypted content store, encrypted per tenant with per-subject keys whose destruction satisfies erasure without breaking the trace's hash chain, region-pinned to the customer's chosen region, with known personal-data patterns redacted at write time, a default retention limit of thirty days configurable downward, access logged, and purge on demand operating on this store. Nothing plaintext persists outside it, and nothing in it persists beyond its limit.

Simulated and real execution are separated structurally rather than by a configuration label, through three independent mechanisms. A simulated deployment holds no real organisation credentials, so a mis-routed real target fails closed at credential resolution; simulated targets live in a distinct namespace, and the compiler rejects a bundle whose targets do not match the deployment's declared mode; and every action result carries its mode, organisation, and version as typed provenance. The shadow discipline is scoped to where simulation meets reality: a simulated write entering a live session or deployment is rejected structurally, and in any mixed context simulated results write only to shadow variables that no gating predicate may reference. Inside a wholly simulated deployment, the simulated dispatcher is the simulated system of record: its results write the privileged variables as simulated values, every record carries simulated provenance, gating operates on those values within the simulation, and no simulated session or artifact can ever be promoted to live. No reply may assert a simulated outcome as a real fact. Bundle ingestion is treated as code ingestion: bundles arrive signed or under explicit tenant-admin trust-on-import gated by a rendered security comparison, approved by a human for security-relevant changes, with authorship and approval roles separate and versions pinned per tenant. Tenant isolation is total across state, caches, artifacts, credentials, and logs, with cross-tenant access a highest-severity alert. Rate limits ship as configurable defaults covering request rates, message size, turns per session and per day, authentication-failure backoff, and per-session token and cost caps with a per-tenant daily spend ceiling whose breach degrades service to template mode; circuit-breaker and deterministic-mode switches are operable without redeployment and are logged. Escalation is layered, with the in-channel control primary, the normalised text detector second, and a model request third; the model may add an escalation the Worker validates and may never remove one raised by either deterministic layer, English and Spanish parity in the detector is mandatory where both are enabled, and escalation is exempt from action gating by invariant, so no configuration error can remove the human exit.

## Build Sequence

The build ships the deterministic core first, with one input format, one runtime, a provider-abstracted model, and replayable tests, and earns every additional subsystem with a real bundle or pilot in hand. The minimum viable product is a deterministic simulator for one Agent Script agent, written in TypeScript as one codebase and deployable to the existing Workers and container stack, because the team already runs its infrastructure and on-call practice there and because expression evaluation takes microseconds while model inference dominates latency in seconds. The product includes the representation at its first version, carrying system prompt, subagents, topics, typed variables with tier, writability, and default, directive hooks, action references, and each gating predicate as source expression, compiled form, and source map, with bundle, source, compiler, and API versions recorded from the first day. Its parser covers only constructs present in a collected corpus of at least five real or sample bundles, and an unsupported construct produces a structured diagnostic rather than a silent drop. Its expression compiler covers a deliberately small subset of comparisons, presence testing, boolean operators, string equality and containment, and one anchored pattern form. It includes the Worker, the provider interface with a deterministic stub provider for continuous integration and one hosted implementation, the fault-capable action dispatcher, the full security baseline rather than a deferred one, the decision trace, observability, and at least five replayable golden conversations: a greeting with no tools and no state pollution, an identity correction whose consequence is tone and content only, a gated refund succeeding through lookup, confirmation, and exactly one execution, gated refunds denied on a verified amount over the ceiling and on an ownership mismatch, and a handoff intercept using no model inference in which a duplicate delivery enqueues no second transfer. The minimum viable product also includes the trace-parity foundation: the recording format for source-runtime sessions and the deterministic differ that compares this runtime's traces against them, so that parity runs against the pilot agent's recordings from the first release rather than waiting for the pilot phase to build the harness.

The minimum viable product is done when every corpus bundle compiles or yields an actionable source-mapped diagnostic with zero silent drops, when all golden conversations pass deterministically in continuous integration in under a minute with the stub provider and complete end-to-end with the hosted provider with latency and cost per turn measured, when forced provider timeout, malformed inference output, dispatcher fault, and state-store conflict each produce the specified fallback and never a crashed or double-executed turn, when compilation itself refuses a bundle whose money gate references a user-supplied or conversational variable or whose extraction schema includes a privileged variable, when a simulated result provably cannot write privileged state in a live session, and when a reader who did not build the system, given only a trace and a bundle hash, can explain unaided why a given action was or was not exposed on a given turn.

The pilot release then adds a labelled utterance evaluation set of at least three hundred utterances per pilot agent, the expanded golden vector suite, source-mapped diagnostics delivered as an author-facing report with an explanation surface walking the trace back to the author's own expressions, verified retention enforcement and redaction, load testing at twenty concurrent sessions with no lost turns, no cross-talk, and no duplicate execution under redelivery, release pinning with corpus refresh, bundle supply-chain controls, the source-driven confirmation flow and handoff queue controls wired to real actions, and the trace parity programme, in which recorded source-runtime sessions are obtained for the pilot agent and compared against this runtime as funded work.

Later work is gated on demand and none of it is assumed. The Einstein engine waits for at least two real customers with Einstein Bots and no Agentforce path. The GenAi adapter starts when at least two real customer bundles are in hand that cannot be exported as Agent Script source. Fuller expression coverage is earned by production traces showing subset limits causing defects. Self-hosting the reference model becomes work only when hosted cost at sustained volume exceeds fully loaded self-hosting cost by a margin surviving a halving of volume, when hosted latency or residency cannot meet the customer posture, and when an evaluation shows the self-hosted build meeting the hosted incumbent's accuracy bar, all three together.

Runtime decisions are settled plainly alongside the sequence. The expression engine is one pinned implementation for JavaScript, chosen in the first week by a conformance test against the emitted subset, its version and enabled extensions recorded in the build manifest; its budgets are an expression size cap, a per-evaluation deadline of five milliseconds by default, a per-turn budget, and a maximum pattern-input length of four thousand characters with truncation flagged, and a breach is an evaluation error handled fail-closed. Session persistence uses one external store; the session document carries the bindings, the state-version counter, the bundle, compiler, and API versions pinned at session start, variables with value, tier, provenance, writer, and update turn, the active subagent and topic, up to three pending intents, the last six turns verbatim plus a rolling summary, turn counters, and the map from message key to stored turn result; migrations are explicit tested functions, a Worker meeting a newer document version refuses the session, the default document cap is two hundred fifty-six kilobytes with history summarised rather than dropped on breach, and idle expiry is twenty-four hours with absolute expiry at seven days, configurable downward, after which a late message starts a fresh session. Observability is built in from the first release: per-phase latency percentiles, error and degradation counts, model calls, tokens, and cost per turn, expression error rates per rule, action exposure rates whose sudden change is a security signal, intercept rates, and spend against ceilings, joined between operations traces and the decision trace by shared identifiers, with alerts on error spikes, exposure anomalies, any simulated write attempted against live privileged state, cross-tenant failures, provider degradation, approaching spend ceilings, transfer floods, and trace integrity failures, and with service health on the public status page.

## A Worked Example

A session opens and initialisation binds the customer's identity server-side from the channel, runs two gated actions in which an identity check sets the authentication flag, display name, and customer tier while a risk check records a low risk score in basis points, and only then routes the session to its service subagent. The customer's first message greets the agent and corrects the name it holds; the inference pass reads the greeting and the correction together, the correction commits variable by variable after its evidence is verified, routing is re-evaluated and does not move, and the reply uses the corrected name, because a display name changes tone and content, never the action ceiling. The customer next asks to return an order and states its price; the request stages the order number and the claimed amount as stated, gating exposes only the order lookup, and the lookup writes the verified total of one hundred eighty-nine dollars with confirmation that the order belongs to this customer. The source data for this agent sets a confirmation threshold of one hundred dollars, and since the verified total exceeds it, the refund is not yet exposed; the Worker presents the exact amount, the original payment method, and the refund action by name, and the customer confirms. On the following turn the Worker validates that affirmation through its confirmation path, the gate and the dispatch-time re-check pass on verified state, and the refund executes exactly once to the original payment method under its idempotency key, with the confirmation consumed. When the customer then asks to speak to a human agent, the first phase intercepts the request, the intercept procedure records the transfer, renders the handoff template, and dispatches the Route Work transfer at standard priority; if no agent is available, the failure is returned as a failed transfer and rendered truthfully as one, with the session's message counter closing at four, the number of messages the customer sent.


## The Conversation Audit Ledger

The worked example in full, recorded in the ledger format the runtime itself produces. Every evaluation that ran is shown with the state it ran against, every action is preceded by the gating that exposed it, the refund amount exists only where the order lookup wrote it, confirmation is recorded against the confirmation policy the source bundle itself declared, and the handoff turn runs the intercept procedure and nothing else.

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


## Edge Case Scenarios

### The user states an amount that is not true

A customer asks to return an order and states a price higher than the order record shows, whether by mistake or by design. The stated figure is extracted and kept as a claimed amount, a conversational value with no authority, and the conversation continues to the order lookup. The refund gate reads only the verified total the lookup returns for that order, checked against the authenticated owner, so the refund that can be exposed, presented, and executed is the real one. The stated figure survives in the trace as a claim and influences nothing else, and a customer who repeats the claim with more insistence changes nothing, because insistence is not a writer of financial state.

### The order belongs to someone else

A customer supplies a well-formed order number that the lookup resolves to a different owner. The order number itself is valid user-supplied data and confers no authority, and the ownership check against the bound authenticated subject fails. The refund and the order details are not exposed, and the reply is a generic response that neither confirms nor denies that the order exists, because an answer that distinguishes a real foreign order from an invented one is an existence oracle. The human path is offered, and the failed ownership check is recorded in the decision trace with the order reference hashed.

### The verified amount crosses the source confirmation threshold and the customer refuses to confirm

The lookup verifies an amount above the threshold the source bundle set, so the Worker presents the exact parameters, the amount from the record, the destination, and the instrument, and waits. The customer declines, changes the subject, or simply never affirms. No confirmation flag is written, because the flag is written only by the deterministic confirmation path on an actual affirmation, and without it the action is not exposed no matter how completely every other condition holds. The staged request ages out with the session, and a later wish to proceed begins again at presentation, because a confirmation authorises exactly one execution of exactly the parameters that were presented.

### The source bundle says nothing about confirmation

An imported agent carries a money-moving action with no confirmation step, no confirmation condition, and no threshold anywhere in its source data. Compilation records the action as source-silent, and the runtime applies the standing fallback that confirmation is required, presenting the action and waiting for affirmation exactly as if the source had demanded it. The tenant may replace the fallback with an explicit threshold of their own, at which point that threshold governs, and until they do the fallback holds, because silence in the source is treated as an absence of permission rather than as permission.

### An expression errors instead of answering

A routing or gating expression meets a state shape its author did not anticipate, an absent object field or a value outside its declared shape, and evaluation returns an error rather than true or false. The error is never read as false and never as true. A gating expression that errors leaves its action unexposed. A routing expression that errors on the winning path freezes movement for that turn, holding the current subagent and topic while still committing the turn's validated state corrections, so a name correction is never held hostage to a routing failure. On the security paths the posture is stricter still, and a freeze rule that errors is treated as triggered, because the cost of a false escalation is a human review and the cost of a missed one is an unfrozen compromised account.

### The customer corrects a fact and cancels an intention in the same breath

A customer who was mid-refund says the name on the account is wrong and that the refund is off. The correction targets a variable that was filled before the conversation began, and it is handled because the inference schema covers every writable variable and not only the empty ones, with overwrite and clear as first-class operations. The name overwrite commits per-variable after its evidence is verified against the utterance. The retraction clears the staged refund operations and closes the pending intention, and the refund action, which was never confirmed, simply ceases to be reachable. Neither half of the utterance is dropped, and the half that was understood second is not forced through the topic the first half suggested.

### One utterance carries two intentions

A greeting arrives carrying a name correction and an order query in a single message. Inference returns a ranked primary intention and named secondary intentions rather than pretending the message had one purpose. The primary intention completes its turn, the secondary intention and its validated staged values are recorded in the pending store, and the reply acknowledges the pending work in plain language before the next turn opens with it. The pending store is bounded and lives only as long as the session, so an intention the customer abandons cannot resurface weeks later wearing the authority of a fresh request.

### The classification is genuinely ambiguous

Two topics fit an utterance about equally well, or the extraction for the topic-critical variable fails its evidence or format checks. The runtime does not guess. The turn becomes a clarification turn, rendered from a template that names the candidate intentions in plain language, with no topic movement, no commit of the ambiguous operations, and no model improvisation over the gap. Independently validated operations for the current topic may still commit, because ambiguity about where the conversation goes next is not a reason to discard a correction that was perfectly clear.

### The model output is malformed, or the provider fails mid-turn

The inference call returns output that fails schema validation, or the provider times out after the turn has begun. The Worker retries the same call once with the machine-readable reason for the failure appended, and a second failure ends the turn in the degraded path, a deterministic clarification or template reply with the current topic held and no state guessed at. A rate-limit response stops model work for the turn outright rather than failing over to a different provider mid-turn, because two providers holding two halves of one turn is a consistency failure worse than a plain apology.

### The model reaches for a tool it was not given

The synthesis model selects an action that gating stripped, or supplies arguments the contract rejects. The selection is refused before dispatch, since membership in the exposed set is re-verified at the moment of dispatch against the latest committed state, and the model earns one repair call in which the exposed set is restated and the violation named. A second offence ends the tool loop and the turn is answered without tools. Where an argument is bound to a state variable, the Worker substitutes the committed value itself without spending a model call, because the model selects which action runs and never supplies the values of record.

### The action faults, or finds nothing

The order lookup returns a fault, an empty result, or a not-found outcome. Synthesis is constrained to the user-safe message mapped for that outcome, the model may not invent a status, a date, or a reference number to fill the silence, and no state is committed from a failed action's outputs. A result the customer was promised is never asserted on the strength of a payload that did not arrive, and the failure is recorded against the action's fault contract so that the same fault in testing and in production produces the same behaviour.

### The channel delivers the same message twice

A messaging channel redelivers a user message, as channels do under retry. Deduplication runs before anything else in the turn, the stored result of the original turn is returned, the message counter does not increment a second time, and no action re-dispatches. The protection is structural rather than hopeful, because every action carries an idempotency key and every confirmation is consumed by the single execution it authorised, so the redelivered message that once confirmed a refund returns the record of that refund instead of issuing a second one.

### The handoff arrives in the middle of a task

A customer who is three steps into a return asks for a human. The intercept fires before any model call, the intercept procedure records the reason, renders the transfer reply from a template, and dispatches the transfer as route work at standard priority, carrying a redacted summary rather than raw state. Escalation is orthogonal state and not a subagent swap, so the conversation's position survives the transfer intact for the human who receives it. The remaining phases of the turn record themselves as not executed, and the audit trail shows a short turn honestly instead of a full turn that pretends the model was involved.

### The transfer itself fails

No agent is available, or routing errors, and the transfer comes back failed rather than queued. Failure is a first-class outcome with its own handling rather than an error swallowed by a success message. The customer is told plainly that the transfer could not be completed, the session and its state are retained rather than discarded, the anti-flood allowance is not consumed by the failed attempt, and the conversation continues in place with the failure recorded, because a customer who asked for a human and was silently kept by a bot has been deceived by the interface, and the plan forbids the deception as firmly as it forbids the failure mode that causes it.

### The detector hears a handoff that was not requested, and misses one that was

A customer mentions booking through a travel agent, and the word sits inside an ordinary sentence about something else. Word boundaries on normalised text keep the detector silent, because the pattern matches whole words in configured locales and not substrings inside other words or other meanings. The same customer later writes the request in Spanish, and the per-locale list for every language the tenant enables catches it with the same authority as the English form. A keyword match raises a transfer at standard priority and no higher, because priority is set by authenticated tier and issue policy, and a flood of shouted keywords from one identity meets the transfer limit of three per hour for that user and session and is held rather than re-enqueued.

### Authentication has gone stale at the moment of consequence

A long conversation reaches its money-moving step more than fifteen minutes after identity was verified. Freshness is part of the gate, the verified state carries its verification time, and the action is not exposed until identity is verified again. The same discipline voids a risk score that has aged out or that predates an authentication change, so a decision of consequence is never taken on the strength of an assessment of a possibly different person in a possibly different situation. Nothing about the conversation is lost in the re-verification, and the pending parameters are presented again once the fresh verification lands.

### A mock result tries to write real authority

A stubbed action returns a reassuring risk score inside a live session, through a misrouted target or a misconfigured bundle, and the commit path is asked to write it where real gating reads. The write is refused structurally, because simulated provenance may enter live state only into shadow variables that no gating predicate can reference, and the refusal does not depend on anyone noticing the mode. Inside a wholly simulated deployment the same result is legitimate and necessary: the simulated dispatcher is that deployment's system of record, its results write the privileged variables as simulated values with simulated provenance on every record, and gating operates on those values within the simulation, so the simulated conversation runs its full course and remains useful as simulation. What no mechanism permits is promotion: a simulated session, its state, and its artifacts can never become live, and the boundary is enforced by credentials, namespaces, and provenance acting independently, any one of which suffices on its own.

### The source contains a pattern the expression engine cannot run

An imported bundle carries a regular expression with a backreference or a lookaround, constructs outside the RE2 dialect the expression layer guarantees. Compilation stops on that construct with a build error carrying the source span, and no bundle is emitted with the pattern silently weakened, approximated, or routed through an unreviewed escape hatch. A check that genuinely needs other semantics is implemented as reviewed Worker code that writes a boolean variable the expressions can read, which keeps every pattern that does run inside the engine whose behaviour the conformance suite has proven.

### The turn budget runs out

A tool loop finds reasons to continue, a lookup suggests another lookup, and the rounds accumulate. The loop breaks on a repeated action with repeated arguments, breaks at two tool rounds regardless, and the turn breaks at five model calls regardless, ending with the deterministic budget reply and an exhaustion event in the trace. The caps are properties of the Worker and not of the model's judgement, so a confused or manipulated model cannot spend a customer's patience or a tenant's money past the line, and the trace shows exactly where the line was met.

### The session has expired, or its version is foreign

A customer returns after the idle expiry, or a session document written by a newer schema version is met by an older Worker. The late message starts a new session with fresh identity derivation rather than resurrecting state whose bindings may no longer describe the person holding the phone, and a document whose version the Worker does not understand is refused rather than guessed at. Counters, pending intentions, and confirmations from the dead session carry nothing forward, because the authority they represented was scoped to a binding that no longer exists.

### The customer opts out in the middle of a conversation

A customer on a messaging channel sends the opt-out signal, or the channel platform reports an opt-out event, while a task is in progress and replies are still being prepared. The channel platform event writes the consent flag, one of the few writers of that flag alongside the Worker, and no message content and no model output can imitate it. The flag is checked before the first phase of every turn, ahead of the intercept itself, and from the moment it is set no outbound message is sent, regardless of any predicate, routing result, or instruction, so work already staged for the conversation produces no reply. Where the channel is a regulated one and consent is simply unknown rather than affirmatively given, the default is the same: the runtime does not send. The session record closes with the opt-out as its reason, so the silence that follows is a compliance fact in the trace and not an abandoned conversation.
