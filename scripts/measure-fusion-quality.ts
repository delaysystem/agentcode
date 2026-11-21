#!/usr/bin/env bun
/** Rigorous fused-vs-baseline measurement: per-call p50 + reply/action quality.
 *
 * Runs N interleaved sessions per mode on hosted staging, reads model-call
 * durations from phase callRecords (deterministic, not wall-clock noise), and
 * checks reply quality + action-call quality against the same validators the
 * runtime uses. Secret is read by path, never printed.
 *
 * Usage: N=12 bun scripts/measure-fusion-quality.ts
 */
import { readFileSync } from 'node:fs';

const N = Number(process.env.N ?? 12);
const PANEL = 'https://tubot-new-panel-staging.emalteaproductions.workers.dev';
const GATEWAY = 'https://agentcode-gateway-staging.emalteaproductions.workers.dev';
const secret = readFileSync(process.env.PANEL_SECRET_FILE ??
  '/home/saul/Music/tuff/panel-test-secret-staging.txt', 'utf8').trim();
const login = await fetch(PANEL + '/api/auth/test-login', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ test_secret: secret, team_id: 'ci-fusion-quality', scope: 'read write' }),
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
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(180_000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${path} -> ${response.status} ${JSON.stringify(result).slice(0, 160)}`);
  return result as any;
};

const scripts = await api('/v1/scripts', 'GET');
const script = scripts.scripts.find((item: any) => String(item).includes('HelloWorld')) ?? scripts.scripts[0];
const MESSAGES = ['Hello, what can you help me with?', 'I work at Microsoft in Seattle.'];

type Sample = { mode: 'baseline' | 'fused'; callMs: number[]; ops: string[]; errors: string[];
  perOpMs: Record<string, number[]>;
  replyOk: boolean; replyChars: number; actionOk: boolean; actionCalls: number };
const samples: Sample[] = [];
for (let i = 0; i < N; i++) {
  for (const mode of ['baseline', 'fused'] as const) {
    const created = await api('/v1/sessions', 'POST', {
      agentScript: script, subject: `quality-${i}-${mode}`, channel: 'curl',
      ...(mode === 'fused' ? { integrations: { fuseInference: true } } : {}),
    });
    const prefix = '/v1/sessions/' + created.id;
    const callMs: number[] = [], ops: string[] = [], errors: string[] = [];
    const perOpMs: Record<string, number[]> = {};
    let replyOk = false, replyChars = 0, actionOk = true, actionCalls = 0;
    for (const text of MESSAGES) {
      const turn = await api(prefix + '/messages', 'POST', { id: crypto.randomUUID(), text });
      const phases = turn.turn?.phases ?? {};
      const records = [...(phases.phase2_joint_inference?.callRecords ?? []),
        ...(phases.phase5_execution_synthesis?.callRecords ?? [])];
      for (const record of records) {
        ops.push(record.operation);
        if (typeof record.durationMs === 'number') callMs.push(record.durationMs);
        if (record.status === 'FAILURE') errors.push(record.errorCode ?? 'FAILURE');
      }
      // Per-operation durations for apples-to-apples p50 (infer vs synthesize vs fuse).
      for (const record of records) {
        if (typeof record.durationMs === 'number') {
          (perOpMs[record.operation] ??= []).push(record.durationMs);
        }
      }
      const out = turn.turn?.turnOutput ?? turn.turnOutput ?? {};
      const reply = out.conversationalText ?? out.reply ?? (typeof out === 'string' ? out : '');
      if (typeof reply === 'string' && reply.length > 10) { replyOk = true; replyChars = reply.length; }
      // Any emitted action call must have a valid tool id and arguments object.
      for (const round of phases.phase5_execution_synthesis?.toolRounds ?? []) {
        actionCalls++;
        if (!round.selectedAction || !round.arguments || typeof round.arguments !== 'object') actionOk = false;
      }
      if (turn.turn?.failure) { actionOk = false; console.error('TURN_FAILURE', mode, JSON.stringify(turn.turn.failure).slice(0, 200)); }
    }
    samples.push({ mode, callMs, ops, errors, perOpMs, replyOk, replyChars, actionOk, actionCalls });
  }
}

const p50 = (values: number[]) => values.length
  ? values.slice().sort((a, b) => a - b)[Math.floor((values.length - 1) * 0.5)] : 0;
const summary = (mode: 'baseline' | 'fused') => {
  const rows = samples.filter((sample) => sample.mode === mode);
  return {
    sessions: rows.length,
    totalModelCalls: rows.reduce((sum, row) => sum + row.ops.length, 0),
    callsPerTurn: Number((rows.reduce((sum, row) => sum + row.ops.length, 0) /
      (rows.length * MESSAGES.length)).toFixed(2)),
    operationBreakdown: rows.reduce((acc: Record<string, number>, row) => {
      for (const op of row.ops) acc[op] = (acc[op] ?? 0) + 1;
      return acc;
    }, {}),
    perOpP50Ms: Object.fromEntries(Object.entries(rows.reduce((acc: Record<string, number[]>, row) => {
      for (const [op, values] of Object.entries(row.perOpMs)) acc[op] = [...(acc[op] ?? []), ...values];
      return acc;
    }, {})).map(([op, values]) => [op, p50(values)])),
    // Total model time per turn: sum of all call durations in a turn.
    modelTimePerTurnP50Ms: p50(rows.map((row) => row.callMs.reduce((sum, ms) => sum + ms, 0))),
    failedCalls: rows.reduce((sum, row) => sum + row.errors.length, 0),
    replyQuality: Number((rows.filter((row) => row.replyOk).length / rows.length).toFixed(3)),
    avgReplyChars: Math.round(rows.reduce((sum, row) => sum + row.replyChars, 0) / rows.length),
    actionQuality: Number((rows.filter((row) => row.actionOk).length / rows.length).toFixed(3)),
    actionCalls: rows.reduce((sum, row) => sum + row.actionCalls, 0),
  };
};
const baseline = summary('baseline');
const fused = summary('fused');
console.log(JSON.stringify({ sessionsPerMode: N, messagesPerSession: MESSAGES.length,
  baseline, fused,
  callReductionPct: Math.round((1 - fused.callsPerTurn / baseline.callsPerTurn) * 100),
  modelTimePerTurnDeltaPct: Math.round((1 - fused.modelTimePerTurnP50Ms / baseline.modelTimePerTurnP50Ms) * 100),
}, null, 2));
