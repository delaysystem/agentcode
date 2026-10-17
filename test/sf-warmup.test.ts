import { expect, test } from 'bun:test';
import { signedWarmupBinding } from '../cli/sf-warmup.ts';
import { signRpcArgs } from '../cli/sf-auth-sign.ts';

const KEY = 'test-caller-key-0123456789abcdef-test-caller-key';
const REF = { teamId: 'team-1', orgId: '00DEc00000oShN3MAK', channelId: '0MjEc0000015tWLKAY' };

const fullWire = (inspect: (...args: unknown[]) => Promise<unknown>, list: (...args: unknown[]) => Promise<unknown> = async () => []) => ({
  inspectSalesforce: inspect, listConnectedOrgs: list,
});

test('warmToken signs scope-first and appends the trailing envelope', async () => {
  const seen: unknown[][] = [];
  const binding = fullWire(async (...args: unknown[]) => { seen.push(args); return [{ status: 200, body: [] }]; });
  await signedWarmupBinding(binding, KEY).warmToken(REF);
  expect(seen.length).toBe(1);
  const [ref, requests, envelope] = seen[0] as any[];
  expect(ref).toEqual(REF);
  expect(requests).toEqual([{ method: 'GET', path: '/services/data/' }]);
  expect(envelope.caller).toBe('agentcode');
  expect(envelope.org).toBe(REF.orgId);
  expect(typeof envelope.signature).toBe('string');
  expect(envelope.signature.length).toBeGreaterThan(16);
  expect(typeof envelope.nonce).toBe('string');
});

test('warmup signature binds the method name', async () => {
  const a = await signRpcArgs(KEY, REF.orgId, 'inspectSalesforce', [REF, []], { timestamp: '100', nonce: 'n1' });
  const b = await signRpcArgs(KEY, REF.orgId, 'listConnectedOrgs', [REF, []], { timestamp: '100', nonce: 'n1' });
  expect(a.signature).not.toBe(b.signature);
});

test('warmup factory rejects short keys and missing wire methods synchronously', () => {
  const binding = fullWire(async () => [{ status: 200 }]);
  expect(() => signedWarmupBinding(binding, 'short')).toThrow();
  expect(() => signedWarmupBinding({}, KEY)).toThrow('rpc_warmup_not_configured');
  expect(() => signedWarmupBinding(undefined, KEY)).toThrow('rpc_warmup_not_configured');
  expect(() => signedWarmupBinding({ inspectSalesforce: async () => [] }, KEY)).toThrow('rpc_warmup_not_configured');
});

test('warmToken validates its scope before signing', async () => {
  const warm = signedWarmupBinding(fullWire(async () => [{ status: 200 }]), KEY);
  await expect(warm.warmToken({ ...REF, orgId: 'bad' })).rejects.toThrow();
  await expect(warm.warmToken({ ...REF, channelId: 'bad' })).rejects.toThrow('rpc_channel_not_configured');
  await expect(warm.warmToken({ ...REF, teamId: '' })).rejects.toThrow('rpc_scope_not_configured');
});

test('warmToken rejects malformed responses and slow calls', async () => {
  const bad = signedWarmupBinding(fullWire(async () => ({ ok: true })), KEY);
  await expect(bad.warmToken(REF)).rejects.toThrow('SF_WARMUP_RESPONSE_INVALID');
  const hanging = signedWarmupBinding(fullWire(() => new Promise(() => {})), KEY, { timeoutMs: 5 });
  await expect(hanging.warmToken(REF)).rejects.toThrow('SF_WARMUP_TIMEOUT');
});

test('warmTokenForOrg resolves exactly one channel then warms it', async () => {
  const inspected: unknown[][] = [];
  const listed: unknown[][] = [];
  const binding = fullWire(
    async (...args: unknown[]) => { inspected.push(args); return [{ status: 200, body: [] }]; },
    async (...args: unknown[]) => {
      listed.push(args);
      return [
        { teamId: 'other', orgId: REF.orgId, channelId: '0MjEc0000015tWLKAX' },
        { teamId: REF.teamId, orgId: REF.orgId, channelId: REF.channelId },
      ];
    },
  );
  await signedWarmupBinding(binding, KEY).warmTokenForOrg({ teamId: REF.teamId, orgId: REF.orgId });
  expect(listed.length).toBe(1);
  expect((listed[0][0] as any).org).toBe(REF.orgId);
  expect(inspected.length).toBe(1);
  expect(inspected[0][0]).toEqual(REF);
});

test('warmTokenForOrg fails closed on zero or ambiguous rows with no Salesforce call', async () => {
  let inspected = 0;
  const binding = (rows: unknown) => fullWire(async () => { inspected++; return [{ status: 200 }]; }, async () => rows);
  const scope = { teamId: REF.teamId, orgId: REF.orgId };
  await expect(signedWarmupBinding(binding([]), KEY).warmTokenForOrg(scope)).rejects.toThrow('SF_WARMUP_ORG_NOT_FOUND_OR_AMBIGUOUS');
  await expect(signedWarmupBinding(binding([
    { teamId: REF.teamId, orgId: REF.orgId, channelId: REF.channelId },
    { teamId: REF.teamId, orgId: REF.orgId, channelId: '0MjEc0000015tWLKAX' },
  ]), KEY).warmTokenForOrg(scope)).rejects.toThrow('SF_WARMUP_ORG_NOT_FOUND_OR_AMBIGUOUS');
  await expect(signedWarmupBinding(binding({}), KEY).warmTokenForOrg(scope)).rejects.toThrow('SF_WARMUP_RESPONSE_INVALID');
  expect(inspected).toBe(0);
});
