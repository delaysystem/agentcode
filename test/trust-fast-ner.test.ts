import { expect, test } from 'bun:test';
import {
  IntegrationPipeline, defaultIntegrations, integrationSettings,
  TRUST_FAST_NER_MODEL, TRUST_FAST_NER_MAX_TOKENS, fastStreetNet, fastDobNet, parseFastNerEntities, groundFastNerEntities, mergeFastNerSpans, fastNerOutputTruncated, isJunkFastNerEntity, dropRecordDateSpans, dropRecordIdSpans,
} from '../cli/integrations.ts';
import { NerSpanCache, splitNerLines, regroundNerEntities, remapBatchedSpans, NER_BATCH_DELIMITER } from '../cli/ner-span-cache.ts';
import type { Session } from '../cli/store.ts';

const session = (patch: Record<string, unknown> = {}): Session =>
  ({ id: 'fast-test', tenant: 'fast-tenant', integrations: integrationSettings(patch) }) as Session;
const begin = (pipe: IntegrationPipeline, s: Session) => pipe.begin(s, Date.now() + 60000);

test('fast model id pins the benchmarked 3B instruct model', () => {
  expect(TRUST_FAST_NER_MODEL).toBe('@cf/meta/llama-3.2-3b-instruct');
});

test('street net matches numbered addresses on one line', () => {
  const spans = fastStreetNet('MailingStreet\n4214 Coral Reef Way\nstreet\n88 Harbor View Drive');
  expect(spans.map((s) => s.text)).toEqual(['4214 Coral Reef Way', '88 Harbor View Drive']);
  expect(spans.every((s) => s.type === 'ADDRESS')).toBe(true);
});

test('street net never spans lines (keys stay intact)', () => {
  // A loose newline-spanning match would swallow the phone tail and the key.
  const spans = fastStreetNet('+1-415-555-0132\nMailingStreet\n4214 Coral Reef Way');
  expect(spans.map((s) => s.text)).toEqual(['4214 Coral Reef Way']);
  expect(fastStreetNet('Order 123\nMain Street parade')).toEqual([]);
});

test('street net ignores non-addresses', () => {
  expect(fastStreetNet('no addresses here, just 42 and Main Street without a number')).toEqual([]);
  expect(fastStreetNet('Version 2.4 release notes')).toEqual([]);
});

test('dob net masks the date after a birth label', () => {
  const spans = fastDobNet('dob1\nDOB: 1990-04-12\ndob2\nborn 12 April 1990');
  expect(spans.map((s) => s.text)).toEqual(['1990-04-12', '12 April 1990']);
  expect(spans.every((s) => s.type === 'DOB')).toBe(true);
});

test('dob net spans record-shaped label plus newline plus date', () => {
  const spans = fastDobNet('Birthdate\n2073-09-23');
  expect(spans).toHaveLength(1);
  expect(spans[0].text).toBe('2073-09-23');
});

test('record-metadata dates are never DOB spans', () => {
  // Observed live 2026-11-05: semantic NER tagged Created/Modified dates
  // as DOB; the substitute reformatted on reply and stranded (summaries
  // rendered 1883/2077). System-labeled dates drop; birth labels keep.
  const dob = (text: string, start: number, end: number) => ({ text, type: 'DOB', start, end });
  const person = (text: string, start: number, end: number) => ({ text, type: 'PERSON', start, end });
  const c1 = '**Created Date**: 2026-11-05';
  expect(dropRecordDateSpans([dob('2026-11-05', 18, 28)], c1)).toEqual([]);
  const c2 = 'Last Modified Date\n2026-11-05';
  expect(dropRecordDateSpans([dob('2026-11-05', 19, 29)], c2)).toEqual([]);
  const c3 = 'System Modstamp: 2026-11-05T03:34:03.000+0000';
  expect(dropRecordDateSpans([dob('2026-11-05', 17, 27)], c3)).toEqual([]);
  const k1 = 'DOB: 1990-04-12';
  expect(dropRecordDateSpans([dob('1990-04-12', 5, 15)], k1)).toHaveLength(1);
  const k2 = 'born 12 April 1990';
  expect(dropRecordDateSpans([dob('12 April 1990', 5, 18)], k2)).toHaveLength(1);
  expect(dropRecordDateSpans([person('Andy Young', 0, 10)], 'Andy Young')).toHaveLength(1);
});

test('id fragments are never PII spans (live SummarizeRecord truncation)', () => {
  // Observed live 2026-11-22: NER tagged the tail of record ID
  // 003cU00000g8PPHQA2 as ORG, so the model saw
  // "003cU00000Organization <hex>" and restored the synthetic to the bare
  // 8-char fragment as the recordId argument. The whole ID and any span
  // inside it must stay unmasked; unrelated entities nearby still mask.
  const text = 'Please summarize record with Id 003cU00000g8PPHQA2 for Ada Lovelace.';
  const fragment = 'g8PPHQA2', name = 'Ada Lovelace';
  const org = { text: fragment, type: 'ORG', start: text.indexOf(fragment), end: text.indexOf(fragment) + fragment.length };
  const person = { text: name, type: 'PERSON', start: text.indexOf(name), end: text.indexOf(name) + name.length };
  expect(text.slice(org.start, org.end)).toBe(org.text);
  expect(text.slice(person.start, person.end)).toBe(person.text);
  expect(dropRecordIdSpans([org, person], text)).toEqual([person]);
  const shortId = 'Record 003cU00000g8PPH for Ada Lovelace.';
  const tail = 'g8PPH';
  expect(dropRecordIdSpans([{ text: tail, type: 'ORG', start: shortId.indexOf(tail), end: shortId.indexOf(tail) + tail.length }], shortId)).toEqual([]);
  expect(dropRecordIdSpans([person], 'Ada Lovelace')).toEqual([person]);
  expect(dropRecordIdSpans([], text)).toEqual([]);
});

test('dob net ignores unlabeled dates', () => {
  expect(fastDobNet('Created 2026-10-17, version 04/12/1990, see January 15, 1990')).toEqual([]);
});

test('entity parse accepts strict arrays and envelopes', () => {
  expect(parseFastNerEntities('[{"text":"Ada Lovelace","type":"PERSON"}]')).toEqual([{ text: 'Ada Lovelace', type: 'PERSON' }]);
  expect(parseFastNerEntities({ response: '[{"text":"Ada Lovelace","type":"PERSON"}]' })).toEqual([{ text: 'Ada Lovelace', type: 'PERSON' }]);
  expect(parseFastNerEntities({ choices: [{ message: { content: '[{"text":"Ada Lovelace","type":"PERSON"}]' } }] })).toEqual([{ text: 'Ada Lovelace', type: 'PERSON' }]);
  expect(parseFastNerEntities('```json\n[{"text":"Ada Lovelace","type":"PERSON"}]\n```')).toEqual([{ text: 'Ada Lovelace', type: 'PERSON' }]);
});

test('entity parse tolerates a dropped closing bracket', () => {
  expect(parseFastNerEntities('[\n  {"text":"Ada Lovelace","type":"PERSON"}\n  {"text":"123 Main St","type":"ADDRESS"}')).toEqual([
    { text: 'Ada Lovelace', type: 'PERSON' }, { text: '123 Main St', type: 'ADDRESS' },
  ]);
});

test('entity parse treats empty as failure and chat as clean', () => {
  expect(() => parseFastNerEntities('')).toThrow('TRUST_FAST_NER_EMPTY');
  expect(() => parseFastNerEntities({})).toThrow('TRUST_FAST_NER_EMPTY');
  expect(parseFastNerEntities('No entities here, just prose.')).toEqual([]);
  expect(parseFastNerEntities('[]')).toEqual([]);
});

test('grounding maps every occurrence and drops the ungrounded', () => {
  const spans = groundFastNerEntities([{ text: 'Ada Lovelace', type: 'PERSON' }, { text: 'Nobody Here', type: 'PERSON' }], 'Ada Lovelace met Ada Lovelace.');
  expect(spans).toHaveLength(2);
  expect(spans[0]).toEqual({ text: 'Ada Lovelace', type: 'PERSON', start: 0, end: 12 });
});

test('grounding skips bare identifiers alone on a line', () => {
  expect(groundFastNerEntities([{ text: 'Aarika', type: 'PERSON' }], 'FirstName\nAarika\nLastName')).toEqual([]);
  expect(groundFastNerEntities([{ text: 'Tijuana', type: 'ADDRESS' }], 'MailingCity\nTijuana\nDone')).toEqual([]);
  // Multi-token values on their own line still ground.
  expect(groundFastNerEntities([{ text: 'Aarika Jaray', type: 'PERSON' }], 'Name\nAarika Jaray\nDone')).toHaveLength(1);
});

test('grounding drops bare numeric fragments under 4 digits', () => {
  const spans = groundFastNerEntities([
    { text: '10', type: 'ADDRESS' }, { text: '37', type: 'DOB' }, { text: '46215', type: 'ADDRESS' }, { text: '2073-09-23', type: 'DOB' },
  ], 'count 10 and 37, zip 46215, date 2073-09-23.');
  expect(spans.map((s) => s.text).sort()).toEqual(['2073-09-23', '46215']);
});

test('grounding maps synonyms and drops out-of-taxonomy types', () => {
  const text = 'Contact Ada Lovelace of Acme Corp in Paris, call +1-415-555-0132, ssn 078-05-1120.';
  const spans = groundFastNerEntities([
    { text: 'Ada Lovelace', type: 'NAME' }, { text: 'Acme Corp', type: 'COMPANY' }, { text: 'Paris', type: 'CITY' },
    { text: '+1-415-555-0132', type: 'PHONE' }, { text: '078-05-1120', type: 'SSN' }, { text: '...', type: 'PERSON' },
  ], text);
  expect(spans.map((s) => `${s.type}:${s.text}`)).toEqual(['PERSON:Ada Lovelace', 'ORG:Acme Corp', 'ADDRESS:Paris']);
});

test('merge carves NER overlaps around deterministic spans', () => {
  const text = 'mail ada@example.com today';
  const det = [{ text: 'ada@example.com', type: 'EMAIL', start: 5, end: 20 }];
  const sem = [{ text: 'mail ada@example.com today', type: 'PERSON', start: 0, end: 26 }];
  const merged = mergeFastNerSpans(det, sem, text);
  expect(merged.find((s) => s.type === 'EMAIL')).toEqual(det[0]);
  expect(merged.filter((s) => s.type === 'PERSON').map((s) => s.text).sort()).toEqual([' today', 'mail ']);
});

test('merge drops bare numeric slivers left by carving', () => {
  const text = 'id 10002777 ok';
  const det = [{ text: '002777', type: 'PHONE', start: 5, end: 11 }];
  const sem = [{ text: '10002777', type: 'DOB', start: 3, end: 11 }];
  const merged = mergeFastNerSpans(det, sem, text);
  expect(merged.map((s) => s.text)).toEqual(['002777']);
});

test('merge unions disjoint spans and drops invalid ones', () => {
  const merged = mergeFastNerSpans(
    [{ text: 'b', type: 'EMAIL', start: 1, end: 2 }],
    [{ text: 'a', type: 'PERSON', start: 0, end: 1 }, { text: 'xx', type: 'PERSON', start: 9, end: 30 }],
    'abc',
  );
  expect(merged.map((s) => s.text).sort()).toEqual(['a', 'b']);
});

function studio(detect: (chunk: string, options: any) => any) {
  const calls: any[] = [];
  return {
    calls,
    TRUST_LAYER: {
      async detect(chunk: string, options: any) { calls.push(options); return detect(chunk, options); },
      async moderate() { return { safe: true, action: 'allow' }; },
    },
  };
}
const aiStudio = (response: unknown, seen: any[] = []) => ({
  seen,
  AI: { async run(model: string, params: any, options: any) { seen.push({ model, params, options }); return response; } },
});

test('fast path engages by default: deterministic detect plus 3B NER', async () => {
  const s = session();
  expect(s.integrations.trustFastNer).toBe(true);
  const trust = studio((chunk) => {
    const at = chunk.indexOf('ada@example.com');
    return at === -1 ? { spans: [], count: 0 } : { spans: [{ text: 'ada@example.com', type: 'EMAIL', start: at, end: at + 15 }], count: 1 };
  });
  const ai = aiStudio({ response: '[{"text":"Ada Lovelace","type":"PERSON"}]' });
  const pipe = new IntegrationPipeline({ ...trust, ...ai } as any);
  begin(pipe, s);
  const out = await pipe.protect(s, { msg: 'Ada Lovelace <ada@example.com> lives at 4214 Coral Reef Way.' }, 'input');
  expect(trust.calls).toEqual([{ useLlama: false, allowDegraded: false }]);
  expect(ai.seen).toHaveLength(1);
  expect(ai.seen[0].model).toBe('@cf/meta/llama-3.2-3b-instruct');
  expect(ai.seen[0].options.gateway.skipCache).toBe(false);
  expect(typeof ai.seen[0].options.gateway.id).toBe('string');
  expect(out.msg).not.toContain('Ada Lovelace');
  expect(out.msg).not.toContain('ada@example.com');
  expect(out.msg).not.toContain('4214 Coral Reef Way');
  expect(s.piiMap!.map((e) => e.original).sort()).toEqual(['4214 Coral Reef Way', 'Ada Lovelace', 'ada@example.com']);
  const restored = pipe.restore(s, out);
  expect(restored.msg).toBe('Ada Lovelace <ada@example.com> lives at 4214 Coral Reef Way.');
});

test('trustFastNer false selects full server NER and never calls AI', async () => {
  const s = session({ trustFastNer: false });
  const trust = studio(() => ({ spans: [], count: 0 }));
  const ai = aiStudio({ response: '[]' });
  const pipe = new IntegrationPipeline({ ...trust, ...ai } as any);
  begin(pipe, s);
  await pipe.protect(s, { msg: 'hello' }, 'input');
  expect(trust.calls).toEqual([{ useLlama: true, allowDegraded: false }]);
  expect(ai.seen).toHaveLength(0);
});

test('TRUST_FAST_NER=0 forces legacy server NER', async () => {
  const s = session();
  const trust = studio(() => ({ spans: [], count: 0 }));
  const ai = aiStudio({ response: '[]' });
  const pipe = new IntegrationPipeline({ ...trust, ...ai, TRUST_FAST_NER: '0' } as any);
  begin(pipe, s);
  await pipe.protect(s, { msg: 'hello' }, 'input');
  expect(trust.calls).toEqual([{ useLlama: true, allowDegraded: false }]);
  expect(ai.seen).toHaveLength(0);
});

test('missing AI binding falls back to legacy server NER', async () => {
  const s = session();
  const trust = studio(() => ({ spans: [], count: 0 }));
  const pipe = new IntegrationPipeline({ ...trust } as any);
  begin(pipe, s);
  await pipe.protect(s, { msg: 'hello' }, 'input');
  expect(trust.calls).toEqual([{ useLlama: true, allowDegraded: false }]);
});

test('fast NER failure falls back to full server NER for the chunk', async () => {
  const s = session();
  const email = 'ada@example.com';
  const trust = studio((chunk, options) => {
    if (options.useLlama) {
      const at = chunk.indexOf(email);
      return { spans: [{ text: email, type: 'EMAIL', start: at, end: at + email.length }], count: 1 };
    }
    return { spans: [], count: 0 };
  });
  const ai = { AI: { async run() { throw new Error('PROVIDER_DOWN'); } } };
  const pipe = new IntegrationPipeline({ ...trust, ...ai } as any);
  begin(pipe, s);
  const out = await pipe.protect(s, { msg: `mail ${email}` }, 'input');
  expect(trust.calls.map((c) => c.useLlama)).toEqual([false, true]);
  expect(out.msg).not.toContain(email);
});

test('fast NER span carries types and model, never raw PII', async () => {
  const calls: any[] = [];
  const trace = { async run(kind: string, name: string, input: unknown, execute: () => Promise<any>, _r?: boolean, output?: (r: any) => unknown) {
    const result = await execute();
    calls.push({ kind, name, input, output: output ? output(result) : undefined });
    return result;
  } };
  const s = session();
  const trust = studio(() => ({ spans: [], count: 0, models: [] }));
  const ai = aiStudio({ response: '[{"text":"Ada Lovelace","type":"PERSON"}]' });
  const pipe = new IntegrationPipeline({ ...trust, ...ai } as any);
  pipe.begin(s, Date.now() + 60000, false, trace as any);
  await pipe.protect(s, { msg: 'Ada Lovelace says hi.' }, 'input');
  const span = calls.find((c) => c.name === 'Trust fast NER (input)');
  expect(span?.kind).toBe('integration');
  expect(span?.output).toEqual({ spans: 1, types: ['PERSON'], models: ['@cf/meta/llama-3.2-3b-instruct'], entities: 1, outChars: 41 });
  expect(JSON.stringify(calls)).not.toContain('Ada Lovelace');
});

test('default integrations enable fast NER', () => {
  expect(defaultIntegrations.trustFastNer).toBe(true);
});

test('span cache narrows round-2 detection to new lines and reuses round-1 spans', async () => {
  const s = session();
  const trust = studio(() => ({ spans: [], count: 0 }));
  const chunks: string[] = [];
  const ai = { AI: { async run(_m: string, params: any) {
    const chunk = params.messages[1].content as string;
    chunks.push(chunk);
    const entities = [];
    if (chunk.includes('Ada Lovelace')) entities.push({ text: 'Ada Lovelace', type: 'PERSON' });
    if (chunk.includes('Bob Stone')) entities.push({ text: 'Bob Stone', type: 'PERSON' });
    return { response: JSON.stringify(entities) };
  } } };
  const pipe = new IntegrationPipeline({ ...trust, ...ai } as any);
  begin(pipe, s);
  const r1 = await pipe.protect(s, { msg: 'Ada Lovelace is here.' }, 'input');
  expect(r1.msg).not.toContain('Ada Lovelace');
  expect(chunks).toHaveLength(1);
  const r2 = await pipe.protect(s, { msg: 'Ada Lovelace is here.', extra: 'Bob Stone joined.' }, 'input');
  // Round 2 reuses the round-1 line (now synthetic) and scans only the span
  // covering the new line: the round-2 NER chunk never sees Ada again.
  expect(chunks).toHaveLength(2);
  expect(chunks[1]).toContain('Bob Stone');
  expect(chunks[1]).not.toContain('Ada Lovelace');
  expect(trust.calls).toHaveLength(2);
  expect(r2.msg).toBe(r1.msg);
  expect(r2.extra).not.toContain('Bob Stone');
  expect(s.piiMap!.map((e) => e.original).sort()).toEqual(['Ada Lovelace', 'Bob Stone']);
});

test('identical repeat round performs zero new detection calls', async () => {
  const s = session();
  const trust = studio(() => ({ spans: [], count: 0 }));
  const ai = aiStudio({ response: '[{"text":"Ada Lovelace","type":"PERSON"}]' });
  const pipe = new IntegrationPipeline({ ...trust, ...ai } as any);
  begin(pipe, s);
  const value = { msg: 'Ada Lovelace says hi.' };
  const r1 = await pipe.protect(s, structuredClone(value), 'input');
  expect(ai.seen).toHaveLength(1);
  expect(trust.calls).toHaveLength(1);
  const r2 = await pipe.protect(s, structuredClone(value), 'input');
  expect(ai.seen).toHaveLength(1);
  expect(trust.calls).toHaveLength(1);
  expect(r2).toEqual(r1);
});

test('TRUST_SPAN_CACHE=0 disables span reuse (every round scans fully)', async () => {
  const s = session();
  const trust = studio(() => ({ spans: [], count: 0 }));
  const ai = aiStudio({ response: '[]' });
  const pipe = new IntegrationPipeline({ ...trust, ...ai, TRUST_SPAN_CACHE: '0' } as any);
  begin(pipe, s);
  await pipe.protect(s, { msg: 'hello' }, 'input');
  await pipe.protect(s, { msg: 'hello', extra: 'world' }, 'input');
  expect(ai.seen).toHaveLength(2);
  expect(ai.seen[1].params.messages[1].content).toBe('msg\nhello\nextra\nworld');
  // Control: with caching the round-2 chunk narrows to new lines plus context.
  const s2 = session();
  const trust2 = studio(() => ({ spans: [], count: 0 }));
  const ai2 = aiStudio({ response: '[]' });
  const pipe2 = new IntegrationPipeline({ ...trust2, ...ai2 } as any);
  begin(pipe2, s2);
  await pipe2.protect(s2, { msg: 'hello' }, 'input');
  await pipe2.protect(s2, { msg: 'hello', extra: 'world' }, 'input');
  expect(ai2.seen).toHaveLength(2);
  expect(ai2.seen[1].params.messages[1].content).toBe('hello\nextra\nworld');
});

test('legacy server NER spans cache across rounds and narrow repeats', async () => {
  const s = session({ trustFastNer: false });
  const chunks: string[] = [];
  const trust = { TRUST_LAYER: { async detect(chunk: string) {
    chunks.push(chunk);
    const at = chunk.indexOf('ada@example.com');
    return at === -1 ? { spans: [], count: 0 }
      : { spans: [{ text: 'ada@example.com', type: 'EMAIL', start: at, end: at + 15 }], count: 1 };
  }, async moderate() { return { safe: true, action: 'allow' }; } } };
  const pipe = new IntegrationPipeline(trust as any);
  begin(pipe, s);
  const r1 = await pipe.protect(s, { msg: 'mail ada@example.com' }, 'input');
  expect(r1.msg).not.toContain('ada@example.com');
  const r2 = await pipe.protect(s, { msg: 'mail ada@example.com', extra: 'nothing new' }, 'input');
  expect(chunks).toHaveLength(2);
  expect(chunks[1]).not.toContain('ada@example.com');
  expect(r2.msg).toBe(r1.msg);
});

test('fallback spans cache: failed fast NER round still skips its repeat', async () => {
  const s = session();
  const email = 'ada@example.com';
  const trust = studio((chunk, options) => {
    if (options.useLlama) {
      const at = chunk.indexOf(email);
      return { spans: [{ text: email, type: 'EMAIL', start: at, end: at + email.length }], count: 1 };
    }
    return { spans: [], count: 0 };
  });
  const ai = { AI: { async run() { throw new Error('PROVIDER_DOWN'); } } };
  const pipe = new IntegrationPipeline({ ...trust, ...ai } as any);
  begin(pipe, s);
  const value = { msg: `mail ${email}` };
  const r1 = await pipe.protect(s, structuredClone(value), 'input');
  expect(r1.msg).not.toContain(email);
  expect(trust.calls.map((c) => c.useLlama)).toEqual([false, true]);
  const r2 = await pipe.protect(s, structuredClone(value), 'input');
  expect(trust.calls.map((c) => c.useLlama)).toEqual([false, true]);
  expect(r2).toEqual(r1);
});

test('identical chunks within one call share a single detection', async () => {
  const s = session({ trustFastNer: false });
  let calls = 0;
  const trust = { TRUST_LAYER: { async detect() { calls++; return { spans: [], count: 0 }; }, async moderate() { return { safe: true, action: 'allow' }; } } };
  const pipe = new IntegrationPipeline(trust as any);
  begin(pipe, s);
  // Period 11488 (12000 minus the 512 overlap) makes the two overlap-shifted chunks identical.
  const unit = 'loremipsum '.repeat(1045).slice(0, 11488);
  const text = unit + unit + unit.slice(0, 512);
  expect(text.length).toBe(23488);
  await pipe.protect(s, text, 'input');
  expect(calls).toBe(1);
});

test('span-cache planning failure falls closed to full detection', async () => {
  const s = session();
  const trust = studio((chunk) => {
    const at = chunk.indexOf('ada@example.com');
    return at === -1 ? { spans: [], count: 0 } : { spans: [{ text: 'ada@example.com', type: 'EMAIL', start: at, end: at + 15 }], count: 1 };
  });
  const ai = aiStudio({ response: '[]' });
  const pipe = new IntegrationPipeline({ ...trust, ...ai } as any);
  (pipe as any).nerCache.plan = () => { throw new Error('CACHE_BROKEN'); };
  begin(pipe, s);
  const out = await pipe.protect(s, { msg: 'mail ada@example.com' }, 'input');
  expect(out.msg).not.toContain('ada@example.com');
  expect(s.piiMap!.map((e) => e.original)).toEqual(['ada@example.com']);
});

test('reordered cached lines still mask boundary PII via seam windows', async () => {
  const s = session();
  // Round 1 sees the label and the date apart (no net match, both cached
  // clean); round 2 places them adjacently, which only a seam window scans.
  const trust = studio(() => ({ spans: [], count: 0 }));
  const ai = aiStudio({ response: '[]' });
  const pipe = new IntegrationPipeline({ ...trust, ...ai } as any);
  begin(pipe, s);
  const r1 = await pipe.protect(s, { a: 'DOB', b: '1990-04-12', c: 'zzz' }, 'input');
  expect(r1).toEqual({ a: 'DOB', b: '1990-04-12', c: 'zzz' });
  expect(ai.seen).toHaveLength(1);
  const r2 = await pipe.protect(s, ['DOB', '1990-04-12'], 'input');
  expect(ai.seen).toHaveLength(2);
  expect(r2[0]).toBe('DOB');
  expect(r2[1]).not.toBe('1990-04-12');
  expect(r2[1]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
});

test('reground matches grounding for single-line entities', () => {
  const entities = [
    { text: 'Ada Lovelace', type: 'PERSON' },
    { text: 'Aarika', type: 'PERSON' },
    { text: '37', type: 'DOB' },
    { text: 'Acme Corp', type: 'ORG' },
  ];
  const chunk = 'Ada Lovelace met Ada Lovelace at Acme Corp\nAarika\ncall 37 now';
  const grounded = groundFastNerEntities(entities, chunk);
  const regrounded = splitNerLines(chunk).flatMap((l) => regroundNerEntities(entities, l.text, l.start));
  expect(regrounded).toEqual(grounded);
});

test('multi-line spans reground globally by content', () => {
  const cache = new NerSpanCache();
  const scope = ['t', 's'], mode = 'fast', restoreLine = (l: string) => l;
  const first = 'AAA\nBBB\nCCC';
  cache.observe({ text: first, lines: splitNerLines(first), scope, mode, restoreLine }, [
    { text: 'AAA\nBBB', type: 'SECRET', start: 0, end: 7 },
  ]);
  const plan = cache.plan('CCC\nAAA\nBBB', { scope, mode, restoreLine });
  expect(plan.span).toBeNull();
  expect(plan.cached).toEqual([{ text: 'AAA\nBBB', type: 'SECRET', start: 4, end: 11 }]);
});

test('new line adjacencies get seam windows; scanned ones do not', () => {
  const cache = new NerSpanCache();
  const scope = ['t', 's'], mode = 'fast', restoreLine = (l: string) => l;
  const first = 'AAA\nBBB';
  cache.observe({ text: first, lines: splitNerLines(first), scope, mode, restoreLine }, []);
  expect(cache.plan('AAA\nBBB', { scope, mode, restoreLine }).seams).toEqual([]);
  const swapped = cache.plan('BBB\nAAA', { scope, mode, restoreLine });
  expect(swapped.span).toBeNull();
  expect(swapped.seams.map((w) => w.text)).toEqual(['BBB\nAAA']);
});

test('plan narrows the rescan span to unseen lines plus one context line', () => {
  const cache = new NerSpanCache();
  const scope = ['t', 's'], mode = 'fast', restoreLine = (l: string) => l;
  const first = 'one\ntwo\nthree';
  cache.observe({ text: first, lines: splitNerLines(first), scope, mode, restoreLine }, []);
  const plan = cache.plan('one\ntwo\nthree\nfour\nfive', { scope, mode, restoreLine });
  expect(plan.span?.text).toBe('three\nfour\nfive');
  expect(plan.seams).toEqual([]);
});

test('substituted lines reground cached entities and backfill their exact key', () => {
  const cache = new NerSpanCache();
  const scope = ['t', 's'], mode = 'fast';
  cache.observe(
    { text: 'Ada Lovelace is here.', lines: splitNerLines('Ada Lovelace is here.'), scope, mode, restoreLine: (l: string) => l },
    [{ text: 'Ada Lovelace', type: 'PERSON', start: 0, end: 12 }]);
  const synthetic = 'Person abc123 is here.';
  const plan = cache.plan(synthetic, { scope, mode, restoreLine: (l: string) => (l === synthetic ? 'Ada Lovelace is here.' : l) });
  // The entity was substituted away: nothing regrounds, nothing scans.
  expect(plan.span).toBeNull();
  expect(plan.cached).toEqual([]);
  // A partially-substituted line still regrounds its surviving entity.
  const cache2 = new NerSpanCache();
  cache2.observe(
    { text: 'Ada and Bob', lines: splitNerLines('Ada and Bob'), scope, mode, restoreLine: (l: string) => l },
    [{ text: 'Ada', type: 'PERSON', start: 0, end: 3 }, { text: 'Bob', type: 'PERSON', start: 8, end: 11 }]);
  const line = 'Ada and Person X';
  const plan2 = cache2.plan(line, { scope, mode, restoreLine: (l: string) => (l === line ? 'Ada and Bob' : l) });
  expect(plan2.span).toBeNull();
  expect(plan2.cached).toEqual([{ text: 'Ada', type: 'PERSON', start: 0, end: 3 }]);
  // Exact key backfilled: the next identical line hits without restoring.
  let restored = false;
  const plan3 = cache2.plan(line, { scope, mode, restoreLine: (l: string) => { restored = true; return l; } });
  expect(plan3.cached).toEqual([{ text: 'Ada', type: 'PERSON', start: 0, end: 3 }]);
  expect(restored).toBe(false);
});

test('seams merge into the span so a round scans a single range', () => {
  const cache = new NerSpanCache();
  const scope = ['t', 's'], mode = 'fast', restoreLine = (l: string) => l;
  cache.observe({ text: 'a\nb\nc', lines: splitNerLines('a\nb\nc'), scope, mode, restoreLine }, []);
  // New lines at the end plus a reordered cached pair at the front: the seam
  // joins the span instead of costing its own detection window.
  const plan = cache.plan('b\na\nc\nd', { scope, mode, restoreLine });
  expect(plan.seams).toEqual([]);
  expect(plan.span?.text).toBe('b\na\nc\nd');
});

test('many seams without unseen lines fall back to a full scan', () => {
  const cache = new NerSpanCache();
  const scope = ['t', 's'], mode = 'fast', restoreLine = (l: string) => l;
  cache.observe({ text: 'a\nb\nX\nc\nd\nY\ne\nf\nZ\ng\nh', lines: splitNerLines('a\nb\nX\nc\nd\nY\ne\nf\nZ\ng\nh'), scope, mode, restoreLine }, []);
  // Three separate fresh-pair runs would cost three windows; one full scan is cheaper.
  const plan = cache.plan('b\na\nX\nc\nd\ne\nf\nZ\nh\ng', { scope, mode, restoreLine });
  expect(plan.seams).toEqual([]);
  expect(plan.span?.text).toBe('b\na\nX\nc\nd\ne\nf\nZ\nh\ng');
});

test('span cache isolates detection modes', () => {
  const cache = new NerSpanCache();
  const scope = ['t', 's'], restoreLine = (l: string) => l;
  cache.observe({ text: 'hello', lines: splitNerLines('hello'), scope, mode: 'fast', restoreLine }, []);
  // Same text under the legacy mode is unseen: the kill-switch flip re-detects.
  const plan = cache.plan('hello', { scope, mode: 'legacy', restoreLine });
  expect(plan.span?.text).toBe('hello');
});

test('scattered unseen lines batch into one synthetic window smaller than the span', () => {
  const cache = new NerSpanCache();
  const scope = ['t', 's'], mode = 'fast', restoreLine = (l: string) => l;
  const pad = Array.from({ length: 30 }, (_, i) => `cached filler line number ${i} with enough words`).join('\n');
  const first = `alpha\n${pad}\nomega`;
  cache.observe({ text: first, lines: splitNerLines(first), scope, mode, restoreLine }, []);
  const plan = cache.plan(`NEW FIRST UNSEEN LINE HERE\n${pad}\nNEW SECOND UNSEEN LINE HERE`, { scope, mode, restoreLine });
  expect(plan.seams).toEqual([]);
  expect(plan.span?.batch).toHaveLength(2);
  expect(plan.span!.text).toContain(NER_BATCH_DELIMITER);
  // Both unseen lines plus context scan; the 30 cached gap lines do not.
  expect(plan.span!.text).toContain('NEW FIRST UNSEEN LINE HERE');
  expect(plan.span!.text).toContain('NEW SECOND UNSEEN LINE HERE');
  expect(plan.span!.text).not.toContain('filler line number 15');
  const contiguous = `NEW FIRST UNSEEN LINE HERE\n${pad}\nNEW SECOND UNSEEN LINE HERE`;
  expect(plan.span!.text.length).toBeLessThan(contiguous.length);
});

test('batched round masks scattered PII with one detection call and skips its repeat', async () => {
  const s = session();
  const trust = studio(() => ({ spans: [], count: 0 }));
  const chunks: string[] = [];
  const ai = { AI: { async run(_m: string, params: any) {
    const chunk = params.messages[1].content as string;
    chunks.push(chunk);
    const entities = [];
    if (chunk.includes('Ada Lovelace')) entities.push({ text: 'Ada Lovelace', type: 'PERSON' });
    if (chunk.includes('Bob Stone')) entities.push({ text: 'Bob Stone', type: 'PERSON' });
    return { response: JSON.stringify(entities) };
  } } };
  const pipe = new IntegrationPipeline({ ...trust, ...ai } as any);
  begin(pipe, s);
  const pad = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`pad${i}`, `cached filler line number ${i} with enough words`]));
  await pipe.protect(s, { ...pad }, 'input');
  expect(chunks).toHaveLength(1);
  const r2 = await pipe.protect(s, { lead: 'Ada Lovelace arrived.', ...pad, tail: 'Bob Stone arrived.' }, 'input');
  // One batched call covers both scattered lines; the cached pad never rescans.
  expect(chunks).toHaveLength(2);
  expect(chunks[1]).toContain('Ada Lovelace');
  expect(chunks[1]).toContain('Bob Stone');
  expect(chunks[1]).not.toContain('filler line number 15');
  expect(r2.lead).not.toContain('Ada Lovelace');
  expect(r2.tail).not.toContain('Bob Stone');
  expect(s.piiMap!.map((e) => e.original).sort()).toEqual(['Ada Lovelace', 'Bob Stone']);
  // Repeat round: per-segment observation recorded every pair, so zero new calls.
  const r3 = await pipe.protect(s, { lead: 'Ada Lovelace arrived.', ...pad, tail: 'Bob Stone arrived.' }, 'input');
  expect(chunks).toHaveLength(2);
  expect(trust.calls).toHaveLength(2);
  expect(r3).toEqual(r2);
  const restored = pipe.restore(s, r2);
  expect(restored.lead).toBe('Ada Lovelace arrived.');
  expect(restored.tail).toBe('Bob Stone arrived.');
});

test('remap translates segment spans and drops delimiter phantoms', () => {
  const cache = new NerSpanCache();
  const scope = ['t', 's'], mode = 'fast', restoreLine = (l: string) => l;
  const pad = Array.from({ length: 30 }, (_, i) => `cached filler line number ${i} with enough words`).join('\n');
  cache.observe({ text: `alpha\n${pad}\nomega`, lines: splitNerLines(`alpha\n${pad}\nomega`), scope, mode, restoreLine }, []);
  const combined = `Ada Lovelace\n${pad}\nBob Stone`;
  const plan = cache.plan(combined, { scope, mode, restoreLine });
  const batch = plan.span!.batch!;
  expect(batch).toHaveLength(2);
  const synAda = plan.span!.text.indexOf('Ada Lovelace');
  const synBob = plan.span!.text.indexOf('Bob Stone');
  const synDelim = plan.span!.text.indexOf(NER_BATCH_DELIMITER);
  const { real, perSegment } = remapBatchedSpans([
    { text: 'Ada Lovelace', type: 'PERSON', start: synAda, end: synAda + 12 },
    { text: 'Bob Stone', type: 'PERSON', start: synBob, end: synBob + 9 },
    // A span crossing the join is phantom (parts are non-adjacent in reality).
    { text: plan.span!.text.slice(synAda, synBob + 9), type: 'PERSON', start: synAda, end: synBob + 9 },
    // A span inside the delimiter is phantom too.
    { text: NER_BATCH_DELIMITER.slice(0, 4), type: 'PERSON', start: synDelim, end: synDelim + 4 },
  ], batch);
  expect(real).toHaveLength(2);
  expect(combined.slice(real[0].start, real[0].end)).toBe('Ada Lovelace');
  expect(combined.slice(real[1].start, real[1].end)).toBe('Bob Stone');
  expect(perSegment).toHaveLength(2);
  expect(perSegment[0].spans).toHaveLength(1);
  expect(perSegment[1].spans).toHaveLength(1);
  expect(() => remapBatchedSpans([{ text: 'x', type: 'PERSON', start: 3, end: 1 } as any], batch)).toThrow('TRUST_RESPONSE_INVALID');
});

test('batch remap failure falls closed to a real-range rescan', async () => {
  const s = session();
  const trust = studio(() => ({ spans: [], count: 0 }));
  const chunks: string[] = [];
  const ai = { AI: { async run(_m: string, params: any) {
    const chunk = params.messages[1].content as string;
    chunks.push(chunk);
    const entities = [];
    if (chunk.includes('Ada Lovelace')) entities.push({ text: 'Ada Lovelace', type: 'PERSON' });
    if (chunk.includes('Bob Stone')) entities.push({ text: 'Bob Stone', type: 'PERSON' });
    return { response: JSON.stringify(entities) };
  } } };
  const pipe = new IntegrationPipeline({ ...trust, ...ai } as any);
  // Swap the batch segments' real ranges: remapped spans cannot validate, so
  // the round must rescan the real range (min/max survive the swap) instead
  // of dropping or misplacing PII.
  const cache = (pipe as any).nerCache as NerSpanCache;
  const realPlan = cache.plan.bind(cache);
  cache.plan = ((combined: string, opts: any) => {
    const plan = realPlan(combined, opts);
    const batch = plan.span?.batch;
    if (batch && batch.length >= 2) {
      const a = batch[0], b = batch[1];
      const rs = a.realStart, re = a.realEnd;
      a.realStart = b.realStart; a.realEnd = b.realEnd;
      b.realStart = rs; b.realEnd = re;
    }
    return plan;
  }) as any;
  begin(pipe, s);
  const pad = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`pad${i}`, `cached filler line number ${i} with enough words`]));
  await pipe.protect(s, { ...pad }, 'input');
  const out = await pipe.protect(s, { lead: 'Ada Lovelace arrived.', ...pad, tail: 'Bob Stone arrived.' }, 'input');
  // Synthetic scan plus real-range rescan; PII still fully masked.
  expect(chunks).toHaveLength(3);
  expect(out.lead).not.toContain('Ada Lovelace');
  expect(out.tail).not.toContain('Bob Stone');
  expect(s.piiMap!.map((e) => e.original).sort()).toEqual(['Ada Lovelace', 'Bob Stone']);
});

test('generation cap truncation backfills semantics but keeps exact spans', async () => {
  expect(TRUST_FAST_NER_MAX_TOKENS).toBe(512);
  const s = session();
  const email = 'ada@example.com', phone = '+1-415-555-0132';
  const trust = studio((chunk, options) => {
    if (options.useLlama) {
      const at = chunk.indexOf(email);
      return { spans: [{ text: email, type: 'EMAIL', start: at, end: at + email.length }], count: 1 };
    }
    const at = chunk.indexOf(phone);
    return { spans: [{ text: phone, type: 'PHONE', start: at, end: at + phone.length }], count: 1 };
  });
  // Cut off mid-entity with no closing bracket: truncation, not tolerance.
  const ai = aiStudio({ response: '[{"text":"Ada Lovelace","type":"PERSON"}, {"text":"Bob Sto' });
  const pipe = new IntegrationPipeline({ ...trust, ...ai } as any);
  begin(pipe, s);
  const out = await pipe.protect(s, { msg: `mail ${email} or ${phone}` }, 'input');
  expect(ai.seen[0].params.max_tokens).toBe(512);
  expect(ai.seen[0].params.repetition_penalty).toBeUndefined();
  // Fast deterministic detect, then the semantic backfill (no full redo).
  expect(trust.calls.map((c) => c.useLlama)).toEqual([false, true]);
  // The backfilled semantic span AND the exact deterministic span both apply.
  expect(out.msg).not.toContain(email);
  expect(out.msg).not.toContain(phone);
  expect(s.piiMap!.map((e) => e.original).sort()).toEqual([phone, email]);
});

test('batch disabled plans the contiguous span for scattered lines', () => {
  const cache = new NerSpanCache();
  const scope = ['t', 's'], mode = 'fast', restoreLine = (l: string) => l;
  const pad = Array.from({ length: 30 }, (_, i) => `cached filler line number ${i} with enough words`).join('\n');
  cache.observe({ text: `alpha\n${pad}\nomega`, lines: splitNerLines(`alpha\n${pad}\nomega`), scope, mode, restoreLine }, []);
  const combined = `NEW FIRST UNSEEN LINE HERE\n${pad}\nNEW SECOND UNSEEN LINE HERE`;
  const plan = cache.plan(combined, { scope, mode, restoreLine, batch: false });
  expect(plan.span?.batch).toBeUndefined();
  expect(plan.span?.text).toBe(combined);
  expect(plan.seams).toEqual([]);
});

test('legacy mode never batches: scattered lines scan the contiguous span', async () => {
  const s = session({ trustFastNer: false });
  const chunks: string[] = [];
  const trust = { TRUST_LAYER: { async detect(chunk: string) { chunks.push(chunk); return { spans: [], count: 0 }; }, async moderate() { return { safe: true, action: 'allow' }; } } };
  const pipe = new IntegrationPipeline(trust as any);
  begin(pipe, s);
  const pad = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`pad${i}`, `cached filler line number ${i} with enough words`]));
  await pipe.protect(s, { ...pad }, 'input');
  await pipe.protect(s, { lead: 'new first line.', ...pad, tail: 'new second line.' }, 'input');
  expect(chunks).toHaveLength(2);
  expect(chunks[1]).not.toContain(NER_BATCH_DELIMITER);
  expect(chunks[1]).toContain('filler line number 15');
});

test('TRUST_NER_BATCH=0 disables batching in fast mode', async () => {
  const s = session();
  const trust = studio(() => ({ spans: [], count: 0 }));
  const ai = aiStudio({ response: '[]' });
  const pipe = new IntegrationPipeline({ ...trust, ...ai, TRUST_NER_BATCH: '0' } as any);
  begin(pipe, s);
  const pad = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`pad${i}`, `cached filler line number ${i} with enough words`]));
  await pipe.protect(s, { ...pad }, 'input');
  await pipe.protect(s, { lead: 'new first line.', ...pad, tail: 'new second line.' }, 'input');
  expect(ai.seen).toHaveLength(2);
  const chunk = ai.seen[1].params.messages[1].content as string;
  expect(chunk).not.toContain(NER_BATCH_DELIMITER);
  expect(chunk).toContain('filler line number 15');
});

test('truncation detector trusts finish metadata and clean unclosed ends', () => {
  expect(fastNerOutputTruncated({ choices: [{ message: { content: '[{"text":"A","type":"PERSON"}' }, finish_reason: 'length' }] })).toBe(true);
  expect(fastNerOutputTruncated({ choices: [{ message: { content: '[{"text":"A","type":"PERSON"}]' }, finish_reason: 'stop' }] })).toBe(false);
  // Mid-string cut: truncated.
  expect(fastNerOutputTruncated('[{"text":"Ada Lovelace","type":"PERSON"}, {"text":"Bob Sto')).toBe(true);
  // Unbalanced brace at the end: truncated.
  expect(fastNerOutputTruncated('[{"text":"Ada Lovelace","type":"PERSON"}, {"text":"Bob Stone"')).toBe(true);
  // Clean end that merely drops the closing bracket: tolerant path, not truncation.
  expect(fastNerOutputTruncated('[{"text":"Ada Lovelace","type":"PERSON"}')).toBe(false);
  // Closed envelopes and non-arrays never count as truncation.
  expect(fastNerOutputTruncated('[{"text":"Ada Lovelace","type":"PERSON"}]')).toBe(false);
  expect(fastNerOutputTruncated('No entities here, just prose.')).toBe(false);
  expect(fastNerOutputTruncated('')).toBe(false);
  expect(fastNerOutputTruncated([])).toBe(false);
});

test('junk entity predicate flags function words and singles, keeps names', () => {
  // Observed live junk mode: the 3B model emitted "the"/"at" as ORG, fanning
  // to 119 spans and corrupting the model input. Closed-class words can never
  // satisfy the prompt's entity types (names/places/orgs/dates are content
  // words), so they always route to the legacy backfill.
  for (const text of ['the', 'The', 'at', 'AT', 'an', 'a', 'of', 'and', 'it', 'x', '', 'Dr', '  to  ']) {
    expect(isJunkFastNerEntity({ text, type: 'ORG' })).toBe(true);
  }
  // Open-class words and short names keep the fast path (recall-safe: short
  // surnames like Li/Al are not English function words).
  for (const text of ['Ada Lovelace', 'Li', 'Al', 'MEM-1001', 'Contact', '1990-04-12', 'Acme Corp']) {
    expect(isJunkFastNerEntity({ text, type: 'PERSON' })).toBe(false);
  }
});

test('junk semantic entity fails closed to full server NER for the chunk', async () => {
  const s = session();
  const email = 'ada@example.com';
  const trust = studio((chunk, options) => {
    if (options.useLlama) {
      const at = chunk.indexOf(email);
      return { spans: [{ text: email, type: 'EMAIL', start: at, end: at + email.length }], count: 1 };
    }
    return { spans: [], count: 0 };
  });
  // Semantic leg mixes one junk entity with one legit value; the whole
  // semantic layer is discarded and the server decides the chunk.
  const ai = aiStudio({ response: `[{"text":"the","type":"ORG"},{"text":"${email}","type":"EMAIL"}]` });
  const pipe = new IntegrationPipeline({ ...trust, ...ai } as any);
  begin(pipe, s);
  const out = await pipe.protect(s, { msg: `mail ${email}, the expert` }, 'input');
  expect(trust.calls.map((c) => c.useLlama)).toEqual([false, true]);
  expect(out.msg).not.toContain(email);
  expect(out.msg).toContain('the');
  expect(s.piiMap!.map((e) => e.original)).toEqual([email]);
});
