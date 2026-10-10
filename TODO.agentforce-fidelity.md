# Agentforce conversation fidelity TODO

Diagnosis recorded on 2026-10-07 UTC. Implementation tasks below remain open.

## Verified weather failure

- The selected source is the retrieved `Coral_Cloud_Employee_Agent` planner bundle. Its weather input requires only `dateToCheck`, matching the supplied Agentforce prompt.
- The saved session `fa0fd18f-4882-49b0-b403-c326ecf4d386` was independently read through Wrangler D1. `Check_Weather` was exposed; model synthesis successfully returned the refusal. There was no tool invocation or runtime gate failure.
- Those turns occurred on 2026-10-07 UTC. October 10, 2026 was future. The runtime records turn timestamps but does not supply current datetime to inference or synthesis.
- Replaying `hello`, `check the weather 10 october 2026`, and `check the weather for tomorrow` through the real CLI, Worker and hosted model reproduced both incorrect refusals in a fresh session.
- In a second fresh session, adding the same actual UTC datetime to the weather requests made the model recognize October 10 as future. The tomorrow request logged `Check_Weather`, but the independent D1 query exposed the wrong argument: `dateToCheck: 2026-10-10`, carried over from the earlier request. Given the supplied 2026-10-07 UTC datetime, tomorrow should have been `2026-10-08`. The initial expectation that the call used tomorrow failed verification; both sessions were then checked against their actual persisted arguments.
- The explicit-date request with datetime still asked permission to proceed, despite already being asked to check weather. Therefore datetime is necessary grounding, but does not by itself establish faithful action-first behavior.
- This diagnostic varied the user message to provide time; it did not implement a trusted runtime clock in the prompt. Model behavior can vary between runs.

Local execution evidence: `/tmp/agentcode-weather-diagnosis-rtkS73/{baseline,with-clock}`. These temporary artifacts are machine-local and are not required to use this document.

## Ordered implementation tasks

- [x] **Supply trusted current datetime and timezone.** Capture the actual runtime instant once per turn and include it in inference and synthesis inputs. Define the session timezone explicitly, including its UTC offset and local date, so “today” and “tomorrow” have a consistent meaning. Add timezone selection to interactive and JSON setup. Do not obtain authoritative time from user messages, the model's training knowledge, or an invented constant.
  - Acceptance: actual future-date and tomorrow requests invoke weather with the appropriate ISO date; current/past-date requests follow the source restriction. Resolve the latest request against the trusted turn datetime; do not reuse an earlier absolute date when the user changes it to tomorrow. Record the datetime and argument evidence used with the turn.

- [x] **Create a faithful Agentforce reasoning input builder.** Replace the generic nested source-prose payload with an explicit, inspectable representation of the supplied Agentforce contract: `datetime`, active `topic`, `job` from topic scope, ordered `instructions`, `rules`, `localization_instructions`, `function_outputs`, authorized `context_variables`, `system_rules`, and available function specifications. Preserve source instruction ordering and text. Identify which rules come from metadata and which require an explicit Agentforce runtime profile; do not claim undisclosed Salesforce behavior is reproduced.
  - Acceptance: compare the generated input with the user-supplied Agentforce prompt field by field and report each difference. The weather action's fixed resort scope and date restriction must be present. Do not hardcode this resort, topic or action into the builder.

- [x] **Preserve complete function contracts in model inputs.** Include each action's description, name, full normalized parameter schema and output descriptions. Retain root `required`, `$defs`, references, restrictions and relevant Salesforce annotations instead of passing only `id`, property fields and bindings. Resolve Salesforce types using discovered definitions; do not silently treat every unknown type as an object.
  - Acceptance: weather exposes the source-derived description and only the selected source's inputs. The date-only retrieved definition and the location-based source definition remain distinct, with no invented location field or missing schema references.

- [ ] **Restore function-first behavior.** Include the supplied Agentforce rules that necessary functions run before a reply and that a function call is the only output for that model turn. Collect only missing contract inputs. Implement the supplied `userInput` contract when the selected runtime profile calls for input collection, including top-level property names and a CLI presentation.
  - Acceptance: a complete future weather request calls the tool directly, without an extra permission question; missing required arguments are collected without adding unrelated requirements.

- [ ] **Keep console action execution from changing the agent's task decisions.** Retain real model reasoning and the user-authorized console adapter. Supply the adapter's lack of business outputs as execution provenance; avoid making the model ask permission merely because a tool is mocked. Console calls must remain `LOGGED`, generate no business results, and apply no action-output writes.
  - Acceptance: the same complete request selects the appropriate action regardless of the execution adapter. The console displays the call, while no fabricated weather data or external mutation is claimed.

- [ ] **Make source identity and contract differences visible.** Show the selected source path, schema origins and hashes in setup and inspection. Report differing contracts in alternate exports rather than silently combining them. Explain that `force-app` and `retrieved-agent-definitions` contain different weather signatures. Preserve compiled-contract pinning when resuming sessions.
  - Acceptance: the user can identify which weather signature the current session uses before chatting.

- [ ] **Provide an inspectable record of the actual model request.** Add an explicit private local debug export of the final messages, tool specifications, model identity and decoding options after input construction and privacy projection. Hash the actual request sent; current records hash the earlier input before console fields, repair fields and projection are applied. Apply privacy rules and omit credentials.
  - Acceptance: a saved request explains exactly which datetime, source instructions, function descriptions and schemas the model saw, and supports comparison with an Agentforce capture.

- [ ] **Verify prompt and conversation fidelity in real execution.** Exercise the builder and adapter through the actual CLI, Worker, hosted model and encrypted D1 storage. Cover explicit future dates, tomorrow, current/past dates, greetings, missing arguments and follow-up messages. Use actual runtime dates for ongoing tests; keep this captured October 2026 conversation as diagnostic evidence. Check logs and independently query persisted action arguments and state using Wrangler through `jq`.
  - Acceptance: the weather refusal is corrected, action-first behavior holds, a future absolute-date request followed by tomorrow uses the new relative date, and existing live prompt execution still works. A printed call alone does not prove its arguments are correct. Run each implementation's relevant checks before advancing to the next task. Commit and sync verified changes; deploy only if a deployable project was edited.

## Execution verification

- Trusted clock, UTC future→tomorrow arguments, current/past declines, and timezone resume pinning: real hosted CLI execution plus independent Wrangler D1 checks in `/tmp/agentcode-dates-yOwdtl`.
- Interactive timezone setup: actual PTY/TUI run and independent D1 checks in `/tmp/agentcode-live-S0HLJZ`.
- Structured input, full schemas, explicit runtime profiles, and multi-document YAML comparison: real Worker and CLI checks in `/tmp/agentcode-prompt-input-CXU2iK`; ordinary future/tomorrow/past requests verified with hosted reasoning and D1 in `/tmp/agentcode-dates-JRuOG8`.
