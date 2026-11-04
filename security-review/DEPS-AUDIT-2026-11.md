# Dependency audit (2026-11-04)

**Method:** `bun audit` per repo (16 JS repos); every high/critical
classified by dependency-chain root as prod (`dependencies`) or dev
(`devDependencies`). Workers run on Cloudflare; only `dependencies`
ship in the bundle.

## 1. Core workers: all highs/criticals dev-only

searcher, conversation, agentcode, laya, needle, auth, data360, proxy,
trust, n-cel: zero prod-reaching high/critical. All findings ride the
wrangler/vite/vitest/playwright/eslint toolchains (undici, sharp,
source-map-js, tar, brace-expansion families) — never bundled, never
shipped. No action.

## 2. Fixed: Panel seroval highs

`tubot-new-panel` carried 3 high seroval `fromJSON` advisories via
solid/tanstack (1.6.7). Sink analysis: the Panel is client-rendered
(static shell, no per-request SSR serialization), so `fromJSON` never
processes server state — vulnerable code present but unwired.
Remediated anyway with an `overrides: {"seroval": "^1.6.11"}` pin
(1.7.7 resolved, 0 seroval advisories). Verified: vitest 418/418,
`vite build` clean. Commit `40c0899` (local; push pending GitHub
access). Deploy to staging+prod still required to take effect.

## 3. Stale deployed side-workers: decommission review (owner decision)

These repos are untouched since the Oct-13 split but still deployed,
with prod-reaching findings including criticals:

- `afx` (worker `tubot`, deployed Sep-16): astro critical RCE (AVIF
  image optimization) + XSS/SSRF highs in prod deps.
- `astro-stainless` (deployed Sep-4): 90 prod-reaching high/critical
  (MCP SDK, Storybook criticals).
- `panel` (deployed Sep-30): 68 prod-reaching (xmldom via mammoth).
  Retired template; live Panel is `tubot-new-panel`.
- `test-client` (deployed Sep-12): 43 prod-reaching via
  @opennextjs/cloudflare. Active repo — confirm whether the
  deployment is still needed by e2e before decommissioning.

Recommendation: decommission unneeded workers rather than patching
rotting templates. Destructive — not done here. (Independent of this,
`panel/` also has committed live-shaped secrets: see
SECRETS-SWEEP-2026-11.md — rotate regardless of decommission.)

## 4. Dormant, never deployed

`payments`: 1 high (zod direct dep, 1 patch behind its fix); worker
`payments` does not exist on the account. Bump on next touch.
