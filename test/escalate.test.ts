import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError } from '../src/gateway-env.ts';
import type { GatewayEnv, PanelIdentity } from '../src/gateway-env.ts';
import { DEFAULT_SNAPSHOT_HANDOFF_RULES, resolveCreateIntegrations } from '../cli/integration-settings.ts';
import { PROXY_CONVERSATION_CHANNEL_PREFIX } from '../src/proxy-turn.ts';
import {
  ESCALATE_FIELD_HUMAN, ESCALATE_FIELD_QUEUE, ESCALATE_FIELD_REASON,
  conversationResolveSoql, escalateToHuman, extractHandoffDecision, resetApiVersionCacheForTests, resetConnectionCacheForTests, resetFieldSurfaceCacheForTests,
  isConversationGuid, isSalesforceId, maybeEscalateHandoffTurn,
  parseResolveConversationId, parseResolveSession, parseSfAuthSourceOrg,
  sessionResolveSoql, withTimeout,
} from '../src/escalate.ts';

const KEY = 'test-escalate-caller-key-0123456789ab';
const TEAM = 'team-escalate';
const ORG = '00Dxx0000000001EAE';
const CHANNEL = '0Mjxx0000000001EAE';
const GUID = '872a0605-8ee6-4835-b51b-489413eb08cf';
const CONV_ID = '0dwxx0000000001EAE';
const SESSION_ROW = '0Mwxx0000000001EAE';
const INSTANCE = 'https://example.my.salesforce.com';

const IDENTITY: PanelIdentity = { userId: 'u1', email: '', name: '', teamId: TEAM, teamName: '' };

// Real SQLite (bun:sqlite) behind a minimal D1-compatible shim, with the real
// gateway DDL applied: pin-gate SQL runs verbatim.
function makeD1() {
  const sqlite = new Database(':memory:');
  sqlite.exec(readFileSync(join(import.meta.dir, '../migrations/0009_gateway.sql'), 'utf8'));
  const db = {
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          const stmt = sqlite.prepare(sql);
          return {
            all: async <T,>() => ({ results: (stmt.all(...params) as T[]) ?? [] }),
            first: async <T,>() => ((stmt.get(...params) as T | undefined) ?? null),
            run: async () => {
              const info = stmt.run(...params);
              return { success: true, meta: { changes: Number(info.changes) } };
            },
          };
        },
      };
    },
  } as unknown as D1Database;
  return db;
}

const tokenFor = (over: Record<string, unknown> = {}) => ({
  accessToken: 'tok-live', instanceUrl: INSTANCE, expiresAt: Date.now() + 3600_000,
  orgId: ORG, teamId: TEAM, ...over,
});

const makeEnv = (over: Record<string, unknown> = {}) => ({
  STATE: makeD1(),
  SF_AUTH_CALLER_KEY: KEY,
  SF_AUTH: { getTokenForChannel: async () => tokenFor() },
  ...over,
} as unknown as GatewayEnv);

const errorOf = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (e) {
    if (e instanceof HttpError) return { status: e.status, code: e.message };
    if (e instanceof Error) return { status: -1, code: e.message };
    throw e;
  }
  throw new Error('expected throw, got success');
};

// Test-only fetch double: records every Salesforce REST call, serves queued
// responses. Production always uses the global fetch (no seam exists there).
type FetchCall = { url: string; method: string; headers: Record<string, string>; body: string | null };
const realFetch = globalThis.fetch;
let fetchCalls: FetchCall[] = [];
let fetchQueue: Array<() => Response> = [];
afterEach(() => {
  globalThis.fetch = realFetch;
  fetchCalls = [];
  fetchQueue = [];
  resetFieldSurfaceCacheForTests();
  resetApiVersionCacheForTests();
  resetConnectionCacheForTests();
});
function stubFetch() {
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    fetchCalls.push({
      url: String(url), method: (init?.method ?? 'GET').toUpperCase(), headers,
      body: typeof init?.body === 'string' ? init.body : null,
    });
    const next = fetchQueue.shift();
    if (!next) throw new Error('fetch double exhausted');
    return next();
  }) as typeof fetch;
}
const jsonOk = (body: unknown) => () => Response.json(body);
const noContent = () => () => new Response(null, { status: 204 });
const statusOnly = (status: number) => () => new Response('{"error":"x"}', { status });

const scopeOf = (over: Record<string, unknown> = {}) => ({
  teamId: TEAM, orgId: ORG, channelId: CHANNEL, conversationId: GUID, ...over,
});
const decisionOf = (over: Record<string, unknown> = {}) => ({
  queueName: 'Support_Queue', reason: 'Model verdict: human -> channel Support_Queue.', ...over,
});

describe('lookup shapes (org-probe-inputs correspondence)', () => {
  test('conversation resolve SOQL matches the searcher shape byte-for-byte', () => {
    expect(conversationResolveSoql(GUID)).toBe(
      `SELECT Id FROM Conversation WHERE ConversationIdentifier = '${GUID}' LIMIT 1`);
  });
  test('session resolve SOQL orders by CreatedDate ASC and fetches Status to prefer live session over Ended notification rows', () => {
    expect(sessionResolveSoql(CONV_ID)).toBe(
      `SELECT Id, SessionKey, Status FROM MessagingSession WHERE ConversationId = '${CONV_ID}' ORDER BY CreatedDate ASC LIMIT 10`);
  });
  test('builders reject non-guid / non-id input before interpolation', () => {
    expect(() => conversationResolveSoql("x' OR '1'='1")).toThrow('ESCALATE_CONVERSATION_INVALID');
    expect(() => sessionResolveSoql("0Mwxx0000000001EAE' OR '1'='1")).toThrow('ESCALATE_CONVERSATION_INVALID');
    expect(() => conversationResolveSoql(CONV_ID)).toThrow('ESCALATE_CONVERSATION_INVALID');
  });
  test('shape guards accept guid and 15/18-char ids only', () => {
    expect(isConversationGuid(GUID)).toBe(true);
    expect(isConversationGuid('conv-1')).toBe(false);
    expect(isConversationGuid(CONV_ID)).toBe(false);
    expect(isSalesforceId(CONV_ID)).toBe(true);
    expect(isSalesforceId('00Dxx0000000001')).toBe(true);
    expect(isSalesforceId(GUID)).toBe(false);
    expect(isSalesforceId('short')).toBe(false);
  });
  test('parsers accept the first valid row, null otherwise', () => {
    expect(parseResolveConversationId({ records: [{ Id: CONV_ID }] })).toBe(CONV_ID);
    expect(parseResolveConversationId({ records: [] })).toBeNull();
    expect(parseResolveConversationId({ records: [{ Id: 'bogus' }] })).toBeNull();
    expect(parseResolveConversationId(null)).toBeNull();
    expect(parseResolveSession({ records: [{ Id: SESSION_ROW, SessionKey: 'k' }] }))
      .toEqual({ id: SESSION_ROW, sessionKey: 'k' });
    expect(parseResolveSession({
      records: [
        { Id: '0Mw000000000099EAA', SessionKey: 'ended-k', Status: 'Ended' },
        { Id: SESSION_ROW, SessionKey: 'live-k', Status: 'Waiting' },
      ],
    })).toEqual({ id: SESSION_ROW, sessionKey: 'live-k' });
    expect(parseResolveSession({ records: [{ Id: SESSION_ROW }] }))
      .toEqual({ id: SESSION_ROW, sessionKey: null });
    expect(parseResolveSession({ records: [] })).toBeNull();
  });
});

describe('decision extraction (queue from the agent decision only)', () => {
  const viewOf = (handoff: unknown) => ({
    sessionStatus: 'HANDOFF_PAUSED', turn: { turnOutput: { conversationalText: 'x', handoff } },
  });
  test('LAYA record yields the decision queue and reasoning', () => {
    expect(extractHandoffDecision(viewOf({ channel: 'Support_Queue', pausedAt: 1, reasoning: 'why here' })))
      .toEqual({ queueName: 'Support_Queue', reason: 'why here' });
  });
  test('missing reasoning falls back to a decision-derived reason (queue embedded)', () => {
    expect(extractHandoffDecision(viewOf({ channel: 'Q1', pausedAt: 1 })))
      .toEqual({ queueName: 'Q1', reason: 'Escalated to Q1' });
  });
  test('long reasoning truncates to the Salesforce field length', () => {
    const decision = extractHandoffDecision(viewOf({ channel: 'Q1', reasoning: 'r'.repeat(400) }));
    expect(decision!.reason).toBe('r'.repeat(255));
  });
  test('visitor-named queue wins over the generic LAYA channel', () => {
    const view = {
      sessionStatus: 'HANDOFF_PAUSED',
      turn: {
        clientInput: 'talk to a human; send me to the Chat_Queue queue',
        turnOutput: { conversationalText: 'x', handoff: { channel: 'agent', pausedAt: 1 } },
      },
    };
    expect(extractHandoffDecision(view)).toEqual({ queueName: 'Chat_Queue', reason: 'Escalated to Chat_Queue' });
  });
  test('naming contract is tight: no match, no spaces, non-string input', () => {
    const viewOf = (clientInput: unknown) => ({
      sessionStatus: 'HANDOFF_PAUSED',
      turn: { clientInput, turnOutput: { conversationalText: 'x', handoff: { channel: 'agent', pausedAt: 1 } } },
    });
    expect(extractHandoffDecision(viewOf('I want to speak to a human'))!.queueName).toBe('agent');
    expect(extractHandoffDecision(viewOf('send me to the My Queue queue'))!.queueName).toBe('agent');
    expect(extractHandoffDecision(viewOf(42))!.queueName).toBe('agent');
    expect(extractHandoffDecision(viewOf(undefined))!.queueName).toBe('agent');
  });
  test('verdicts without a usable record yield null (never invent a queue)', () => {
    expect(extractHandoffDecision(viewOf(undefined))).toBeNull();
    expect(extractHandoffDecision(viewOf(null))).toBeNull();
    expect(extractHandoffDecision(viewOf({ channel: '', pausedAt: 1 }))).toBeNull();
    expect(extractHandoffDecision(viewOf({ channel: '   ' }))).toBeNull();
    expect(extractHandoffDecision(viewOf({ channel: 42 }))).toBeNull();
    expect(extractHandoffDecision(viewOf({ channel: 'q'.repeat(257) }))).toBeNull();
    expect(extractHandoffDecision({ sessionStatus: 'HANDOFF_PAUSED', turn: { turnOutput: {} } })).toBeNull();
    expect(extractHandoffDecision(null)).toBeNull();
  });
});

describe('sfAuth source org parsing', () => {
  test('parses the org from snapshot source ids, null for local scripts', () => {
    expect(parseSfAuthSourceOrg(`sf-auth/${ORG}/Some_Agent@` + 'a'.repeat(64))).toBe(ORG);
    expect(parseSfAuthSourceOrg('some/local-script')).toBeNull();
    expect(parseSfAuthSourceOrg('sf-auth/bogus/x@y')).toBeNull();
    expect(parseSfAuthSourceOrg(undefined)).toBeNull();
  });
});

describe('escalateToHuman validation (fail fast, explicit codes)', () => {
  test('malformed scope and decision reject before any RPC', async () => {
    stubFetch();
    const env = makeEnv();
    expect(await errorOf(() => escalateToHuman(env, scopeOf({ orgId: 'bogus' }), decisionOf())))
      .toEqual({ status: 400, code: 'SF_AUTH_SELECTOR_INVALID' });
    expect(await errorOf(() => escalateToHuman(env, scopeOf({ conversationId: 'conv-1' }), decisionOf())))
      .toEqual({ status: 400, code: 'ESCALATE_CONVERSATION_INVALID' });
    expect(await errorOf(() => escalateToHuman(env, scopeOf(), decisionOf({ queueName: '' }))))
      .toEqual({ status: 400, code: 'HANDOFF_QUEUE_INVALID' });
    expect(await errorOf(() => escalateToHuman(env, scopeOf(), decisionOf({ queueName: 'q'.repeat(256) }))))
      .toEqual({ status: 400, code: 'HANDOFF_QUEUE_INVALID' });
    expect(await errorOf(() => escalateToHuman(env, scopeOf(), decisionOf({ reason: '' }))))
      .toEqual({ status: 400, code: 'HANDOFF_REASON_INVALID' });
    expect(fetchCalls).toHaveLength(0);
  });
  test('missing binding or short key surfaces 503, never a mock token', async () => {
    stubFetch();
    expect(await errorOf(() => escalateToHuman(makeEnv({ SF_AUTH: undefined }), scopeOf(), decisionOf())))
      .toEqual({ status: 503, code: 'SF_AUTH_NOT_CONFIGURED' });
    expect(await errorOf(() => escalateToHuman(makeEnv({ SF_AUTH_CALLER_KEY: 'short' }), scopeOf(), decisionOf())))
      .toEqual({ status: 503, code: 'SF_AUTH_NOT_CONFIGURED' });
    expect(fetchCalls).toHaveLength(0);
  });
});

describe('escalateToHuman auth semantics (401/403 surfaced)', () => {
  test('rpc_unauthorized surfaces 401', async () => {
    stubFetch();
    const env = makeEnv({ SF_AUTH: { getTokenForChannel: async () => { throw new Error('rpc_unauthorized'); } } });
    expect(await errorOf(() => escalateToHuman(env, scopeOf(), decisionOf())))
      .toEqual({ status: 401, code: 'ESCALATE_UNAUTHORIZED' });
    expect(fetchCalls).toHaveLength(0);
  });
  test('channel_not_found surfaces 403', async () => {
    stubFetch();
    const env = makeEnv({ SF_AUTH: { getTokenForChannel: async () => { throw new Error('channel_not_found'); } } });
    expect(await errorOf(() => escalateToHuman(env, scopeOf(), decisionOf())))
      .toEqual({ status: 403, code: 'ESCALATE_FORBIDDEN' });
    expect(fetchCalls).toHaveLength(0);
  });
  test('token minted for another org or team fails closed with 403', async () => {
    stubFetch();
    for (const minted of [tokenFor({ orgId: '00Dxx0000000002EAE' }), tokenFor({ teamId: 'other-team' })]) {
      const env = makeEnv({ SF_AUTH: { getTokenForChannel: async () => minted } });
      expect(await errorOf(() => escalateToHuman(env, scopeOf(), decisionOf())))
        .toEqual({ status: 403, code: 'ESCALATE_FORBIDDEN' });
    }
    expect(fetchCalls).toHaveLength(0);
  });
  test('non-https or foreign instance URL fails closed with 502', async () => {
    stubFetch();
    for (const instanceUrl of ['http://example.my.salesforce.com', 'https://evil.invalid']) {
      const env = makeEnv({ SF_AUTH: { getTokenForChannel: async () => tokenFor({ instanceUrl }) } });
      expect(await errorOf(() => escalateToHuman(env, scopeOf(), decisionOf())))
        .toEqual({ status: 502, code: 'SF_AUTH_UPSTREAM_FAILED' });
    }
    expect(fetchCalls).toHaveLength(0);
  });
  test('envelope signs caller agentcode bound to the scope org', async () => {
    stubFetch();
    let seen: { channelId: string; options: unknown; signed: { caller: string; org: string } } | null = null;
    const env = makeEnv({
      SF_AUTH: {
        getTokenForChannel: async (channelId: string, options: unknown, signed: never) => {
          seen = { channelId, options, signed: signed as never };
          return tokenFor();
        },
      },
    });
    fetchQueue.push(jsonOk([{ version: '68.0' }]), jsonOk({ records: [{ QualifiedApiName: 'Escalate_To_Human__c' }] }), jsonOk({ records: [{ Id: CONV_ID }] }),
      jsonOk({ records: [{ Id: SESSION_ROW }] }), noContent());
    await escalateToHuman(env, scopeOf(), decisionOf());
    expect(seen!.channelId).toBe(CHANNEL);
    expect(seen!.options).toEqual({ teamId: TEAM, orgId: ORG });
    expect(seen!.signed.caller).toBe('agentcode');
    expect(seen!.signed.org).toBe(ORG);
  });
});

describe('escalateToHuman live shapes (stubbed transport, real logic)', () => {
  test('guid conversation resolves Conversation -> Session, then PATCHes the three fields', async () => {
    stubFetch();
    fetchQueue.push(
      jsonOk([{ version: '67.0' }, { version: '68.0' }]),
      jsonOk({ records: [{ QualifiedApiName: 'Escalate_To_Human__c' }] }),
      jsonOk({ records: [{ Id: CONV_ID }] }),
      jsonOk({ records: [{ Id: SESSION_ROW, SessionKey: 'sess-key' }] }),
      noContent(),
    );
    const result = await escalateToHuman(makeEnv(), scopeOf(), decisionOf());
    expect(result).toEqual({ sessionId: SESSION_ROW, queueName: 'Support_Queue' });
    expect(fetchCalls).toHaveLength(5);
    expect(fetchCalls[0].url).toBe(INSTANCE + '/services/data/');
    expect(fetchCalls[1].url).toContain(encodeURIComponent('FieldDefinition'));
    expect(fetchCalls[2].url).toBe(
      INSTANCE + '/services/data/v68.0/query?q=' + encodeURIComponent(conversationResolveSoql(GUID)));
    expect(fetchCalls[3].url).toBe(
      INSTANCE + '/services/data/v68.0/query?q=' + encodeURIComponent(sessionResolveSoql(CONV_ID)));
    const patch = fetchCalls[4];
    expect(patch.method).toBe('PATCH');
    expect(patch.url).toBe(INSTANCE + `/services/data/v68.0/sobjects/MessagingSession/${SESSION_ROW}`);
    expect(patch.headers.authorization).toBe('Bearer tok-live');
    expect(JSON.parse(patch.body!)).toEqual({
      [ESCALATE_FIELD_HUMAN]: true,
      [ESCALATE_FIELD_REASON]: 'Model verdict: human -> channel Support_Queue.',
      [ESCALATE_FIELD_QUEUE]: 'Support_Queue',
    });
  });
  test('Salesforce-id conversation skips the Conversation lookup', async () => {
    stubFetch();
    fetchQueue.push(
      jsonOk([{ version: '68.0' }]),
      jsonOk({ records: [{ QualifiedApiName: 'Escalate_To_Human__c' }] }),
      jsonOk({ records: [{ Id: SESSION_ROW }] }),
      noContent(),
    );
    const result = await escalateToHuman(makeEnv(), scopeOf({ conversationId: CONV_ID }), decisionOf());
    expect(result.sessionId).toBe(SESSION_ROW);
    expect(fetchCalls).toHaveLength(4);
    expect(fetchCalls[2].url).toContain(encodeURIComponent(sessionResolveSoql(CONV_ID)));
  });
  test('absent Conversation or Session rows surface 404 without patching', async () => {
    stubFetch();
    fetchQueue.push(jsonOk([{ version: '68.0' }]), jsonOk({ records: [{ QualifiedApiName: 'Escalate_To_Human__c' }] }), jsonOk({ records: [] }));
    expect(await errorOf(() => escalateToHuman(makeEnv(), scopeOf(), decisionOf())))
      .toEqual({ status: 404, code: 'ESCALATE_CONVERSATION_NOT_FOUND' });
    expect(fetchCalls).toHaveLength(3);
    fetchCalls = [];
    resetFieldSurfaceCacheForTests();
    resetApiVersionCacheForTests();
    fetchQueue.push(
      jsonOk([{ version: '68.0' }]), jsonOk({ records: [{ QualifiedApiName: 'Escalate_To_Human__c' }] }), jsonOk({ records: [{ Id: CONV_ID }] }), jsonOk({ records: [] }));
    expect(await errorOf(() => escalateToHuman(makeEnv(), scopeOf(), decisionOf())))
      .toEqual({ status: 404, code: 'ESCALATE_SESSION_NOT_FOUND' });
    expect(fetchCalls).toHaveLength(4);
  });
  test('Salesforce PATCH auth failures surface 401/403', async () => {
    for (const [status, code] of [[401, 'SF_TOKEN_REJECTED'], [403, 'SF_ESCALATE_FORBIDDEN']] as const) {
      stubFetch();
      resetFieldSurfaceCacheForTests();
      resetApiVersionCacheForTests();
      fetchQueue.push(
        jsonOk([{ version: '68.0' }]), jsonOk({ records: [{ QualifiedApiName: 'Escalate_To_Human__c' }] }), jsonOk({ records: [{ Id: CONV_ID }] }),
        jsonOk({ records: [{ Id: SESSION_ROW }] }), statusOnly(status));
      expect(await errorOf(() => escalateToHuman(makeEnv(), scopeOf(), decisionOf())))
        .toEqual({ status, code });
    }
  });
  test('version discovery picks the newest advertised version', async () => {
    stubFetch();
    fetchQueue.push(
      jsonOk([{ version: '59.0' }, { version: '68.0' }, { version: '67.0' }]),
      jsonOk({ records: [{ QualifiedApiName: 'Escalate_To_Human__c' }] }),
      jsonOk({ records: [{ Id: SESSION_ROW }] }),
      noContent(),
    );
    await escalateToHuman(makeEnv(), scopeOf({ conversationId: CONV_ID }), decisionOf());
    expect(fetchCalls[2].url).toContain('/services/data/v68.0/query');
  });
  test('unusable version catalog surfaces 502', async () => {
    stubFetch();
    fetchQueue.push(jsonOk([]));
    expect(await errorOf(() => escalateToHuman(makeEnv(), scopeOf(), decisionOf())))
      .toEqual({ status: 502, code: 'SF_VERSION_DISCOVERY_FAILED' });
  });
});

describe('maybeEscalateHandoffTurn (pin-gated hook)', () => {
  const sessionOf = (over: Record<string, unknown> = {}) => ({
    id: 'gateway-session-1',
    agentScript: `sf-auth/${ORG}/E2E_Agent@` + 'b'.repeat(64),
    context: { channel: CHANNEL, subject: GUID },
    ...over,
  });
  const handoffView = () => ({
    sessionStatus: 'HANDOFF_PAUSED',
    turn: { turnOutput: { conversationalText: 'paused', conversationalTextGenerator: 'laya', handoff: { channel: 'Support_Queue', pausedAt: 1, reasoning: 'r1' } } },
  });
  const pinSession = async (env: GatewayEnv, sessionId: string) => {
    await env.STATE.prepare(
      'INSERT INTO gateway_conversations(tenant, channel_id, subject, gateway_session_id, worker_session, created, updated) VALUES(?,?,?,?,?,?,?)',
    ).bind(TEAM, PROXY_CONVERSATION_CHANNEL_PREFIX + CHANNEL, GUID, sessionId, 'worker-1', 1, 1).run();
  };

  test('pinned sfAuth handoff writes the live PATCH', async () => {
    stubFetch();
    fetchQueue.push(
      jsonOk([{ version: '68.0' }]), jsonOk({ records: [{ QualifiedApiName: 'Escalate_To_Human__c' }] }), jsonOk({ records: [{ Id: CONV_ID }] }),
      jsonOk({ records: [{ Id: SESSION_ROW }] }), noContent());
    const env = makeEnv();
    await pinSession(env, 'gateway-session-1');
    await maybeEscalateHandoffTurn(env, IDENTITY, sessionOf(), handoffView());
    expect(fetchCalls).toHaveLength(5);
    expect(JSON.parse(fetchCalls[4].body!)[ESCALATE_FIELD_QUEUE]).toBe('Support_Queue');
  });
  test('unpinned, foreign-pin, and local-script sessions never touch Salesforce', async () => {
    stubFetch();
    const env = makeEnv();
    await pinSession(env, 'some-other-session');
    await maybeEscalateHandoffTurn(env, IDENTITY, sessionOf(), handoffView());
    await maybeEscalateHandoffTurn(env, IDENTITY, sessionOf({ agentScript: 'some/local-script' }), handoffView());
    await maybeEscalateHandoffTurn(env, IDENTITY, sessionOf({ context: { channel: 'curl', subject: 'u1' } }), handoffView());
    expect(fetchCalls).toHaveLength(0);
  });
  test('non-handoff turns never touch Salesforce (or fail without a pin)', async () => {
    stubFetch();
    const env = makeEnv();
    await maybeEscalateHandoffTurn(env, IDENTITY, sessionOf(),
      { sessionStatus: 'ACTIVE', turn: { turnOutput: { conversationalText: 'hi' } } });
    expect(fetchCalls).toHaveLength(0);
  });
  test('write failures propagate (fail closed, no silent handoff)', async () => {
    stubFetch();
    fetchQueue.push(jsonOk([{ version: '68.0' }]), jsonOk({ records: [{ QualifiedApiName: 'Escalate_To_Human__c' }] }), jsonOk({ records: [] }));
    const env = makeEnv();
    await pinSession(env, 'gateway-session-1');
    expect(await errorOf(() => maybeEscalateHandoffTurn(env, IDENTITY, sessionOf(), handoffView())))
      .toEqual({ status: 404, code: 'ESCALATE_CONVERSATION_NOT_FOUND' });
  });
  test('local-script handoffs skip the pin read; pinned sfAuth handoffs read once', async () => {
    stubFetch();
    fetchQueue.push(
      jsonOk([{ version: '68.0' }]), jsonOk({ records: [{ QualifiedApiName: 'Escalate_To_Human__c' }] }), jsonOk({ records: [{ Id: CONV_ID }] }),
      jsonOk({ records: [{ Id: SESSION_ROW }] }), noContent());
    const env = makeEnv();
    await pinSession(env, 'gateway-session-1');
    let prepares = 0;
    const rawPrepare = env.STATE.prepare.bind(env.STATE);
    env.STATE.prepare = ((sql: string) => { prepares++; return rawPrepare(sql); }) as D1Database['prepare'];
    // Local-corpus handoff: the free org gate rejects before any D1 read.
    await maybeEscalateHandoffTurn(env, IDENTITY, sessionOf({ agentScript: 'some/local-script' }), handoffView());
    expect(prepares).toBe(0);
    // Pinned sfAuth handoff: exactly one pin read, then the live PATCH.
    await maybeEscalateHandoffTurn(env, IDENTITY, sessionOf(), handoffView());
    expect(prepares).toBe(1);
    expect(fetchCalls).toHaveLength(5);
  });
});

describe('resolveCreateIntegrations (layaAuto merge)', () => {
  const RULES = 'If the user asks for a human, route to queue Support_Queue.';
  test('auto enables laya only with rules, explicit settings always win', () => {
    expect(resolveCreateIntegrations({}, RULES, true).laya).toBe(true);
    expect(resolveCreateIntegrations({}, RULES, true).routingRules).toBe(RULES);
    expect(resolveCreateIntegrations({}, '', true).laya).toBe(false);
    expect(resolveCreateIntegrations({ laya: false }, RULES, true).laya).toBe(false);
    expect(resolveCreateIntegrations({ laya: true }, RULES, false).laya).toBe(true);
    expect(resolveCreateIntegrations({}, RULES, false).laya).toBe(false);
  });
  test('explicit laya without rules still fails closed', () => {
    expect(() => resolveCreateIntegrations({ laya: true }, '', false)).toThrow('HANDOFF_RULES_REQUIRED');
    expect(() => resolveCreateIntegrations({ laya: true }, '', true)).toThrow('HANDOFF_RULES_REQUIRED');
  });
});

describe('DEFAULT_SNAPSHOT_HANDOFF_RULES (explicit-request determinism)', () => {
  // The quoted phrases are LAYA exact-match triggers: explicit handoff
  // requests must escalate without depending on the LLM confidence bar
  // (sdo2 e2e-08 2026-10-27: multilingual scored "talk to a human"
  // below the bar 4/4). Behavioral coverage lives in tubot-laya
  // handoff-word-boundary.test.ts; this guards against silent removal.
  const PHRASES = [
    '"talk to a human"',
    '"speak to a human"',
    '"speak with a human agent"',
    '"talk to a live agent"',
    '"connect me to a human"',
  ];
  for (const phrase of PHRASES) {
    test(`quotes ${phrase}`, () => {
      expect(DEFAULT_SNAPSHOT_HANDOFF_RULES).toContain(phrase);
    });
  }
  test('routes explicit requests to the agent channel', () => {
    expect(DEFAULT_SNAPSHOT_HANDOFF_RULES).toContain('escalate to the agent');
  });
});

describe('field surface (packaged vs unpackaged orgs)', () => {
  test('namespaced org PATCHes tubot__ keys', async () => {
    stubFetch();
    fetchQueue.push(
      jsonOk([{ version: '68.0' }]),
      jsonOk({ records: [{ QualifiedApiName: 'tubot__Escalate_To_Human__c' }] }),
      jsonOk({ records: [{ Id: CONV_ID }] }),
      jsonOk({ records: [{ Id: SESSION_ROW }] }),
      noContent(),
    );
    await escalateToHuman(makeEnv(), scopeOf(), decisionOf());
    const patch = JSON.parse(fetchCalls[4].body!);
    expect(patch).toEqual({
      'tubot__Escalate_To_Human__c': true,
      'tubot__Escalation_Reason__c': 'Model verdict: human -> channel Support_Queue.',
      'tubot__varTargetQueueName__c': 'Support_Queue',
    });
  });
  test('missing surface fails closed before any resolve', async () => {
    stubFetch();
    fetchQueue.push(
      jsonOk([{ version: '68.0' }]),
      jsonOk({ records: [] }),
    );
    expect(await errorOf(() => escalateToHuman(makeEnv(), scopeOf(), decisionOf())))
      .toEqual({ status: 502, code: 'SF_ESCALATE_FIELDS_MISSING' });
    expect(fetchCalls).toHaveLength(2);
  });
  test('surface probe caches per org (second escalate skips it)', async () => {
    stubFetch();
    // Second escalate skips the surface probe AND version discovery (both
    // cached per org/instance).
    fetchQueue.push(
      jsonOk([{ version: '68.0' }]),
      jsonOk({ records: [{ QualifiedApiName: 'tubot__Escalate_To_Human__c' }] }),
      jsonOk({ records: [{ Id: CONV_ID }] }),
      jsonOk({ records: [{ Id: SESSION_ROW }] }),
      noContent(),
      jsonOk({ records: [{ Id: CONV_ID }] }),
      jsonOk({ records: [{ Id: SESSION_ROW }] }),
      noContent(),
    );
    await escalateToHuman(makeEnv(), scopeOf(), decisionOf());
    await escalateToHuman(makeEnv(), scopeOf(), decisionOf());
    expect(fetchCalls).toHaveLength(8);
    expect(fetchCalls.filter((c) => c.url.includes('FieldDefinition'))).toHaveLength(1);
  });
});

describe('withTimeout (FLK-08: waiter release + observed late settlement)', () => {
  // Test-only race bounds (origin: scenario needs, not product behavior):
  // QUICK forces the timeout path on a gated op, GENEROUS never fires on an
  // immediate op, UNHANDLED_FLUSH spans the runtime's rejection-delivery tick.
  const QUICK_TIMEOUT_MS = 10;
  const GENEROUS_TIMEOUT_MS = 1000;
  const UNHANDLED_FLUSH_MS = 25;
  test('fast operations resolve with their value (no timeout interference)', async () => {
    await expect(withTimeout(async () => 'ok', GENEROUS_TIMEOUT_MS)).resolves.toBe('ok');
    await expect(withTimeout(async () => { throw new Error('OP_FAILED'); }, GENEROUS_TIMEOUT_MS)).rejects.toThrow('OP_FAILED');
  });
  test('slow operations release the waiter; the late resolve is ignored', async () => {
    let gate!: (v: string) => void;
    const op = new Promise<string>((resolve) => { gate = resolve; });
    const outcome = await errorOf(() => withTimeout(() => op, QUICK_TIMEOUT_MS));
    expect(outcome).toEqual({ status: -1, code: 'SF_AUTH_RPC_TIMEOUT' });
    gate('late');
    expect(await op).toBe('late');
  });
  test('a late rejection after timeout never escapes as unhandled', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      let rejectOp!: (e: Error) => void;
      const op = new Promise<string>((_, reject) => { rejectOp = reject; });
      await expect(withTimeout(() => op, QUICK_TIMEOUT_MS, { label: 'test-late-reject' })).rejects.toThrow('SF_AUTH_RPC_TIMEOUT');
      // No local catch: only withTimeout's observer may handle this. Flush
      // macrotasks — an unobserved rejection delivers unhandledRejection here.
      rejectOp(new Error('LATE_RPC_FAILURE'));
      await new Promise((r) => setTimeout(r, UNHANDLED_FLUSH_MS));
      expect(unhandled).toEqual([]);
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }
  });
  test('pre-start abort never invokes the operation', async () => {
    const controller = new AbortController();
    controller.abort();
    let started = false;
    await expect(withTimeout(async () => { started = true; return 'x'; }, GENEROUS_TIMEOUT_MS, { signal: controller.signal }))
      .rejects.toThrow('SF_AUTH_RPC_TIMEOUT');
    expect(started).toBe(false);
  });
  test('mid-flight abort releases the waiter; the late resolve is ignored', async () => {
    const controller = new AbortController();
    let gate!: (v: string) => void;
    const op = new Promise<string>((resolve) => { gate = resolve; });
    const pending = withTimeout(() => op, GENEROUS_TIMEOUT_MS * 10, { signal: controller.signal, label: 'test-abort' });
    controller.abort();
    await expect(pending).rejects.toThrow('SF_AUTH_RPC_TIMEOUT');
    gate('late');
    expect(await op).toBe('late');
  });
});
