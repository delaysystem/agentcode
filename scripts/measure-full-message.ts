#!/usr/bin/env bun
/** Measure a full conversation turn with Llama NER, then with ONNX NER.
 *
 * Usage: NER_MEASURE_OUT=<writable-file> bun scripts/measure-full-message.ts
 * Starts two real web stacks (identical config except the opt-in flag), runs
 * the same messages through both, and records wall time plus the per-turn
 * TRUST_FAST_NER durations from the real integration metrics.
 */
import { strict as assert } from 'node:assert';
import { writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname } from 'node:path';

const project = dirname(import.meta.dir);
const outputPath = process.env.NER_MEASURE_OUT;
if (!outputPath) throw new Error('NER_MEASURE_OUT is required');
// Reuse the default persisted local state: it already carries the shared
// panel/channel tables that a fresh migration-only directory lacks.
const tenant = userInfo().username + ':ner-measure:' + crypto.randomUUID();

const BASE_MESSAGES = [
  'Hello, what can you help me with?',
  'My name is Alice Johnson and I live at 42 Oak Street, Springfield.',
  'Please contact Bob Smith at Acme Corp about the invoice.',
  'I work at Microsoft in Seattle.',
  'What are your opening hours on Sunday?',
];
const MESSAGES = BASE_MESSAGES;

type Child = ReturnType<typeof Bun.spawn>;
let child: Child | undefined;

async function start(onnx: boolean): Promise<string> {
  const args = ['bun', 'run', 'web', '--port', '0', '--inspector-port', '0'];
  if (onnx) args.push('--var', 'TRUST_ONNX_NER:1', '--var', 'TRUST_CONTEXT_COMPACT:skip-masked-history');
  child = Bun.spawn(['setsid', ...args], {
    cwd: project, stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
  });
  const stderr = new Response(child.stderr).text();
  const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
  let logs = '';
  const ready = (async () => {
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new Error('WEB_EXITED: ' + await stderr);
      logs += new TextDecoder().decode(value);
      const match = logs.match(/Ready on (http:\/\/[^\s\u001b]+)/);
      if (match) {
        (async () => { while (!(await reader.read()).done) { /* drain */ } })();
        return match[1];
      }
    }
  })();
  return Promise.race([ready, new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error('WEB_START_TIMEOUT: ' + logs.slice(-400))), 150_000).unref())]);
}

async function stop() {
  if (!child) return;
  try { process.kill(-child.pid!, 'SIGTERM'); } catch { /* already gone */ }
  await child.exited;
  child = undefined;
}

async function api(base: string, path: string, method: string, value?: unknown): Promise<any> {
  const response = await fetch(base + path, {
    method, headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(180_000),
    ...(value === undefined ? {} : { body: JSON.stringify(value) }),
  });
  const body = await response.json().catch(() => ({}));
  assert.equal(response.status, 200, JSON.stringify(body).slice(0, 300));
  return body;
}

const p50 = (values: number[]) => values.length
  ? values.slice().sort((a, b) => a - b)[Math.floor((values.length - 1) * 0.5)] : 0;

async function measure(onnx: boolean) {
  const base = await start(onnx);
  try {
    const sources = await api(base, '/api/sources', 'GET');
    const source = sources.sources.find((candidate: string) => candidate.endsWith('/HelloWorld.agent'));
    assert.ok(source, 'HelloWorld source not found');
    const created = await api(base, '/api/sessions', 'POST', {
      source, tenant, subject: userInfo().username, channel: 'web',
      timeZone: 'UTC', actionMode: 'auto', mockWait: false,
    });
    const prefix = '/api/sessions/' + created.id;
    const wall: number[] = [];
    const nerDurations: number[] = [];
    const models = new Set<string>();
    const traceModes = new Set<string>();
    let traceSample = '';
    for (const [index, text] of MESSAGES.entries()) {
      const started = Date.now();
      const sent = await api(base, prefix + '/messages', 'POST', { id: crypto.randomUUID(), text });
      wall.push(Date.now() - started);
      assert.equal(sent.turn.failure, undefined, JSON.stringify(sent.turn.failure));
      const traceValues = sent.turn.executionTrace?.values ?? [];
      for (const step of sent.turn.executionTrace?.steps ?? []) {
        if (String(step.name ?? '').includes('fast NER')) {
          const traceInput = typeof step.input === 'number' ? traceValues[step.input] : step.input;
          traceModes.add(String(traceInput?.value?.mode ?? traceInput?.mode ?? 'unknown'));
          if (!traceSample) traceSample = JSON.stringify(traceInput).slice(0, 400);
        }
      }
      for (const metric of sent.turn.integrationMetrics ?? []) {
        if (metric.operation !== 'TRUST_FAST_NER') continue;
        nerDurations.push(metric.durationMs);
        for (const model of metric.models ?? []) models.add(model);
      }
      void index;
    }
    return { messages: MESSAGES.length, wallP50Ms: p50(wall), allWallMs: wall,
      nerP50Ms: p50(nerDurations), warmNerP50Ms: p50(nerDurations.slice(1)),
      nerCalls: nerDurations.length, allNerMs: nerDurations,
      models: [...models], traceModes: [...traceModes], traceSample };
  } finally {
    await stop();
  }
}

try {
  const llama = await measure(false);
  const neurobert = await measure(true);
  const result = {
    timestamp: new Date().toISOString(),
    speedup: Number((llama.wallP50Ms / Math.max(1, neurobert.wallP50Ms)).toFixed(2)),
    llama, neurobert,
  };
  await writeFile(outputPath, JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify({ speedup: result.speedup,
    llama: { wallP50Ms: llama.wallP50Ms, nerP50Ms: llama.nerP50Ms, warmNerP50Ms: llama.warmNerP50Ms },
    neurobert: { wallP50Ms: neurobert.wallP50Ms, nerP50Ms: neurobert.nerP50Ms,
      warmNerP50Ms: neurobert.warmNerP50Ms, traceModes: neurobert.traceModes, traceSample: neurobert.traceSample },
    llamaTraceModes: llama.traceModes,
    outputPath }, null, 2));
} finally {
  await stop();
}
