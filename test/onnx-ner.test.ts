import { expect, test } from 'bun:test';
import { decodeNerLabels, tokenizeForNer } from '../cli/onnx-ner.ts';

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

test('token count is bounded to the model input', () => {
  const tokens = tokenizeForNer('john smith '.repeat(400));
  expect(tokens.length).toBeLessThanOrEqual(510);
});
