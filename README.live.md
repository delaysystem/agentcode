# Live execution

Compiler 0.3.0 produces IR version 2; recompile earlier bundles. Set policy `executionMode: "local-live"`, `synthetic: false`, and a `workers-ai` provider. The retained `simulationOnly: true` field describes the local runner boundary. Supply context with `mode: "local-live"`, the authenticated channel subject, and channel name. Live execution rejects action fixtures and scripted reasoning. It runs actual workerd processes, local D1, and hosted Workers AI. Salesforce Apex, Flow and Omni-Channel adapters are outside this runner's supported live actions.

## Prompt templates

Action inputs use explicit policy bindings: `{"model": true}` accepts the declared caller/model parameter; variable and literal bindings retain their existing semantics. Template contracts are checked against the resulting bound arguments.

User and organization merge values come from `context.promptContext.User` and `context.promptContext.Organization`. Supply only authorized session values there; missing fields follow the configured grounding-failure policy.

`prompt://` and `generatePromptResponse://` resolve `.genAiPromptTemplate` or `.genAiPromptTemplate-meta.xml` metadata under the metadata root. Compilation records all versions and selects the published active version, or `promptOptions[actionId].version`. Declared inputs, reference aliases, `{!$Input:...}`, `{!$User...}`, `{!$Organization...}` and provider merge fields are validated and rendered. Template instructions and observed facts feed synthesis. The configured Workers AI model executes the template; XML model metadata is retained as evidence. `promptOptions[actionId].responseField` selects a declared output field for text results. Structured output schemas are validated.

Resolved values ground the generated response. Human-readable scalar merges can be required verbatim with one corrective generation; structured merges remain available as evidence but are treated as internal working information, summarized naturally, and rejected if the full serialized value appears in the reply. Replies speak as the agent and omit variables, merge references, data sources, and retrieval details. `promptOptions[actionId].verbatimMergeExclusions` accepts exact body references to omit from scalar verbatim requirements. The optional `verbatimMergeFallback: "append"` applies only to missing scalar values in text output. Provider parameters not rendered into the body are not included.

Provider definitions resolve through `policy.resolvers`. Each resolver declares a transport, a tenant allowlist, and input/output JSON schemas. HTTP uses HTTPS (loopback HTTP is allowed locally), a credential environment variable, and bounded reads. Service bindings use the same authorization and schema checks. Read-only D1 resolvers require a binding, a tenant-scoped SELECT, and parameters including `$tenant`, which supplies the stored tenant HMAC. `examples/runtime-status` queries the running tenant's actual session count. Its tenant allowlist starts empty; configure the active tenant explicitly.

Grounding failures produce a labeled partial reply and `COMPLETED_WITH_WARNINGS` by default. Policy `failOnGroundingError: true`, or the same per-template option, fails that call. Independent supervisor tasks can still finish; failed dependencies remain blocked.

## Agent procedures and delegation

Named `workflows:` support typed required inputs/outputs, ordered `procedure:` steps, `@inputs` and `@outputs`, and existing `agent`/`prompt` shorthand. Frames isolate intermediate values and return only declared outputs. Orchestrators use a model-generated plan with validated task IDs, dependencies and tool targets. The runtime persists the goal and task results, executes ready tasks, and synthesizes joined results. Default supervisor limits are 24 model calls, 12 dispatches and 180 seconds; policies may lower them.

`bundles:` loads `bundle://name` from a unique matching `.plugin` or `policy.bundleRegistry`. Exported actions, workflows, subagents and connected subagents resolve under `@bundles.alias...`. Nested packages retain namespaces and source spans. Missing, ambiguous and cyclic packages fail compilation. This implements local asset resolution; it does not deploy packages.

`connected_subagent` invokes a separately registered Worker through `policy.connections`. Bearer credentials, tenant authorization, target registration and both contracts are mandatory. Call IDs and encrypted receiver sessions are persisted before execution. Duplicate delivery reuses results; uncertain calls require recovery and never redispatch automatically. Model budgets and delegation depth propagate across Workers. Successful responses run `after_response`. Escalation propagates as a control signal, skips normal return requirements, and records `connected` or `caller` ownership according to `delegate_escalation`. The signal records a requested handoff; it does not establish completion of an external human-routing action.

`trigger:` accepts an event name or five-field UTC cron schedule, a workflow target, and input expressions over `@event`. Event IDs and cron minute IDs deduplicate across restarts and sessions. Reusing an ID with a different payload fails. Cron is a bounded local process without a cloud scheduler or replay of missed minutes.

## Commands

Keep the same encryption key and state directory across invocations. Configure the private `.dev.vars` key and Wrangler authentication as described in [the runner guide](README.simulator.md).

```sh
bun agentcode/launcher.ts workflow --bundle /path/bundle.json \
  --workflow status_report --inputs /path/inputs.json --context /path/context.json \
  --tenant "$ACTIVE_TENANT" --state-dir /path/state --out /path/results
bun agentcode/launcher.ts action --bundle /path/bundle.json \
  --action Status --inputs /path/inputs.json --context /path/context.json \
  --tenant "$ACTIVE_TENANT" --state-dir /path/state --out /path/results
bun agentcode/launcher.ts event --bundle /path/bundle.json --event /path/event.json \
  --context /path/context.json --tenant "$ACTIVE_TENANT" --state-dir /path/state --out /path/results
bun agentcode/launcher.ts cron --bundle /path/bundle.json --duration-ms 60000 \
  --context /path/context.json --tenant "$ACTIVE_TENANT" --state-dir /path/state --out /path/results
bun agentcode/launcher.ts serve --bundle /path/bundle.json --workflow status_report \
  --connection-target agent://runtime-status --secret-env AGENTCODE_CONNECTION_SECRET \
  --duration-ms 60000 --context /path/context.json --tenant "$ACTIVE_TENANT" \
  --state-dir /path/receiver-state --out /path/receiver-results
```

Event JSON requires `id`, `type`, `occurredAt` and `payload`. `serve` prints its endpoint; its secret must contain at least 32 characters. `serve` and `cron` default to 60 seconds and accept at most one hour. Receiver registration supplies its own context and callable workflow, so callers cannot substitute identity or invoke arbitrary targets.

## Real-environment verification

The staging web tester can use a dedicated `SF_AUTH_SNAPSHOT_CALLER_KEY` for saved Salesforce agents. Salesforce Auth must hold the matching `AUTH_CALLER_KEY_AGENTCODE_SNAPSHOTS` secret. Set `CEREBRAS_API_KEY` on the staging web Worker to enable the same first alternate reasoning provider as the staging gateway. The web Worker has its own secret bindings.

Run `bun run --cwd agentcode test:live`. It requires the private encryption key and Wrangler authentication, and uses billable hosted inference. Tests exercise the runtime-status application through actual Worker processes, hosted model execution, D1 grounding, procedures, nested packages, supervisor tasks, authenticated HTTP/service bindings, event/cron delivery, CLI entry points, budgets and escalation. A separate Wrangler CLI process queries and decrypts persisted D1 sessions and turns to verify results. No mocked backend or scripted model response is used by this suite. These checks establish local runner behavior, without claiming Salesforce runtime parity.
