// Live gateway check: real panel Worker (staging test-login, Kinde bypassed
// by TEST_AUTH_SECRET) + real gateway Worker + real local D1 + hosted Google
// reasoning. No mocks; the only stub is the product console-stub workflow.
//   bun test/gateway-live.ts
import { strict as assert } from 'node:assert';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('.', import.meta.url)) + '..';
const root = resolve(project, '..');
async function portFree(port: number) {
  try { const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1500) }); await res.body?.cancel(); return false; }
  catch { return true; }
}
// Fixed ports get squatted by orphaned workerd holders; probe for a free pair like scripts/yes-agent-search.sh.
// Each session also needs a distinct inspector port: both wrangler devs
// default to fixed 127.0.0.1:9229 and the second workerd dies with EADDRINUSE.
let PANEL_PORT = 8891, GATEWAY_PORT = 8892;
const inspectorPortsFree = async () => await portFree(PANEL_PORT + 1000) && await portFree(GATEWAY_PORT + 1000);
for (let i = 0; i < 50 && !(await portFree(PANEL_PORT) && await portFree(GATEWAY_PORT) && await inspectorPortsFree()); i++) { PANEL_PORT += 2; GATEWAY_PORT += 2; }
assert(await portFree(PANEL_PORT) && await portFree(GATEWAY_PORT) && await inspectorPortsFree(), 'no free ports');
const panelBase = `http://127.0.0.1:${PANEL_PORT}`;
const gatewayBase = `http://127.0.0.1:${GATEWAY_PORT}`;
const testSecret = randomBytes(24).toString('hex');
const teamId = 'gwteam' + randomBytes(4).toString('hex');
const children: ChildProcess[] = [];

function run(command: string, args: string[], cwd: string) {
  return new Promise<{ stdout: string; stderr: string }>((done, fail) => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', fail);
    child.on('exit', (code) => (code === 0 ? done({ stdout, stderr }) : fail(new Error(command + ' exited ' + code + ': ' + stderr.slice(-800)))));
  });
}

function start(command: string, args: string[], cwd: string, logPath: string) {
  const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  const log: string[] = [];
  child.stdout.on('data', (d) => log.push(String(d)));
  child.stderr.on('data', (d) => log.push(String(d)));
  child.on('exit', () => void writeFile(logPath, log.join('')).catch(() => {}));
  (child as unknown as { gatewayLog: string[] }).gatewayLog = log;
  return child;
}

const logTail = (child: ChildProcess) => ((child as unknown as { gatewayLog?: string[] }).gatewayLog ?? []).join('').slice(-3000);

async function waitFor(url: string, label: string, child?: ChildProcess, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (child?.exitCode !== null && child?.exitCode !== undefined) {
      throw new Error(`${label} exited during startup (code ${child.exitCode}):\n${logTail(child)}`);
    }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (res.ok) { await res.body?.cancel(); return; }
    } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`TIMEOUT waiting for ${label}:\n${child ? logTail(child) : '(no log)'}`);
    await Bun.sleep(1000);
  }
}

const idem = () => 'sha256:' + randomBytes(32).toString('hex');

async function api(base: string, path: string, init: RequestInit = {}) {
  const res = await fetch(base + path, init);
  const text = await res.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { /* keep raw */ }
  return { status: res.status, body, headers: res.headers };
}
const authed = (token: string, extra: Record<string, string> = {}) => ({
  Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...extra,
});

async function d1Json(config: string, persist: string, db: string, sql: string, cwd: string) {
  const { stdout } = await run('bunx', ['wrangler', 'd1', 'execute', db, '--local', '--config', config, '--persist-to', persist, '--command', sql, '--json'], cwd);
  const parsed = JSON.parse(stdout.slice(stdout.indexOf('[')));
  return parsed[0].results as Record<string, unknown>[];
}

const tmp = await mkdtemp(join(tmpdir(), 'agentcode-gateway-'));

// Wrangler orphans its workerd grandchildren when a wrapper is killed, and a
// stale instance would steal our ports with a different TEST_AUTH_SECRET.
// Sweep leftovers for this run's state dir without matching our own command.
async function sweepStale() {
  // Bracketed classes match other processes' literal ports/paths but never
  // this file's own command line.
  const tmpPattern = tmp.slice(0, -1) + '[' + tmp.slice(-1) + ']';
  // Orphaned runs accumulate on older ports when a runner is SIGKILLed before
  // the finally sweep, so cover the whole probe range, not just this run's pair.
  const patterns = [tmpPattern, 'entry=127.0.0.1:8[89][0-9][0-9]'];
  for (let port = 8891; port <= 8991; port += 2) patterns.push('por[t] ' + port);
  for (const pattern of patterns) {
    try {
      const proc = Bun.spawn(['pkill', '-9', '-f', pattern], { stdout: 'ignore', stderr: 'ignore' });
      await proc.exited;
    } catch { /* nothing to kill */ }
  }
  // Orphaned workerd grandchildren hold our ports without naming them in
  // argv (entry/inspector travel via capnp, not --port), so pkill patterns
  // cannot see them. Kill workerd listeners on our ranges directly.
  // Best-effort: ss is Linux-only; the port probe remains the backstop.
  try {
    const proc = Bun.spawn(['ss', '-ltnp'], { stdout: 'pipe', stderr: 'ignore' });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    const victims = new Set<string>();
    for (const line of out.split('\n')) {
      if (!line.includes('workerd')) continue;
      const port = Number(line.match(/:(\d+)\s/)?.[1] ?? 0);
      const inRange = (port >= 8891 && port <= 8991) || port === PANEL_PORT + 1000 || port === GATEWAY_PORT + 1000;
      if (inRange) for (const pid of line.matchAll(/pid=(\d+)/g)) victims.add(pid[1]);
    }
    for (const pid of victims) { try { process.kill(Number(pid), 'SIGKILL'); } catch { /* raced exit */ } }
  } catch { /* ss unavailable */ }
  await Bun.sleep(1000);
}
await sweepStale();
console.log(`gateway-live ports: panel=${PANEL_PORT} gateway=${GATEWAY_PORT} inspectors=${PANEL_PORT + 1000},${GATEWAY_PORT + 1000} state=${tmp}`);
let dumpLogs = () => {};
try {
  /* ------------------------------------------------ panel (staging auth) */
  const panelState = join(tmp, 'panel-state');
  const gatewayState = join(tmp, 'gateway-state');
  await mkdir(panelState, { recursive: true });
  await mkdir(gatewayState, { recursive: true });
  const panelConfig = join(tmp, 'wrangler.panel.jsonc');
  await writeFile(panelConfig, JSON.stringify({
    name: 'tubot-new-panel-gateway-test',
    main: join(root, 'tubot-new-panel/worker/index.ts'),
    compatibility_date: '2026-09-25',
    compatibility_flags: ['nodejs_compat'],
    assets: { directory: join(root, 'tubot-new-panel/dist'), binding: 'ASSETS' },
    d1_databases: [{ binding: 'DB', database_name: 'agent-dashboard-db-local', database_id: '00000000-0000-0000-0000-000000000002', migrations_dir: join(root, 'tubot-new-panel/migrations'), migrations_table: 'tubot_new_panel_migrations' }],
    durable_objects: { bindings: [{ name: 'PanelServer', class_name: 'PanelServer' }] },
    migrations: [{ tag: 'v1', new_sqlite_classes: ['PanelServer'] }],
    vars: {
      ENVIRONMENT: 'staging',
      KINDE_ISSUER_URL: 'https://tubot.kinde.com',
      KINDE_SITE_URL: panelBase,
      KINDE_POST_LOGOUT_REDIRECT_URL: panelBase,
      KINDE_POST_LOGIN_REDIRECT_URL: panelBase,
    },
  }, null, 2));
  await run('bunx', ['wrangler', 'd1', 'migrations', 'apply', 'DB', '--local', '--config', panelConfig, '--persist-to', panelState], join(root, 'tubot-new-panel'));
  await run('bunx', ['wrangler', 'd1', 'migrations', 'apply', 'STATE', '--local', '--config', join(project, 'wrangler.jsonc'), '--persist-to', gatewayState], project);
  const panelChild = start('bunx', ['wrangler', 'dev', '--config', panelConfig, '--port', String(PANEL_PORT), '--ip', '127.0.0.1', '--persist-to', panelState,
    '--inspector-port', String(PANEL_PORT + 1000),
    '--var', 'TEST_AUTH_SECRET:' + testSecret, '--var', 'SESSION_SECRET:' + randomBytes(32).toString('hex'),
    '--var', 'KINDE_CLIENT_ID:gateway-test', '--var', 'KINDE_CLIENT_SECRET:gateway-test'], join(root, 'tubot-new-panel'), join(tmp, 'panel.log'));
  // Pin the gateway's own Wrangler and run it under Node, not Bun: service
  // bindings make this a multiworker session whose proxy control messages use
  // an in-process http://dummy fetch that only Node's dispatcher intercepts
  // (see web/start-integrations.ts). Under Bun a startup EADDRINUSE is fatal;
  // under Node the session recovers and reaches Ready.
  const wranglerCli = join(project, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  const gatewayChild = start('node', [wranglerCli, 'dev', '--port', String(GATEWAY_PORT), '--ip', '127.0.0.1', '--persist-to', gatewayState,
    '--inspector-port', String(GATEWAY_PORT + 1000),
    '--var', 'PANEL_BASE_URL:' + panelBase], project, join(tmp, 'gateway.log'));
  dumpLogs = () => {
    console.log('--- panel log tail ---\n' + logTail(panelChild));
    console.log('--- gateway log tail ---\n' + logTail(gatewayChild));
    console.log(`full logs: ${join(tmp, 'panel.log')} ${join(tmp, 'gateway.log')}`);
  };
  await waitFor(panelBase + '/api/auth/me', 'panel', panelChild);
  await waitFor(gatewayBase + '/health', 'gateway', gatewayChild);
  console.log('Panel and gateway Workers are up.');

  /* ------------------------------------------------------------ auth flow */
  assert.equal((await api(gatewayBase, '/v1/scripts')).status, 401);
  assert.equal((await api(gatewayBase, '/v1/scripts', { headers: authed('pnl_at_invalidtoken') })).status, 401);
  assert.equal((await api(panelBase, '/api/auth/test-login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ test_secret: 'wrong' }) })).status, 401);
  const login = await api(panelBase, '/api/auth/test-login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ test_secret: testSecret, user_id: 'gw_user', team_id: teamId, team_name: 'Gateway Test Team', scope: 'read write' }),
  });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const token: string = login.body.access_token;
  assert.ok(token.startsWith('pnl_at_'));
  const other = await api(panelBase, '/api/auth/test-login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ test_secret: testSecret, user_id: 'other_user', team_id: teamId + '_other', scope: 'read write' }),
  });
  const otherToken: string = other.body.access_token;
  const me = await api(gatewayBase, '/v1/me', { headers: authed(token) });
  assert.equal(me.body.teamId, teamId);
  const scripts = await api(gatewayBase, '/v1/scripts', { headers: authed(token) });
  assert.ok(scripts.body.scripts.includes('examples/runtime-status/status.agent'));
  console.log('Panel test-login auth + tenant identity passed.');

  /* --------------------------------------------------------- session flow */
  const script = 'examples/runtime-status/status.agent';
  assert.equal((await api(gatewayBase, '/v1/sessions', { method: 'POST', headers: authed(token, { 'Idempotency-Key': idem() }), body: JSON.stringify({ subject: 'gw-tester' }) })).status, 400);
  assert.equal((await api(gatewayBase, '/v1/sessions', { method: 'POST', headers: authed(token, { 'Idempotency-Key': idem() }), body: JSON.stringify({ agentScript: '../../etc/secret.agent' }) })).status, 400);
  assert.equal((await api(gatewayBase, '/v1/sessions', { method: 'POST', headers: authed(token, { 'Idempotency-Key': idem() }), body: JSON.stringify({ agentScript: 'nope/missing.agent' }) })).status, 404);
  // This topology runs gateway + panel only, with no Laya or Trust Layer
  // workers, so working sessions explicitly opt out of protection RPC.
  // The secure default (protection on) is probed separately below.
  const legacy = { inputPii: false, inputToxicity: false, outputPii: false, outputToxicity: false };
  const createKey = idem();
  const created = await api(gatewayBase, '/v1/sessions', {
    method: 'POST', headers: authed(token, { 'Idempotency-Key': createKey }),
    body: JSON.stringify({ agentScript: script, actionMode: 'console', mockWait: true, subject: 'gw-tester', channel: 'curl', integrations: legacy }),
  });
  assert.equal(created.status, 201, JSON.stringify(created.body).slice(0, 600));
  assert.deepEqual(created.body.integrations, { laya: false, routingRules: '', ...legacy });
  const sessionId: string = created.body.id;
  const replay = await api(gatewayBase, '/v1/sessions', {
    method: 'POST', headers: authed(token, { 'Idempotency-Key': createKey }),
    body: JSON.stringify({ agentScript: script, actionMode: 'console', mockWait: true, subject: 'gw-tester', channel: 'curl', integrations: legacy }),
  });
  assert.equal(replay.body.id, sessionId);
  assert.equal(replay.headers.get('X-Idempotent-Replay'), 'true');
  assert.equal((await api(gatewayBase, '/v1/sessions/' + sessionId, { headers: authed(otherToken) })).status, 403);
  console.log('Session create + idempotent replay + tenant isolation passed:', sessionId);

  /* --------------------------------------- secure default fails closed */
  const guarded = await api(gatewayBase, '/v1/sessions', {
    method: 'POST', headers: authed(token, { 'Idempotency-Key': idem() }),
    body: JSON.stringify({ agentScript: script, actionMode: 'console', mockWait: true, subject: 'gw-guarded', channel: 'curl' }),
  });
  assert.equal(guarded.status, 201, JSON.stringify(guarded.body).slice(0, 600));
  assert.deepEqual(guarded.body.integrations, { laya: false, routingRules: '', inputPii: true, inputToxicity: true, outputPii: true, outputToxicity: true });
  const blocked = await api(gatewayBase, `/v1/sessions/${guarded.body.id}/messages`, {
    method: 'POST', headers: authed(token, { 'Idempotency-Key': idem() }),
    body: JSON.stringify({ id: crypto.randomUUID(), text: 'Report the current database status.' }),
  });
  assert.equal(blocked.status, 200, JSON.stringify(blocked.body).slice(0, 600));
  assert.ok(String(blocked.body.turn?.failure ?? '').startsWith('TRUST_'), 'default session must fail closed without protection workers: ' + JSON.stringify(blocked.body.turn)?.slice(0, 300));
  assert.equal(blocked.body.turn?.llmCallsThisTurn, 0);
  console.log('Secure integration default fails closed before model execution:', blocked.body.turn.failure);

  /* ------------------------------------------------------------ stub flow */
  const paused = await api(gatewayBase, `/v1/sessions/${sessionId}/messages`, {
    method: 'POST', headers: authed(token, { 'Idempotency-Key': idem() }),
    body: JSON.stringify({ id: crypto.randomUUID(), text: 'Report the current database status.', entry: { kind: 'workflow', target: 'status_report', inputs: { question: 'Report the current database status.' } } }),
  });
  assert.equal(paused.status, 200, JSON.stringify(paused.body).slice(0, 600));
  assert.equal(paused.body.sessionStatus, 'AWAITING_STUB', JSON.stringify(paused.body).slice(0, 600));
  assert.equal(paused.body.pendingAction.target, 'd1://runtime-status');
  const pendingId: string = paused.body.pendingAction.id;
  const badOutput = await api(gatewayBase, `/v1/sessions/${sessionId}/continuations`, {
    method: 'POST', headers: authed(token, { 'Idempotency-Key': idem() }),
    body: JSON.stringify({ pendingId, output: { sessions: 'invalid' } }),
  });
  assert.equal(badOutput.status, 400, JSON.stringify(badOutput.body));
  const resumed = await api(gatewayBase, `/v1/sessions/${sessionId}/continuations`, {
    method: 'POST', headers: authed(token, { 'Idempotency-Key': idem() }),
    body: JSON.stringify({ pendingId, output: [{ sessions: 1, latest_version: 1 }] }),
  });
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body).slice(0, 600));
  assert.equal(resumed.body.sessionStatus, 'OPEN');
  assert.ok(typeof resumed.body.turn?.entryOutputs?.summary === 'string' && resumed.body.turn.entryOutputs.summary.length > 0);
  const duplicate = await api(gatewayBase, `/v1/sessions/${sessionId}/continuations`, {
    method: 'POST', headers: authed(token, { 'Idempotency-Key': idem() }),
    body: JSON.stringify({ pendingId }),
  });
  assert.equal(duplicate.body.turn?.duplicate, true);
  console.log('Console stub pause / schema rejection / resume / duplicate passed.');

  /* --------------------------------------------------------- SSE default */
  const abort = new AbortController();
  const ssePromise = (async () => {
    const res = await fetch(`${gatewayBase}/v1/sessions/${sessionId}/stream`, { headers: authed(token), signal: abort.signal });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
    const reader = res.body!.getReader();
    let text = '';
    const deadline = Date.now() + 180_000;
    while (!text.includes('"type":"turn"') && Date.now() < deadline) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += new TextDecoder().decode(chunk.value);
    }
    return text;
  })();
  await Bun.sleep(1500);
  const said = await api(gatewayBase, `/v1/sessions/${sessionId}/messages`, {
    method: 'POST', headers: authed(token, { 'Idempotency-Key': idem() }),
    body: JSON.stringify({ id: crypto.randomUUID(), text: 'What can you help me with?' }),
  });
  assert.equal(said.status, 200, JSON.stringify(said.body).slice(0, 400));
  const sseText = await ssePromise;
  assert.ok(sseText.includes('"type":"init"'), sseText.slice(0, 300));
  assert.ok(sseText.includes('"type":"turn"'), sseText.slice(0, 300));
  abort.abort();
  console.log('SSE stream delivered the live turn.');

  /* ------------------------------------------------- PartyKit WebSocket */
  const wsResult = await new Promise<Record<string, unknown>>((done, fail) => {
    // Header auth (SEC-20): the gateway no longer reads ?access_token=.
    // Bun's WS client supports headers; browser clients use the SSE stream.
    const ws = new WebSocket(`ws://127.0.0.1:${GATEWAY_PORT}/parties/session-room/${sessionId}`, {
      headers: { Authorization: 'Bearer ' + token },
    });
    const timer = setTimeout(() => fail(new Error('WS_TIMEOUT')), 180_000);
    ws.onmessage = (event) => {
      const data = JSON.parse(String(event.data)) as Record<string, unknown>;
      if (data.type === 'init') ws.send(JSON.stringify({ type: 'message', id: crypto.randomUUID(), text: 'What can you help me with?' }));
      if (data.type === 'turn') { clearTimeout(timer); ws.close(); done(data); }
      if (data.type === 'error') { clearTimeout(timer); fail(new Error('WS_ERROR ' + String(data.code))); }
    };
    ws.onerror = () => { clearTimeout(timer); fail(new Error('WS_TRANSPORT_ERROR')); };
  });
  assert.equal(wsResult.sessionId, sessionId);
  const wsDenied = await fetch(`${gatewayBase}/parties/session-room/${sessionId}`, { headers: { Upgrade: 'websocket' } }).catch(() => null);
  assert.ok(wsDenied === null || wsDenied.status === 401, 'unauthenticated party request must not open a room');
  console.log('PartyKit WebSocket turn passed.');

  /* -------------------------------------------------------------- webhook */
  const callbacks: { signature: string; timestamp: string; body: any }[] = [];
  const callbackServer = Bun.serve({
    port: 0,
    fetch: async (req) => {
      callbacks.push({
        signature: req.headers.get('X-Webhook-Signature') ?? '',
        timestamp: req.headers.get('X-Webhook-Timestamp') ?? '',
        body: await req.json(),
      });
      return new Response('ok');
    },
  });
  const channel = await api(gatewayBase, '/v1/channels', {
    method: 'POST', headers: authed(token, { 'Idempotency-Key': idem() }),
    body: JSON.stringify({ channel: 'gw-hook', agentScript: script, subject: 'hook-user', callbackUrl: `http://127.0.0.1:${callbackServer.port}/callback`, integrations: legacy }),
  });
  assert.equal(channel.status, 201, JSON.stringify(channel.body));
  assert.deepEqual(channel.body.integrations, { laya: false, routingRules: '', ...legacy });
  const webhookSecret: string = channel.body.webhookSecret;
  const webhookPath: string = channel.body.webhookPath;
  const eventId = 'evt-' + crypto.randomUUID();
  const eventBody = JSON.stringify({ id: eventId, type: 'message.received', occurredAt: new Date().toISOString(), payload: { text: 'Report the current runtime database status.' } });
  const sign = (body: string, secret: string) => {
    const ts = String(Math.floor(Date.now() / 1000));
    return { 'X-Webhook-Timestamp': ts, 'X-Webhook-Signature': 'sha256=' + createHmac('sha256', secret).update(ts + '.' + body).digest('hex') };
  };
  assert.equal((await api(gatewayBase, webhookPath, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: eventBody })).status, 401);
  const accepted = await api(gatewayBase, webhookPath, { method: 'POST', headers: { 'Content-Type': 'application/json', ...sign(eventBody, webhookSecret) }, body: eventBody });
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  const duplicateEvent = await api(gatewayBase, webhookPath, { method: 'POST', headers: { 'Content-Type': 'application/json', ...sign(eventBody, webhookSecret) }, body: eventBody });
  assert.equal(duplicateEvent.body.duplicate, true);
  const deadline = Date.now() + 240_000;
  while (!callbacks.length && Date.now() < deadline) await Bun.sleep(2000);
  assert.equal(callbacks.length, 1, 'signed outbound callback must arrive exactly once');
  const cb = callbacks[0];
  assert.equal(cb.body.sessionId !== undefined, true);
  const expected = 'sha256=' + createHmac('sha256', webhookSecret).update(cb.timestamp + '.' + JSON.stringify(cb.body)).digest('hex');
  assert.equal(cb.signature, expected);
  const hookSession = await api(gatewayBase, '/v1/sessions/' + cb.body.sessionId, { headers: authed(token) });
  assert.equal(hookSession.status, 200, JSON.stringify(hookSession.body).slice(0, 400));
  assert.deepEqual(hookSession.body.integrations, { laya: false, routingRules: '', ...legacy });
  const hookTurns = await api(gatewayBase, `/v1/sessions/${cb.body.sessionId}/turns?after=-1`, { headers: authed(token) });
  assert.ok(!String(hookTurns.body.turns?.at(-1)?.turn?.failure ?? '').startsWith('TRUST_'), 'webhook turn must not be blocked by channel integrations');
  callbackServer.stop(true);
  console.log('Webhook 202 + queue delivery + signed callback passed.');

  /* ------------------------------------------------------ blind D1 checks */
  const devVars = await readFile(join(project, '.dev.vars'), 'utf8');
  const stateKey = (devVars.match(/^AGENTCODE_STATE_KEY=(.+)$/m)?.[1].trim() ?? '').replace(/^"|"$/g, '');
  assert.ok(/^[0-9a-f]{64}$/i.test(stateKey));
  const tenantToken = createHmac('sha256', stateKey).update(teamId).digest('hex');
  const sessions = await d1Json(join(project, 'wrangler.jsonc'), gatewayState, 'STATE', `SELECT COUNT(*) AS n FROM sessions WHERE tenant = '${tenantToken}'`, project);
  assert.ok(Number(sessions[0].n) >= 2, 'gateway sessions must persist in D1');
  const events = await d1Json(join(project, 'wrangler.jsonc'), gatewayState, 'STATE', "SELECT status FROM gateway_webhook_events WHERE event_id = '" + eventId + "'", project);
  assert.equal(events[0].status, 'PROCESSED');
  const panelTokens = await d1Json(panelConfig, panelState, 'DB', `SELECT COUNT(*) AS n FROM panel_oauth_tokens WHERE team_id = '${teamId}'`, join(root, 'tubot-new-panel'));
  assert.equal(Number(panelTokens[0].n), 1);
  console.log('Blind D1 verification passed (gateway sessions, webhook event, panel token).');

  /* --------------------------------------------------------------- erasure */
  const throwaway = await api(gatewayBase, '/v1/sessions', {
    method: 'POST', headers: authed(token, { 'Idempotency-Key': idem() }),
    body: JSON.stringify({ agentScript: script, subject: 'erase-me', channel: 'curl' }),
  });
  assert.equal(throwaway.status, 201, JSON.stringify(throwaway.body).slice(0, 400));
  const erased = await api(gatewayBase, '/v1/subjects/erase', {
    method: 'POST', headers: authed(token), body: JSON.stringify({ subject: 'erase-me' }),
  });
  assert.equal(erased.status, 200, JSON.stringify(erased.body));
  assert.equal((await api(gatewayBase, '/v1/sessions/' + throwaway.body.id, { headers: authed(token) })).status, 404);
  console.log('Subject erasure passed.');
  console.log('GATEWAY LIVE: ALL CHECKS PASSED');
} catch (e) {
  dumpLogs();
  throw e;
} finally {
  for (const child of children) child.kill('SIGTERM');
  await Bun.sleep(2000);
  for (const child of children) child.kill('SIGKILL');
  await sweepStale();
}
