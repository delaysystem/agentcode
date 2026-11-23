import { expect, test } from 'bun:test';
import { RATE_BUCKET_CAPACITY, RATE_REFILL_PER_SEC, consumeRateToken, type RateBucket } from '../src/rate-bucket.ts';

const bucketAt = (tokens: number, at: number): RateBucket => ({ tokens, updatedAt: at });

// FLK-26: the old fixed-window counter admitted up to 30 messages in ~0ms
// across a window boundary (15 at the end of one window + 15 at the start of
// the next). The token bucket caps same-instant bursts at capacity, then
// sustains the refill rate. All synthetic timestamps: no wall clock.
test('same-instant burst admits exactly capacity, then denies', () => {
  const bucket = bucketAt(RATE_BUCKET_CAPACITY, 1_000);
  let admitted = 0;
  for (let i = 0; i < RATE_BUCKET_CAPACITY + 5; i++) {
    if (consumeRateToken(bucket, 1_000)) admitted++;
  }
  expect(admitted).toBe(RATE_BUCKET_CAPACITY);
});

test('window-boundary doubling is gone: no refill without elapsed time', () => {
  const bucket = bucketAt(RATE_BUCKET_CAPACITY, 1_000);
  for (let i = 0; i < RATE_BUCKET_CAPACITY; i++) expect(consumeRateToken(bucket, 1_000)).toBe(true);
  // The old counter reset here (new window => 15 more instantly). The bucket
  // holds zero until time actually passes.
  expect(consumeRateToken(bucket, 1_000)).toBe(false);
  expect(consumeRateToken(bucket, 1_000)).toBe(false);
});

test('refill restores the sustained rate over time', () => {
  const bucket = bucketAt(0, 1_000);
  // Half a second at 15/sec => 7.5 tokens => 7 admissions.
  let admitted = 0;
  for (let i = 0; i < RATE_REFILL_PER_SEC; i++) {
    if (consumeRateToken(bucket, 1_500)) admitted++;
  }
  expect(admitted).toBe(Math.floor(RATE_REFILL_PER_SEC / 2));
  // A full second from a drained bucket restores the whole capacity.
  const drained = bucketAt(0, 2_000);
  let full = 0;
  for (let i = 0; i < RATE_BUCKET_CAPACITY + 1; i++) {
    if (consumeRateToken(drained, 3_000)) full++;
  }
  expect(full).toBe(RATE_BUCKET_CAPACITY);
});

test('idle buckets cap at capacity; backward clocks never overfill', () => {
  const idle = bucketAt(RATE_BUCKET_CAPACITY, 1_000);
  expect(consumeRateToken(idle, 1_000 + 3_600_000)).toBe(true);
  let admitted = 1;
  for (let i = 0; i < RATE_BUCKET_CAPACITY; i++) {
    if (consumeRateToken(idle, 1_000 + 3_600_000)) admitted++;
  }
  expect(admitted).toBe(RATE_BUCKET_CAPACITY);
  const skewed = bucketAt(0, 5_000);
  expect(consumeRateToken(skewed, 4_000)).toBe(false);
  expect(skewed.tokens).toBe(0);
});
