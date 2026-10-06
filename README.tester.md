# Agent file tester

Start from an AgentScript or linked legacy XML file:

```sh
bun agentcode/tester.ts /path/MyAgent.agent
# Equivalent package command:
bun run --cwd agentcode agentcode:test -- /path/MyAgent.agent
```

The wizard discovers variables, actions and workflows through the actual Worker parser. It asks for the metadata root, parser options, policy, tenant, authenticated subject, channel, linked values, initial mutable values, and User/Organization merge data. Input values use JSON, so strings are quoted and lists/objects retain their types. Constants, protected variables and the message counter cannot be overridden. Existing source defaults remain part of the compiled contract; initial values apply only when a session starts.

The terminal view shows the current status, session ID and conversation. `--ui plain` selects a scrolling transcript. Both modes run the same Worker interpreter and hosted model.

| Command | Result |
| --- | --- |
| `/help` | Show commands and discovered action/workflow names |
| `/state` | Read current variables from persisted D1 state |
| `/status` | Show session status and cumulative outcome |
| `/workflow NAME {"input":"value"}` | Invoke a named workflow with typed inputs |
| `/action NAME {"input":"value"}` | Invoke an exposed action with typed inputs |
| `/save` | Export the current report |
| `/exit` | Close the terminal and Workers |

## Automated conversations

The wizard writes a reusable `setup.json`. Reuse it interactively or supply a conversation:

```sh
bun agentcode/tester.ts --setup /path/results/setup.json
bun agentcode/tester.ts --setup /path/results/setup.json --messages /path/conversation.json
bun agentcode/tester.ts --setup /path/results/setup.json --messages /path/more.json --resume <session-id>
```

A conversation is an array or an object with a `messages` array:

```json
{
  "messages": [
    "Explain what you can help with.",
    {"role": "user", "content": "What information do you need?"},
    {
      "text": "Run the requested procedure.",
      "entry": {"kind": "workflow", "target": "procedure_name", "inputs": {}}
    }
  ]
}
```

Only user messages are executed. Assistant response fixtures are rejected. Message IDs may be supplied for deduplication; otherwise IDs are generated. There is a maximum of 200 supplied messages. Failed turns produce a nonzero process exit code; warnings remain visible in the report, and independent later messages may continue.

A setup profile contains `version: 1`, `source`, `metadataRoot`, `policy` (an object or file path), `tenant`, `context`, and optional `parse`, `messages`, `output`, and `stateDir`. Context contains `mode: "local-live"`, `subject`, `channel`, `linked`, `initialVariables`, and `promptContext` with authorized `User` and `Organization` fields. Paths in a profile resolve relative to that profile; saved profiles use absolute paths and remember their output/state directories. Explicit command-line paths resolve from the working directory.

Fully automated setup also accepts individual files:

```sh
bun agentcode/tester.ts /path/MyAgent.agent --non-interactive \
  --metadata-root /path/metadata --policy /path/policy.json \
  --tenant "$ACTIVE_TENANT" --context /path/context.json \
  --variables /path/initial-variables.json --user-data /path/user-data.json \
  --parse-options '{"sourcePreference":"requested","decodeBase64":false,"warningsAsErrors":true}' \
  --messages /path/conversation.json --out /path/results --ui plain
```

`--setup-only` compiles and saves settings without opening a session. `sourcePreference: "auto"` preserves authoritative AgentScript preference for linked XML; `"requested"` parses the requested XML rather than selecting a sibling `.agent`. Base64 decoding is enabled by default and warnings do not reject compilation unless requested.

## Execution and output

The CLI discovers a sibling `policy.json` when available. Without an explicit policy, it can draft a local policy for native prompt-only agents: no model variable extraction or external action authorization is inferred. Linked variables remain read-only, and string/object/list values are classified private. Legacy XML, connected agents, packages, sensitive actions and confirmation contracts require explicit policy. Registries for grounding sources and connections remain explicit; the wizard does not invent endpoints, tenant access or action results.

Configure `AGENTCODE_STATE_KEY` and Wrangler AI authentication using [the live runner instructions](README.live.md). The CLI uses real hosted AI and local workerd/D1; execution has the same supported action boundaries as the runner. No Worker deployment is needed.

The default output is `.agentcode-tests/<agent-name>` under the working directory, excluded from Git. Output directories use mode 0700 and files use mode 0600. Settings may contain user data; keep them private. Saved settings contain environment references for connection credentials, not credential values. Runtime session content remains encrypted in D1.

Outputs include `setup.json`, `source-description.json`, `policy.json`, `context.json`, `bundle.json`, `diagnostics.json`, `loss-report.json`, `conversation-summary.yaml`, and `result.json`. Summaries redact non-synthetic conversation content. Runtime failures additionally produce `error.json` when the CLI itself fails. Read a saved result's `sessionId` to resume with the same tenant, subject, bundle, state directory and encryption key.

Run `bun run --cwd agentcode test:tester` for real-environment acceptance checks. They verify source discovery and initial values, JSON execution and resume, and the wizard/TUI through an actual PTY. Separate Wrangler CLI queries decrypt persisted sessions to check the resulting state.
