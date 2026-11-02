# Ecosystem Security Audit (2026-11-02) — tubot/agentcode

Index report. Per-worker reports: `tubot-sf-data360/security-review/`,
`tubot-laya/security-review/`, `tubot-sf-app/security-review/`,
`tubot-sf-auth/security-review/` (addendum). Prior reports
(sf-auth backend, sf-package, new-panel ZAP, all 2026-10-06) remain
authoritative for their scope except where noted.

## Method

Static review of every worker's routes/bindings/crypto, dependency audit
(`bun audit`), config/secret inventory (names only), and live black-box
probes against staging-backed deployments. Mutations blind-verified via
independent CLI reads; probe artifacts deleted. No mocks for verification;
no real tenant data touched (fake-ID probes only).

## Findings and dispositions

| ID | Severity | Worker | Finding | Status |
|----|----------|--------|---------|--------|
| D2 | Critical | data360 | Unauthenticated tenant-data read + cache poison via ID-only keys | FIXED, deployed `ba1c6a60`, live-verified |
| D1 | Low | data360 | Unauthenticated edge-cache purge | FIXED (service-only), live-verified |
| L1 | Medium | laya | Unauthenticated paid-inference oracle (HTTP) | FIXED (RPC-only), deployed `8f8658d0`, live-verified |
| — | — | sf-app | 27 analyzer hits: 14 suppressed-verified, 13 sfge-DevPreview triaged-safe (engine flakes 13/10/13 run-to-run, proven) | DISPOSITIONED |
| — | — | sf-auth | Delta (browser-echo, origins, registration): controls hold | PASS |
| — | — | proxy | Browser/WS/session/crypto reviewed; ZAP staging 0 FAIL / 64 PASS | PASS |
| — | — | agentcode | Gateway auth/HMAC/rate-limit/queue binding reviewed; ZAP staging 0 FAIL / 65 PASS | PASS |
| — | — | searcher | All-routes HMAC gate + nonce single-use verified by read | PASS |
| — | — | conversation | channelSecret≥32 + sf-auth recheck + team/org pin verified by read | PASS |
| — | — | trust | Bearer-gated (constant-time), capability-UUID vault; HTTP is excess surface, low residual (see below) | PASS with note |
| — | — | panel | TEST_AUTH_SECRET staging-only confirmed live-config; better-auth critical/high advisories unreachable (no OAuth/magic-link/device/proxy features; 2 allowlisted endpoints, capped inputs) | PASS |
| — | — | needle | Not deployed (worker absent); dormant code, agentcode binding commented out | OUT OF LIVE SCOPE |

## Dependency audit

Runtime dep sets clean in practice. All flagged advisories are either
dev-toolchain-only (wrangler→miniflare sharp/undici, vitest, vite) or
unreachable as configured: better-auth critical/high (features disabled),
ajv→fast-uri (no formats plugin loaded, no URI validation), zod-via-
better-auth (endpoints allowlisted + length-capped), patchright
(scripts-only, not in worker bundle). Recommend `bun audit fix` +
better-auth ≥1.7.7 at next maintenance (defense in depth, not urgency).

## Accepted risks and follow-ups

1. Prod/staging release skew (proxy+agentcode prod predate the agent-RPC
   keys): agent turns fail closed on prod until cutover provisions
   AGENT_RPC_KEY/PROXY_AGENT_CALLER_KEY. Fail-closed by design; no action
   except provisioning at cutover.
2. Trust-layer and searcher HTTP surfaces exceed their binding-only
   callers but are credential-gated; consider `workers_dev: false`
   hardening where no HTTP caller will ever exist.
3. sfge DevPreview: pin analyzer version for CI; gate on `pmd:Security`
   (verified 0); re-evaluate on sfge GA.
4. `panel-test-secret-staging.txt` (workspace root): high-entropy file,
   gitignored + untracked — local hygiene note, rotate + delete when done.
5. Local `wrangler d1 execute` (non-remote) fails workerd startup here;
   all D1 evidence used `--remote`.

## Re-run commands

- `bun test` in `tubot-sf-data360` (230) and `tubot-laya` (50 pass/13 skip).
- Anon curl probes in the per-worker reports (expect 401/404).
- `sf code-analyzer run --workspace force-app -r "pmd:Security"` (expect 0).
- ZAP baselines against the two staging health URLs (expect 0 FAIL).
