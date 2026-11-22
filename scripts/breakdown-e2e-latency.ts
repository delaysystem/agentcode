#!/usr/bin/env bun
/** Break down E2E message latency by timing label across stages 09-13.
 *
 * Reads saved stage JSON `timings[].ms`, groups by label, and reports n/p50/p95
 * so the dominant phases of the ~35 s widget message path are visible.
 * Real historical E2E runs - no mocks.
 *
 * Usage: bun scripts/breakdown-e2e-latency.ts
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const ROOT = '/home/saul/Music/tuff';
const STAGES = ['09-coral-agent', '10-live-conversation-deployment',
  '11-handoff-deployment', '12-coral-agent-deployment', '13-ws-messaging-deployment'];
const MSG_LABEL = /widget reply|transcript single-reply|action turn|msg-\d-send|reply turn|bubble/i;

async function walk(dir: string, out: string[]): Promise<void> {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await walk(path, out);
    else if (STAGES.some((stage) => entry.name.startsWith(stage)) && entry.name.endsWith('.json')) out.push(path);
  }
}
const files: string[] = [];
await walk(ROOT, files);

const samples: { stage: string; label: string; ms: number }[] = [];
const allTimings: { stage: string; label: string; ms: number }[] = [];
for (const file of files) {
  const stage = STAGES.find((s) => file.split('/').pop()!.startsWith(s))!;
  const data = JSON.parse(await readFile(file, 'utf8')) as { timings?: { label: string; ms: number }[] };
  for (const timing of data.timings ?? []) {
    const row = { stage, label: timing.label, ms: timing.ms };
    allTimings.push(row);
    if (MSG_LABEL.test(timing.label)) samples.push(row);
  }
}

const p50 = (values: number[]) => values.slice().sort((a, b) => a - b)[Math.floor((values.length - 1) * 0.5)] ?? 0;
const p95 = (values: number[]) => values.slice().sort((a, b) => a - b)[Math.floor((values.length - 1) * 0.95)] ?? 0;
const summarize = (rows: { label: string; ms: number }[]) => {
  const groups = new Map<string, number[]>();
  for (const row of rows) groups.set(row.label, [...(groups.get(row.label) ?? []), row.ms]);
  return [...groups.entries()].map(([label, values]) => ({
    label, n: values.length, p50Ms: p50(values), p95Ms: p95(values),
    minMs: Math.min(...values), maxMs: Math.max(...values),
  })).sort((a, b) => b.p50Ms - a.p50Ms);
};

// Normalize topic-specific labels into semantic phases.
const phase = (label: string): string => {
  if (/widget bubble|bubble turn/i.test(label)) return 'widget bubble wait';
  if (/widget reply|transcript single-reply/i.test(label)) return 'agent reply (end-to-end)';
  if (/widget turn|action turn/i.test(label)) return 'action turn (incl. SF call)';
  if (/msg-\d-send/i.test(label)) return 'message send';
  if (/agent outbox submitted/i.test(label)) return 'agent outbox submitted';
  if (/agent notification delivered/i.test(label)) return 'agent notification delivered';
  if (/superseded echo|bind wait/i.test(label)) return 'echo / bind wait';
  return 'other: ' + label.replace(/[A-Za-z]+_\d+[A-Za-z0-9]+/g, '<id>').slice(0, 40);
};
const phases = new Map<string, number[]>();
for (const row of allTimings) {
  const key = phase(row.label);
  phases.set(key, [...(phases.get(key) ?? []), row.ms]);
}
const phaseBreakdown = [...phases.entries()].map(([name, values]) => ({
  name, n: values.length, p50Ms: p50(values), p95Ms: p95(values),
})).sort((a, b) => b.p50Ms - a.p50Ms);

console.log(JSON.stringify({
  files: files.length,
  phaseBreakdown,
  messageLatencyByLabel: summarize(samples).slice(0, 12),
}, null, 2));
