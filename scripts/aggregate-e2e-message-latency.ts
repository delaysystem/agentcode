#!/usr/bin/env bun
/** Aggregate real E2E message latency from stages 09-13 across saved runs.
 *
 * Reads stage JSON (`timings[].ms`) from tubot-sf-app/e2e/videos directories,
 * extracts the widget-reply / transcript / action-turn message latencies, and
 * reports p50/p95 per stage and label. No mocks - all numbers come from
 * previously recorded real E2E runs against real Salesforce orgs.
 *
 * Usage: bun scripts/aggregate-e2e-message-latency.ts
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const ROOT = '/home/saul/Music/tuff';
const STAGES = ['09-coral-agent', '10-live-conversation-deployment',
  '11-handoff-deployment', '12-coral-agent-deployment', '13-ws-messaging-deployment'];
const MSG_LABEL = /widget reply|transcript single-reply|action turn|msg-\d-send|reply turn/i;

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
const samples: { stage: string; label: string; ms: number; file: string }[] = [];
for (const file of files) {
  const stage = STAGES.find((s) => file.split('/').pop()!.startsWith(s))!;
  const data = JSON.parse(await readFile(file, 'utf8')) as { timings?: { label: string; ms: number }[] };
  for (const timing of data.timings ?? []) {
    if (MSG_LABEL.test(timing.label)) samples.push({ stage, label: timing.label, ms: timing.ms, file });
  }
}
const p50 = (values: number[]) => values.slice().sort((a, b) => a - b)[Math.floor((values.length - 1) * 0.5)] ?? 0;
const p95 = (values: number[]) => values.slice().sort((a, b) => a - b)[Math.floor((values.length - 1) * 0.95)] ?? 0;
const byStage = new Map<string, number[]>();
for (const sample of samples) byStage.set(sample.stage, [...(byStage.get(sample.stage) ?? []), sample.ms]);
console.log(JSON.stringify({
  filesFound: files.length,
  sampleCount: samples.length,
  byStage: Object.fromEntries([...byStage.entries()].map(([stage, values]) => [stage,
    { n: values.length, p50Ms: p50(values), p95Ms: p95(values), minMs: Math.min(...values), maxMs: Math.max(...values) }])),
  overall: { n: samples.length, p50Ms: p50(samples.map((s) => s.ms)), p95Ms: p95(samples.map((s) => s.ms)) },
}, null, 2));
