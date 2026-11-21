#!/usr/bin/env bun
/** Measure real turns against staging for the ONNX NER latency figure.
 *
 * Uses the documented staging test-login: reads the secret from the private
 * 0600 file, obtains a Bearer token in memory, never prints either value.
 * Result JSON contains only latency, NER metrics and model ids.
 *
 * Usage: bun scripts/measure-staging-turn.ts
 */
import { readFileSync } from 'node:fs';

const PANEL = 'https://tubot-new-panel-staging.emalteaproductions.workers.dev';
const GATEWAY = 'https://agentcode-gateway-staging.emalteaproductions.workers.dev';
const SECRET_FILE = process.env.PANEL_SECRET_FILE ??
  '/home/saul/Music/tuff/panel-test-secret-staging.txt';
const TEAM = process.env.MEASURE_TEAM ?? 'ci-ner-measure';

// Read by path only; the value stays in memory and is never logged.
const secret = readFileSync(SECRET_FILE, 'utf8').trim();
const login = await fetch(PANEL + '/api/auth/test-login', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ test_secret: secret, team_id: TEAM, scope: 'read write' }),
  signal: AbortSignal.timeout(30_000),
});
if (!login.ok) throw new Error(`test-login -> ${login.status}`);
const token = ((await login.json()) as { access_token?: string }).access_token;
if (!token) throw new Error('test-login returned no access_token');

const api = async (path: string, method: string, body?: unknown) => {
  const response = await fetch(GATEWAY + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token,
      ...(method === 'POST' ? { 'idempotency-key': 'sha256:' +
        crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '') } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(180_000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${path} -> ${response.status} ${JSON.stringify(result).slice(0, 200)}`);
  return result as any;
};

const scripts = await api('/v1/scripts', 'GET');
const script = scripts.scripts.find((item: any) => String(item).endsWith('status.agent')) ??
  scripts.scripts.find((item: any) => String(item).includes('HelloWorld')) ?? scripts.scripts[0];
if (!script) throw new Error('no agent script available on staging');

const created = await api('/v1/sessions', 'POST', {
  agentScript: script, subject: 'ner-measure', channel: 'curl',
});
const prefix = '/v1/sessions/' + created.id;

const messages = [
  'Hello, what can you help me with?',
  'My name is Alice Johnson and I live at 42 Oak Street, Springfield.',
  'Please contact Bob Smith at Acme Corp about the invoice.',
  'I work at Microsoft in Seattle.',
];
const wall: number[] = [];
const ner: number[] = [];
const models = new Set<string>();
for (const text of messages) {
  const started = Date.now();
  const turn = await api(prefix + '/messages', 'POST', { id: crypto.randomUUID(), text });
  wall.push(Date.now() - started);
  if (process.env.MEASURE_DEBUG === '1') {
    const trace = turn.turn?.executionTrace;
    const values = trace?.values ?? [];
    for (const step of trace?.steps ?? []) {
      if (String(step.name ?? '').includes('fast NER')) {
        const output = typeof step.output === 'number' ? values[step.output] : step.output;
        console.error('NER_TRACE', JSON.stringify({ mode: (typeof step.input === 'number' ? values[step.input] : step.input)?.value?.mode,
          models: output?.value?.models, initCount: output?.value?.initCount }));
      }
    }
  }
  for (const metric of turn.turn?.integrationMetrics ?? []) {
    if (metric.operation !== 'TRUST_FAST_NER') continue;
    ner.push(metric.durationMs);
    if (process.env.MEASURE_DEBUG === '1') console.error('NER_METRIC', JSON.stringify(metric));
    for (const model of metric.models ?? []) models.add(model);
  }
}
const p50 = (values: number[]) => values.length
  ? values.slice().sort((a, b) => a - b)[Math.floor((values.length - 1) * 0.5)] : 0;
console.log(JSON.stringify({
  environment: 'staging',
  flags: { onnx: true, compaction: 'skip-masked-history' },
  messages: messages.length,
  wallP50Ms: p50(wall), allWallMs: wall,
  nerP50Ms: p50(ner), allNerMs: ner, nerCalls: ner.length,
  models: [...models],
}, null, 2));
