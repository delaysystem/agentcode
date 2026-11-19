import { expect, test } from 'bun:test';
import {
  RPC_CALLER_ID, assertCallerKey, assertOrgId, deriveOrgKey, signRpcArgs, stableJson,
} from '../cli/sf-auth-sign.ts';
import { signedAuthBinding } from '../cli/sf-auth.ts';

const KEY = 'test-agentcode-key-0123456789abcdef';
const ORG_A = '00Dxx0000000001EAE';
const ORG_B = '00Dxx0000000002EAE';
const SCOPE = { teamId: 'team-test', orgId: ORG_A };

// Fixed vector produced independently by tubot-sf-auth's verifier-side
// functions (deriveOrgKey + rpcArgsDigest + rpcCanonicalV2 + raw HMAC).
// businessArgs = [{ teamId: 'team-vector', orgId: ORG_A }].
const VECTOR = {
  key: 'test-agentcode-vector-key-0123456789',
  method: 'listAgentSnapshots',
  timestamp: '1760400000',
  nonce: 'abcdefghijklmnopqrstuvwx',
  digest: '1ce3f759103b4c247ca8eab2228f620d1f7d4d900e3104ecab82821d9f49d966',
  signature: 'JO6bxDOosPabKPcbk0sj1-QQZ4NCpb1rcaY5bvVhBYw',
  orgKeyHex: '6e75b861d445d1a07e931061f22fb754630a4adba965b5708eaea681d7528e53',
};

test('caller id is agentcode', () => {
  expect(RPC_CALLER_ID).toBe('agentcode');
});

test('envelope shape and field formats', async () => {
  const env = await signRpcArgs(KEY, ORG_A, 'listAgentSnapshots', [SCOPE]);
  expect(env.caller).toBe('agentcode');
  expect(env.org).toBe(ORG_A);
  expect(env.timestamp).toMatch(/^\d{10}$/);
  expect(env.nonce).toMatch(/^[A-Za-z0-9_-]{24}$/);
  expect(env.signature.length).toBeGreaterThan(20);
  // Deterministic under fixed timestamp+nonce.
  const again = await signRpcArgs(KEY, ORG_A, 'listAgentSnapshots', [SCOPE], { timestamp: env.timestamp, nonce: env.nonce });
  expect(again.signature).toBe(env.signature);
});

test('fail-fast on missing/short key and malformed org', async () => {
  expect(() => assertCallerKey(undefined)).toThrow('rpc_caller_key_not_configured');
  expect(() => assertCallerKey('short')).toThrow('rpc_caller_key_not_configured');
  expect(() => assertOrgId('00D')).toThrow('rpc_org_not_configured');
  expect(() => assertOrgId(undefined)).toThrow('rpc_org_not_configured');
  await expect(signRpcArgs('short', ORG_A, 'listAgentSnapshots', [SCOPE])).rejects.toThrow('rpc_caller_key_not_configured');
  await expect(signRpcArgs(KEY, 'nope', 'listAgentSnapshots', [SCOPE])).rejects.toThrow('rpc_org_not_configured');
});

test('stableJson sorts keys and handles nesting', () => {
  expect(stableJson({ b: 1, a: { d: [3, 2], c: null } })).toBe('{"a":{"c":null,"d":[3,2]},"b":1}');
  expect(stableJson(new Uint8Array([1, 2]))).toBe('[1,2]');
  expect(stableJson([{ orgId: ORG_A, teamId: 't' }])).toBe(stableJson([{ teamId: 't', orgId: ORG_A }]));
});

test('KDF is deterministic and distinct per org', async () => {
  const hex = (b: Uint8Array) => [...b].map(x => x.toString(16).padStart(2, '0')).join('');
  const a1 = await deriveOrgKey(KEY, ORG_A);
  const a2 = await deriveOrgKey(KEY, ORG_A);
  const b = await deriveOrgKey(KEY, ORG_B);
  expect(a1).toHaveLength(32);
  expect(hex(a1)).toBe(hex(a2));
  expect(hex(a1)).not.toBe(hex(b));
});

test('fixed vector recomputed inline with raw WebCrypto (no shared code)', async () => {
  const enc = new TextEncoder();
  const hex = (b: Uint8Array) => [...b].map(x => x.toString(16).padStart(2, '0')).join('');
  const b64url = (b: Uint8Array) => {
    let s = '';
    for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  };
  const sjson = (v: unknown): string => {
    if (v === null || typeof v !== 'object') return JSON.stringify(v) as string;
    if (Array.isArray(v)) return '[' + v.map(sjson).join(',') + ']';
    const o = v as Record<string, unknown>;
    return '{' + Object.keys(o).sort().map(k => JSON.stringify(k) + ':' + sjson(o[k])).join(',') + '}';
  };
  const args = [{ teamId: 'team-vector', orgId: ORG_A }];
  const digest = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(sjson(args)))));
  expect(digest).toBe(VECTOR.digest);
  const ikm = await crypto.subtle.importKey('raw', enc.encode(VECTOR.key), 'HKDF', false, ['deriveBits']);
  const orgKey = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('tubot-rpc-org-v1'), info: enc.encode('agentcode\n' + ORG_A) },
    ikm, 256));
  expect(hex(orgKey)).toBe(VECTOR.orgKeyHex);
  const canonical = ['agentcode', ORG_A, VECTOR.method, VECTOR.timestamp, VECTOR.nonce, digest].join('\n');
  const ck = await crypto.subtle.importKey('raw', orgKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = b64url(new Uint8Array(await crypto.subtle.sign('HMAC', ck, enc.encode(canonical))));
  expect(signature).toBe(VECTOR.signature);
  // The port must reproduce the auth-side vector exactly.
  const env = await signRpcArgs(VECTOR.key, ORG_A, VECTOR.method, args, { timestamp: VECTOR.timestamp, nonce: VECTOR.nonce });
  expect(env.signature).toBe(VECTOR.signature);
});

test('wrapper appends trailing envelope with org from scope', async () => {
  const calls: unknown[][] = [];
  const fake = {
    listAgentSnapshots: async (...a: unknown[]) => { calls.push(a); return []; },
    getAgentSnapshot: async (...a: unknown[]) => { calls.push(a); return {}; },
  };
  const api = signedAuthBinding(fake as never, KEY);
  // SCOPE's suffix is not the valid checksum: the wrapper canonicalizes the
  // scope org to 18-char form and the envelope follows the canonical scope.
  const canonical = { teamId: 'team-test', orgId: '00Dxx0000000001EAA' };
  await api.listAgentSnapshots(SCOPE);
  expect(calls).toHaveLength(1);
  expect(calls[0].slice(0, 1)).toEqual([canonical]);
  const signed = calls[0][1] as Record<string, string>;
  expect(signed.caller).toBe('agentcode');
  expect(signed.org).toBe(canonical.orgId);
  expect(typeof signed.signature).toBe('string');
  await api.getAgentSnapshot(SCOPE, 'ServiceAgent');
  expect(calls[1].slice(0, 2)).toEqual([canonical, 'ServiceAgent']);
  expect((calls[1][2] as Record<string, string>).org).toBe(canonical.orgId);
});

test('wrapper throws synchronously on bad key and never sends unsigned', () => {
  const fake = { listAgentSnapshots: async () => [], getAgentSnapshot: async () => ({}) };
  expect(() => signedAuthBinding(fake as never, 'short')).toThrow('rpc_caller_key_not_configured');
  expect(() => signedAuthBinding(fake as never, undefined as never)).toThrow('rpc_caller_key_not_configured');
});

test('wrapper rejects bad scope without calling the binding', async () => {
  let called = 0;
  const fake = {
    listAgentSnapshots: async () => { called++; return []; },
    getAgentSnapshot: async () => { called++; return {}; },
  };
  const api = signedAuthBinding(fake as never, KEY);
  await expect(api.listAgentSnapshots({ teamId: '', orgId: ORG_A })).rejects.toThrow('rpc_scope_not_configured');
  await expect(api.listAgentSnapshots({ teamId: 't', orgId: 'bad' })).rejects.toThrow('rpc_org_not_configured');
  expect(called).toBe(0);
});

test('wrapper retries timeouts with fresh nonces, never app errors', async () => {
  const nonces: string[] = [];
  let attempts = 0;
  const fake = {
    listAgentSnapshots: async (...a: unknown[]) => {
      attempts++;
      nonces.push((a[1] as Record<string, string>).nonce);
      if (attempts < 3) await new Promise(() => {}); // hang: timeout, retry
      return [{ agentName: 'A', jobId: 'j', status: 'complete', updatedAt: 1 }];
    },
    getAgentSnapshot: async () => { throw new Error('agent_snapshot_not_found'); },
  };
  const api = signedAuthBinding(fake as never, KEY, { timeoutMs: 50 });
  const rows = await api.listAgentSnapshots(SCOPE);
  expect(rows).toHaveLength(1);
  expect(attempts).toBe(3);
  expect(new Set(nonces).size).toBe(3);
  await expect(api.getAgentSnapshot(SCOPE, 'Missing')).rejects.toThrow('agent_snapshot_not_found');
});
