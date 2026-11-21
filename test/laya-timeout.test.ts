import { expect, test } from 'bun:test';
import { IntegrationPipeline, LAYA_RPC_TIMEOUT_MS } from '../cli/integrations.ts';

// Repro 2026-11-19: api.impossibl.com cold start took 91.98s while warm calls
// measured p50 427ms / p95 1550ms (n=10). The generic 30s cap plus the
// 3-attempt retry policy turned one cold LAYA gate into 90.75s (exactly
// 3 x 30s + 250/500ms backoff), a 113s turn, a missed 25s bridge inline
// budget, and six SESSION_BUSY alarm retries. LAYA must stay a single
// bounded attempt: its failure path is the designed deterministic
// handoff-phrase fallback, so a retry buys nothing and multiplies latency.
test('a hanging LAYA handoff is one bounded attempt, then already-designed degradation', async () => {
  let calls = 0;
  const env = {
    LAYA: { handoff: () => { calls++; return new Promise<never>(() => {}); } },
  } as any;
  const s = {
    id: 'laya-hang-' + Math.random().toString(36).slice(2),
    tenant: 't',
    integrations: { laya: true, routingRules: 'Route humans to support.', inputPii: false, inputToxicity: false },
    history: [],
  } as any;
  const pipe = new IntegrationPipeline(env);
  pipe.begin(s, Date.now() + 60000, false);
  const started = Date.now();
  await expect(pipe.handoff(s, 'what are your opening hours?')).resolves.toBe(false);
  const elapsed = Date.now() - started;
  // No retry: one call even though the binding never settles.
  expect(calls).toBe(1);
  // Bounded by the per-attempt cap (plus test scheduling slack), not 3 x cap.
  expect(elapsed).toBeGreaterThanOrEqual(LAYA_RPC_TIMEOUT_MS - 100);
  expect(elapsed).toBeLessThan(LAYA_RPC_TIMEOUT_MS + 2500);
  expect((pipe as any).degradedThisTurn).toEqual({ reason: 'laya-unavailable', lanes: ['handoff'] });
});
