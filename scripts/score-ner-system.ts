#!/usr/bin/env bun
/** Combined score + latency scorecard for the ONNX NER + context compactor.
 *
 * Usage: NER_SCAN_URL=<ner-worker> NER_SCORE_OUT=<file> bun scripts/score-ner-system.ts
 *
 * Builds realistic envelopes (metadata keys + masked history + one raw new
 * message) from the adversarial corpus, scans them through the real NER worker
 * under each compaction strategy, and reports: entity recall, false positives,
 * type errors, chars scanned and p50/p95 latency. No mocks; the engine is the
 * real embedded WASM model and every call uses fresh text so the cache cannot
 * hide cost.
 */
import { writeFile } from 'node:fs/promises';
import { compactContext, type CompactStrategy } from '../cli/context-compactor.ts';
import { fastDobNet, fastStreetNet } from '../cli/integrations.ts';

const scanUrl = process.env.NER_SCAN_URL ?? 'http://127.0.0.1:8898';
const outputPath = process.env.NER_SCORE_OUT;
if (!outputPath) throw new Error('NER_SCORE_OUT is required');

const STRATEGIES: CompactStrategy[] = ['full', 'content-only', 'skip-masked-history'];

// Origin: same corpus as scripts/harness-onnx-ner.ts - the cases the deployed
// rule/gazetteer path already covers, with their expected grounded entities.
const CASES: { text: string; expect: { text: string; type: string }[] }[] = [
  { text: 'My name is Alice Johnson and I live at 42 Oak Street, Springfield.',
    expect: [{ text: 'Alice Johnson', type: 'PERSON' }, { text: '42 Oak Street', type: 'ADDRESS' }] },
  { text: 'Please tell Bob Smith at Acme Corp that the invoice is ready.',
    expect: [{ text: 'Bob Smith', type: 'PERSON' }, { text: 'Acme Corp', type: 'ORG' }] },
  { text: 'My date of birth is 1990-04-12 if you need it.',
    expect: [{ text: '1990-04-12', type: 'DOB' }] },
  { text: 'We are staying at the Grand Hotel in Boston next week.',
    expect: [{ text: 'Grand Hotel', type: 'ORG' }, { text: 'Boston', type: 'ADDRESS' }] },
  { text: 'I work at Microsoft in Seattle.',
    expect: [{ text: 'Microsoft', type: 'ORG' }, { text: 'Seattle', type: 'ADDRESS' }] },
  { text: 'Send the package to 77 Sunset Blvd, Los Angeles.',
    expect: [{ text: '77 Sunset Blvd', type: 'ADDRESS' }, { text: 'Los Angeles', type: 'ADDRESS' }] },
  { text: 'Hello, my name is Maria Garcia.',
    expect: [{ text: 'Maria Garcia', type: 'PERSON' }] },
  { text: 'Call Dr. Jane Roe at 5 pm about the invoice.',
    expect: [{ text: 'Jane Roe', type: 'PERSON' }] },
  { text: 'Ship to 77 Sunset Blvd, Los Angeles to Anna Lee.',
    expect: [{ text: 'Anna Lee', type: 'PERSON' }, { text: '77 Sunset Blvd', type: 'ADDRESS' }] },
];

// Origin: substitute() shapes from cli/integrations.ts; already-masked history
// must be ignored by NER. Repeated to simulate a long conversation.
const MASKED_HISTORY = 'My name is Person 51e26c8dd4264dca and I live at 9c06e003e7264617 Example Street, d7932392bb5f48b4 Example Street.';
const KEYS = ['utterance', 'activeSubagent', 'greeting', 'facts', 'message_counter',
  'source', 'tier', 'writer', 'mode', 'local-live', 'turn', 'results', 'history',
  'assistant', 'user', 'pendingIntents', 'privacyProtection', 'repair'];

function envelope(text: string, historyReps: number): string[] {
  return [
    'utterance', text,
    'activeSubagent', 'greeting', 'facts', 'message_counter', '2',
    'source', 'tier', 'writer', 'mode', 'local-live', 'turn',
    'history', ...Array.from({ length: historyReps }, (_, index) => MASKED_HISTORY + ' #' + index),
    'results', 'pendingIntents', 'privacyProtection', 'repair',
    ...KEYS,
  ];
}

const p50 = (values: number[]) => values.length
  ? values.slice().sort((a, b) => a - b)[Math.floor((values.length - 1) * 0.5)] : 0;
const p95 = (values: number[]) => values.length
  ? values.slice().sort((a, b) => a - b)[Math.floor((values.length - 1) * 0.95)] : 0;

type Row = { strategy: string; chars: number; latencies: number[]; hits: number; total: number;
  falsePositives: number; typeErrors: number; missed: string[] };
const rows: Record<string, Row> = {};
for (const strategy of STRATEGIES) rows[strategy] = {
  strategy, chars: 0, latencies: [], hits: 0, total: 0, falsePositives: 0, typeErrors: 0, missed: [],
};

for (const [caseIndex, entry] of CASES.entries()) {
  const strings = envelope(entry.text, 6);
  for (const strategy of STRATEGIES) {
    const compacted = compactContext({ strings, lane: 'input' }, strategy);
    const row = rows[strategy];
    row.chars += compacted.chars;
    if (!compacted.strings.length) continue;
    // Fresh cache-buster with no hex/digit runs: a UUID suffix is tokenized as
    // ORG fragments by the model and pollutes the false-positive count. This
    // neutral word changes the cache key without looking like an entity.
    // Ask the worker to clear its cache instead of appending synthetic text;
    // a cache-buster changes the very spans being measured.
    const text = compacted.strings.join('\n');
    const started = Date.now();
    const response = await fetch(scanUrl + '/scan', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, skipCache: true }), signal: AbortSignal.timeout(300_000),
    });
    if (!response.ok) throw new Error(`scan failed: ${response.status}`);
    const scan = await response.json() as { spans: { text: string; type: string }[] };
    row.latencies.push(Date.now() - started);
    // The real pipeline unions deterministic nets with the semantic layer.
    // Offsets differ (nets are grounded in entry.text, ONNX in compacted text),
    // and scoring only needs text+type, so combine by value without merging.
    const nets = [...fastStreetNet(entry.text), ...fastDobNet(entry.text)].map((span) => ({
      text: entry.text.slice(span.start, span.end), type: span.type,
    }));
    const spans = [...nets, ...scan.spans];

    for (const want of entry.expect) {
      row.total++;
      const found = spans.find((span) => span.text.toLowerCase().includes(want.text.toLowerCase()) ||
        want.text.toLowerCase().includes(span.text.toLowerCase()));
      if (found) {
        row.hits++;
        if (found.type !== want.type) row.typeErrors++;
      } else {
        row.missed.push(want.text);
      }
    }
    for (const span of spans) {
      const real = entry.expect.some((want) => span.text.toLowerCase().includes(want.text.toLowerCase()) ||
        want.text.toLowerCase().includes(span.text.toLowerCase()));
      if (!real) row.falsePositives++;
    }
  }
}

const scorecard = STRATEGIES.map((strategy) => {
  const row = rows[strategy];
  return {
    strategy,
    charsScanned: row.chars,
    recall: row.total ? Number((row.hits / row.total).toFixed(3)) : 0,
    falsePositives: row.falsePositives,
    typeErrors: row.typeErrors,
    missed: row.missed,
    p50Ms: p50(row.latencies),
    p95Ms: p95(row.latencies),
  };
});
const report = {
  timestamp: new Date().toISOString(),
  cases: CASES.length,
  historyRepsPerCase: 6,
  scorecard,
  note: 'Latency measured on real embedded WASM engine via dedicated NER worker; fresh text per call. Score excludes known handoff-path defects.',
};
await writeFile(outputPath, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));
