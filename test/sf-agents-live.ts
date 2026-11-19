// Live sf-auth saved-agent check: real panel Worker + real sf-auth Worker
// (enforce mode) + real gateway Worker + real local D1s + real retrieved
// Salesforce metadata bytes. No mocks.
//   bun test/sf-agents-live.ts
import { strict as assert } from 'node:assert';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('.', import.meta.url)) + '..';
const root = resolve(project, '..');
// Fixed scope: seeded rows, panel team, and gateway/web tenants must agree.
const TEAM = 'sfsel-team';
const ORG = '00DgK00000bWYCYUA4';
// Users paste the 15-char form from Setup; every selector must canonicalize it.
const ORG15 = ORG.slice(0, 15);
const CHANNEL = 'sfsel-channel-01';
const SEED_FILES: Record<string, string[]> = {
  CoolAgent: [
    'bots/CoolAgent/v1.botVersion-meta.xml',
    'bots/CoolAgent/CoolAgent.bot-meta.xml',
    'genAiPlannerBundles/CoolAgent_v1/CoolAgent_v1.genAiPlannerBundle',
    'genAiPlannerBundles/CoolAgent_v1/agentScript/CoolAgent_v1_definition.agent',
  ],
  Coral_Cloud_Employee_Agent: [
    'bots/Coral_Cloud_Employee_Agent/v1.botVersion-meta.xml',
    'genAiPlannerBundles/Coral_Cloud_Employee_Agent/Coral_Cloud_Employee_Agent.genAiPlannerBundle',
  ],
};
// Suite contract: complete AND incomplete jobs are terminal-usable, so the
// list must carry both. Coral seeds incomplete (warnings-driven, like live).
const SEED_STATUS: Record<string, 'complete' | 'incomplete'> = {
  CoolAgent: 'complete',
  Coral_Cloud_Employee_Agent: 'incomplete',
};

async function portFree(port: number) {
  try { const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1500) }); await res.body?.cancel(); return false; }
  catch { return true; }
}
let PANEL_PORT = 8891, SFAUTH_PORT = 8892, GATEWAY_PORT = 8893, WEB_PORT = 8894;
const quadFree = async () => await portFree(PANEL_PORT) && await portFree(SFAUTH_PORT) && await portFree(GATEWAY_PORT) && await portFree(WEB_PORT) &&
  await portFree(PANEL_PORT + 1000) && await portFree(SFAUTH_PORT + 1000) && await portFree(GATEWAY_PORT + 1000) && await portFree(WEB_PORT + 1000);
for (let i = 0; i < 40 && !(await quadFree()); i++) { PANEL_PORT += 4; SFAUTH_PORT += 4; GATEWAY_PORT += 4; WEB_PORT += 4; }
assert(await quadFree(), 'no free ports');
const panelBase = `http://127.0.0.1:${PANEL_PORT}`;
const sfBase = `http://127.0.0.1:${SFAUTH_PORT}`;
const gatewayBase = `http://127.0.0.1:${GATEWAY_PORT}`;
const webBase = `http://127.0.0.1:${WEB_PORT}`;
const testSecret = randomBytes(24).toString('hex');
const sfKey = randomBytes(32).toString('hex');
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

/** Any HTTP response (any status) proves the worker is up; network errors retry. */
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

/** Polls until the endpoint answers one exact status (proves boot + behavior). */
async function waitForStatus(url: string, want: number, label: string, init?: RequestInit, child?: ChildProcess, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (child?.exitCode !== null && child?.exitCode !== undefined) {
      throw new Error(`${label} exited during startup (code ${child.exitCode}):\n${logTail(child)}`);
    }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000), ...init });
      await res.body?.cancel().catch(() => {});
      if (res.status === want) return;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`TIMEOUT waiting for ${label} status ${want}:\n${child ? logTail(child) : '(no log)'}`);
    await Bun.sleep(1000);
  }
}

const idem = () => 'sha256:' + randomBytes(32).toString('hex');

async function api(base: string, path: string, init: RequestInit = {}) {
  const res = await fetch(base + path, init);
  const text = await res.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { /* keep raw */ }
  return { status: res.status, body, text };
}
const authed = (token: string, extra: Record<string, string> = {}) => ({
  Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...extra,
});

async function d1Json(config: string, persist: string, db: string, sql: string, cwd: string) {
  const { stdout } = await run('bunx', ['wrangler', 'd1', 'execute', db, '--local', '--config', config, '--persist-to', persist, '--command', sql, '--json'], cwd);
  const parsed = JSON.parse(stdout.slice(stdout.indexOf('[')));
  return parsed[0].results as Record<string, unknown>[];
}

const tmp = await mkdtemp(join(tmpdir(), 'agentcode-sfagents-'));

async function sweepStale() {
  const tmpPattern = tmp.slice(0, -1) + '[' + tmp.slice(-1) + ']';
  const patterns = [tmpPattern, 'entry=127.0.0.1:8[89][0-9][0-9]'];
  for (let port = 8891; port <= 8991; port++) patterns.push('por[t] ' + port);
  for (const pattern of patterns) {
    try {
      const proc = Bun.spawn(['pkill', '-9', '-f', pattern], { stdout: 'ignore', stderr: 'ignore' });
      await proc.exited;
    } catch { /* nothing to kill */ }
  }
  try {
    const proc = Bun.spawn(['ss', '-ltnp'], { stdout: 'pipe', stderr: 'ignore' });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    const victims = new Set<string>();
    for (const line of out.split('\n')) {
      if (!line.includes('workerd')) continue;
      const port = Number(line.match(/:(\d+)\s/)?.[1] ?? 0);
      const inRange = (port >= 8891 && port <= 8991) ||
        [PANEL_PORT, SFAUTH_PORT, GATEWAY_PORT, WEB_PORT].includes(port - 1000);
      if (inRange) for (const pid of line.matchAll(/pid=(\d+)/g)) victims.add(pid[1]);
    }
    for (const pid of victims) { try { process.kill(Number(pid), 'SIGKILL'); } catch { /* raced exit */ } }
  } catch { /* ss unavailable */ }
  await Bun.sleep(1000);
}
await sweepStale();
console.log(`sf-agents ports: panel=${PANEL_PORT} sfauth=${SFAUTH_PORT} gateway=${GATEWAY_PORT} web=${WEB_PORT} state=${tmp}`);
// Killing the node parent can orphan its workerd grandchild, which keeps the
// port (and local-D1 locks) forever; the next spawn on the same port then
// hangs instead of booting. Reap our exact ports (E2E quad only, never 3107)
// and wait until they accept nothing before rebinding.
async function reapPort(port: number) {
  try {
    const proc = Bun.spawn(['ss', '-ltnp'], { stdout: 'pipe', stderr: 'ignore' });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    const onPort = new RegExp(`:${port}\\s`);
    for (const line of out.split('\n')) {
      if (!line.includes('workerd') || !onPort.test(line)) continue;
      for (const pid of line.matchAll(/pid=(\d+)/g)) { try { process.kill(Number(pid[1]), 'SIGKILL'); } catch { /* raced exit */ } }
    }
  } catch { /* ss unavailable */ }
}
async function waitPortFree(port: number, label: string, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await portFree(port)) return;
    await reapPort(port);
    if (Date.now() > deadline) throw new Error(`TIMEOUT waiting for port ${port} (${label}) to free`);
    await Bun.sleep(500);
  }
}
let dumpLogs = () => {};

/** Seed SQL from the repo's real retrieved-agent corpus, in sf-auth's own
 * chunk format (48KB chunks, hex sha256). Manifest carries seeded provenance. */
function seedSql(): string {
  const corpusRoot = join(project, 'agents-example-2/retrieved-agent-definitions');
  const stmts: string[] = [];
  const now = Date.now();
  const q = (s: string) => "'" + s.replace(/'/g, "''") + "'";
  for (const [agent, paths] of Object.entries(SEED_FILES)) {
    const jobId = crypto.randomUUID();
    const jobStatus = SEED_STATUS[agent];
    const files = paths.map((p) => {
      const bytes = readFileSync(join(corpusRoot, p));
      return { path: p, sha: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, bytes };
    });
    const manifest = JSON.stringify({
      schemaVersion: 1, agentName: agent, orgId: ORG, apiVersion: '65.0',
      extractedAt: new Date(now).toISOString(), status: jobStatus, versions: [],
      components: [{ type: 'Bot', fullName: agent }], dependencies: [],
      excludedFlowApexReferences: [],
      warnings: jobStatus === 'incomplete' ? ['Prompt metadata is unavailable to the extraction user'] : [],
      files: files.map((f) => ({ path: f.path, sha256: f.sha, byte_size: f.size })),
      seeded: true, seedSource: 'agentcode/agents-example-2/retrieved-agent-definitions',
    });
    stmts.push(`INSERT INTO sf_agent_snapshot_job(id,team_id,org_id,channel_id,agent_name,status,state_json,manifest_json,created_at,updated_at,lease_until) VALUES(${q(jobId)},${q(TEAM)},${q(ORG)},${q(CHANNEL)},${q(agent)},${q(jobStatus)},'{}',${q(manifest)},${now},${now},0);`);
    stmts.push(`INSERT OR IGNORE INTO panel_salesforce_channels(team_id,org_id,channel_id,created_at,updated_at) VALUES(${q(TEAM)},${q(ORG)},${q(CHANNEL)},${now},${now});`);
    for (const f of files) {
      stmts.push(`INSERT INTO sf_agent_snapshot_file(team_id,org_id,channel_id,job_id,path,sha256,byte_size) VALUES(${q(TEAM)},${q(ORG)},${q(CHANNEL)},${q(jobId)},${q(f.path)},${q(f.sha)},${f.size});`);
      for (let off = 0, idx = 0; off < f.bytes.length; off += 48000, idx++) {
        stmts.push(`INSERT INTO sf_agent_snapshot_chunk(team_id,org_id,channel_id,job_id,path,chunk_index,content) VALUES(${q(TEAM)},${q(ORG)},${q(CHANNEL)},${q(jobId)},${q(f.path)},${idx},x'${f.bytes.subarray(off, off + 48000).toString('hex')}');`);
      }
    }
  }
  return stmts.join('\n');
}

try {
  /* ------------------------------------------------------- state and seed */
  const panelState = join(tmp, 'panel-state');
  const sfState = join(tmp, 'sf-state');
  const gatewayState = join(tmp, 'gateway-state');
  const gatewayState2 = join(tmp, 'gateway-state-2');
  const webState = join(tmp, 'web-state');
  await mkdir(panelState, { recursive: true });
  await mkdir(sfState, { recursive: true });
  await mkdir(gatewayState, { recursive: true });
  await mkdir(gatewayState2, { recursive: true });
  await mkdir(webState, { recursive: true });
  const panelConfig = join(tmp, 'wrangler.panel.jsonc');
  await writeFile(panelConfig, JSON.stringify({
    name: 'tubot-new-panel-sfagents-test',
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
  // Separate wrangler dev processes auto-link service bindings by worker name,
  // so a developer's running stack would poison this run (and vice versa).
  // Generated per-run configs give sf-auth a unique service name on both ends.
  // Configs live in tmp (no .dev.vars beside them), so per-run --var keys are
  // the only secrets each worker sees.
  const stripJsonc = (text: string) => text.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  const sfService = 'tubot-sf-auth-e2e-' + randomBytes(4).toString('hex');
  async function genConfig(src: string, patch: (c: any) => void) {
    const dir = dirname(src);
    const cfg = JSON.parse(stripJsonc(await readFile(src, 'utf8')));
    const abs = (p: string) => isAbsolute(p) ? p : join(dir, p);
    if (typeof cfg.main === 'string') cfg.main = abs(cfg.main);
    // Bundling needs the tsconfig path aliases (@agentscript/*), but wrangler
    // rejects a tsconfig outside the config root: copy it next to the
    // generated config with an absolutized extends (single level is all the
    // repo uses) and reference it by bare filename.
    if (typeof cfg.tsconfig === 'string') {
      const origTs = abs(cfg.tsconfig);
      const ts = JSON.parse(stripJsonc(await readFile(origTs, 'utf8')));
      if (typeof ts.extends === 'string' && !isAbsolute(ts.extends)) ts.extends = join(dirname(origTs), ts.extends);
      const tsOut = 'tsconfig.gen.' + randomBytes(2).toString('hex') + '.json';
      await writeFile(join(tmp, tsOut), JSON.stringify(ts));
      cfg.tsconfig = tsOut;
    }
    if (cfg.assets && typeof cfg.assets.directory === 'string') cfg.assets.directory = abs(cfg.assets.directory);
    for (const d1 of cfg.d1_databases ?? []) if (typeof d1.migrations_dir === 'string') d1.migrations_dir = abs(d1.migrations_dir);
    patch(cfg);
    const out = join(tmp, 'wrangler.gen.' + randomBytes(2).toString('hex') + '.jsonc');
    await writeFile(out, JSON.stringify(cfg));
    return out;
  }
  const pointSfAuth = (c: any) => { for (const s of c.services ?? []) if (s.binding === 'SF_AUTH') s.service = sfService; };
  const sfDevConfig = await genConfig(join(root, 'tubot-sf-auth/wrangler.jsonc'), (c) => { c.name = sfService; });
  const gwDevConfig = await genConfig(join(project, 'wrangler.jsonc'), pointSfAuth);
  const webDevConfig = await genConfig(join(project, 'wrangler.web.jsonc'), pointSfAuth);
  console.log('Per-run sf-auth service:', sfService);
  // Generated configs live in tmp (no .dev.vars beside them), so forward the
  // non-sf secrets each worker needs. The caller keys stay per-run random.
  const devVars = await readFile(join(project, '.dev.vars'), 'utf8');
  const unq = (v: string) => v.trim().replace(/^"|"$/g, '');
  const stateKey = unq(devVars.match(/^AGENTCODE_STATE_KEY=(.+)$/m)?.[1] ?? '');
  const googleKey = unq(devVars.match(/^GOOGLE_API_KEY=(.+)$/m)?.[1] ?? '');
  const groqKey = unq(devVars.match(/^GROQ_API_KEY=(.+)$/m)?.[1] ?? '');
  assert.ok(/^[0-9a-f]{64}$/i.test(stateKey), 'AGENTCODE_STATE_KEY must be 64 hex in agentcode/.dev.vars');
  assert.ok(googleKey.length > 0, 'GOOGLE_API_KEY must be set in agentcode/.dev.vars');
  assert.ok(groqKey.length > 0, 'GROQ_API_KEY must be set in agentcode/.dev.vars');
  const secretVars = ['--var', 'AGENTCODE_STATE_KEY:' + stateKey, '--var', 'GOOGLE_API_KEY:' + googleKey, '--var', 'GROQ_API_KEY:' + groqKey];
  await run('bunx', ['wrangler', 'd1', 'migrations', 'apply', 'DB', '--local', '--config', panelConfig, '--persist-to', panelState], join(root, 'tubot-new-panel'));
  // sf-auth shares its D1 with the panel in real envs; three tables (team,
  // oauth_token, salesforce_auth_credential) come from panel migrations. This
  // isolated local DB shims the empty tables so sf-auth migrations apply;
  // snapshot paths never touch them (0008 drops the credential table again).
  // The panel channel tables are shimmed with their real final DDL (panel
  // 0001 + 0006 + 0008) because sf-auth 0010/0011 index them; without the
  // tables the index-only migrations fail on an isolated DB.
  const sfConfig = join(root, 'tubot-sf-auth/wrangler.jsonc');
  const sfRoot = join(root, 'tubot-sf-auth');
  await run('bunx', ['wrangler', 'd1', 'execute', 'DB', '--local', '--config', sfConfig, '--persist-to', sfState, '--command', 'CREATE TABLE IF NOT EXISTS team(id TEXT PRIMARY KEY)'], sfRoot);
  await run('bunx', ['wrangler', 'd1', 'execute', 'DB', '--local', '--config', sfConfig, '--persist-to', sfState, '--command', 'CREATE TABLE IF NOT EXISTS oauth_token(id TEXT PRIMARY KEY)'], sfRoot);
  await run('bunx', ['wrangler', 'd1', 'execute', 'DB', '--local', '--config', sfConfig, '--persist-to', sfState, '--command', 'CREATE TABLE IF NOT EXISTS salesforce_auth_credential(team_id TEXT NOT NULL, org_id TEXT NOT NULL, channel_id TEXT NOT NULL, instance_url TEXT NOT NULL, client_id TEXT NOT NULL, client_secret_cipher TEXT NOT NULL, client_secret_iv TEXT NOT NULL, integration_user_id TEXT NOT NULL, channel_secret_hash TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (team_id, org_id, channel_id))'], sfRoot);
  await run('bunx', ['wrangler', 'd1', 'execute', 'DB', '--local', '--config', sfConfig, '--persist-to', sfState, '--command', 'CREATE TABLE IF NOT EXISTS panel_salesforce_channels(team_id TEXT NOT NULL, org_id TEXT NOT NULL, channel_id TEXT NOT NULL, instance_url TEXT, integration_user_id TEXT, integration_username TEXT, is_sandbox INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, client_id TEXT, PRIMARY KEY(team_id, org_id, channel_id))'], sfRoot);
  await run('bunx', ['wrangler', 'd1', 'execute', 'DB', '--local', '--config', sfConfig, '--persist-to', sfState, '--command', 'CREATE TABLE IF NOT EXISTS panel_salesforce_execution_users(team_id TEXT NOT NULL, org_id TEXT NOT NULL, channel_id TEXT NOT NULL, integration_user_id TEXT NOT NULL, client_id TEXT, client_secret TEXT, is_primary INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, PRIMARY KEY(team_id, org_id, channel_id, integration_user_id))'], sfRoot);
  await run('bunx', ['wrangler', 'd1', 'migrations', 'apply', 'DB', '--local', '--config', sfConfig, '--persist-to', sfState], sfRoot);
  await run('bunx', ['wrangler', 'd1', 'migrations', 'apply', 'STATE', '--local', '--config', join(project, 'wrangler.jsonc'), '--persist-to', gatewayState], project);
  // Phase-1 gateway gets its own state: rebinding a SIGKILLed worker's
  // persist dir hangs the new instance at "Establishing remote connection".
  await run('bunx', ['wrangler', 'd1', 'migrations', 'apply', 'STATE', '--local', '--config', join(project, 'wrangler.jsonc'), '--persist-to', gatewayState2], project);
  await run('bunx', ['wrangler', 'd1', 'migrations', 'apply', 'STATE', '--local', '--config', join(project, 'wrangler.web.jsonc'), '--persist-to', webState], project);
  const seedPath = join(tmp, 'seed.sql');
  await writeFile(seedPath, seedSql());
  await run('bunx', ['wrangler', 'd1', 'execute', 'DB', '--local', '--config', sfConfig, '--persist-to', sfState, '--file', seedPath], sfRoot);
  const seeded = await d1Json(sfConfig, sfState, 'DB', 'SELECT COUNT(*) AS n FROM sf_agent_snapshot_job', sfRoot);
  assert.equal(Number(seeded[0].n), 2, 'seed must insert exactly two snapshot jobs');
  console.log('D1 migrated + seeded (2 snapshot jobs from retrieved corpus).');

  /* ------------------------------------------------------------- workers */
  const wranglerCli = join(project, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  // All workers run under node with the pinned CLI: under bunx, .dev.vars wins
  // over --var, so a developer key silently overrides the per-run test keys.
  const panelChild = start('node', [wranglerCli, 'dev', '--config', panelConfig, '--port', String(PANEL_PORT), '--ip', '127.0.0.1', '--persist-to', panelState,
    '--inspector-port', String(PANEL_PORT + 1000),
    '--var', 'TEST_AUTH_SECRET:' + testSecret, '--var', 'SESSION_SECRET:' + randomBytes(32).toString('hex'),
    '--var', 'KINDE_CLIENT_ID:sfagents-test', '--var', 'KINDE_CLIENT_SECRET:sfagents-test'], join(root, 'tubot-new-panel'), join(tmp, 'panel.log'));
  // sf-auth runs in enforce mode: no AUTH_RPC_WARN_MODE, no legacy flag.
  const sfChild = start('node', [wranglerCli, 'dev', '--config', sfDevConfig, '--port', String(SFAUTH_PORT), '--ip', '127.0.0.1', '--persist-to', sfState,
    '--inspector-port', String(SFAUTH_PORT + 1000),
    '--var', 'AUTH_CALLER_KEY_AGENTCODE:' + sfKey], join(root, 'tubot-sf-auth'), join(tmp, 'sfauth.log'));
  await waitFor(panelBase + '/api/auth/me', 'panel', panelChild);
  await waitForResponse(sfBase + '/', 'sf-auth', sfChild);
  console.log('Panel and sf-auth Workers are up.');
  const login = await api(panelBase, '/api/auth/test-login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ test_secret: testSecret, user_id: 'sf_user', team_id: TEAM, team_name: 'SF Agents Team', scope: 'read write' }),
  });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const token: string = login.body.access_token;
  assert.ok(token.startsWith('pnl_at_'));

  /* ------------------------------------------- phase 0: fail closed, no key */
  const gw0Child = start('node', [wranglerCli, 'dev', '--config', gwDevConfig, '--port', String(GATEWAY_PORT), '--ip', '127.0.0.1', '--persist-to', gatewayState,
    '--inspector-port', String(GATEWAY_PORT + 1000),
    '--var', 'PANEL_BASE_URL:' + panelBase,
    // Fail-closed means NO key: override .dev.vars explicitly, otherwise a
    // developer .dev.vars key plus wrangler's cross-process service auto-link
    // can complete the sf-auth chain and this leg returns 200, not 503.
    '--var', 'SF_AUTH_CALLER_KEY:'], project, join(tmp, 'gateway0.log'));
  const gw0url = gatewayBase + '/v1/sf-agents?org=' + ORG;
  await waitForStatus(gw0url, 503, 'gateway without sf key', { headers: authed(token) }, gw0Child);
  const noKeyList = await api(gatewayBase, '/v1/sf-agents?org=' + ORG, { headers: authed(token) });
  assert.equal(noKeyList.status, 503, JSON.stringify(noKeyList.body));
  const noKeyCreate = await api(gatewayBase, '/v1/sessions', {
    method: 'POST', headers: authed(token, { 'Idempotency-Key': idem() }),
    body: JSON.stringify({ sfAuth: { org: ORG, agent: 'CoolAgent' }, subject: 'nokey', channel: 'curl' }),
  });
  assert.equal(noKeyCreate.status, 503, JSON.stringify(noKeyCreate.body));
  console.log('Fail-closed without SF_AUTH_CALLER_KEY passed (503 list + create).');
  gw0Child.kill('SIGTERM');
  await Bun.sleep(2000);
  gw0Child.kill('SIGKILL');

  /* -------------------------------------------------------------- web leg */
  const webChild = start('node', [wranglerCli, 'dev', '--config', webDevConfig, '--port', String(WEB_PORT), '--ip', '127.0.0.1', '--persist-to', webState,
    '--inspector-port', String(WEB_PORT + 1000),
    '--var', 'SF_AUTH_CALLER_KEY:' + sfKey, ...secretVars], project, join(tmp, 'web.log'));
  dumpLogs = () => {
    console.log('--- panel log tail ---\n' + logTail(panelChild));
    console.log('--- sf-auth log tail ---\n' + logTail(sfChild));
    console.log('--- web log tail ---\n' + logTail(webChild));
    console.log(`full logs in ${tmp}`);
  };
  await waitFor(webBase + '/api/sources', 'web worker', webChild);
  const webList = await api(webBase, `/api/sf-agents?org=${ORG}&team=${TEAM}`);
  assert.equal(webList.status, 200, JSON.stringify(webList.body));
  assert.equal(webList.body.agents.length, 2);
  assert.deepEqual(
    webList.body.agents.map((a: { agentName: string; status: string }) => a.agentName + ':' + a.status).sort(),
    ['CoolAgent:complete', 'Coral_Cloud_Employee_Agent:incomplete']);
  assert.equal((await api(webBase, `/api/sf-agents?org=${ORG}`)).status, 400);
  assert.equal((await api(webBase, `/api/sf-agents?org=short&team=${TEAM}`)).status, 400);
  // 15-char org canonicalizes through the full signed chain (same rows).
  const webList15 = await api(webBase, `/api/sf-agents?org=${ORG15}&team=${TEAM}`);
  assert.equal(webList15.status, 200, JSON.stringify(webList15.body));
  assert.deepEqual(
    webList15.body.agents.map((a: { agentName: string; status: string }) => a.agentName + ':' + a.status).sort(),
    ['CoolAgent:complete', 'Coral_Cloud_Employee_Agent:incomplete']);
  console.log('Web GET /api/sf-agents passed (18-char, 15-char, validation).');
  // Team resolution for the sandbox tenant picker (15-char in, canonical out).
  const webTeams = await api(webBase, `/api/sf-org-teams?org=${ORG15}`);
  assert.equal(webTeams.status, 200, JSON.stringify(webTeams.body));
  assert.equal(webTeams.body.org, ORG);
  assert.deepEqual(webTeams.body.teams, [TEAM]);
  assert.equal((await api(webBase, `/api/sf-org-teams?org=short`)).status, 400);
  const noTeams = await api(webBase, `/api/sf-org-teams?org=00Daa0000000001EAA`);
  assert.equal(noTeams.status, 200, JSON.stringify(noTeams.body));
  assert.deepEqual(noTeams.body.teams, []);
  console.log('Web GET /api/sf-org-teams passed (resolve, 400, empty).');
  // Linked context the real agent requires, learned via source-setup (same
  // snapshot both workers read). Typed dummies mirror the setup form.
  const setup = await api(webBase, `/api/source-setup?sfOrg=${ORG}&sfAgent=CoolAgent&team=${TEAM}&actionMode=console`);
  assert.equal(setup.status, 200, JSON.stringify(setup.body).slice(0, 400));
  assert.ok(String(setup.body.source).startsWith(`sf-auth/${ORG}/CoolAgent@`), setup.body.source);
  const linkedNames = (setup.body.linkedVariables as Array<{ linkedTo: string }>).map((v) => v.linkedTo);
  assert.equal(linkedNames.length, 5, JSON.stringify(linkedNames));
  assert.ok(linkedNames.includes('@MessagingSession.MessagingEndUserId'), JSON.stringify(linkedNames));
  const dummyFor = (t: string) => t === 'boolean' ? true : ['number', 'integer', 'money', 'basis-points'].includes(t) ? 1 : (t === 'object' || t.startsWith('list')) ? {} : 'e2e-test';
  const linked: Record<string, unknown> = {};
  for (const v of setup.body.linkedVariables as Array<{ linkedTo: string; type: string; hasDefault: boolean }>) {
    if (!v.hasDefault) linked[v.linkedTo] = dummyFor(v.type);
  }
  console.log('Web source-setup for snapshot passed; linked:', Object.keys(linked).join(','));

  /* ------------------------------------------------- phase 1: signed path */
  await waitPortFree(GATEWAY_PORT, 'gateway rebinding');
  await waitPortFree(GATEWAY_PORT + 1000, 'gateway inspector rebinding');
  const gatewayChild = start('node', [wranglerCli, 'dev', '--config', gwDevConfig, '--port', String(GATEWAY_PORT), '--ip', '127.0.0.1', '--persist-to', gatewayState2,
    '--inspector-port', String(GATEWAY_PORT + 1000),
    '--var', 'PANEL_BASE_URL:' + panelBase, '--var', 'SF_AUTH_CALLER_KEY:' + sfKey, ...secretVars], project, join(tmp, 'gateway.log'));
  dumpLogs = () => {
    console.log('--- panel log tail ---\n' + logTail(panelChild));
    console.log('--- sf-auth log tail ---\n' + logTail(sfChild));
    console.log('--- gateway log tail ---\n' + logTail(gatewayChild));
    console.log('--- web log tail ---\n' + logTail(webChild));
    console.log(`full logs in ${tmp}`);
  };
  await waitForStatus(gatewayBase + '/v1/sf-agents?org=' + ORG, 200, 'gateway sf chain', { headers: authed(token) }, gatewayChild);
  console.log('Gateway is up with a connected, signed sf-auth chain.');

  /* ------------------------------------------------------- list endpoint */
  assert.equal((await api(gatewayBase, '/v1/sf-agents?org=' + ORG)).status, 401);
  assert.equal((await api(gatewayBase, '/v1/sf-agents?org=short', { headers: authed(token) })).status, 400);
  assert.equal((await api(gatewayBase, '/v1/sf-agents', { headers: authed(token) })).status, 400);
  const listed = await api(gatewayBase, '/v1/sf-agents?org=' + ORG, { headers: authed(token) });
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.agents.length, 2);
  const names = listed.body.agents.map((a: { agentName: string }) => a.agentName).sort();
  assert.deepEqual(names, ['CoolAgent', 'Coral_Cloud_Employee_Agent']);
  // Incomplete jobs list alongside complete ones (same shape): both are
  // terminal-usable, so dropping either misbinds suite auto-select.
  assert.ok(listed.body.agents.every((a: { status: string; jobId: string; updatedAt: number }) =>
    (a.status === 'complete' || a.status === 'incomplete') && typeof a.jobId === 'string' && typeof a.updatedAt === 'number'));
  const byName = Object.fromEntries(listed.body.agents.map((a: { agentName: string; status: string }) => [a.agentName, a.status]));
  assert.deepEqual(byName, { CoolAgent: 'complete', Coral_Cloud_Employee_Agent: 'incomplete' });
  const listed15 = await api(gatewayBase, '/v1/sf-agents?org=' + ORG15, { headers: authed(token) });
  assert.equal(listed15.status, 200, JSON.stringify(listed15.body));
  assert.deepEqual(listed15.body.agents.map((a: { agentName: string }) => a.agentName).sort(), ['CoolAgent', 'Coral_Cloud_Employee_Agent']);
  console.log('GET /v1/sf-agents passed (auth, validation, 15-char, complete + incomplete seeded agents).');

  /* ----------------------------------------------------- create endpoint */
  const conflict = await api(gatewayBase, '/v1/sessions', {
    method: 'POST', headers: authed(token, { 'Idempotency-Key': idem() }),
    body: JSON.stringify({ agentScript: 'examples/runtime-status/status.agent', sfAuth: { org: ORG, agent: 'CoolAgent' }, subject: 'x', channel: 'curl' }),
  });
  assert.equal(conflict.status, 400, JSON.stringify(conflict.body));
  const missingAgent = await api(gatewayBase, '/v1/sessions', {
    method: 'POST', headers: authed(token, { 'Idempotency-Key': idem() }),
    body: JSON.stringify({ sfAuth: { org: ORG }, subject: 'x', channel: 'curl' }),
  });
  assert.equal(missingAgent.status, 400, JSON.stringify(missingAgent.body));
  const unknown = await api(gatewayBase, '/v1/sessions', {
    method: 'POST', headers: authed(token, { 'Idempotency-Key': idem() }),
    body: JSON.stringify({ sfAuth: { org: ORG, agent: 'NoSuchAgent' }, subject: 'x', channel: 'curl' }),
  });
  assert.equal(unknown.status, 404, JSON.stringify(unknown.body));
  console.log('Session-create validation passed (conflict 400, missing agent 400, unknown 404).');

  const created = await api(gatewayBase, '/v1/sessions', {
    method: 'POST', headers: authed(token, { 'Idempotency-Key': idem() }),
    body: JSON.stringify({ sfAuth: { org: ORG, agent: 'CoolAgent' }, actionMode: 'console', mockWait: true, subject: 'sf-tester', channel: 'curl', linked }),
  });
  assert.equal(created.status, 201, JSON.stringify(created.body).slice(0, 600));
  assert.ok(String(created.body.agentScript).startsWith(`sf-auth/${ORG}/CoolAgent@`), created.body.agentScript);
  assert.ok(String(created.body.bundle?.source ?? '').endsWith('genAiPlannerBundles/CoolAgent_v1/agentScript/CoolAgent_v1_definition.agent'), JSON.stringify(created.body.bundle));
  console.log('Session create from D1 snapshot passed:', created.body.agentScript, 'source=' + created.body.bundle?.source);
  const updated1 = await d1Json(join(project, 'wrangler.jsonc'), gatewayState2, 'STATE', "SELECT updated FROM gateway_bundles WHERE source_id LIKE 'sf-auth/%'", project);
  assert.equal(updated1.length, 1);
  const created2 = await api(gatewayBase, '/v1/sessions', {
    method: 'POST', headers: authed(token, { 'Idempotency-Key': idem() }),
    body: JSON.stringify({ sfAuth: { org: ORG, agent: 'CoolAgent' }, actionMode: 'console', mockWait: true, subject: 'sf-tester2', channel: 'curl', linked }),
  });
  assert.equal(created2.status, 201, JSON.stringify(created2.body).slice(0, 600));
  assert.deepEqual(created2.body.bundle, created.body.bundle);
  const updated2 = await d1Json(join(project, 'wrangler.jsonc'), gatewayState2, 'STATE', "SELECT updated FROM gateway_bundles WHERE source_id LIKE 'sf-auth/%'", project);
  assert.equal(updated2[0].updated, updated1[0].updated, 'second create must hit the bundle cache (no rewrite)');
  console.log('Bundle cache hit on second create passed.');

  /* ------------------------------------------------------ blind D1 checks */
  const tenantToken = createHmac('sha256', stateKey).update(TEAM).digest('hex');
  const sessions = await d1Json(join(project, 'wrangler.jsonc'), gatewayState2, 'STATE', `SELECT COUNT(*) AS n FROM sessions WHERE tenant = '${tenantToken}'`, project);
  assert.equal(Number(sessions[0].n), 2, 'both sf sessions must persist in D1');
  const bundles = await d1Json(join(project, 'wrangler.jsonc'), gatewayState2, 'STATE', "SELECT source_id, updated FROM gateway_bundles WHERE source_id LIKE 'sf-auth/%'", project);
  assert.equal(bundles.length, 1, 'one cached bundle for the snapshot source');
  assert.ok(String(bundles[0].source_id).startsWith(`sf-auth/${ORG}/CoolAgent@`));
  console.log('Blind D1 verification passed (2 sessions, 1 cached sf bundle).');

  /* --------------------------------------------------- web session create */
  const webConflict = await api(webBase, '/api/sessions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: 'examples/runtime-status/status.agent', sfAuth: { org: ORG, agent: 'CoolAgent' }, tenant: TEAM }),
  });
  assert.equal(webConflict.status, 400, JSON.stringify(webConflict.body));
  const webCreated = await api(webBase, '/api/sessions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sfAuth: { org: ORG, agent: 'CoolAgent' }, tenant: TEAM, subject: 'websf', channel: 'web', timeZone: 'UTC', actionMode: 'console', mockWait: true, linked }),
  });
  assert.equal(webCreated.status, 200, JSON.stringify(webCreated.body).slice(0, 600));
  assert.ok(String(webCreated.body.bundle?.source ?? '').endsWith('genAiPlannerBundles/CoolAgent_v1/agentScript/CoolAgent_v1_definition.agent'), JSON.stringify(webCreated.body.bundle));
  console.log('Web POST /api/sessions with sfAuth passed, source=' + webCreated.body.bundle?.source);
  const webSessions = await d1Json(join(project, 'wrangler.web.jsonc'), webState, 'STATE', `SELECT COUNT(*) AS n FROM sessions WHERE tenant = '${tenantToken}'`, project);
  assert.equal(Number(webSessions[0].n), 1, 'web sf session must persist in D1');
  console.log('SF-AGENTS LIVE: ALL CHECKS PASSED');
} catch (e) {
  dumpLogs();
  throw e;
} finally {
  for (const child of children) child.kill('SIGTERM');
  await Bun.sleep(2000);
  for (const child of children) child.kill('SIGKILL');
  await sweepStale();
}
