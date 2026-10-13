import { strict as assert } from 'node:assert';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { loadSettings } from '../launcher.ts';

// Real worker + real Chromium: fail the send request at the network layer via
// CDP Fetch interception (other requests keep working), then prove the SolidJS
// app auto-refreshes the session snapshot instead of dying with
// BACKEND_UNREACHABLE, and that a resend completes exactly one turn.
await loadSettings();
const project = resolve(import.meta.dir, '..'), out = await mkdtemp(join(tmpdir(), 'agentcode-web-recovery-')), state = join(out, 'state');
const tenant = userInfo().username + ':' + crypto.randomUUID();
let worker: ReturnType<typeof Bun.spawn> | undefined, chrome: ReturnType<typeof Bun.spawn> | undefined, socket: WebSocket | undefined;
async function migrate() {
  const p = Bun.spawn(['bun', 'run', join(project, 'node_modules/.bin/wrangler'), 'd1', 'migrations', 'apply', 'agentcode-simulation', '--local', '--persist-to', state, '--config', 'wrangler.web.jsonc'], { cwd: project, stdout: 'pipe', stderr: 'pipe' });
  const [output, error, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  assert.equal(code, 0, error || output);
}
async function startWorker() {
  worker = Bun.spawn(['setsid', 'bun', 'run', 'web', '--persist-to', state, '--port', '0', '--inspector-port', '0'], { cwd: project, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  let logs = '';
  const errors = new Response(worker.stderr).text(), reader = (worker.stdout as ReadableStream<Uint8Array>).getReader();
  const ready = (async () => { while (true) { const { value, done } = await reader.read(); if (done) throw Error('WEB_EXITED: ' + await errors); logs += new TextDecoder().decode(value); const m = logs.match(/Ready on (http:\/\/[^\s\u001b]+)/); if (m) { (async () => { while (!(await reader.read()).done) { } })(); return m[1]; } } })();
  return Promise.race([ready, new Promise<never>((_, reject) => { setTimeout(() => reject(Error('WEB_START_TIMEOUT')), 60000).unref(); })]);
}
async function stopWorker() { if (worker) { try { process.kill(-worker.pid, 'SIGTERM'); } catch { } const timer = setTimeout(() => { try { process.kill(-worker!.pid, 'SIGKILL'); } catch { } }, 5000); await worker.exited; clearTimeout(timer); worker = undefined; } }
async function stopChrome() { if (chrome) { try { process.kill(-chrome.pid, 'SIGTERM'); } catch { } const timer = setTimeout(() => { try { process.kill(-chrome!.pid, 'SIGKILL'); } catch { } }, 5000); await chrome.exited; clearTimeout(timer); chrome = undefined; } }
try {
  await migrate();
  const base = await startWorker();
  const api = async (path: string, method = 'GET', value?: unknown) => {
    const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(240000), ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
    const body = await response.json() as any; assert.equal(response.status, 200, JSON.stringify(body).slice(0, 500)); return body;
  };
  const sources = await api('/api/sources');
  const source = sources.sources.find((s: string) => s.endsWith('/HelloWorld.agent')); assert.ok(source);
  const created = await api('/api/sessions', 'POST', { source, tenant, subject: userInfo().username, channel: 'web', timeZone: 'UTC', actionMode: 'auto', mockWait: false });
  console.log('Session created: ' + created.id);
  chrome = Bun.spawn(['setsid', 'google-chrome', '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--remote-debugging-port=0', '--user-data-dir=' + join(out, 'chrome-recovery'), 'about:blank'], { stdout: 'ignore', stderr: 'pipe' });
  const reader = (chrome.stderr as ReadableStream<Uint8Array>).getReader();
  let logs = '';
  const endpoint = await Promise.race([(async () => { while (true) { const { value, done } = await reader.read(); if (done) throw Error('CHROME_EXITED'); logs += new TextDecoder().decode(value); const found = logs.match(/DevTools listening on (ws:\/\/\S+)/); if (found) { (async () => { while (!(await reader.read()).done) { } })(); return found[1]; } } })(), new Promise<never>((_, reject) => setTimeout(() => reject(Error('CHROME_START_TIMEOUT')), 30000).unref())]);
  socket = new WebSocket(endpoint);
  await new Promise<void>((resolveSocket, rejectSocket) => { socket!.onopen = () => resolveSocket(); socket!.onerror = () => rejectSocket(Error('CHROME_SOCKET_FAILED')); });
  let next = 0, failMessages = false;
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  let sessionId = '';
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data));
    if (message.method === 'Fetch.requestPaused') {
      const { requestId, request } = message.params, id = ++next;
      const fail = failMessages && request.method === 'POST' && request.url.endsWith('/messages');
      socket!.send(JSON.stringify(fail ? { id, method: 'Fetch.failRequest', params: { requestId, errorReason: 'ConnectionRefused' }, sessionId } : { id, method: 'Fetch.continueRequest', params: { requestId }, sessionId }));
      return;
    }
    if (message.id) { const p = pending.get(message.id); pending.delete(message.id); if (message.error) p?.reject(Error(message.error.message)); else p?.resolve(message.result); }
  };
  const call = (method: string, params: any = {}, sid?: string) => new Promise<any>((resolveCall, rejectCall) => { const id = ++next; pending.set(id, { resolve: resolveCall, reject: rejectCall }); socket!.send(JSON.stringify({ id, method, params, ...(sid ? { sessionId: sid } : {}) })); });
  const target = await call('Target.createTarget', { url: base + '/#s=' + created.id }), attached = await call('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  sessionId = attached.sessionId;
  await call('Runtime.enable', {}, sessionId); await call('Page.enable', {}, sessionId);
  await call('Fetch.enable', { patterns: [{ urlPattern: '*/api/sessions/*/messages' }] }, sessionId);
  const evaluate = async (expression: string) => { const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId); if (result.exceptionDetails) throw Error(result.exceptionDetails.text); return result.result.value; };
  const until = async (expression: string, timeout = 120000) => { const deadline = Date.now() + timeout; while (Date.now() < deadline) { const value = await evaluate(expression); if (value) return value; await Bun.sleep(200); } throw Error('BROWSER_WAIT_TIMEOUT: ' + expression); };
  await until("document.querySelector('.shell')?'reattached':''");
  await until("document.querySelector('.pagealert.alert.good')?.textContent?.includes('Reattached')?'ready':''");
  console.log('Reattached in real Chromium.');
  const text = 'Recovery probe ' + crypto.randomUUID();
  await evaluate(`(()=>{const e=document.querySelector('input[aria-label=Message]');e.value=${JSON.stringify(text)};e.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);
  failMessages = true;
  await until("!document.querySelector('form.composer button[type=submit]').disabled");
  await evaluate("document.querySelector('form.composer button[type=submit]').click()");
  await until("!document.querySelector('.pagealert.alert.good')?'cleared':''", 10000);
  const notice = await until("document.querySelector('.pagealert.alert.good')?.textContent", 60000);
  assert.match(notice, /Connection dropped during send/, 'app did not auto-recover: ' + notice);
  assert.equal(await evaluate("document.querySelector('input[aria-label=Message]').value"), text, 'message text was not preserved');
  assert.equal(await evaluate("document.querySelector('.pagealert.alert.bad')?.textContent ?? null"), null, 'unexpected error box after auto-refresh');
  assert.ok(await evaluate("document.querySelector('.shell')?'yes':''"), 'session view lost after auto-refresh');
  console.log('Auto-refresh after dropped send verified: ' + notice);
  failMessages = false;
  const before = await evaluate("document.querySelectorAll('article.turn').length");
  await until("!document.querySelector('form.composer button[type=submit]').disabled");
  await evaluate("document.querySelector('form.composer button[type=submit]').click()");
  await until(`document.querySelectorAll('article.turn').length>${before}`, 240000);
  const page = await api('/api/sessions/' + created.id + '/turns');
  const userTurns = page.turns.filter((t: any) => t.turn.kind === 'user-turn');
  assert.equal(userTurns.length, 1, 'failed send leaked a duplicate turn');
  assert.equal(userTurns[0].turn.failure, undefined);
  assert.ok(userTurns[0].turn.modelCalls.some((m: any) => m.status === 'SUCCESS'), 'resent turn has no successful model call');
  console.log('Resend completed exactly one turn after recovery.');
  // Phase 2: the dropped send landed server-side into a stub pause. Recovery
  // must point at the pending action, not at resending (the composer locks
  // while a stub is pending, so "resend" would be a dead end).
  const legacySource = sources.sources.find((s: string) => s.endsWith('/Coral_Cloud_Employee_Agent.genAiPlannerBundle'));
  assert.ok(legacySource);
  const stubbed = await api('/api/sessions', 'POST', { source: legacySource, tenant, subject: userInfo().username, channel: 'web', timeZone: 'UTC', actionMode: 'console', mockWait: true });
  await evaluate(`location.hash=${JSON.stringify('#s=' + stubbed.id)};location.reload();`);
  await until("document.querySelector('.shell')?'reattached':''");
  await until("document.querySelector('.pagealert.alert.good')?.textContent?.includes('Reattached')?'ready':''");
  const booking = await api('/api/sessions/' + stubbed.id + '/messages', 'POST', { id: crypto.randomUUID(), text: 'Use QueryRecords to find all Contact records.' });
  assert.equal(booking.sessionStatus, 'AWAITING_STUB', 'booking did not pause for stubbed action output: ' + booking.sessionStatus + '/' + (booking.turn?.failure ?? 'no-failure'));
  assert.equal(booking.pendingAction?.action, 'QueryRecords', 'no QueryRecords stub pause');
  const text2 = 'Meanwhile, how long is the flight?';
  await evaluate(`(()=>{const e=document.querySelector('input[aria-label=Message]');e.value=${JSON.stringify(text2)};e.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);
  failMessages = true;
  await until("!document.querySelector('form.composer button[type=submit]').disabled");
  await evaluate("document.querySelector('form.composer button[type=submit]').click()");
  await until("!document.querySelector('.pagealert.alert.good')?'cleared':''", 10000);
  const notice2 = await until("document.querySelector('.pagealert.alert.good')?.textContent", 60000);
  assert.match(notice2, /complete the pending action/, 'recovery pointed at resend with a stub pending: ' + notice2);
  assert.ok(await evaluate("document.querySelector('form.composer button[type=submit]').disabled"), 'composer stayed enabled with a stub pending');
  assert.ok(await evaluate("document.querySelector('.actionform')?'yes':''"), 'pending action form not shown after recovery');
  await api('/api/sessions/' + stubbed.id, 'DELETE');
  console.log('Pending-action recovery branch verified. ' + out);
} finally { try { socket?.close(); } catch { } await stopChrome(); await stopWorker(); }
