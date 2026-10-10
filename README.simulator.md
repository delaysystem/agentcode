# Local Worker runner

Use [the agent file tester](README.tester.md) for saved profiles, JSON conversations and terminal chat. See [live execution](README.live.md) for prompt templates, workflows, connected Workers, bundles, orchestration and event/cron commands.

Bun reads files and launches Wrangler. Compilation, CEL evaluation, hosted reasoning, encrypted session storage and interpretation run in actual local Workers. The supported providers are Google through Cloudflare AI Gateway and Workers AI. Policies and contexts must use `local-live` execution. Console action stubs remain available in the tester, including durable pause/resume.

Scripted model replies, seeded action fixtures, Mistral and the audit-ledger CLI commands have been removed. Recompile old bundles with a supported provider. Session history, conversation summaries, encrypted storage, integrity verification and erasure remain supported.

Run from the repository root:

```sh
bun run --cwd agentcode agentcode -- help
bun run --cwd agentcode test:live
bun run --cwd agentcode test:console
bun run --cwd agentcode test:continuations
bun run --cwd agentcode test:web
```

Live tests require Wrangler authentication and the private settings described in the tester documentation. They execute hosted models and independently query encrypted D1 state. Model calls incur provider charges.

Keep the encryption key and state directory when restarting a session. Use `--resume <session-id>` to continue; omit `--messages` for interactive chat. Reports contain `conversation-summary.yaml`; session integrity is checked independently of report formatting. Losing the encryption key prevents reading stored sessions. Keep credentials and transcripts out of Git.

The top-level sample Worker is separate from the local tester and runner.
