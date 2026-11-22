#!/usr/bin/env bun
/** Measure real staging turns for the delayed-hedge experiment.
 *
 * Reuses one session so turn 1 is a first turn and later turns are pinned
 * follow-ups. Reports wall time, per-call model timings, ladder rungs (which
 * provider won) and synthesis validator rejections (the driver of the repair
 * call). Reads the staging test secret by path only - never logs it.
 *
 * Usage: bun scripts/measure-hedge-ab.ts [message-count]
 */
import { readFileSync } from 'node:fs';

const PANEL = 'https://tubot-new-panel-staging.emalteaproductions.workers.dev';
const GATEWAY = 'https://agentcode-gateway-staging.emalteaproductions.workers.dev';
const SECRET_FILE = process.env.PANEL_SECRET_FILE ??
  '/home/saul/Music/tuff/panel-test-secret-staging.txt';
const TEAM = process.env.MEASURE_TEAM ?? 'ci-hedge-measure';
const COUNT = Number(process.argv[2] ?? 8);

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
const script = scripts.scripts.find((item: any) => String(item).endsWith('status.agent')) ?? scripts.scripts[0];
if (!script) throw new Error('no agent script available on staging');
const created = await api('/v1/sessions', 'POST', { agentScript: script, subject: 'hedge-measure', channel: 'curl' });
const prefix = '/v1/sessions/' + created.id;

// A mix of short factual follow-ups and a grounded action request. Pinned
// follow-ups are the target: session setup and verify are already skipped.
const messages = [
  'Hello, what can you help me with?',
  'My name is Alice Johnson and I live at 42 Oak Street, Springfield.',
  'What is my name?',
  'Please check the weather for Springfield tomorrow.',
  'Can you summarize that for me?',
  'Thanks, what is my address?',
  'Please repeat the forecast in one sentence.',
  'What did I ask first?',
];
type Row = {
  turn: number; wallMs: number; modelMs: number; calls: string[];
  rungs: string[]; rejections: string[]; failure: string | null;
};
const rows: Row[] = [];
for (let i = 0; i < COUNT; i++) {
  const text = messages[i % messages.length];
  const started = Date.now();
  const turn = await api(prefix + '/messages', 'POST', { id: crypto.randomUUID(), text });
  const wallMs = Date.now() - started;
  const t = turn.turn ?? {};
  const calls: any[] = Array.isArray(t.modelCalls) ? t.modelCalls : [];
  const decisions: any[] = t.phases?.phase5_execution_synthesis?.synthesisDecisions ?? [];
  rows.push({
    turn: i + 1, wallMs,
    modelMs: calls.reduce((n, c) => n + (typeof c.durationMs === 'number' ? c.durationMs : 0), 0),
    calls: calls.map((c) => `${c.operation}:${Math.round(c.durationMs ?? 0)}${c.status === 'FAILURE' ? '!' : ''}@${c.provider ?? '?'}`),
    rungs: (t.ladderAttempts ?? []).map((a: any) => `${a.rung}:${a.provider}:${a.ok ? 'ok' : 'fail:' + String(a.errorCode ?? 'ERROR').slice(0, 40)}${a.hedge ? ':HEDGE' : ''}${a.skipReason ? ':' + a.skipReason : ''}`),
    rejections: decisions.filter((d) => d.kind === 'rejected').map((d) => String(d.rejectionCode ?? '')),
    failure: t.failure ?? null,
  });
}
const pct = (values: number[], p: number) => {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) * p)] ?? 0;
};
const modelCalls = rows.map((r) => r.modelMs);
console.log(JSON.stringify({
  environment: 'staging', turns: rows.length,
  wallP50Ms: pct(rows.map((r) => r.wallMs), 0.5),
  wallP95Ms: pct(rows.map((r) => r.wallMs), 0.95),
  modelP50Ms: pct(modelCalls, 0.5),
  modelP95Ms: pct(modelCalls, 0.95),
  primaryOk: rows.filter((r) => r.rungs[0]?.startsWith('primary:') && r.rungs[0]?.endsWith(':ok')).length,
  failures: rows.filter((r) => r.failure).length,
  hedgeWins: rows.filter((r) => r.rungs.some((s) => s.includes(':HEDGE'))).length,
  rejections: [...new Set(rows.flatMap((r) => r.rejections))],
  rows,
}, null, 2));
