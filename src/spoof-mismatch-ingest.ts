// S1 spoof-mismatch alerting — gateway call-site (panel ingest client).
//
// The panel side (migration 0018, guard + store, ingest + query routes) is
// complete; this module is the only live producer. After a pin-create whose
// server-side verification found mismatched keys, proxyTurn POSTs one
// names-and-counts-only event so the panel alert feed can show it.
//
// Wire contract (mirrors tubot-new-panel/worker/sf-auth-client.ts
// callSelfOAuthAuth, verified by verifySpoofMismatchIngest in
// tubot-new-panel/worker/spoof-mismatch.ts):
//   canonical = `POST\n/internal/security/spoof-mismatch\n<epoch-sec>\n<24-char-nonce>\n<b64url-sha256-of-raw-body>`
//   HMAC-SHA256 under SPOOF_MISMATCH_INTERNAL_KEY, sent as
//   x-tubot-sf-auth-timestamp / -nonce / -signature (±60s skew, nonce
//   single-use). Payload is a strict allowlist: teamId, orgId, channelId,
//   sessionSubject, mismatchedKeys (key NAME strings), verifiedCount.
//   Value-shaped fields are rejected with `values_forbidden` — never send
//   input.linked values here.
//
// Delivery is best-effort by design: reportSpoofMismatch never throws into
// the turn (short timeout, failures logged with counts only).
import { httpError, type GatewayEnv } from './gateway-env.ts';

/** Panel ingest route. Bound into the HMAC canonical string. */
export const SPOOF_MISMATCH_INGEST_PATH = '/internal/security/spoof-mismatch' as const;
/** Ingest POST budget: the alert must never stall session-create. */
const INGEST_TIMEOUT_MS = 3000;
const MIN_KEY_LENGTH = 32;

export interface SpoofMismatchEvent {
  teamId: string;
  orgId: string;
  channelId: string;
  sessionSubject: string;
  mismatchedKeys: string[];
  verifiedCount: number;
}

const encoder = new TextEncoder();

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Sign one ingest event. timestamp/nonce are overridable for byte-compat tests. */
export async function signSpoofMismatchIngest(
  secret: string,
  event: SpoofMismatchEvent,
  opts: { timestamp?: string; nonce?: string } = {},
): Promise<{ headers: Record<string, string>; rawBody: string }> {
  if (!secret || secret.length < MIN_KEY_LENGTH) throw httpError(503, 'spoof_mismatch_unavailable');
  const timestamp = opts.timestamp ?? String(Math.floor(Date.now() / 1000));
  const nonce = opts.nonce ?? base64Url(crypto.getRandomValues(new Uint8Array(18)));
  const rawBody = JSON.stringify(event);
  const bodyDigest = base64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(rawBody))));
  const canonical = `POST\n${SPOOF_MISMATCH_INGEST_PATH}\n${timestamp}\n${nonce}\n${bodyDigest}`;
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const signature = base64Url(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(canonical))));
  return {
    headers: {
      'Content-Type': 'application/json',
      'x-tubot-sf-auth-timestamp': timestamp,
      'x-tubot-sf-auth-nonce': nonce,
      'x-tubot-sf-auth-signature': signature,
    },
    rawBody,
  };
}

/** POST one names-only event to the panel ingest route. Returns true when the
 * panel stored it. Never throws: unconfigured key, timeouts, rejections and
 * transport errors log one counts-only line and resolve false. */
export async function reportSpoofMismatch(env: GatewayEnv, event: SpoofMismatchEvent): Promise<boolean> {
  const secret = env.SPOOF_MISMATCH_INTERNAL_KEY;
  if (!secret || secret.length < MIN_KEY_LENGTH) return false;
  const base = (env.PANEL_BASE_URL ?? 'https://panel.tubot.lat').replace(/\/+$/, '');
  try {
    const { headers, rawBody } = await signSpoofMismatchIngest(secret, event);
    const response = await fetch(base + SPOOF_MISMATCH_INGEST_PATH, {
      method: 'POST', headers, body: rawBody, signal: AbortSignal.timeout(INGEST_TIMEOUT_MS),
    });
    await response.body?.cancel();
    if (!response.ok) {
      console.warn(JSON.stringify({
        event: 'spoof_mismatch_ingest_rejected', status: response.status, keys: event.mismatchedKeys.length,
      }));
      return false;
    }
    return true;
  } catch (err) {
    console.warn(JSON.stringify({
      event: 'spoof_mismatch_ingest_failed',
      detail: err instanceof Error ? err.message.slice(0, 120) : 'unknown',
      keys: event.mismatchedKeys.length,
    }));
    return false;
  }
}
