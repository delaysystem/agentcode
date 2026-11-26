// Agentcode gateway Worker: curl-first, panel-authenticated access to the
// agent runtime. SSE is the default realtime stream; WebSockets run through
// the PartyKit SessionRoom Durable Object. Webhooks are HMAC-signed in and
// out and delivered through Queues. See README.gateway.md.
import { routePartykitRequest } from 'partyserver';
import { hash } from '../cli/common.ts';
import { VERSION } from '../cli/common.ts';
import { HttpError, httpError, type GatewayEnv, type GatewayQueueMessage, type PanelIdentity } from './gateway-env.ts';
import {
  acceptWebhook, checkRateLimit, closeSession, configureSession, continueStub, createChannel,
  createSession, deleteChannel, deliverEvent, enqueueCronChannels, eraseSubject, getGatewaySession,
  getSnapshot, getTurns, listChannels, listScripts, listSfAgents, processCron, processWebhook, publishSessionEventBestEffort,
  readBounded, requireAuth, runMessage, verifyWebhook,
} from './gateway-core.ts';
import { SessionRoom } from './session-room.ts';
import { purgeOldWebhookEvents } from './gateway-retention.ts';

export { SessionRoom };
export { AgentTurnBroker } from './proxy-turn.ts';

const withSecurity = (response: Response) => {
  const headers = new Headers(response.headers);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
  headers.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  headers.set('Cache-Control', 'no-store');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
};
const json = (body: unknown, status = 200, headers?: HeadersInit) =>
  withSecurity(Response.json(body, { status, headers }));

function errorResponse(e: unknown): Response {
  if (e instanceof HttpError) return json({ error: e.message }, e.status);
  const message = e instanceof Error ? e.message : String(e);
  // Diagnostic envelopes embed raw compiler codes (e.g. PROMPT_TEMPLATE_
  // NOT_FOUND_OR_AMBIGUOUS inside COMPILATION_REJECTED): classify them before
  // the NOT_FOUND substring rule so they report 400, not 404.
  const status = message.startsWith('COMPILATION_REJECTED') || message.startsWith('SOURCE_PARSE_REJECTED') ? 400
    : message.includes('NOT_FOUND') ? 404
    : message.includes('EXPIRED') ? 410
    : /BUSY|STALE|MISMATCH|AWAITING|ENDED|PAUSED|REQUIRE_NEW_LIVE_SESSION/.test(message) ? 409
    : /REQUIRED|INVALID|TOO_LARGE|REJECTED|SIZE_BUDGET|_FAILED$/.test(message) && !message.includes('INIT_FAILED') ? 400
    : message.includes('KEY_REQUIRED') ? 401
    : 500;
  if (status === 500) {
    console.error(JSON.stringify({ level: 'error', event: 'gateway_error', error: message }));
    return json({ error: 'INTERNAL_ERROR' }, 500);
  }
  return json({ error: message }, status);
}

async function parseBody(request: Request, maximum: number) {
  if (!request.headers.get('content-type')?.includes('application/json')) throw httpError(400, 'CONTENT_TYPE_INVALID');
  let value: unknown;
  try {
    value = JSON.parse(await readBounded(request, maximum));
  } catch (e) {
    if (e instanceof HttpError) throw e;
    if ((e as Error).message === 'LIVE_MESSAGE_SIZE_BUDGET') throw httpError(413, 'REQUEST_TOO_LARGE');
    throw httpError(400, 'REQUEST_BODY_INVALID');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw httpError(400, 'REQUEST_BODY_INVALID');
  return value as Record<string, unknown>;
}

async function idempotent(
  env: GatewayEnv, identity: PanelIdentity, request: Request, rawBody: string,
  run: () => Promise<{ status: number; body: unknown }>
): Promise<Response> {
  const key = request.headers.get('Idempotency-Key') ?? '';
  if (!/^sha256:[a-f0-9]{64}$/.test(key)) throw httpError(400, 'IDEMPOTENCY_KEY_REQUIRED');
  const endpoint = request.method + ' ' + new URL(request.url).pathname;
  const payloadHash = hash(rawBody);
  const existing = await env.STATE.prepare('SELECT payload_hash, status, response FROM gateway_idempotency WHERE tenant = ? AND idem_key = ? AND endpoint = ?')
    .bind(identity.teamId, key, endpoint).first<{ payload_hash: string; status: number; response: string }>();
  if (existing) {
    if (existing.payload_hash !== payloadHash) throw httpError(400, 'IDEMPOTENCY_CONTENT_MISMATCH');
    return json(JSON.parse(existing.response), existing.status, { 'X-Idempotent-Replay': 'true' });
  }
  const result = await run();
  if (result.status < 400) {
    await env.STATE.prepare('INSERT OR IGNORE INTO gateway_idempotency(tenant, idem_key, endpoint, payload_hash, status, response, created) VALUES(?,?,?,?,?,?,?)')
      .bind(identity.teamId, key, endpoint, payloadHash, result.status, JSON.stringify(result.body), Date.now()).run();
  }
  return json(result.body, result.status);
}

const rateLimitFor = (env: GatewayEnv) => {
  const parsed = Number(env.GATEWAY_RATE_LIMIT_PER_MIN ?? 120);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 120;
};

export default {
  async fetch(request: Request, env: GatewayEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if ((path === '/health' || path === '/') && request.method === 'GET') {
        return json({ status: 'ok', service: 'agentcode-gateway', version: VERSION });
      }
      // PartyKit WebSockets: authenticate before routing, then inject the
      // verified tenant so the room never trusts client-supplied identity.
      if (path.startsWith('/parties/')) {
        if (path.endsWith('/publish') || path.includes('/publish/')) {
          return json({ error: 'FORBIDDEN' }, 403);
        }
        const gate = async (req: Request, lobby: { name: string }) => {
          const identity = await requireAuth(env, req);
          await getGatewaySession(env, identity, lobby.name);
          const headers = new Headers(req.headers);
          headers.set('X-Gateway-Tenant', identity.teamId);
          headers.set('X-Gateway-User', identity.userId);
          headers.delete('Authorization');
          headers.delete('X-Gateway-Publish');
          return new Request(req, { headers });
        };
        const party = await routePartykitRequest(request, env, { prefix: 'parties', onBeforeConnect: gate, onBeforeRequest: gate });
        return party ?? json({ error: 'NOT_FOUND' }, 404);
      }

      // Signed webhook ingress: fast 202, work happens in the Queue consumer.
      const webhookMatch = path.match(/^\/v1\/webhooks\/([0-9a-f-]{36})$/);
      if (webhookMatch && request.method === 'POST') {
        const rawBody = await readBounded(request, 65_536).catch(() => { throw httpError(413, 'REQUEST_TOO_LARGE'); });
        await checkRateLimit(env, 'webhook:' + webhookMatch[1] + ':' + (request.headers.get('CF-Connecting-IP') ?? 'unknown'), 60);
        const { channel } = await verifyWebhook(env, webhookMatch[1], request, rawBody);
        let event: Record<string, unknown>;
        try { event = JSON.parse(rawBody) as Record<string, unknown>; } catch { throw httpError(400, 'WEBHOOK_BODY_INVALID'); }
        const payload = event.payload;
        if (typeof event.id !== 'string' || !event.id || event.id.length > 256
          || typeof event.type !== 'string' || !event.type
          || !Number.isFinite(Date.parse(String(event.occurredAt)))
          || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
          throw httpError(400, 'WEBHOOK_EVENT_INVALID');
        }
        const accepted = await acceptWebhook(env, channel, {
          id: event.id, type: event.type, occurredAt: String(event.occurredAt),
          payload: payload as Record<string, unknown>,
          ...(typeof event.subject === 'string' ? { subject: event.subject } : {}),
        });
        return json(accepted, 'duplicate' in accepted ? 200 : 202);
      }

      if (!path.startsWith('/v1/')) return json({ error: 'NOT_FOUND' }, 404);

      const identity = await requireAuth(env, request);
      await checkRateLimit(env, 'tenant:' + identity.teamId, rateLimitFor(env));

      if (path === '/v1/me' && request.method === 'GET') return json({ ...identity });
      if (path === '/v1/scripts' && request.method === 'GET') return json({ scripts: await listScripts() });
      if (path === '/v1/sf-agents' && request.method === 'GET') {
        return json({ agents: await listSfAgents(env, identity.teamId, new URL(request.url).searchParams.get('org')) });
      }
      if (path === '/v1/channels' && request.method === 'GET') return json({ channels: await listChannels(env, identity) });
      if (path === '/v1/channels' && request.method === 'POST') {
        const raw = await readBounded(request, 32_768);
        return await idempotent(env, identity, request, raw, async () => ({
          status: 201, body: await createChannel(env, identity, JSON.parse(raw)),
        }));
      }
      const channelMatch = path.match(/^\/v1\/channels\/([0-9a-f-]{36})$/);
      if (channelMatch && request.method === 'DELETE') return json(await deleteChannel(env, identity, channelMatch[1]));

      if (path === '/v1/subjects/erase' && request.method === 'POST') {
        const body = await parseBody(request, 32_768);
        return json(await eraseSubject(env, identity, body.subject));
      }

      if (path === '/v1/sessions' && request.method === 'POST') {
        const raw = await readBounded(request, 131_072);
        return await idempotent(env, identity, request, raw, async () => {
          const body = await createSession(env, identity, JSON.parse(raw), request.headers.get('X-Agent-Script'));
          const { status, ...view } = body;
          ctx.waitUntil(publishSessionEventBestEffort(env, view.id, { type: 'init', source: 'api', ...view }));
          return { status, body: view };
        });
      }

      if (path === '/v1/events' && request.method === 'POST') {
        const raw = await readBounded(request, 65_536);
        return await idempotent(env, identity, request, raw, async () => ({
          status: 200, body: await deliverEvent(env, identity, JSON.parse(raw)),
        }));
      }

      const sessionMatch = path.match(/^\/v1\/sessions\/([0-9a-f-]{36})(?:\/(messages|continuations|turns|stream))?$/);
      if (sessionMatch) {
        const [, sessionId, action] = sessionMatch;
        if (action === 'stream' && request.method === 'GET') {
          const session = await getGatewaySession(env, identity, sessionId);
          const stub = env.SESSION_ROOM.getByName(session.id);
          const response = await stub.fetch('https://session-room/stream', {
            headers: { 'X-Gateway-Tenant': identity.teamId, 'X-Gateway-User': identity.userId },
            signal: request.signal,
          });
          return withSecurity(new Response(response.body, response));
        }
        const session = await getGatewaySession(env, identity, sessionId);
        if (!action && request.method === 'GET') return json(await getSnapshot(env, identity, session));
        if (!action && request.method === 'DELETE') return json(await closeSession(env, identity, session));
        if (!action && request.method === 'PATCH') {
          return json(await configureSession(env, identity, session, await parseBody(request, 32_768)));
        }
        if (action === 'turns' && request.method === 'GET') {
          const after = Number(url.searchParams.get('after') ?? -1);
          if (!Number.isInteger(after) || after < -1) throw httpError(400, 'TURN_CURSOR_INVALID');
          return json(await getTurns(env, identity, session, after));
        }
        if (action === 'messages' && request.method === 'POST') {
          const raw = await readBounded(request, 131_072);
          return await idempotent(env, identity, request, raw, async () => {
            const view = await runMessage(env, identity, session, JSON.parse(raw));
            ctx.waitUntil(publishSessionEventBestEffort(env, session.id, { type: 'turn', source: 'api', ...view }));
            return { status: 200, body: view };
          });
        }
        if (action === 'continuations' && request.method === 'POST') {
          const raw = await readBounded(request, 262_144);
          return await idempotent(env, identity, request, raw, async () => {
            const view = await continueStub(env, identity, session, JSON.parse(raw));
            ctx.waitUntil(publishSessionEventBestEffort(env, session.id, { type: 'turn', source: 'api', ...view }));
            return { status: 200, body: view };
          });
        }
        return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
      }

      return json({ error: 'NOT_FOUND' }, 404);
    } catch (e) {
      return errorResponse(e);
    }
  },

  async queue(batch: MessageBatch<GatewayQueueMessage>, env: GatewayEnv): Promise<void> {
    for (const message of batch.messages) {
      try {
        if (batch.queue.endsWith('-dlq')) {
          console.error(JSON.stringify({ level: 'error', event: 'gateway_dlq',
            kind: message.body?.kind, tenant: message.body?.tenant, channelId: message.body?.channelId,
            eventId: message.body?.event?.id, eventType: message.body?.event?.type }));
          message.ack();
          continue;
        }
        if (message.body.kind === 'webhook') {
          if (!message.body.event) { message.ack(); continue; }
          await processWebhook(env, { tenant: message.body.tenant, channelId: message.body.channelId, event: message.body.event });
        }
        else if (message.body.kind === 'cron') await processCron(env, message.body);
        message.ack();
      } catch (e) {
        console.error(JSON.stringify({ level: 'error', event: 'gateway_queue_failed', error: (e as Error).message }));
        message.retry({ delaySeconds: 30 });
      }
    }
  },

  async scheduled(_controller: ScheduledController, env: GatewayEnv, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(enqueueCronChannels(env).then((count) => {
      if (count) console.log(JSON.stringify({ level: 'info', event: 'gateway_cron_enqueued', channels: count }));
    }));
    // F15 retention: best-effort batch purge piggybacked on the cron tick.
    // Isolated so a purge failure never breaks channel enqueue.
    try {
      const purged = await purgeOldWebhookEvents(env.STATE);
      if (purged.events > 0 || purged.idempotency > 0) {
        console.log(JSON.stringify({ level: 'info', event: 'gateway_retention_purged', rows: purged.events, idempotency: purged.idempotency }));
      }
    } catch (e) {
      console.log(JSON.stringify({ level: 'error', event: 'gateway_retention_failed', error: (e as Error).message }));
    }
  },
} satisfies ExportedHandler<Env, GatewayQueueMessage>;
