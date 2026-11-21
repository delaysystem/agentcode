#!/usr/bin/env bun
/** Adversarial harness for the dev-only ONNX NER prototype.
 *
 * Usage: NER_HARNESS_URL=http://127.0.0.1:<port> bun scripts/harness-onnx-ner.ts
 * Calls a minimal Worker exposing POST / -> {spans, needsModel}, unions the
 * deterministic/local layers exactly as the trust path does, and asserts that
 * the documented known issues have not grown into new regressions.
 */
const url = process.env.NER_HARNESS_URL;
if (!url) throw new Error('NER_HARNESS_URL is required');

type Span = { text: string; type: string; start: number; end: number };
const CASES: { text: string; expect: { text: string; type?: string }[] }[] = [
  { text: 'My name is Alice Johnson and I live at 42 Oak Street, Springfield.',
    expect: [{ text: 'Alice Johnson', type: 'PERSON' }, { text: '42 Oak Street', type: 'ADDRESS' },
      { text: 'Springfield', type: 'ADDRESS' }] },
  { text: 'my name is alice johnson and i live at 42 oak street, springfield.',
    expect: [{ text: 'alice johnson', type: 'PERSON' }, { text: '42 oak street', type: 'ADDRESS' }] },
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
  { text: 'Hello, my name is María José García.',
    expect: [{ text: 'María José García', type: 'PERSON' }] },
  { text: 'Call Dr. Jane Roe at 5 pm about the invoice.',
    expect: [{ text: 'Jane Roe', type: 'PERSON' }] },
  { text: 'Ship to 77 Sunset Blvd, Los Angeles to Anna Lee.',
    expect: [{ text: 'Anna Lee', type: 'PERSON' }, { text: '77 Sunset Blvd', type: 'ADDRESS' },
      { text: 'Los Angeles', type: 'ADDRESS' }] },
  { text: 'the quarterly report from north wind trading ltd',
    expect: [{ text: 'north wind trading ltd', type: 'ORG' }] },
];

/** Documented current defects. Each entry is (text fragment, expected type, observed type). */
const KNOWN_ISSUES = [
  { fragment: 'voice', expected: null, observed: 'PERSON', note: 'invoice subword false positive' },
  { fragment: 'voice', expected: null, observed: 'ADDRESS', note: 'invoice subword false positive' },
  { fragment: 'Anna Lee', expected: 'PERSON', observed: 'ADDRESS', note: 'person/address type inversion' },
];

/** Origin: this corpus is fully covered by the shipped model; allow zero new defects. */
const MAX_UNEXPECTED_EXTRAS = 0;
/** Origin: all entities above are currently found; allow no regressions. */
const MIN_RECALL = 1;

const { fastStreetNet, fastDobNet, mergeFastNerSpans } = await import('../cli/integrations.ts');
const { localSemanticNer } = await import('../cli/local-ner.ts');

let hits = 0;
let expectedCount = 0;
let unexpectedExtras = 0;
let knownIssueHits = 0;
let typeErrors = 0;
const details: Record<string, unknown>[] = [];
const unexpected: { text: string; type: string }[] = [];

for (const entry of CASES) {
  const response = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: entry.text }), signal: AbortSignal.timeout(600_000),
  });
  if (!response.ok) throw new Error(`harness endpoint -> ${response.status}`);
  const result = await response.json() as { spans: Span[]; needsModel: boolean };
  const nets = [...fastStreetNet(entry.text), ...fastDobNet(entry.text)];
  const spans = mergeFastNerSpans([...nets, ...localSemanticNer(entry.text, nets).spans], result.spans, entry.text);

  for (const want of entry.expect) {
    expectedCount++;
    const found = spans.find((span) => span.text.toLowerCase().includes(want.text.toLowerCase()));
    if (found) {
      hits++;
      if (want.type && found.type !== want.type) {
        const documented = KNOWN_ISSUES.some((issue) => issue.fragment === want.text &&
          issue.expected === want.type && issue.observed === found.type);
        if (documented) knownIssueHits++;
        else typeErrors++;
      }
    }
  }
  for (const span of spans) {
    if (entry.expect.some((want) => span.text.toLowerCase().includes(want.text.toLowerCase()))) continue;
    const documented = KNOWN_ISSUES.some((issue) => span.text.toLowerCase().includes(issue.fragment.toLowerCase()) &&
      issue.expected === null && issue.observed === span.type);
    if (documented) knownIssueHits++;
    else { unexpectedExtras++; unexpected.push({ text: span.text, type: span.type }); }
  }
  details.push({ chars: entry.text.length, spans: spans.length, needsModel: result.needsModel });
}

const recall = hits / expectedCount;
const passed = recall >= MIN_RECALL && unexpectedExtras <= MAX_UNEXPECTED_EXTRAS && typeErrors === 0;
console.log(JSON.stringify({ passed, recall, unexpectedExtras, unexpected, knownIssueHits, typeErrors, cases: CASES.length, details }, null, 2));
process.exit(passed ? 0 : 1);
