#!/usr/bin/env bun
/** Aggregate real `agent_turn_spans` logs captured from live Workers tails.
 *
 * Parses the JSON line embedded in each saved tail record and reports p50/p95
 * per phase (model, session, verify, SF invoke, trust), split by provider.
 * No mocks - every number comes from a real agent turn on a deployed worker.
 *
 * Usage: bun scripts/aggregate-agent-turn-spans.ts
 */
import { readFile } from 'node:fs/promises';

const ROOT = '/home/saul/Music/tuff';
const FILES = [
  '.scratch/agent-tail.log', '.scratch/agent-tail2.log', '.scratch/agent-tail3.log',
  '.scratch/agent-tail4.log', '.scratch/agent-tail5.log',
  'agentcode/.scratch/tail-agent.jsonl', 'agentcode/.scratch/tail-stage10.jsonl',
];
const KEYS = ['agentMs', 'turnMs', 'modelMs', 'batchMs', 'sessMs', 'verifyMs',
  'createMs', 'runMs', 'idemMs', 'invokeMs', 'sfOrgMs', 'sfLookupMs',
  'sfDescribeMs', 'sfInvokeMs', 'layaMs', 'trustMs'] as const;

type Span = Record<(typeof KEYS)[number], number | null> & {
  provider: string | null; model: string | null; calls: string | null;
};

const spans: Span[] = [];
for (const rel of FILES) {
  let text: string;
  try { text = await readFile(`${ROOT}/${rel}`, 'utf8'); } catch { continue; }
  // Spans appear as an escaped JSON string literal inside tail records
  // (`"{\"event\":\"agent_turn_spans\",...}"`). Unescape the quotes first,
  // then extract every flat {...} object containing the marker.
  const unescaped = text.replace(/\\"/g, '"');
  const re = /\{[^{}]*"event":"agent_turn_spans"[^{}]*\}/g;
  for (const match of unescaped.match(re) ?? []) {
    try {
      const s = JSON.parse(match) as Record<string, unknown>;
      const row = { provider: s.provider ?? null, model: s.model ?? null, calls: String(s.calls ?? '') } as Span;
      for (const k of KEYS) row[k] = typeof s[k] === 'number' ? (s[k] as number) : null;
      spans.push(row);
    } catch { /* skip malformed */ }
  }
}

const pct = (values: number[], p: number) => {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) * p)] ?? 0;
};
const stat = (values: number[]) => ({ n: values.length, p50Ms: pct(values, 0.5), p95Ms: pct(values, 0.95) });

const byProvider = new Map<string, Span[]>();
for (const s of spans) {
  const key = `${s.provider ?? '?'}${s.model ? ` / ${s.model}` : ''}`;
  byProvider.set(key, [...(byProvider.get(key) ?? []), s]);
}

const summary = (group: Span[]) => Object.fromEntries(
  KEYS.filter((k) => group.some((s) => typeof s[k] === 'number'))
    .map((k) => [k, stat(group.map((s) => s[k] as number))]),
);

console.log(JSON.stringify({
  totalSpans: spans.length,
  byProvider: Object.fromEntries([...byProvider.entries()].map(([key, group]) => [key, {
    turns: group.length, ...summary(group),
  }])),
}, null, 2));
