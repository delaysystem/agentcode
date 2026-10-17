import { assertCallerKey, assertOrgId, signRpcArgs } from './sf-auth-sign.ts';
import type { SfAuthBinding } from './sf-auth.ts';

/** Turn-start Salesforce token pre-warm (single-purpose, read-only).
 *
 * The first SF dispatch of a turn pays the cold-token cost (JWT sign +
 * OAuth grant + userinfo, ~1s) inside tubot-sf-auth before its first
 * Salesforce call. The token cache is per-isolate, so firing one tiny
 * authenticated call concurrently with the turn's first model call warms
 * the isolate that will most likely serve the later dispatch.
 *
 * The warmed call is `GET /services/data/` (the version root): explicitly
 * allow-listed by the proxy, a sub-kilobyte response, and side-effect
 * free. The response is discarded; only the cached token matters. The
 * caller fires this without awaiting and swallows every outcome, so a
 * slow or failing warmup can never delay or fail the turn.
 */

/** Tenant/org/channel route: the credential lookup needs all three. */
export interface SfWarmupRef { teamId: string; orgId: string; channelId: string }

/** Tenant/org scope: the channel is resolved live via listConnectedOrgs,
 * mirroring the searcher's exactly-one org resolution. */
export interface SfWarmupScope { teamId: string; orgId: string }

/** The real entrypoint carries every method; agentcode's snapshot binding
 * type only declares two, so either shape is accepted and the warmup
 * methods are checked at factory time. */
export interface SfWarmupBindings {
  SF_AUTH?: SfAuthBinding | {
    inspectSalesforce: (...args: unknown[]) => Promise<unknown>;
    listConnectedOrgs: (...args: unknown[]) => Promise<unknown>;
  };
}

const CHANNEL_RE = /^[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?$/;
const WARMUP_REQUESTS = [{ method: 'GET', path: '/services/data/' }];

function assertScope(scope: unknown): SfWarmupScope {
  const s = scope as SfWarmupScope | undefined;
  if (!s || typeof s.teamId !== 'string' || s.teamId.length === 0 || s.teamId.length > 128) {
    throw new Error('rpc_scope_not_configured');
  }
  return { teamId: s.teamId, orgId: assertOrgId(s.orgId) };
}

function assertRef(ref: unknown): SfWarmupRef {
  const scope = assertScope(ref);
  const channelId = (ref as SfWarmupRef).channelId;
  if (typeof channelId !== 'string' || !CHANNEL_RE.test(channelId)) throw new Error('rpc_channel_not_configured');
  return { ...scope, channelId };
}

async function withTimeout<T>(operation: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('SF_WARMUP_TIMEOUT')), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

/**
 * Single choke point for the token pre-warm RPC. Mirrors the
 * signedAuthBinding discipline: the scope-first business args are signed
 * and the envelope appended as the trailing 'signed' arg. Throws
 * synchronously on a missing/short key or a missing wire method, so no
 * unsigned or unroutable warmup can be sent. Single attempt, bounded
 * wait: the caller never awaits the result anyway.
 */
export function signedWarmupBinding(binding: unknown, key: string, opts?: { timeoutMs?: number }) {
  assertCallerKey(key);
  const wire = (binding ?? {}) as Record<string, (...args: unknown[]) => Promise<unknown>>;
  if (typeof wire.inspectSalesforce !== 'function' || typeof wire.listConnectedOrgs !== 'function') {
    throw new Error('rpc_warmup_not_configured');
  }
  const timeoutMs = opts?.timeoutMs ?? 15000;
  const warmToken = async (ref: SfWarmupRef): Promise<void> => {
    const checked = assertRef(ref);
    const signed = await signRpcArgs(key, checked.orgId, 'inspectSalesforce', [checked, WARMUP_REQUESTS]);
    const result = await withTimeout(
      () => wire.inspectSalesforce(checked, WARMUP_REQUESTS, signed) as Promise<Array<{ status: number }>>,
      timeoutMs,
    );
    if (!Array.isArray(result) || !Number.isInteger(result[0]?.status)) throw new Error('SF_WARMUP_RESPONSE_INVALID');
  };
  return {
    warmToken,
    /** Channel-resolving warmup for sessions without a pinned channel.
     * Resolves exactly one (team, org) row and warms its credential;
     * zero or ambiguous rows fail closed with no Salesforce call. */
    warmTokenForOrg: async (scope: SfWarmupScope): Promise<void> => {
      const checked = assertScope(scope);
      const signed = await signRpcArgs(key, checked.orgId, 'listConnectedOrgs', []);
      const rows = await withTimeout(
        () => wire.listConnectedOrgs(signed) as Promise<Array<{ teamId: string; orgId: string; channelId: string }>>,
        timeoutMs,
      );
      if (!Array.isArray(rows)) throw new Error('SF_WARMUP_RESPONSE_INVALID');
      const match = rows.filter(r => r?.orgId === checked.orgId && r?.teamId === checked.teamId);
      if (match.length !== 1) throw new Error('SF_WARMUP_ORG_NOT_FOUND_OR_AMBIGUOUS');
      await warmToken({ teamId: checked.teamId, orgId: checked.orgId, channelId: match[0].channelId });
    },
  };
}

export type SignedWarmupBinding = ReturnType<typeof signedWarmupBinding>;
