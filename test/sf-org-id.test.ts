import { expect, test } from 'bun:test';
// Org-id normalization: sf-auth stores canonical 18-char org ids, but users
// paste 15-char ids (Setup shows both). Every snapshot lookup must map the
// 15-char form to its canonical 18-char form or the exact-match SQL finds
// nothing and the sandbox reports "no saved agents".
import { normalizeOrgId, parseSfAuthSelector, signedAuthBinding } from '../cli/sf-auth.ts';

const KEY = 'test-agentcode-key-0123456789abcdef';

test('normalizeOrgId maps 15-char ids to canonical 18-char form', () => {
  // Salesforce textbook vector.
  expect(normalizeOrgId('001D000000IRFma')).toBe('001D000000IRFmaIAH');
  // Live staging ground truth: stored row is 00DjV000007hXcbUAE.
  expect(normalizeOrgId('00DjV000007hXcb')).toBe('00DjV000007hXcbUAE');
  // Live-suite seed org.
  expect(normalizeOrgId('00DgK00000bWYCY')).toBe('00DgK00000bWYCYUA4');
});

test('normalizeOrgId canonicalizes 18-char input (suffix recomputed)', () => {
  expect(normalizeOrgId('00DjV000007hXcbUAE')).toBe('00DjV000007hXcbUAE');
  expect(normalizeOrgId('001D000000IRFmaIAH')).toBe('001D000000IRFmaIAH');
  // Wrong suffix still maps to the same record: the 15-char prefix is the identity.
  expect(normalizeOrgId('001D000000IRFmaXXX')).toBe('001D000000IRFmaIAH');
});

test('normalizeOrgId rejects malformed ids', () => {
  for (const bad of ['', 'short', '00D!', '0'.repeat(14), '0'.repeat(19), 123, null, undefined]) {
    expect(() => normalizeOrgId(bad as never)).toThrow('rpc_org_not_configured');
  }
});

test('parseSfAuthSelector returns the normalized org', () => {
  expect(parseSfAuthSelector({ org: '00DjV000007hXcb' })).toEqual({ org: '00DjV000007hXcbUAE', agent: undefined });
  expect(parseSfAuthSelector({ org: '00DjV000007hXcbUAE', agent: 'CoolAgent' })).toEqual({
    org: '00DjV000007hXcbUAE', agent: 'CoolAgent',
  });
});

test('signedAuthBinding signs and sends the normalized scope org', async () => {
  let seenScope: unknown;
  let seenEnvelope: unknown;
  const fake = {
    listAgentSnapshots: async (scope: unknown, signed: unknown) => { seenScope = scope; seenEnvelope = signed; return []; },
    getAgentSnapshot: async () => { throw new Error('unused'); },
    listConnectedOrgs: async () => { throw new Error('unused'); },
  };
  await signedAuthBinding(fake as never, KEY).listAgentSnapshots({ teamId: 't', orgId: '00DjV000007hXcb' });
  expect(seenScope).toEqual({ teamId: 't', orgId: '00DjV000007hXcbUAE' });
  expect((seenEnvelope as { org: string }).org).toBe('00DjV000007hXcbUAE');
});

test('listOrgTeams returns distinct teams for the normalized org only', async () => {
  const fake = {
    listAgentSnapshots: async () => { throw new Error('unused'); },
    getAgentSnapshot: async () => { throw new Error('unused'); },
    listConnectedOrgs: async () => [
      { teamId: 'team-b', orgId: '00DjV000007hXcbUAE', channelId: 'c1' },
      { teamId: 'team-a', orgId: '00DjV000007hXcbUAE', channelId: 'c2' },
      { teamId: 'team-b', orgId: '00DjV000007hXcbUAE', channelId: 'c3' },
      { teamId: 'team-other', orgId: '00Dxxxxxxxxxxxxxxxxx'.slice(0, 18), channelId: 'c4' },
    ],
    listSnapshotTeams: async () => [],
  };
  const teams = await signedAuthBinding(fake as never, KEY).listOrgTeams('00DjV000007hXcb');
  expect(teams).toEqual(['team-a', 'team-b']);
});

test('listOrgTeams unions snapshot-holding teams with channel teams', async () => {
  // Live staging shape: 00Dg500000FHRCsEAP snapshots sit under a team with
  // no channel row; channel-only discovery would hide them from the picker.
  const fake = {
    listAgentSnapshots: async () => { throw new Error('unused'); },
    getAgentSnapshot: async () => { throw new Error('unused'); },
    listConnectedOrgs: async () => [
      { teamId: 'team-channel', orgId: '00Dg500000FHRCsEAP', channelId: 'c1' },
    ],
    listSnapshotTeams: async () => ['team-channel', 'team-orphan', '', 42],
  };
  const teams = await signedAuthBinding(fake as never, KEY).listOrgTeams('00Dg500000FHRCsEAP');
  expect(teams).toEqual(['team-channel', 'team-orphan']);
});

test('listOrgTeams rejects malformed org without calling the binding', async () => {
  let called = 0;
  const fake = {
    listAgentSnapshots: async () => { throw new Error('unused'); },
    getAgentSnapshot: async () => { throw new Error('unused'); },
    listConnectedOrgs: async () => { called++; return []; },
    listSnapshotTeams: async () => { called++; return []; },
  };
  await expect(signedAuthBinding(fake as never, KEY).listOrgTeams('bad')).rejects.toThrow('rpc_org_not_configured');
  expect(called).toBe(0);
});
