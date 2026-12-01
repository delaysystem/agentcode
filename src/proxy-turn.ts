// Proxy turn entrypoint (wiring step 3): service-binding RPC handler for
// tubot-sf-proxy agent turns. Script resolution goes through the EXISTING
// sfAuth describe-source/snapshot path (createSession), turns run through the
// EXISTING runMessage machinery, and the result reuses the EXISTING LAYA
// handoff verdict. This module holds no turn semantics of its own: no new
// resolution logic, no model path, no trust wrapper changes.
//
// Wire contract (frozen on the proxy side, see
// tubot-sf-proxy/src/contracts.ts + agent-sign.ts):
//   agentTurn(scope, turn, signed) -> { reply, handoff, spans: { agentMs, modelMs, llmCalls, toolRounds, provider?, model? } }
// Scope carries { teamId, orgId, channelId, agentName? } (the registration
// config, signed), turn carries { conversationId, text, requestKey,
// messageId?, channelId?, orgId? }. The trailing envelope is a per-org v2
// signature under caller id 'proxy-agent', verified FIRST like every other
// cross-worker RPC guard.
import { hash } from '../cli/common.ts';
import { assertOrgId, stableJson } from '../cli/sf-auth-sign.ts';
import { HttpError, httpError, type GatewayEnv, type PanelIdentity } from './gateway-env.ts';
import type { CreateSessionInput, GatewaySession } from './gateway-core.ts';
import { reportSpoofMismatch } from './spoof-mismatch-ingest.ts';
import { checkConversationUsage, resolveTeamAi, type OvercapAction } from './team-usage.ts';
import { encodeSpoofVerdicts, parseSuppliedLinked, verifyTurnContext } from './turn-context.ts';

/** Visitor-facing copy for quota denials. No internals: the team learns the
 * remedy (upgrade / add key / contact support) from the Panel/SF UI. */
export const OVER_CAP_REPLY = 'Thanks for your message — we have reached our conversation limit for now. Please try again later.';
export const KEY_REQUIRED_REPLY = 'Thanks for your message — the assistant is unavailable right now. Please try again later.';

/** Caller id the proxy signs proxy->agentcode RPC with. Distinct from the
 * SF_BROKER caller id so per-org keys and envelopes never cross services. */
export const AGENT_RPC_CALLER_ID = 'proxy-agent' as const;
/** Idempotency endpoint label for proxy turns (existing table, RPC namespace). */
export const PROXY_TURN_IDEMPOTENCY_ENDPOINT = 'RPC agentTurn';
/** gateway_conversations.channel_id namespace for proxy pins. Webhook channels
 * store UUIDs there; this prefix can never collide with one. The subject
 * column holds the Salesforce conversation id (the stable pin anchor). */
export const PROXY_CONVERSATION_CHANNEL_PREFIX = 'sf-proxy:';
/** Visitor text bound, mirrored from the proxy contract (AGENT_TEXT_MAX). */
export const PROXY_TURN_TEXT_MAX = 4096;
// Counted-conversation TTL (COST-24): Panel's check-and-count is durable and
// idempotent (rechecks return duplicate:true, never double-count), so an
// isolate may skip rechecks for conversations it already saw counted — the
// recreate-after-404 path that otherwise pays a panel RPC per retry. 1h
// covers recreate bursts after deploys/evictions; isolates recycle in
// minutes-to-hours anyway, so longer buys nothing. Denials and fail-open
// verdicts are never cached (teams upgrade; degraded panels may not count).
export const PROXY_USAGE_COUNTED_TTL_MS = 60 * 60_000;
// Cap: one entry per recently-counted conversation (~100B key); 10k bounds
// the isolate to ~1MB worst case before oldest-evict.
export const PROXY_USAGE_COUNTED_CAP = 10_000;
const countedConversations = new Map<string, number>();
/** Test-only reset for the counted-conversation cache. */
export const resetCountedConversationsForTests = () => { countedConversations.clear(); };
function rememberCounted(key: string): void {
  if (countedConversations.size >= PROXY_USAGE_COUNTED_CAP) {
    const oldest = countedConversations.keys().next();
    if (!oldest.done) countedConversations.delete(oldest.value);
  }
  countedConversations.set(key, Date.now());
}

const TIMESTAMP_RE = /^\d{10}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{24}$/;
const CHANNEL_RE = /^0Mj[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$/;
const TEAM_RE = /^[A-Za-z0-9_-]{1,128}$/;
const TIMESTAMP_SKEW_SECONDS = 60;
const MIN_KEY_LENGTH = 32;
const ORG_KDF_SALT = 'tubot-rpc-org-v1';
/** /run failures that mean "the pin is unusable": recreate once with a new
 * session instead of wedging the conversation forever. HANDOFF_PAUSED is
 * deliberately absent: a handed-off conversation must keep rejecting turns
 * so humans keep it, never silently resurrect agent replies. */
const RECREATABLE_PIN_FAILURES = new Set(['SESSION_NOT_FOUND', 'SESSION_EXPIRED', 'SESSION_BUNDLE_PIN_MISMATCH']);

export interface AgentRpcSignedEnvelope {
  caller: string;
  org?: string;
  timestamp: string;
  nonce: string;
  signature: string;
}

export interface ProxyAgentScope {
  teamId: string;
  orgId: string;
  channelId: string;
  agentName?: unknown;
}

export interface ProxyAgentTurn {
  conversationId: string;
  text: string;
  requestKey: string;
  messageId?: string;
  channelId?: string;
  orgId?: string;
}

export interface ProxyTurnResult {
  reply: string;
  handoff: boolean;
  /** Over-cap agentforce release: the proxy parks silently without submit
   * and native Agentforce routing proceeds. Absent unless released. */
  released?: boolean;
  // Attribution breakdown (proxy passes all four to client timings):
  // modelMs sums modelCall durations (model + its input/output guard
  // scans), llmCalls counts them, toolRounds counts dispatched actions.
  // layaMs/trustMs carry the trust-gate wall maxima, invokeMs the summed
  // SF-side tool invoke durations, sf* the searcher per-leg split, and the
  // phase spans decompose agentMs (batch+session D1, verify/create split,
  // runMessage, idempotency write).
  spans: { agentMs: number; modelMs: number; llmCalls: number; toolRounds: number; provider?: string; model?: string; layaMs?: number; trustMs?: number; invokeMs?: number; sfOrgMs?: number; sfLookupMs?: number; sfDescribeMs?: number; sfInvokeMs?: number; sfDescribeHits?: number; batchMs?: number; sessMs?: number; verifyMs?: number | null; createMs?: number | null; runMs?: number; idemMs?: number; synthesisRejections?: string[] };
  /** Gateway session id backing this conversation (created on first turn).
   * The proxy drops unknown fields; this is for step-4/tests/operators. */
  sessionId: string;
  /** Turn failure code when the turn failed (else null). Error codes only,
   * never values; the proxy drops it, but idempotency rows keep it for ops. */
  failure: string | null;
  /** Last attempted action id + target (else nulls). Action identifiers
   * only, never arguments; for ops attribution of turn failures. */
  action: string | null;
  target: string | null;
}

export interface ProxyTurnInput {
  teamId: string;
  org: string;
  /** Snapshot agent name (sfAuth path). Exactly one of agent/agentScript. */
  agent?: string;
  /** Local corpus script ref (same path as gateway createSession). */
  agentScript?: string;
  channel: string;
  conversationId: string;
  message: string;
  messageId?: string;
  requestKey: string;
  /** Client-collected linked-variable values (headerCustom context). Shape-
   * validated here; verified against live Salesforce before session-create. */
  linked?: Record<string, unknown>;
}

/** Gateway-core session machinery, injected so unit tests can prove the
 * pinning branches without D1/compile/model. Production passes the real
 * createSession/getGatewaySession/runMessage. */
export interface ProxyTurnDeps {
  createSession(env: GatewayEnv, identity: PanelIdentity, input: CreateSessionInput): Promise<any>;
  getGatewaySession(env: GatewayEnv, identity: PanelIdentity, id: string): Promise<any>;
  runMessage(env: GatewayEnv, identity: PanelIdentity, session: any, input: any): Promise<any>;
}

/* ------------------------------------------------- envelope verification */

function equalHash(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

const PROXY_TURN_ENCODER = new TextEncoder();
const AGENT_ORG_KEY_CACHE = new Map<string, CryptoKey>();
const MAX_AGENT_ORG_KEYS = 256;

async function sha256Hex(data: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', PROXY_TURN_ENCODER.encode(data));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function cachedAgentOrgHmacKey(masterKey: string, orgId: string): Promise<CryptoKey> {
  const cacheKey = `${masterKey}\0${orgId}`;
  const hit = AGENT_ORG_KEY_CACHE.get(cacheKey);
  if (hit) return hit;
  const raw = await deriveAgentOrgKey(masterKey, orgId);
  const cryptoKey = await crypto.subtle.importKey('raw', new Uint8Array(raw), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  if (AGENT_ORG_KEY_CACHE.size >= MAX_AGENT_ORG_KEYS) {
    const oldest = AGENT_ORG_KEY_CACHE.keys().next().value;
    if (oldest !== undefined) AGENT_ORG_KEY_CACHE.delete(oldest);
  }
  AGENT_ORG_KEY_CACHE.set(cacheKey, cryptoKey);
  return cryptoKey;
}

async function hmacBase64url(keyOrBytes: Uint8Array | CryptoKey, data: string): Promise<string> {
  const key = keyOrBytes instanceof CryptoKey
    ? keyOrBytes
    : await crypto.subtle.importKey('raw', new Uint8Array(keyOrBytes), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const raw = new Uint8Array(await crypto.subtle.sign('HMAC', key, PROXY_TURN_ENCODER.encode(data)));
  let text = '';
  for (const b of raw) text += String.fromCharCode(b);
  return btoa(text).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

/** Per-org HMAC key: HKDF-SHA256(masterKey, "tubot-rpc-org-v1",
 * "proxy-agent\\n" + orgId). Frozen scheme; do not drift. */
async function deriveAgentOrgKey(masterKey: string, orgId: string): Promise<Uint8Array> {
  const ikm = await crypto.subtle.importKey('raw', PROXY_TURN_ENCODER.encode(masterKey), 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF', hash: 'SHA-256', salt: PROXY_TURN_ENCODER.encode(ORG_KDF_SALT),
      info: PROXY_TURN_ENCODER.encode(`${AGENT_RPC_CALLER_ID}\n${orgId}`),
    },
    ikm, 256);
  return new Uint8Array(bits);
}

/** Usable master keys for the proxy-agent caller: current plus _NEXT rotation
 * overlap. The value MUST equal the proxy worker's SF_AUTH_CALLER_KEY (the
 * proxy signs this RPC with that key); the distinct caller id keeps derived
 * org keys from crossing services. */
export function agentRpcKeys(env: GatewayEnv): string[] {
  const keys = [env.PROXY_AGENT_CALLER_KEY, env.PROXY_AGENT_CALLER_KEY_NEXT]
    .filter((k): k is string => typeof k === 'string' && k.length >= MIN_KEY_LENGTH);
  if (!keys.length) throw httpError(503, 'PROXY_AGENT_NOT_CONFIGURED');
  return keys;
}

/** Guard entrypoint: runs FIRST in the RPC method. Verifies the per-org v2
 * envelope (caller, org, ±60s timestamp, nonce format, HMAC over
 * stableJson(businessArgs)) and binds envelope.org to the scope-first arg.
 * No nonce table: the envelope signs the proxy requestKey, and turns are
 * idempotent on it (see proxyTurn), so a replayed envelope can only replay
 * the identical stored response, never a second turn. */
export async function verifyAgentEnvelope(
  masterKeys: string[], method: string, businessArgs: unknown[], envelope: unknown, nowSec = Math.floor(Date.now() / 1000),
): Promise<{ org: string }> {
  // Direct throws (not a never-closure): tsc narrows `env` nullability and
  // definite assignment off explicit throw sites only.
  const env = envelope as AgentRpcSignedEnvelope | null;
  if (!env || typeof env !== 'object') throw httpError(401, 'rpc_unauthorized');
  if (env.caller !== AGENT_RPC_CALLER_ID) throw httpError(401, 'rpc_unauthorized');
  let org: string;
  try {
    org = assertOrgId(env.org);
  } catch {
    throw httpError(401, 'rpc_unauthorized');
  }
  if (typeof env.timestamp !== 'string' || !TIMESTAMP_RE.test(env.timestamp)
    || Math.abs(nowSec - Number(env.timestamp)) > TIMESTAMP_SKEW_SECONDS) throw httpError(401, 'rpc_unauthorized');
  if (typeof env.nonce !== 'string' || !NONCE_RE.test(env.nonce)) throw httpError(401, 'rpc_unauthorized');
  if (typeof env.signature !== 'string' || !env.signature) throw httpError(401, 'rpc_unauthorized');
  const canonical = `${AGENT_RPC_CALLER_ID}\n${org}\n${method}\n${env.timestamp}\n${env.nonce}\n${await sha256Hex(stableJson(businessArgs))}`;
  for (const master of masterKeys) {
    if (typeof master !== 'string' || master.length < MIN_KEY_LENGTH) continue;
    const signature = await hmacBase64url(await cachedAgentOrgHmacKey(master, org), canonical);
    if (equalHash(signature, env.signature)) {
      const scope = businessArgs[0] as Record<string, unknown> | null;
      if (!scope || typeof scope !== 'object' || scope.orgId !== org) throw httpError(401, 'rpc_unauthorized');
      return { org };
    }
  }
  throw httpError(401, 'rpc_unauthorized');
}

/* ------------------------------------------------------------- validation */

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Validates a normalized proxy-turn input, including the sfAuth-vs-script
 * conflict rule (mirrors createSession: exactly one source selector). */
export function parseProxyTurnInput(raw: unknown): ProxyTurnInput {
  if (!isRecord(raw)) throw httpError(400, 'PROXY_TURN_INVALID');
  if (typeof raw.teamId !== 'string' || !TEAM_RE.test(raw.teamId)) throw httpError(400, 'PROXY_SCOPE_INVALID');
  let org: string;
  try {
    org = assertOrgId(raw.org);
  } catch {
    throw httpError(400, 'SF_AUTH_SELECTOR_INVALID');
  }
  if (typeof raw.channel !== 'string' || !CHANNEL_RE.test(raw.channel)) throw httpError(400, 'PROXY_CHANNEL_INVALID');
  // Conflict rule first, exactly like createSession: both selectors present
  // (non-nullish) is rejected before either is resolved.
  if (raw.agent != null && raw.agentScript != null) throw httpError(400, 'SF_AUTH_SOURCE_CONFLICT');
  let agent: string | undefined;
  let agentScript: string | undefined;
  if (raw.agentScript != null) {
    if (typeof raw.agentScript !== 'string' || !raw.agentScript) throw httpError(400, 'AGENT_SCRIPT_INVALID');
    agentScript = raw.agentScript;
  } else {
    if (raw.agent == null || (typeof raw.agent === 'string' && !raw.agent.trim())) throw httpError(400, 'SF_AGENT_REQUIRED');
    if (typeof raw.agent !== 'string' || raw.agent.length > 160) throw httpError(400, 'SF_AUTH_SELECTOR_INVALID');
    agent = raw.agent;
  }
  if (typeof raw.conversationId !== 'string' || !raw.conversationId.trim() || raw.conversationId.length > 256) {
    throw httpError(400, 'PROXY_TURN_INVALID');
  }
  if (typeof raw.message !== 'string' || !raw.message.trim() || raw.message.length > PROXY_TURN_TEXT_MAX) {
    throw httpError(400, 'PROXY_TURN_INVALID');
  }
  if (raw.messageId !== undefined && (typeof raw.messageId !== 'string' || !raw.messageId.trim() || raw.messageId.length > 256)) {
    throw httpError(400, 'PROXY_TURN_INVALID');
  }
  if (typeof raw.requestKey !== 'string' || !raw.requestKey.trim() || raw.requestKey.length > 256) {
    throw httpError(400, 'PROXY_TURN_INVALID');
  }
  return {
    teamId: raw.teamId, org, ...(agent !== undefined ? { agent } : {}), ...(agentScript !== undefined ? { agentScript } : {}),
    channel: raw.channel, conversationId: raw.conversationId, message: raw.message,
    ...(typeof raw.messageId === 'string' ? { messageId: raw.messageId } : {}), requestKey: raw.requestKey,
    ...(raw.linked !== undefined ? { linked: parseSuppliedLinked(raw.linked) as Record<string, unknown> } : {}),
  };
}

/** Maps the signed proxy wire shape onto a normalized input. The agent name
 * rides the scope (registration-bound on the proxy); a turn's echoed
 * org/channel must be absent or exactly match the scope. */
export function wireToProxyInput(scope: unknown, turn: unknown): ProxyTurnInput {
  if (!isRecord(scope) || !isRecord(turn)) throw httpError(400, 'PROXY_TURN_INVALID');
  if ((turn.orgId !== undefined && turn.orgId !== scope.orgId)
    || (turn.channelId !== undefined && turn.channelId !== scope.channelId)) {
    throw httpError(400, 'PROXY_CHANNEL_INVALID');
  }
  return parseProxyTurnInput({
    teamId: scope.teamId, org: scope.orgId, agent: scope.agentName ?? undefined, channel: scope.channelId,
    conversationId: turn.conversationId, message: turn.text, messageId: turn.messageId, requestKey: turn.requestKey,
    ...(turn.linked !== undefined ? { linked: turn.linked } : {}),
  });
}

/* ----------------------------------------------------------------- result */

/** Shapes the runMessage view into the proxy result. handoff is the LAYA
 * escalate_to_human verdict as materialized by the runtime: the turn output
 * carries conversationalTextGenerator 'laya' plus the handoff record, and the
 * session view flips to HANDOFF_PAUSED. A paused session rejects new turns,
 * so a successful turn that reports a handoff escalated on THIS turn. */
export function shapeProxyTurnResult(
  view: { sessionStatus?: unknown; turn?: { turnOutput?: Record<string, unknown> | null; failure?: unknown; phases?: Record<string, any> } | null },
  meta: { agentMs: number; sessionId: string; phases?: { batchMs: number; sessMs: number; verifyMs: number | null; createMs: number | null; runMs: number; idemMs: number } },
): ProxyTurnResult {
  const output = view?.turn?.turnOutput ?? {};
  const reply = typeof output.conversationalText === 'string' ? output.conversationalText : '';
  const handoff = view?.sessionStatus === 'HANDOFF_PAUSED'
    || output.handoff != null
    || output.conversationalTextGenerator === 'laya';
  const failure = typeof view?.turn?.failure === 'string' ? view.turn.failure : null;
  const rounds = view?.turn?.phases?.phase5_execution_synthesis?.toolRounds;
  const lastRound = Array.isArray(rounds) ? rounds[rounds.length - 1] : undefined;
  const action = typeof lastRound?.selectedAction === 'string' ? lastRound.selectedAction : null;
  const target = typeof lastRound?.invocation?.function === 'string' ? lastRound.invocation.function : null;
  const calls = Array.isArray((view as { turn?: { modelCalls?: unknown } })?.turn?.modelCalls)
    ? (view as { turn: { modelCalls: Array<{ durationMs?: unknown; provider?: unknown; model?: unknown }> } }).turn.modelCalls : [];
  const modelMs = calls.reduce((n, c) => n + (typeof c?.durationMs === 'number' ? c.durationMs : 0), 0);
  // Winning rung: the last model call served the final pass. Short validated
  // strings only; anything else omits the fields rather than leaking shape.
  const last = calls.length ? calls[calls.length - 1] : undefined;
  const rungString = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 96 && /^[A-Za-z0-9_.:@/-]+$/.test(v) ? v : undefined;
  const rung = { provider: rungString(last?.provider), model: rungString(last?.model) };
  // Trust-gate wall cost: moderate + LAYA race pre-turn (max wins the wall),
  // output scans run serially post-model. Max per family; ops only.
  const metrics = Array.isArray((view as { turn?: { integrationMetrics?: unknown } })?.turn?.integrationMetrics)
    ? (view as { turn: { integrationMetrics: Array<{ operation?: unknown; durationMs?: unknown }> } }).turn.integrationMetrics : [];
  const metricMax = (match: (op: string) => boolean) => {
    let best = -1;
    for (const m of metrics) {
      if (typeof m?.operation !== 'string' || !match(m.operation)) continue;
      if (typeof m?.durationMs !== 'number') continue;
      if (m.durationMs > best) best = m.durationMs;
    }
    return best;
  };
  const layaMs = metricMax((op) => op === 'LAYA');
  const trustMs = metricMax((op) => op.startsWith('TRUST'));
  // Tool wall cost: sum of per-invocation SF-side invoke durations.
  const invokeMs = (Array.isArray(rounds) ? rounds : []).reduce((n, r) => {
    const ms = (r as { invocation?: { invokeMs?: unknown } })?.invocation?.invokeMs;
    return n + (typeof ms === 'number' ? ms : 0);
  }, 0);
  const invokeSeen = (Array.isArray(rounds) ? rounds : []).some((r) =>
    typeof (r as { invocation?: { invokeMs?: unknown } })?.invocation?.invokeMs === 'number');
  // Searcher per-leg split: summed across rounds when the searcher reports.
  const splitSum = (key: string) => (Array.isArray(rounds) ? rounds : []).reduce((n, r) => {
    const ms = (r as { invocation?: { dispatchTimings?: Record<string, unknown> } })?.invocation?.dispatchTimings?.[key];
    return n + (typeof ms === 'number' ? ms : 0);
  }, 0);
  const splitSeen = (Array.isArray(rounds) ? rounds : []).some((r) => {
    const dt = (r as { invocation?: { dispatchTimings?: unknown } })?.invocation?.dispatchTimings;
    return !!dt && typeof dt === 'object';
  });
  const sfSplit = splitSeen
    ? { sfOrgMs: splitSum('orgMs'), sfLookupMs: splitSum('lookupMs'), sfDescribeMs: splitSum('describeMs'), sfInvokeMs: splitSum('sfInvokeMs'), sfDescribeHits: splitSum('describeHits') }
    : {};
  // Synthesis validator rejections drive the repair call (the 2nd synthesize
  // on affected turns). Surface the codes only - never arguments or reply text
  // - so ops can find a systematic cause. Short allow-listed error-code shape.
  const decisions = (view as { turn?: { phases?: { phase5_execution_synthesis?: { synthesisDecisions?: unknown } } } })?.turn?.phases?.phase5_execution_synthesis?.synthesisDecisions;
  const synthesisRejections = Array.isArray(decisions)
    ? decisions
        .filter((d): d is { kind?: unknown; rejectionCode?: unknown } => !!d && typeof d === 'object')
        .filter((d) => d.kind === 'rejected' && typeof d.rejectionCode === 'string' && /^[A-Z_]{3,64}$/.test(d.rejectionCode))
        .map((d) => d.rejectionCode as string)
    : [];
  const spans = {
    agentMs: meta.agentMs, modelMs, llmCalls: calls.length, toolRounds: Array.isArray(rounds) ? rounds.length : 0,
    ...(rung.provider ? { provider: rung.provider } : {}), ...(rung.model ? { model: rung.model } : {}),
    ...(meta.phases ? { ...meta.phases } : {}),
    ...(layaMs >= 0 ? { layaMs } : {}), ...(trustMs >= 0 ? { trustMs } : {}),
    ...(invokeSeen ? { invokeMs } : {}),
    ...sfSplit,
    ...(synthesisRejections.length ? { synthesisRejections } : {}),
  };
  return { reply, handoff, spans, sessionId: meta.sessionId, failure, action, target };
}

/* ---------------------------------------------------------- orchestration */

const pinChannelKey = (channel: string) => PROXY_CONVERSATION_CHANNEL_PREFIX + channel;
const idemKey = (requestKey: string) => 'requestKey:' + requestKey;
const idemPayload = (input: ProxyTurnInput) => hash({ conversation: input.conversationId, text: input.message });

/** Runs one proxy turn: resume the pinned session for the conversation (or
 * create + pin a new one) and run the message through it. Sessions are
 * created with the proxy channel label and the conversation id as subject,
 * so identity binding stays stable across turns. */
export async function proxyTurn(
  env: GatewayEnv, identity: PanelIdentity, raw: unknown, deps: ProxyTurnDeps,
): Promise<ProxyTurnResult> {
  const input = parseProxyTurnInput(raw);
  const started = Date.now();
  const channelKey = pinChannelKey(input.channel);
  console.log(JSON.stringify({ event: 'proxy_turn_start', conv: String(input.conversationId).slice(0, 8), text: String(input.message).slice(0, 60), req: String(input.requestKey).slice(0, 8) }));
  // Phase sub-spans (ops telemetry only, same agent_turn_spans line below):
  // batchMs = idempotency+pin read, sessMs = session resume-or-create,
  // verifyMs/createMs = create-path split (null on pinned turns),
  // runMs = runMessage across attempts, idemMs = idempotency write.
  const spans: { batchMs: number; sessMs: number; verifyMs: number | null; createMs: number | null; runMs: number; idemMs: number } =
    { batchMs: 0, sessMs: 0, verifyMs: null, createMs: null, runMs: 0, idemMs: 0 };
  // One D1 round trip for both independent per-turn reads (idempotency +
  // session pin) instead of two sequential queries; same rows either way.
  const tBatch = Date.now();
  const [priorRes, pinRes] = await env.STATE.batch([
    env.STATE.prepare(
      'SELECT payload_hash, response FROM gateway_idempotency WHERE tenant = ? AND idem_key = ? AND endpoint = ?',
    ).bind(identity.teamId, idemKey(input.requestKey), PROXY_TURN_IDEMPOTENCY_ENDPOINT),
    env.STATE.prepare(
      'SELECT gateway_session_id FROM gateway_conversations WHERE tenant = ? AND channel_id = ? AND subject = ?',
    ).bind(identity.teamId, channelKey, input.conversationId),
  ]);
  spans.batchMs = Date.now() - tBatch;
  const prior = (priorRes.results[0] ?? null) as { payload_hash: string; response: string } | null;
  if (prior) {
    if (prior.payload_hash !== idemPayload(input)) throw httpError(400, 'IDEMPOTENCY_CONTENT_MISMATCH');
    return JSON.parse(prior.response) as ProxyTurnResult;
  }
  const pin = (pinRes.results[0] ?? null) as { gateway_session_id: string } | null;
  // Live product path: proxy turns must execute tools through the searcher
  // (real mode). Without an explicit mode, sfAuth snapshots compile to
  // console (auto + legacyxml) and every tool turn returns LOGGED dry-run
  // text ("calling action://... No action output was generated") instead of
  // live outputs. Local-script sessions keep the legacy default.
  const createPinned = async (): Promise<GatewaySession> => {
    // Server-side context verification, inside the create (pin-404 and
    // recreate paths create too): live Salesforce truth overrides the
    // client-supplied map, so spoofed or stale identifiers never initialize
    // an agent. Keys the schema does not declare are dropped at create.
    const tCreate = Date.now();
    const verified = await verifyTurnContext(env, {
      teamId: identity.teamId, orgId: input.org,
      channelId: input.channel, conversationId: input.conversationId,
    }, input.linked);
    spans.verifyMs = (spans.verifyMs ?? 0) + (Date.now() - tCreate);
    const mismatched = Object.entries(verified.matched).filter(([, ok]) => !ok).map(([key]) => key);
    console.log(JSON.stringify({
      event: 'turn_context_verified', verified: verified.verified.length,
      supplied: input.linked ? Object.keys(input.linked).length : 0, mismatched,
      // Resolved source keys only (schema identifiers, never values): a wedge
      // that starves a linked binding shows up here as a missing `@` source.
      keys: verified.verified,
    }));
    const createInput: CreateSessionInput = input.agentScript != null
      ? { agentScript: input.agentScript, channel: input.channel, subject: input.conversationId, layaAuto: true, linked: verified.linked, linkedDropUnknown: true, linkedVerified: verified.verified }
      : { sfAuth: { org: input.org, agent: input.agent as string }, actionMode: 'real', channel: input.channel, subject: input.conversationId, layaAuto: true, linked: verified.linked, linkedDropUnknown: true, linkedVerified: verified.verified };
    const created = await deps.createSession(env, identity, createInput);
    // B5: persist the spoof verdicts on the pin row (key names + booleans
    // only, never values) so a live probe can assert server-truth-won
    // without tailing logs. Recreate paths re-verify and re-pin, so the
    // row always carries the verdicts of the live session-create.
    await env.STATE.prepare(
      'INSERT OR REPLACE INTO gateway_conversations(tenant, channel_id, subject, gateway_session_id, worker_session, spoof_verdicts, created, updated) VALUES(?,?,?,?,?,?,?,?)',
    ).bind(identity.teamId, channelKey, input.conversationId, created.id, created.sessionId, encodeSpoofVerdicts(verified), Date.now(), Date.now()).run();
    // S1: alert the panel feed on spoofed turns (key names + counts only).
    // Best-effort and bounded: never throws into session-create.
    if (mismatched.length > 0) {
      await reportSpoofMismatch(env, {
        teamId: identity.teamId, orgId: input.org, channelId: input.channel,
        sessionSubject: input.conversationId, mismatchedKeys: mismatched,
        verifiedCount: verified.verified.length,
      });
    }
    const createdSession = await deps.getGatewaySession(env, identity, created.id) as GatewaySession;
    spans.createMs = (spans.createMs ?? 0) + (Date.now() - tCreate);
    return createdSession;
  };
  let session: GatewaySession | null = null;
  let pinned = false;
  const tSess = Date.now();
  if (pin) {
    pinned = true;
    try {
      session = await deps.getGatewaySession(env, identity, pin.gateway_session_id) as GatewaySession;
    } catch (e) {
      if (!(e instanceof HttpError) || e.status !== 404) throw e;
    }
  }
  if (!session) {
    // Usage gate: unpinned means a NEW conversation (pinned turns resume and
    // are never recounted — caps count starts, messages are unlimited). The
    // Panel check is atomic and idempotent, so recreate paths and retries
    // cannot double-count. A conversation this isolate already saw counted
    // skips the RPC (COST-24): Panel would answer duplicate:true anyway.
    // Denials return here, before any session exists.
    const countedKey = `${identity.teamId}\0${input.conversationId}`;
    const countedAt = countedConversations.get(countedKey);
    const usage = countedAt !== undefined && Date.now() - countedAt < PROXY_USAGE_COUNTED_TTL_MS
      ? { allowed: true as const, reason: null, duplicate: true, overcapAction: 'reply' as const, failOpen: false }
      : await checkConversationUsage(env, identity.teamId, input.conversationId);
    if (usage.allowed && !usage.failOpen) rememberCounted(countedKey);
    if (!usage.allowed) {
      try {
        console.log(JSON.stringify({
          event: 'conversation_denied', teamId: identity.teamId, channel: input.channel,
          reason: usage.reason, action: usage.overcapAction, failOpen: usage.failOpen,
        }));
      } catch { /* denial telemetry never fails the turn */ }
      return denyOverCap(input, usage.reason, usage.overcapAction, Date.now() - started);
    }
    session = await createPinned();
    pinned = false;
  }
  spans.sessMs = Date.now() - tSess;
  // Pinned-turn key gate: a free team that deletes its key mid-session must
  // not silently burn platform inference. Shaped (not thrown) so the proxy
  // serves it without alarm retries, like every other denial.
  const teamAi = await resolveTeamAi(env, identity.teamId).catch(() => null);
  if (teamAi?.mode === 'byok-required') {
    return {
      reply: KEY_REQUIRED_REPLY, handoff: false,
      spans: { agentMs: Date.now() - started, modelMs: 0, llmCalls: 0, toolRounds: 0 },
      sessionId: session.id, failure: 'TEAM_KEY_REQUIRED', action: null, target: null,
    };
  }
  const message = { ...(input.messageId ? { id: input.messageId } : {}), text: input.message };
  let view;
  const tRun = Date.now();
  console.log(JSON.stringify({ event: 'proxy_turn_run_start', conv: String(input.conversationId).slice(0, 8), pinned, sessMs: spans.sessMs }));
  try {
    view = await deps.runMessage(env, identity, session, message);
    console.log(JSON.stringify({ event: 'proxy_turn_run_done', conv: String(input.conversationId).slice(0, 8), runMs: Date.now() - tRun }));
  } catch (e) {
    const gone = !(e instanceof HttpError) && e instanceof Error && RECREATABLE_PIN_FAILURES.has(e.message);
    if (!pinned || !gone) throw e;
    session = await createPinned();
    view = await deps.runMessage(env, identity, session, message);
  }
  spans.runMs = Date.now() - tRun;
  const result = shapeProxyTurnResult(view, { agentMs: Date.now() - started, sessionId: session.id, phases: spans });
  const tIdem = Date.now();
  await env.STATE.prepare(
    'INSERT OR IGNORE INTO gateway_idempotency(tenant, idem_key, endpoint, payload_hash, status, response, created) VALUES(?,?,?,?,?,?,?)',
  ).bind(identity.teamId, idemKey(input.requestKey), PROXY_TURN_IDEMPOTENCY_ENDPOINT, idemPayload(input), 200, JSON.stringify(result), Date.now()).run();
  spans.idemMs = Date.now() - tIdem;
  // The stored idempotency row keeps idemMs 0 (shaped before the write);
  // the live response carries the measured value.
  result.spans.idemMs = spans.idemMs;
  // One compact span line per turn (ops + durations only, no PII): attributes
  // agent latency (model vs session overhead) for the 15s-reply budget.
  // agentMs keeps its exact original meaning (through runMessage, excluding
  // the idempotency write); the phase sub-spans decompose it + the write.
  try {
    const calls = ((view as { turn?: { modelCalls?: unknown } })?.turn?.modelCalls ?? []) as Array<{ operation?: unknown; durationMs?: unknown; status?: unknown; provider?: unknown; model?: unknown; errorCode?: unknown }>;
    // Failure attribution for ops: turn-level code plus per-call rung +
    // code. Allow-listed error-code shape preferred; otherwise a scrubbed
    // preview (word chars + basic punctuation, 240 chars, no quotes or
    // payload syntax) so free-text failures stay diagnosable.
    const codeString = (v: unknown) => typeof v === 'string' && /^[A-Z0-9_]{3,80}$/.test(v) ? v : undefined;
    const turnFailureRaw = (view as { turn?: { failure?: unknown } })?.turn?.failure;
    const turnFailure = codeString(turnFailureRaw);
    const failurePreview = (() => {
      if (typeof turnFailureRaw !== 'string' || turnFailure) return undefined;
      const scrubbed = turnFailureRaw.replace(/[^A-Za-z0-9 _.:/-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 240);
      return scrubbed || undefined;
    })();
    const rungString = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 96 && /^[A-Za-z0-9_.:@/-]+$/.test(v) ? v : '?';
    const callErrors = calls.filter((c) => c?.status === 'FAILURE').map((c) => `${rungString(c?.provider)}:${rungString(c?.model)}:${codeString(c?.errorCode) ?? 'UNCLASSIFIED'}`).slice(0, 6);
    console.log(JSON.stringify({
      event: 'agent_turn_spans', agentMs: result.spans.agentMs, turnMs: (view as { turn?: { durationMs?: unknown } })?.turn?.durationMs ?? null,
      ...(turnFailure ? { failure: turnFailure } : {}), ...(failurePreview ? { failurePreview } : {}), ...(callErrors.length ? { callErrors } : {}),
      modelMs: calls.reduce((n, c) => n + (typeof c?.durationMs === 'number' ? c.durationMs : 0), 0),
      calls: calls.map((c) => `${String(c?.operation)}:${typeof c?.durationMs === 'number' ? Math.round(c.durationMs) : '?'}${c?.status === 'FAILURE' ? '!' : ''}`).join(','),
      handoff: result.handoff, provider: result.spans.provider ?? null, model: result.spans.model ?? null,
      batchMs: spans.batchMs, sessMs: spans.sessMs, verifyMs: spans.verifyMs, createMs: spans.createMs, runMs: spans.runMs, idemMs: spans.idemMs,
      toolRounds: result.spans.toolRounds, invokeMs: result.spans.invokeMs ?? null,
      sfOrgMs: result.spans.sfOrgMs ?? null, sfLookupMs: result.spans.sfLookupMs ?? null,
      sfDescribeMs: result.spans.sfDescribeMs ?? null, sfInvokeMs: result.spans.sfInvokeMs ?? null,
      layaMs: result.spans.layaMs ?? null, trustMs: result.spans.trustMs ?? null,
      synthesisRejections: result.spans.synthesisRejections ?? [],
    }));
  } catch { /* span logging never fails the turn */ }
  return result;
}

/* ------------------------------------------------------- usage denials */

/** Shapes a quota denial into a turn result. Nothing here throws: denials
 * are final outcomes, not errors, so the proxy serves them without alarm
 * retries. Suspended teams and missing free-tier keys get a graceful
 * unavailable reply (the team learns the remedy in Panel/SF settings);
 * over-cap executes the team's chosen action. Denials write no idempotency
 * row: re-derivation is cheap and stays correct when the team upgrades. */
export function denyOverCap(
  input: ProxyTurnInput,
  reason: 'suspended' | 'needs_key' | 'over_cap' | null,
  action: OvercapAction,
  agentMs: number,
): ProxyTurnResult {
  void input;
  const spans = {
    agentMs, modelMs: 0, llmCalls: 0, toolRounds: 0,
    batchMs: 0, sessMs: 0, verifyMs: null, createMs: null, runMs: 0, idemMs: 0,
  };
  if (reason === 'suspended' || reason === 'needs_key') {
    return { reply: KEY_REQUIRED_REPLY, handoff: false, spans, sessionId: '', failure: reason === 'suspended' ? 'ACCOUNT_SUSPENDED' : 'TEAM_KEY_REQUIRED', action: null, target: null };
  }
  if (action === 'human') {
    // Handoff result reuses the proxy's handoff branch: the bot parks and
    // the conversation stays live for humans. No LAYA escalate write runs
    // (there is no session to stamp); queue assignment follows the
    // subscriber's existing queue monitoring.
    return { reply: '', handoff: true, spans, sessionId: '', failure: 'OVER_CAP_HUMAN', action: null, target: null };
  }
  if (action === 'agentforce') {
    // Release: the proxy parks silently without submit and native
    // Agentforce routing proceeds. Requires an Agentforce-routed channel;
    // on bot-owned channels the visitor simply gets no reply.
    return { reply: '', handoff: false, released: true, spans, sessionId: '', failure: 'OVER_CAP_RELEASED', action: null, target: null };
  }
  return { reply: OVER_CAP_REPLY, handoff: false, spans, sessionId: '', failure: 'OVER_CAP_LIMIT', action: null, target: null };
}

/* ------------------------------------------------------- RPC service method */

/** Stable service user recorded on proxy-created sessions. Tenant isolation
 * is by teamId (from the verified scope) and the pin subject is the SF
 * conversation id, so this user id never routes anything. */
export const PROXY_TURN_SERVICE_USER = 'sf-proxy-rpc';

/** The agentTurn RPC body minus transport: guard FIRST, then wire mapping,
 * then the pinned turn. The WorkerEntrypoint method below is a thin shell
 * over this so unit tests can inject fake session deps. */
export async function agentTurnHandler(
  env: GatewayEnv, scope: unknown, turn: unknown, signed: unknown, deps: ProxyTurnDeps,
): Promise<ProxyTurnResult> {
  await verifyAgentEnvelope(agentRpcKeys(env), 'agentTurn', [scope, turn], signed);
  const input = wireToProxyInput(scope, turn);
  const identity: PanelIdentity = {
    userId: PROXY_TURN_SERVICE_USER, email: '', name: 'SF Proxy RPC', teamId: input.teamId, teamName: '',
  };
  return proxyTurn(env, identity, input, deps);
}

type EntrypointBase = new (...args: any[]) => { ctx: unknown; env: unknown };
let WorkerEntrypointBase: EntrypointBase = class {
  constructor(public ctx: unknown, public env: unknown) {}
};
try {
  // @ts-ignore - cloudflare:workers resolves only under workerd/wrangler
  const cf = await import('cloudflare:workers');
  if (cf?.WorkerEntrypoint) WorkerEntrypointBase = cf.WorkerEntrypoint as unknown as EntrypointBase;
} catch {
  // Non-workerd runtimes (bun/vitest): plain base keeps module import light.
}

/** Service-binding entrypoint the proxy's AGENTCODE binding targets
 * (entrypoint 'AgentTurnBroker'; see tubot-sf-proxy/wrangler.jsonc). Step 4
 * re-exports this from the worker entry module (src/index.ts) so the running
 * worker serves it. */
export class AgentTurnBroker extends WorkerEntrypointBase {
  async agentTurn(scope: unknown, turn: unknown, signed: unknown): Promise<ProxyTurnResult> {
    // Lazy: gateway-core drags the compiler/corpora graph; unit tests import
    // this module without it. Production always resolves the real machinery.
    const core = await import('./gateway-core.ts');
    return agentTurnHandler(this.env as GatewayEnv, scope, turn, signed, {
      createSession: core.createSession, getGatewaySession: core.getGatewaySession, runMessage: core.runMessage,
    });
  }
}
