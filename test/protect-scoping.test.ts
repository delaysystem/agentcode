import { expect, test } from 'bun:test';
import { IntegrationPipeline, defaultIntegrations } from '../cli/integrations.ts';
import type { Session } from '../cli/store.ts';

// Detection scoping: model-envelope static policy text (tool schemas, topic
// instructions, source prose, static agentforce metadata) must not reach the
// trust detector, while every dynamic field — and every unknown future field
// — keeps full detection. The stub records exact detect() payloads; no AI
// binding selects the deterministic legacy path.
function studio() {
  const seen: string[] = [];
  const stub = {
    seen,
    async detect(chunk: string) { seen.push(chunk); return { spans: [], count: 0 }; },
    async moderate() { return { safe: true, action: 'allow' }; },
  };
  return stub;
}

function session(): Session {
  return { id: 'scope-session', tenant: 'scope-tenant', integrations: { ...defaultIntegrations } } as Session;
}

function pipeline(stub: ReturnType<typeof studio>) {
  return new IntegrationPipeline({ TRUST_LAYER: stub });
}

test('static envelope subtrees skip detection while dynamic fields scan', async () => {
  const s = session();
  const stub = studio();
  const pipe = pipeline(stub);
  pipe.begin(s, Date.now() + 60000);
  const envelope = {
    utterance: 'Call Ada Lovelace today',
    tools: [{ id: 't', description: 'TOOLMARKER static schema text' }],
    instructions: ['INSTRMARKER static topic text'],
    sourcePolicies: { planner: 'POLICYMARKER static prose' },
    topics: [{ id: 't1', description: 'TOPICMARKER compiled topic catalogue' }],
    facts: { contact: 'DYNAMICMARKER live fact' },
    history: [],
    results: [],
    agentforce: {
      topic: 'AGENTFORCEMARKER static topic',
      functions: [{ name: 'FNMARKER static function' }],
      context_variables: [{ name: 'c', value: 'CTXMARKER live variable' }],
    },
  };
  const out = await pipe.protect(s, envelope, 'input');
  const scanned = stub.seen.join('\n');
  for (const marker of ['Ada Lovelace', 'DYNAMICMARKER', 'CTXMARKER']) expect(scanned).toContain(marker);
  for (const marker of ['TOOLMARKER', 'INSTRMARKER', 'POLICYMARKER', 'TOPICMARKER', 'AGENTFORCEMARKER', 'FNMARKER']) expect(scanned).not.toContain(marker);
  // Static subtrees pass through byte-identical (no map entries, no spans).
  expect(out.tools).toEqual(envelope.tools);
  expect(out.instructions).toEqual(envelope.instructions);
  expect(out.topics).toEqual(envelope.topics);
  expect(out.sourcePolicies).toEqual(envelope.sourcePolicies);
  expect(out.agentforce.topic).toBe('AGENTFORCEMARKER static topic');
  expect(s.piiMap).toHaveLength(0);
});

test('known substitutes still apply inside static subtrees', async () => {
  const s = session();
  s.piiMap = [{ original: 'Ada Lovelace', synthetic: 'Person 0123456789abcdef', type: 'PERSON' }];
  const stub = studio();
  const pipe = pipeline(stub);
  pipe.begin(s, Date.now() + 60000);
  const out = await pipe.protect(s, {
    utterance: 'hello',
    tools: [{ id: 't', description: 'escalate Ada Lovelace cases' }],
  }, 'input');
  expect(out.tools[0].description).toBe('escalate Person 0123456789abcdef cases');
  expect(stub.seen.join('\n')).not.toContain('Ada Lovelace');
  expect(s.piiMap).toHaveLength(1);
});

test('non-envelope objects keep full detection', async () => {
  const s = session();
  const stub = studio();
  const pipe = pipeline(stub);
  pipe.begin(s, Date.now() + 60000);
  // A prompt context or handoff payload with a static-named key but no
  // dynamic envelope marker must scan everything.
  await pipe.protect(s, { tools: 'TOOLMARKER user value' }, 'input');
  expect(stub.seen.join('\n')).toContain('TOOLMARKER');
});

test('unknown agentforce subkeys scan while static ones skip', async () => {
  const s = session();
  const stub = studio();
  const pipe = pipeline(stub);
  pipe.begin(s, Date.now() + 60000);
  await pipe.protect(s, {
    utterance: 'hello',
    agentforce: { topic: 'AGENTFORCEMARKER static', futureField: 'FUTUREMARKER unknown key' },
  }, 'input');
  const scanned = stub.seen.join('\n');
  expect(scanned).toContain('FUTUREMARKER');
  expect(scanned).not.toContain('AGENTFORCEMARKER');
});
