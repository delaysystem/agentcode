/**
 * Tenant-scoped name gazetteer for lowercase PII anchoring.
 *
 * Names are read from the active tenant's Salesforce org through the existing
 * signed SF_AUTH token + sfQuery path, sealed with the agentcode state key,
 * and cached per (tenant, org). Nothing is global, hardcoded, or logged.
 *
 * Failures (missing binding, auth failure, query failure) return null; the
 * caller keeps the normal local/model path. This is an additive recall layer.
 */

import { Store } from './store.ts';
import { signRpcArgs, type RpcSignedEnvelope } from './sf-auth-sign.ts';
import { normalizeOrgId } from './sf-auth.ts';
import type { LocalNerSpan } from './local-ner.ts';

/** Wire shape of TubotSfAuthEntrypoint.getTokenForChannel (see src/escalate.ts). */
interface SfTokenBinding {
  getTokenForChannel(channelId: string, scope: { teamId: string; orgId: string }, signed: RpcSignedEnvelope):
    Promise<{ accessToken: string; instanceUrl: string; orgId: string; teamId: string }>;
}

/** Origin: same host allowlist and RPC bound as src/escalate.ts:179-214. */
const SF_HOST_SUFFIXES = ['salesforce.com', 'force.com', 'salesforce.mil'];
const SF_RPC_TIMEOUT_MS = 30_000;

export interface TenantNameSets {
  first: ReadonlySet<string>;
  last: ReadonlySet<string>;
}

export interface GazetteerBindings {
  STATE?: D1Database;
  SF_AUTH?: unknown;
  SF_AUTH_CALLER_KEY?: string;
  STATE_ENCRYPTION_KEY?: string;
  AGENTCODE_STATE_KEY?: string;
}

/** Isolate-local cache horizon. Origin: matches the AI Gateway NER response
 * cache TTL source (cli/integrations.ts TRUST_FAST_NER_CACHE_TTL is 7 days);
 * names change slowly, so one hour bounds both staleness and D1 reads. */
const GAZETTEER_TTL_MS = 60 * 60 * 1000;

/** Max contacts read per org. Origin: bounded so a large org cannot turn a
 * lowercase scan into an unbounded SOQL read; 500 is the standard REST query
 * page size and keeps the sealed row well inside the D1 row budget. */
const GAZETTEER_CONTACT_LIMIT = 500;

/** Max spans emitted per chunk. Origin: matches the merge budget guard in
 * cli/integrations.ts (PII_MAPPING_BUDGET_EXHAUSTED, 4096 spans) with a wide
 * safety margin for additive layers. */
const GAZETTEER_MAX_SPANS = 128;

/** Unicode word tokens; adjacency is checked on the original offsets. */
const NAME_WORD = /[\p{L}][\p{L}\p{M}'’\-]*/gu;
const DIACRITICS = /\p{M}/gu;
const normalize = (value: string): string => value.toLowerCase().normalize('NFD').replace(DIACRITICS, '').replace(/[.'’\-]/g, '');

const memory = new Map<string, { sets: TenantNameSets; expires: number }>();

function secretOf(env: GazetteerBindings): string | null {
  const secret = env.STATE_ENCRYPTION_KEY ?? env.AGENTCODE_STATE_KEY;
  return typeof secret === 'string' && /^[0-9a-f]{64}$/i.test(secret) ? secret : null;
}

/** Match known tenant first+last name pairs. Only adjacent pairs where BOTH
 * tokens are tenant facts become spans, so ordinary prose cannot be masked. */
export function matchTenantNames(text: string, sets: TenantNameSets): LocalNerSpan[] {
  const out: LocalNerSpan[] = [];
  const first = new Set([...sets.first].map(normalize));
  const last = new Set([...sets.last].map(normalize));
  const words: { text: string; start: number; end: number }[] = [];
  NAME_WORD.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = NAME_WORD.exec(text)) !== null) {
    words.push({ text: match[0], start: match.index, end: match.index + match[0].length });
  }
  for (let i = 0; i < words.length - 1 && out.length < GAZETTEER_MAX_SPANS; i++) {
    const a = words[i];
    const b = words[i + 1];
    if (!/^[ \t]+$/.test(text.slice(a.end, b.start))) continue;
    if (!first.has(normalize(a.text)) || !last.has(normalize(b.text))) continue;
    const name = text.slice(a.start, b.end);
    out.push({ text: name, type: 'PERSON', start: a.start, end: b.end });
    i++;
  }
  return out;
}

/** Load (or read through) the sealed per-tenant gazetteer. */
export async function tenantNameGazetteer(
  env: GazetteerBindings,
  tenant: string,
  orgId: string,
  channelId: string,
): Promise<TenantNameSets | null> {
  if (!env.STATE || !env.SF_AUTH || !env.SF_AUTH_CALLER_KEY) return null;
  const secret = secretOf(env);
  if (!secret) return null;
  const key = tenant + '\u0000' + orgId;
  const hit = memory.get(key);
  if (hit && hit.expires > Date.now()) return hit.sets;

  const store = new Store(env.STATE, secret);
  const id = 'name-gazetteer:' + orgId;
  try {
    const row = await env.STATE.prepare('SELECT sealed, updated FROM tenant_name_gazetteer WHERE tenant=? AND org_id=?')
      .bind(store.token(tenant), orgId).first<{ sealed: string; updated: number }>();
    if (row && Date.now() - row.updated < GAZETTEER_TTL_MS) {
      const value = await store.open(tenant, id, row.sealed) as { first: string[]; last: string[] };
      const sets: TenantNameSets = { first: new Set(value.first), last: new Set(value.last) };
      memory.set(key, { sets, expires: row.updated + GAZETTEER_TTL_MS });
      return sets;
    }
  } catch { /* stale or unreadable cache: fall through to a fresh read */ }

  try {
    const normalizedOrg = normalizeOrgId(orgId);
    const signed = await signRpcArgs(env.SF_AUTH_CALLER_KEY!, normalizedOrg, 'getTokenForChannel',
      [channelId, { teamId: tenant, orgId: normalizedOrg }]);
    const token = await (env.SF_AUTH as SfTokenBinding).getTokenForChannel(
      channelId, { teamId: tenant, orgId: normalizedOrg }, signed);
    // Fail closed on cross-tenant tokens and untrusted instance hosts.
    if (!token || token.orgId !== normalizedOrg || token.teamId !== tenant ||
      typeof token.accessToken !== 'string' || !token.accessToken) return null;
    const instanceUrl = token.instanceUrl.replace(/\/+$/, '');
    const host = new URL(instanceUrl).hostname;
    if (!SF_HOST_SUFFIXES.some(domain => host === domain || host.endsWith('.' + domain))) return null;
    const headers = { Authorization: 'Bearer ' + token.accessToken };
    const versionResponse = await fetch(instanceUrl + '/services/data/', {
      headers, signal: AbortSignal.timeout(SF_RPC_TIMEOUT_MS),
    });
    if (!versionResponse.ok) return null;
    const versions = await versionResponse.json() as Array<{ version?: string }>;
    const latest = versions.filter(entry => /^v?\d+\.\d+$/.test(entry.version ?? ''))
      .sort((a, b) => String(b.version).localeCompare(String(a.version), undefined, { numeric: true }))[0];
    if (!latest) return null;
    const soql = `SELECT FirstName, LastName FROM Contact WHERE FirstName != null AND LastName != null LIMIT ${GAZETTEER_CONTACT_LIMIT}`;
    const queryResponse = await fetch(
      instanceUrl + '/services/data/' + latest.version + '/query?q=' + encodeURIComponent(soql),
      { headers, signal: AbortSignal.timeout(SF_RPC_TIMEOUT_MS) });
    if (!queryResponse.ok) return null;
    const result = await queryResponse.json() as { records?: Array<{ FirstName?: string; LastName?: string }> };
    const first = new Set<string>();
    const last = new Set<string>();
    for (const record of result?.records ?? []) {
      if (typeof record.FirstName === 'string' && record.FirstName) first.add(normalize(record.FirstName));
      if (typeof record.LastName === 'string' && record.LastName) last.add(normalize(record.LastName));
    }
    if (!first.size || !last.size) return null;
    const sets: TenantNameSets = { first, last };
    const sealed = await store.seal(tenant, id, { first: [...first], last: [...last] });
    await env.STATE.prepare(
      'INSERT INTO tenant_name_gazetteer(tenant,org_id,sealed,updated) VALUES(?,?,?,?) ' +
      'ON CONFLICT(tenant,org_id) DO UPDATE SET sealed=excluded.sealed, updated=excluded.updated')
      .bind(store.token(tenant), orgId, sealed, Date.now()).run();
    memory.set(key, { sets, expires: Date.now() + GAZETTEER_TTL_MS });
    return sets;
  } catch {
    // Auth/query failures never block the turn; the normal NER path continues.
    return null;
  }
}
