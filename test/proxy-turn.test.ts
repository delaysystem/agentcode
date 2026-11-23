import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
// Envelopes are signed with the REAL proxy signer: every guard accept proves
// byte-compatibility with what tubot-sf-proxy sends in production.
import { signAgentRpcArgs } from '../../tubot-sf-proxy/src/agent-sign.ts';
import { HttpError, httpError } from '../src/gateway-env.ts';
import type { GatewayEnv, PanelIdentity } from '../src/gateway-env.ts';
import { decodeSpoofVerdicts } from '../src/turn-context.ts';
import {
  AGENT_RPC_CALLER_ID, AgentTurnBroker, PROXY_CONVERSATION_CHANNEL_PREFIX,
  PROXY_TURN_IDEMPOTENCY_ENDPOINT, PROXY_TURN_SERVICE_USER, PROXY_TURN_TEXT_MAX,
  agentRpcKeys, agentTurnHandler, parseProxyTurnInput, proxyTurn, resetCountedConversationsForTests,
  shapeProxyTurnResult, verifyAgentEnvelope, wireToProxyInput,
  type ProxyTurnDeps,
} from '../src/proxy-turn.ts';
import { resetApiVersionCacheForTests, resetConnectionCacheForTests } from '../src/escalate.ts';
import { resetTeamAiCacheForTests } from '../src/team-usage.ts';

const KEY = 'test-proxy-agent-key-0123456789abcdef';
const NEXT_KEY = 'test-proxy-agent-next-0123456789abcdef';
const ORG_A = '00Dxx0000000001EAE';
const ORG_B = '00Dxx0000000002EAE';
const CHANNEL = '0Mjxx0000000001EAE';
const TEAM = 'team-test';
const AGENT = 'Coral Cloud Employee Agent';

const scopeOf = (over: Record<string, unknown> = {}) => ({
  teamId: TEAM, orgId: ORG_A, channelId: CHANNEL, agentName: AGENT, ...over,
});
const turnOf = (over: Record<string, unknown> = {}) => ({
  conversationId: 'conv-1', text: 'hello there', requestKey: 'rk-1', messageId: 'm-1', ...over,
});

// Real SQLite (bun:sqlite) behind a minimal D1-compatible shim, with the real
// gateway DDL applied: pin + idempotency SQL runs verbatim.
function makeD1() {
  const sqlite = new Database(':memory:');
  sqlite.exec(readFileSync(join(import.meta.dir, '../migrations/0009_gateway.sql'), 'utf8'));
  sqlite.exec(readFileSync(join(import.meta.dir, '../migrations/0013_gateway_spoof_verdicts.sql'), 'utf8'));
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
            __sql: sql,
            __params: params,
          };
        },
      };
    },
    batch: async (statements: Array<{ __sql: string; __params: unknown[] }>) =>
      statements.map((s) => ({
        success: true,
        results: sqlite.prepare(s.__sql).all(...s.__params) ?? [],
        meta: {},
      })),
  } as unknown as D1Database;
  return { db, sqlite };
}

const makeEnv = (over: Record<string, unknown> = {}) => ({
  STATE: makeD1().db, PROXY_AGENT_CALLER_KEY: KEY, ...over,
} as unknown as GatewayEnv);

const IDENTITY: PanelIdentity = { userId: 'u1', email: '', name: '', teamId: TEAM, teamName: '' };

// Queued-fetch stub for the turn-context verifier's live-SF reads (mirrors
// turn-context.test.ts): versions -> conversation -> session -> end-user.
const realFetch = globalThis.fetch;
let fetchQueue: Array<() => Response> = [];
afterEach(() => {
  globalThis.fetch = realFetch;
  fetchQueue = [];
  resetApiVersionCacheForTests();
  resetConnectionCacheForTests();
  resetCountedConversationsForTests();
});
function stubFetch() {
  globalThis.fetch = (async () => {
    const next = fetchQueue.shift();
    if (!next) throw new Error('fetch double exhausted');
    return next();
  }) as typeof fetch;
}
const jsonOk = (body: unknown) => () => Response.json(body);

/** Env with the sf-auth token binding the verifier resolves connections through. */
const makeVerifyEnv = (db: D1Database) => ({
  STATE: db,
  PROXY_AGENT_CALLER_KEY: KEY,
  SF_AUTH_CALLER_KEY: 'k'.repeat(40),
  SF_AUTH: {
    getTokenForChannel: async () => ({
      accessToken: 'tok-live', instanceUrl: 'https://orgfarm-1-dev-ed.develop.my.salesforce.com',
      expiresAt: Date.now() + 3600_000, orgId: ORG_A, teamId: TEAM,
    }),
  },
} as unknown as GatewayEnv);

const okView = (text: string) => ({
  sessionStatus: 'ACTIVE', turn: { turnOutput: { conversationalText: text } },
});

/** Fake session machinery: records calls, backs sessions in-memory. */
function makeDeps(runImpl?: (session: any, message: any) => unknown) {
  const calls: Array<[string, ...unknown[]]> = [];
  const sessions = new Map<string, { id: string; workerSession: string }>();
  const deps: ProxyTurnDeps = {
    createSession: async (_env, _id, input) => {
      calls.push(['create', input]);
      const id = crypto.randomUUID();
      const workerSession = 'worker-' + id;
      sessions.set(id, { id, workerSession });
      return { id, sessionId: workerSession };
    },
    getGatewaySession: async (_env, _id, id: string) => {
      calls.push(['get', id]);
      const found = sessions.get(id);
      if (!found) throw httpError(404, 'SESSION_NOT_FOUND');
      return found;
    },
    runMessage: async (_env, _id, session, message) => {
      calls.push(['run', session.id, message]);
      return runImpl ? runImpl(session, message) : okView('reply:' + message.text);
    },
  };
  return { calls, sessions, deps };
}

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

const nowSec = () => Math.floor(Date.now() / 1000);

describe('agent RPC guard (verifyAgentEnvelope)', () => {
  test('accepts an envelope from the real proxy signer', async () => {
    const scope = scopeOf();
    const turn = turnOf();
    const signed = await signAgentRpcArgs(KEY, ORG_A, 'agentTurn', [scope, turn]);
    expect(signed.caller).toBe(AGENT_RPC_CALLER_ID);
    await expect(verifyAgentEnvelope([KEY], 'agentTurn', [scope, turn], signed)).resolves.toEqual({ org: ORG_A });
  });

  test('accepts via the _NEXT rotation key', async () => {
    const scope = scopeOf();
    const turn = turnOf();
    const signed = await signAgentRpcArgs(NEXT_KEY, ORG_A, 'agentTurn', [scope, turn]);
    await expect(verifyAgentEnvelope([KEY, NEXT_KEY], 'agentTurn', [scope, turn], signed)).resolves.toEqual({ org: ORG_A });
  });

  test('rejects a wrong caller id', async () => {
    const scope = scopeOf();
    const turn = turnOf();
    const signed = { ...(await signAgentRpcArgs(KEY, ORG_A, 'agentTurn', [scope, turn])), caller: 'proxy' };
    expect(await errorOf(() => verifyAgentEnvelope([KEY], 'agentTurn', [scope, turn], signed)))
      .toEqual({ status: 401, code: 'rpc_unauthorized' });
  });

  test('rejects when envelope.org is not bound to the scope arg', async () => {
    // Signature is valid over these exact args; only the org binding is off.
    const scope = scopeOf({ orgId: ORG_B });
    const turn = turnOf();
    const signed = await signAgentRpcArgs(KEY, ORG_A, 'agentTurn', [scope, turn]);
    expect(await errorOf(() => verifyAgentEnvelope([KEY], 'agentTurn', [scope, turn], signed)))
      .toEqual({ status: 401, code: 'rpc_unauthorized' });
  });

  test('rejects a stale timestamp and a malformed org', async () => {
    const scope = scopeOf();
    const turn = turnOf();
    const stale = await signAgentRpcArgs(KEY, ORG_A, 'agentTurn', [scope, turn], {
      timestamp: String(nowSec() - 61), nonce: 'abcdefghijklmnopqrstuvwx',
    });
    expect(await errorOf(() => verifyAgentEnvelope([KEY], 'agentTurn', [scope, turn], stale)))
      .toEqual({ status: 401, code: 'rpc_unauthorized' });
    const badOrg = await signAgentRpcArgs(KEY, ORG_A, 'agentTurn', [scope, turn]);
    (badOrg as { org: string }).org = 'not-an-org';
    expect(await errorOf(() => verifyAgentEnvelope([KEY], 'agentTurn', [scope, turn], badOrg)))
      .toEqual({ status: 401, code: 'rpc_unauthorized' });
  });

  test('rejects a malformed nonce, signature, method and envelope shape', async () => {
    const scope = scopeOf();
    const turn = turnOf();
    const good = await signAgentRpcArgs(KEY, ORG_A, 'agentTurn', [scope, turn]);
    const badNonce = { ...good, nonce: 'too-short' };
    expect(await errorOf(() => verifyAgentEnvelope([KEY], 'agentTurn', [scope, turn], badNonce)))
      .toEqual({ status: 401, code: 'rpc_unauthorized' });
    const badSig = { ...good, signature: good.signature.slice(0, -2) + (good.signature.endsWith('AA') ? 'BB' : 'AA') };
    expect(await errorOf(() => verifyAgentEnvelope([KEY], 'agentTurn', [scope, turn], badSig)))
      .toEqual({ status: 401, code: 'rpc_unauthorized' });
    // Same envelope verified under another method name must fail.
    expect(await errorOf(() => verifyAgentEnvelope([KEY], 'other', [scope, turn], good)))
      .toEqual({ status: 401, code: 'rpc_unauthorized' });
    for (const envelope of [null, undefined, 'x', 42, {}]) {
      expect(await errorOf(() => verifyAgentEnvelope([KEY], 'agentTurn', [scope, turn], envelope)))
        .toEqual({ status: 401, code: 'rpc_unauthorized' });
    }
  });

  test('skips short keys; agentRpcKeys throws 503 when unconfigured', async () => {
    const scope = scopeOf();
    const turn = turnOf();
    const signed = await signAgentRpcArgs(KEY, ORG_A, 'agentTurn', [scope, turn]);
    expect(await errorOf(() => verifyAgentEnvelope(['short'], 'agentTurn', [scope, turn], signed)))
      .toEqual({ status: 401, code: 'rpc_unauthorized' });
    expect(() => agentRpcKeys({} as GatewayEnv)).toThrow('PROXY_AGENT_NOT_CONFIGURED');
    try {
      agentRpcKeys({} as GatewayEnv);
      throw new Error('expected throw');
    } catch (e) {
      expect(e).toBeInstanceOf(HttpError);
      expect((e as HttpError).status).toBe(503);
    }
    expect(agentRpcKeys({ PROXY_AGENT_CALLER_KEY: 'short', PROXY_AGENT_CALLER_KEY_NEXT: NEXT_KEY } as unknown as GatewayEnv))
      .toEqual([NEXT_KEY]);
  });
});

describe('wire mapping and input validation', () => {
  test('maps scope+turn onto a normalized input (agent rides the scope)', () => {
    const input = wireToProxyInput(scopeOf(), turnOf());
    expect(input).toEqual({
      teamId: TEAM, org: ORG_A, agent: AGENT, channel: CHANNEL,
      conversationId: 'conv-1', message: 'hello there', messageId: 'm-1', requestKey: 'rk-1',
    });
  });

  test('accepts turn echoes that match the scope, rejects ones that do not', () => {
    const matched = wireToProxyInput(scopeOf(), turnOf({ orgId: ORG_A, channelId: CHANNEL }));
    expect(matched.org).toBe(ORG_A);
    expect(matched.channel).toBe(CHANNEL);
    expect(() => wireToProxyInput(scopeOf(), turnOf({ orgId: ORG_B }))).toThrow('PROXY_CHANNEL_INVALID');
    expect(() => wireToProxyInput(scopeOf(), turnOf({ channelId: '0Mjxx0000000002EAE' }))).toThrow('PROXY_CHANNEL_INVALID');
    expect(() => wireToProxyInput(null, turnOf())).toThrow('PROXY_TURN_INVALID');
  });

  test('missing agent name fails closed (sfAuth path needs a selector)', () => {
    expect(() => wireToProxyInput(scopeOf({ agentName: undefined }), turnOf())).toThrow('SF_AGENT_REQUIRED');
    expect(() => wireToProxyInput(scopeOf({ agentName: '  ' }), turnOf())).toThrow('SF_AGENT_REQUIRED');
  });

  test('sfAuth-vs-script conflict is rejected before either resolves', () => {
    const both = {
      teamId: TEAM, org: ORG_A, agent: AGENT, agentScript: 'some/script',
      channel: CHANNEL, conversationId: 'c', message: 'hi', requestKey: 'r',
    };
    expect(() => parseProxyTurnInput(both)).toThrow('SF_AUTH_SOURCE_CONFLICT');
  });

  test('local script ref passes through as the alternate selector', () => {
    const input = parseProxyTurnInput({
      teamId: TEAM, org: ORG_A, agentScript: 'some/script',
      channel: CHANNEL, conversationId: 'c', message: 'hi', requestKey: 'r',
    });
    expect(input.agentScript).toBe('some/script');
    expect(input.agent).toBeUndefined();
  });

  test('scope, channel, org and text bounds are enforced', () => {
    const base = {
      teamId: TEAM, org: ORG_A, agent: AGENT,
      channel: CHANNEL, conversationId: 'c', message: 'hi', requestKey: 'r',
    };
    expect(() => parseProxyTurnInput({ ...base, teamId: 'bad team!' })).toThrow('PROXY_SCOPE_INVALID');
    expect(() => parseProxyTurnInput({ ...base, channel: 'not-a-channel' })).toThrow('PROXY_CHANNEL_INVALID');
    expect(() => parseProxyTurnInput({ ...base, org: 'bogus' })).toThrow('SF_AUTH_SELECTOR_INVALID');
    expect(() => parseProxyTurnInput({ ...base, message: '' })).toThrow('PROXY_TURN_INVALID');
    expect(() => parseProxyTurnInput({ ...base, message: 'x'.repeat(PROXY_TURN_TEXT_MAX + 1) })).toThrow('PROXY_TURN_INVALID');
    expect(() => parseProxyTurnInput({ ...base, requestKey: '' })).toThrow('PROXY_TURN_INVALID');
    expect(() => parseProxyTurnInput({ ...base, conversationId: '' })).toThrow('PROXY_TURN_INVALID');
    expect(() => parseProxyTurnInput({ ...base, agent: 'x'.repeat(161) })).toThrow('SF_AUTH_SELECTOR_INVALID');
    expect(() => parseProxyTurnInput('nope')).toThrow('PROXY_TURN_INVALID');
  });
});

describe('result shaping (LAYA handoff surfacing)', () => {
  const meta = { agentMs: 12, sessionId: 'sess-1' };
  test('plain turn: reply text, no handoff', () => {
    expect(shapeProxyTurnResult(okView('hi back'), meta)).toEqual({
      reply: 'hi back', handoff: false, spans: { agentMs: 12, modelMs: 0, llmCalls: 0, toolRounds: 0 }, sessionId: 'sess-1', failure: null, action: null, target: null,
    });
  });
  test('spans attribute model time, call count and tool rounds', () => {
    const view = {
      sessionStatus: 'ACTIVE',
      turn: {
        turnOutput: { conversationalText: 'done' },
        modelCalls: [{ operation: 'synthesize', durationMs: 1500 }, { operation: 'synthesize', durationMs: 250 }, { operation: 'infer' }],
        phases: { phase5_execution_synthesis: { toolRounds: [{ selectedAction: 'A' }, { selectedAction: 'B' }] } },
      },
    };
    expect(shapeProxyTurnResult(view, meta).spans).toEqual({ agentMs: 12, modelMs: 1750, llmCalls: 3, toolRounds: 2 });
  });
  test('last tool round attributes action and target', () => {
    const view = {
      sessionStatus: 'ACTIVE',
      turn: {
        failure: 'tool_target_not_described: describe 404',
        turnOutput: { conversationalText: "I couldn't complete that request." },
        phases: { phase5_execution_synthesis: { toolRounds: [
          { selectedAction: 'GetRecordDetails', invocation: { function: 'flow://ghost' } },
        ] } },
      },
    };
    expect(shapeProxyTurnResult(view, meta)).toMatchObject({ action: 'GetRecordDetails', target: 'flow://ghost' });
  });
  test('turn failure code surfaces, non-strings stay null', () => {
    const failed = { sessionStatus: 'ACTIVE', turn: { failure: 'TOOL_BUDGET_EXHAUSTED', turnOutput: { conversationalText: "I couldn't complete that request." } } };
    expect(shapeProxyTurnResult(failed, meta).failure).toBe('TOOL_BUDGET_EXHAUSTED');
    const odd = { sessionStatus: 'ACTIVE', turn: { failure: { code: 1 }, turnOutput: { conversationalText: 'x' } } };
    expect(shapeProxyTurnResult(odd, meta).failure).toBeNull();
  });
  test('HANDOFF_PAUSED session status escalates', () => {
    expect(shapeProxyTurnResult({ ...okView('bye'), sessionStatus: 'HANDOFF_PAUSED' }, meta).handoff).toBe(true);
  });
  test('handoff record in the turn output escalates', () => {
    const view = { sessionStatus: 'ACTIVE', turn: { turnOutput: { conversationalText: 'x', handoff: { reason: 'user asked' } } } };
    expect(shapeProxyTurnResult(view, meta).handoff).toBe(true);
  });
  test('laya-generated text escalates', () => {
    const view = {
      sessionStatus: 'ACTIVE',
      turn: { turnOutput: { conversationalText: 'x', conversationalTextGenerator: 'laya' } },
    };
    expect(shapeProxyTurnResult(view, meta).handoff).toBe(true);
  });
  test('missing text shapes to an empty reply', () => {
    expect(shapeProxyTurnResult({ sessionStatus: 'ACTIVE', turn: { turnOutput: {} } }, meta).reply).toBe('');
  });
  test('spans carry the winning rung ids from the last model call', () => {
    const view = {
      sessionStatus: 'ACTIVE',
      turn: {
        turnOutput: { conversationalText: 'done' },
        modelCalls: [
          { operation: 'synthesize', durationMs: 9000, status: 'FAILURE', provider: 'google-direct', model: 'gemini-3.5-flash-lite' },
          { operation: 'synthesize', durationMs: 1500, provider: 'cloudflare-workers-ai', model: '@cf/nvidia/nemotron-3-120b-a12b' },
        ],
      },
    };
    expect(shapeProxyTurnResult(view, meta).spans).toEqual({
      agentMs: 12, modelMs: 10500, llmCalls: 2, toolRounds: 0,
      provider: 'cloudflare-workers-ai', model: '@cf/nvidia/nemotron-3-120b-a12b',
    });
  });
  test('spans attribute trust gates, invokes and phases when present', () => {
    const view = {
      sessionStatus: 'ACTIVE',
      turn: {
        turnOutput: { conversationalText: 'done' },
        integrationMetrics: [
          { operation: 'LAYA', status: 'success', durationMs: 900 },
          { operation: 'TRUST_DETECTION', lane: 'input', status: 'success', durationMs: 120 },
        ],
        phases: { phase5_execution_synthesis: { toolRounds: [{ selectedAction: 'A', invocation: { function: 'flow://A', invokeMs: 1500, dispatchTimings: { orgMs: 100, lookupMs: 0, describeMs: 50, sfInvokeMs: 900, describeHits: 1 } } }] } },
      },
    };
    const phased = { ...meta, phases: { batchMs: 30, sessMs: 40, verifyMs: null, createMs: null, runMs: 3000, idemMs: 20 } };
    expect(shapeProxyTurnResult(view, phased).spans).toEqual({
      agentMs: 12, modelMs: 0, llmCalls: 0, toolRounds: 1,
      batchMs: 30, sessMs: 40, verifyMs: null, createMs: null, runMs: 3000, idemMs: 20,
      layaMs: 900, trustMs: 120, invokeMs: 1500,
      sfOrgMs: 100, sfLookupMs: 0, sfDescribeMs: 50, sfInvokeMs: 900, sfDescribeHits: 1,
    });
  });
  test('absent gates and invokes leave spans lean', () => {
    expect(shapeProxyTurnResult(okView('hi'), meta).spans).toEqual({ agentMs: 12, modelMs: 0, llmCalls: 0, toolRounds: 0 });
  });
  test('junk rung ids are omitted, never leaked', () => {
    const view = {
      sessionStatus: 'ACTIVE',
      turn: {
        turnOutput: { conversationalText: 'done' },
        modelCalls: [{ operation: 'synthesize', durationMs: 10, provider: 'has space', model: 'x'.repeat(200) }],
      },
    };
    expect(shapeProxyTurnResult(view, meta).spans).toEqual({ agentMs: 12, modelMs: 10, llmCalls: 1, toolRounds: 0 });
  });
});

describe('proxyTurn orchestration (pin + idempotency)', () => {
  const inputOf = (over: Record<string, unknown> = {}) => ({
    teamId: TEAM, org: ORG_A, agent: AGENT, channel: CHANNEL,
    conversationId: 'conv-1', message: 'hello', messageId: 'm-1', requestKey: 'rk-1', ...over,
  });
  const pinRow = (env: GatewayEnv, subject: string) =>
    env.STATE.prepare('SELECT gateway_session_id FROM gateway_conversations WHERE tenant = ? AND channel_id = ? AND subject = ?')
      .bind(TEAM, PROXY_CONVERSATION_CHANNEL_PREFIX + CHANNEL, subject)
      .first<{ gateway_session_id: string }>();

  test('first turn creates via the sfAuth selector, pins the conversation, runs the message', async () => {
    const env = makeEnv();
    const { calls, deps } = makeDeps();
    const result = await proxyTurn(env, IDENTITY, inputOf(), deps);
    expect(result.reply).toBe('reply:hello');
    expect(result.handoff).toBe(false);
    expect(result.spans.agentMs).toBeGreaterThanOrEqual(0);
    expect(result.sessionId).toBeTruthy();
    const created = calls.filter(([k]) => k === 'create');
    expect(created).toHaveLength(1);
    expect(created[0][1]).toEqual({
      sfAuth: { org: ORG_A, agent: AGENT }, actionMode: 'real', channel: CHANNEL, subject: 'conv-1', layaAuto: true,
      linked: {}, linkedDropUnknown: true, linkedVerified: [],
    });
    // Pin row anchors (team, namespaced channel, conversation) -> session.
    expect(await pinRow(env, 'conv-1')).toEqual({ gateway_session_id: result.sessionId });
    const runs = calls.filter(([k]) => k === 'run');
    expect(runs).toHaveLength(1);
    expect(runs[0][1]).toBe(result.sessionId);
    expect(runs[0][2]).toEqual({ id: 'm-1', text: 'hello' });
    // Idempotency row stored under the RPC endpoint label.
    const stored = await env.STATE.prepare('SELECT payload_hash, response FROM gateway_idempotency WHERE tenant = ? AND idem_key = ? AND endpoint = ?')
      .bind(TEAM, 'requestKey:rk-1', PROXY_TURN_IDEMPOTENCY_ENDPOINT)
      .first<{ payload_hash: string; response: string }>();
    expect(stored).toBeTruthy();
    // Stored row matches the live result except idemMs: the row is shaped
    // before its own write, so it keeps the 0 placeholder while the live
    // response carries the measured write duration.
    const storedResult = JSON.parse(stored!.response);
    expect(storedResult.spans.idemMs).toBe(0);
    expect({ ...storedResult, spans: { ...storedResult.spans, idemMs: result.spans.idemMs } }).toEqual(result);
  });

  test('proxy-created sfAuth sessions run tools live, never console dry-run', async () => {
    // Regression: an omitted actionMode compiled sf snapshots to console
    // (auto + legacyxml), so tool turns replied LOGGED dry-run text
    // ("calling action://... No action output was generated") instead of
    // live outputs. The product path must request real mode explicitly.
    const env = makeEnv();
    const { calls, deps } = makeDeps();
    await proxyTurn(env, IDENTITY, inputOf(), deps);
    const created = calls.filter(([k]) => k === 'create');
    expect(created).toHaveLength(1);
    expect((created[0][1] as Record<string, unknown>).actionMode).toBe('real');
  });

  test('second turn on the same conversation resumes the pinned session', async () => {
    const env = makeEnv();
    const { calls, deps } = makeDeps();
    const first = await proxyTurn(env, IDENTITY, inputOf(), deps);
    const second = await proxyTurn(env, IDENTITY, inputOf({ message: 'again', messageId: 'm-2', requestKey: 'rk-2' }), deps);
    expect(second.sessionId).toBe(first.sessionId);
    expect(second.reply).toBe('reply:again');
    expect(calls.filter(([k]) => k === 'create')).toHaveLength(1);
    // One get per turn: create+get on the first, pin-resume get on the second.
    expect(calls.filter(([k]) => k === 'get')).toHaveLength(2);
    expect(calls.filter(([k]) => k === 'run')).toHaveLength(2);
  });

  test('a different conversation pins a different session', async () => {
    const env = makeEnv();
    const { deps } = makeDeps();
    const a = await proxyTurn(env, IDENTITY, inputOf(), deps);
    const b = await proxyTurn(env, IDENTITY, inputOf({ conversationId: 'conv-2', requestKey: 'rk-2' }), deps);
    expect(b.sessionId).not.toBe(a.sessionId);
    expect(await pinRow(env, 'conv-2')).toEqual({ gateway_session_id: b.sessionId });
  });

  test('requestKey replay returns the stored response without running again', async () => {
    const env = makeEnv();
    const { calls, deps } = makeDeps();
    const first = await proxyTurn(env, IDENTITY, inputOf(), deps);
    const replay = await proxyTurn(env, IDENTITY, inputOf(), deps);
    // The stored row keeps idemMs 0 by design (shaped before the write) while
    // the live response carries the measured value, so a bare toEqual races
    // the millisecond boundary. Pin the documented stored shape, then compare
    // everything else exactly.
    expect(replay.spans.idemMs).toBe(0);
    expect({ ...replay, spans: { ...replay.spans, idemMs: first.spans.idemMs } }).toEqual(first);
    expect(calls.filter(([k]) => k === 'run')).toHaveLength(1);
  });

  test('requestKey reuse with different content is rejected', async () => {
    const env = makeEnv();
    const { deps } = makeDeps();
    await proxyTurn(env, IDENTITY, inputOf(), deps);
    expect(await errorOf(() => proxyTurn(env, IDENTITY, inputOf({ message: 'changed' }), deps)))
      .toEqual({ status: 400, code: 'IDEMPOTENCY_CONTENT_MISMATCH' });
  });

  test('pin pointing at a deleted session creates and re-pins', async () => {
    const env = makeEnv();
    const { calls, sessions, deps } = makeDeps();
    const first = await proxyTurn(env, IDENTITY, inputOf(), deps);
    sessions.delete(first.sessionId); // session gone server-side; pin row stays
    const second = await proxyTurn(env, IDENTITY, inputOf({ requestKey: 'rk-2' }), deps);
    expect(second.sessionId).not.toBe(first.sessionId);
    expect(calls.filter(([k]) => k === 'create')).toHaveLength(2);
    expect(await pinRow(env, 'conv-1')).toEqual({ gateway_session_id: second.sessionId });
  });

  test('recreatable pin failure (SESSION_EXPIRED) recreates once and retries', async () => {
    const env = makeEnv();
    let runs = 0;
    const { calls, deps } = makeDeps(() => {
      runs++;
      if (runs === 2) throw new Error('SESSION_EXPIRED');
      return okView('recovered');
    });
    const first = await proxyTurn(env, IDENTITY, inputOf(), deps);
    const second = await proxyTurn(env, IDENTITY, inputOf({ requestKey: 'rk-2' }), deps);
    expect(second.reply).toBe('recovered');
    expect(second.sessionId).not.toBe(first.sessionId);
    expect(calls.filter(([k]) => k === 'create')).toHaveLength(2);
    expect(await pinRow(env, 'conv-1')).toEqual({ gateway_session_id: second.sessionId });
  });

  test('HANDOFF_PAUSED run failure is rethrown, never resurrected', async () => {
    const env = makeEnv();
    let runs = 0;
    const { calls, deps } = makeDeps(() => {
      runs++;
      if (runs === 2) throw new Error('HANDOFF_PAUSED');
      return okView('ok');
    });
    const first = await proxyTurn(env, IDENTITY, inputOf(), deps);
    expect(await errorOf(() => proxyTurn(env, IDENTITY, inputOf({ requestKey: 'rk-2' }), deps)))
      .toEqual({ status: -1, code: 'HANDOFF_PAUSED' });
    expect(calls.filter(([k]) => k === 'create')).toHaveLength(1);
    expect(await pinRow(env, 'conv-1')).toEqual({ gateway_session_id: first.sessionId });
  });

  test('fresh-session run failure is not retried', async () => {
    const env = makeEnv();
    const { calls, deps } = makeDeps(() => { throw new Error('SESSION_EXPIRED'); });
    expect(await errorOf(() => proxyTurn(env, IDENTITY, inputOf(), deps)))
      .toEqual({ status: -1, code: 'SESSION_EXPIRED' });
    expect(calls.filter(([k]) => k === 'create')).toHaveLength(1);
  });

  test('agentScript input resolves through the local-script selector', async () => {
    const env = makeEnv();
    const { calls, deps } = makeDeps();
    const { agent: _drop, ...rest } = inputOf();
    await proxyTurn(env, IDENTITY, { ...rest, agentScript: 'some/script' }, deps);
    expect(calls.filter(([k]) => k === 'create')[0][1]).toEqual({
      agentScript: 'some/script', channel: CHANNEL, subject: 'conv-1', layaAuto: true,
      linked: {}, linkedDropUnknown: true, linkedVerified: [],
    });
  });

  test('handoff verdict on the run view surfaces on the result', async () => {
    const env = makeEnv();
    const { deps } = makeDeps(() => ({ ...okView('escalating'), sessionStatus: 'HANDOFF_PAUSED' }));
    const result = await proxyTurn(env, IDENTITY, inputOf(), deps);
    expect(result.handoff).toBe(true);
    expect(result.reply).toBe('escalating');
  });

  test('pin row persists empty spoof verdicts when verification passes through', async () => {
    const env = makeEnv();
    const { deps } = makeDeps();
    // Non-guid subject: the verifier passes through unlabeled.
    await proxyTurn(env, IDENTITY, inputOf(), deps);
    const row = await env.STATE.prepare('SELECT spoof_verdicts FROM gateway_conversations WHERE tenant = ? AND channel_id = ? AND subject = ?')
      .bind(TEAM, PROXY_CONVERSATION_CHANNEL_PREFIX + CHANNEL, 'conv-1')
      .first<{ spoof_verdicts: string }>();
    expect(decodeSpoofVerdicts(row!.spoof_verdicts)).toEqual({ verified: [], matched: {} });
  });

  test('forged linked values persist mismatched verdicts on the pin row (B5)', async () => {
    stubFetch();
    fetchQueue = [
      jsonOk([{ version: '68.0' }]),
      jsonOk({
        records: [{
          Id: '0Mw000000000002EAA', MessagingChannelId: CHANNEL,
          MessagingEndUserId: '0Pa000000000001EAA', EndUserContactId: '003000000000001EAA',
          EndUserAccountId: '001000000000001EAA', EndUserLanguage: 'en_US',
          ChannelType: 'Embedded', Status: 'Active',
          MessagingEndUser: { ContactId: '003000000000001EAA' },
        }],
      }),
    ];
    const { db } = makeD1();
    const env = makeVerifyEnv(db);
    const { deps } = makeDeps();
    const guid = '11111111-2222-4333-8444-555555555555';
    await proxyTurn(env, IDENTITY, inputOf({
      conversationId: guid,
      linked: { EndUserId: '0Pa000000000009EAA', ContactId: '003000000000009EAA' },
    }), deps);
    const row = await env.STATE.prepare('SELECT spoof_verdicts FROM gateway_conversations WHERE tenant = ? AND channel_id = ? AND subject = ?')
      .bind(TEAM, PROXY_CONVERSATION_CHANNEL_PREFIX + CHANNEL, guid)
      .first<{ spoof_verdicts: string }>();
    expect(row).toBeTruthy();
    const verdicts = decodeSpoofVerdicts(row!.spoof_verdicts);
    expect(verdicts!.matched['EndUserId']).toBe(false);
    expect(verdicts!.matched['ContactId']).toBe(false);
    expect(verdicts!.verified).toContain('EndUserId');
    expect(verdicts!.verified).toContain('ContactId');
    // PII rule: the persisted payload carries names + booleans only — the
    // forged values AND the server-truth values must both be absent.
    for (const secret of ['0Pa000000000009EAA', '003000000000009EAA', '0Pa000000000001EAA', '003000000000001EAA']) {
      expect(row!.spoof_verdicts).not.toContain(secret);
    }
  });

  test('mismatched pin-create POSTs a signed names-only event to the panel ingest route (S1)', async () => {
    stubFetch();
    const inner = globalThis.fetch;
    const seen: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (url: unknown, init: unknown) => {
      if (typeof url === 'string' && url.includes('/internal/security/spoof-mismatch')) {
        seen.push({ url, init: init as RequestInit });
        return Response.json({ ok: true });
      }
      return (inner as typeof fetch)(url as string, init as RequestInit);
    }) as typeof fetch;
    fetchQueue = [
      jsonOk([{ version: '68.0' }]),
      jsonOk({
        records: [{
          Id: '0Mw000000000002EAA', MessagingChannelId: CHANNEL,
          MessagingEndUserId: '0Pa000000000001EAA', EndUserContactId: '003000000000001EAA',
          EndUserAccountId: '001000000000001EAA', EndUserLanguage: 'en_US',
          ChannelType: 'Embedded', Status: 'Active',
          MessagingEndUser: { ContactId: '003000000000001EAA' },
        }],
      }),
    ];
    const SPOOF_KEY = 'test-spoof-mismatch-key-0123456789abcdef';
    const { db } = makeD1();
    const env = {
      ...makeVerifyEnv(db), SPOOF_MISMATCH_INTERNAL_KEY: SPOOF_KEY, PANEL_BASE_URL: 'https://panel.test',
    } as unknown as GatewayEnv;
    const { deps } = makeDeps();
    const guid = '22222222-3333-4444-8555-666666666666';
    const result = await proxyTurn(env, IDENTITY, inputOf({
      conversationId: guid,
      linked: { EndUserId: '0Pa000000000009EAA', ContactId: '003000000000009EAA' },
    }), deps);
    expect(result.reply).toBe('reply:hello');
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('https://panel.test/internal/security/spoof-mismatch');
    expect(seen[0].init.method).toBe('POST');
    const headers = seen[0].init.headers as Record<string, string>;
    expect(headers['x-tubot-sf-auth-timestamp']).toMatch(/^\d{10}$/);
    expect(headers['x-tubot-sf-auth-nonce']).toMatch(/^[A-Za-z0-9_-]{24}$/);
    // Strict allowlist: exactly the 6 names-only fields, no values.
    const rawBody = seen[0].init.body as string;
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(
      ['channelId', 'mismatchedKeys', 'orgId', 'sessionSubject', 'teamId', 'verifiedCount'],
    );
    expect(parsed.teamId).toBe(TEAM);
    expect(parsed.orgId).toBe(ORG_A);
    expect(parsed.channelId).toBe(CHANNEL);
    expect(parsed.sessionSubject).toBe(guid);
    expect([...(parsed.mismatchedKeys as string[])].sort()).toEqual(['ContactId', 'EndUserId']);
    expect(parsed.verifiedCount).toBeGreaterThanOrEqual(2);
    for (const secret of ['0Pa000000000009EAA', '003000000000009EAA', '0Pa000000000001EAA', '003000000000001EAA']) {
      expect(rawBody).not.toContain(secret);
    }
    // Byte-compat with the panel verifier: independently recompute the HMAC.
    const bodyDigest = createHash('sha256').update(rawBody, 'utf8').digest('base64url');
    const canonical = `POST\n/internal/security/spoof-mismatch\n${headers['x-tubot-sf-auth-timestamp']}\n${headers['x-tubot-sf-auth-nonce']}\n${bodyDigest}`;
    expect(headers['x-tubot-sf-auth-signature'])
      .toBe(createHmac('sha256', SPOOF_KEY).update(canonical, 'utf8').digest('base64url'));
  });

  test('clean pin-create sends no ingest POST (S1)', async () => {
    stubFetch();
    fetchQueue = [];
    const env = makeEnv({
      SPOOF_MISMATCH_INTERNAL_KEY: 'test-spoof-mismatch-key-0123456789abcdef',
      PANEL_BASE_URL: 'https://panel.test',
    });
    const { deps } = makeDeps();
    // Non-guid subject: pass-through verification, zero fetches. Any POST (or
    // any fetch at all) exhausts the empty queue and fails the test.
    const result = await proxyTurn(env, IDENTITY, inputOf(), deps);
    expect(result.reply).toBe('reply:hello');
  });

  test('mismatched turn without the ingest key still succeeds and sends nothing (S1)', async () => {
    stubFetch();
    fetchQueue = [
      jsonOk([{ version: '68.0' }]),
      jsonOk({
        records: [{
          Id: '0Mw000000000002EAA', MessagingChannelId: CHANNEL,
          MessagingEndUserId: '0Pa000000000001EAA', EndUserContactId: '003000000000001EAA',
          EndUserAccountId: '001000000000001EAA', EndUserLanguage: 'en_US',
          ChannelType: 'Embedded', Status: 'Active',
          MessagingEndUser: { ContactId: '003000000000001EAA' },
        }],
      }),
    ];
    const { db } = makeD1();
    const env = makeVerifyEnv(db);
    const { deps } = makeDeps();
    const guid = '33333333-4444-4555-8666-777777777777';
    // No SPOOF_MISMATCH_INTERNAL_KEY: a 3rd fetch (the POST) would exhaust
    // the queue and fail; the turn itself must still succeed.
    const result = await proxyTurn(env, IDENTITY, inputOf({
      conversationId: guid,
      linked: { EndUserId: '0Pa000000000009EAA', ContactId: '003000000000009EAA' },
    }), deps);
    expect(result.reply).toBe('reply:hello');
  });
});

describe('agentTurnHandler (guard-first RPC body)', () => {
  test('valid signed turn runs through the pinned session as the service user', async () => {
    const env = makeEnv();
    const { calls, deps } = makeDeps();
    const scope = scopeOf();
    const turn = turnOf();
    const signed = await signAgentRpcArgs(KEY, ORG_A, 'agentTurn', [scope, turn]);
    const result = await agentTurnHandler(env, scope, turn, signed, deps);
    expect(result.reply).toBe('reply:hello there');
    const created = calls.filter(([k]) => k === 'create');
    expect(created).toHaveLength(1);
    expect(created[0][1]).toEqual({
      sfAuth: { org: ORG_A, agent: AGENT }, actionMode: 'real', channel: CHANNEL, subject: 'conv-1', layaAuto: true,
      linked: {}, linkedDropUnknown: true, linkedVerified: [],
    });
    // Tenant scoping comes from the verified scope teamId.
    const pin = await env.STATE.prepare('SELECT tenant FROM gateway_conversations WHERE subject = ?')
      .bind('conv-1').first<{ tenant: string }>();
    expect(pin).toEqual({ tenant: TEAM });
    expect(PROXY_TURN_SERVICE_USER).toBe('sf-proxy-rpc');
  });

  test('guard runs first: a bad envelope never touches session machinery', async () => {
    const env = makeEnv();
    const { calls, deps } = makeDeps();
    const scope = scopeOf();
    const turn = turnOf();
    const signed = await signAgentRpcArgs(KEY, ORG_A, 'agentTurn', [scope, turn]);
    const tampered = { ...signed, signature: 'x' + signed.signature.slice(1) };
    expect(await errorOf(() => agentTurnHandler(env, scope, turn, tampered, deps)))
      .toEqual({ status: 401, code: 'rpc_unauthorized' });
    expect(calls).toHaveLength(0);
  });

  test('handler rejects scope/turn mismatches after the guard passes', async () => {
    const env = makeEnv();
    const { calls, deps } = makeDeps();
    const scope = scopeOf();
    const turn = turnOf({ orgId: ORG_B });
    const signed = await signAgentRpcArgs(KEY, ORG_A, 'agentTurn', [scope, turn]);
    expect(await errorOf(() => agentTurnHandler(env, scope, turn, signed, deps)))
      .toEqual({ status: 400, code: 'PROXY_CHANNEL_INVALID' });
    expect(calls).toHaveLength(0);
  });
});

describe('AgentTurnBroker entrypoint', () => {
  test('exposes the agentTurn RPC method the proxy binding targets', () => {
    expect(typeof AgentTurnBroker).toBe('function');
    expect(typeof AgentTurnBroker.prototype.agentTurn).toBe('function');
    // Instantiable off workerd via the fallback base (bun here).
    const broker = new AgentTurnBroker({} as never, makeEnv() as never);
    expect((broker as unknown as { env: unknown }).env).toBeTruthy();
  });
});

describe('usage gate (check-and-count on session-create)', () => {
  const BILLING_KEY = 'test-billing-internal-key-0123456789abcdef';
  // Team-key cache is module-global: reset between cases so stubbed 404s
  // cannot leak across tests sharing TEAM.
  afterEach(() => resetTeamAiCacheForTests());
  const inputOf = (over: Record<string, unknown> = {}) => ({
    teamId: TEAM, org: ORG_A, agent: AGENT, channel: CHANNEL,
    conversationId: 'conv-1', message: 'hello', messageId: 'm-1', requestKey: 'rk-1', ...over,
  });
  const usageEnv = () => makeEnv({ PANEL_BASE_URL: 'https://panel.test', BILLING_INTERNAL_KEY: BILLING_KEY });
  // Panel-only stub: usage/key URLs answered from the queue, anything else
  // throws (proves the gate is the only new fetch on these paths). Queue
  // entries are bodies (200), Errors (throw), or {status, body} tuples.
  const stubPanel = (...entries: unknown[]) => {
    const queue = [...entries];
    globalThis.fetch = (async (url: unknown) => {
      if (!String(url).startsWith('https://panel.test/')) throw new Error('unexpected fetch ' + String(url));
      const next = queue.shift();
      if (next === undefined) throw new Error('panel fetch queue exhausted');
      if (next instanceof Error) throw next;
      const tuple = next as { status?: unknown; body?: unknown };
      if (tuple && typeof tuple === 'object' && typeof tuple.status === 'number' && 'body' in tuple) {
        return new Response(JSON.stringify(tuple.body), { status: tuple.status });
      }
      return Response.json(next);
    }) as typeof fetch;
  };

  test('over_cap reply action returns the limit copy without creating', async () => {
    const env = usageEnv();
    const { calls, deps } = makeDeps();
    stubPanel({ allowed: false, reason: 'over_cap', overcapAction: 'reply' });
    const result = await proxyTurn(env, IDENTITY, inputOf(), deps);
    expect(result.handoff).toBe(false);
    expect(result.reply).toContain('conversation limit');
    expect(result.failure).toBe('OVER_CAP_LIMIT');
    expect(calls.filter(([k]) => k === 'create')).toHaveLength(0);
    expect(calls.filter(([k]) => k === 'run')).toHaveLength(0);
    expect(await pinRow(env, 'conv-1')).toBeNull();
  });

  test('over_cap human action returns handoff; agentforce returns released', async () => {
    const env = usageEnv();
    const { deps } = makeDeps();
    stubPanel({ allowed: false, reason: 'over_cap', overcapAction: 'human' });
    const human = await proxyTurn(env, IDENTITY, inputOf(), deps);
    expect(human.handoff).toBe(true);
    expect(human.failure).toBe('OVER_CAP_HUMAN');
    stubPanel({ allowed: false, reason: 'over_cap', overcapAction: 'agentforce' });
    const released = await proxyTurn(env, IDENTITY, inputOf({ conversationId: 'conv-2', requestKey: 'rk-2' }), deps);
    expect(released.released).toBe(true);
    expect(released.failure).toBe('OVER_CAP_RELEASED');
  });

  test('suspended and keyless teams get the unavailable reply', async () => {
    const env = usageEnv();
    const { deps } = makeDeps();
    stubPanel({ allowed: false, reason: 'suspended', overcapAction: 'reply' });
    const suspended = await proxyTurn(env, IDENTITY, inputOf(), deps);
    expect(suspended.failure).toBe('ACCOUNT_SUSPENDED');
    expect(suspended.reply).toContain('unavailable');
    stubPanel({ allowed: false, reason: 'needs_key', overcapAction: 'reply' });
    const keyless = await proxyTurn(env, IDENTITY, inputOf({ conversationId: 'conv-2', requestKey: 'rk-2' }), deps);
    expect(keyless.failure).toBe('TEAM_KEY_REQUIRED');
  });

  test('duplicate Panel verdicts create exactly one session', async () => {
    const env = usageEnv();
    const { calls, deps } = makeDeps();
    stubPanel({ allowed: true, duplicate: true });
    const result = await proxyTurn(env, IDENTITY, inputOf(), deps);
    expect(result.reply).toBe('reply:hello');
    expect(calls.filter(([k]) => k === 'create')).toHaveLength(1);
  });

  test('pinned turns skip the Panel check; fail-open transports create', async () => {
    const env = usageEnv();
    const { calls, deps } = makeDeps();
    stubPanel({ allowed: true });
    await proxyTurn(env, IDENTITY, inputOf(), deps);
    // Pin exists now: no Panel fetch may fire (queue would throw).
    stubPanel();
    const second = await proxyTurn(env, IDENTITY, inputOf({ message: 'again', messageId: 'm-2', requestKey: 'rk-2' }), deps);
    expect(second.reply).toBe('reply:again');
    stubPanel(new Error('boom'));
    const third = await proxyTurn(env, IDENTITY, inputOf({ conversationId: 'conv-3', messageId: 'm-3', requestKey: 'rk-3' }), deps);
    expect(third.reply).toBe('reply:hello');
    expect(calls.filter(([k]) => k === 'create')).toHaveLength(2);
  });

  test('recreate after pin loss skips the Panel recheck for counted conversations (COST-24)', async () => {
    const env = usageEnv();
    const { calls, deps } = makeDeps();
    stubPanel({ allowed: true });
    let usageFetches = 0;
    const panelStub = globalThis.fetch;
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      if (String(url).includes('/internal/usage/check')) usageFetches++;
      return (panelStub as typeof fetch)(url as string, init);
    }) as typeof fetch;
    await proxyTurn(env, IDENTITY, inputOf({ conversationId: 'conv-counted' }), deps);
    expect(calls.filter(([k]) => k === 'create')).toHaveLength(1);
    expect(usageFetches).toBe(1);
    // Drop the pin (D1 eviction): the next turn recreates the session, but
    // the usage RPC must not refire — Panel would answer duplicate:true.
    await env.STATE.prepare('DELETE FROM gateway_conversations WHERE tenant = ? AND subject = ?')
      .bind(TEAM, 'conv-counted').run();
    const second = await proxyTurn(env, IDENTITY, inputOf({ conversationId: 'conv-counted', messageId: 'm-2', requestKey: 'rk-2' }), deps);
    expect(second.reply).toBe('reply:hello');
    expect(calls.filter(([k]) => k === 'create')).toHaveLength(2);
    expect(usageFetches).toBe(1);
  });

  test('denials are never cached: the next turn rechecks Panel', async () => {
    const env = usageEnv();
    const { calls, deps } = makeDeps();
    stubPanel({ allowed: false, reason: 'over_cap', overcapAction: 'reply' }, { allowed: true });
    const denied = await proxyTurn(env, IDENTITY, inputOf({ conversationId: 'conv-deny' }), deps);
    expect(denied.failure).toBe('OVER_CAP_LIMIT');
    // Same conversation, fresh requestKey: a cached denial would deny again
    // without consuming the queue; the recheck consumes {allowed:true}.
    const retry = await proxyTurn(env, IDENTITY, inputOf({ conversationId: 'conv-deny', messageId: 'm-2', requestKey: 'rk-2' }), deps);
    expect(retry.reply).toBe('reply:hello');
    expect(calls.filter(([k]) => k === 'create')).toHaveLength(1);
  });

  test('mid-session key delete shapes unavailable without running inference', async () => {
    const env = usageEnv();
    const { calls, deps } = makeDeps();
    stubPanel({ allowed: true });
    await proxyTurn(env, IDENTITY, inputOf(), deps);
    stubPanel({ status: 404, body: { configured: false, state: 'free' } });
    const second = await proxyTurn(env, IDENTITY, inputOf({ message: 'again', messageId: 'm-2', requestKey: 'rk-2' }), deps);
    expect(second.failure).toBe('TEAM_KEY_REQUIRED');
    expect(second.reply).toContain('unavailable');
    expect(calls.filter(([k]) => k === 'run')).toHaveLength(1);
  });

  const pinRow = (env: GatewayEnv, subject: string) =>
    env.STATE.prepare('SELECT gateway_session_id FROM gateway_conversations WHERE tenant = ? AND channel_id = ? AND subject = ?')
      .bind(TEAM, PROXY_CONVERSATION_CHANNEL_PREFIX + CHANNEL, subject)
      .first<{ gateway_session_id: string }>();
});
