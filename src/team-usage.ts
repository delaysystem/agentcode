// Team usage + BYOK key resolution for the gateway turn path.
// Panel owns all billing state: the gateway asks Panel whether a new
// conversation may start (atomic check-and-count) and fetches team AI keys
// for BYOK inference. Pure fetch clients plus a short-TTL memory cache;
// unit-covered with stubbed fetch.
import { httpError } from './gateway-env.ts';
import type { GatewayEnv } from './gateway-env.ts';

export type UsageDenyReason = 'suspended' | 'needs_key' | 'over_cap';
export type OvercapAction = 'reply' | 'agentforce' | 'human';

export interface UsageCheck {
  allowed: boolean;
  reason: UsageDenyReason | null;
  duplicate: boolean;
  overcapAction: OvercapAction;
  failOpen: boolean;
}

const TEAM_KEY_TTL_MS = 5 * 60_000;

export type TeamAiResolution =
  | { mode: 'platform'; platformModel?: string | null }
  | { mode: 'byok'; credentials: TeamAiCredentials; schema?: Record<string, unknown> | null }
  | { mode: 'byok-required' };

const teamKeyCache = new Map<string, { at: number; resolution: TeamAiResolution }>();

/** Test seam: drop the key cache between cases. */
export function resetTeamAiCacheForTests(): void {
  teamKeyCache.clear();
}

function panelBase(env: GatewayEnv): string {
  return (env.PANEL_BASE_URL ?? 'https://panel.tubot.lat').replace(/\/+$/, '');
}

function billingKey(env: GatewayEnv): string | null {
  const key = env.BILLING_INTERNAL_KEY;
  return typeof key === 'string' && key.length >= 32 ? key : null;
}

/**
 * Ask Panel whether (team, conversation) may start. Fails OPEN on any
 * transport/store problem (dev-safe too: an unconfigured key allows with a
 * loud log line) so billing can never brick live chats; the failOpen flag
 * lets callers log the degraded verdict.
 */
export async function checkConversationUsage(
  env: GatewayEnv, teamId: string, conversationId: string,
): Promise<UsageCheck> {
  const allowOpen = (why: string): UsageCheck => {
    console.log(JSON.stringify({ event: 'usage_check_fail_open', teamId, why }));
    return { allowed: true, reason: null, duplicate: false, overcapAction: 'reply', failOpen: true };
  };
  const key = billingKey(env);
  if (!key) return allowOpen('billing_key_unconfigured');
  let res: Response;
  try {
    res = await fetch(panelBase(env) + '/internal/usage/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-billing-key': key },
      body: JSON.stringify({ teamId, conversationId }),
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    return allowOpen('transport_error');
  }
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || !body || typeof body !== 'object') return allowOpen(`http_${res.status}`);
  if ((body as { failOpen?: unknown }).failOpen === true) {
    console.log(JSON.stringify({ event: 'usage_check_fail_open', teamId, why: 'panel_degraded' }));
  }
  const reason = (body as { reason?: unknown }).reason;
  const action = (body as { overcapAction?: unknown }).overcapAction;
  return {
    allowed: (body as { allowed?: unknown }).allowed !== false,
    reason: reason === 'suspended' || reason === 'needs_key' || reason === 'over_cap' ? reason : null,
    duplicate: (body as { duplicate?: unknown }).duplicate === true,
    overcapAction: action === 'agentforce' || action === 'human' ? action : 'reply',
    failOpen: (body as { failOpen?: unknown }).failOpen === true,
  };
}

export interface TeamAiCredentials {
  provider: string;
  model: string | null;
  baseUrl: string | null;
  apiKey: string;
  /** Billing state the key read observed (for the free key gate). */
  state: string;
}



/**
 * Resolve inference credentials for a team. Teams with a stored key run on
 * it (free tier must; paid may override); everyone else uses platform keys,
 * optionally pinned to the team's preferred platform model. Free teams
 * without a key are denied (byok-required). Transport errors fail open to
 * platform so a Panel blip never fails turns; a definitive 404 (no key) is
 * authoritative, never failed open.
 */
export async function resolveTeamAi(env: GatewayEnv, teamId: string): Promise<TeamAiResolution> {
  const key = billingKey(env);
  if (!key) return { mode: 'platform' };
  const cached = teamKeyCache.get(teamId);
  if (cached && Date.now() - cached.at < TEAM_KEY_TTL_MS) return cached.resolution;
  let res: Response;
  try {
    res = await fetch(`${panelBase(env)}/internal/team-key?team=${encodeURIComponent(teamId)}`, {
      headers: { 'x-billing-key': key },
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    console.log(JSON.stringify({ event: 'team_key_fail_open', teamId }));
    return { mode: 'platform' };
  }
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  const preference = (body?.preference ?? {}) as { kind?: unknown; model?: unknown };
  const platformModel = preference.kind === 'platform' && typeof preference.model === 'string' ? preference.model : null;
  if (res.status === 404) {
    const state = typeof body?.state === 'string' ? body.state : 'unknown';
    const resolution: TeamAiResolution = state === 'free'
      ? { mode: 'byok-required' }
      : { mode: 'platform', platformModel };
    teamKeyCache.set(teamId, { at: Date.now(), resolution });
    return resolution;
  }
  const apiKey = body?.apiKey;
  const provider = body?.provider;
  if (!res.ok || typeof apiKey !== 'string' || !apiKey || typeof provider !== 'string' || !provider) {
    console.log(JSON.stringify({ event: 'team_key_fail_open', teamId, status: res.status }));
    return { mode: 'platform' };
  }
  const credentials: TeamAiCredentials = {
    provider,
    model: typeof body.model === 'string' ? body.model : null,
    baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : null,
    apiKey,
    state: typeof body.state === 'string' ? body.state : 'unknown',
  };
  const schema = body?.schema;
  // Free teams with a key always run on it (platform inference is never
  // free-tier eligible). Paid teams honor an explicit platform preference.
  const wantsByok = credentials.state === 'free' || preference.kind !== 'platform';
  const resolution: TeamAiResolution = (credentials.state === 'free' || credentials.state === 'paid') && wantsByok
    ? {
      mode: 'byok',
      credentials,
      schema: schema !== null && typeof schema === 'object' && !Array.isArray(schema)
        ? schema as Record<string, unknown> : null,
    }
    : { mode: 'platform', platformModel: preference.kind === 'platform' ? platformModel : null };
  teamKeyCache.set(teamId, { at: Date.now(), resolution });
  return resolution;
}

/**
 * Throw the turn-level denial for a byok-required team (free tier without
 * a stored key). Session-create already denies this case with a shaped
 * reply; this covers legacy in-flight sessions after a mid-session key
 * delete. Loud code for ops; the Panel/SF UI tells the team to add a key.
 */
export function throwKeyRequired(): never {
  throw httpError(402, 'TEAM_KEY_REQUIRED');
}
