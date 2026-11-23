// Agentcode LAYA escalate write path: on a handoff turn, resolve the live
// Salesforce MessagingSession for the turn conversation and PATCH the
// escalation fields. Credentials never live here: the caller scope resolves a
// short-lived channel token through the SIGNED tubot-sf-auth RPC
// (getTokenForChannel, caller 'agentcode'), then talks Salesforce REST
// directly with that token. Every failure throws an explicit HttpError
// (auth -> 401/403, missing linkage -> 404, upstream -> 502/503): there is no
// mock or fallback success anywhere on this path.
import { assertOrgId, signRpcArgs, type RpcSignedEnvelope } from '../cli/sf-auth-sign.ts';
import { HttpError, httpError, type GatewayEnv, type PanelIdentity } from './gateway-env.ts';
import { PROXY_CONVERSATION_CHANNEL_PREFIX } from './proxy-turn.ts';
import { QUEUE_NAMING_RE } from '../cli/common.ts';
import type { Store } from '../cli/store.ts';

/** MessagingSession escalation field basenames. Neither the bare nor the
 * tubot__-namespaced spelling is universal (packaged orgs expose only the
 * namespaced twins, unpackaged dev orgs only the bare fields), so the live
 * per-org surface resolves via fieldSurface() and the PATCH keys come from
 * escalateFieldNames(). Hardcoding either spelling 400s on the other. */
export const ESCALATE_FIELD_HUMAN = 'Escalate_To_Human__c';
export const ESCALATE_FIELD_REASON = 'Escalation_Reason__c';
export const ESCALATE_FIELD_QUEUE = 'varTargetQueueName__c';
export const escalateFieldNames = (ns: '' | 'tubot__') => ({
  human: `${ns}${ESCALATE_FIELD_HUMAN}`,
  reason: `${ns}${ESCALATE_FIELD_REASON}`,
  queue: `${ns}${ESCALATE_FIELD_QUEUE}`,
});
/** Salesforce string length on both escalation text fields. Queue names must
 * match exactly (never truncated: a cut queue would misroute); reasons are
 * prose and truncate. */
export const ESCALATE_TEXT_MAX = 255;
export const ESCALATE_RPC_TIMEOUT_MS = 30000;
export const ESCALATE_SF_TIMEOUT_MS = 15000;

export interface EscalateScope {
  teamId: string;
  orgId: string;
  channelId: string;
  conversationId: string;
}

export interface EscalateDecision {
  /** Target queue: visitor-named ("send me to the <name> queue") on an
   * agent-confirmed escalation, else the LAYA verdict channel. Never invented. */
  queueName: string;
  /** Escalation reason, from the decision reasoning when present. */
  reason: string;
}

export interface EscalateResult {
  sessionId: string;
  queueName: string;
}

/** Wire shape of the TubotSfAuthEntrypoint token method (trailing signed
 * envelope, same v2 per-org scheme as the snapshot methods). */
export interface SfAuthTokenBinding {
  getTokenForChannel(
    channelId: string, options: { teamId: string; orgId: string }, signed: RpcSignedEnvelope,
  ): Promise<{ accessToken: string; instanceUrl: string; expiresAt: number; orgId: string; teamId: string }>;
}

/* ------------------------------------------------------- lookup shapes
 * Mirrors 1action-searcher/src/org-probe-inputs.ts: a proxy conversation id
 * is the Salesforce ConversationIdentifier (guid); the MessagingSession row
 * hangs off the resolved Conversation id. Inputs are regex-validated before
 * interpolation, so the SOQL is injection-proof by construction. */

const GUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const SF_ID_RE = /^[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?$/;

export const isConversationGuid = (v: unknown): v is string => typeof v === 'string' && GUID_RE.test(v);
export const isSalesforceId = (v: unknown): v is string => typeof v === 'string' && SF_ID_RE.test(v);

export function conversationResolveSoql(identifier: string): string {
  if (!isConversationGuid(identifier)) throw httpError(400, 'ESCALATE_CONVERSATION_INVALID');
  return `SELECT Id FROM Conversation WHERE ConversationIdentifier = '${identifier}' LIMIT 1`;
}

export function sessionResolveSoql(conversationId: string): string {
  if (!isSalesforceId(conversationId)) throw httpError(400, 'ESCALATE_CONVERSATION_INVALID');
  return `SELECT Id, SessionKey, Status FROM MessagingSession WHERE ConversationId = '${conversationId}' ORDER BY CreatedDate ASC LIMIT 10`;
}

export function parseResolveConversationId(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const records = (body as { records?: unknown }).records;
  if (!Array.isArray(records)) return null;
  const id = (records.find((r) => typeof r === 'object' && r !== null) as { Id?: unknown } | undefined)?.Id;
  return isSalesforceId(id) ? id : null;
}

export function parseResolveSession(body: unknown): { id: string; sessionKey: string | null } | null {
  if (typeof body !== 'object' || body === null) return null;
  const records = (body as { records?: unknown }).records;
  if (!Array.isArray(records)) return null;
  const rows = records.filter(
    (r): r is { Id?: unknown; SessionKey?: unknown; Status?: unknown } =>
      typeof r === 'object' && r !== null && isSalesforceId((r as { Id?: unknown }).Id),
  );
  const row = rows.find((r) => r.Status !== 'Ended') ?? rows[0];
  if (!row || !isSalesforceId(row.Id)) return null;
  return { id: row.Id, sessionKey: typeof row.SessionKey === 'string' ? row.SessionKey : null };
}

/* ------------------------------------------------- decision extraction
 * The queue comes from the escalated turn: LAYA's verdict channel is a fixed
 * routing choice, so it cannot carry arbitrary queue names — the visitor
 * names the queue in the turn input instead ("send me to the <name> queue",
 * matched below) and the agent's escalate=true decision confirms it. No
 * match → the LAYA channel stands (generic handoff). A handoff verdict
 * without a usable record yields null: the caller must skip the write
 * rather than invent a queue. */

export { QUEUE_NAMING_RE };

interface TurnView {
  turn?: { turnOutput?: Record<string, unknown> | null; clientInput?: unknown } | null;
}

export function extractHandoffDecision(view: TurnView | null | undefined): EscalateDecision | null {
  const handoff = view?.turn?.turnOutput?.handoff;
  if (!handoff || typeof handoff !== 'object' || Array.isArray(handoff)) return null;
  const channel = (handoff as { channel?: unknown }).channel;
  if (typeof channel !== 'string' || !channel.trim() || channel.length > 256) return null;
  const input = view?.turn?.clientInput;
  const named = typeof input === 'string' ? input.match(QUEUE_NAMING_RE)?.[1] : undefined;
  const queueName = named ?? channel.trim();
  const reasoning = (handoff as { reasoning?: unknown }).reasoning;
  const reason = typeof reasoning === 'string' && reasoning.trim()
    ? reasoning.trim().slice(0, ESCALATE_TEXT_MAX)
    : `Escalated to ${queueName}`.slice(0, ESCALATE_TEXT_MAX);
  return { queueName, reason };
}

/* ------------------------------------------------------------- sf-auth */

function sfAuthTokenBinding(env: GatewayEnv): { binding: SfAuthTokenBinding; key: string } {
  const binding = env.SF_AUTH as unknown as SfAuthTokenBinding | undefined;
  const key = env.SF_AUTH_CALLER_KEY;
  if (!binding || typeof binding.getTokenForChannel !== 'function'
    || typeof key !== 'string' || key.length < 32) {
    throw httpError(503, 'SF_AUTH_NOT_CONFIGURED');
  }
  return { binding, key };
}

/** Maps sf-auth RPC failures onto explicit statuses. Auth failures surface
 * as 401/403; nothing here ever falls back to a fabricated token. */
function mapRpcError(error: unknown): HttpError {
  if (error instanceof HttpError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (message === 'SF_AUTH_RPC_TIMEOUT') return httpError(503, 'SF_AUTH_TIMEOUT');
  if (message === 'rpc_caller_key_not_configured') return httpError(503, 'SF_AUTH_MISCONFIGURED');
  if (message === 'rpc_org_not_configured') return httpError(400, 'SF_AUTH_SELECTOR_INVALID');
  if (message.includes('rpc_unauthorized')) return httpError(401, 'ESCALATE_UNAUTHORIZED');
  if (message.includes('rpc_caller_key')) return httpError(503, 'SF_AUTH_MISCONFIGURED');
  if (message.includes('channel_not_found')) return httpError(403, 'ESCALATE_FORBIDDEN');
  if (message.includes('invalid_request') || message.includes('invalid_channel_id')) return httpError(400, 'ESCALATE_SCOPE_INVALID');
  return httpError(502, 'SF_AUTH_UPSTREAM_FAILED');
}

/** Races an operation against a timeout plus an optional caller signal.
 * FLK-08: the sf-auth RPC binding has no cancel endpoint, so a timeout
 * cannot stop the underlying call — the loser keeps running. What this
 * fixes is the waiter's side: the timer is always cleared, an aborted or
 * timed-out waiter is released (pre-start aborts never invoke the
 * operation at all), and the late settlement is observed (logged with the
 * caller label) instead of escaping as an unhandled rejection. A late
 * resolve is ignored; a late rejection is swallowed loudly, never silently.
 * Exported for unit tests; production callers go through resolveConnection. */
export async function withTimeout<T>(
  operation: () => Promise<T>, timeoutMs: number, opts?: { signal?: AbortSignal; label?: string },
): Promise<T> {
  if (opts?.signal?.aborted) throw new Error('SF_AUTH_RPC_TIMEOUT');
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Single abort listener (removed in finally): releases the waiter and
  // drops the timer; the in-flight RPC still runs to observed completion.
  let abortReject: ((error: Error) => void) | null = null;
  const onAbort = () => {
    clearTimeout(timer);
    abortReject?.(new Error('SF_AUTH_RPC_TIMEOUT'));
  };
  opts?.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const op = operation();
    let released = false;
    // Observe the loser: a waiter released by timeout/abort leaves the RPC
    // in flight; its eventual settlement must be logged, and a late
    // rejection must not surface as an unhandled rejection. (Attached before
    // the race, so a winning settlement sees released=false and stays quiet.)
    void op.then(
      () => { if (released) console.log(JSON.stringify({ event: 'rpc_late_settle', label: opts?.label ?? 'escalate-rpc', outcome: 'resolved' })); },
      (error) => { if (released) console.log(JSON.stringify({ event: 'rpc_late_settle', label: opts?.label ?? 'escalate-rpc', outcome: 'rejected', error: String((error as Error)?.message ?? error) })); },
    );
    try {
      return await Promise.race([
        op,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('SF_AUTH_RPC_TIMEOUT')), timeoutMs);
        }),
        ...(opts?.signal ? [new Promise<never>((_, reject) => { abortReject = reject; })] : []),
      ]);
    } catch (error) {
      released = true;
      throw error;
    }
  } finally {
    clearTimeout(timer);
    abortReject = null;
    opts?.signal?.removeEventListener('abort', onAbort);
  }
}

export interface ResolvedConnection {
  accessToken: string;
  instanceUrl: string;
}

/** Short-lived channel-token cache (COST-23): every session-create and every
 * escalate write minted a fresh token RPC. Tokens carry upstream expiresAt;
 * the cache honors it minus skew, capped so a far-future or missing expiry
 * can never pin a stale token. Keyed by team+org+channel, so tokens never
 * cross tenants; failures never cache (the throw skips the store). */
// Skew: a cached token must outlive the longest call it authorizes
// (ESCALATE_SF_TIMEOUT_MS 15s per Salesforce round trip, this file) plus
// RPC overhead — 30s covers both with margin.
export const SF_TOKEN_CACHE_SKEW_MS = 30_000;
// Cap: 1/6 of the hour-scale upstream lifetime (SfAuthTokenBinding.expiresAt
// in this file; fixtures mint +3600s), so a revoked token re-mints within
// minutes even when upstream expiry is far out.
export const SF_TOKEN_CACHE_MAX_TTL_MS = 10 * 60_000;
// Cap: matches API_VERSION_CACHE_CAP below — one entry per active channel.
export const SF_TOKEN_CACHE_CAP = 1000;
const connectionCache = new Map<string, { connection: ResolvedConnection; expires: number }>();
/** Test-only reset for the isolate token cache. */
export const resetConnectionCacheForTests = () => { connectionCache.clear(); };
const connectionCacheKey = (scope: EscalateScope) => `${scope.teamId}\0${scope.orgId}\0${scope.channelId}`;

/** Exported for the turn-context verifier: same short-lived channel token,
 * same per-org scoping, no new trust. */
export async function resolveConnection(env: GatewayEnv, scope: EscalateScope, opts?: { signal?: AbortSignal }): Promise<ResolvedConnection> {
  const cacheKey = connectionCacheKey(scope);
  const hit = connectionCache.get(cacheKey);
  if (hit && hit.expires > Date.now()) return hit.connection;
  if (hit) connectionCache.delete(cacheKey);
  const { binding, key } = sfAuthTokenBinding(env);
  let signed: RpcSignedEnvelope;
  try {
    signed = await signRpcArgs(key, scope.orgId, 'getTokenForChannel',
      [scope.channelId, { teamId: scope.teamId, orgId: scope.orgId }]);
  } catch (error) {
    throw mapRpcError(error);
  }
  let token: { accessToken: string; instanceUrl: string; orgId: string; teamId: string; expiresAt?: unknown };
  try {
    token = await withTimeout(
      () => binding.getTokenForChannel(scope.channelId, { teamId: scope.teamId, orgId: scope.orgId }, signed),
      ESCALATE_RPC_TIMEOUT_MS, { ...(opts?.signal ? { signal: opts.signal } : {}), label: 'getTokenForChannel' });
  } catch (error) {
    throw mapRpcError(error);
  }
  // Per-org scoping, enforced locally: the minted token must authorize
  // exactly the requested tenant. A mismatch fails closed (403).
  if (!token || typeof token.accessToken !== 'string' || !token.accessToken
    || token.orgId !== scope.orgId || token.teamId !== scope.teamId) {
    throw httpError(403, 'ESCALATE_FORBIDDEN');
  }
  const instanceUrl = typeof token.instanceUrl === 'string' ? token.instanceUrl.replace(/\/+$/, '') : '';
  let host = '';
  try {
    const parsed = new URL(instanceUrl);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new Error('bad');
    host = parsed.hostname;
  } catch {
    throw httpError(502, 'SF_AUTH_UPSTREAM_FAILED');
  }
  if (!['salesforce.com', 'force.com', 'salesforce.mil'].some((d) => host === d || host.endsWith(`.${d}`))) {
    throw httpError(502, 'SF_AUTH_UPSTREAM_FAILED');
  }
  const connection = { accessToken: token.accessToken, instanceUrl };
  // Cache only live tokens: a missing/non-numeric/past expiresAt skips the
  // store (fail-safe: the token still serves this call, never the next).
  const upstreamTtl = typeof token.expiresAt === 'number' && Number.isFinite(token.expiresAt)
    ? token.expiresAt - Date.now() - SF_TOKEN_CACHE_SKEW_MS : 0;
  const ttl = Math.min(upstreamTtl, SF_TOKEN_CACHE_MAX_TTL_MS);
  if (ttl > 0) {
    if (connectionCache.size >= SF_TOKEN_CACHE_CAP) {
      const oldest = connectionCache.keys().next();
      if (!oldest.done) connectionCache.delete(oldest.value);
    }
    connectionCache.set(cacheKey, { connection, expires: Date.now() + ttl });
  }
  return connection;
}

/* -------------------------------------------------------- salesforce rest */

async function sfFetch(connection: ResolvedConnection, path: string, init?: RequestInit): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(connection.instanceUrl + path, {
      ...init,
      headers: {
        Authorization: 'Bearer ' + connection.accessToken,
        Accept: 'application/json',
        ...(init?.headers ?? {}),
      },
      signal: AbortSignal.timeout(ESCALATE_SF_TIMEOUT_MS),
    });
  } catch {
    throw httpError(503, 'SF_SALESFORCE_UNAVAILABLE');
  }
  return response;
}

/** Field surface probe: packaged orgs expose tubot__-namespaced escalation
 * fields, unpackaged dev orgs the bare twins. Static SOQL (no
 * interpolation); the verdict caches per isolate (fields don't change at
 * runtime). Throws when neither surface exists. */
const fieldSurfaceCache = new Map<string, '' | 'tubot__'>();
/** Test-only reset for the isolate field-surface cache. */
export const resetFieldSurfaceCacheForTests = () => { fieldSurfaceCache.clear(); };
async function fieldSurface(connection: ResolvedConnection, version: string, orgId: string): Promise<'' | 'tubot__'> {
  const hit = fieldSurfaceCache.get(orgId);
  if (hit !== undefined) return hit;
  const body = await sfQuery(connection, version,
    `SELECT QualifiedApiName FROM FieldDefinition WHERE EntityDefinition.QualifiedApiName='MessagingSession' AND QualifiedApiName IN ('tubot__Escalate_To_Human__c','Escalate_To_Human__c')`) as { records?: Array<{ QualifiedApiName?: unknown }> } | null;
  const names = new Set(((body?.records ?? []).map((r) => r?.QualifiedApiName).filter((n): n is string => typeof n === 'string')));
  const ns = names.has('tubot__Escalate_To_Human__c') ? 'tubot__' as const : '' as const;
  if (!names.has(`${ns}Escalate_To_Human__c`)) throw httpError(502, 'SF_ESCALATE_FIELDS_MISSING');
  fieldSurfaceCache.set(orgId, ns);
  return ns;
}

/** Isolate API-version cache: Salesforce releases 3x/year, so re-discovering
 * per session-create (~200ms SF round trip) is pure waste. Keyed by
 * instance URL (same pod = same releases); 24h TTL; failures never cached
 * (the throw below skips the store, so the next call retries live). */
const API_VERSION_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const API_VERSION_CACHE_CAP = 1000;
const apiVersionCache = new Map<string, { version: string; expires: number }>();
/** Test-only reset for the isolate API-version cache. */
export const resetApiVersionCacheForTests = () => { apiVersionCache.clear(); };

/** API version is resolved live from the instance (newest advertised), never
 * baked in. Exported for the turn-context verifier. */
export async function discoverApiVersion(connection: ResolvedConnection): Promise<string> {
  const key = connection.instanceUrl;
  const now = Date.now();
  const hit = apiVersionCache.get(key);
  if (hit && hit.expires > now) return hit.version;
  const response = await sfFetch(connection, '/services/data/');
  if (!response.ok) throw httpError(502, 'SF_VERSION_DISCOVERY_FAILED');
  const body = await response.json().catch(() => null);
  if (!Array.isArray(body)) throw httpError(502, 'SF_VERSION_DISCOVERY_FAILED');
  let best: [number, number] | null = null;
  for (const entry of body) {
    const version = (entry as { version?: unknown })?.version;
    const match = typeof version === 'string' ? version.match(/^(\d+)\.(\d+)$/) : null;
    if (!match) continue;
    const pair: [number, number] = [Number(match[1]), Number(match[2])];
    if (!best || pair[0] > best[0] || (pair[0] === best[0] && pair[1] > best[1])) best = pair;
  }
  if (!best) throw httpError(502, 'SF_VERSION_DISCOVERY_FAILED');
  const version = `v${best[0]}.${best[1]}`;
  if (apiVersionCache.size >= API_VERSION_CACHE_CAP) {
    const oldest = apiVersionCache.keys().next();
    if (!oldest.done) apiVersionCache.delete(oldest.value);
  }
  apiVersionCache.set(key, { version, expires: now + API_VERSION_CACHE_TTL_MS });
  return version;
}

/** Versioned SOQL read with explicit auth mapping. Exported for the
 * turn-context verifier. */
export async function sfQuery(connection: ResolvedConnection, version: string, soql: string): Promise<unknown> {
  const response = await sfFetch(connection, `/services/data/${version}/query?q=${encodeURIComponent(soql)}`);
  if (response.status === 401) throw httpError(401, 'SF_TOKEN_REJECTED');
  if (response.status === 403) throw httpError(403, 'SF_ESCALATE_FORBIDDEN');
  if (!response.ok) throw httpError(502, 'SF_QUERY_FAILED');
  return response.json().catch(() => null);
}

function mapPatchStatus(status: number): never {
  if (status === 401) throw httpError(401, 'SF_TOKEN_REJECTED');
  if (status === 403) throw httpError(403, 'SF_ESCALATE_FORBIDDEN');
  if (status === 404) throw httpError(404, 'ESCALATE_SESSION_NOT_FOUND');
  if (status === 400) throw httpError(400, 'SF_ESCALATE_REJECTED');
  throw httpError(502, 'SF_ESCALATE_FAILED');
}

/* -------------------------------------------------------------- write path */

function validateScope(scope: EscalateScope): void {
  try {
    assertOrgId(scope.orgId);
  } catch {
    throw httpError(400, 'SF_AUTH_SELECTOR_INVALID');
  }
  if (typeof scope.teamId !== 'string' || !scope.teamId || scope.teamId.length > 128) {
    throw httpError(400, 'ESCALATE_SCOPE_INVALID');
  }
  if (typeof scope.channelId !== 'string' || !scope.channelId || scope.channelId.length > 32) {
    throw httpError(400, 'ESCALATE_SCOPE_INVALID');
  }
  if (!isConversationGuid(scope.conversationId) && !isSalesforceId(scope.conversationId)) {
    throw httpError(400, 'ESCALATE_CONVERSATION_INVALID');
  }
}

function validateDecision(decision: EscalateDecision): void {
  if (typeof decision.queueName !== 'string' || !decision.queueName.trim()
    || decision.queueName.length > ESCALATE_TEXT_MAX) {
    // Queue names route work: over-length rejects rather than truncates.
    throw httpError(400, 'HANDOFF_QUEUE_INVALID');
  }
  if (typeof decision.reason !== 'string' || !decision.reason.trim()
    || decision.reason.length > ESCALATE_TEXT_MAX) {
    throw httpError(400, 'HANDOFF_REASON_INVALID');
  }
}

/** Resolves the live MessagingSession for the turn conversation and PATCHes
 * the escalation fields. Single attempt, explicit errors, no fallback. */
export async function escalateToHuman(env: GatewayEnv, scope: EscalateScope, decision: EscalateDecision): Promise<EscalateResult> {
  validateScope(scope);
  validateDecision(decision);
  const connection = await resolveConnection(env, scope);
  const version = await discoverApiVersion(connection);
  const fields = escalateFieldNames(await fieldSurface(connection, version, scope.orgId));
  const conversationId = isSalesforceId(scope.conversationId)
    ? scope.conversationId
    : parseResolveConversationId(await sfQuery(connection, version, conversationResolveSoql(scope.conversationId)));
  if (!conversationId) throw httpError(404, 'ESCALATE_CONVERSATION_NOT_FOUND');
  const resolved = parseResolveSession(await sfQuery(connection, version, sessionResolveSoql(conversationId)));
  if (!resolved) throw httpError(404, 'ESCALATE_SESSION_NOT_FOUND');
  const response = await sfFetch(connection, `/services/data/${version}/sobjects/MessagingSession/${resolved.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      [fields.human]: true,
      [fields.reason]: decision.reason,
      [fields.queue]: decision.queueName,
    }),
  });
  if (response.status !== 200 && response.status !== 201 && response.status !== 204) {
    await response.body?.cancel().catch(() => {});
    console.log(JSON.stringify({ level: 'error', event: 'escalate_patch_failed', status: response.status, sessionId: resolved.id }));
    mapPatchStatus(response.status);
  }
  await response.body?.cancel().catch(() => {});
  console.log(JSON.stringify({ event: 'escalate_patched', sessionId: resolved.id, status: response.status }));
  return { sessionId: resolved.id, queueName: decision.queueName };
}

/* ------------------------------------------------- post-turn hook gating
 * Sessions created by proxyTurn pin (team, namespaced channel, conversation)
 * in gateway_conversations; that pin is the verified SF linkage. The hook
 * fires only for pinned sessions whose script is sfAuth-sourced (the org
 * rides the snapshot source id), so plain HTTP/curl sessions keep byte-
 * identical behavior. */

/** Parses the org from an sfAuth snapshot source id
 * (`sf-auth/{org}/{agent}@{sha}`). Null for local corpus scripts. */
export function parseSfAuthSourceOrg(agentScript: unknown): string | null {
  if (typeof agentScript !== 'string') return null;
  const org = agentScript.match(/^sf-auth\/([A-Za-z0-9]{15,18})\//)?.[1] ?? null;
  if (!org) return null;
  try {
    return assertOrgId(org);
  } catch {
    return null;
  }
}

export interface HookSession {
  id: string;
  agentScript: string;
  context: { channel?: unknown; subject?: unknown };
}

/** Post-turn hook: when a proxy-linked session hands off with an agent
 * queue decision, write the escalation fields. No-ops (no throw, no write)
 * for non-handoff turns, unpinned sessions, and non-sfAuth scripts. A
 * decision WITH a pin always attempts the write: write failures propagate
 * so the turn fails closed instead of reporting a handoff Salesforce never
 * recorded. */
export async function maybeEscalateHandoffTurn(
  env: GatewayEnv, identity: PanelIdentity, session: HookSession, view: TurnView | null | undefined,
): Promise<void> {
  // Skip reasons are logged as bounded codes only (never values) so a
  // handoff verdict that never reaches Salesforce is attributable.
  const skip = (reason: string) => {
    if (view?.turn?.turnOutput?.handoff != null || (view as { sessionStatus?: unknown })?.sessionStatus === 'HANDOFF_PAUSED') {
      console.log(JSON.stringify({ event: 'escalate_hook_skip', reason, session: session?.id ?? null }));
    }
  };
  const decision = extractHandoffDecision(view);
  if (!decision) return skip('no_decision');
  const channel = session?.context?.channel;
  const subject = session?.context?.subject;
  if (typeof channel !== 'string' || !channel || typeof subject !== 'string' || !subject) return skip('no_context');
  // Free gate before the D1 read: local-corpus scripts never carry a proxy
  // pin, so they skip the lookup entirely. The subject column is the WHERE
  // anchor itself, so selecting it back is redundant: narrow to the pin id
  // and reuse the already-known subject below. Same verdicts, fewer reads.
  const org = parseSfAuthSourceOrg(session.agentScript);
  if (!org) return skip('not_sf_auth');
  const pin = await env.STATE.prepare(
    'SELECT gateway_session_id FROM gateway_conversations WHERE tenant = ? AND channel_id = ? AND subject = ?',
  ).bind(identity.teamId, PROXY_CONVERSATION_CHANNEL_PREFIX + channel, subject)
    .first<{ gateway_session_id: string }>();
  if (!pin) return skip('no_pin');
  if (pin.gateway_session_id !== session.id) return skip('pin_mismatch');
  await escalateToHuman(env, {
    teamId: identity.teamId, orgId: org, channelId: channel, conversationId: subject,
  }, decision);
}

/** Best-effort unpause after a post-turn hook failure (the escalate PATCH):
 * the turn already saved the session paused, and paused sessions reject
 * every later turn — without this, one failed PATCH wedges alarm retries
 * (and the visitor) behind HANDOFF_PAUSED forever. Never throws. */
export async function unpauseSessionAfterHookFailure(st: Store, tenant: string, workerSession: string): Promise<void> {
  try {
    const owner = await st.acquire(tenant, workerSession);
    try {
      const s = await st.load(tenant, workerSession);
      if (s.handoff) { delete s.handoff; await st.save(s, owner); }
    } finally { await st.release(tenant, workerSession, owner); }
  } catch { /* best-effort; the caller propagates its own error */ }
}
