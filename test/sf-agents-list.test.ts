import { expect, test } from 'bun:test';
// Seam note: src/gateway-core.ts cannot load under bun:test (its
// commands/compiler chain needs bundler path aliases), so this pins the
// list contract at the RPC client it delegates to: listSfAgents is a
// documented one-line passthrough of listAgentSnapshots, and the live
// suite (test/sf-agents-live.ts) covers the full route with real workers.
import { signedAuthBinding, type SfAgentSummary } from '../cli/sf-auth.ts';

const KEY = 'test-agentcode-key-0123456789abcdef';
const ORG = '00Dxx0000000001EAE';
const SCOPE = { teamId: 'team-test', orgId: ORG };

// Suite contract: complete AND incomplete snapshot jobs are terminal-usable,
// so the list client must carry both (dropping either misbinds auto-select).
const ROWS: SfAgentSummary[] = [
  { agentName: 'CoolAgent', jobId: 'job-complete-1', status: 'complete', updatedAt: 1700000000001 },
  { agentName: 'Coral_Cloud_Employee_Agent', jobId: 'job-incomplete-1', status: 'incomplete', updatedAt: 1700000000002 },
];

test('listAgentSnapshots returns incomplete jobs alongside complete ones, same shape', async () => {
  const fake = {
    listAgentSnapshots: async () => ROWS,
    getAgentSnapshot: async () => { throw new Error('unused'); },
  };
  const rows = await signedAuthBinding(fake as never, KEY).listAgentSnapshots(SCOPE);
  expect(rows).toEqual(ROWS);
  expect(rows.map((a) => a.status).sort()).toEqual(['complete', 'incomplete']);
});

test('listAgentSnapshots still rejects bad scope without calling the binding', async () => {
  let called = 0;
  const fake = {
    listAgentSnapshots: async () => { called++; return ROWS; },
    getAgentSnapshot: async () => { called++; return {}; },
  };
  const api = signedAuthBinding(fake as never, KEY);
  await expect(api.listAgentSnapshots({ teamId: '', orgId: ORG })).rejects.toThrow('rpc_scope_not_configured');
  await expect(api.listAgentSnapshots({ teamId: 't', orgId: 'bad' })).rejects.toThrow('rpc_org_not_configured');
  expect(called).toBe(0);
});
