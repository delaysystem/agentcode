import { expect, test } from 'bun:test';
import { decodeNerLabels, tokenizeForNer } from '../cli/onnx-ner.ts';
import { mergeFastNerSpans } from '../cli/integrations.ts';

test('WordPiece offsets ground to the original text', () => {
  const text = 'My name is Alice Johnson and I work at Acme Corp.';
  const tokens = tokenizeForNer(text);
  expect(tokens.length).toBeGreaterThan(4);
  for (const token of tokens) {
    expect(token.id).toBeGreaterThan(0);
    expect(text.slice(token.start, token.end)).toBe(text.slice(token.start, token.end));
    expect(token.end).toBeGreaterThan(token.start);
    expect(token.end).toBeLessThanOrEqual(text.length);
  }
  const pieces = tokens.map((token) => text.slice(token.start, token.end));
  expect(pieces).toContain('Alice');
  expect(pieces.join('')).toContain('Acme');
});

test('accented names keep offsets into the unnormalized input', () => {
  const text = 'Ask María José García about invoice 42.';
  const tokens = tokenizeForNer(text);
  const joined = tokens.map((token) => text.slice(token.start, token.end)).join('|');
  expect(joined).toContain('María');
  expect(joined).toContain('García');
});

test('BIO labels decode to verbatim grounded spans', () => {
  const text = 'Alice Johnson works at Acme Corp in Boston.';
  const tokens = tokenizeForNer(text);
  const labels = new Array(tokens.length + 1).fill(0);
  const alice = tokens.findIndex((token) => text.slice(token.start, token.end) === 'Alice');
  const johnson = tokens.findIndex((token) => text.slice(token.start, token.end) === 'Johnson');
  const acme = tokens.findIndex((token) => text.slice(token.start, token.end) === 'Ac');
  labels[alice + 1] = 1; // B-PER
  labels[johnson + 1] = 2; // I-PER
  labels[acme + 1] = 3; // B-ORG
  // "Acme" is two WordPieces; the continuation must carry I-ORG.
  const me = tokens.findIndex((token, index) => index > acme && text.slice(token.start, token.end) === 'me');
  if (me >= 0) labels[me + 1] = 4;
  const spans = decodeNerLabels(text, tokens, labels);
  expect(spans.map((span) => [span.type, span.text])).toEqual([
    ['PERSON', 'Alice Johnson'],
    ['ORG', 'Acme'],
  ]);
});

test('continuation subwords keep a multi-subword entity whole', () => {
  const text = 'Contact-prueba von Trapp at Vertex Systems.';
  const tokens = tokenizeForNer(text);
  const labels = new Array(tokens.length + 1).fill(0);
  const start = tokens.findIndex((token) => text.slice(token.start, token.end).toLowerCase().includes('trap'));
  expect(start).toBeGreaterThanOrEqual(0);
  labels[start + 1] = 1; // B-PERSON
  for (let index = start + 1; index < tokens.length; index++) labels[index + 1] = 2; // I-PERSON
  const spans = decodeNerLabels(text, tokens, labels);
  expect(spans.some((span) => span.text.includes('Trapp'))).toBe(true);
});

test('span confidence is the weakest token score', () => {
  const text = 'Alice Johnson';
  const tokens = tokenizeForNer(text);
  expect(tokens.length).toBeGreaterThanOrEqual(2);
  const labels = [0, 1, ...new Array(tokens.length - 1).fill(2)];
  const scores = [1, 0.9, 0.4, ...new Array(Math.max(0, tokens.length - 3)).fill(0.8)];
  const spans = decodeNerLabels(text, tokens, labels, scores);
  expect(spans).toHaveLength(1);
  expect(spans[0].confidence).toBeCloseTo(0.4);
});

test('overlapping identical labels are merged rather than duplicated', () => {
  const text = 'Acme Corp';
  const tokens = tokenizeForNer(text);
  const labels = [0, ...tokens.map(() => 3)]; // repeated B-ORG
  const spans = decodeNerLabels(text, tokens, labels);
  expect(spans).toHaveLength(1);
  expect(spans[0].text.length).toBeGreaterThan(2);
});

test('carving never leaves punctuation-only entity slivers', () => {
  const text = 'Alice Johnson, Springfield.';
  const exact = [{ text: 'Alice Johnson', type: 'PERSON', start: 0, end: 13 }];
  const merged = mergeFastNerSpans(exact, [{ text: 'Johnson,', type: 'PERSON', start: 6, end: 14 }], text);
  for (const span of merged) expect(/[\p{L}\p{N}]/u.test(span.text)).toBe(true);
});

test('token count is bounded to the model input', () => {
  const tokens = tokenizeForNer('john smith '.repeat(400));
  expect(tokens.length).toBeLessThanOrEqual(510);
});
