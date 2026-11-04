# Committed-secrets sweep (2026-11-04)

**Tool:** gitleaks (docker `zricethezav/gitleaks:latest`, default rules,
`--redact`), full git history of all 19 repos. Raw: 482 hits; triaged below.
No secret values are quoted in this report.

## 1. Confirmed live-shaped secrets — ROTATE (user action)

1. `panel/dev.vars.staging` + `panel/dev.vars.dev` (tracked since split
   commit 9ad7d3e, Oct-13): Stripe test key, Google OAuth client secret,
   Brevo API key, Turnstile secret, AES master key. `panel/` is the
   retired saas-template worker (live Panel is `tubot-new-panel`), but
   its worker still exists on Cloudflare and the credentials may be
   valid. Rotate all five in provider dashboards, then replace file
   contents with placeholders.
2. `astro-stainless` Brevo API key (81-char, high-entropy, identical
   literal in `astro.config.mjs`, `src/lib/brevo.ts`, test scripts).
   Rotate in Brevo dashboard, then remove literals.
3. Historic `SESSION_SECRET` (64-char hex, commit `c51a2ba`, Oct-6, file
   since deleted): value persists in `tubot-sf-auth` history. Cannot
   verify liveness from outside (worker env unreadable) — assume live
   and rotate the session secret.

Scrubbing files without rotating is theater: values remain in history.
Rotate first. History rewrite is NOT authorized — say so explicitly if
wanted after rotation.

## 2. Dead on arrival (no action)

- `1action-searcher` residue JSONs: Salesforce pagination tokens from
  Oct-4 runs (session artifacts, long expired).
- `astro-stainless` Airwallex sandbox invoice URL: sandbox fixture.

## 3. False positives (no action)

- `tubot-sf-app` e2e/.scratch (342 hits): committed LWR framework
  bundles; matches are module hashes. Hygiene debt (33KB-line captures
  should not be committed) but not a leak. Files belong to the peer
  session's Nov-2 commit; flagged, untouched.
- Test fixtures (~100 hits): fixed vectors (`fixed-test-key-*`,
  `00Dxx*` fake IDs) in `*.test.ts`/`*.spec.ts`.
- `tubot-laya` empty-string default + doc comment; Salesforce OAuth
  **client IDs** (public by design) in `jwt.ts` files.

## 4. Clean repos (0 hits)

afx, axiom, n-cel, payments, test-client, tubot-needle.
(`test-client/tubot-sf-proxy/credentials.json` is an empty template —
verified separately.)
