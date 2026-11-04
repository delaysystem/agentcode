# Authenticated assessment — staging Panel (2026-11-04)

**Target:** `https://staging-panel.tubot.lat` (same code/config as prod,
separate secrets/D1). Sessions via staging-only `test-login`
(4h cookies + 15min Bearer, `read write` scope); teams minted:
two synthetic audit teams + sdo2 team. No secret values recorded.

**Method note (honest scope):** this is a targeted authenticated sweep,
not a ZAP authenticated crawl. Session-cookie auth cannot be fed to
`zap-baseline.py` provably (replacer-injection is unverifiable), and
the SPA is a static client shell — the attack surface is the JSON API,
which this sweep covers endpoint-by-endpoint with assertion probes
(scripts in `/tmp`, throwaway by design).

## 1. Auth matrix (all PASS)

`/api/v1/user`, `/channels`, `/proxies`, `/oauth/userinfo`: anon 401,
tampered Bearer [REDACTED], valid 200 JSON, no stack traces.
`/api/v1/subscription`, `/api/v1/team/members`: 503
`account_authority_unavailable` for test teams — downstream Kinde
dependency unavailable in this context; fails closed, no disclosure.

## 2. Tenant isolation (PASS with stated limit)

- List scoping is grant-derived server-side (`WHERE team_id=?` bound
  from the Bearer [REDACTED]; `panelD1.listSalesforceChannels`,
  `proxies` handler). No team/tenant input is trusted from the caller.
- Live: fresh teams list empty; cross-org `channels?orgId=<victim>`
  and `grant-status?orgId=<victim>` return empty, never victim rows.
- LIMIT: all staging teams are row-empty (staging D1 has no activated
  orgs), so cross-read IDOR against SEEDED victim data was not
  executed — seeding needs a real-org activation. Recommended
  follow-up: sacrificial scratch activation on staging, then
  cross-team replays + teardown. Not a finding; a coverage gap.

## 3. OAuth/session boundaries (all PASS)

- Evil `redirect_uri` rejected (no redirect honoring).
- Bogus code exchange 400; random poll id 404 without disclosure.
- Tampered session cookie → `{"authenticated":false}`.
- Session cookies: HttpOnly + Secure + SameSite on all 3; tokens
  unique per mint (39 chars).
- Prod `test-login` 404 (staging-only confirmed live).
- `/api/auth/me` is a public session-status endpoint by design
  (`authenticated:false` anon, no identity fields) — not a bypass.

## 4. Parameter fuzz (10/10 PASS)

XSS, SQLi, traversal, null byte, 5KB oversized, template-injection,
and `null` payloads in `orgId`: no 500s, JSON content-type held, no
unencoded reflection, no stack traces.
