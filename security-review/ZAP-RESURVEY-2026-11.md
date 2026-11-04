# OWASP ZAP Resurvey — All HTTP Systems (2026-11-04)

**Prepared for:** Salesforce AppExchange security review (supporting evidence)
**Tool:** OWASP ZAP 2.17.0 (`ghcr.io/zaproxy/zaproxy:stable`,
digest `sha256:781a2bda…` — same image as the 2026-10-06 Panel assessment)
**Method:** Unauthenticated baseline (spider + passive) plus active scan
(`zap-baseline.py -m 3 -a`), default policy, no suppressions.

## 1. Results

| System | Staging target | Prod target | High | Med | Low | FAIL |
|---|---|---|---|---|---|---|
| panel | staging-panel.tubot.lat | panel.tubot.lat | 0 | 2* | 0 | 0 |
| proxy | tubot-sf-proxy-staging.*.workers.dev | tubot-sf-proxy.*.workers.dev | 0 | 0 | 3 | 0 |
| gateway | agentcode-gateway-staging.*.workers.dev | ai.tubot.lat | 0 | 0 | 2 | 0 |
| data360 | tubot-sf-data360.*.workers.dev | tubot-sf-data360-production.*.workers.dev | 0 | 0 | 3 | 0 |

`*` Panel Mediums are the two documented accepted risks from the Oct-6
assessment (CSP `style-src 'unsafe-inline'` required by the UI framework;
CSP scheme allowances for same-host WebSocket and IdP avatar images).
Unchanged since; carried forward.

Staging and prod alert sets are identical per system, except prod Panel has
one extra Informational (`Non-Storable Content`, a benign cache-directive
observation on the login redirect). Machine-readable JSONs for all 8 runs
are archived alongside this document (`zap-*-staging.json`, `zap-*-prod.json`).

## 2. Triage

- **API Lows (CORP / HSTS / X-Content-Type-Options missing on proxy,
  gateway, data360).** Accepted risk, no review blocker. These are
  machine-API surfaces with no browser-rendered content: CORP
  `same-origin` would break legitimate cross-site API clients
  (salesforce.com pages fetch the proxy; CORS is the operative control),
  HSTS is a zone-level control on Cloudflare-managed hosts with marginal
  value for non-navigated APIs. `X-Content-Type-Options: nosniff` is
  recommended as a one-line defense-in-depth follow-up per worker, not a
  vulnerability.
- **Informational (7–9 per run).** Same non-actionable classes as Oct-6:
  Sec-Fetch-* request-header echoes, cache-directive notes, Retire.js
  negatives, framework-blob base64 false positives.
- **data360 note:** the Nov-2 unauthenticated tenant-read fix (D2) holds
  under this scan — anonymous `/context` returns 401; no tenant-data
  alert fired.

## 3. Out of ZAP scope (live-proven 2026-11-04)

- `tubot-sf-auth`, `1conversation-api`, `1action-searcher`,
  `tubot-trust-layer`: no public HTTP route (Cloudflare 1042, binding-only).
  Covered by code audit + targeted live probes + unit suites.
- `tubot-laya`: RPC-only — `POST /` → 405, `POST /handoff` → 404
  (L1 lockdown holds). No HTTP API surface to scan.
- `tubot-sf-app` / `tubot-sf-omni` (Apex/LWC): ZAP-inapplicable; covered by
  Salesforce Code Analyzer (`pmd:Security` 0/0 on both trees, Nov-4).

## 4. Reproduction

```
docker run --rm -v /tmp/zap:/zap/wrk:rw -t ghcr.io/zaproxy/zaproxy:stable \
  zap-baseline.py -t <url> -m 3 -a -J <run>.json -r <run>.html -w <run>.md
```
