import { expect, test } from 'bun:test';
import { IntegrationPipeline, PII_MAP_LIVE_CAP, defaultIntegrations } from '../cli/integrations.ts';
import type { Session } from '../cli/store.ts';

interface StubSpan { text: string; type: string; start: number; end: number }

// Deterministic stand-in for the trust detector: spans are computed from the
// chunk it receives, so offsets always satisfy the pipeline's validation.
function studio(script: (chunk: string) => { text: string; type: string }[]) {
  return {
    calls: 0,
    async detect(chunk: string) {
      this.calls++;
      const spans: StubSpan[] = [];
      for (const { text, type } of script(chunk)) {
        const start = chunk.indexOf(text);
        if (start < 0) throw new Error('STUB_SPAN_NOT_GROUNDED');
        spans.push({ text, type, start, end: start + text.length });
      }
      return { spans, count: spans.length };
    },
    async moderate() { return { safe: true, action: 'allow' }; },
  };
}

function session(): Session {
  return { id: 'test-session', tenant: 'test-tenant', integrations: { ...defaultIntegrations } } as Session;
}

function pipeline(stub: ReturnType<typeof studio>) {
  return new IntegrationPipeline({ TRUST_LAYER: stub });
}

test('re-detecting masked text reuses substitutes without new mappings', async () => {
  const s = session();
  const email = 'ada@example.com';
  const first = pipeline(studio((chunk) => [{ text: email, type: 'EMAIL' }]));
  first.begin(s, Date.now() + 60000);
  const once = await first.protect(s, { message: `My email is ${email}.` }, 'input');
  expect(s.piiMap).toHaveLength(1);
  const synthetic = s.piiMap![0].synthetic;
  expect(once.message).toContain(synthetic);

  // Later round: the masked value echoes back and is detected exactly.
  const again = pipeline(studio((chunk) => [{ text: synthetic, type: 'EMAIL' }]));
  again.begin(s, Date.now() + 60000);
  const twice = await again.protect(s, { echo: once.message }, 'input');
  expect(s.piiMap).toHaveLength(1);
  expect(twice.echo).toBe(once.message);
});

test('detector type flips reuse the first substitute for the same value', async () => {
  const s = session();
  const name = 'Ada Lovelace';
  // Layers disagree within one response; both labels must share one substitute.
  const pipe = pipeline(studio(() => [{ text: name, type: 'PERSON' }, { text: name, type: 'ORG' }]));
  pipe.begin(s, Date.now() + 60000);
  const out = await pipe.protect(s, `Contact ${name} today.`, 'input');
  expect(s.piiMap).toHaveLength(1);
  expect(out).toBe(`Contact ${s.piiMap![0].synthetic} today.`);
});

test('spans that merely widen a masked value create no chained substitute', async () => {
  const s = session();
  const email = 'ada@example.com';
  const first = pipeline(studio(() => [{ text: email, type: 'EMAIL' }]));
  first.begin(s, Date.now() + 60000);
  await first.protect(s, email, 'input');
  const synthetic = s.piiMap![0].synthetic;

  // Sloppy detector returns the masked token plus surrounding words.
  const wide = pipeline(studio((chunk) => [{ text: chunk, type: 'EMAIL' }]));
  wide.begin(s, Date.now() + 60000);
  const text = `Reach me at ${synthetic} soon`;
  const out = await wide.protect(s, text, 'input');
  expect(s.piiMap).toHaveLength(1);
  expect(out).toBe(text);
});

test('distinct values still mint distinct substitutes', async () => {
  const s = session();
  const pipe = pipeline(
    studio((chunk) => ['ada@example.com', 'grace@example.com'].filter((e) => chunk.includes(e)).map((text) => ({ text, type: 'EMAIL' })))
  );
  pipe.begin(s, Date.now() + 60000);
  const out = await pipe.protect(s, { a: 'ada@example.com', b: 'grace@example.com' }, 'input');
  expect(s.piiMap).toHaveLength(2);
  expect(out.a).not.toBe(out.b);
  expect(out.a).not.toContain('ada@example.com');
});

test('bloated map evicts oldest-first before scanning (long-lived sessions)', async () => {
  const s = session();
  s.piiMap = Array.from({ length: PII_MAP_LIVE_CAP + 44 }, (_, i) => ({
    original: `old-pii-${i}@example.com`, synthetic: `SYN${i}`, type: 'EMAIL',
  }));
  const pipe = pipeline(studio(() => []));
  pipe.begin(s, Date.now() + 60000);
  await pipe.protect(s, { message: 'nothing sensitive here' }, 'input');
  expect(s.piiMap).toHaveLength(PII_MAP_LIVE_CAP);
  // Newest survive; oldest are gone.
  expect(s.piiMap[0].original).toBe('old-pii-44@example.com');
  expect(s.piiMap.at(-1).original).toBe(`old-pii-${PII_MAP_LIVE_CAP + 43}@example.com`);
});

test('evicted entries fail safe: stranded synthetics never leak raw PII', async () => {
  const s = session();
  s.piiMap = Array.from({ length: PII_MAP_LIVE_CAP + 1 }, (_, i) => ({
    original: `old-pii-${i}@example.com`, synthetic: `SYN${i}`, type: 'EMAIL',
  }));
  const pipe = pipeline(studio(() => []));
  pipe.begin(s, Date.now() + 60000);
  // Model re-emits the evicted oldest synthetic: restore strands it as-is.
  const out = await pipe.output(s, { reply: 'Contact SYN0 for details.' });
  expect(out.reply).toContain('SYN0');
  expect(out.reply).not.toContain('old-pii-0@example.com');
});

test('restore() alone also sheds a bloated map (standalone callers)', async () => {
  const s = session();
  s.piiMap = Array.from({ length: PII_MAP_LIVE_CAP + 10 }, (_, i) => ({
    original: `o${i}`, synthetic: `S${i}`, type: 'EMAIL',
  }));
  const pipe = pipeline(studio(() => []));
  pipe.begin(s, Date.now() + 60000);
  pipe.restore(s, { reply: 'plain text' });
  expect(s.piiMap).toHaveLength(PII_MAP_LIVE_CAP);
});
