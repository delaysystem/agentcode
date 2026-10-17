import { hash } from './common.ts';
import { legacyIntegrations } from './integrations.ts';
import type { Session } from './store.ts';

/** Cross-turn safe-verdict cache for trust moderation (isolate-local).
 *
 * The trust worker already caches exact-text verdicts in D1, but every
 * check still pays a worker RPC plus a D1 lookup (observed 38-415 ms even
 * on hits). Model-call texts are unique per turn, yet the same texts recur
 * across turns and runs (the turn input gate re-scans repeated utterances;
 * deterministic model rounds re-scan identical payloads). This cache
 * answers those repeats in microseconds.
 *
 * Safety contract (every verdict still computed or validly cached):
 * - Only full-fidelity ALLOW verdicts are recorded: the entry is written
 *   after the wrapped check resolves, and blocks/overloads throw before
 *   any write. Sessions with `trustAllowDegraded` bypass the cache
 *   entirely, since a degraded (heuristic-only) allow must never satisfy
 *   a later full-fidelity check.
 * - Lanes with toxicity disabled bypass the cache: no verdict exists to
 *   record, and a later enabled session must still compute its check.
 * - Keys scope tenant + lane + exact text, entries expire after one hour,
 *   and the map is FIFO-capped. A hit replays the identical verdict the
 *   wrapped check already proved for that exact text.
 */
const MODERATION_SAFE_TTL_MS = 3600000;
const MODERATION_SAFE_CAP = 512;
const safeVerdicts = new Map<string, number>();
const wrappedPipelines = new WeakSet<object>();

export function moderationCacheKey(tenant: string, lane: 'input' | 'output', text: string): string {
  return hash(['moderation-safe-v1', tenant, lane, text]);
}

type ModerateFn = (s: Session, text: string, lane: 'input' | 'output') => Promise<void>;

/** Idempotently wraps one pipeline's `moderate` with the safe-verdict cache. */
export function wrapModerateWithCache(pipeline: { moderate: ModerateFn }): void {
  if (wrappedPipelines.has(pipeline)) return;
  wrappedPipelines.add(pipeline);
  const inner: ModerateFn = pipeline.moderate.bind(pipeline);
  pipeline.moderate = async (s, text, lane) => {
    const settings = s.integrations ?? legacyIntegrations;
    if (settings.trustAllowDegraded === true) return inner(s, text, lane);
    if (!settings[lane === 'input' ? 'inputToxicity' : 'outputToxicity']) return inner(s, text, lane);
    const key = moderationCacheKey(s.tenant, lane, text);
    const expires = safeVerdicts.get(key);
    if (expires !== undefined) {
      if (expires > Date.now()) return;
      safeVerdicts.delete(key);
    }
    await inner(s, text, lane);
    safeVerdicts.set(key, Date.now() + MODERATION_SAFE_TTL_MS);
    if (safeVerdicts.size > MODERATION_SAFE_CAP) safeVerdicts.delete(safeVerdicts.keys().next().value!);
  };
}

/** Test-only reset for the module-level verdict cache. Not RPC-exposed. */
export function clearModerationCache(): void {
  safeVerdicts.clear();
}
