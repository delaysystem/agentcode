# Tester and runtime simplification

The CLI HTTP adapter and SolidJS tester call `cli/commands.ts` directly. The web adapter handles local HTTP validation, durable session registration and response formatting. `web/src/session.ts` owns UI session state, retries and keyed turn updates; diagnostic sections mount only when opened.

Web sessions survive Worker restarts. Registrations and execution journals are encrypted in D1 and respect subject erasure. Normal message responses contain the current turn and session summary; history is fetched through `/api/sessions/:id/turns?after=<last-committed-turn>`. Existing CLI full exports remain available.

When console mode and mock wait are enabled, a missing action output persists an `AWAITING_STUB` continuation. Saving a schema-valid output resumes that same action automatically in the browser. The runtime reconstructs nested interpreter frames from an encrypted execution journal, reusing completed model responses and effects. Repeated message and continuation IDs return the recorded result; changing content under an existing message ID fails. New messages are blocked while a continuation is pending.

Start locally with `bun run web` from `agentcode`. Its preweb script builds the corpus/UI and applies migrations, including `0007_session_registrations.sql` and `0008_retention_maintenance.sql`. The web tester is bound to loopback and checks request origins. No changes to the top-level Hello World Worker are required.

## Verification

All runtime checks use real workerd processes, persisted D1, CEL and configured hosted models. Product console stubs are used only to test the expressly supported stub workflow. Mutation checks decrypt independently queried D1 state.

- `bun run typecheck:simulator`, `bun run typecheck:web`, `bun run typecheck:tester`
- `bun run test:live`, `bun run test:tester`
- `bun run test:continuations`: nested workflow and initialization pauses, schema rejection, restart, exact continuation, bindings and duplicate protection; repeated pauses within a real AgentScript action chain.
- `bun run test:web`: real Google inference, restart recovery, incremental history, duplicate protection, legacy action selection/resumption, and real Chrome checks for reload attachment and stable lazy diagnostics.
- `bun run test:performance -- --out=/path/results.json`: 30 real conversation/action/workflow turns with independent persisted-counter verification.

## Measured results and remaining targets

Measurements compare the working tree before and after this task, preserving its pre-existing edits in both snapshots. One baseline and one complete refactored run each executed 30 real turns against the same configured runtime-status source and hosted provider. Hosted model time varies; these results establish neither a 2× speedup nor a latency percentile improvement.

| Measurement | Baseline | Refactored |
| --- | ---: | ---: |
| Median end-to-end turn | 1,155 ms | 1,140 ms |
| p95 end-to-end turn | 2,305 ms | 2,603 ms |
| Median Worker time excluding recorded model time | 119 ms | 74 ms |
| Turn 30 response | 254,675 bytes | 23,320 bytes |
| Authored nonblank source lines | 4,575 | 4,740 |

The final response is 91% smaller and median Worker overhead is 38% lower. End-to-end median improves about 1%; p95 is worse in this run. Source grows about 4% because durable continuation/recovery replaces previously missing behavior. The requested 2× latency and 50% source reduction targets remain unmet.

Source measurement includes authored CLI TypeScript, UI TypeScript/TSX/CSS, web Worker/contracts/build scripts, the top-level source and launcher/tester/harness entry points; excludes tests, generated corpus files, declarations, dependencies and vendored parser code. Baseline and refactored measurements use the same scope, with newly added modules included.

## Code reduction pass

The follow-up pass replaces separate phase-specific diagnostic renderers with a shared summary and structured-detail renderer. Model requests and raw exchanges now share one browser call view, CEL tables use one renderer, and inbound/outbound exchange content uses one parser/display path. Routing, action arguments, validation failures, contracts, full requests/responses and stub editing remain available.

| Scope | Before | After | Reduction |
| --- | ---: | ---: | ---: |
| Four diagnostic modules, nonblank source lines | 468 | 311 | 33.5% |
| Same modules, source bytes | 40,500 | 23,682 | 41.5% |
| Entire authored source, nonblank lines | 4,740 | 4,583 | 3.3% |

The four modules are `cli/thinking.ts`, `web/src/TurnView.tsx`, `web/src/Json.tsx` and `web/src/Exchange.tsx`. These measurements include the shared helpers added by this pass and exclude test code. The entire-source measurement uses the scope documented above. The overall 50% reduction target remains unmet.

Verified with the live thinking-output check, actual PTY terminal conversation and independent D1 queries, plus real Chrome checks that open consolidated request/response diagnostics and CEL tables, send a hosted-model message and preserve previously opened diagnostics. The web suite also verifies paused legacy action selection across a Worker restart. Web and tester type checks pass.

## Approved feature removals

Removed the CLI audit-ledger exporter/validator/replay/comparison subsystem, Mistral adapter and scripted model/action execution. `cli/session-report.ts` now exports ordinary session reports directly, preserving terminal-state closure, redaction and the HMAC integrity chain. Google and Workers AI, console action stubs, encrypted history and durable action continuations remain supported. Old provider policies reject during compilation.

Retired their dedicated schema tools, simulation suites and prewritten conversation/action fixtures. The thinking-output reference remains because live checks use it. The root `agentcode-plan` prose is historical, with its index pointing to current runner documentation.

This commit removes 329 nonblank authored source lines: 4,614 to 4,285 (7.1%), and 33,996 source bytes (8.4%), measured from the previous commit to the staged changes. Scope: authored CLI TypeScript, UI TypeScript/TSX/CSS, web Worker/contracts/corpus builder, top-level source, launcher/tester/harness entry points. This comparison excludes unrelated working-tree edits. Across source, tests, fixtures, schema tools and docs, it removes over 16,300 net physical lines. Fixture deletion is not counted toward the production-source percentage. The overall 50% production-source and 2× latency goals remain unmet; this pass makes no new speed claim.

Verified with actual Worker/CEL/D1 processes and hosted models: CLI compile/workflow/event, prompt generation with independently decrypted D1 state, removed-provider/command rejection, ordinary and synthetic reports, nested/init/chained continuations across restarts, and SolidJS browser session recovery/action resume. All three TypeScript checks and the UI build pass. An isolated staged snapshot also exercises provider/command rejection and hosted prompt generation so unrelated working-tree changes are excluded from the commit checks.
