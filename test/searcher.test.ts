import { expect, test } from 'bun:test';
import { parseToolProxyScope, signedSearcherBinding, type SearcherBinding } from '../cli/searcher.ts';

const KEY = 'test-agentcode-searcher-key-0123456789';
const ORG_A = '00Dxx0000000001EAE';
const CHANNEL = '0Mjxx0000000001EAE';
const SCOPE = { teamId: 'team-test', orgId: ORG_A };
const CALL = {
  action: 'Fetch_Customer', target: 'flow://Fetch_Customer',
  arguments: { email: 'a@example.invalid' }, idempotencyKey: 'sha256:' + 'ab'.repeat(32),
  apiVersion: '65.0',
};

test('parseToolProxyScope validates context scope', () => {
  expect(parseToolProxyScope({ sfOrg: ORG_A })).toEqual({ orgId: ORG_A, channelId: undefined });
  expect(parseToolProxyScope({ sfOrg: ORG_A, sfChannelId: CHANNEL })).toEqual({ orgId: ORG_A, channelId: CHANNEL });
  expect(() => parseToolProxyScope({})).toThrow('rpc_org_not_configured');
  expect(() => parseToolProxyScope({ sfOrg: 'nope' })).toThrow('rpc_org_not_configured');
  expect(() => parseToolProxyScope({ sfOrg: ORG_A, sfChannelId: 'chan-1' })).toThrow('tool_call_channel_invalid');
  expect(() => parseToolProxyScope(null)).toThrow('tool_proxy_context_invalid');
});

test('binding fails fast on short key', () => {
  const wire = { invokeAgentToolCall: async () => ({ status: 200, outputs: {} }) } as unknown as SearcherBinding;
  expect(() => signedSearcherBinding(wire, 'short')).toThrow('rpc_caller_key_not_configured');
});

test('envelope is trailing, scope-first, org-bound', async () => {
  const seen: unknown[][] = [];
  const wire = { invokeAgentToolCall: async (...args: unknown[]) => { seen.push(args); return { status: 200, outputs: { ok: true } }; } } as unknown as SearcherBinding;
  const out = await signedSearcherBinding(wire, KEY).invokeAgentToolCall(SCOPE, CALL);
  expect(out).toEqual({ status: 200, outputs: { ok: true } });
  expect(seen.length).toBe(1);
  const [scope, call, signed] = seen[0] as any[];
  expect(scope).toEqual(SCOPE);
  expect(call).toEqual(CALL);
  expect(signed.caller).toBe('agentcode');
  expect(signed.org).toBe(ORG_A);
  expect(signed.timestamp).toMatch(/^\d{10}$/);
  expect(signed.nonce).toMatch(/^[A-Za-z0-9_-]{24}$/);
});

test('call validation fails closed before any RPC', async () => {
  let calls = 0;
  const wire = { invokeAgentToolCall: async () => { calls++; return { status: 200, outputs: {} }; } } as unknown as SearcherBinding;
  const client = signedSearcherBinding(wire, KEY);
  await expect(client.invokeAgentToolCall({ teamId: '', orgId: ORG_A }, CALL)).rejects.toThrow('rpc_scope_not_configured');
  await expect(client.invokeAgentToolCall(SCOPE, { ...CALL, target: 'prompt://Welcome_Template' })).rejects.toThrow('tool_call_target_unsupported');
  await expect(client.invokeAgentToolCall(SCOPE, { ...CALL, target: 'flow://has space' })).rejects.toThrow('tool_call_target_unsupported');
  await expect(client.invokeAgentToolCall(SCOPE, { ...CALL, apiVersion: '99.0' })).rejects.toThrow('tool_call_api_version_invalid');
  await expect(client.invokeAgentToolCall(SCOPE, { ...CALL, arguments: { blob: 'x'.repeat(131073) } })).rejects.toThrow('tool_call_arguments_too_large');
  await expect(client.invokeAgentToolCall(SCOPE, { ...CALL, channelId: 'nope' })).rejects.toThrow('tool_call_channel_invalid');
  expect(calls).toBe(0);
});

test('malformed responses fail closed', async () => {
  const wire = { invokeAgentToolCall: async () => ({ status: 'ok' }) } as unknown as SearcherBinding;
  await expect(signedSearcherBinding(wire, KEY).invokeAgentToolCall(SCOPE, CALL)).rejects.toThrow('SEARCHER_RESPONSE_INVALID');
});

test('application errors pass through untouched, no retry', async () => {
  let calls = 0;
  const wire = {
    invokeAgentToolCall: async () => { calls++; throw new Error('tool_upstream_rejected: boom'); },
  } as unknown as SearcherBinding;
  await expect(signedSearcherBinding(wire, KEY).invokeAgentToolCall(SCOPE, CALL)).rejects.toThrow('tool_upstream_rejected: boom');
  expect(calls).toBe(1);
});

test('timeout defaults to a single attempt (uncertain dispatch never repeats)', async () => {
  let calls = 0;
  const wire = { invokeAgentToolCall: () => { calls++; return new Promise(() => {}) as any; } } as unknown as SearcherBinding;
  await expect(signedSearcherBinding(wire, KEY, { timeoutMs: 25 }).invokeAgentToolCall(SCOPE, CALL)).rejects.toThrow('SEARCHER_RPC_TIMEOUT');
  expect(calls).toBe(1);
});

test('timeout retries are opt-in with a fresh envelope each attempt', async () => {
  let calls = 0;
  const nonces = new Set<string>();
  const wire = {
    invokeAgentToolCall: async (...args: unknown[]) => {
      calls++;
      nonces.add((args[2] as any).nonce);
      return new Promise(() => {}) as any;
    },
  } as unknown as SearcherBinding;
  await expect(signedSearcherBinding(wire, KEY, { timeoutMs: 25, timeoutRetries: 1 }).invokeAgentToolCall(SCOPE, CALL)).rejects.toThrow('SEARCHER_RPC_TIMEOUT');
  expect(calls).toBe(2);
  expect(nonces.size).toBe(2);
});
