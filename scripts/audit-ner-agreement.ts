#!/usr/bin/env bun
/** Classify ONNX-vs-Llama span disagreements (dev-only, requires NER_BENCH=1).
 *
 * Usage: NER_AUDIT_URL=<web-stack> bun scripts/audit-ner-agreement.ts
 * Prints each benchmark text with the spans only Llama found ("missing") and
 * only the ONNX+deterministic path found ("extra"). This decides whether the
 * agreement gate measures real recall loss or harmless label/boundary drift.
 */
const base = process.env.NER_AUDIT_URL ?? 'http://127.0.0.1:3107';
const CORPUS = [
  'My name is Alice Johnson and I live at 42 Oak Street, Springfield.',
  'Please tell Bob Smith at Acme Corp that the invoice is ready.',
  'My date of birth is 1990-04-12 if you need it.',
  'We are staying at the Grand Hotel in Boston next week.',
  'What are your opening hours on Sunday?',
  'I work at Microsoft in Seattle.',
  'Send the package to 77 Sunset Blvd, Los Angeles.',
  'Hello, my name is Maria Garcia.',
];

const response = await fetch(base + '/api/dev/onnx-shadow', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ texts: CORPUS, debug: true }), signal: AbortSignal.timeout(600_000),
});
if (!response.ok) throw new Error(`shadow route -> ${response.status}`);
const result = await response.json() as { samples: {
  missing: number; extra: number; missingKeys?: string[]; extraKeys?: string[] }[] };

let missing = 0;
let extra = 0;
for (const [index, text] of CORPUS.entries()) {
  const sample = result.samples[index];
  const onlyLlama = (sample.missingKeys ?? []).map((key) => key.split('\u0000'));
  const onlyOnnx = (sample.extraKeys ?? []).map((key) => key.split('\u0000'));
  missing += sample.missing;
  extra += sample.extra;
  if (!sample.missing && !sample.extra) continue;
  console.log(JSON.stringify({
    text: text.slice(0, 45),
    onlyLlama: onlyLlama.map(([value, type]) => `${type}:${value}`),
    onlyOnnx: onlyOnnx.map(([value, type]) => `${type}:${value}`),
  }));
}
console.log(JSON.stringify({ totalMissing: missing, totalExtra: extra }));
