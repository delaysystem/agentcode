import { expect, test } from 'bun:test';
import { compareNerSpans, localSemanticNer, remapWindowSpans, suspectWindows } from '../cli/local-ner.ts';
import { LOCAL_NER_MAX_CHARS } from '../cli/local-ner-config.ts';
import { IntegrationPipeline, fastDobNet, fastStreetNet, integrationSettings } from '../cli/integrations.ts';
import type { Session } from '../cli/store.ts';

const session = (patch: Record<string, unknown> = {}): Session =>
  ({ id: 'local-ner-test', tenant: 'local-ner-tenant', integrations: integrationSettings(patch) }) as Session;

const nets = (text: string) => [...fastStreetNet(text), ...fastDobNet(text)];
const found = (text: string) => localSemanticNer(text, nets(text));

/** The 8-text corpus from scripts/bench-ner.ts, the real NER quality gate. */
const CORPUS: { text: string; expect: string[] }[] = [
  { text: 'My name is Alice Johnson and I live at 42 Oak Street, Springfield.', expect: ['Alice Johnson', '42 Oak Street'] },
  { text: 'Please tell Bob Smith at Acme Corp that the invoice is ready.', expect: ['Bob Smith', 'Acme Corp'] },
  { text: 'My date of birth is 1990-04-12 if you need it.', expect: ['1990-04-12'] },
  { text: 'We are staying at the Grand Hotel in Boston next week.', expect: ['Grand Hotel'] },
  { text: 'What are your opening hours on Sunday?', expect: [] },
  { text: 'I work at Microsoft in Seattle.', expect: ['Microsoft'] },
  { text: 'Send the package to 77 Sunset Blvd, Los Angeles.', expect: ['77 Sunset Blvd'] },
  { text: 'Hello, my name is Maria Garcia.', expect: ['Maria Garcia'] },
];

test('every benchmark-corpus text is fully anchored without an LLM backfill', () => {
  for (const entry of CORPUS) {
    const result = found(entry.text);
    expect(result.uncertain, entry.text).toBe(false);
    // Structured PII is owned by the deterministic nets; the local semantic
    // span set only needs to cover the semantic part of each expectation.
    const texts = [...nets(entry.text), ...result.spans].map(span => entry.text.slice(span.start, span.end));
    for (const wanted of entry.expect) {
      expect(texts.some(text => text.includes(wanted)), `${entry.text} -> ${JSON.stringify(texts)}`).toBe(true);
    }
  }
});

test('grounded spans are verbatim substrings with exact offsets', () => {
  for (const entry of CORPUS) {
    for (const span of found(entry.text).spans) {
      expect(entry.text.slice(span.start, span.end)).toBe(span.text);
      expect(span.end).toBeGreaterThan(span.start);
    }
  }
});

test('an arbitrary capitalized name is anchored as PERSON', () => {
  const result = found('Please contact Zzqxx Wvvyy about the invoice.');
  expect(result.uncertain).toBe(false);
  expect(result.spans.some(span => span.text === 'Zzqxx Wvvyy' && span.type === 'PERSON')).toBe(true);
});

test('a single unknown capitalized token fails closed to the model', () => {
  const result = found('Please contact Zzqxx about the invoice.');
  expect(result.uncertain).toBe(true);
  expect(result.spans).toEqual([]);
});

test('prose-only text needs no model and produces no spans', () => {
  const result = found('What are your opening hours on Sunday?');
  expect(result.uncertain).toBe(false);
  expect(result.spans).toEqual([]);
});

test('a capitalized candidate already covered by a deterministic net does not force a backfill', () => {
  const text = 'Send the package to 77 Sunset Blvd, Los Angeles.';
  const result = found(text);
  expect(result.uncertain).toBe(false);
  expect(result.spans.some(span => span.text === 'Los Angeles')).toBe(true);
});

test('oversize text fails closed to the caller chunker / model', () => {
  const result = localSemanticNer('A'.repeat(LOCAL_NER_MAX_CHARS + 1), []);
  expect(result.uncertain).toBe(true);
  expect(result.spans).toEqual([]);
});

test('empty text is a clean no-op', () => {
  expect(localSemanticNer('', [])).toEqual({ spans: [], uncertain: false });
});

test('server NER authoritative regardless of TRUST_LOCAL_NER', async () => {
  const noAi = { run: async (): Promise<never> => { throw new Error('WORKERS_AI_MUST_NOT_BE_CALLED'); } };
  const pipe = new IntegrationPipeline({
    TRUST_LAYER: { detect: async (chunk: string) => { const at = chunk.indexOf('Microsoft'); return at === -1 ? { spans: [], count: 0 } : { spans: [{ text: 'Microsoft', type: 'ORG', start: at, end: at + 9 }], count: 1 }; }, moderate: async () => ({ safe: true, action: 'allow' }) },
    AI: noAi,
    TRUST_LOCAL_NER: '1',
  } as any);
  const s = session();
  pipe.begin(s, Date.now() + 60000);
  const out = await pipe.protect(s, { msg: 'I work at Microsoft in Seattle.' }, 'input');
  expect(out.msg).toContain('Organization ');
});

test('a single unknown capitalized token is handled by server NER', async () => {
  const noAi = { run: async (): Promise<never> => { throw new Error('WORKERS_AI_MUST_NOT_BE_CALLED'); } };
  const pipe = new IntegrationPipeline({
    TRUST_LAYER: { detect: async (chunk: string) => { const at = chunk.indexOf('Zzqxx'); return at === -1 ? { spans: [], count: 0 } : { spans: [{ text: 'Zzqxx', type: 'PERSON', start: at, end: at + 5 }], count: 1 }; }, moderate: async () => ({ safe: true, action: 'allow' }) },
    AI: noAi,
    TRUST_LOCAL_NER: '1',
  } as any);
  const s = session();
  pipe.begin(s, Date.now() + 60000);
  const out = await pipe.protect(s, { msg: 'Please contact Zzqxx about the invoice.' }, 'input');
  expect(out.msg).toContain('Person');
});

test('Unicode names and honorific sentence starters are anchored correctly', () => {
  const unicode = found('Ask María José García about invoice 42.');
  expect(unicode.uncertain).toBe(false);
  expect(unicode.spans.some(span => span.text === 'María José García' && span.type === 'PERSON')).toBe(true);

  const titled = found('Meet Dr. Jane Roe at 5 pm.');
  expect(titled.uncertain).toBe(false);
  expect(titled.spans.some(span => span.text === 'Jane Roe' && span.type === 'PERSON')).toBe(true);
  expect(titled.spans.some(span => span.text.includes('Meet'))).toBe(false);
});

test('an uncapitalized name cue fails closed and adds a lowercase span', () => {
  const result = found('please contact john smith in boston about the order');
  expect(result.uncertain).toBe(true);
  expect(result.spans.some(span => span.text === 'john smith')).toBe(true);
});

test('lowercase names are found additively without dropping the model fallback', () => {
  const a = found('john smith called today');
  expect(a.uncertain).toBe(true);
  expect(a.spans.some(span => span.text === 'john smith' && span.type === 'PERSON')).toBe(true);

  const b = found('please contact maria garcia about the invoice');
  expect(b.uncertain).toBe(true);
  expect(b.spans.some(span => span.text === 'maria garcia' && span.type === 'PERSON')).toBe(true);
});

test('ambiguous lowercase words are not masked', () => {
  const result = found('please mark the bill for may at the bank');
  expect(result.spans).toEqual([]);
});

test('lowercase name in a mixed-case chunk is still found', () => {
  const result = found('Invoice 42: john smith called today');
  expect(result.spans.some(span => span.text === 'john smith')).toBe(true);
});

test('all-lowercase chunks fail closed even with no cue phrase', () => {
  const question = found('what are your opening hours on sunday');
  expect(question.uncertain).toBe(true);
  expect(question.spans).toEqual([]);
  const named = found('john smith called today');
  expect(named.uncertain).toBe(true);
  expect(named.spans.some(span => span.text === 'john smith')).toBe(true);
});

test('a mixed-case chunk keeps the local path (no global lowercase override)', () => {
  const result = found('My name is Alice Johnson and I live at 42 Oak Street.');
  expect(result.uncertain).toBe(false);
  expect(result.spans.some(span => span.text === 'Alice Johnson')).toBe(true);
});

test('multi-word cities after a preposition stay one ADDRESS span', () => {
  const result = found('Please contact Frayda Dowsing in San Antonio about the booking.');
  expect(result.uncertain).toBe(false);
  expect(result.spans.some(span => span.text === 'San Antonio' && span.type === 'ADDRESS')).toBe(true);
});

test('segmentation only trims long chunks and remaps spans exactly', () => {
  const short = suspectWindows('contact john smith', [{ start: 8, end: 18 }]);
  expect(short).toBeNull();

  const filler = 'ordinary text here '.repeat(40);
  const text = filler + 'john smith called today ' + filler;
  const windows = suspectWindows(text, [{ start: filler.length, end: filler.length + 10 }]);
  expect(windows).not.toBeNull();
  const remapped = remapWindowSpans([
    { text: 'john smith', start: 64, end: 74, type: 'PERSON' },
  ], windows!);
  expect(text.slice(remapped[0].start, remapped[0].end)).toBe('john smith');
});

test('shadow comparison reports counts only, never text', () => {
  const local = [{ text: 'Jane Roe', type: 'PERSON', start: 0, end: 8 }];
  const model = [{ text: 'Jane Roe', type: 'ORG', start: 0, end: 8 }, { text: 'Boston', type: 'ADDRESS', start: 10, end: 16 }];
  const result = compareNerSpans(local, model);
  expect(result).toEqual({ localCount: 1, modelCount: 2, missingFromLocal: 1, extraInLocal: 0, typeMismatch: 1 });
  expect(JSON.stringify(result)).not.toContain('Jane');
  expect(JSON.stringify(result)).not.toContain('Boston');
});

test('shadow and local flags ignored: server NER authoritative', async () => {
  const detected: string[] = [];
  const pipe = new IntegrationPipeline({
    TRUST_LAYER: { detect: async (chunk: string) => { detected.push(chunk); const at = chunk.indexOf('Sunday'); return at === -1 ? { spans: [], count: 0 } : { spans: [{ text: 'Sunday', type: 'ORG', start: at, end: at + 6 }], count: 1 }; }, moderate: async () => ({ safe: true, action: 'allow' }) },
    AI: { run: async () => { throw new Error('WORKERS_AI_MUST_NOT_BE_CALLED'); } },
    TRUST_LOCAL_NER: '1',
    TRUST_NER_SHADOW: '1',
  } as any);
  const s = session();
  pipe.begin(s, Date.now() + 60000);
  const out = await pipe.protect(s, { msg: 'What are your opening hours on Sunday?' }, 'input');
  expect(detected).toHaveLength(1);
  expect(out.msg).toContain('Organization ');
});

test('server NER runs once per chunk without model calls', async () => {
  const detected: string[] = [];
  const pipe = new IntegrationPipeline({
    TRUST_LAYER: { detect: async (chunk: string) => { detected.push(chunk); return { spans: [], count: 0 }; }, moderate: async () => ({ safe: true, action: 'allow' }) },
    AI: { run: async () => { throw new Error('WORKERS_AI_MUST_NOT_BE_CALLED'); } },
  } as any);
  const s = session();
  pipe.begin(s, Date.now() + 60000);
  await pipe.protect(s, { msg: 'I work at Microsoft in Seattle.' }, 'input');
  expect(detected).toHaveLength(1);
});
