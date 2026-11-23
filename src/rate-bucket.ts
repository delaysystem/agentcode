// Pure per-connection rate limiting for SessionRoom (FLK-26), split out so
// bun tests can import it: session-room.ts itself pulls partyserver, which
// only resolves under workerd. Zero runtime imports by design.
export const RATE_BUCKET_CAPACITY = 15;
export const RATE_REFILL_PER_SEC = 15;

export interface RateBucket { tokens: number; updatedAt: number }

/** Pure bucket step: refills by elapsed wall time, consumes one token, false
 * when empty. The room owns the stored buckets. Capacity/refill preserve the
 * previous fixed-window ceiling (15 msgs/sec sustained, 15-message bursts)
 * without its window-boundary doubling (up to 30 msgs in ~0ms). */
export function consumeRateToken(bucket: RateBucket, now: number): boolean {
  const elapsed = Math.max(0, now - bucket.updatedAt);
  bucket.tokens = Math.min(RATE_BUCKET_CAPACITY, bucket.tokens + (elapsed * RATE_REFILL_PER_SEC) / 1000);
  bucket.updatedAt = now;
  if (bucket.tokens < 1) return false;
  bucket.tokens -= 1;
  return true;
}
