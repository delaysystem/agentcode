#!/usr/bin/env bun
/** Audit the exact bytes/fields sent in each model call of a real turn.
 *
 * Reads secret by path, never prints it or the token. Output contains field
 * sizes and counts only - no content - so it is safe to keep as evidence.
 */
import { readFileSync } from 'node:fs';

const PANEL = 'https://tubot-new-panel-staging.emalteaproductions.workers.dev';
const GATEWAY = 'https://agentcode-gateway-staging.emalteaproductions.workers.dev';
const secret = readFileSync(process.env.PANEL_SECRET_FILE ??
  '/home/saul/Music/tuff/panel-test-secret-staging.txt', 'utf8').trim();
const login = await fetch(PANEL + '/api/auth/test-login', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ test_secret: secret, team_id: 'ci-request-audit', scope: 'read write' }),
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
const created = await api('/v1/sessions', 'POST', { agentScript: script, subject: 'audit', channel: 'curl' });
const turn = await api('/v1/sessions/' + created.id + '/messages', 'POST', {
  id: crypto.randomUUID(), text: 'My name is Alice Johnson and I live at 42 Oak Street, Springfield.',
});

const records = turn.turn?.phases?.phase2_joint_inference?.callRecords ?? [];
const synthesis = turn.turn?.phases?.phase5_execution_synthesis?.callRecords ?? [];
const shape = (record: any) => {
  const request = record.request ?? {};
  const fields = Object.fromEntries(Object.entries(request).map(([key, value]) => {
    const bytes = JSON.stringify(value)?.length ?? 0;
    const count = Array.isArray(value) ? value.length : (value && typeof value === 'object' ? Object.keys(value).length : undefined);
    return [key, { bytes, ...(count !== undefined ? { count } : {}) }];
  }));
  const total = JSON.stringify(request)?.length ?? 0;
  return { operation: record.operation, model: record.model, status: record.status,
    durationMs: record.durationMs, totalRequestBytes: total, fields };
};
console.log(JSON.stringify({
  inferCalls: records.map(shape),
  synthesisCalls: synthesis.map(shape),
}, null, 2));
