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
  /** Google AI Studio key used through the AI Gateway binding (secret). */
  GOOGLE_API_KEY?: string;
  GROQ_API_KEY?: string;
  WORKERS_AI_MODEL?: string;
  CLOUDFLARE_AI_GATEWAY_ID?: string;
  GATEWAY_RATE_LIMIT_PER_MIN?: string;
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
