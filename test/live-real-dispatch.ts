// Live real-mode dispatch matrix over the verified agent scripts: real web
// Worker + real 1action-searcher Worker (ActionSearcherEntrypoint) + real
// sf-auth Worker + real panel JWT signer + real trust-layer Worker + real
// laya Worker + real local D1s + a REAL Salesforce org (test2). No mocks.
//
//   E2E_JWT_KEY_FILE=~/.config/tubot-e2e-jwt/key.pem bun test/live-real-dispatch.ts
//
// Phases (all actionMode 'real' against test2):
//   0. yes.agent session without/with bad org fails closed (400).
//   1. CoolAgent knowledge inquiry fails closed: the only topic reachable
//      without email verification calls a knowledge action that is not
//      invocable in test2, so dispatch must reject with an explicit
//      not-described error and must never fall back to stubs. The email
//      system (SendEmailVerificationCode/VerifyCustomer) must NOT execute.
//   2. Coral Cloud Employee Agent fails closed: none of its targets exist
//      in test2, so dispatch must reject with an explicit error and must
//      never fall back to stubs.
//   3. yes.agent search fails closed: the apex targets do not exist in
//      test2, so dispatch must reject with an explicit not-described error
//      and must never fall back to stubs.
// D1 rows (searcher nonces, web session registrations) are checked blind:
// every phase must traverse web -> searcher -> sf-auth -> Salesforce.
//
// One-time org setup (test2, documented, no secrets here): connected app
// Tubot_E2E_JWT_Local (admin-preauthorized, E2E_CONSUMER_KEY below) with
// access granted to the tubot admin user.
import { strict as assert } from 'node:assert';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('.', import.meta.url)) + '..';
const root = resolve(project, '..');
const TEAM = 'e2e-real';
const SF_ALIAS = 'test2';
// Test2 one-time connected app (public identifier, not a secret).
const E2E_CONSUMER_KEY = '3MVG97L7PWbPq6UwRxF9421lWKKm3srYK1H0ZkwBuu3lmo5XQzNFdkZadn.i.UjT4.npgnFmoZICLzDgCnCPE';
// Verified agent scripts under test (read-only; owned by the examples corpus).
const YES = 'agents-example-3/yes.agent';
const COOL = 'agents-example-2/retrieved-agent-definitions/genAiPlannerBundles/CoolAgent_v1/agentScript/CoolAgent_v1_definition.agent';
const CORAL = 'agents-example-2/force-app/main/default/genAiPlannerBundles/Coral_Cloud_Employee_Agent/Coral_Cloud_Employee_Agent.genAiPlannerBundle';

async function portFree(port: number) {
  try { const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1500) }); await res.body?.cancel(); return false; }
  catch { return true; }
}
let PANEL_PORT = 8931, SFAUTH_PORT = 8932, SEARCHER_PORT = 8933, WEB_PORT = 8934, TRUST_PORT = 8935, LAYA_PORT = 8936;
const quadFree = async () => await portFree(PANEL_PORT) && await portFree(SFAUTH_PORT) && await portFree(SEARCHER_PORT) && await portFree(WEB_PORT) && await portFree(TRUST_PORT) && await portFree(LAYA_PORT) &&
  await portFree(PANEL_PORT + 1000) && await portFree(SFAUTH_PORT + 1000) && await portFree(SEARCHER_PORT + 1000) && await portFree(WEB_PORT + 1000) && await portFree(TRUST_PORT + 1000) && await portFree(LAYA_PORT + 1000);
for (let i = 0; i < 40 && !(await quadFree()); i++) { PANEL_PORT += 6; SFAUTH_PORT += 6; SEARCHER_PORT += 6; WEB_PORT += 6; TRUST_PORT += 6; LAYA_PORT += 6; }
assert(await quadFree(), 'no free ports');
const panelBase = `http://127.0.0.1:${PANEL_PORT}`;
const sfBase = `http://127.0.0.1:${SFAUTH_PORT}`;
const searcherBase = `http://127.0.0.1:${SEARCHER_PORT}`;
const webBase = `http://127.0.0.1:${WEB_PORT}`;
const trustBase = `http://127.0.0.1:${TRUST_PORT}`;
const layaBase = `http://127.0.0.1:${LAYA_PORT}`;
const searcherKey = randomBytes(32).toString('hex');
const agentKey = randomBytes(32).toString('hex');
// Web -> sf-auth caller key (SF token pre-warm + snapshot reads). Without
// this pair the pre-warm fails closed with rpc_caller_key_unconfigured and
// the first dispatch of every turn pays the cold-token cost.
const agentSfKey = randomBytes(32).toString('hex');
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
  (child as unknown as { sfLog: string[] }).sfLog = log;
  return child;
}

const logTail = (child: ChildProcess) => ((child as unknown as { sfLog?: string[] }).sfLog ?? []).join('').slice(-3000);

async function waitForResponse(url: string, label: string, child?: ChildProcess, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (child?.exitCode !== null && child?.exitCode !== undefined) {
      throw new Error(`${label} exited during startup (code ${child.exitCode}):\n${logTail(child)}`);
    }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      await res.body?.cancel().catch(() => {});
      return;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`TIMEOUT waiting for ${label}:\n${child ? logTail(child) : '(no log)'}`);
    await Bun.sleep(1000);
  }
}

async function api(base: string, path: string, init: RequestInit = {}) {
  const res = await fetch(base + path, init);
  const text = await res.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { /* keep raw */ }
  return { status: res.status, body, text };
}

const tmp = await mkdtemp(join(tmpdir(), 'agentcode-real-'));

/** Salesforce CLI JSON (stdout carries an update-warning line; slice to JSON). */
async function sfJson(args: string[]) {
  const { stdout } = await run('sf', args, project);
  const json = stdout.slice(stdout.indexOf('{'));
  return JSON.parse(json);
}

let dumpLogs = () => {};
const killAll = async () => {
  for (const c of children) { try { c.kill('SIGTERM'); } catch { /* exited */ } }
  await Bun.sleep(2000);
  for (const c of children) { try { if (c.exitCode === null) c.kill('SIGKILL'); } catch { /* raced */ } }
};
process.on('SIGINT', () => void killAll().then(() => process.exit(130)));

try {
  /* ------------------------------------------------------- org facts (live) */
  const keyFile = process.env.E2E_JWT_KEY_FILE ?? '';
  assert.ok(keyFile.length > 0, 'E2E_JWT_KEY_FILE must point at the test2 JWT private key (PEM, never committed)');
  const jwtKey = await readFile(keyFile, 'utf8');
  assert.ok(jwtKey.includes('PRIVATE KEY'), 'E2E_JWT_KEY_FILE must be a PEM private key');
  let orgId: string, instanceUrl: string, sfUser: string, sfUserId: string, channelId: string;
  try {
    const disp = await sfJson(['org', 'display', '--target-org', SF_ALIAS, '--json']);
    orgId = disp.result.id; instanceUrl = disp.result.instanceUrl; sfUser = disp.result.username;
    assert.ok(/^00D[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/.test(orgId), 'unexpected test2 org id shape');
  } catch (e) {
    throw new Error(`test2 CLI auth is required for this live test (sf org login web --alias test2): ${(e as Error).message}`);
  }
  sfUserId = (await sfJson(['data', 'query', '--target-org', SF_ALIAS, '--json', '--query',
    `SELECT Id FROM User WHERE Username='${sfUser}' LIMIT 1`])).result.records[0].Id;
  channelId = (await sfJson(['data', 'query', '--target-org', SF_ALIAS, '--json', '--query',
    'SELECT Id FROM MessagingChannel ORDER BY DeveloperName LIMIT 1'])).result.records[0].Id;
  assert.ok(/^0Mj[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/.test(channelId), 'unexpected channel id shape');
  console.log(`org=${orgId} user=${sfUserId} channel=${channelId}`);

  /* -------------------------------------------- grounding fixtures (live) */
  // Contact with an email (CoolAgent identifies by email) + a messaging end
  // user (linked context). Values come from the org every run; nothing is
  // hardcoded and nothing identifying is logged.
  const contacts = (await sfJson(['data', 'query', '--target-org', SF_ALIAS, '--json', '--query',
    'SELECT Id, Email FROM Contact WHERE Email != null LIMIT 1'])).result.records;
  assert.ok(contacts.length === 1, 'test2 needs one contact with an email address');
  const contactEmail: string = contacts[0].Email;
  const expectedContactId: string = contacts[0].Id;
  const endUsers = (await sfJson(['data', 'query', '--target-org', SF_ALIAS, '--json', '--query',
    'SELECT Id FROM MessagingEndUser LIMIT 1'])).result.records;
  assert.ok(endUsers.length === 1, 'test2 needs one messaging end user');
  const endUserId: string = endUsers[0].Id;
  console.log('grounding fixtures resolved (contact + end user).');

  /* ------------------------------------------------------- state and seed */
  const panelState = join(tmp, 'panel-state');
  const sfState = join(tmp, 'sf-state');
  const searcherState = join(tmp, 'searcher-state');
  const webState = join(tmp, 'web-state');
  const trustState = join(tmp, 'trust-state');
  const layaState = join(tmp, 'laya-state');
  for (const d of [panelState, sfState, searcherState, webState, trustState, layaState]) await mkdir(d, { recursive: true });
  const stripJsonc = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  const sfService = 'tubot-sf-auth-e2e-' + randomBytes(4).toString('hex');
  const searcherService = 'action-searcher-e2e-' + randomBytes(4).toString('hex');
  const panelService = 'tubot-panel-e2e-' + randomBytes(4).toString('hex');
  const trustService = 'tubot-trust-layer-e2e-' + randomBytes(4).toString('hex');
  const layaService = 'tubot-laya-e2e-' + randomBytes(4).toString('hex');
  // Configs with a tsconfig field must sit in wrangler's own cwd (removed
  // in killAll): wrangler joins tsconfig onto the cwd->config relative
  // prefix, which only resolves when that prefix is empty.
  const genConfigs: string[] = [];
  const cleanupGenConfigs = async () => {
    for (const f of genConfigs) { try { await rm(f); } catch { /* raced */ } }
  };
  async function genConfig(src: string, patch: (c: any) => void, outDir: string = tmp) {
    const dir = dirname(src);
    const cfg = JSON.parse(stripJsonc(await readFile(src, 'utf8')));
    const abs = (p: string) => isAbsolute(p) ? p : join(dir, p);
    if (typeof cfg.main === 'string') cfg.main = abs(cfg.main);
    if (typeof cfg.tsconfig === 'string') {
      // extends must be absolute (esbuild resolves it against its own cwd,
      // not the tsconfig file), and the copy must sit next to the generated
      // config with a bare name (wrangler mangles any other tsconfig path).
      const origTs = abs(cfg.tsconfig);
      const ts = JSON.parse(stripJsonc(await readFile(origTs, 'utf8')));
      if (typeof ts.extends === 'string' && !isAbsolute(ts.extends)) ts.extends = join(dirname(origTs), ts.extends);
      const tsOut = 'tsconfig.e2e.' + randomBytes(2).toString('hex') + '.json';
      await writeFile(join(outDir, tsOut), JSON.stringify(ts));
      cfg.tsconfig = tsOut;
      if (outDir !== tmp) genConfigs.push(join(outDir, tsOut));
    }
    if (cfg.assets && typeof cfg.assets.directory === 'string') cfg.assets.directory = abs(cfg.assets.directory);
    for (const d1 of cfg.d1_databases ?? []) if (typeof d1.migrations_dir === 'string') d1.migrations_dir = abs(d1.migrations_dir);
    patch(cfg);
    const out = join(outDir, 'wrangler.e2e.' + randomBytes(4).toString('hex') + '.jsonc');
    await writeFile(out, JSON.stringify(cfg));
    if (outDir !== tmp) genConfigs.push(out);
    return out;
  }
  // Panel entry shim: re-export only the entrypoints this test needs. A peer's
  // uncommitted `export const` in their worker entry currently breaks workerd
  // boot; the shim keeps this test hermetic without touching their files.
  const panelEntry = join(tmp, 'panel-entry.ts');
  await writeFile(panelEntry, `export { default, PanelServer, PanelJwtSigner } from ${JSON.stringify(join(root, 'tubot-new-panel/worker/index.ts'))};\n`);
  const panelConfig = join(tmp, 'wrangler.panel.jsonc');
  await writeFile(panelConfig, JSON.stringify({
    name: panelService,
    main: panelEntry,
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
  const sfDevConfig = await genConfig(join(root, 'tubot-sf-auth/wrangler.jsonc'), (c) => {
    c.name = sfService;
    for (const s of c.services ?? []) if (s.binding === 'PANEL_JWT_SIGNER') s.service = panelService;
  });
  const searcherDevConfig = await genConfig(join(root, '1action-searcher/wrangler.dev.jsonc'), (c) => {
    c.name = searcherService;
    for (const s of c.services ?? []) if (s.binding === 'TUBOT_SF_AUTH') s.service = sfService;
  });
  const trustDevConfig = await genConfig(join(root, 'tubot-trust-layer/wrangler.jsonc'), (c) => {
    c.name = trustService;
  });
  const layaDevConfig = await genConfig(join(root, 'tubot-laya/wrangler.jsonc'), (c) => {
    c.name = layaService;
  });
  const webDevConfig = await genConfig(join(project, 'wrangler.web.jsonc'), (c) => {
    for (const s of c.services ?? []) {
      if (s.binding === 'SF_AUTH') s.service = sfService;
      if (s.binding === 'SEARCHER') s.service = searcherService;
      if (s.binding === 'TRUST_LAYER') s.service = trustService;
      if (s.binding === 'LAYA') s.service = layaService;
    }
  }, project);
  console.log(`per-run services: auth=${sfService} searcher=${searcherService} panel=${panelService} trust=${trustService} laya=${layaService}`);
  const devVars = await readFile(join(project, '.dev.vars'), 'utf8');
  const unq = (v: string) => v.trim().replace(/^"|"$/g, '');
  const stateKey = unq(devVars.match(/^AGENTCODE_STATE_KEY=(.+)$/m)?.[1] ?? '');
  const googleKey = unq(devVars.match(/^GOOGLE_API_KEY=(.+)$/m)?.[1] ?? '');
  assert.ok(/^[0-9a-f]{64}$/i.test(stateKey), 'AGENTCODE_STATE_KEY must be 64 hex in agentcode/.dev.vars');
  assert.ok(googleKey.length > 0, 'GOOGLE_API_KEY must be set in agentcode/.dev.vars');
  const secretVars = ['--var', 'AGENTCODE_STATE_KEY:' + stateKey, '--var', 'GOOGLE_API_KEY:' + googleKey];
  await run('bunx', ['wrangler', 'd1', 'migrations', 'apply', 'DB', '--local', '--config', panelConfig, '--persist-to', panelState], join(root, 'tubot-new-panel'));
  const sfRoot = join(root, 'tubot-sf-auth');
  await run('bunx', ['wrangler', 'd1', 'execute', 'DB', '--local', '--config', sfDevConfig, '--persist-to', sfState, '--command', 'CREATE TABLE IF NOT EXISTS team(id TEXT PRIMARY KEY)'], sfRoot);
  await run('bunx', ['wrangler', 'd1', 'execute', 'DB', '--local', '--config', sfDevConfig, '--persist-to', sfState, '--command', 'CREATE TABLE IF NOT EXISTS oauth_token(id TEXT PRIMARY KEY)'], sfRoot);
  await run('bunx', ['wrangler', 'd1', 'execute', 'DB', '--local', '--config', sfDevConfig, '--persist-to', sfState, '--command', 'CREATE TABLE IF NOT EXISTS salesforce_auth_credential(team_id TEXT NOT NULL, org_id TEXT NOT NULL, channel_id TEXT NOT NULL, instance_url TEXT NOT NULL, client_id TEXT NOT NULL, client_secret_cipher TEXT NOT NULL, client_secret_iv TEXT NOT NULL, integration_user_id TEXT NOT NULL, channel_secret_hash TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (team_id, org_id, channel_id))'], sfRoot);
  await run('bunx', ['wrangler', 'd1', 'execute', 'DB', '--local', '--config', sfDevConfig, '--persist-to', sfState, '--command',
    'CREATE TABLE IF NOT EXISTS panel_salesforce_execution_users (team_id TEXT NOT NULL, org_id TEXT NOT NULL, channel_id TEXT NOT NULL, integration_user_id TEXT NOT NULL, client_id TEXT, client_secret TEXT, is_primary INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, PRIMARY KEY (team_id, org_id, channel_id, integration_user_id))'], sfRoot);
  // panel_salesforce_channels is owned by panel migration 0001 on the shared
  // production DB; the local sf-auth D1 is separate, so create the table
  // BEFORE migrations apply (0010/0011 index it).
  await run('bunx', ['wrangler', 'd1', 'execute', 'DB', '--local', '--config', sfDevConfig, '--persist-to', sfState, '--command',
    'CREATE TABLE IF NOT EXISTS panel_salesforce_channels (team_id TEXT NOT NULL, org_id TEXT NOT NULL, channel_id TEXT NOT NULL, instance_url TEXT, client_id TEXT, client_secret TEXT, integration_user_id TEXT, integration_username TEXT, is_sandbox INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (team_id, org_id, channel_id))'], sfRoot);
  await run('bunx', ['wrangler', 'd1', 'migrations', 'apply', 'DB', '--local', '--config', sfDevConfig, '--persist-to', sfState], sfRoot);
  const now = Date.now();
  const q = (s: string) => "'" + s.replace(/'/g, "''") + "'";
  await run('bunx', ['wrangler', 'd1', 'execute', 'DB', '--local', '--config', sfDevConfig, '--persist-to', sfState, '--command',
    `INSERT INTO panel_salesforce_channels(team_id,org_id,channel_id,instance_url,client_id,integration_user_id,integration_username,is_sandbox,created_at,updated_at) VALUES(${q(TEAM)},${q(orgId)},${q(channelId)},${q(instanceUrl)},${q(E2E_CONSUMER_KEY)},${q(sfUserId)},${q(sfUser)},0,${now},${now})`], sfRoot);
  await run('bunx', ['wrangler', 'd1', 'migrations', 'apply', 'DB', '--local', '--config', searcherDevConfig, '--persist-to', searcherState], join(root, '1action-searcher'));
  await run('bunx', ['wrangler', 'd1', 'migrations', 'apply', 'STATE', '--local', '--config', webDevConfig, '--persist-to', webState], project);
  console.log('D1 migrated + channel seeded.');
  await run('bun', ['run', 'web:corpora'], project);
  console.log('corpora rebuilt.');

  /* ------------------------------------------------------------- workers */
  const wranglerCli = join(project, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  const panelChild = start('node', [wranglerCli, 'dev', '--config', panelConfig, '--port', String(PANEL_PORT), '--ip', '127.0.0.1', '--persist-to', panelState,
    '--inspector-port', String(PANEL_PORT + 1000),
    '--var', 'TEST_AUTH_SECRET:' + randomBytes(24).toString('hex'), '--var', 'SESSION_SECRET:' + randomBytes(32).toString('hex'),
    '--var', 'KINDE_CLIENT_ID:e2e-test', '--var', 'KINDE_CLIENT_SECRET:e2e-test',
    '--var', 'TUBOT_JWT_PRIVATE_KEY:' + jwtKey], join(root, 'tubot-new-panel'), join(tmp, 'panel.log'));
  const sfChild = start('node', [wranglerCli, 'dev', '--config', sfDevConfig, '--port', String(SFAUTH_PORT), '--ip', '127.0.0.1', '--persist-to', sfState,
    '--inspector-port', String(SFAUTH_PORT + 1000),
    '--var', 'AUTH_CALLER_KEY_SEARCHER:' + searcherKey, '--var', 'AUTH_CALLER_KEY_AGENTCODE:' + agentSfKey], join(root, 'tubot-sf-auth'), join(tmp, 'sfauth.log'));
  const searcherChild = start('node', [wranglerCli, 'dev', '--config', searcherDevConfig, '--port', String(SEARCHER_PORT), '--ip', '127.0.0.1', '--persist-to', searcherState,
    '--inspector-port', String(SEARCHER_PORT + 1000),
    '--var', 'SF_AUTH_CALLER_KEY:' + searcherKey, '--var', 'SEARCHER_CALLER_KEY_AGENTCODE:' + agentKey,
    '--var', 'SWEEP_SHARED_SECRET:e2e-test'], join(root, '1action-searcher'), join(tmp, 'searcher.log'));
  const webChild = start('node', [wranglerCli, 'dev', '--config', webDevConfig, '--port', String(WEB_PORT), '--ip', '127.0.0.1', '--persist-to', webState,
    '--inspector-port', String(WEB_PORT + 1000),
    '--var', 'SEARCHER_CALLER_KEY:' + agentKey, '--var', 'SF_AUTH_CALLER_KEY:' + agentSfKey, ...secretVars], project, join(tmp, 'web.log'));
  const trustChild = start('node', [wranglerCli, 'dev', '--config', trustDevConfig, '--port', String(TRUST_PORT), '--ip', '127.0.0.1', '--persist-to', trustState,
    '--inspector-port', String(TRUST_PORT + 1000)], join(root, 'tubot-trust-layer'), join(tmp, 'trust.log'));
  const layaChild = start('node', [wranglerCli, 'dev', '--config', layaDevConfig, '--port', String(LAYA_PORT), '--ip', '127.0.0.1', '--persist-to', layaState,
    '--inspector-port', String(LAYA_PORT + 1000)], join(root, 'tubot-laya'), join(tmp, 'laya.log'));
  dumpLogs = () => {
    console.log('--- panel log tail ---\n' + logTail(panelChild));
    console.log('--- sf-auth log tail ---\n' + logTail(sfChild));
    console.log('--- searcher log tail ---\n' + logTail(searcherChild));
    console.log('--- web log tail ---\n' + logTail(webChild));
    console.log('--- trust log tail ---\n' + logTail(trustChild));
    console.log('--- laya log tail ---\n' + logTail(layaChild));
    console.log(`full logs in ${tmp}`);
  };
  await waitForResponse(panelBase + '/api/auth/me', 'panel', panelChild);
  await waitForResponse(sfBase + '/', 'sf-auth', sfChild);
  await waitForResponse(searcherBase + '/', 'searcher', searcherChild);
  await waitForResponse(webBase + '/api/sources', 'web worker', webChild);
  await waitForResponse(trustBase + '/', 'trust-layer', trustChild);
  await waitForResponse(layaBase + '/', 'laya', layaChild);
  console.log('all six workers are up.');

  /* ------------------------------------------------- phase 0: fail closed */
  const noOrg = await api(webBase, '/api/sessions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: YES, actionMode: 'real', tenant: TEAM, subject: 'e2e', channel: 'e2e' }),
  });
  assert.equal(noOrg.status, 400, JSON.stringify(noOrg.body).slice(0, 300));
  assert.match(String(noOrg.body?.error ?? noOrg.text), /SF_ORG_REQUIRED_FOR_REAL_MODE/);
  const badOrg = await api(webBase, '/api/sessions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: YES, actionMode: 'real', sfOrg: 'short', tenant: TEAM, subject: 'e2e', channel: 'e2e' }),
  });
  assert.equal(badOrg.status, 400, JSON.stringify(badOrg.body).slice(0, 300));
  assert.match(String(badOrg.body?.error ?? badOrg.text), /SF_ORG_INVALID/);
  console.log('phase 0 passed (real mode requires a valid org).');
  /* --------------------------------------- linked context per source */
  // Linked (channel-scoped) variables must be supplied at session creation.
  // Identity-typed links get live org ids; the rest get the same benign
  // plumbing dummy the saved-agent suite uses.
  const dummyFor = (t: string) => t === 'boolean' ? true : ['number', 'integer', 'money', 'basis-points'].includes(t) ? 1 : (t === 'object' || t.startsWith('list')) ? {} : 'e2e-test';
  async function linkedFor(sourceId: string) {
    const setup = await api(webBase, `/api/source-setup?source=${encodeURIComponent(sourceId)}&actionMode=real`);
    assert.equal(setup.status, 200, JSON.stringify(setup.body).slice(0, 500));
    assert.ok(setup.body.policyError == null, JSON.stringify(setup.body.policyError ?? null).slice(0, 300));
    const linked: Record<string, unknown> = {};
    for (const v of (setup.body.linkedVariables ?? []) as Array<{ linkedTo: string; type: string; hasDefault: boolean }>) {
      if (v.hasDefault) continue;
      if (v.linkedTo.includes('MessagingEndUserId')) linked[v.linkedTo] = endUserId;
      else if (v.linkedTo.includes('ContactId')) linked[v.linkedTo] = expectedContactId;
      else linked[v.linkedTo] = dummyFor(v.type);
    }
    return linked;
  }
  async function openSession(sourceId: string) {
    const created = await api(webBase, '/api/sessions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: sourceId, actionMode: 'real', sfOrg: orgId, tenant: TEAM, subject: 'e2e', channel: 'e2e', linked: await linkedFor(sourceId) }),
    });
    assert.equal(created.status, 200, JSON.stringify(created.body).slice(0, 500));
    assert.ok(created.body.id, 'session id');
    return created.body.id as string;
  }
  async function sendMessage(sessionId: string, text: string) {
    const sent = await api(webBase, `/api/sessions/${sessionId}/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: crypto.randomUUID(), text }),
    });
    assert.equal(sent.status, 200, JSON.stringify(sent.body).slice(0, 500));
    return sent.body.turn;
  }

  /* ----------------------------------- phase 1: coolagent fails closed */
  // GeneralFAQ is the only topic reachable without email verification, and
  // its knowledge action is not invocable in test2: dispatch must reject
  // with an explicit error and must never fall back to stubs. Everything
  // else in this script sits behind the verification gate, which this test
  // never crosses (no real mail).
  const coolId = await openSession(COOL);
  const coolTurn = await sendMessage(coolId, 'What are the pool hours at the resort?');
  await writeFile(join(tmp, 'turn-cool.json'), JSON.stringify(coolTurn, null, 1));
  // Standard actions have no GET describe route: the searcher POSTs directly
  // (agent-dispatch.ts) and a missing target fails closed as
  // tool_upstream_http_404. Either explicit code proves fail-closed.
  assert.match(JSON.stringify(coolTurn).toLowerCase(), /not_described|target_unsupported|tool_upstream_http_404/,
    'turn must carry the explicit dispatch error, see turn-cool.json');
  assert.deepEqual(turnProvenances(coolTurn), [], 'no stub or live invocation may be recorded for undescribed targets');
  assert.ok(!findActionCall(coolTurn, 'SendEmailVerificationCode') && !findActionCall(coolTurn, 'VerifyCustomer'),
    'coolagent email system must stay out of this turn');
  console.log('phase 1 passed (coolagent fail-closed, explicit error).');

  /* --------------------------------- phase 2: coral fails closed */
  // None of coral's targets exist in test2 (tubot__-namespaced flows/apex,
  // unexposed standard actions): dispatch must reject with an explicit
  // error and must never fall back to stubs.
  const coralId = await openSession(CORAL);
  const coralTurn = await sendMessage(coralId, 'Run a records query: list Contact records.');
  await writeFile(join(tmp, 'turn-coral.json'), JSON.stringify(coralTurn, null, 1));
  // QueryRecords executes natively in the searcher (standard-native.ts):
  // the fresh local D1 has no org_object_catalog rows and the live
  // /sobjects/ fallback (2.7MB on test2) exceeds the sf-auth 1.8MB
  // inspection cap, so discovery fails closed as standard_native_no_catalog.
  // Equally explicit, equally stub-free.
  assert.match(JSON.stringify(coralTurn).toLowerCase(), /not_described|target_unsupported|tool_upstream_http_404|standard_native_no_catalog/,
    'turn must carry the explicit dispatch error, see turn-coral.json');
  assert.deepEqual(turnProvenances(coralTurn), [], 'no stub or live invocation may be recorded for undescribed targets');
  console.log('phase 2 passed (coral fail-closed, explicit error).');

  /* ------------------------------------ phase 3: yes.agent fails closed */
  // The apex targets do not exist in test2: dispatch must reject with an
  // explicit not-described error and must never fall back to stubs.
  const yesId = await openSession(YES);
  const yesStart = Date.now();
  const yesTurn = await sendMessage(yesId, 'search for john and louie');
  const yesMs = Date.now() - yesStart;
  await writeFile(join(tmp, 'turn-yes.json'), JSON.stringify(yesTurn, null, 1));
  assert.match(JSON.stringify(yesTurn).toLowerCase(), /not_described/, 'turn must carry the explicit not-described error, see turn-yes.json');
  assert.deepEqual(turnProvenances(yesTurn), [], 'no stub or live invocation may be recorded for undescribed targets');
  console.log(`phase 3 passed (yes.agent fail-closed, explicit error, ${yesMs}ms).`);

  /* --------------------------------------------- blind D1 verification */
  async function d1Count(cwd: string, binding: string, config: string, persist: string, table: string) {
    const { stdout } = await run('bunx', ['wrangler', 'd1', 'execute', binding, '--local', '--json',
      '--config', config, '--persist-to', persist, '--command', `SELECT COUNT(*) AS n FROM ${table}`], cwd);
    const parsed = JSON.parse(stdout.slice(stdout.indexOf('[')));
    return (parsed[0]?.results?.[0]?.n ?? parsed[0]?.results?.[0]?.['COUNT(*)']) as number;
  }
  const nonces = await d1Count(join(root, '1action-searcher'), 'DB', searcherDevConfig, searcherState, 'salesforce_self_oauth_internal_nonce');
  assert.ok(nonces >= 3, `searcher must have claimed >=3 dispatch nonces, got ${nonces}`);
  const sessions = await d1Count(project, 'STATE', webDevConfig, webState, 'session_registrations');
  assert.ok(sessions >= 3, `web must have registered >=3 sessions, got ${sessions}`);
  console.log(`blind D1 check passed (nonces=${nonces} sessions=${sessions}).`);

  await killAll();
  await cleanupGenConfigs();
  console.log('LIVE REAL DISPATCH PASSED');
} catch (e) {
  console.error('LIVE REAL DISPATCH FAILED:', (e as Error).message);
  dumpLogs();
  await killAll();
  try { await cleanupGenConfigs(); } catch { /* best effort */ }
  process.exit(1);
}

/** Deep-walk a turn for a dispatch invocation record ({action, result:{provenance,status,outputs}}). */
function findActionCall(turn: any, actionId: string): any {
  let found: any = null;
  const walk = (v: any) => {
    if (found || v === null || typeof v !== 'object') return;
    if (Array.isArray(v)) { for (const e of v) walk(e); return; }
    if (v.action === actionId && v.result && typeof v.result === 'object' && v.result.outputs !== undefined) { found = v.result; return; }
    for (const k of Object.keys(v)) walk(v[k]);
  };
  walk(turn);
  return found;
}

/** Every provenance recorded on invocation records in a turn. */
function turnProvenances(turn: any): string[] {
  const out = new Set<string>();
  const walk = (v: any) => {
    if (v === null || typeof v !== 'object') return;
    if (Array.isArray(v)) { for (const e of v) walk(e); return; }
    if (typeof v.action === 'string' && v.result && typeof v.result === 'object' && typeof v.result.provenance === 'string') out.add(v.result.provenance);
    for (const k of Object.keys(v)) walk(v[k]);
  };
  walk(turn);
  return [...out].sort();
}
