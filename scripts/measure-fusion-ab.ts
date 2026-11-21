#!/usr/bin/env bun
/** Measure fused-inference (1 model call) vs baseline (2 calls) on hosted turns.
 *
 * Fused inference is safety-preserving: the drafted reply runs the same
 * validators as the legacy synthesize path and falls back on context change
 * or validation failure (cli/runtime.ts:1108-1128). This script only toggles
 * that existing flag - no model/prompt changes. Reads secret by path, never
 * prints it or the token.
 *
 * Usage: bun scripts/measure-fusion-ab.ts
 */
import { readFileSync } from 'node:fs';

const PANEL = 'https://tubot-new-panel-staging.emalteaproductions.workers.dev';
const GATEWAY = 'https://agentcode-gateway-staging.emalteaproductions.workers.dev';
const secret = readFileSync(process.env.PANEL_SECRET_FILE ??
  '/home/saul/Music/tuff/panel-test-secret-staging.txt', 'utf8').trim();
const login = await fetch(PANEL + '/api/auth/test-login', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ test_secret: secret, team_id: 'ci-fusion-ab', scope: 'read write' }),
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
const script = scripts.scripts.find((item: any) => String(item).includes('HelloWorld')) ?? scripts.scripts[0];
const MESSAGES = [
  'Hello, what can you help me with?',
  'My name is Alice Johnson and I live at 42 Oak Street, Springfield.',
  'Please contact Bob Smith at Acme Corp about the invoice.',
];

async function measure(fuse: boolean) {
  const created = await api('/v1/sessions', 'POST', {
    agentScript: script, subject: 'fusion-ab', channel: 'curl',
    ...(fuse ? { integrations: { fuseInference: true } } : {}),
  });
  const prefix = '/v1/sessions/' + created.id;
  const walls: number[] = [];
  const calls = new Map<string, number>();
  const fusedSubstituted: string[] = [];
  for (const text of MESSAGES) {
    const started = Date.now();
    const turn = await api(prefix + '/messages', 'POST', { id: crypto.randomUUID(), text });
    walls.push(Date.now() - started);
    const trace = turn.turn?.executionTrace;
    const values = trace?.values ?? [];
    for (const step of trace?.steps ?? []) {
      if (String(step.name ?? '').includes('Fused reply substituted') ||
          String(step.name ?? '').includes('Fuse fallback')) {
        fusedSubstituted.push(String(step.name));
      }
    }
    for (const [model, info] of Object.entries(turn.turn?.aiUsage?.byModel ?? {})) {
      calls.set(model, (calls.get(model) ?? 0) + (info as any).calls);
    }
    if (process.env.MEASURE_DEBUG === '1') {
      const records = [...(turn.turn?.phases?.phase2_joint_inference?.callRecords ?? []),
        ...(turn.turn?.phases?.phase5_execution_synthesis?.callRecords ?? [])];
      console.error('CALL_RECORDS', JSON.stringify(records.map((r: any) => ({
        op: r.operation, status: r.status, error: r.errorCode, ms: r.durationMs }))));
    }
  }
  const p50 = walls.slice().sort((a, b) => a - b)[Math.floor((walls.length - 1) * 0.5)];
  return { fuse, wallP50Ms: p50, allWallMs: walls, modelCalls: Object.fromEntries(calls),
    fuseDecisions: fusedSubstituted };
}

const baseline = await measure(false);
const fused = await measure(true);
console.log(JSON.stringify({ baseline, fused,
  improvementPct: Math.round((1 - fused.wallP50Ms / baseline.wallP50Ms) * 100) }, null, 2));
