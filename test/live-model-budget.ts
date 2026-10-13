import { strict as assert } from 'node:assert';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { loadSettings } from '../launcher.ts';

// A greeting on a transition-heavy router agent must complete without
// MODEL_BUDGET_EXHAUSTED: transient provider blips must never consume the
// turn budget (see test/model-budget.test.ts for the deterministic guard).
await loadSettings();
const project = resolve(import.meta.dir, '..'), out = await mkdtemp(join(tmpdir(), 'agentcode-model-budget-')), state = join(out, 'state');
const tenant = userInfo().username + ':' + crypto.randomUUID();
let child: ReturnType<typeof Bun.spawn> | undefined;
async function migrate() {
  const p = Bun.spawn(['bun', 'run', join(project, 'node_modules/.bin/wrangler'), 'd1', 'migrations', 'apply', 'agentcode-simulation', '--local', '--persist-to', state, '--config', 'wrangler.web.jsonc'], { cwd: project, stdout: 'pipe', stderr: 'pipe' });
  const [output, error, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  assert.equal(code, 0, error || output);
}
async function start() {
  child = Bun.spawn(['setsid', 'bun', 'run', 'web', '--persist-to', state, '--port', '0', '--inspector-port', '0'], { cwd: project, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  let logs = '';
  const errors = new Response(child.stderr).text(), reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
  const ready = (async () => { while (true) { const { value, done } = await reader.read(); if (done) throw Error('WEB_EXITED: ' + await errors); logs += new TextDecoder().decode(value); const m = logs.match(/Ready on (http:\/\/[^\s\u001b]+)/); if (m) { (async () => { while (!(await reader.read()).done) { } })(); return m[1]; } } })();
  return Promise.race([ready, new Promise<never>((_, reject) => { setTimeout(() => reject(Error('WEB_START_TIMEOUT')), 60000).unref(); })]);
}
async function stop() { if (child) { try { process.kill(-child.pid, 'SIGTERM'); } catch { } const timer = setTimeout(() => { try { process.kill(-child!.pid, 'SIGKILL'); } catch { } }, 5000); await child.exited; clearTimeout(timer); child = undefined; } }
try {
  await migrate();
  const base = await start();
  const api = async (path: string, method = 'GET', value?: unknown) => {
    const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(240000), ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
    const body = await response.json() as any; assert.equal(response.status, 200, JSON.stringify(body).slice(0, 500)); return body;
  };
  const created = await api('/api/sessions', 'POST', { source: 'agents-example-3/MultiSubagentOrchestration.agent', tenant, subject: userInfo().username, channel: 'web', timeZone: 'UTC', actionMode: 'console', mockWait: true });
  const sent = await api('/api/sessions/' + created.id + '/messages', 'POST', { id: crypto.randomUUID(), text: 'hello' });
  assert.equal(sent.turn.failure, undefined, 'greeting failed: ' + sent.turn.failure);
  assert.ok(sent.turn.llmCallsThisTurn <= 5, 'greeting burned ' + sent.turn.llmCallsThisTurn + ' budgeted calls');
  await api('/api/sessions/' + created.id, 'DELETE');
  console.log('Greeting on router agent completed with ' + sent.turn.llmCallsThisTurn + ' budgeted calls (' + sent.turn.modelCalls.length + ' attempts). ' + out);
} finally { await stop(); }
