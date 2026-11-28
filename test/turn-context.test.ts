import { afterEach, describe, expect, test } from 'bun:test';
import type { GatewayEnv } from '../src/gateway-env.ts';
import { HttpError } from '../src/gateway-env.ts';
import { proxyTurn } from '../src/proxy-turn.ts';
import { resetApiVersionCacheForTests, resetConnectionCacheForTests } from '../src/escalate.ts';
import { decodeSpoofVerdicts, encodeSpoofVerdicts, linkedContext, parseSuppliedLinked, verifyTurnContext } from '../src/turn-context.ts';

const TEAM = 'd1_org-00Dg5000';
const ORG = '00Dg500000FO8OnEAL';
const CHANNEL = '0Mjg5000000UvVVCA0';
const GUID = '11111111-2222-4333-8444-555555555555';
const CONV_ID = '0Mw000000000001EAA';
const SESSION_ID = '0Mw000000000002EAA';
const ENDUSER_ID = '0Pa000000000001EAA';
const CONTACT_ID = '003000000000001EAA';
const ACCOUNT_ID = '001000000000001EAA';
const INSTANCE = 'https://orgfarm-1-dev-ed.develop.my.salesforce.com';
const KEY = 'k'.repeat(40);

const realFetch = globalThis.fetch;
let fetchQueue: Array<() => Response> = [];
afterEach(() => {
  globalThis.fetch = realFetch;
  fetchQueue = [];
  resetApiVersionCacheForTests();
  resetConnectionCacheForTests();
});
function stubFetch() {
  globalThis.fetch = (async () => {
    const next = fetchQueue.shift();
    if (!next) throw new Error('fetch double exhausted');
    return next();
  }) as typeof fetch;
}
const jsonOk = (body: unknown) => () => Response.json(body);

const makeEnv = () => ({
  SF_AUTH_CALLER_KEY: KEY,
  SF_AUTH: {
    getTokenForChannel: async () => ({
      accessToken: 'tok-live', instanceUrl: INSTANCE,
      expiresAt: Date.now() + 3600_000, orgId: ORG, teamId: TEAM,
    }),
  },
} as unknown as GatewayEnv);

const scopeOf = (over: Record<string, unknown> = {}) => ({
  teamId: TEAM, orgId: ORG, channelId: CHANNEL, conversationId: GUID, ...over,
});

describe('parseSuppliedLinked', () => {
  test('accepts a bounded string map, passes undefined through', () => {
    expect(parseSuppliedLinked(undefined)).toBeUndefined();
    expect(parseSuppliedLinked({ EndUserId: ENDUSER_ID })).toEqual({ EndUserId: ENDUSER_ID });
  });
  test('rejects non-objects, bad keys, non-strings, and oversize maps', async () => {
    const bad = [
      null, [], 'x', 42,
      { 'bad-key!': 'v' }, { '': 'v' }, { ['k'.repeat(65)]: 'v' },
      { EndUserId: 42 }, { EndUserId: null }, { EndUserId: 'v'.repeat(257) },
      Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, 'v'])),
      { a: 'x'.repeat(2000), b: 'y'.repeat(2000) },
    ];
    for (const raw of bad) {
      let code = '';
      try {
        parseSuppliedLinked(raw);
      } catch (e) {
        code = e instanceof HttpError ? e.message : String(e);
      }
      expect(code).toBe('LINKED_CONTEXT_INVALID');
    }
  });
});

describe('verifyTurnContext', () => {
  test('non-guid subjects pass through labeled; bad scopes on guid subjects fail closed (no SF calls)', async () => {
    stubFetch();
    const supplied = { EndUserId: 'forged' };
    const direct = await verifyTurnContext(makeEnv(), scopeOf({ conversationId: 'subj-direct-1' }), supplied);
    expect(direct.linked).toEqual(supplied);
    expect(direct.verified).toEqual([]);
    expect(direct.matched).toEqual({});
    for (const scope of [
      scopeOf({ teamId: '' }),
      scopeOf({ channelId: 'x'.repeat(33) }),
    ]) {
      const out = await verifyTurnContext(makeEnv(), scope, supplied);
      expect(out.linked).toEqual({ EndUserId: null });
      expect(out.verified).toEqual([]);
      expect(out.matched).toEqual({});
    }
    expect(fetchQueue).toHaveLength(0);
  });

  test('server truth overrides forged supplied values; verdicts recorded', async () => {
    stubFetch();
    // Folded fast path: version + one session query (no nested end-user on
    // this row, so @MessagingEndUser.* stay supplied, as before).
    fetchQueue = [
      jsonOk([{ version: '68.0' }]),
      jsonOk({ records: [{ Id: SESSION_ID, ConversationId: CONV_ID, MessagingEndUserId: ENDUSER_ID }] }),
    ];
    const out = await verifyTurnContext(makeEnv(), scopeOf(), {
      EndUserId: '0Pa000000000009EAA', // forged: must lose to server truth
      ClientOnly: 'page-cart-7', // unresolvable: passes through unlabeled-verified
    });
    expect(out.linked['EndUserId']).toBe(ENDUSER_ID);
    expect(out.linked['SessionId']).toBe(SESSION_ID);
    expect(out.linked['ClientOnly']).toBe('page-cart-7');
    expect(out.verified).toContain('EndUserId');
    expect(out.matched['EndUserId']).toBe(false);
    expect(out.verified).not.toContain('ClientOnly');
    expect(fetchQueue).toHaveLength(0);
  });

  test('matching supplied values verify clean; unknown conversation fails closed', async () => {
    stubFetch();
    fetchQueue = [
      jsonOk([{ version: '68.0' }]),
      jsonOk({ records: [{ Id: SESSION_ID, MessagingEndUserId: ENDUSER_ID }] }),
    ];
    const out = await verifyTurnContext(makeEnv(), scopeOf(), { EndUserId: ENDUSER_ID });
    expect(out.matched['EndUserId']).toBe(true);
    expect(out.verified).toContain('EndUserId');
    expect(fetchQueue).toHaveLength(0);

    stubFetch();
    resetApiVersionCacheForTests();
    fetchQueue = [jsonOk([{ version: '68.0' }]), jsonOk({ records: [] })];
    const miss = await verifyTurnContext(makeEnv(), scopeOf(), { EndUserId: ENDUSER_ID });
    expect(miss.linked).toEqual({ EndUserId: null });
    expect(miss.verified).toEqual([]);
    // Empty fold fails closed without firing the legacy fallback.
    expect(fetchQueue).toHaveLength(0);
  });

  test('SF/auth failures fail closed on nulls, never throw', async () => {
    stubFetch();
    fetchQueue = [() => { throw new Error('socket hangup'); }];
    const out = await verifyTurnContext(makeEnv(), scopeOf(), { EndUserId: ENDUSER_ID });
    expect(out.linked).toEqual({ EndUserId: null });
    expect(out.verified).toEqual([]);
  });
});

describe('linkedContext dropUnknown', () => {
  const vars = {
    EndUserId: { kind: 'linked', type: 'string', tier: 1 },
    Nickname: { kind: 'mutable', type: 'string', tier: 2 },
  } as Record<string, any>;
  test('strict by default: unknown keys reject', () => {
    expect(() => linkedContext(vars, { EndUserId: 'a', Nope: 'b' })).toThrow('LINKED_CONTEXT_UNKNOWN');
  });
  test('dropUnknown filters to schema sources and reports dropped', () => {
    const dropped: string[] = [];
    const parsed = linkedContext(vars, { EndUserId: 'a', Nope: 'b' }, { dropUnknown: true, dropped });
    expect(parsed).toEqual({ EndUserId: 'a' });
    expect(dropped).toEqual(['Nope']);
  });
  test('still throws when a declared linked var has no value and no default', () => {
    expect(() => linkedContext(vars, {}, { dropUnknown: true })).toThrow('LINKED_BINDING_OR_DEFAULT_INVALID:EndUserId');
  });
});

describe('verifyTurnContext dotted sources (W2)', () => {
  // Snapshot schemas declare linked sources as dotted `@SObject.Field` paths
  // (CoolAgent probe: EndUserId <- @MessagingSession.MessagingEndUserId, ...),
  // and linkedContext matches strictly on that spelling. Developer-name-only
  // truth is dropped by the allowlist and the create throws
  // LINKED_BINDING_OR_DEFAULT_INVALID (the run44 agent_pending wedge), so the
  // verifier must emit the dotted sources itself — clients cannot mint them.
  const COOL_SOURCES = [
    '@MessagingSession.MessagingEndUserId',
    '@MessagingSession.Id',
    '@MessagingEndUser.ContactId',
    '@MessagingSession.EndUserLanguage',
    '@MessagingSession.ChannelType',
  ];
  const sessionRow = () => ({
    Id: SESSION_ID, MessagingChannelId: CHANNEL, MessagingEndUserId: ENDUSER_ID,
    EndUserContactId: CONTACT_ID, EndUserAccountId: ACCOUNT_ID,
    EndUserLanguage: 'en_US', ChannelType: 'Embedded', Status: 'Active',
    MessagingEndUser: { ContactId: CONTACT_ID },
  });
  // Folded fast path: version + one session query carrying the nested
  // end-user ContactId (was: conv + session + enduser queries).
  const fullQueue = () => [
    jsonOk([{ version: '68.0' }]),
    jsonOk({ records: [sessionRow()] }),
  ];
  const coolAgentVars = () => ({
    EndUserId: { kind: 'linked', type: 'string', tier: 0, linkedTo: '@MessagingSession.MessagingEndUserId' },
    RoutableId: { kind: 'linked', type: 'string', tier: 0, linkedTo: '@MessagingSession.Id' },
    ContactId: { kind: 'linked', type: 'string', tier: 0, linkedTo: '@MessagingEndUser.ContactId' },
    EndUserLanguage: { kind: 'linked', type: 'string', tier: 0, linkedTo: '@MessagingSession.EndUserLanguage' },
    ChannelType: { kind: 'linked', type: 'string', tier: 0, linkedTo: '@MessagingSession.ChannelType' },
  }) as Record<string, any>;

  test('server truth carries all five CoolAgent dotted sources plus aliases', async () => {
    stubFetch();
    fetchQueue = fullQueue();
    const out = await verifyTurnContext(makeEnv(), scopeOf(), undefined);
    expect(out.linked['@MessagingSession.MessagingEndUserId']).toBe(ENDUSER_ID);
    expect(out.linked['@MessagingSession.Id']).toBe(SESSION_ID);
    expect(out.linked['@MessagingEndUser.ContactId']).toBe(CONTACT_ID);
    expect(out.linked['@MessagingSession.EndUserLanguage']).toBe('en_US');
    expect(out.linked['@MessagingSession.ChannelType']).toBe('Embedded');
    expect(out.linked['EndUserId']).toBe(ENDUSER_ID);
    expect(out.linked['RoutableId']).toBe(SESSION_ID);
    expect(out.linked['ContactId']).toBe(CONTACT_ID);
    expect(out.linked['ChannelType']).toBe('Embedded');
    expect(out.linked['ChannelId']).toBe(CHANNEL);
    for (const source of COOL_SOURCES) expect(out.verified).toContain(source);
    expect('ChannelName' in out.linked).toBe(false);
  });

  test('CoolAgent-shaped schema resolves from server truth; dev-name-only starves it', async () => {
    stubFetch();
    fetchQueue = fullQueue();
    const out = await verifyTurnContext(makeEnv(), scopeOf(), undefined);
    const parsed = linkedContext(coolAgentVars(), out.linked, { dropUnknown: true });
    expect(parsed['@MessagingSession.MessagingEndUserId']).toBe(ENDUSER_ID);
    expect(parsed['@MessagingSession.Id']).toBe(SESSION_ID);
    expect(parsed['@MessagingEndUser.ContactId']).toBe(CONTACT_ID);
    expect(parsed['@MessagingSession.EndUserLanguage']).toBe('en_US');
    expect(parsed['@MessagingSession.ChannelType']).toBe('Embedded');
    // The wedge mechanism, pinned: without dotted keys the allowlist drops
    // every developer-name value and the create throws on the first binding.
    expect(() => linkedContext(coolAgentVars(), {
      EndUserId: ENDUSER_ID, RoutableId: SESSION_ID, ContactId: CONTACT_ID,
      EndUserLanguage: 'en_US', ChannelType: 'Embedded',
    }, { dropUnknown: true })).toThrow('LINKED_BINDING_OR_DEFAULT_INVALID:EndUserId');
  });

  test('forged client identity loses to server truth on both spellings', async () => {
    stubFetch();
    fetchQueue = fullQueue();
    const out = await verifyTurnContext(makeEnv(), scopeOf(), {
      EndUserId: '0Pa000000000009EAA', ContactId: '003000000000009EAA',
    });
    expect(out.linked['EndUserId']).toBe(ENDUSER_ID);
    expect(out.linked['@MessagingSession.MessagingEndUserId']).toBe(ENDUSER_ID);
    expect(out.linked['ContactId']).toBe(CONTACT_ID);
    expect(out.linked['@MessagingEndUser.ContactId']).toBe(CONTACT_ID);
    expect(out.matched['EndUserId']).toBe(false);
    expect(out.matched['ContactId']).toBe(false);
  });

  test('guest end-user (null ContactId) binds verified null instead of wedging', async () => {
    stubFetch();
    fetchQueue = [
      jsonOk([{ version: '68.0' }]),
      jsonOk({ records: [{ ...sessionRow(), EndUserContactId: null, EndUserAccountId: null, MessagingEndUser: { ContactId: null } }] }),
    ];
    const out = await verifyTurnContext(makeEnv(), scopeOf(), undefined);
    expect(out.linked['@MessagingEndUser.ContactId']).toBeNull();
    expect(out.linked['ContactId']).toBeNull();
    expect(out.linked['@MessagingSession.EndUserContactId']).toBeNull();
    expect(out.verified).toContain('@MessagingEndUser.ContactId');
    // The run56/run60 wedge, pinned: the schema resolves with a null binding
    // instead of throwing LINKED_BINDING_OR_DEFAULT_INVALID:ContactId.
    const parsed = linkedContext(coolAgentVars(), out.linked, { dropUnknown: true });
    expect(parsed['@MessagingEndUser.ContactId']).toBeNull();
    expect(parsed['@MessagingSession.MessagingEndUserId']).toBe(ENDUSER_ID);
  });

  test('forged values mismatch against verified-null truth', async () => {
    stubFetch();
    fetchQueue = [
      jsonOk([{ version: '68.0' }]),
      jsonOk({ records: [{ ...sessionRow(), EndUserContactId: null, MessagingEndUser: { ContactId: null } }] }),
    ];
    const out = await verifyTurnContext(makeEnv(), scopeOf(), {
      EndUserId: ENDUSER_ID, ContactId: CONTACT_ID,
    });
    expect(out.linked['ContactId']).toBeNull();
    expect(out.matched['ContactId']).toBe(false);
    expect(out.matched['EndUserId']).toBe(true);
  });

  test('unreadable EndUser record keeps session truth, omits EndUser keys', async () => {
    stubFetch();
    fetchQueue = [
      jsonOk([{ version: '68.0' }]),
      jsonOk({ records: [{ ...sessionRow(), MessagingEndUser: null }] }),
    ];
    const out = await verifyTurnContext(makeEnv(), scopeOf(), undefined);
    expect(out.linked['@MessagingSession.MessagingEndUserId']).toBe(ENDUSER_ID);
    expect(out.linked['@MessagingSession.EndUserContactId']).toBe(CONTACT_ID);
    expect('@MessagingEndUser.ContactId' in out.linked).toBe(false);
    expect('ContactId' in out.linked).toBe(false);
    expect(out.verified).toContain('@MessagingSession.MessagingEndUserId');
    expect(out.verified).not.toContain('@MessagingEndUser.ContactId');
  });
});

describe('verifyTurnContext folded fast path + legacy fallback', () => {
  test('fold throw falls back to the legacy 3-query sequence with identical truth', async () => {
    stubFetch();
    fetchQueue = [
      jsonOk([{ version: '68.0' }]),
      () => { throw new Error('socket hangup'); },
      jsonOk({ records: [{ Id: CONV_ID }] }),
      jsonOk({ records: [{ Id: SESSION_ID, MessagingChannelId: CHANNEL, MessagingEndUserId: ENDUSER_ID }] }),
      jsonOk({ records: [{ Id: ENDUSER_ID, ContactId: CONTACT_ID }] }),
    ];
    const out = await verifyTurnContext(makeEnv(), scopeOf(), undefined);
    expect(out.linked['SessionId']).toBe(SESSION_ID);
    expect(out.linked['ContactId']).toBe(CONTACT_ID);
    expect(out.verified).toContain('@MessagingEndUser.ContactId');
    expect(fetchQueue).toHaveLength(0);
  });
  test('auth failure on the fold skips the legacy fallback and fails closed', async () => {
    stubFetch();
    fetchQueue = [
      jsonOk([{ version: '68.0' }]),
      () => { throw new HttpError(401, 'SF_TOKEN_REJECTED'); },
    ];
    const out = await verifyTurnContext(makeEnv(), scopeOf(), { EndUserId: ENDUSER_ID });
    expect(out.linked).toEqual({ EndUserId: null });
    expect(out.verified).toEqual([]);
    expect(fetchQueue).toHaveLength(0);
  });
  test('API version is discovered once per instance across verifies', async () => {
    stubFetch();
    const row = { records: [{ Id: SESSION_ID, MessagingEndUserId: ENDUSER_ID }] };
    fetchQueue = [jsonOk([{ version: '68.0' }]), jsonOk(row), jsonOk(row)];
    const one = await verifyTurnContext(makeEnv(), scopeOf(), undefined);
    const two = await verifyTurnContext(makeEnv(), scopeOf(), undefined);
    expect(one.linked['SessionId']).toBe(SESSION_ID);
    expect(two.linked['SessionId']).toBe(SESSION_ID);
    // One version fetch serving two verifies (queue would misalign on a
    // second discovery).
    expect(fetchQueue).toHaveLength(0);
  });
  test('channel token is minted once per scope across verifies (COST-23)', async () => {
    stubFetch();
    let tokenCalls = 0;
    const env = makeEnv();
    const binding = env.SF_AUTH as unknown as { getTokenForChannel: (...args: never[]) => Promise<unknown> };
    const inner = binding.getTokenForChannel.bind(binding);
    binding.getTokenForChannel = (async (...args: never[]) => { tokenCalls++; return inner(...args); });
    const row = { records: [{ Id: SESSION_ID, MessagingEndUserId: ENDUSER_ID }] };
    fetchQueue = [jsonOk([{ version: '68.0' }]), jsonOk(row), jsonOk(row)];
    await verifyTurnContext(env, scopeOf(), undefined);
    await verifyTurnContext(env, scopeOf(), undefined);
    expect(tokenCalls).toBe(1);
    expect(fetchQueue).toHaveLength(0);
    // A reset re-mints on the next verify (version stays cached: one fetch).
    resetConnectionCacheForTests();
    stubFetch();
    fetchQueue = [jsonOk(row)];
    await verifyTurnContext(env, scopeOf(), undefined);
    expect(tokenCalls).toBe(2);
    expect(fetchQueue).toHaveLength(0);
  });
  test('expired token responses are never served from cache', async () => {
    stubFetch();
    let tokenCalls = 0;
    const env = makeEnv();
    // Expired marker: 1s in the past (origin: any past instant proves the
    // fail-safe; the value itself is arbitrary test data).
    const TOKEN_EXPIRED_AGO_MS = 1000;
    (env.SF_AUTH as unknown as { getTokenForChannel: () => Promise<unknown> }).getTokenForChannel = async () => {
      tokenCalls++;
      return { accessToken: 'tok-live', instanceUrl: INSTANCE, expiresAt: Date.now() - TOKEN_EXPIRED_AGO_MS, orgId: ORG, teamId: TEAM };
    };
    const row = { records: [{ Id: SESSION_ID, MessagingEndUserId: ENDUSER_ID }] };
    fetchQueue = [jsonOk([{ version: '68.0' }]), jsonOk(row), jsonOk(row)];
    await verifyTurnContext(env, scopeOf(), undefined);
    await verifyTurnContext(env, scopeOf(), undefined);
    expect(tokenCalls).toBe(2);
    expect(fetchQueue).toHaveLength(0);
  });
});

describe('spoof verdict persistence payload (B5)', () => {
  test('round-trips verified names + matched booleans, never values', async () => {
    stubFetch();
    fetchQueue = [
      jsonOk([{ version: '68.0' }]),
      jsonOk({ records: [{ Id: SESSION_ID, MessagingChannelId: CHANNEL, MessagingEndUserId: ENDUSER_ID, MessagingEndUser: { ContactId: CONTACT_ID } }] }),
    ];
    const out = await verifyTurnContext(makeEnv(), scopeOf(), {
      EndUserId: '0Pa000000000009EAA', ContactId: '003000000000009EAA',
    });
    const payload = encodeSpoofVerdicts(out);
    // PII rule: neither the forged values nor the server-truth values appear.
    for (const secret of ['0Pa000000000009EAA', '003000000000009EAA', ENDUSER_ID, CONTACT_ID, SESSION_ID, CONV_ID]) {
      expect(payload).not.toContain(secret);
    }
    const decoded = decodeSpoofVerdicts(payload);
    expect(decoded).toEqual({ verified: out.verified, matched: out.matched });
    expect(decoded!.matched['EndUserId']).toBe(false);
    expect(decoded!.matched['ContactId']).toBe(false);
  });
  test('decode rejects malformed payloads with null (legacy NULLs, junk, oversize)', () => {
    const bad = [
      null, undefined, 42, {}, [], '',
      'not json', '{"verified":[]}', '{"matched":{}}',
      '{"verified":"x","matched":{}}', '{"verified":[],"matched":[]}',
      '{"verified":[],"matched":{"EndUserId":"yes"}}',
      '{"verified":[],"matched":{"EndUserId":1}}',
      '{"verified":[42],"matched":{}}',
      'x'.repeat(65537),
    ];
    for (const raw of bad) expect(decodeSpoofVerdicts(raw)).toBeNull();
    expect(decodeSpoofVerdicts('{"verified":[],"matched":{}}')).toEqual({ verified: [], matched: {} });
  });
});

describe('proxyTurn linked pass-through', () => {
  test('create input carries linked + drop flag + verified list', async () => {
    let captured: any = null;
    const env = {
      STATE: {
        batch: async (stmts: Array<{ run: () => Promise<unknown> }>) => Promise.all(stmts.map((s) => s.run())),
        prepare: () => ({ bind: () => ({ run: async () => ({ results: [] }) }) }),
      },
    } as unknown as GatewayEnv;
    const deps = {
      createSession: async (_e: unknown, _i: unknown, input: unknown) => {
        captured = input;
        return { id: 'gw1' };
      },
      getGatewaySession: async () => ({ id: 'gw1' }),
      runMessage: async () => ({ turn: { turnOutput: { conversationalText: 'hi' } } }),
    };
    // Non-guid subject: verifier passes through without SF calls.
    await proxyTurn(env, { userId: 'u', email: '', name: '', teamId: TEAM, teamName: '' } as never, {
      teamId: TEAM, org: ORG, agent: 'CoolAgent', channel: CHANNEL,
      conversationId: 'subj-direct-9', message: 'hello', requestKey: 'rk-1',
      linked: { EndUserId: ENDUSER_ID },
    }, deps as never);
    expect(captured.linked).toEqual({ EndUserId: ENDUSER_ID });
    expect(captured.linkedDropUnknown).toBe(true);
    expect(captured.linkedVerified).toEqual([]);
  });
});
