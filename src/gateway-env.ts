// Gateway environment: generated bindings (worker-configuration.d.ts) plus
// secrets and operator settings that are never committed to wrangler.jsonc.
export interface GatewaySecrets {
  /** 32-byte hex key encrypting all session content at rest (Wrangler secret). */
  AGENTCODE_STATE_KEY?: string;
  /** Fallback name accepted for the same key. */
  STATE_ENCRYPTION_KEY?: string;
  /** tubot-sf-auth per-caller master key for the agentcode RPC identity (secret). */
  SF_AUTH_CALLER_KEY?: string;
  /** Proxy->agentcode RPC master key: must equal the proxy worker's SF_AUTH_CALLER_KEY (secret). */
  PROXY_AGENT_CALLER_KEY?: string;
  /** Overlap key during proxy key rotation (secret). */
  PROXY_AGENT_CALLER_KEY_NEXT?: string;
  /** 1action-searcher per-caller master key for the agentcode dispatch RPC identity (secret). */
  SEARCHER_CALLER_KEY?: string;
  /** S1 spoof-mismatch ingest HMAC key: must equal the panel worker's SPOOF_MISMATCH_INTERNAL_KEY (secret, ≥32 chars). */
  SPOOF_MISMATCH_INTERNAL_KEY?: string;
  /** Google AI Studio key used through the AI Gateway binding (secret). */
  GOOGLE_API_KEY?: string;
  GROQ_API_KEY?: string;
  WORKERS_AI_MODEL?: string;
  CLOUDFLARE_AI_GATEWAY_ID?: string;
  GATEWAY_RATE_LIMIT_PER_MIN?: string;
  /** Workers AI fallback ladder operator settings (vars, never secrets).
   * Master switch + per-layer kill switches ('0'/'off'/'false'/'no' disable),
   * rung order/attempts, and breaker/log tuning. All optional with sane
   * defaults; see ladderConfigFromEnv in cli/fallback-ladder.ts. */
  FALLBACK_LADDER?: string;
  FALLBACK_L1?: string;
  FALLBACK_L2?: string;
  FALLBACK_L3?: string;
  FALLBACK_ORDER?: string;
  FALLBACK_L1_MODELS?: string;
  FALLBACK_L2_PROVIDERS?: string;
  FALLBACK_L1_ATTEMPTS?: string;
  FALLBACK_L2_ATTEMPTS?: string;
  FALLBACK_BREAKER_COOLDOWN_MS?: string;
  FALLBACK_MIN_RUNG_MS?: string;
  FALLBACK_LOG_SAMPLE?: string;
}

export type GatewayEnv = Env & GatewaySecrets;

export interface PanelIdentity {
  userId: string;
  email: string;
  name: string;
  teamId: string;
  teamName: string;
}

export interface GatewayQueueMessage {
  kind: 'webhook' | 'cron';
  tenant: string;
  channelId: string;
  event?: { id: string; type: string; occurredAt: string; payload: Record<string, unknown>; subject?: string };
}

export class HttpError extends Error {
  constructor(readonly status: number, code: string) {
    super(code);
  }
}

export const httpError = (status: number, code: string) => new HttpError(status, code);
