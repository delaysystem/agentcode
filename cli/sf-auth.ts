import { assertCallerKey, assertOrgId, signRpcArgs, type RpcSignedEnvelope } from './sf-auth-sign.ts';
import type { CorpusSource } from '../web/corpora.gen.ts';

/** Minimal tenant scope for snapshot readers: org ids are globally unique,
 * the channel is only a credential route, so readers span the (team, org) pair. */
export interface SfAuthScope { teamId: string; orgId: string }
export interface SfAgentSummary { agentName: string; jobId: string; status: string; updatedAt: number }
export interface SfAgentFile { path: string; sha256: string; byteSize: number; content: string }
export interface SfAgentSnapshot { agentName: string; jobId: string; sha: string; manifest: unknown; files: SfAgentFile[] }

/** Canonical 15-to-18 Salesforce id suffix alphabet (checksum encoding). */
const SF_ID_SUFFIX_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ012345';
/** Checksum structure: three 5-char blocks; block bit i is set when char i
 * is uppercase A-Z (char codes 65-90), selecting one suffix char per block. */
const SF_ID_BLOCKS = 3;
const SF_ID_BLOCK_SIZE = 5;
const SF_ID_UPPER_A = 65;
const SF_ID_UPPER_Z = 90;

/** Canonicalizes a Salesforce org id to its 18-char form. sf-auth stores
 * 18-char ids and matches them exactly, but Setup shows both forms and users
 * paste the 15-char one — without this the lookup silently finds nothing.
 * The 15-char prefix is the record identity, so the suffix is always
 * recomputed (an 18-char input with a wrong suffix still maps correctly). */
export function normalizeOrgId(org: unknown): string {
  const id = assertOrgId(org);
  const prefix = id.slice(0, SF_ID_BLOCKS * SF_ID_BLOCK_SIZE);
  let suffix = '';
  for (let block = 0; block < SF_ID_BLOCKS; block++) {
    let flags = 0;
    for (let i = 0; i < SF_ID_BLOCK_SIZE; i++) {
      const c = prefix.charCodeAt(block * SF_ID_BLOCK_SIZE + i);
      if (c >= SF_ID_UPPER_A && c <= SF_ID_UPPER_Z) flags += 1 << i;
    }
    suffix += SF_ID_SUFFIX_CHARS[flags];
  }
  return prefix + suffix;
}

/** Wire shape of the TubotSfAuthEntrypoint snapshot methods (trailing signed envelope). */
export interface SfAuthBinding {
  listAgentSnapshots(scope: SfAuthScope, signed: RpcSignedEnvelope): Promise<SfAgentSummary[]>;
  getAgentSnapshot(scope: SfAuthScope, agentName: string, signed: RpcSignedEnvelope): Promise<SfAgentSnapshot>;
  /** Scopeless inventory: the envelope org selects the org, wire arity is just (signed). */
  listConnectedOrgs(signed: RpcSignedEnvelope): Promise<Array<{ teamId: string; orgId: string; channelId: string }>>;
  /** Scopeless snapshot-team inventory: distinct teams holding ready
   * snapshots for the envelope org (covers teams with no channel row). */
  listSnapshotTeams(signed: RpcSignedEnvelope): Promise<string[]>;
}
export interface SfAuthBindings { SF_AUTH?: SfAuthBinding }

function assertScope(scope: unknown): SfAuthScope {
  const s = scope as SfAuthScope | undefined;
  if (!s || typeof s.teamId !== 'string' || s.teamId.length === 0 || s.teamId.length > 128) {
    throw new Error('rpc_scope_not_configured');
  }
  return { teamId: s.teamId, orgId: normalizeOrgId(s.orgId) };
}

/** Timeout-only bound: application errors (401/404/413/503 codes) pass through
 * untouched so callers can map them; only hangs become SF_AUTH_RPC_TIMEOUT. */
async function withTimeout<T>(operation: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('SF_AUTH_RPC_TIMEOUT')), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

/**
 * Single choke point for tubot-sf-auth snapshot RPC. Every method signs its
 * positional business args and appends the envelope as the trailing 'signed'
 * arg. The envelope org is bound to the scope-first arg every method takes.
 * Throws synchronously on a missing/short key, so no unsigned RPC can be sent.
 * Only timeouts retry, with a FRESH envelope per attempt (nonces are
 * single-use); snapshot reads are idempotent. Application errors never retry.
 * Never Proxy-wrap the binding: Proxy-wrapped RPC stubs break dispatch live
 * (1101) — explicit methods only.
 */
export function signedAuthBinding(binding: SfAuthBinding, key: string, opts?: { timeoutMs?: number }) {
  assertCallerKey(key);
  const timeoutMs = opts?.timeoutMs ?? 30000;
  const wire = binding as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const call = async <T>(method: string, businessArgs: unknown[]): Promise<T> => {
    const checked = businessArgs.map((arg, i) => (i === 0 ? assertScope(arg) : arg));
    for (let attempt = 0; ; attempt++) {
      const scope = checked[0] as SfAuthScope;
      const signed = await signRpcArgs(key, scope.orgId, method, checked);
      try {
        return await withTimeout(() => wire[method](...checked, signed) as Promise<T>, timeoutMs);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'SF_AUTH_RPC_TIMEOUT' || attempt >= 2) throw error;
        await new Promise(resolve => setTimeout(resolve, Math.floor(250 * (attempt + 1) * (0.5 + Math.random()))));
      }
    }
  };
  /** One scopeless inventory call with timeout-only retries (fresh envelope
   * per attempt, like scoped calls). Application errors never retry. */
  const fetchScopeless = async (method: string, org: string): Promise<unknown> => {
    for (let attempt = 0; ; attempt++) {
      const signed = await signRpcArgs(key, org, method, []);
      try {
        return await withTimeout(() => wire[method](signed) as Promise<unknown>, timeoutMs);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'SF_AUTH_RPC_TIMEOUT' || attempt >= 2) throw error;
        await new Promise(resolve => setTimeout(resolve, Math.floor(250 * (attempt + 1) * (0.5 + Math.random()))));
      }
    }
  };
  /** Distinct teams owning one org (sandbox tenant picker): channel teams
   * union snapshot-holding teams, so snapshots under a team with no
   * channel row stay discoverable. Scopeless wire calls: the org rides
   * only in the signed envelope, like sf-warmup's channel resolution. */
  const listOrgTeams = async (org: unknown): Promise<string[]> => {
    const checked = normalizeOrgId(org);
    const rows = await fetchScopeless('listConnectedOrgs', checked);
    if (!Array.isArray(rows)) throw new Error('SF_AUTH_RESPONSE_INVALID');
    const channelTeams = (rows as unknown[]).filter((r): r is { teamId: string; orgId: string } =>
      !!r && typeof r === 'object' && (r as { orgId: unknown }).orgId === checked &&
      typeof (r as { teamId: unknown }).teamId === 'string' && ((r as { teamId: string }).teamId.length > 0))
      .map((t) => t.teamId);
    const snapshotTeams = await fetchScopeless('listSnapshotTeams', checked);
    if (!Array.isArray(snapshotTeams)) throw new Error('SF_AUTH_RESPONSE_INVALID');
    const validSnapshotTeams = (snapshotTeams as unknown[]).filter((t): t is string =>
      typeof t === 'string' && t.length > 0 && t.length <= 128);
    return [...new Set([...channelTeams, ...validSnapshotTeams])].sort();
  };
  return {
    listAgentSnapshots: (scope: SfAuthScope) => call<SfAgentSummary[]>('listAgentSnapshots', [scope]),
    getAgentSnapshot: (scope: SfAuthScope, agentName: string) => call<SfAgentSnapshot>('getAgentSnapshot', [scope, agentName]),
    listOrgTeams,
  };
}

export type SignedAuthBinding = ReturnType<typeof signedAuthBinding>;

/** Validated `sfAuth` session-create selector: `{ org, agent? }`. Team always
 * comes from the authenticated identity/tenant, never from this selector. */
export function parseSfAuthSelector(input: unknown): { org: string; agent?: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('sf_auth_selector_invalid');
  const { org, agent } = input as Record<string, unknown>;
  const out = { org: normalizeOrgId(org), agent: undefined as string | undefined };
  if (agent !== undefined) {
    if (typeof agent !== 'string' || agent.length === 0 || agent.length > 255 || !/^[A-Za-z0-9_.-]+$/.test(agent)) {
      throw new Error('sf_auth_agent_invalid');
    }
    out.agent = agent;
  }
  return out;
}

/** Metadata-map key for one snapshot file: absolute-style, traversal-proof. */
function snapshotKey(root: string, rawPath: string): string {
  const p = rawPath.replace(/^unpackaged\//, '');
  if (!p || p.includes('\\') || p.startsWith('/') || p.split('/').some(s => s === '..' || s === '' || s === '.') ||
      /[\u0000-\u001f]/.test(p)) {
    throw new Error('sf_snapshot_path_invalid');
  }
  return root + '/' + p;
}

/** Deterministic compile entrypoint: the agent's own bot version (highest vN),
 * else its planner bundle, else any bot version / planner / agent file. */
function snapshotEntry(agentName: string, paths: string[]): string {
  const botVersion = (p: string) => /\.botVersion-meta\.xml$/.test(p);
  const planner = (p: string) => /\.genAiPlannerBundle(?:-meta\.xml|\.xml)?$/.test(p);
  const version = (p: string) => Number((p.split('/').pop() ?? '').match(/^v(\d+)\./)?.[1] ?? -1);
  const own = (p: string) => p === `bots/${agentName}/${p.split('/').pop()}`;
  const buckets: string[][] = [[], [], [], [], [], [], [], []];
  for (const p of [...paths].sort()) {
    if (botVersion(p) && own(p) && version(p) >= 0) buckets[0].push(p);
    else if (botVersion(p) && own(p)) buckets[1].push(p);
    else if (planner(p) && p.startsWith(`genAiPlannerBundles/${agentName}`)) buckets[2].push(p);
    else if (botVersion(p)) buckets[3].push(p);
    else if (planner(p)) buckets[4].push(p);
    else if (p.endsWith('.agent')) buckets[5].push(p);
    else if (p.endsWith('.xml')) buckets[6].push(p);
    else buckets[7].push(p);
  }
  buckets[0].sort((a, b) => version(b) - version(a));
  const entry = buckets.flat()[0];
  if (!entry) throw new Error('sf_snapshot_empty');
  return entry;
}

export interface SfSnapshotSource { source: CorpusSource; metadata: Record<string, string>; excludedReferences: string[] }

/** Builds a synthetic corpus source from a fetched snapshot: every file lands
 * under one metadata root so planner/bundle references resolve like a local
 * corpus entry. The source id embeds org + agent + full content sha, so the
 * bundle cache and session rows stay exactly attributable. */
export function sfSnapshotSource(snapshot: SfAgentSnapshot, org: string): SfSnapshotSource {
  assertOrgId(org);
  if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.files) || !snapshot.files.length) {
    throw new Error('sf_snapshot_empty');
  }
  if (typeof snapshot.sha !== 'string' || !/^[0-9a-f]{64}$/.test(snapshot.sha)) throw new Error('sf_snapshot_sha_invalid');
  const root = `/sf-auth/${org}/${snapshot.sha.slice(0, 12)}`;
  const metadata: Record<string, string> = {};
  const paths: string[] = [];
  for (const file of snapshot.files) {
    if (!file || typeof file.path !== 'string' || typeof file.content !== 'string') throw new Error('sf_snapshot_file_invalid');
    const key = snapshotKey(root, file.path);
    if (key in metadata) throw new Error('sf_snapshot_path_collision');
    metadata[key] = file.content;
    paths.push(file.path.replace(/^unpackaged\//, ''));
  }
  const entry = snapshotEntry(snapshot.agentName, paths);
  const file = snapshotKey(root, entry);
  // Salesforce-owned references the snapshot correctly excludes (unretrievable
  // standard actions); the compiler skips these instead of rejecting them.
  const rawExcluded = (snapshot.manifest as { excludedStandardReferences?: unknown } | null)?.excludedStandardReferences;
  const excludedReferences = Array.isArray(rawExcluded) ? rawExcluded.filter((s): s is string => typeof s === 'string' && s.length > 0) : [];
  return { source: { id: `sf-auth/${org}/${snapshot.agentName}@${snapshot.sha}`, file, root, policy: null }, metadata, excludedReferences };
}
