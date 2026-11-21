#!/usr/bin/env bun
/** Break down a real staging turn's latency by phase, using the execution trace.
 *
 * Reads the private staging secret by path (never printed), gets a Bearer token
 * in memory, drives one real turn and prints a phase-duration table. No secrets
 * or session content are logged - only durations and step names.
 */
import { readFileSync } from 'node:fs';

const PANEL = 'https://tubot-new-panel-staging.emalteaproductions.workers.dev';
const GATEWAY = 'https://agentcode-gateway-staging.emalteaproductions.workers.dev';
const SECRET_FILE = process.env.PANEL_SECRET_FILE ?? '/home/saul/Music/tuff/panel-test-secret-staging.txt';
const secret = readFileSync(SECRET_FILE, 'utf8').trim();
const login = await fetch(PANEL + '/api/auth/test-login', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ test_secret: secret, team_id: 'ci-latency-breakdown', scope: 'read write' }),
  signal: AbortSignal.timeout(30_000),
});
if (!login.ok) throw new Error(`test-login -> ${login.status}`);
const token = ((await login.json()) as { access_token?: string }).access_token;
if (!token) throw new Error('no token');

const api = async (path: string, method: string, body?: unknown) => {
  const response = await fetch(GATEWAY + path, {
    method, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token,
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
const script = scripts.scripts.find((item: any) => String(item).includes('HelloWorld')) ??
  scripts.scripts.find((item: any) => String(item).endsWith('status.agent')) ?? scripts.scripts[0];
const created = await api('/v1/sessions', 'POST', {
  agentScript: script, subject: 'latency-breakdown', channel: 'curl',
});
const prefix = '/v1/sessions/' + created.id;
const started = Date.now();
const turn = await api(prefix + '/messages', 'POST', {
  id: crypto.randomUUID(), text: 'My name is Alice Johnson and I live at 42 Oak Street, Springfield.',
});
const wall = Date.now() - started;

const trace = turn.turn?.executionTrace;
const steps = (trace?.steps ?? []).map((step: any) => ({
  name: step.name, durationMs: step.durationMs, depth: step.depth,
  start: step.startOffsetMs, kind: step.kind,
}));
const metrics = (turn.turn?.integrationMetrics ?? []).map((m: any) => ({
  operation: m.operation, lane: m.lane, durationMs: m.durationMs, status: m.status,
}));
const byOperation = new Map<string, number>();
for (const metric of metrics) {
  byOperation.set(metric.operation, (byOperation.get(metric.operation) ?? 0) + metric.durationMs);
}
console.log(JSON.stringify({
  wallMs: wall,
  totalTraceMs: trace?.durationMs,
  topLevelSteps: steps.filter((step: any) => step.depth === 0),
  allSteps: steps.sort((a: any, b: any) => b.durationMs - a.durationMs).slice(0, 20),
  integrationTotalsMs: Object.fromEntries([...byOperation.entries()].sort((a, b) => b[1] - a[1])),
  modelCalls: turn.turn?.aiUsage?.byModel ?? turn.turn?.modelCalls?.length ?? null,
}, null, 2));
