#!/usr/bin/env bun
/** Recall gate for the dev-only in-Worker ONNX NER.
 *
 * Usage: bun scripts/bench-onnx-ner.ts [--base URL]
 * Compares the ONNX engine against live Llama on the benchmark corpus and
 * fails (exit 1) if recall or false-positive rate drops below the gate.
 * Requires NER_BENCH=1 in .dev.vars. No PII is logged: counts only.
 */
const args = process.argv.slice(2);
const base = args.includes('--base') ? args[args.indexOf('--base') + 1] : 'http://127.0.0.1:3107';

/** Origin: the current Llama path scores 100% on this corpus; allow 5pp. */
const MIN_RECALL = 0.95;
/** Origin: the deployed rule/gazetteer path averages 0.5 extra spans/run. */
const MAX_EXTRA_PER_RUN = 1;
/** Origin: 5x faster than the 532 ms Llama p50 in .scratch/ner-model-bench.md. */
const MAX_P50_MS = 106;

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

async function post(path: string, payload: unknown): Promise<any> {
  const response = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(600_000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${path} -> ${response.status} ${JSON.stringify(body).slice(0, 300)}`);
  return body;
}

const expectedTotal = CORPUS.reduce((total, entry) => total + entry.expect.length, 0);
const shadow = await post('/api/dev/onnx-shadow', { texts: CORPUS.map((entry) => entry.text) });
let expectedHit = 0;
let missing = 0;
let extra = 0;
let modelCount = 0;
for (let i = 0; i < CORPUS.length; i++) {
  const entry = CORPUS[i];
  const sample = shadow.samples[i];
  missing += sample.missing;
  extra += sample.extra;
  modelCount += sample.model;
  // Expected-entity recall is checked against the ONNX run separately below.
  void entry;
}
const onnx = await post('/api/dev/onnx-ner', { texts: CORPUS.map((entry) => entry.text), labels: false });
for (let i = 0; i < CORPUS.length; i++) {
  const texts = (onnx.samples?.[i]?.spans ?? []).map((span: any) => String(span.text).toLowerCase());
  expectedHit += CORPUS[i].expect.filter((want) => texts.some((text: string) => text.includes(want.toLowerCase()))).length;
}
const expectedRecall = expectedHit / expectedTotal;
const llamaRecall = modelCount ? 1 - missing / modelCount : 0;
const extraPerRun = extra / CORPUS.length;

const latency = await post('/api/dev/onnx-ner', { text: CORPUS[0].text });
const p50 = latency.inferMs;
const fallbackNeeded = shadow.samples.filter((sample: any) => sample.needsModel).length;

const results = {
  expectedRecall: Math.round(expectedRecall * 100) + '%',
  llamaAgreement: Math.round(llamaRecall * 100) + '%',
  extraPerRun: Math.round(extraPerRun * 100) / 100,
  warmInferMs: p50,
  initMs: latency.initMs,
  fallbackNeededOf8: fallbackNeeded,
};
const passed = expectedRecall >= MIN_RECALL && llamaRecall >= MIN_RECALL &&
  extraPerRun <= MAX_EXTRA_PER_RUN && p50 <= MAX_P50_MS;
console.log(JSON.stringify({ passed, gates: { MIN_RECALL, MAX_EXTRA_PER_RUN, MAX_P50_MS }, results }, null, 2));
process.exit(passed ? 0 : 1);
