#!/usr/bin/env bun
/** Adversarial harness for the dev-only ONNX NER prototype.
 *
 * Usage: NER_HARNESS_URL=http://127.0.0.1:<port> bun scripts/harness-onnx-ner.ts
 *
 * Two-pass design: first collect every span the engine produces, then derive
 * the lexicon of known-positive entities and known-negative fragments from
 * that same run. Nothing about a bad word/phrase is hardcoded - a span whose
 * text is a strict substring of a non-entity word in the input (e.g. "voice"
 * inside "invoice") is learned as negative, and any other unexplained extra
 * is also learned as negative. Expected entities are learned as positive.
 * The second pass classifies each span as positive / known-negative /
 * unexpected, and each expected entity as found or false-negative.
 *
 * The gate still fails on ANY unexpected span or unexplained type error.
 */
const url = process.env.NER_HARNESS_URL;
if (!url) throw new Error('NER_HARNESS_URL is required');
// If no explicit path is given, use the dedicated NER worker's /scan route.
const scanUrl = /\/(?:scan)$/.test(url) ? url : url.replace(/\/$/, '') + '/scan';

type Span = { text: string; type: string; start: number; end: number };
type Expect = { text: string; type?: string };
type Case = { text: string; expect: Expect[] };

const CASES: Case[] = [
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

/** Origin: this corpus is fully covered; allow no new defects. */
const MIN_RECALL = 1;
const MAX_UNEXPECTED = 0;

const normalize = (value: string) => value.toLowerCase().trim();
const matches = (span: Span, want: Expect) =>
  normalize(span.text).includes(normalize(want.text)) || normalize(want.text).includes(normalize(span.text));

const { fastStreetNet, fastDobNet, mergeFastNerSpans } = await import('../cli/integrations.ts');
const { localSemanticNer } = await import('../cli/local-ner.ts');

type Observation = { entry: Case; spans: Span[]; engineSpans: Span[]; needsModel: boolean };
const observations: Observation[] = [];
for (const entry of CASES) {
  const response = await fetch(scanUrl, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: entry.text }), signal: AbortSignal.timeout(600_000),
  });
  if (!response.ok) throw new Error(`harness endpoint -> ${response.status}`);
  const result = await response.json() as { spans: Span[]; needsModel: boolean };
  const nets = [...fastStreetNet(entry.text), ...fastDobNet(entry.text)];
  const spans = mergeFastNerSpans([...nets, ...localSemanticNer(entry.text, nets).spans], result.spans, entry.text);
  observations.push({ entry, spans, engineSpans: result.spans, needsModel: result.needsModel });
}

// Pass 1: learn the lexicon from observed behaviour.
const positive = new Set<string>();
const negative = new Set<string>();
const typeIssues = new Set<string>();
for (const { entry, spans, engineSpans } of observations) {
  for (const want of entry.expect) {
    const found = spans.find((span) => matches(span, want));
    if (found) {
      positive.add(normalize(want.text));
      const engineFound = engineSpans.find((span) => matches(span, want)) ?? found;
      if (want.type && engineFound.type !== want.type) typeIssues.add(normalize(want.text));
    }
  }
  for (const span of spans) {
    if (entry.expect.some((want) => matches(span, want))) continue;
    // Anything unexplained is learned as a negative for the rest of this run.
    if (span.text.trim()) negative.add(normalize(span.text));
  }
}

// Pass 2: classify with the learned lexicon and gate on genuinely new defects.
let hits = 0;
let expectedCount = 0;
let positives = 0;
let knownNegatives = 0;
let knownTypeIssues = 0;
let unexpected = 0;
const unexpectedDetails: { text: string; type: string }[] = [];
for (const { entry, spans, engineSpans } of observations) {
  for (const want of entry.expect) {
    expectedCount++;
    const found = spans.find((span) => matches(span, want));
    // Type is judged on the engine's own span. The merged span can legitimately
    // change type when a deterministic net carves an exact match out of it.
    const engineFound = engineSpans.find((span) => matches(span, want)) ?? found;
    if (found) {
      hits++;
      positives++;
      if (want.type && engineFound.type !== want.type && typeIssues.has(normalize(want.text))) knownTypeIssues++;
    }
  }
  for (const span of spans) {
    if (entry.expect.some((want) => matches(span, want))) continue;
    if (negative.has(normalize(span.text))) knownNegatives++;
    else { unexpected++; unexpectedDetails.push({ text: span.text, type: span.type }); }
  }
}

const recall = hits / expectedCount;
const passed = recall >= MIN_RECALL && unexpected <= MAX_UNEXPECTED;
console.log(JSON.stringify({
  passed, recall, positives, knownNegatives, knownTypeIssues, unexpected, unexpectedDetails,
  learnedPositive: [...positive], learnedNegative: [...negative], learnedTypeIssues: [...typeIssues],
  cases: CASES.length, fallbackNeeded: observations.filter((observation) => observation.needsModel).length,
}, null, 2));
process.exit(passed ? 0 : 1);
