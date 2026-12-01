import { defaultIntegrations, integrationSettings, resolveCreateIntegrations, DEFAULT_SNAPSHOT_HANDOFF_RULES, trustWarmupAllowed, warmTrustPath, type IntegrationSettings } from '../cli/integrations.ts';
// Shared gateway logic: panel auth, script compilation, sessions, stubs,
// channels and webhook delivery. Transport adapters (HTTP, Queue, PartyKit
// room) authenticate callers; everything here is tenant-scoped.
import { timingSafeEqual, createHmac } from 'node:crypto';
import { executeCommand } from '../cli/commands.ts';
import { Store, sessionView } from '../cli/store.ts';
import { readBounded } from '../cli/prompts.ts';
import { assert, bundleCacheKey, hash, IR_VERSION } from '../cli/common.ts';
import { GEMINI_3_5_FLASH_LITE_MODEL, GROQ_QWEN_27B_MODEL, WORKERS_AI_MODELS } from '../cli/providers.ts';
import { validateTimeZone } from '../cli/time-context.ts';
import { evaluateCel, precompileCel } from '../../n-cel/src/index.ts';
import { CEL_ENGINE_VERSION } from '../web/cel-version.gen.ts';
import type { CorpusSource } from '../web/corpora.gen.ts';
// Lazy corpus access lives in ./corpus.ts (memoized module + shared index);
// local-script callers pay the 6MB import on first use only, snapshot turns
// never touch it. Version stays static (tiny).
import { corpusById, corpusIds, loadCorpus } from './corpus.ts';
import { HttpError, attemptMarkTwice, bearerToken, httpError, type GatewayEnv, type PanelIdentity } from './gateway-env.ts';
import { publishSessionEventBestEffort } from './realtime.ts';
export { bearerToken } from './gateway-env.ts';
export { publishSessionEvent, publishSessionEventBestEffort, realtimePublishFailures, resetRealtimePublishFailuresForTests } from './realtime.ts';
import { linkedContext } from './turn-context.ts';
import { resolveTeamAi, throwKeyRequired } from './team-usage.ts';
import { maybeEscalateHandoffTurn, unpauseSessionAfterHookFailure } from './escalate.ts';

/** Resolve the team's inference credentials for one turn and thread them
 * into the command env (TEAM_AI_*): BYOK teams run on their stored key or
 * custom schema (bare primary, no platform ladder); platform teams
 * optionally pin the ladder primary. Free teams without a key are denied
 * here (keyless sessions cannot burn platform inference); transport
 * failures fail open to platform. */
async function envWithTeamAi(env: GatewayEnv, teamId: string): Promise<GatewayEnv> {
  const resolved = await resolveTeamAi(env, teamId).catch(() => null);
  if (!resolved) return env;
  if (resolved.mode === 'byok-required') throwKeyRequired();
  if (resolved.mode === 'byok') {
    return {
      ...env,
      TEAM_AI_PROVIDER: resolved.schema ? 'custom' : resolved.credentials.provider,
      TEAM_AI_KEY: resolved.credentials.apiKey,
      TEAM_AI_MODEL: resolved.credentials.model ?? undefined,
      TEAM_AI_BASE_URL: resolved.credentials.baseUrl ?? undefined,
      TEAM_AI_SCHEMA: resolved.schema ? JSON.stringify(resolved.schema) : undefined,
    };
  }
  if (resolved.platformModel) return { ...env, TEAM_PLATFORM_MODEL: resolved.platformModel };
  return env;
}
import { normalizeOrgId, parseSfAuthSelector, sfSnapshotSource, signedAuthBinding, type SfAgentSummary, type SfAuthBinding } from '../cli/sf-auth.ts';

export { readBounded };

const localCel = {
  precompile: (source: string, id?: string) => Promise.resolve(precompileCel(source, id)),
  evaluate: (source: string, context: Record<string, unknown>) => Promise.resolve(evaluateCel(source, context)),
};
const parseOptions = { sourcePreference: 'auto', decodeBase64: true, warningsAsErrors: false };

export function stateKey(env: GatewayEnv): string {
  const key = env.AGENTCODE_STATE_KEY ?? env.STATE_ENCRYPTION_KEY ?? '';
  if (!/^[0-9a-f]{64}$/i.test(key)) throw httpError(500, 'GATEWAY_STATE_KEY_NOT_CONFIGURED');
  return key;
}

function simEnv(env: GatewayEnv) {
  return {
    ...env, CEL: localCel, CEL_ENGINE_VERSION, HARNESS_SECRET: '', SIMULATION_LOCAL: 'true',
    STATE_ENCRYPTION_KEY: stateKey(env), CONNECTED_CONFIG: 'null', LIVE_CONNECTION_SECRET: '',
  } as unknown as Parameters<typeof executeCommand>[2];
}

async function cmd(env: GatewayEnv, name: string, input: unknown) {
  return executeCommand('/' + name, input, simEnv(env));
}

export const store = (env: GatewayEnv) => new Store(env.STATE, stateKey(env), 'latest');

/* ------------------------------------------------------------------ auth */

const authCache = new Map<string, { identity: PanelIdentity; expires: number }>();

async function tokenCacheKey(token: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Verify a panel Bearer token against the panel userinfo endpoint. */
export async function verifyPanelToken(env: GatewayEnv, token: string): Promise<PanelIdentity | null> {
  if (!token || token.length > 512) return null;
  const cacheKey = await tokenCacheKey(token);
  const cached = authCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.identity;
  const base = (env.PANEL_BASE_URL ?? 'https://panel.tubot.lat').replace(/\/+$/, '');
  let response: Response;
  try {
    response = await fetch(base + '/api/oauth/userinfo', {
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw httpError(503, 'PANEL_AUTH_UNAVAILABLE');
  }
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body.team_id !== 'string' || !body.team_id || typeof body.sub !== 'string' || !body.sub) return null;
  const identity: PanelIdentity = {
    userId: body.sub,
    email: typeof body.email === 'string' ? body.email : '',
    name: typeof body.name === 'string' ? body.name : '',
    teamId: body.team_id,
    teamName: typeof body.team_name === 'string' ? body.team_name : '',
  };
  if (authCache.size > 500) authCache.clear();
  authCache.set(cacheKey, { identity, expires: Date.now() + 60_000 });
  return identity;
}

export async function requireAuth(env: GatewayEnv, request: Request): Promise<PanelIdentity> {
  const token = bearerToken(request);
  if (!token) throw httpError(401, 'UNAUTHORIZED');
  const identity = await verifyPanelToken(env, token);
  if (!identity) throw httpError(401, 'UNAUTHORIZED');
  return identity;
}

/* ---------------------------------------------------------- rate limiting */

const RATE_LIMIT_MAP_MAX = 5_000;
const rateLimits = new Map<string, { windowStart: number; count: number }>();

const TRUST_WARMUP_COOLDOWN_MS = 5 * 60_000;
let lastTrustWarmupAt = 0;

export async function checkRateLimit(_env: GatewayEnv, key: string, limit: number) {
  const windowStart = Math.floor(Date.now() / 60_000);
  if (rateLimits.size > RATE_LIMIT_MAP_MAX) {
    for (const [k, v] of rateLimits) {
      if (v.windowStart < windowStart) rateLimits.delete(k);
    }
    if (rateLimits.size > RATE_LIMIT_MAP_MAX) rateLimits.clear();
  }
  const existing = rateLimits.get(key);
  const count = existing && existing.windowStart === windowStart ? existing.count + 1 : 1;
  rateLimits.set(key, { windowStart, count });
  if (count > limit) throw httpError(429, 'RATE_LIMITED');
}

/* -------------------------------------------------------------- scripts */

export async function resolveScript(raw: unknown): Promise<CorpusSource> {
  const id = typeof raw === 'string' ? raw.trim() : '';
  if (!id || id.length > 512 || id.includes('\\') || id.startsWith('/') || id.split('/').some((p) => p === '..' || p === '')) {
    throw httpError(400, 'AGENT_SCRIPT_INVALID');
  }
  const found = await corpusById(id);
  if (!found) throw httpError(404, 'AGENT_SCRIPT_NOT_FOUND');
  return found;
}

export const listScripts = async () => [...(await corpusIds())];

/* -------------------------------------------- Salesforce saved agents (D1) */

function sfAuth(env: GatewayEnv) {
  const binding = env.SF_AUTH as unknown as SfAuthBinding | undefined;
  const key = env.SF_AUTH_CALLER_KEY;
  if (!binding || typeof key !== 'string' || key.length < 32) throw httpError(503, 'SF_AUTH_NOT_CONFIGURED');
  return signedAuthBinding(binding, key);
}

function sfAuthError(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('agent_snapshot_not_found')) throw httpError(404, 'SF_AGENT_NOT_FOUND');
  if (message.includes('invalid_agent_name') || message.includes('rpc_org_not_configured') || message.includes('sf_auth_selector_invalid') ||
      message.includes('sf_auth_agent_invalid')) throw httpError(400, 'SF_AUTH_SELECTOR_INVALID');
  if (message.includes('agent_snapshot_too_large')) throw httpError(413, 'SF_AGENT_TOO_LARGE');
  if (message.includes('agent_snapshot_integrity_failed')) throw httpError(502, 'SF_AGENT_INTEGRITY_FAILED');
  if (message.includes('rpc_unauthorized') || message.includes('rpc_caller_key')) throw httpError(503, 'SF_AUTH_MISCONFIGURED');
  if (message.includes('SF_AUTH_RPC_TIMEOUT')) throw httpError(503, 'SF_AUTH_TIMEOUT');
  if (message.includes('sf_snapshot_')) throw httpError(502, 'SF_SNAPSHOT_INVALID');
  throw httpError(502, 'SF_AUTH_UPSTREAM_FAILED');
}

/** Saved agents for one org, via signed tubot-sf-auth RPC. Team is always the
 * caller's authenticated identity — never request-supplied. Terminal-usable
 * means complete AND incomplete snapshot jobs: the gateway returns every row
 * upstream reports with no status filtering (readiness is sf-auth's call). */
export async function listSfAgents(env: GatewayEnv, teamId: string, org: unknown): Promise<SfAgentSummary[]> {
  try {
    if (!teamId) throw httpError(500, 'SF_AUTH_SCOPE_FAILED');
    const { org: checked } = parseSfAuthSelector({ org });
    return await sfAuth(env).listAgentSnapshots({ teamId, orgId: checked });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    sfAuthError(error);
  }
}

/** Fetches a saved agent snapshot and builds a synthetic corpus source for it. */
export async function resolveSfScript(env: GatewayEnv, teamId: string, selector: unknown) {
  try {
    if (!teamId) throw httpError(500, 'SF_AUTH_SCOPE_FAILED');
    const { org, agent } = parseSfAuthSelector(selector);
    if (!agent) throw httpError(400, 'SF_AGENT_REQUIRED');
    const snapshot = await sfAuth(env).getAgentSnapshot({ teamId, orgId: org }, agent);
    const built = sfSnapshotSource(snapshot, org);
    return { ...built, sha: snapshot.sha };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    sfAuthError(error);
  }
}

async function sourceMetadata(found: CorpusSource) {
  const { FILES, PROMPT_FILES } = await loadCorpus();
  const metadata = Object.fromEntries(Object.entries(FILES).filter(([path]) => path === found.file || path.startsWith(found.root + '/')));
  const localNames = new Set(Object.keys(metadata).map((path) => path.split('/').at(-1)));
  for (const [path, content] of Object.entries(PROMPT_FILES[found.id.split('/')[0]] ?? {})) {
    if (!localNames.has(path.split('/').at(-1))) metadata[found.root + '/_promptTemplates/' + path] = content;
  }
  return metadata;
}

export type ActionMode = 'auto' | 'console' | 'live' | 'real';

const BUNDLE_MEM_CACHE = new Map<string, { bundle: string; description: string }>();
const BUNDLE_MEM_CACHE_MAX = 32;

function bundleEdgeCache(): Cache | null {
  return typeof caches !== 'undefined' && (caches as unknown as { default?: Cache }).default
    ? (caches as unknown as { default: Cache }).default
    : null;
}

function bundleCacheRequest(id: string): Request {
  return new Request(`https://bundle-cache.internal/${encodeURIComponent(id)}`);
}

function setBundleMemCache(cacheKey: string, entry: { bundle: string; description: string }) {
  if (!BUNDLE_MEM_CACHE.has(cacheKey) && BUNDLE_MEM_CACHE.size >= BUNDLE_MEM_CACHE_MAX) {
    const oldest = BUNDLE_MEM_CACHE.keys().next().value;
    if (oldest !== undefined) BUNDLE_MEM_CACHE.delete(oldest);
  }
  BUNDLE_MEM_CACHE.set(cacheKey, entry);
}

async function putBundleEdgeCache(cacheKey: string, entry: { bundle: string; description: string }) {
  const edge = bundleEdgeCache();
  if (!edge) return;
  await edge.put(
    bundleCacheRequest(cacheKey),
    new Response(JSON.stringify(entry), {
      headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=3600, immutable' },
    })
  ).catch(() => undefined);
}

export async function compileFor(env: GatewayEnv, found: CorpusSource, requestedMode?: string, opts?: { metadata?: Record<string, string>; contentHash?: string; excludedReferences?: string[] }) {
  const providerKind: string = env.GATEWAY_PROVIDER ?? 'groq';
  if (providerKind !== 'google' && providerKind !== 'google-direct' && providerKind !== 'groq' && providerKind !== 'workers-ai') throw httpError(500, 'GATEWAY_PROVIDER_INVALID');
  const bundled = found.policy ? structuredClone(found.policy) : undefined;
  const actionMode = (requestedMode ?? (bundled ? (bundled.actionMode === 'console' ? 'console' : bundled.actionMode === 'real' ? 'real' : 'live') : 'auto')) as ActionMode;
  if (!['auto', 'console', 'live', 'real'].includes(actionMode)) throw httpError(400, 'ACTION_MODE_INVALID');
  // Snapshot turns skip the corpus import entirely (contentHash + metadata
  // injected); local-script turns load it for the cache key + file map.
  const contentHash = opts?.contentHash ?? hash((await loadCorpus()).FILES[found.file] ?? '');
  const cacheKey = bundleCacheKey({ source: found.id, content: contentHash, actionMode, provider: providerKind, celEngine: CEL_ENGINE_VERSION, irVersion: IR_VERSION });
  const memHit = BUNDLE_MEM_CACHE.get(cacheKey);
  if (memHit) return { bundle: JSON.parse(memHit.bundle), description: JSON.parse(memHit.description), actionMode };
  const edge = bundleEdgeCache();
  if (edge) {
    const edgeRes = await edge.match(bundleCacheRequest(cacheKey)).catch(() => undefined);
    if (edgeRes) {
      const edgeHit = await edgeRes.json<{ bundle: string; description: string }>().catch(() => null);
      if (edgeHit?.bundle && edgeHit?.description) {
        setBundleMemCache(cacheKey, edgeHit);
        return { bundle: JSON.parse(edgeHit.bundle), description: JSON.parse(edgeHit.description), actionMode };
      }
    }
  }
  const cached = await env.STATE.prepare('SELECT bundle, description FROM gateway_bundles WHERE cache_key = ?').bind(cacheKey)
    .first<{ bundle: string; description: string }>().catch(() => null);
  if (cached) {
    setBundleMemCache(cacheKey, cached);
    await putBundleEdgeCache(cacheKey, cached);
    return { bundle: JSON.parse(cached.bundle), description: JSON.parse(cached.description), actionMode };
  }
  // Synthetic sources (Salesforce snapshots) inject their file map; corpus sources read the build-time bundle.
  const metadata = opts?.metadata ?? await sourceMetadata(found);
  const effectiveParseOptions = opts?.excludedReferences?.length ? { ...parseOptions, excludedReferences: opts.excludedReferences } : parseOptions;
  let policy = bundled;
  const description0 = await cmd(env, 'describe-source', {
    source: found.file, metadataRoot: found.root, metadata,
    policy, parseOptions: effectiveParseOptions, actionMode,
  });
  if (!description0.description) throw httpError(400, 'SOURCE_PARSE_REJECTED');
  policy ??= description0.policy;
  if (!policy) throw httpError(400, (description0.policyError ?? 'EXPLICIT_POLICY_REQUIRED') + ': source has no bundled policy');
  if (actionMode === 'console') { policy.actionMode = 'console'; policy.synthetic = true; }
  if (actionMode === 'live') { delete policy.actionMode; policy.synthetic = false; }
  if (actionMode === 'real') { policy.actionMode = 'real'; policy.synthetic = false; }
  policy.budgets = { ...policy.budgets, phaseTimeoutMs: policy.budgets?.phaseTimeoutMs ?? 180_000 };
  if (providerKind === 'workers-ai' && !policy.provider.model && env.WORKERS_AI_MODEL) {
    if (!(WORKERS_AI_MODELS as readonly string[]).includes(env.WORKERS_AI_MODEL)) throw httpError(500, 'WORKERS_AI_MODEL_INVALID');
    policy = { ...policy, provider: { ...policy.provider, model: env.WORKERS_AI_MODEL } };
  }
  policy.provider = providerKind === 'google'
    ? { ...policy.provider, kind: 'google', model: GEMINI_3_5_FLASH_LITE_MODEL }
    : providerKind === 'google-direct'
      ? { ...policy.provider, kind: 'google-direct', model: GEMINI_3_5_FLASH_LITE_MODEL }
      : providerKind === 'groq'
        ? { ...policy.provider, kind: 'groq', model: GROQ_QWEN_27B_MODEL }
        : { ...policy.provider, kind: 'workers-ai' };
  const compiled = await cmd(env, 'compile', { source: found.file, metadataRoot: found.root, metadata, policy, parseOptions: effectiveParseOptions });
  if (!compiled.bundle) {
    throw httpError(400, 'COMPILATION_REJECTED: ' + JSON.stringify(compiled.diagnostics?.filter((d: { severity: string }) => d.severity === 'error') ?? []));
  }
  const bundleJson = JSON.stringify(compiled.bundle);
  const descriptionJson = JSON.stringify(description0.description);
  await env.STATE.prepare('INSERT OR REPLACE INTO gateway_bundles(cache_key, source_id, bundle_hash, bundle, description, updated) VALUES(?,?,?,?,?,?)')
    .bind(cacheKey, found.id, compiled.bundle.bundleHash, bundleJson, descriptionJson, Date.now()).run();
  const entry = { bundle: bundleJson, description: descriptionJson };
  setBundleMemCache(cacheKey, entry);
  await putBundleEdgeCache(cacheKey, entry);
  return { bundle: compiled.bundle, description: description0.description, actionMode };
}

/* ------------------------------------------------------------- sessions */

/* linkedContext lives in ./turn-context.ts (imported above): schema-driven
 * parsing for session-create and event delivery. */

const describeBundle = (bundle: any) => ({
  source: bundle.source, actions: Object.keys(bundle.policy.actions),
  subagents: (bundle.policy.subagents ?? []).map((s: any) => s.id),
  topics: (bundle.policy.topics ?? []).map((t: any) => t.id),
  actionMode: bundle.policy.actionMode, provider: bundle.policy.provider,
});

export interface GatewaySession {
  id: string; workerSession: string; bundle: any; tenant: string; context: any; request: any; agentScript: string;
}

export async function getGatewaySession(env: GatewayEnv, identity: PanelIdentity, id: string): Promise<GatewaySession> {
  let saved;
  try {
    saved = await store(env).registration(id);
  } catch {
    throw httpError(404, 'SESSION_NOT_FOUND');
  }
  if (saved.tenant !== identity.teamId) throw httpError(403, 'TENANT_FORBIDDEN');
  // Salesforce adapter owner guard disabled with Needle; existing tenant authorization applies.
  // if(typeof saved.value.userId==='string' && saved.value.userId!==identity.userId)throw httpError(403,'SESSION_USER_FORBIDDEN');
  const request = saved.value.request;
  return { id, workerSession: saved.session, tenant: saved.tenant, bundle: request.bundle, context: request.context, request, agentScript: saved.value.agentScript };
}

async function snapshot(env: GatewayEnv, session: GatewaySession) {
  const s = await store(env).load(session.tenant, session.workerSession);
  return {
    id: session.id, sessionId: session.workerSession, agentScript: session.agentScript,
    bundle: describeBundle(session.bundle), ...sessionView(s, session.bundle),
  };
}

function updateView(session: GatewaySession, result: any) {
  const turn = result.turns?.at(-1) ?? result.initTurn;
  const { turns, initTurn, sessionId, ...view } = result;
  return {
    id: session.id, sessionId: session.workerSession, agentScript: session.agentScript,
    bundle: describeBundle(session.bundle), ...view, ...(turn ? { turn } : {}),
    ...(turns ? { turns } : {}), ...(initTurn ? { initTurn } : {}),
  };
}

export interface CreateSessionInput {
  integrations?: Partial<IntegrationSettings>;
  agentScript?: unknown; actionMode?: string; subject?: string; channel?: string;
  timeZone?: string; linked?: unknown; mockWait?: boolean; initialVariables?: Record<string, unknown>;
  /** Salesforce saved-agent selector `{ org, agent }`: exactly one of agentScript/sfAuth. */
  sfAuth?: unknown;
  /** Explicit org for real-mode local-script sessions (sfAuth sessions use the selector org). */
  sfOrg?: unknown;
  /** Auto-enable LAYA handoff when the compiled bundle carries routing rules.
   * Proxy turns set this: Salesforce-linked sessions must be able to hand
   * off (which PATCHes the MessagingSession row), while rule-less bundles
   * keep legacy behavior. An explicit `integrations.laya` always wins. */
  layaAuto?: boolean;
  /** Drop supplied linked keys the schema does not declare (proxy turns:
   * the client sends the full context set, the schema allowlists). Direct
   * callers stay strict (unknown keys reject). */
  linkedDropUnknown?: boolean;
  /** Source keys whose values were server-verified (proxy turns). Recorded
   * on variable provenance; absent on legacy/direct paths. */
  linkedVerified?: string[];
}

export async function createSession(env: GatewayEnv, identity: PanelIdentity, input: CreateSessionInput, scriptFromHeader?: string | null) {
  const scriptRef = input.agentScript ?? scriptFromHeader ?? undefined;
  if (input.sfAuth != null && scriptRef !== undefined) throw httpError(400, 'SF_AUTH_SOURCE_CONFLICT');
  const csStart = Date.now();
  const csMark = (phase: string) => { try { console.log(JSON.stringify({ event: 'create_phase', phase, ms: Date.now() - csStart, subject: typeof input.subject === 'string' ? input.subject.slice(0, 8) : null })); } catch {} };
  let found: CorpusSource;
  let sfSource: { metadata: Record<string, string>; sha: string; excludedReferences: string[] } | undefined;
  if (input.sfAuth != null) {
    const resolved = await resolveSfScript(env, identity.teamId, input.sfAuth);
    csMark('resolveSfScript');
    found = resolved.source;
    sfSource = resolved;
  } else {
    found = await resolveScript(scriptRef);
    csMark('resolveScript');
  }
  const subject = typeof input.subject === 'string' && input.subject.trim() ? input.subject.trim().slice(0, 256) : identity.userId;
  const channel = typeof input.channel === 'string' && input.channel.trim() ? input.channel.trim().slice(0, 128) : 'curl';
  const { bundle, description } = await compileFor(env, found, input.actionMode,
    sfSource ? { metadata: sfSource.metadata, contentHash: sfSource.sha, excludedReferences: sfSource.excludedReferences } : undefined);
  csMark('compileFor');
  const dropped: string[] = [];
  const linked = linkedContext(description.variables, input.linked,
    input.linkedDropUnknown === true ? { dropUnknown: true, dropped } : undefined);
  if (dropped.length > 0) {
    console.log(JSON.stringify({ event: 'linked_context_dropped', dropped, agent: (input.sfAuth as { agent?: unknown } | undefined)?.agent ?? null }));
  }
  const context = {
    mode: 'local-live', /* Salesforce adapter disabled: actorId:identity.userId, */ subject, channel,
    timeZone: validateTimeZone(typeof input.timeZone === 'string' ? input.timeZone : 'UTC'),
    initialVariables: input.initialVariables ?? {}, linked, promptContext: {},
    ...(input.linkedVerified !== undefined ? { linkedVerified: input.linkedVerified } : {}),
  };
  if (bundle.policy.actionMode === 'real') {
    const sfAuthOrg = input.sfAuth != null ? parseSfAuthSelector(input.sfAuth).org : undefined;
    let explicitOrg: string | undefined;
    try { explicitOrg = input.sfOrg !== undefined ? normalizeOrgId(input.sfOrg) : undefined; }
    catch { throw httpError(400, 'SF_ORG_INVALID'); }
    if (sfAuthOrg !== undefined && explicitOrg !== undefined && sfAuthOrg !== explicitOrg) throw httpError(400, 'SF_ORG_CONFLICT');
    if (sfAuthOrg === undefined && explicitOrg === undefined) throw httpError(400, 'SF_ORG_REQUIRED_FOR_REAL_MODE');
    (context as any).sfOrg = sfAuthOrg ?? explicitOrg;
  }
  if (bundle.parsedSource.planner) {
    const variables = Object.fromEntries(Object.entries<any>(bundle.policy.variables).map(([n, v]) => [n, v.kind === 'linked' ? context.linked[v.linkedTo ?? n] : context.initialVariables[n] ?? v.default]));
    await cmd(env, 'prompt-preview', { bundle, timeZone: context.timeZone, variables });
  }
  // Snapshot agents ship no routing rules: without the default, LAYA stays
  // off on every linked session and human-requests never hand off. Bundle
  // rules win when present; local-script sessions keep legacy behavior.
  const bundleRules = bundle.policy.handoffRoutingRules ?? '';
  const effectiveRules = bundleRules.trim() ? bundleRules : (input.sfAuth != null ? DEFAULT_SNAPSHOT_HANDOFF_RULES : '');
  const request = {
    bundle, tenant: identity.teamId, context, integrations:resolveCreateIntegrations(input.integrations, effectiveRules, input.layaAuto === true),responseMode: 'turn',
    actions: { mode: 'local-live', ...(bundle.policy.actionMode === 'console' ? { actionMode: 'console' } : bundle.policy.actionMode === 'real' ? { actionMode: 'real' } : {}) },
  };
  // Trust warmup rides in parallel with session init: first turns otherwise
  // pay full cold-start (~7s) on the trust/NER isolates. Fail-open (the
  // warmer never throws) and gated on trust lanes + bindings + kill switch,
  // with a 5-minute isolate-local cooldown to avoid redundant RPCs.
  const now = Date.now();
  const shouldWarmTrust =
    now - lastTrustWarmupAt >= TRUST_WARMUP_COOLDOWN_MS &&
    trustWarmupAllowed(env as unknown as Parameters<typeof warmTrustPath>[0], request.integrations);
  if (shouldWarmTrust) lastTrustWarmupAt = now;
  const warming = shouldWarmTrust
    ? warmTrustPath(env as unknown as Parameters<typeof warmTrustPath>[0])
    : null;
  const [result] = await Promise.all([
    cmd(env, 'run', { ...request, resume: undefined, messages: [], ...(input.mockWait === true ? { mockWait: true } : {}) }),
    warming,
  ]);
  csMark('runInit');
  if (result.summary?.outcome === 'FAILED') throw httpError(500, 'SESSION_INIT_FAILED');
  const id = crypto.randomUUID();
  const session: GatewaySession = { id, workerSession: result.sessionId, bundle, tenant: identity.teamId, context, request, agentScript: found.id };
  await store(env).register(id, identity.teamId, result.sessionId, {
    request, agentScript: found.id, subject, channel, userId: identity.userId, createdAt: Date.now(),
  });
  const view = updateView(session, result);
  return { ...view, status: 201 as const };
}

export async function runMessage(env: GatewayEnv, identity: PanelIdentity, session: GatewaySession, input: { id?: string; text: unknown; entry?: unknown; retryOf?: string; callSaving?: unknown }) {
  if (typeof input.text !== 'string' || !input.text.trim() || new TextEncoder().encode(input.text).length > 16_384) throw httpError(400, 'MESSAGE_TEXT_INVALID');
  const id = input.id ?? crypto.randomUUID();
  if (typeof id !== 'string' || !id.length || id.length > 256) throw httpError(400, 'MESSAGE_ID_INVALID');
  let entry: Record<string, unknown> | undefined;
  if (input.entry !== undefined) {
    const e = input.entry as Record<string, unknown>;
    if (!e || typeof e !== 'object' || !['workflow', 'action'].includes(String(e.kind)) || typeof e.target !== 'string' || !e.target) throw httpError(400, 'MESSAGE_ENTRY_INVALID');
    entry = { kind: e.kind, target: e.target, inputs: (e.inputs as Record<string, unknown>) ?? {} };
  }
  if (input.callSaving !== undefined && typeof input.callSaving !== 'boolean') throw httpError(400, 'CALL_SAVING_FLAG_INVALID');
  const result = await cmd(await envWithTeamAi(env, identity.teamId), 'run', {
    ...session.request, resume: session.workerSession,
    messages: [{ id, text: input.text, ...(entry ? { entry } : {}), ...(input.retryOf ? { retryOf: input.retryOf } : {}), ...(typeof input.callSaving === 'boolean' ? { callSaving: input.callSaving } : {}) }],
  });
  const view = updateView(session, result);
  // LAYA escalate write path: proxy-linked handoff turns PATCH the live
  // MessagingSession row. No-op for non-handoff turns and unpinned sessions.
  // A failed PATCH must not leave the session paused: paused sessions
  // reject every later turn, wedging alarm retries (and the visitor)
  // behind HANDOFF_PAUSED. Unpause best-effort so the next attempt (or
  // message) re-runs the turn fresh; the PATCH itself is idempotent
  // (same fields, same values), so a retried write cannot double-apply.
  try {
    await maybeEscalateHandoffTurn(env, identity, session, view);
  } catch (error) {
    // FLK-27: unpauseSessionAfterHookFailure never throws by contract, but if
    // that contract ever breaks the failure must be observable (a stuck
    // HANDOFF_PAUSED wedges every later turn), never mask the hook error.
    await unpauseSessionAfterHookFailure(store(env), session.tenant, session.workerSession)
      .catch((unpauseError) => console.error(JSON.stringify({ level: 'error', event: 'hook_unpause_failed', error: String((unpauseError as Error)?.message ?? unpauseError) })));
    throw error;
  }
  return view;
}

export async function continueStub(env: GatewayEnv, identity: PanelIdentity, session: GatewaySession, input: { pendingId: unknown; output?: unknown }) {
  if (typeof input.pendingId !== 'string' || !input.pendingId) throw httpError(400, 'CONTINUATION_REQUIRED');
  const result = await cmd(await envWithTeamAi(env, identity.teamId), 'continue', {
    ...session.request, resume: session.workerSession, pendingId: input.pendingId,
    ...(Object.hasOwn(input, 'output') ? { output: input.output } : {}),
  });
  return updateView(session, result);
}

export async function configureSession(env: GatewayEnv, identity: PanelIdentity, session: GatewaySession, input: Record<string, unknown>) {
  if (!Object.keys(input).every((k) => ['mockWait','allowExtraOutputKeys','integrations','revision','resumeHandoff'].includes(k))) throw httpError(400, 'SESSION_PATCH_INVALID');
  const result = await cmd(env, 'configure', { tenant: session.tenant, resume: session.workerSession, bundle: session.bundle, responseMode: 'turn', ...input });
  return { ...(await snapshot(env, session)), ...result };
}

export async function getSnapshot(env: GatewayEnv, identity: PanelIdentity, session: GatewaySession) {
  return snapshot(env, session);
}

export async function getTurns(env: GatewayEnv, identity: PanelIdentity, session: GatewaySession, after: number) {
  const result = await cmd(env, 'turns', { tenant: session.tenant, resume: session.workerSession, after });
  return { ...(await snapshot(env, session)), ...result, turns: result.turns.map((turn: any) => ({ turn })) };
}

export async function closeSession(env: GatewayEnv, identity: PanelIdentity, session: GatewaySession) {
  await store(env).unregister(session.id);
  return { closed: session.id };
}

export async function eraseSubject(env: GatewayEnv, identity: PanelIdentity, subject: unknown) {
  if (typeof subject !== 'string' || !subject.trim()) throw httpError(400, 'TENANT_SUBJECT_REQUIRED');
  return cmd(env, 'erase-subject', { tenant: identity.teamId, subject: subject.trim() });
}

export async function deliverEvent(env: GatewayEnv, identity: PanelIdentity, input: { agentScript?: unknown; subject?: string; channel?: string; event: unknown; trigger?: string; linked?: unknown }) {
  const found = await resolveScript(input.agentScript);
  const { bundle, description } = await compileFor(env, found);
  const context = {
    mode: 'local-live',
    subject: typeof input.subject === 'string' && input.subject.trim() ? input.subject.trim().slice(0, 256) : identity.userId,
    channel: typeof input.channel === 'string' && input.channel.trim() ? input.channel.trim().slice(0, 128) : 'curl',
    timeZone: 'UTC', initialVariables: {}, linked: linkedContext(description.variables, input.linked), promptContext: {},
  };
  const result = await cmd(await envWithTeamAi(env, identity.teamId), 'event', { bundle, tenant: identity.teamId, context, event: input.event, ...(input.trigger ? { trigger: input.trigger } : {}) });
  return { matched: result.matched, deliveries: result.deliveries.map((d: any) => ({ trigger: d.trigger, turn: d.turn })) };
}

/* ------------------------------------------------------------- channels */

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const unb64 = (text: string) => new Uint8Array(Buffer.from(text, 'base64'));

async function channelSecretKey(env: GatewayEnv) {
  return crypto.subtle.importKey('raw', Buffer.from(stateKey(env), 'hex'), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function encryptChannelSecret(env: GatewayEnv, secret: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode('gateway-channel-secret') }, await channelSecretKey(env), new TextEncoder().encode(secret));
  return b64(iv) + '.' + b64(new Uint8Array(ct));
}

async function decryptChannelSecret(env: GatewayEnv, ciphertext: string) {
  const [iv, body] = ciphertext.split('.');
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv), additionalData: new TextEncoder().encode('gateway-channel-secret') }, await channelSecretKey(env), unb64(body));
  return new TextDecoder().decode(plain);
}

export interface ChannelRow {
  id: string; tenant: string; name: string; agent_script: string; action_mode: string;
  default_subject: string; callback_url: string | null; secret_ciphertext: string;
  integrations: string | null;
}

// Stored channel policy for webhook/cron conversation sessions. NULL predates
// the setting and resolves to the secure session default in createSession.
function channelIntegrations(channel: ChannelRow): Partial<IntegrationSettings> | undefined {
  if (!channel.integrations) return undefined;
  try {
    return integrationSettings(JSON.parse(channel.integrations));
  } catch {
    return undefined;
  }
}

const getChannelById = (env: GatewayEnv, id: string) =>
  env.STATE.prepare('SELECT * FROM gateway_channels WHERE id = ?').bind(id).first<ChannelRow>();

export async function createChannel(env: GatewayEnv, identity: PanelIdentity, input: {
  channel?: unknown; agentScript?: unknown; actionMode?: string; callbackUrl?: unknown; subject?: unknown; webhookSecret?: unknown; integrations?: unknown;
}) {
  const name = typeof input.channel === 'string' ? input.channel.trim() : '';
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) throw httpError(400, 'CHANNEL_NAME_INVALID');
  const found = await resolveScript(input.agentScript);
  let callbackUrl: string | null = null;
  if (input.callbackUrl !== undefined && input.callbackUrl !== null && input.callbackUrl !== '') {
    if (typeof input.callbackUrl !== 'string' || input.callbackUrl.length > 512) throw httpError(400, 'CALLBACK_URL_INVALID');
    let url: URL;
    try { url = new URL(input.callbackUrl); } catch { throw httpError(400, 'CALLBACK_URL_INVALID'); }
    if (url.protocol !== 'https:' || url.username || url.password) throw httpError(400, 'CALLBACK_URL_INVALID');
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (!host || host.startsWith('[') || host.includes(':')) throw httpError(400, 'CALLBACK_URL_INVALID');
    if (/(?:^|\.)(?:localhost|local|internal|home\.arpa|tubot\.lat|workers\.dev)$/i.test(host)) throw httpError(400, 'CALLBACK_URL_INVALID');
    const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (v4) {
      const [a, b] = [Number(v4[1]), Number(v4[2])];
      if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224) {
        throw httpError(400, 'CALLBACK_URL_INVALID');
      }
    }
    if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*$/i.test(host)) throw httpError(400, 'CALLBACK_URL_INVALID');
    callbackUrl = url.toString();
  }
  let secret: string; let generated = false;
  if (input.webhookSecret !== undefined) {
    if (typeof input.webhookSecret !== 'string' || input.webhookSecret.length < 32) throw httpError(400, 'WEBHOOK_SECRET_TOO_SHORT');
    secret = input.webhookSecret;
  } else {
    secret = [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, '0')).join('');
    generated = true;
  }
  const { bundle } = await compileFor(env, found, input.actionMode);
  const settings = integrationSettings(input.integrations ?? {}, { ...defaultIntegrations, routingRules: bundle.policy.handoffRoutingRules ?? '' });
  const id = crypto.randomUUID();
  try {
    await env.STATE.prepare('INSERT INTO gateway_channels(id, tenant, name, agent_script, action_mode, default_subject, callback_url, secret_ciphertext, integrations, created) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .bind(id, identity.teamId, name, found.id, bundle.policy.actionMode === 'console' ? 'console' : bundle.policy.actionMode === 'real' ? 'real' : 'live',
        typeof input.subject === 'string' && input.subject.trim() ? input.subject.trim().slice(0, 256) : identity.userId,
        callbackUrl, await encryptChannelSecret(env, secret), JSON.stringify(settings), Date.now()).run();
  } catch {
    throw httpError(409, 'CHANNEL_EXISTS');
  }
  return {
    id, channel: name, agentScript: found.id, cronEnabled: false, integrations: settings,
    webhookPath: '/v1/webhooks/' + id,
    ...(generated ? { webhookSecret: secret } : { webhookSecretProvided: true }),
  };
}

export async function listChannels(env: GatewayEnv, identity: PanelIdentity) {
  const rows = await env.STATE.prepare('SELECT id, name, agent_script, action_mode, default_subject, callback_url, 0 AS cron_enabled, integrations, created FROM gateway_channels WHERE tenant = ? ORDER BY created')
    .bind(identity.teamId).all<Record<string, unknown>>();
  return rows.results.map((row) => ({ ...row, integrations: channelIntegrations(row as unknown as ChannelRow) ?? null, webhookPath: '/v1/webhooks/' + row.id }));
}

export async function deleteChannel(env: GatewayEnv, identity: PanelIdentity, id: string) {
  const result = await env.STATE.prepare('DELETE FROM gateway_channels WHERE id = ? AND tenant = ?').bind(id, identity.teamId).run();
  if (!result.meta.changes) throw httpError(404, 'CHANNEL_NOT_FOUND');
  await env.STATE.prepare('DELETE FROM gateway_conversations WHERE channel_id = ? AND tenant = ?').bind(id, identity.teamId).run();
  return { deleted: id };
}

/* ------------------------------------------------------------- webhooks */

const hmacHex = (secret: string, data: string) =>
  createHmac('sha256', secret).update(data).digest('hex');

export async function verifyWebhook(env: GatewayEnv, channelId: string, request: Request, rawBody: string) {
  const channel = await getChannelById(env, channelId);
  if (!channel) throw httpError(404, 'CHANNEL_NOT_FOUND');
  const timestamp = request.headers.get('X-Webhook-Timestamp') ?? '';
  const signature = (request.headers.get('X-Webhook-Signature') ?? '').replace(/^sha256=/, '');
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300 || !/^[a-f0-9]{64}$/i.test(signature)) throw httpError(401, 'WEBHOOK_SIGNATURE_INVALID');
  const secret = await decryptChannelSecret(env, channel.secret_ciphertext);
  const expected = hmacHex(secret, timestamp + '.' + rawBody);
  const a = Buffer.from(signature); const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw httpError(401, 'WEBHOOK_SIGNATURE_INVALID');
  return { channel, secret };
}

export interface WebhookEvent { id: string; type: string; occurredAt: string; payload: Record<string, unknown>; subject?: string }

export async function acceptWebhook(env: GatewayEnv, channel: ChannelRow, event: WebhookEvent) {
  const inserted = await env.STATE.prepare('INSERT INTO gateway_webhook_events(tenant, channel_id, event_id, status, created, updated) VALUES(?,?,?,?,?,?) ON CONFLICT(tenant, channel_id, event_id) DO NOTHING')
    .bind(channel.tenant, channel.id, event.id, 'QUEUED', Date.now(), Date.now()).run();
  if (!inserted.meta.changes) return { duplicate: true as const };
  try {
    await env.GATEWAY_QUEUE.send({ kind: 'webhook', tenant: channel.tenant, channelId: channel.id, event });
  } catch {
    await env.STATE.prepare("UPDATE gateway_webhook_events SET status = 'FAILED', updated = ? WHERE tenant = ? AND channel_id = ? AND event_id = ?")
      .bind(Date.now(), channel.tenant, channel.id, event.id).run();
    throw httpError(500, 'WEBHOOK_ENQUEUE_FAILED');
  }
  return { queued: true as const, eventId: event.id };
}

async function conversationSession(env: GatewayEnv, identity: PanelIdentity, channel: ChannelRow, subject: string) {
  const existing = await env.STATE.prepare('SELECT gateway_session_id FROM gateway_conversations WHERE tenant = ? AND channel_id = ? AND subject = ?')
    .bind(channel.tenant, channel.id, subject).first<{ gateway_session_id: string }>();
  if (existing) return getGatewaySession(env, identity, existing.gateway_session_id);
  const created = await createSession(env, identity, {
    agentScript: channel.agent_script, actionMode: channel.action_mode, subject, channel: channel.name,
    integrations: channelIntegrations(channel),
  });
  await env.STATE.prepare('INSERT INTO gateway_conversations(tenant, channel_id, subject, gateway_session_id, worker_session, created, updated) VALUES(?,?,?,?,?,?,?)')
    .bind(channel.tenant, channel.id, subject, created.id, created.sessionId, Date.now(), Date.now()).run();
  return getGatewaySession(env, identity, created.id);
}

async function sendCallback(env: GatewayEnv, channel: ChannelRow, secret: string, bodyValue: Record<string, unknown>, idempotencySeed: string) {
  if (!channel.callback_url) return;
  const body = JSON.stringify(bodyValue);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const response = await fetch(channel.callback_url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', 'X-Webhook-Timestamp': timestamp,
      'X-Webhook-Signature': 'sha256=' + hmacHex(secret, timestamp + '.' + body),
      'Idempotency-Key': 'sha256:' + hash(idempotencySeed).slice('sha256:'.length),
    },
    body, signal: AbortSignal.timeout(15_000), redirect: 'manual',
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('CALLBACK_HTTP_' + response.status);
  }
}

const turnReply = (view: any) => view?.turn?.turnOutput?.conversationalText ?? view?.turn?.reply ?? null;

export async function processWebhook(env: GatewayEnv, message: { tenant: string; channelId: string; event: WebhookEvent }) {
  const channel = await getChannelById(env, message.channelId);
  if (!channel || channel.tenant !== message.tenant) throw httpError(404, 'CHANNEL_NOT_FOUND');
  const secret = await decryptChannelSecret(env, channel.secret_ciphertext);
  const identity: PanelIdentity = { userId: channel.default_subject, email: '', name: '', teamId: channel.tenant, teamName: '' };
  const setStatus = (status: string, result?: unknown) => env.STATE.prepare('UPDATE gateway_webhook_events SET status = ?, result = ?, updated = ? WHERE tenant = ? AND channel_id = ? AND event_id = ?')
    .bind(status, result === undefined ? null : JSON.stringify(result), Date.now(), channel.tenant, channel.id, message.event.id).run();
  await setStatus('PROCESSING');
  try {
    const payload = message.event.payload ?? {};
    const subject = (typeof message.event.subject === 'string' && message.event.subject.trim()) || (typeof payload.subject === 'string' && payload.subject.trim()) || channel.default_subject;
    const session = await conversationSession(env, identity, channel, subject.slice(0, 256));
    let view: any; let status: string;
    const continuation = payload.continuation as Record<string, unknown> | undefined;
    if (continuation && typeof continuation.pendingId === 'string') {
      view = await continueStub(env, identity, session, { pendingId: continuation.pendingId, output: continuation.output });
      status = view.sessionStatus;
    } else if (typeof payload.text === 'string' && payload.text.trim()) {
      view = await runMessage(env, identity, session, { id: message.event.id, text: payload.text });
      status = view.sessionStatus;
    } else {
      const { bundle } = await compileFor(env, await resolveScript(channel.agent_script), channel.action_mode);
      const result = await cmd(env, 'event', {
        bundle, tenant: channel.tenant,
        context: session.context,
        event: { id: message.event.id, type: message.event.type, occurredAt: message.event.occurredAt, payload },
      });
      status = result.matched ? 'DELIVERED' : 'IGNORED';
      view = { sessionStatus: status, turn: result.deliveries?.[0]?.turn ?? null, deliveries: result.deliveries?.map((d: any) => ({ trigger: d.trigger })) };
    }
    await publishSessionEventBestEffort(env, session.id, {
      type: 'turn', source: 'webhook', eventId: message.event.id, sessionId: session.id,
      sessionStatus: status, turn: view.turn ?? null,
    });
    await sendCallback(env, channel, secret, {
      eventId: message.event.id, channel: channel.name, sessionId: session.id,
      status, reply: turnReply(view), pendingAction: view.pendingAction ?? null,
    }, message.event.id + ':' + session.id);
    await setStatus('PROCESSED', { sessionId: session.id, sessionStatus: status });
  } catch (e) {
    // FLK-27: the FAILED mark is the ops-visible terminal state. Retry once
    // (transient D1 blips are the common cause), then escalate loudly: the
    // queue redelivery re-runs this handler (re-marking PROCESSING), and
    // retention purges rows quiet for 7 days, so a lost mark self-heals —
    // but only if someone sees it happened.
    try {
      await attemptMarkTwice(() => setStatus('FAILED', { error: (e as Error).message }));
    } catch (markError) {
      console.error(JSON.stringify({ level: 'error', event: 'webhook_status_failed', error: String((markError as Error)?.message ?? markError) }));
    }
    throw e;
  }
}
