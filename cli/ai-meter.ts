/** Workers AI neuron accounting: one choke point for every model call.
 *
 * Every `ai.run` in this service (reasoning models and trust fast-NER) flows
 * through {@link runAiModel} so per-attempt spend is observable in one place:
 * per-turn meters (attached to the turn response, never to D1) plus a bounded
 * isolate-global aggregate. Trust-layer and Laya RPCs are counted as calls
 * without token figures (their usage is not visible to the caller).
 *
 * Ladder compatibility: the wrapper takes an ordered model preference list,
 * but attempts ONLY the first entry. A future fallback ladder drives one
 * attempt per entry through this same function; no fallback is implemented
 * here. Errors pass through UNCHANGED (same object, same taxonomy): mapping
 * stays with the existing provider/rpc layers.
 */

export interface AiAttempt {
  model: string;
  operation: string;
  ok: boolean;
  errorCode?: string;
  /** Present only when the backend reported usage for the attempt. */
  inputTokens?: number;
  outputTokens?: number;
  durationMs?: number;
}

export interface AiUsageSnapshot {
  /** Logical model attempts (including retries and RPC attempts). */
  calls: number;
  ok: number;
  failed: number;
  /** Sums of backend-reported tokens; attempts without usage add nothing. */
  inputTokens: number;
  outputTokens: number;
  attemptsWithUsage: number;
  byModel: Record<string, { calls: number; inputTokens: number; outputTokens: number }>;
  errors: Record<string, number>;
}

const emptySnapshot = (): AiUsageSnapshot => ({ calls: 0, ok: 0, failed: 0, inputTokens: 0, outputTokens: 0, attemptsWithUsage: 0, byModel: {}, errors: {} });

function foldAttempt(into: AiUsageSnapshot, attempt: AiAttempt): void {
  into.calls++;
  if (attempt.ok) into.ok++;
  else into.failed++;
  const model = into.byModel[attempt.model] ?? (into.byModel[attempt.model] = { calls: 0, inputTokens: 0, outputTokens: 0 });
  model.calls++;
  if (Number.isInteger(attempt.inputTokens) && (attempt.inputTokens as number) >= 0) {
    into.inputTokens += attempt.inputTokens as number;
    model.inputTokens += attempt.inputTokens as number;
  }
  if (Number.isInteger(attempt.outputTokens) && (attempt.outputTokens as number) >= 0) {
    into.outputTokens += attempt.outputTokens as number;
    model.outputTokens += attempt.outputTokens as number;
  }
  if (Number.isInteger(attempt.inputTokens) || Number.isInteger(attempt.outputTokens)) into.attemptsWithUsage++;
  if (!attempt.ok && attempt.errorCode) {
    // Error codes are enum-like; the cap only guards pathological upstreams.
    if (Object.keys(into.errors).length < 64 || into.errors[attempt.errorCode] !== undefined) {
      into.errors[attempt.errorCode] = (into.errors[attempt.errorCode] ?? 0) + 1;
    }
  }
}

/** Per-turn meter. One instance per turn, held by the runtime; reported in
 * the turn response and the sampled log. Never persisted to D1. */
export class TurnAiMeter {
  private usage = emptySnapshot();
  record(attempt: AiAttempt): void {
    foldAttempt(this.usage, attempt);
  }
  snapshot(): AiUsageSnapshot {
    return structuredClone(this.usage);
  }
}

/** Isolate-global cumulative totals since the worker started. Bounded
 * scalars only (per-model rows are capped by the model allowlist in
 * practice); no per-request data is retained. */
const globalUsage = emptySnapshot();

export function recordGlobalAttempt(attempt: AiAttempt): void {
  foldAttempt(globalUsage, attempt);
}

export function globalAiUsage(): AiUsageSnapshot {
  return structuredClone(globalUsage);
}

/** Test-only reset for the isolate-global aggregate. Not RPC-exposed. */
export function clearGlobalAiUsage(): void {
  const fresh = emptySnapshot();
  globalUsage.calls = fresh.calls;
  globalUsage.ok = fresh.ok;
  globalUsage.failed = fresh.failed;
  globalUsage.inputTokens = fresh.inputTokens;
  globalUsage.outputTokens = fresh.outputTokens;
  globalUsage.attemptsWithUsage = fresh.attemptsWithUsage;
  for (const key of Object.keys(globalUsage.byModel)) delete globalUsage.byModel[key];
  for (const key of Object.keys(globalUsage.errors)) delete globalUsage.errors[key];
}

function reportedUsage(raw: unknown): { inputTokens?: number; outputTokens?: number } {
  const usage = (raw as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } } | null)?.usage;
  const input = usage?.prompt_tokens, output = usage?.completion_tokens;
  return {
    ...(Number.isInteger(input) && (input as number) >= 0 ? { inputTokens: input as number } : {}),
    ...(Number.isInteger(output) && (output as number) >= 0 ? { outputTokens: output as number } : {}),
  };
}

/** Single choke point for Workers AI model calls.
 *
 * @param ai Workers AI binding.
 * @param models Ordered model preference list. Only `models[0]` is attempted;
 *   later entries are for ladder drivers, which call once per entry.
 * @param params Request body, passed through untouched.
 * @param opts `operation` labels the attempt (reasoning op or 'ner');
 *   `meter` receives the per-turn record (null skips it); `options` is the
 *   verbatim third `ai.run` argument (e.g. AI Gateway caching).
 * @returns The backend response object, unchanged.
 * @throws The backend error, unchanged (taxonomy passthrough).
 */
export async function runAiModel(
  ai: Pick<Ai, 'run'>,
  models: readonly string[],
  params: any,
  opts?: { operation?: string; meter?: TurnAiMeter | null; options?: any },
): Promise<any> {
  if (!Array.isArray(models) || models.length === 0 || typeof models[0] !== 'string' || !models[0]) {
    throw new Error('AI_MODEL_LIST_EMPTY');
  }
  const model = models[0];
  const operation = opts?.operation ?? 'infer';
  const started = Date.now();
  try {
    const raw = opts?.options !== undefined ? await ai.run(model, params, opts.options) : await ai.run(model, params);
    const attempt: AiAttempt = { model, operation, ok: true, ...reportedUsage(raw), durationMs: Date.now() - started };
    opts?.meter?.record(attempt);
    recordGlobalAttempt(attempt);
    return raw;
  } catch (error) {
    const attempt: AiAttempt = {
      model, operation, ok: false,
      errorCode: error instanceof Error && error.message ? error.message.slice(0, 128) : 'ERROR',
      durationMs: Date.now() - started,
    };
    opts?.meter?.record(attempt);
    recordGlobalAttempt(attempt);
    throw error;
  }
}

/** Fraction of turns emitting the usage log line. Full per-turn figures are
 * always on the turn response; the log is a sampled observability tap. */
export const AI_METER_LOG_SAMPLE = 0.05;

/** Sampled per-turn usage log. No session, tenant, or content data. */
export function maybeLogTurnAiUsage(turnId: unknown, usage: AiUsageSnapshot, sample: () => number = Math.random): void {
  if (sample() >= AI_METER_LOG_SAMPLE) return;
  console.log(JSON.stringify({ level: 'info', event: 'ai_usage', turnId, usage }));
}
