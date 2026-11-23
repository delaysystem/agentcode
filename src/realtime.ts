// Realtime fan-out to SessionRoom (FLK-10), split out so bun tests can import
// it: gateway-core.ts pulls the compiler graph, which only resolves under
// workerd/wrangler. Zero runtime imports by design.
import type { GatewayEnv } from './gateway-env.ts';

export async function publishSessionEvent(env: GatewayEnv, gatewaySessionId: string, payload: Record<string, unknown>) {
  const stub = env.SESSION_ROOM.getByName(gatewaySessionId);
  const response = await stub.fetch('https://session-room/publish', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Gateway-Publish': '1' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error('REALTIME_PUBLISH_FAILED_' + response.status);
}

/** Delivery semantics (FLK-10): realtime fan-out is best-effort,
 * at-most-once. The turn response is the durable outcome; the room event is
 * a hint that connected clients MAY observe. A failed publish never fails
 * the turn, but it is never silent either: every failure logs (so tail shows
 * it) and bumps realtimePublishFailures (so tests/probes can assert it).
 * Subscribers that need init/turn state must re-fetch the session snapshot;
 * nothing here claims exactly-once. */
export const realtimePublishFailures = { count: 0 };
/** Test-only reset for the publish-failure counter. */
export const resetRealtimePublishFailuresForTests = () => { realtimePublishFailures.count = 0; };
export async function publishSessionEventBestEffort(env: GatewayEnv, gatewaySessionId: string, payload: Record<string, unknown>): Promise<void> {
  try {
    await publishSessionEvent(env, gatewaySessionId, payload);
  } catch (e) {
    realtimePublishFailures.count++;
    console.error(JSON.stringify({ level: 'error', event: 'realtime_publish_failed', error: String(e && (e as Error).message ? (e as Error).message : e) }));
  }
}
