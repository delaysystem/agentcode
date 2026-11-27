// Server-side turn-context verifier: re-resolves the linked-variable values
// a client supplies (EndUserId and friends) against the live Salesforce
// Conversation/MessagingSession/MessagingEndUser, then server truth OVERRIDES
// supplied values. Spoofed, stale, or cross-conversation identifiers cannot
// survive the override. Runs once per session-create (pinned sessions reuse
// genesis vars), never per turn. Reads only; never throws to the caller.
// Availability: verifier failure fails CLOSED on browser (guid) subjects —
// supplied values become explicit nulls (the runtime accepts null-linked and
// degrades per-action) instead of initializing the agent with unproven IDs.
// Non-guid direct-path subjects keep labeled passthrough: no browser is in
// that loop, so the RPC-authenticated caller is the originator.
//
// Snapshot schemas declare linked sources as dotted Salesforce paths
// (linkedTo `@MessagingSession.MessagingEndUserId`, never the developer name),
// and linkedContext matches strictly on that spelling — so truth is emitted
// keyed by the canonical `@SObject.Field` source FIRST, plus developer-name
// aliases for linkedTo==name schemas and spoof verdicts. Clients cannot mint
// dotted keys (every linked key-shape gate from the header component through
// the proxy to parseSuppliedLinked rejects `@`/`.`), so a dotted binding can
// only come from this server read: spoof-less by construction.
import { assert } from '../cli/common.ts';
import { httpError, type GatewayEnv } from './gateway-env.ts';
import {
  conversationResolveSoql, discoverApiVersion, isConversationGuid, isSalesforceId,
  parseResolveConversationId, resolveConnection, sfQuery,
} from './escalate.ts';

export interface TurnContextScope {
  teamId: string;
  orgId: string;
  channelId: string;
  conversationId: string;
}

export interface VerifiedTurnContext {
  /** Merged map: verified keys hold server truth, the rest the supplied values. */
  linked: Record<string, unknown>;
  /** Source keys the server resolved (override applied). */
  verified: string[];
  /** Per-key verdicts (booleans only: never log the values). */
  matched: Record<string, boolean>;
}

/** Persisted spoof-verdict payload (B5): key NAMES + match booleans ONLY.
 * The `linked` map is deliberately absent — its values are Salesforce IDs
 * and must never reach the pin row, logs, or probe read-backs. */
export interface SpoofVerdicts {
  verified: string[];
  matched: Record<string, boolean>;
}

/** Encodes verifier output for the `gateway_conversations.spoof_verdicts`
 * column. Takes verified/matched only, so values cannot leak by construction. */
export function encodeSpoofVerdicts(v: Pick<VerifiedTurnContext, 'verified' | 'matched'>): string {
  return JSON.stringify({ verified: [...v.verified], matched: { ...v.matched } });
}

/** Strict reader for the persisted payload: bounded, shape-checked, null on
 * anything malformed (legacy NULLs, partial writes, hand edits). */
export function decodeSpoofVerdicts(raw: unknown): SpoofVerdicts | null {
  if (typeof raw !== 'string' || !raw || raw.length > 65536) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const { verified, matched } = parsed as Record<string, unknown>;
  if (!Array.isArray(verified) || verified.length > 64
    || !verified.every((k): k is string => typeof k === 'string' && k.length > 0 && k.length <= 128)) return null;
  if (!matched || typeof matched !== 'object' || Array.isArray(matched)) return null;
  const entries = Object.entries(matched);
  if (entries.length > 64
    || !entries.every(([k, v]) => typeof k === 'string' && k.length > 0 && k.length <= 128 && typeof v === 'boolean')) return null;
  return { verified: [...verified], matched: Object.fromEntries(entries) };
}

/** Canonical context keys: every resolved field is emitted under its
 * dotted `@SObject.Field` source (the spelling snapshot schemas declare) plus
 * developer-name aliases. The schema allowlist in linkedContext drops whatever
 * an agent does not declare, so extras here are harmless. Every column below
 * was read from a live row, so an absent or malformed value is VERIFIED
 * ABSENT and emitted as explicit null — never omitted. An omitted key makes
 * linkedContext throw LINKED_BINDING_OR_DEFAULT_INVALID and wedges the turn
 * in agent_pending forever; null binds the schema-demanded variable honestly
 * (guest visitors have no Contact) and the runtime accepts null-linked, so
 * the agent degrades per-action instead of the session never existing. Each
 * alias mirrors exactly one primary source — no value is ever served under a
 * source path it did not come from. */
const shape = (
  conversationId: string, s: Record<string, unknown>, u: Record<string, unknown> | null,
): Record<string, string | null> => {
  const out: Record<string, string | null> = {};
  const id = (keys: string[], v: unknown) => {
    const ok = typeof v === 'string' && /^[A-Za-z0-9]{15,18}$/.test(v);
    for (const key of keys) out[key] = ok ? (v as string) : null;
  };
  const text = (keys: string[], v: unknown) => {
    const ok = typeof v === 'string' && v.length > 0 && v.length <= 256;
    for (const key of keys) out[key] = ok ? (v as string) : null;
  };
  text(['ConversationId'], conversationId);
  id(['@MessagingSession.Id', 'SessionId', 'MessagingSessionId', 'RoutableId'], s['Id']);
  id(['@MessagingSession.MessagingChannelId', 'ChannelId', 'MessagingChannelId'], s['MessagingChannelId']);
  id(['@MessagingSession.MessagingEndUserId', 'EndUserId', 'MessagingEndUserId'], s['MessagingEndUserId']);
  id(['@MessagingSession.EndUserContactId', 'EndUserContactId'], s['EndUserContactId']);
  id(['@MessagingSession.EndUserAccountId', 'EndUserAccountId', 'AccountId'], s['EndUserAccountId']);
  text(['@MessagingSession.EndUserLanguage', 'EndUserLanguage'], s['EndUserLanguage']);
  text(['@MessagingSession.ChannelType', 'ChannelType'], s['ChannelType']);
  text(['@MessagingSession.Status', 'Status'], s['Status']);
  if (u) {
    id(['@MessagingEndUser.Id'], u['Id']);
    id(['@MessagingEndUser.ContactId', 'ContactId'], u['ContactId']);
  }
  return out;
};

/** Session context surface: every field a snapshot linked source maps from
 * the session row. One unverifiable display field (ChannelName) is
 * deliberately absent: a single bad column fails the whole query, and no
 * context mapping reads it. */
const SESSION_FIELDS = ['Id', 'MessagingChannelId', 'MessagingEndUserId',
  'EndUserContactId', 'EndUserAccountId', 'EndUserLanguage', 'ChannelType', 'Status'];

function sessionSoql(conversationSfId: string): string {
  if (!isSalesforceId(conversationSfId)) throw httpError(400, 'TURN_CONTEXT_INVALID');
  return `SELECT ${SESSION_FIELDS.join(', ')} FROM MessagingSession WHERE ConversationId = '${conversationSfId}' ORDER BY CreatedDate ASC LIMIT 10`;
}

/** Folded single-query verify: the session row plus the end-user ContactId
 * via the standard MessagingEndUser relationship, with the conversation
 * resolved by semi-join. One SF round trip instead of three (~500ms saved
 * per session-create, measured live). Same rows (same ORDER/LIMIT), same
 * truth shape; the legacy 3-query sequence below stays as the fallback. */
function foldedSessionSoql(identifier: string): string {
  if (!isConversationGuid(identifier)) throw httpError(400, 'TURN_CONTEXT_INVALID');
  return `SELECT ${SESSION_FIELDS.join(', ')}, MessagingEndUser.ContactId FROM MessagingSession WHERE ConversationId IN (SELECT Id FROM Conversation WHERE ConversationIdentifier = '${identifier}') ORDER BY CreatedDate ASC LIMIT 10`;
}

/** End-user row from the folded nested relationship. Null-equivalent to the
 * legacy separate query: absent/invalid lookup yields null (keys stay
 * supplied), a present lookup with null ContactId yields explicit nulls. */
function nestedEndUser(row: Record<string, unknown>): Record<string, unknown> | null {
  const nested = row['MessagingEndUser'];
  const obj = nested && typeof nested === 'object' && !Array.isArray(nested)
    ? (nested as Record<string, unknown>) : null;
  const endUserId = row['MessagingEndUserId'];
  if (!obj || !isSalesforceId(endUserId)) return null;
  return { Id: endUserId, ContactId: obj['ContactId'] ?? null };
}

/** End-user identity surface: the record behind `@MessagingEndUser.*`
 * sources (agents map ContactId here, not to the session denormalization).
 * Standard fields only, so the query resolves on every org. */
function endUserSoql(endUserId: string): string {
  if (!isSalesforceId(endUserId)) throw httpError(400, 'TURN_CONTEXT_INVALID');
  return `SELECT Id, ContactId FROM MessagingEndUser WHERE Id = '${endUserId}' LIMIT 1`;
}

function firstRecord(body: unknown): Record<string, unknown> | null {
  if (typeof body !== 'object' || body === null) return null;
  const records = (body as { records?: unknown }).records;
  if (!Array.isArray(records)) return null;
  const rows = records.filter((r): r is Record<string, unknown> => typeof r === 'object' && r !== null);
  return rows.find((r) => r['Status'] !== 'Ended') ?? rows[0] ?? null;
}

/** Schema-driven linked parsing (moved from gateway-core so unit tests can
 * import it without the compiler graph). Direct callers stay strict
 * (unknown keys reject); the proxy path passes dropUnknown so the client's
 * full context set allowlists against whatever the agent declares. */
export function linkedContext(variables: Record<string, any>, supplied: unknown, opts?: { dropUnknown?: boolean; dropped?: string[] }) {
  assert(supplied === undefined || (supplied !== null && typeof supplied === 'object' && !Array.isArray(supplied)), 'LINKED_CONTEXT_INVALID');
  const definitions = Object.entries(variables).filter(([, v]) => v.kind === 'linked');
  const sources = new Set(definitions.map(([name, v]) => v.linkedTo || name));
  const values = { ...((supplied ?? {}) as Record<string, unknown>) };
  if (opts?.dropUnknown) {
    for (const name of Object.keys(values)) {
      if (!sources.has(name)) {
        delete values[name];
        opts.dropped?.push(name);
      }
    }
  } else {
    assert(Object.keys(values).every((name) => sources.has(name)), 'LINKED_CONTEXT_UNKNOWN');
  }
  const parsed: Record<string, unknown> = {};
  for (const [name, variable] of definitions) {
    const source = variable.linkedTo || name;
    if (!Object.hasOwn(values, source)) {
      if (variable.default !== undefined) { parsed[source] = variable.default; continue; }
      throw new Error('LINKED_BINDING_OR_DEFAULT_INVALID:' + name);
    }
    const value = values[source];
    if (value === null) { parsed[source] = null; continue; }
    if (typeof value !== 'string') { parsed[source] = value; continue; }
    if (variable.type === 'boolean') {
      assert(value === 'true' || value === 'false', 'LINKED_CONTEXT_INVALID:' + name);
      parsed[source] = value === 'true';
    } else if (['number', 'integer', 'money', 'basis-points'].includes(variable.type)) {
      const number = Number(value);
      assert(Number.isFinite(number), 'LINKED_CONTEXT_INVALID:' + name);
      parsed[source] = number;
    } else if (variable.type === 'object' || variable.type.startsWith('list')) {
      try { parsed[source] = JSON.parse(value); } catch { throw new Error('LINKED_CONTEXT_INVALID:' + name); }
    } else parsed[source] = value;
  }
  return parsed;
}

/** Shape validation for client-supplied linked maps (mirrors the proxy's
 * inbound caps): plain object, bounded keys and values. Rejects, never coerces. */
const LINKED_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
export function parseSuppliedLinked(raw: unknown): Record<string, unknown> | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw httpError(400, 'LINKED_CONTEXT_INVALID');
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 16) throw httpError(400, 'LINKED_CONTEXT_INVALID');
  let total = 0;
  for (const [key, value] of entries) {
    if (!LINKED_KEY_RE.test(key)) throw httpError(400, 'LINKED_CONTEXT_INVALID');
    if (typeof value !== 'string' || value.length > 256) throw httpError(400, 'LINKED_CONTEXT_INVALID');
    total += key.length + value.length;
    if (total > 2048) throw httpError(400, 'LINKED_CONTEXT_INVALID');
  }
  return Object.fromEntries(entries);
}

export async function verifyTurnContext(
  env: GatewayEnv, scope: TurnContextScope, supplied: Record<string, unknown> | undefined,
): Promise<VerifiedTurnContext> {
  const base = supplied ?? {};
  const passthrough = (): VerifiedTurnContext => ({ linked: { ...base }, verified: [], matched: {} });
  const failClosed = (): VerifiedTurnContext => ({
    linked: Object.fromEntries(Object.keys(base).map((k) => [k, null])),
    verified: [], matched: {},
  });
  try {
    // Only ConversationIdentifier guids map safely to a live session; other
    // subjects (direct-path session ids) skip verification, labeled.
    if (!isConversationGuid(scope.conversationId)) return passthrough();
    if (typeof scope.teamId !== 'string' || !scope.teamId || scope.teamId.length > 128) return failClosed();
    if (typeof scope.channelId !== 'string' || !scope.channelId || scope.channelId.length > 32) return failClosed();
    const connection = await resolveConnection(env, {
      teamId: scope.teamId, orgId: scope.orgId,
      channelId: scope.channelId, conversationId: scope.conversationId,
    });
    const version = await discoverApiVersion(connection);
    // Folded single-query fast path; the legacy 3-query sequence fires only
    // when the fold itself errors (org variance), never on empty (a missing
    // session fails closed without wasted queries). Auth failures (401/403)
    // skip the fallback: the legacy queries would fail identically, so fail
    // closed immediately.
    let row: Record<string, unknown> | null;
    let endUser: Record<string, unknown> | null;
    try {
      row = firstRecord(await sfQuery(connection, version, foldedSessionSoql(scope.conversationId)));
    } catch (e) {
      const code = e instanceof Error ? e.message : '';
      if (code === 'SF_TOKEN_REJECTED' || code === 'SF_ESCALATE_FORBIDDEN') throw e;
      console.warn(JSON.stringify({ event: 'verify_fold_fallback' }));
      const conversationSfId = parseResolveConversationId(
        await sfQuery(connection, version, conversationResolveSoql(scope.conversationId)));
      if (!conversationSfId) return failClosed();
      row = firstRecord(await sfQuery(connection, version, sessionSoql(conversationSfId)));
      if (!row) return failClosed();
      endUser = null;
      try {
        const endUserId = row['MessagingEndUserId'];
        if (isSalesforceId(endUserId)) endUser = firstRecord(await sfQuery(connection, version, endUserSoql(endUserId)));
      } catch {
        endUser = null;
      }
      return shapeLinked(base, scope.conversationId, row, endUser);
    }
    if (!row) return failClosed();
    // End-user record rides the folded relationship: an unreadable user
    // (null nested lookup) keeps verified[] honest exactly like the legacy
    // isolated attempt (keys omitted, session truth intact).
    endUser = nestedEndUser(row);
    return shapeLinked(base, scope.conversationId, row, endUser);
  } catch {
    return failClosed();
  }
}

/** Merged-map shaping shared by the folded fast path and the legacy
 * fallback: server truth overrides supplied values, verdicts recorded. */
function shapeLinked(
  base: Record<string, unknown>, conversationId: string,
  row: Record<string, unknown>, endUser: Record<string, unknown> | null,
): VerifiedTurnContext {
  const truth = shape(conversationId, row, endUser);
  const linked: Record<string, unknown> = { ...base };
  const verified: string[] = [];
  const matched: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(truth)) {
    verified.push(key);
    if (key in linked) matched[key] = linked[key] === value;
    linked[key] = value;
  }
  return { linked, verified, matched };
}
