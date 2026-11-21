import { expect, test } from 'bun:test';
import { Runtime } from '../cli/runtime.ts';
import { integrationSettings } from '../cli/integrations.ts';
import { hash } from '../cli/common.ts';
import type { Session } from '../cli/store.ts';

// Infer returns an internal routing decision, not visitor-visible text. Its
// output lane (moderation + PII substitution) is a full trust round per turn
// and guards nothing shown to the user, while the synthesized reply keeps
// both lanes. This pins the split so a later refactor cannot silently drop
// output trust from the reply path.
function harness() {
  const calls: string[] = [];
  const integrations = {
    async moderate(_s: Session, _text: string, lane: string) { calls.push('moderate:' + lane); return { safe: true, action: 'allow' }; },
    async protect(_s: Session, value: unknown, lane: string) { calls.push('protect:' + lane); return value; },
    restore(_s: Session, value: unknown) { return value; },
    protectedKnown(_s: Session, value: unknown) { return value; },
  };
  const provider: any = {
    provider: 'synthetic-test', model: 'test-model', lastUsage: null, lastExchange: null,
    call: async (operation: string) => operation === 'infer'
      ? { topicCandidates: [{ topicId: 'agent_router', selfScore: 0.9 }], slotOps: [], flags: { needsClarification: false, language: 'en' } }
      : { reply: 'hello there' },
  };
  const content: any = {
    engine: 'agentforce', irVersion: '2', celEngine: 'test-cel', parsedSource: {},
    policy: { simulationOnly: true, executionMode: 'local-live', variables: {}, topics: [], subagents: [] },
  };
  const runtime: any = new Runtime({ ...content, bundleHash: hash(content) } as any, { version: 'test-cel' } as any, null as any, provider, { mode: 'local-live' } as any, undefined, undefined, integrations as any);
  runtime.reset();
  runtime.activeState = { id: 's', tenant: 't', timeZone: 'UTC', history: [], integrations: integrationSettings({}), variables: {}, provenance: {} } as any;
  return { runtime, calls };
}

test('infer skips the output lane while its input stays guarded', async () => {
  const { runtime, calls } = harness();
  await runtime.modelCall('infer', { utterance: 'hi' }, 1, 0);
  expect(calls).toContain('moderate:input');
  expect(calls).toContain('protect:input');
  expect(calls).not.toContain('moderate:output');
  expect(calls).not.toContain('protect:output');
});

test('synthesize still guards both input and output', async () => {
  const { runtime, calls } = harness();
  // Distinct text: moderation verdicts are memoized by content across turns.
  await runtime.modelCall('synthesize', { utterance: 'distinct synthesis input' }, 1, 0);
  expect(calls).toContain('moderate:input');
  expect(calls).toContain('protect:input');
  expect(calls).toContain('moderate:output');
  expect(calls).toContain('protect:output');
});
