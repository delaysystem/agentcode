import { For, Show } from 'solid-js';
import { Json, Section } from './Json';

type ProofRound = { action: string; target?: string; status: string; outputs?: unknown; error?: string };

function roundsOf(turn: any): ProofRound[] {
  const phases = turn?.phases;
  if (!phases || typeof phases !== 'object') return [];
  const out: ProofRound[] = [];
  for (const ph of Object.values<any>(phases)) {
    for (const round of ph?.toolRounds ?? []) {
      const res = round?.invocation?.result;
      out.push({
        action: String(round?.selectedAction ?? '(reply)'),
        target: typeof round?.invocation?.function === 'string' ? round.invocation.function : undefined,
        status: String(res?.status ?? 'NO_RESULT'),
        outputs: res?.outputs,
        error: typeof res?.error === 'string' ? res.error : undefined,
      });
    }
  }
  return out;
}

const PRE_CAP = 2000;
function preview(value: unknown): { text: string; more: number } {
  let full = '';
  try { full = JSON.stringify(value, null, 2) ?? ''; } catch { full = String(value); }
  if (full.length <= PRE_CAP) return { text: full, more: 0 };
  return { text: full.slice(0, PRE_CAP), more: full.length - PRE_CAP };
}

/** Undeniable execution proof: the real API outputs returned by every
 *  action call this turn, rendered as visible text — not buried in a
 *  collapsed tree and not summarized as merely "succeeded". */
export function ApiProof(props: { turn: any }) {
  const rounds = () => roundsOf(props.turn);
  return (
    <Show when={rounds().length > 0}>
      <Section title="Action API proof" count={rounds().length + (rounds().length === 1 ? ' call' : ' calls')} open={true}>
        <For each={rounds()}>{(round) => {
          const shown = () => preview(round.outputs);
          return (
            <div class="proofcall">
              <div class="proofhead">
                <strong>{round.action}</strong>
                <span class={'badge ' + (round.status === 'SUCCESS' ? 'good' : 'warn')}>{round.status}</span>
                <Show when={round.target}><code>{round.target}</code></Show>
              </div>
              <Show when={round.error}><div class="alert warn"><code>{round.error}</code></div></Show>
              <pre class="proofpre">{shown().text}{shown().more > 0 ? `\n…(${shown().more.toLocaleString()} more bytes in full outputs below)` : ''}</pre>
              <Json value={round.outputs} />
            </div>
          );
        }}</For>
      </Section>
    </Show>
  );
}
