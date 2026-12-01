import { assert } from './common.ts';
import { recordGlobalAttempt } from './ai-meter.ts';
import {
  CEREBRAS_QWEN_3_8_27B_MODEL, DIRECT_OPENAI_LADDER_RUNGS, GEMINI_3_5_FLASH_LITE_MODEL, GROQ_QWEN_27B_MODEL, WORKERS_AI_MODELS,
  CerebrasProvider, GoogleDirectProvider, GoogleProvider, GroqProvider, OpenAiCompatProvider, WorkersAiProvider, buildTeamProvider, liveProvider,
  teamAiFromEnv, type ModelOperation, type ReasoningProvider,
} from './providers.ts';

/** Workers AI fallback ladder: ordered rungs over the `runAiModel` choke point.
 *
 * Rungs (reasoning): primary (policy provider) -> L1 fast alternates
 * (Cerebras qwen-3.8-27b where its key is configured, then alternate Workers
 * AI models for per-model limits) -> L2 alternate gateway
 * provider (Groq/Google, only where keys are configured) -> L4 explicit
 * temporarily-unavailable
 * (turn-level conversion, never faked content). L3 is the trust path:
 * deterministic-only detection (trust deterministic layers + local fast nets)
 * with an explicit DEGRADED flag and a recall-gate exemption per degraded
 * turn; PII fails closed (redact/block, never pass through).
 *
 * Same-account (Workers AI binding) attempts are gated by an isolate-global
 * circuit breaker: account-exhaustion signatures (daily neuron quota) open it,
 * later passes skip same-account rungs and jump to L2/L3, and a half-open
 * probe per cooldown window re-checks. Total turn budget is enforced across
 * rungs: every attempt races the remaining turn budget, so fallback never
 * multiplies timeouts; the primary additionally races a shorter tail cap
 * (FALLBACK_PRIMARY_TAIL_MS) so a degraded-but-answering primary yields to
 * L1/L2 fast. Metrics are in-memory + sampled log only; nothing here
 * writes D1. Provider keys come from worker secrets/env and are never logged
 * (only key presence per provider kind).
 */

export type LadderRungId = 'primary' | 'L1' | 'L2';

export interface LadderAttempt {
  rung: LadderRungId;
  provider: string;
  model: string;
  ok: boolean;
  /** Tries on this rung during this pass (per-rung attempts config). */
  tries: number;
  errorCode?: string;
  /** Set when the raw winner came from the delayed hedge provider, not the
   * rung's primary delegate (rung stays the active rung for ladder semantics). */
  hedge?: boolean;
  skipped?: boolean;
  skipReason?: 'breaker-open' | 'account-exhaustion' | 'kill-switch' | 'budget' | 'no-delegates';
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
}

/* ------------------------------------------------------- error taxonomy */

const EXHAUSTION_MESSAGE = /used up your daily free allocation/i;

/** True when the error (raw binding shape or mapped taxonomy code) signals
 * account-level neuron exhaustion, which cannot clear within a turn and must
 * skip same-account retries. Mirrors the mapping in providers.ts without
 * importing its internals: both layers stay in sync through the shared
 * WORKERS_AI_ERROR_4006 code and the raw 4006 shape. */
export function isAccountExhaustion(error: unknown): boolean {
  if (error instanceof Error && error.message === 'WORKERS_AI_ERROR_4006') return true;
  const raw = error as { code?: unknown; status?: unknown; message?: unknown } | null;
  if (!raw || typeof raw !== 'object') return false;
  if (raw.code === 4006 || raw.code === '4006') return true;
  return typeof raw.message === 'string' && EXHAUSTION_MESSAGE.test(raw.message);
}

/** True for provider-side availability failures (transport, quota,
 * rate-limit, gateway, timeouts): the L4-eligible class, converted at the
 * turn level to an explicit temporarily-unavailable reply. Reasoning,
 * validation, trust-verdict, budget, and session codes are NOT availability
 * failures and keep the legacy failure path. */
export function isAvailabilityFailure(code: string): boolean {
  if (typeof code !== 'string' || !code) return false;
  if (code === 'PROVIDER_TIMEOUT' || code === 'PRIMARY_TAIL_TIMEOUT' || code === 'PROVIDER_RATE_LIMIT') return true;
  if (code.startsWith('WORKERS_AI_')) return true;
  if (code.startsWith('GOOGLE_') || code.startsWith('GROQ_') || code.startsWith('CEREBRAS_') || code.startsWith('BYOK_')) {
    // Construction-time key/binding codes never reach a turn, but exclude
    // them anyway: they are operator config, not provider availability.
    return !/_(KEY_REQUIRED|KEY_REJECTED|KEY_RESTRICTED|KEY_REVOKED|BINDING_REQUIRED|MODEL_INVALID|MODEL_REQUIRED|SCHEMA_REJECTED|LOCATION_RESTRICTED|PROVIDER_UNSUPPORTED|TRANSPORT_INVALID)$/.test(code);
  }
  return false;
}

/** L4 user-facing reply: explicit unavailability, never faked content. */
export const L4_UNAVAILABLE_REPLY = 'The assistant is temporarily unavailable. Please try again in a moment.';

/* ------------------------------------------------------------------ config */

export type LadderL2Kind = 'groq' | 'google' | 'google-direct' | 'workers-ai'
  | 'opentyphoon' | 'routmy' | 'experimentallabs' | 'anyapi' | 'dreamprompting' | 'regolo' | 'freemodel';

export interface LadderConfig {
  /** Master switch (FALLBACK_LADDER, default on). Off = bare primary provider. */
  enabled: boolean;
  /** Per-layer kill switches (FALLBACK_L1/L2/L3, default on). */
  l1: boolean; l2: boolean; l3: boolean;
  /** Rung order after primary (FALLBACK_ORDER, default L1,L2). */
  order: ('L1' | 'L2')[];
  /** Explicit L1 model list (FALLBACK_L1_MODELS); null = auto alternate. */
  l1Models: string[] | null;
  /** L2 provider kinds in try order (FALLBACK_L2_PROVIDERS, default groq,google).
   * 'workers-ai' expands FALLBACK_L2_WORKERS_AI_MODELS; 'google-direct' is the
   * direct Google REST transport (a different rung from gateway 'google').
   * The seven direct OpenAI-compatible kinds (opentyphoon, routmy,
   * experimentallabs, anyapi, dreamprompting, regolo, freemodel) resolve
   * from DIRECT_OPENAI_LADDER_RUNGS, key-gated per rung. */
  l2Providers: LadderL2Kind[];
  /** Workers AI models for L2 'workers-ai' entries; null = none. */
  l2WorkersAiModels: string[] | null;
  /** Tries per rung delegate (FALLBACK_L1_ATTEMPTS / FALLBACK_L2_ATTEMPTS, default 1). */
  l1Attempts: number; l2Attempts: number;
  /** Breaker cooldown before a half-open probe (FALLBACK_BREAKER_COOLDOWN_MS, default 5 min). */
  breakerCooldownMs: number;
  /** Minimum remaining turn budget to start a rung (FALLBACK_MIN_RUNG_MS, default 1s). */
  minRungMs: number;
  /** Primary tail budget (FALLBACK_PRIMARY_TAIL_MS, default 8s): the primary
   * rung races this cap instead of the whole remaining turn budget, so a
   * degraded-but-answering primary falls through to L1/L2 instead of burning
   * the turn. Fallback rungs keep the full remainder (unmeasured, outage-
   * grade). Grounded: primary p90 1.1s/call, healthy max 1.8s (n=36, Oct
   * 2026); observed spikes 4-21s. */
  primaryTailMs: number;
  /** Sample rate for uneventful per-turn ladder logs (FALLBACK_LOG_SAMPLE, default 0.05). */
  logSample: number;
  /** Delayed cross-provider hedge (MODEL_HEDGE, default off; staging experiments
   * only). For the named operations, a second provider starts after `delayMs`
   * and the first raw response wins. Runtime validators still run on the
   * winner, so no reply quality is traded; cost is duplicate inference.
   * delayMs is grounded in the measured healthy synthesize p50 (~670-740 ms):
   * the hedge must not fire on a healthy primary. MODEL_HEDGE_LANE picks which
   * lane supplies the second provider (l1 default, l2 alternative). */
  hedge: { enabled: boolean; delayMs: number; operations: string[]; lane: 'l1' | 'l2' };
}

/** Kill-switch spellings, extending the TRUST_FAST_NER=0 pattern. */
export function switchOff(raw: unknown): boolean {
  return typeof raw === 'string' && ['0', 'off', 'false', 'no'].includes(raw.trim().toLowerCase());
}
/** Hedge is opt-in: only explicit on-spellings enable it. */
export function switchOn(raw: unknown): boolean {
  return typeof raw === 'string' && ['1', 'on', 'true', 'yes'].includes(raw.trim().toLowerCase());
}

function num(raw: unknown, fallback: number, min: number, max: number): number {
  const value = typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function fraction(raw: unknown, fallback: number): number {
  const value = typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
  if (!Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

function csv(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

export const LADDER_DEFAULTS: LadderConfig = {
  enabled: true, l1: true, l2: true, l3: true, order: ['L1', 'L2'], l1Models: null,
  // Ordered by measured bench speed among schema-healthy rungs (2026-11-26).
  // opentyphoon excluded: ignores json_schema (returns tool-shape 3/3);
  // re-arm explicitly via FALLBACK_L2_PROVIDERS if that changes.
  l2Providers: ['groq', 'google', 'regolo', 'routmy', 'anyapi', 'dreamprompting', 'experimentallabs', 'freemodel'], l2WorkersAiModels: null, l1Attempts: 1, l2Attempts: 1,
  breakerCooldownMs: 300_000, minRungMs: 1000, logSample: 0.05, primaryTailMs: 8_000,
  hedge: { enabled: false, delayMs: 1_500, operations: ['synthesize'], lane: 'l1' },
};

export function ladderConfigFromEnv(env: unknown): LadderConfig {
  const get = (key: string): unknown => (env as Record<string, unknown> | null)?.[key];
  const order = csv(get('FALLBACK_ORDER')).filter((t) => t === 'L1' || t === 'L2') as ('L1' | 'L2')[];
  const l2 = csv(get('FALLBACK_L2_PROVIDERS')).filter((t): t is LadderL2Kind => t === 'groq' || t === 'google' || t === 'google-direct' || t === 'workers-ai' || t in DIRECT_OPENAI_LADDER_RUNGS);
  const l1Models = csv(get('FALLBACK_L1_MODELS'));
  const l2WorkersAiModels = csv(get('FALLBACK_L2_WORKERS_AI_MODELS'));
  return {
    enabled: !switchOff(get('FALLBACK_LADDER')),
    l1: !switchOff(get('FALLBACK_L1')),
    l2: !switchOff(get('FALLBACK_L2')),
    l3: !switchOff(get('FALLBACK_L3')),
    order: order.length ? [...new Set(order)] : [...LADDER_DEFAULTS.order],
    l1Models: l1Models.length ? [...new Set(l1Models)] : null,
    l2Providers: l2.length ? [...new Set(l2)] : [...LADDER_DEFAULTS.l2Providers],
    l2WorkersAiModels: l2WorkersAiModels.length ? [...new Set(l2WorkersAiModels)] : null,
    l1Attempts: num(get('FALLBACK_L1_ATTEMPTS'), 1, 1, 3),
    l2Attempts: num(get('FALLBACK_L2_ATTEMPTS'), 1, 1, 3),
    breakerCooldownMs: num(get('FALLBACK_BREAKER_COOLDOWN_MS'), 300_000, 1_000, 3_600_000),
    minRungMs: num(get('FALLBACK_MIN_RUNG_MS'), 1_000, 0, 30_000),
    logSample: fraction(get('FALLBACK_LOG_SAMPLE'), 0.05),
    primaryTailMs: num(get('FALLBACK_PRIMARY_TAIL_MS'), 8_000, 1_000, 120_000),
    hedge: {
      enabled: switchOn(get('MODEL_HEDGE')),
      delayMs: num(get('MODEL_HEDGE_DELAY_MS'), 1_500, 0, 30_000),
      operations: (() => { const ops = csv(get('MODEL_HEDGE_OPERATIONS')); return ops.length ? [...new Set(ops)] : [...LADDER_DEFAULTS.hedge.operations]; })(),
      lane: get('MODEL_HEDGE_LANE') === 'l2' ? 'l2' : 'l1',
    },
  };
}

/* ---------------------------------------------------------- circuit breaker */

export type BreakerState = 'closed' | 'open' | 'half-open';

export interface BreakerSnapshot {
  state: BreakerState;
  opens: number;
  shortCircuits: number;
  halfOpenProbes: number;
  halfOpenSuccesses: number;
  lastExhaustionCode: string;
}

/** Same-account (Workers AI) circuit breaker. Opens on account-exhaustion
 * signatures only — per-model errors never trip it. While open, same-account
 * attempts short-circuit; one half-open probe per cooldown window re-checks.
 * Every decision (open, short-circuit, probe, close) logs explicitly and
 * bumps an in-memory counter. Time and logging inject for unit tests. */
export class WorkersAiBreaker {
  private state: BreakerState = 'closed';
  private openedAt = 0;
  private probing = false;
  private probedAt = 0;
  private opens = 0;
  private shortCircuits = 0;
  private halfOpenProbes = 0;
  private halfOpenSuccesses = 0;
  private lastExhaustionCode = 'WORKERS_AI_ERROR_4006';
  constructor(private now: () => number = Date.now, private log: (line: string) => void = console.log) {}

  /** Consult before a same-account attempt. A denied gate short-circuits;
   * an allowed gate must be settled with exactly one record() call. */
  gate(cooldownMs: number): { allow: boolean; state: BreakerState; probe: boolean } {
    const now = this.now();
    if (this.state === 'open' && now - this.openedAt >= cooldownMs) {
      this.state = 'half-open';
      this.probing = false;
    }
    if (this.state === 'half-open') {
      // Probe lease: a probe preempted before settling (turn budget) must not
      // wedge the breaker; after one cooldown window the slot re-opens.
      if (this.probing && now - this.probedAt < cooldownMs) {
        this.shortCircuits++;
        this.log(JSON.stringify({ level: 'info', event: 'fallback_breaker', decision: 'short-circuit', state: this.state, shortCircuits: this.shortCircuits }));
        return { allow: false, state: this.state, probe: false };
      }
      this.probing = true;
      this.probedAt = now;
      this.halfOpenProbes++;
      this.log(JSON.stringify({ level: 'info', event: 'fallback_breaker', decision: 'half-open-probe', state: this.state, halfOpenProbes: this.halfOpenProbes }));
      return { allow: true, state: this.state, probe: true };
    }
    if (this.state === 'open') {
      this.shortCircuits++;
      this.log(JSON.stringify({ level: 'info', event: 'fallback_breaker', decision: 'short-circuit', state: this.state, shortCircuits: this.shortCircuits }));
      return { allow: false, state: this.state, probe: false };
    }
    return { allow: true, state: this.state, probe: false };
  }

  /** Settle an allowed same-account attempt. Only exhaustion opens (or
   * re-opens) the breaker; any other outcome closes a half-open probe and
   * is a no-op when closed. */
  record(outcome: 'success' | 'exhaustion' | 'other', errorCode?: string): void {
    if (outcome === 'exhaustion') {
      if (typeof errorCode === 'string' && errorCode) this.lastExhaustionCode = errorCode.slice(0, 128);
      this.state = 'open';
      this.openedAt = this.now();
      this.probing = false;
      this.opens++;
      this.log(JSON.stringify({ level: 'warn', event: 'fallback_breaker', decision: 'open', opens: this.opens, code: this.lastExhaustionCode }));
      return;
    }
    if (this.state === 'half-open' && this.probing) {
      this.probing = false;
      this.state = 'closed';
      this.halfOpenSuccesses++;
      this.log(JSON.stringify({ level: 'info', event: 'fallback_breaker', decision: 'close', halfOpenSuccesses: this.halfOpenSuccesses, outcome }));
    }
  }

  snapshot(): BreakerSnapshot {
    return {
      state: this.state, opens: this.opens, shortCircuits: this.shortCircuits,
      halfOpenProbes: this.halfOpenProbes, halfOpenSuccesses: this.halfOpenSuccesses,
      lastExhaustionCode: this.lastExhaustionCode,
    };
  }
}

let sharedBreaker: WorkersAiBreaker | null = null;

/** Isolate-global breaker. Shared by reasoning L1 and trust fast-NER so one
 * exhaustion signal protects every same-account surface. */
export function workersAiBreaker(): WorkersAiBreaker {
  return (sharedBreaker ??= new WorkersAiBreaker());
}

/** Test-only reset for the isolate-global breaker. Not RPC-exposed. */
export function resetWorkersAiBreaker(): void {
  sharedBreaker = null;
}

/* ----------------------------------------------------------------- metrics */

const ladderMetrics = {
  passes: 0, primaryWins: 0, l1Wins: 0, l2Wins: 0, hedgeWins: 0, exhausted: 0,
  unavailableTurns: 0, degradedTurns: 0, degradedChunks: 0, budgetSkips: 0,
  primaryTailTimeouts: 0,
};

export interface LadderMetricsSnapshot {
  passes: number; primaryWins: number; l1Wins: number; l2Wins: number; hedgeWins: number; exhausted: number;
  unavailableTurns: number; degradedTurns: number; degradedChunks: number; budgetSkips: number;
  primaryTailTimeouts: number;
}

export function ladderMetricsSnapshot(): LadderMetricsSnapshot & { breaker: BreakerSnapshot } {
  return { ...ladderMetrics, breaker: workersAiBreaker().snapshot() };
}

/** Test-only reset for the isolate-global ladder metrics. Not RPC-exposed. */
export function clearLadderMetrics(): void {
  for (const key of Object.keys(ladderMetrics) as (keyof typeof ladderMetrics)[]) ladderMetrics[key] = 0;
}

export function recordDegradedChunk(): void {
  ladderMetrics.degradedChunks++;
}

export interface LadderTurnSummary {
  turnId: unknown;
  engaged: boolean;
  rungs: string[];
  ok: boolean;
  unavailable: boolean;
  degraded: boolean;
}

/** Per-turn ladder log. Turns that engaged fallback, degraded, or went
 * unavailable always log; uneventful primary-only turns sample. */
export function maybeLogLadderTurn(summary: LadderTurnSummary, sample: () => number = Math.random, config?: Pick<LadderConfig, 'logSample'>): void {
  if (!summary.engaged && !summary.unavailable && !summary.degraded && sample() >= (config?.logSample ?? LADDER_DEFAULTS.logSample)) return;
  console.log(JSON.stringify({ level: summary.unavailable ? 'warn' : 'info', event: 'fallback_ladder', ...summary }));
}

export function recordLadderTurn(summary: Pick<LadderTurnSummary, 'unavailable' | 'degraded'>): void {
  if (summary.unavailable) ladderMetrics.unavailableTurns++;
  if (summary.degraded) ladderMetrics.degradedTurns++;
}

/* -------------------------------------------------------- ladder provider */

export interface LadderContext {
  /** Absolute turn deadline (epoch ms); every rung races the remainder. */
  deadline: () => number;
  /** Receives the full rung trace of each pass (accumulated by the runtime). */
  onPass?: (trace: LadderAttempt[]) => void;
}

const sameAccount = (provider: ReasoningProvider): boolean => provider.provider === 'cloudflare-workers-ai';

/** Ordered reasoning ladder over provider delegates. Pass 1 tries the
 * primary; later rungs engage only on failure, so steady-state turns spend
 * exactly the primary call. Same-account rungs consult the breaker;
 * account-exhaustion skips the remaining same-account rungs and jumps to
 * L2/L4. On total exhaustion the LAST error is rethrown unchanged (taxonomy
 * passthrough — the outer model retry policy and turn-level L4 conversion
 * apply as usual). When every rung short-circuits without an attempt, the
 * breaker's recent exhaustion code is thrown (fail-fast, L4-eligible). */
export class LadderReasoningProvider implements ReasoningProvider {
  provider: string;
  readonly model: string;
  lastUsage: { inputTokens: number; outputTokens: number } | null = null;
  lastExchange: import('./providers.ts').ModelExchange | null = null;
  private meter: import('./ai-meter.ts').TurnAiMeter | null = null;
  private context: LadderContext | null = null;
  lastLadderTrace: LadderAttempt[] = [];
  lastRung: { provider: string; model: string } | null = null;
  constructor(
    private primary: ReasoningProvider,
    private l1: ReasoningProvider[],
    private l2: ReasoningProvider[],
    private config: LadderConfig,
    private breaker: WorkersAiBreaker = workersAiBreaker(),
  ) {
    this.provider = primary.provider;
    this.model = primary.model;
  }
  get aiMeter(): import('./ai-meter.ts').TurnAiMeter | null { return this.meter; }
  set aiMeter(meter: import('./ai-meter.ts').TurnAiMeter | null) {
    this.meter = meter;
    for (const delegate of [this.primary, ...this.l1, ...this.l2]) delegate.aiMeter = meter;
  }
  setLadderContext(context: LadderContext): void {
    this.context = context;
  }
  /** Rung inventory for ops (key presence only — never key values). */
  describe(): { primary: string; l1: string[]; l2: string[] } {
    return {
      primary: `${this.primary.provider}:${this.primary.model}`,
      l1: this.l1.map((d) => `${d.provider}:${d.model}`),
      l2: this.l2.map((d) => `${d.provider}:${d.model}`),
    };
  }
  /** Second provider for a delayed hedge: configured lane first, the other
   * lane when the configured one is empty. Never the primary itself. */
  private hedgeDelegate(): ReasoningProvider | null {
    const preferred = this.config.hedge.lane === 'l1' ? this.l1 : this.l2;
    const other = this.config.hedge.lane === 'l1' ? this.l2 : this.l1;
    return preferred.find((d) => d !== this.primary) ?? other.find((d) => d !== this.primary) ?? null;
  }

  /** Race one primary call against a delayed second provider. Returns the raw
   * winner AND the provider that produced it, so the caller's existing rung
   * bookkeeping (and, on primary failure, the normal L1/L2 fallback) stays
   * intact. A hedge failure is non-fatal; a primary failure still rejects so
   * the caller's catch can advance to the next rung. All reply validators run
   * later in the runtime on the raw winning response - no quality is traded. */
  private async hedgeRace(
    primaryCall: () => Promise<any>, primary: ReasoningProvider,
    secondary: ReasoningProvider, operation: ModelOperation,
    input: any, turn: number, round: number,
  ): Promise<{ value: any; winner: ReasoningProvider }> {
    let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
    const primaryPromise = primaryCall().then((value) => ({ value, winner: primary }));
    const hedgePromise = new Promise<{ value: any; winner: ReasoningProvider } | null>((resolve) => {
      hedgeTimer = setTimeout(() => {
        secondary.call(operation, input, turn, round).then(
          (value) => resolve({ value, winner: secondary }),
          () => resolve(null), // a failed hedge never fails the turn
        );
      }, this.config.hedge.delayMs);
    });
    // A hedge that fails resolves null; map it to a never-settling promise so it
    // cannot win the race. The timer is cleared in finally on the fast path.
    const hedgeWinner = hedgePromise.then((h) => h ?? new Promise<never>(() => {}));
    try {
      return await Promise.race([primaryPromise, hedgeWinner]);
    } finally {
      if (hedgeTimer) clearTimeout(hedgeTimer);
    }
  }

  async call(operation: ModelOperation, input: any, turn: number, round: number): Promise<any> {
    const trace: LadderAttempt[] = [];
    const deadline = this.context?.deadline ?? (() => Date.now() + 60_000);
    ladderMetrics.passes++;
    const groups: { id: LadderRungId; delegates: ReasoningProvider[]; attempts: number; enabled: boolean }[] = [
      { id: 'primary', delegates: [this.primary], attempts: 1, enabled: true },
      ...this.config.order.map((id) => id === 'L1'
        ? { id, delegates: this.l1, attempts: this.config.l1Attempts, enabled: this.config.l1 }
        : { id, delegates: this.l2, attempts: this.config.l2Attempts, enabled: this.config.l2 }),
    ];
    let lastError: unknown = null;
    let skipSameAccount = false;
    for (const group of groups) {
      if (!group.enabled) {
        trace.push({ rung: group.id, provider: group.delegates[0]?.provider ?? group.id, model: group.delegates[0]?.model ?? '', ok: false, tries: 0, skipped: true, skipReason: 'kill-switch' });
        continue;
      }
      if (group.id !== 'primary' && group.delegates.length === 0) {
        trace.push({ rung: group.id, provider: group.id, model: '', ok: false, tries: 0, skipped: true, skipReason: 'no-delegates' });
        continue;
      }
      for (const delegate of group.delegates) {
        // The hedge is scoped to the primary rung. It races inside this rung
        // so a primary failure still falls through to L1/L2 exactly as before.
        const hedgeSecondary = group.id === 'primary' && this.config.hedge.enabled
          && this.config.hedge.operations.includes(operation) && this.hedgeDelegate();
        const gated = sameAccount(delegate);
        if (gated && skipSameAccount) {
          trace.push({ rung: group.id, provider: delegate.provider, model: delegate.model, ok: false, tries: 0, skipped: true, skipReason: 'account-exhaustion' });
          continue;
        }
        // Budget first: a denied gate must never consume a half-open probe
        // slot for an attempt that cannot start.
        const remaining = deadline() - Date.now();
        if (remaining < this.config.minRungMs) {
          ladderMetrics.budgetSkips++;
          trace.push({ rung: group.id, provider: delegate.provider, model: delegate.model, ok: false, tries: 0, skipped: true, skipReason: 'budget' });
          lastError = new Error('TURN_TIME_BUDGET_EXHAUSTED');
          break;
        }
        if (gated) {
          const gate = this.breaker.gate(this.config.breakerCooldownMs);
          if (!gate.allow) {
            trace.push({ rung: group.id, provider: delegate.provider, model: delegate.model, ok: false, tries: 0, skipped: true, skipReason: 'breaker-open' });
            continue;
          }
        }
        this.lastRung = { provider: delegate.provider, model: delegate.model };
        const started = Date.now();
        let tries = 0;
        for (let attempt = 0; attempt < group.attempts; attempt++) {
          tries++;
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const budgetLeft = deadline() - Date.now();
            // Primary-only tail cap: a degraded-but-answering primary must
            // yield to L1/L2 after primaryTailMs instead of sitting on the
            // whole remainder. Fallbacks keep the full remainder.
            const raced = group.id === 'primary' ? Math.min(budgetLeft, this.config.primaryTailMs) : budgetLeft;
            const raceCode = group.id === 'primary' && this.config.primaryTailMs < budgetLeft
              ? 'PRIMARY_TAIL_TIMEOUT' : 'TURN_TIME_BUDGET_EXHAUSTED';
            const callPromise = hedgeSecondary
              ? this.hedgeRace(() => delegate.call(operation, input, turn, round), delegate, hedgeSecondary, operation, input, turn, round)
              : delegate.call(operation, input, turn, round).then((value) => ({ value, winner: delegate }));
            const racedResult = await Promise.race([
              callPromise,
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(raceCode)), Math.max(0, raced));
              }),
            ]);
            const value = racedResult.value;
            const winner = racedResult.winner;
            const wonByHedge = hedgeSecondary !== null && winner !== delegate;
            if (gated) this.breaker.record('success');
            this.lastRung = { provider: winner.provider, model: winner.model };
            this.lastUsage = winner.lastUsage ?? null;
            this.lastExchange = winner.lastExchange ?? null;
            this.recordLadder(operation, winner, true, winner.lastUsage);
            trace.push({
              rung: group.id, provider: winner.provider, model: winner.model,
              ok: true, tries, durationMs: Date.now() - started,
              ...(wonByHedge ? { hedge: true } : {}),
              ...(this.usageOf(winner.lastUsage)),
            });
            if (wonByHedge) ladderMetrics.hedgeWins++;
            else if (group.id === 'primary') ladderMetrics.primaryWins++;
            else if (group.id === 'L1') ladderMetrics.l1Wins++;
            else ladderMetrics.l2Wins++;
            this.lastLadderTrace = trace;
            this.context?.onPass?.(trace);
            return value;
          } catch (error) {
            const code = error instanceof Error && error.message ? error.message : 'ERROR';
            if (code === 'TURN_TIME_BUDGET_EXHAUSTED' || code === 'PRIMARY_TAIL_TIMEOUT') {
              if (code === 'TURN_TIME_BUDGET_EXHAUSTED') ladderMetrics.budgetSkips++;
              else {
                ladderMetrics.primaryTailTimeouts++;
                this.recordLadder(operation, delegate, false, null, code);
              }
              trace.push({ rung: group.id, provider: delegate.provider, model: delegate.model, ok: false, tries, errorCode: code, durationMs: Date.now() - started });
              lastError = error;
              break;
            }
            if (gated && isAccountExhaustion(error)) {
              this.breaker.record('exhaustion', code);
              this.recordLadder(operation, delegate, false, null, code);
              trace.push({ rung: group.id, provider: delegate.provider, model: delegate.model, ok: false, tries, errorCode: code, durationMs: Date.now() - started });
              lastError = error;
              // Same-account retries cannot help: skip them, jump to L2/L4.
              skipSameAccount = true;
              break;
            }
            if (gated) this.breaker.record('other');
            this.recordLadder(operation, delegate, false, null, code);
            lastError = error;
            // Tries remain on this rung: immediate re-try (outer model retry
            // supplies backoff across passes); else fall through to next rung.
            if (attempt + 1 < group.attempts) continue;
            trace.push({ rung: group.id, provider: delegate.provider, model: delegate.model, ok: false, tries, errorCode: code, durationMs: Date.now() - started });
            break;
          } finally {
            clearTimeout(timer);
          }
        }
      }
    }
    ladderMetrics.exhausted++;
    this.lastLadderTrace = trace;
    this.context?.onPass?.(trace);
    if (lastError) throw lastError;
    // Every rung short-circuited without an attempt (breaker-open across all
    // same-account rungs and no L2 delegates): fail fast with the breaker's
    // recent exhaustion evidence instead of inventing a new code.
    throw new Error(this.breaker.snapshot().lastExhaustionCode);
  }
  private usageOf(usage: { inputTokens: number; outputTokens: number } | null | undefined): { inputTokens?: number; outputTokens?: number } {
    if (!usage || !Number.isInteger(usage.inputTokens) || !Number.isInteger(usage.outputTokens)) return {};
    return { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens };
  }
  /** Records gateway (non-Workers-AI) attempts on the turn meter, primary
   * rung included: gateway providers never touch the choke point, so without
   * this their spend would be invisible on aiUsage. Workers AI attempts are
   * recorded by the choke point itself and must not double-count. */
  private recordLadder(operation: ModelOperation, delegate: ReasoningProvider, ok: boolean, usage: { inputTokens: number; outputTokens: number } | null | undefined, errorCode?: string): void {
    if (sameAccount(delegate)) return;
    const attempt = {
      model: delegate.model, operation, ok,
      ...(ok ? this.usageOf(usage) : { errorCode: (errorCode ?? 'ERROR').slice(0, 128) }),
    };
    this.meter?.record(attempt);
    recordGlobalAttempt(attempt);
  }
}

/* --------------------------------------------------------------- builder */

function hasGateway(ai: unknown): ai is Ai {
  return !!ai && typeof (ai as { gateway?: unknown }).gateway === 'function';
}

function hasKey(env: unknown, name: string): boolean {
  const value = (env as Record<string, unknown> | null)?.[name];
  return typeof value === 'string' && !!value.trim();
}

/** Builds the live reasoning provider: primary wrapped in the ordered
 * ladder, or the bare primary when FALLBACK_LADDER=0. L1 = alternate
 * Cerebras qwen-3.8-27b first when CEREBRAS_API_KEY is configured, then
 * Workers AI models (auto or FALLBACK_L1_MODELS, primary excluded).
 * Owner-ordered 2026-11-23: qwen replaces the gpt-oss model after the
 * schema-quality regression; L2 =
 * FALLBACK_L2_PROVIDERS in order — gateway providers with configured keys,
 * direct Google REST, FALLBACK_L2_WORKERS_AI_MODELS (exact transport
 * id excluded when it is the primary), and the direct OpenAI-compatible
 * rungs (opentyphoon, routmy, experimentallabs, anyapi, dreamprompting,
 * regolo, freemodel, vireonix), each armed only when its key env
 * from DIRECT_OPENAI_LADDER_RUNGS is configured. */
export function liveReasoningProvider(policy: any, env: unknown): ReasoningProvider {
  // Team BYOK override (free tier must, paid may): bare primary, never the
  // platform ladder — team-keyed turns must not spend platform inference.
  const team = teamAiFromEnv(env);
  if (team) return buildTeamProvider(team, env as { AI?: Ai; CLOUDFLARE_AI_GATEWAY_ID?: string });
  const primary = liveProvider(policy, env as { AI?: Ai; GOOGLE_API_KEY?: string; GROQ_API_KEY?: string; CLOUDFLARE_AI_GATEWAY_ID?: string });
  const config = ladderConfigFromEnv(env);
  if (!config.enabled) return primary;
  assert(primary && typeof primary.call === 'function', 'REASONING_PROVIDER_INVALID');
  const ai = (env as { AI?: unknown }).AI;
  const gatewayId = (env as { CLOUDFLARE_AI_GATEWAY_ID?: string }).CLOUDFLARE_AI_GATEWAY_ID ?? 'default';
  const l1: ReasoningProvider[] = [];
  if (config.l1 && hasGateway(ai) && hasKey(env, 'CEREBRAS_API_KEY')) {
    l1.push(new CerebrasProvider((env as { CEREBRAS_API_KEY?: string }).CEREBRAS_API_KEY, CEREBRAS_QWEN_3_8_27B_MODEL, ai, gatewayId));
  }
  if (config.l1 && ai && typeof (ai as { run?: unknown }).run === 'function') {
    const auto = (WORKERS_AI_MODELS as readonly string[]).filter((m) => m !== (primary as ReasoningProvider).model);
    const models = config.l1Models ?? (primary.provider === 'cloudflare-workers-ai' ? auto : [...(WORKERS_AI_MODELS as readonly string[])]);
    for (const model of models) {
      if (model === (primary as ReasoningProvider).model) continue;
      l1.push(new WorkersAiProvider(ai as Pick<Ai, 'run'>, model));
    }
  }
  const l2: ReasoningProvider[] = [];
  if (config.l2) {
    const canRun = ai && typeof (ai as { run?: unknown }).run === 'function';
    for (const kind of config.l2Providers) {
      if (kind === 'groq' && hasGateway(ai) && hasKey(env, 'GROQ_API_KEY') && !isPrimaryKind(primary, 'groq')) {
        l2.push(new GroqProvider((env as { GROQ_API_KEY?: string }).GROQ_API_KEY, GROQ_QWEN_27B_MODEL, ai, gatewayId));
      } else if (kind === 'google' && hasGateway(ai) && hasKey(env, 'GOOGLE_API_KEY') && !isPrimaryKind(primary, 'google')) {
        l2.push(new GoogleProvider((env as { GOOGLE_API_KEY?: string }).GOOGLE_API_KEY, GEMINI_3_5_FLASH_LITE_MODEL, ai, gatewayId));
      } else if (kind === 'google-direct' && hasKey(env, 'GOOGLE_API_KEY') && !isPrimaryKind(primary, 'google-direct')) {
        l2.push(new GoogleDirectProvider((env as { GOOGLE_API_KEY?: string }).GOOGLE_API_KEY, GEMINI_3_5_FLASH_LITE_MODEL));
      } else if (kind === 'workers-ai' && canRun) {
        for (const model of config.l2WorkersAiModels ?? []) {
          if (model === (primary as ReasoningProvider).model) continue;
          l2.push(new WorkersAiProvider(ai as Pick<Ai, 'run'>, model));
        }
      } else if (kind in DIRECT_OPENAI_LADDER_RUNGS) {
        // Direct OpenAI-compatible platform rungs: no AI Gateway hop, no
        // AI binding needed. Key-gated: envs without the key skip the
        // rung, so adding kinds never changes keyless environments —
        // except rungs flagged keyless (free no-auth APIs), which arm
        // without a key and send no Authorization header.
        const rung = DIRECT_OPENAI_LADDER_RUNGS[kind];
        const keyed = hasKey(env, rung.key);
        if (keyed || rung.keyless) {
          l2.push(new OpenAiCompatProvider(
            (env as Record<string, string>)[rung.key], rung.model, rung.base, null,
            undefined, 'default', !keyed && rung.keyless ? 'none' : 'bearer'));
        }
      }
    }
  }
  return new LadderReasoningProvider(primary, l1, l2, config);
}

/** Exact transport-id exclusion: gateway 'google' and 'google-direct' are
 * different rungs, so a direct primary keeps gateway google eligible (and
 * vice versa) instead of excluding its sibling transport. */
function isPrimaryKind(primary: ReasoningProvider, kind: 'groq' | 'google' | 'google-direct'): boolean {
  if (kind === 'google-direct') return primary.provider === 'google-direct';
  return primary.provider === `cloudflare-ai-gateway/${kind === 'groq' ? 'groq' : 'google-ai-studio'}`;
}