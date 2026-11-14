import { assertCallerKey, assertOrgId, signRpcArgs, type RpcSignedEnvelope } from './sf-auth-sign.ts';

/** Tenant scope for searcher dispatch: org ids are globally unique,
 * the team binds the caller's authenticated identity. Channel is resolved
 * server-side (or caller-pinned per call), never trusted from the scope. */
export interface SearcherScope { teamId: string; orgId: string }

/** One agent-driven tool call. Arguments are the runtime-built, schema-valid
 * action inputs; the idempotency key is the dispatch intent key, so a retried
 * turn never executes twice. apiVersion comes from the compiled policy. */
export interface ToolProxyCall {
  action: string;
  target: string;
  arguments: Record<string, unknown>;
  idempotencyKey: string;
  apiVersion: string;
  channelId?: string;
}

export interface ToolProxyResult {
  status: number; outputs: Record<string, unknown>;
  /** Per-leg dispatch timings (ops attribution, absent on older searchers). */
  timings?: { orgMs?: unknown; lookupMs?: unknown; describeMs?: unknown; invokeMs?: unknown; describeHits?: unknown };
}

/** Wire shape of the 1action-searcher dispatch entrypoint (trailing signed envelope). */
export interface SearcherBinding {
  invokeAgentToolCall(scope: SearcherScope, call: ToolProxyCall, signed: RpcSignedEnvelope): Promise<ToolProxyResult>;
}
export interface SearcherBindings { SEARCHER?: SearcherBinding }

const CHANNEL_RE = /^0Mj[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$/;
const API_VERSIONS = ['64.0', '65.0', '66.0'];
const ACTION_RE = /^[A-Za-z0-9_.-]{1,255}$/;
/** v1 dispatch families: flows, standard actions, and apex invocables.
 * Prompt/omni/external never route here. */
const TARGET_RE = /^(flow|standard|apex):\/\/[^\s]{1,512}$/;

function assertScope(scope: unknown): SearcherScope {
  const s = scope as SearcherScope | undefined;
  if (!s || typeof s.teamId !== 'string' || s.teamId.length === 0 || s.teamId.length > 128) {
    throw new Error('rpc_scope_not_configured');
  }
  return { teamId: s.teamId, orgId: assertOrgId(s.orgId) };
}

function assertToolCall(call: unknown): ToolProxyCall {
  const c = call as ToolProxyCall | undefined;
  if (!c || typeof c !== 'object') throw new Error('tool_call_invalid');
  if (typeof c.action !== 'string' || !ACTION_RE.test(c.action)) throw new Error('tool_call_action_invalid');
  if (typeof c.target !== 'string' || !TARGET_RE.test(c.target)) throw new Error('tool_call_target_unsupported');
  if (!c.arguments || typeof c.arguments !== 'object' || Array.isArray(c.arguments)) throw new Error('tool_call_arguments_invalid');
  if (new TextEncoder().encode(JSON.stringify(c.arguments)).length > 131072) throw new Error('tool_call_arguments_too_large');
  if (typeof c.idempotencyKey !== 'string' || c.idempotencyKey.length === 0 || c.idempotencyKey.length > 512) {
    throw new Error('tool_call_idempotency_invalid');
  }
  if (typeof c.apiVersion !== 'string' || !API_VERSIONS.includes(c.apiVersion)) throw new Error('tool_call_api_version_invalid');
  if (c.channelId !== undefined && (typeof c.channelId !== 'string' || !CHANNEL_RE.test(c.channelId))) {
    throw new Error('tool_call_channel_invalid');
  }
  return c;
}

/** Timeout-only bound: application errors pass through untouched so callers
 * can map them; only hangs become SEARCHER_RPC_TIMEOUT. */
async function withTimeout<T>(operation: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('SEARCHER_RPC_TIMEOUT')), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

/**
 * Single choke point for 1action-searcher dispatch RPC. Mirrors the
 * signedAuthBinding discipline: the positional business args are signed and
 * the envelope appended as the trailing 'signed' arg, bound to the
 * scope-first arg. Throws synchronously on a missing/short key, so no
 * unsigned RPC can be sent. Timeouts retry only when opts.timeoutRetries > 0,
 * with a FRESH envelope per attempt (nonces are single-use); the default is a
 * single attempt because dispatch may mutate. Application errors never retry.
 * Never Proxy-wrap the binding: Proxy-wrapped RPC stubs break dispatch live
 * (1101) — explicit methods only.
 */
export function signedSearcherBinding(binding: SearcherBinding, key: string, opts?: { timeoutMs?: number; timeoutRetries?: number }) {
  assertCallerKey(key);
  const timeoutMs = opts?.timeoutMs ?? 30000;
  // Dispatch may mutate: a timed-out call is UNCERTAIN, so the default is a
  // single attempt. The agent's pending intent then blocks redispatch instead
  // of risking double execution. Reads may opt into timeout retries.
  const timeoutRetries = opts?.timeoutRetries ?? 0;
  const wire = binding as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const call = async <T>(method: string, businessArgs: unknown[]): Promise<T> => {
    const checked = [assertScope(businessArgs[0]), assertToolCall(businessArgs[1])];
    for (let attempt = 0; ; attempt++) {
      const scope = checked[0] as SearcherScope;
      const signed = await signRpcArgs(key, scope.orgId, method, checked);
      try {
        const result = await withTimeout(() => wire[method](...checked, signed) as Promise<T>, timeoutMs);
        const r = result as unknown as ToolProxyResult;
        if (!r || typeof r !== 'object' || !Number.isInteger(r.status) || !r.outputs || typeof r.outputs !== 'object') {
          throw new Error('SEARCHER_RESPONSE_INVALID');
        }
        return result;
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'SEARCHER_RPC_TIMEOUT' || attempt >= timeoutRetries) throw error;
        await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
      }
    }
  };
  return {
    invokeAgentToolCall: (scope: SearcherScope, toolCall: ToolProxyCall) => call<ToolProxyResult>('invokeAgentToolCall', [scope, toolCall]),
  };
}

export type SignedSearcherBinding = ReturnType<typeof signedSearcherBinding>;

/** Validated real-mode session scope from the init context: `{ sfOrg, sfChannelId? }`.
 * Team always comes from the authenticated identity/tenant, never from context. */
export function parseToolProxyScope(context: unknown): { orgId: string; channelId?: string } {
  if (!context || typeof context !== 'object' || Array.isArray(context)) throw new Error('tool_proxy_context_invalid');
  const { sfOrg, sfChannelId } = context as Record<string, unknown>;
  const out = { orgId: assertOrgId(sfOrg), channelId: undefined as string | undefined };
  if (sfChannelId !== undefined) {
    if (typeof sfChannelId !== 'string' || !CHANNEL_RE.test(sfChannelId)) throw new Error('tool_call_channel_invalid');
    out.channelId = sfChannelId;
  }
  return out;
}
