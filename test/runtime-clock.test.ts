import { expect, test } from 'bun:test';
import { hash } from '../cli/common.ts';
import { IntegrationPipeline, defaultIntegrations } from '../cli/integrations.ts';
import { Runtime } from '../cli/runtime.ts';
import type { Session } from '../cli/store.ts';

// Detector stub that misfires on every ISO date as DOB (the live fast-NER
// misfire behind the F2 year confabulation), plus one genuine email span so
// the test also proves real PII is still masked.
function misfiringDetector() {
  return {
    async detect(chunk: string) {
      const spans: { text: string; type: string; start: number; end: number }[] = [];
      for (const m of chunk.matchAll(/\d{4}-\d{2}-\d{2}/g)) spans.push({ text: m[0], type: 'DOB', start: m.index, end: m.index + m[0].length });
      const email = 'ada@example.com';
      const at = chunk.indexOf(email);
      if (at >= 0) spans.push({ text: email, type: 'EMAIL', start: at, end: at + email.length });
      return { spans, count: spans.length };
    },
    async moderate() { return { safe: true, action: 'allow' }; },
  };
}

test('model input keeps the true runtime clock when NER misfires on its dates', async () => {
  const seen: any[] = [];
  const provider = {
    provider: 'clock-probe', model: 'test-model', lastUsage: null, lastExchange: null,
    call: async (_op: string, input: any) => { seen.push(structuredClone(input)); return { reply: 'probe reply' }; },
  };
  const pipeline = new IntegrationPipeline({ TRUST_LAYER: misfiringDetector() });
  const topic = { fullName: 'Clock_Topic', language: 'en_US', scope: 'probe', genAiPluginInstructions: [] };
  const content: any = {
    engine: 'agentforce', irVersion: '2', celEngine: 'test-cel',
    parsedSource: { planner: {}, topics: [topic] },
    policy: { simulationOnly: true, synthetic: true, executionMode: 'local-live' },
  };
  const runtime = new Runtime({ ...content, bundleHash: hash(content) } as any, { version: 'test-cel' } as any, null as any, provider as any, { mode: 'local-live' } as any, undefined, undefined, pipeline);
  (runtime as any).reset();
  const s = { id: 'clock-session', tenant: 'clock-tenant', integrations: { ...defaultIntegrations }, activeTopic: 'Clock_Topic', timeZone: 'UTC', history: [], variables: {} } as unknown as Session;
  (runtime as any).activeState = s;
  pipeline.begin(s, Date.now() + 60000);

  const value = await (runtime as any).modelCall('synthesize', { utterance: 'Contact ada@example.com today.', tools: [] }, 1, 0);
  expect(value).toEqual({ reply: 'probe reply' });
  expect(seen).toHaveLength(1);

  const req = seen[0];
  const today = new Date().toISOString().slice(0, 10);
  // The model must see the authoritative clock verbatim, not DOB substitutes.
  expect(req.datetime.localDate).toBe(today);
  expect(req.datetime.instant.slice(0, 10)).toBe(today);
  expect(req.datetime.relativeDates.today).toBe(today);
  expect(req.agentforce.time_context.localDate).toBe(today);
  expect(req.agentforce.datetime).toContain(req.datetime.instant);
  // Genuine PII in the utterance is still masked.
  expect(req.utterance).not.toContain('ada@example.com');
  expect((s.piiMap ?? []).some((e) => e.original === 'ada@example.com')).toBe(true);
  // Clock dates never entered the PII map at all.
  expect((s.piiMap ?? []).some((e) => e.original === today)).toBe(false);
});
