// Per-session realtime room (PartyKit / Cloudflare Durable Object).
// One room per gateway session: WebSocket clients connect through
// /parties/session-room/<sessionId>, SSE clients through the gateway's
// /v1/sessions/<sessionId>/stream route which is forwarded here.
// The gateway worker authenticates every connection before routing and
// injects X-Gateway-Tenant / X-Gateway-User headers; this room trusts only
// those internal headers and re-checks the session registration in D1.
import { Server, type Connection, type ConnectionContext } from 'partyserver';
import { HttpError, httpError, type GatewayEnv, type PanelIdentity } from './gateway-env.ts';
import { continueStub, getGatewaySession, getSnapshot, runMessage } from './gateway-core.ts';
import { RATE_BUCKET_CAPACITY, consumeRateToken, type RateBucket } from './rate-bucket.ts';

interface ConnState { tenant: string; userId: string }

// Stub-expiry window: preserves the pre-existing 30-minute window the room
// has always armed for AWAITING_STUB pauses (see onAlarm stub:expired).
export const STUB_EXPIRY_MS = 30 * 60_000;

/** Stub-alarm failure counters (FLK-30): setAlarm/deleteAlarm are
 * best-effort but must be observable — a failed set leaves a stub that never
 * expires; a failed clear fires a spurious stub:expired later. */
export const stubAlarmFailures = { set: 0, clear: 0 };
/** Test-only reset for the alarm-failure counters. */
export const resetStubAlarmFailuresForTests = () => { stubAlarmFailures.set = 0; stubAlarmFailures.clear = 0; };

export class SessionRoom extends Server<Cloudflare.Env> {
  static options = { hibernate: true };
  private sseWriters = new Set<WritableStreamDefaultWriter<Uint8Array>>();
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private rate = new Map<string, RateBucket>();
  private alarmArmed = false;

  private gw(): GatewayEnv {
    return this.env as unknown as GatewayEnv;
  }

  private identityFrom(request: Request): PanelIdentity {
    const tenant = request.headers.get('X-Gateway-Tenant') ?? '';
    const userId = request.headers.get('X-Gateway-User') ?? '';
    if (!tenant || !userId) throw httpError(401, 'UNAUTHORIZED');
    return { userId, email: '', name: '', teamId: tenant, teamName: '' };
  }

  private async checkedSession(request: Request) {
    const identity = this.identityFrom(request);
    const session = await getGatewaySession(this.gw(), identity, this.name);
    return { identity, session };
  }

  private removeStreamWriter(writer: WritableStreamDefaultWriter<Uint8Array>) {
    this.sseWriters.delete(writer);
    if (!this.sseWriters.size && this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }

  private broadcastEvent(payload: Record<string, unknown>) {
    const text = JSON.stringify(payload);
    this.broadcast(text);
    if (this.sseWriters.size) {
      const frame = new TextEncoder().encode('event: ' + (typeof payload.type === 'string' ? payload.type : 'message') + '\ndata: ' + text + '\n\n');
      for (const writer of this.sseWriters) {
        writer.write(frame).catch(() => this.removeStreamWriter(writer));
      }
    }
    // Stub timeout alarm: one alarm per room, replaced on each new pause.
    const storage = this.ctx.storage as unknown as { setAlarm?: (t: number) => Promise<void>; deleteAlarm?: () => Promise<void> };
    if (payload.sessionStatus === 'AWAITING_STUB') {
      this.alarmArmed = true;
      storage.setAlarm?.(Date.now() + STUB_EXPIRY_MS).catch((error) => {
        stubAlarmFailures.set++;
        console.error(JSON.stringify({ level: 'error', event: 'stub_alarm_set_failed', session: this.name, error: String((error as Error)?.message ?? error) }));
      });
    } else if (payload.sessionStatus === 'OPEN' && this.alarmArmed) {
      this.alarmArmed = false;
      storage.deleteAlarm?.().catch((error) => {
        stubAlarmFailures.clear++;
        console.error(JSON.stringify({ level: 'error', event: 'stub_alarm_clear_failed', session: this.name, error: String((error as Error)?.message ?? error) }));
      });
    }
  }

  async onAlarm() {
    this.alarmArmed = false;
    this.broadcastEvent({ type: 'stub:expired', sessionId: this.name, sessionStatus: 'EXPIRED' });
  }

  async onConnect(connection: Connection, ctx: ConnectionContext) {
    try {
      const { identity, session } = await this.checkedSession(ctx.request);
      connection.setState({ tenant: identity.teamId, userId: identity.userId } satisfies ConnState);
      const snapshot = await getSnapshot(this.gw(), identity, session).catch(() => null);
      connection.send(JSON.stringify({ type: 'init', sessionId: this.name, snapshot }));
    } catch (e) {
      const code = e instanceof HttpError ? e.message : 'FORBIDDEN';
      connection.send(JSON.stringify({ type: 'error', code }));
      connection.close(4403, 'forbidden');
    }
  }

  async onMessage(connection: Connection, message: string | ArrayBuffer | ArrayBufferView) {
    const state = connection.state as ConnState | null;
    if (!state?.tenant) {
      connection.send(JSON.stringify({ type: 'error', code: 'UNAUTHORIZED' }));
      return;
    }
    const byteLength = typeof message === 'string'
      ? new TextEncoder().encode(message).byteLength
      : message.byteLength;
    if (byteLength > 16_384) {
      connection.send(JSON.stringify({ type: 'error', code: 'MESSAGE_TOO_LARGE' }));
      return;
    }
    const now = Date.now();
    const bucket = this.rate.get(connection.id) ?? { tokens: RATE_BUCKET_CAPACITY, updatedAt: now };
    this.rate.set(connection.id, bucket);
    if (!consumeRateToken(bucket, now)) {
      connection.send(JSON.stringify({ type: 'error', code: 'RATE_LIMITED' }));
      return;
    }
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(typeof message === 'string' ? message : new TextDecoder().decode(message as ArrayBuffer)) as Record<string, unknown>;
    } catch {
      connection.send(JSON.stringify({ type: 'error', code: 'MESSAGE_JSON_INVALID' }));
      return;
    }
    const identity: PanelIdentity = { userId: state.userId, email: '', name: '', teamId: state.tenant, teamName: '' };
    try {
      if (data.type === 'ping') {
        connection.send(JSON.stringify({ type: 'pong', at: Date.now() }));
        return;
      }
      const session = await getGatewaySession(this.gw(), identity, this.name);
      if (data.type === 'message') {
        const view = await runMessage(this.gw(), identity, session, { id: typeof data.id === 'string' ? data.id : undefined, text: data.text, entry: data.entry });
        this.broadcastEvent({ ...view, type: 'turn', source: 'websocket', sessionId: this.name });
        return;
      }
      if (data.type === 'continuation') {
        const view = await continueStub(this.gw(), identity, session, { pendingId: data.pendingId, output: data.output });
        this.broadcastEvent({ ...view, type: 'turn', source: 'websocket', sessionId: this.name });
        return;
      }
      connection.send(JSON.stringify({ type: 'error', code: 'MESSAGE_TYPE_INVALID' }));
    } catch (e) {
      const code = e instanceof HttpError ? e.message : 'INTERNAL_ERROR';
      connection.send(JSON.stringify({ type: 'error', code }));
    }
  }

  async onClose(connection: Connection) {
    this.rate.delete(connection.id);
  }

  async onRequest(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path.endsWith('/publish') && request.method === 'POST') {
      if (request.headers.get('X-Gateway-Publish') !== '1') return Response.json({ error: 'FORBIDDEN' }, { status: 403 });
      const payload = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (!payload) return Response.json({ error: 'REQUEST_BODY_INVALID' }, { status: 400 });
      this.broadcastEvent(payload);
      return Response.json({ published: true, connections: [...this.getConnections()].length });
    }
    if (path.endsWith('/stream') && request.method === 'GET') {
      try {
        await this.checkedSession(request);
      } catch (e) {
        const code = e instanceof HttpError ? e.message : 'FORBIDDEN';
        return Response.json({ error: code }, { status: (e as { status?: number }).status ?? 403 });
      }
      const stream = new TransformStream<Uint8Array, Uint8Array>();
      const writer = stream.writable.getWriter();
      this.sseWriters.add(writer);
      const encoder = new TextEncoder();
      // Never await the first write before returning: with no reader attached
      // yet, TransformStream backpressure would deadlock the response.
      this.ctx.waitUntil(
        writer.write(encoder.encode('event: init\ndata: ' + JSON.stringify({ type: 'init', sessionId: this.name }) + '\n\n'))
          .catch(() => this.removeStreamWriter(writer))
      );
      if (!this.heartbeat) {
        const frame = encoder.encode(': heartbeat\n\n');
        this.heartbeat = setInterval(() => {
          for (const w of this.sseWriters) w.write(frame).catch(() => this.removeStreamWriter(w));
        }, 15_000);
      }
      request.signal.addEventListener('abort', () => {
        this.removeStreamWriter(writer);
        writer.close().catch(() => {});
      });
      return new Response(stream.readable, {
        headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' },
      });
    }
    return Response.json({ error: 'NOT_FOUND' }, { status: 404 });
  }
}
