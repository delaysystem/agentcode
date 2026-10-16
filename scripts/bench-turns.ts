#!/usr/bin/env bun
/** Turn-latency benchmark: fixed messages, fresh sessions, waterfall report.
 * Usage: bun scripts/bench-turns.ts [--base URL] [--sessions N]
 * Comparability: same source (first in corpus), same 3 messages, default
 * integrations (Trust on, Laya off), console+mockWait. Exits non-zero on any
 * failed turn. Prints per-message seconds, mean/p50/max, and per-turn top
 * spans so regressions are attributable, not just visible.
 */
const args = process.argv.slice(2);
const opt = (n: string, d: string) => { const i = args.indexOf(n); return i === -1 ? d : args[i + 1]; };
const base = opt("--base", "http://127.0.0.1:3107"), sessions = Number(opt("--sessions", "3"));
const MESSAGES = ["hello", "what can you do?", "thanks"];
async function api(path: string, init?: RequestInit): Promise<any> {
  const r = await fetch(base + path, { ...init, headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) }, signal: AbortSignal.timeout(240000) });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${init?.method ?? "GET"} ${path} -> ${r.status} ${JSON.stringify(body).slice(0, 200)}`);
  return body;
}
const sources = (await api("/api/sources")).sources as string[];
if (!sources.length) throw new Error("no sources");
const source = sources[0];
console.log("source:", source, "| sessions:", sessions);
const times: number[] = [];
for (let s = 0; s < sessions; s++) {
  const created = await api("/api/sessions", { method: "POST", body: JSON.stringify({ tenant: "web", subject: "bench", channel: "web", timeZone: "UTC", actionMode: "console", mockWait: true, source }) });
  for (const text of MESSAGES) {
    const t0 = performance.now();
    const res = await api(`/api/sessions/${created.id}/messages`, { method: "POST", body: JSON.stringify({ text }) });
    if (res.turn?.failure) throw new Error(`turn failed: ${res.turn.failure}`);
    times.push((performance.now() - t0) / 1000);
    console.log(`  session ${s + 1} ${JSON.stringify(text)}: ${times[times.length - 1].toFixed(1)}s`);
  }
  const page = await api(`/api/sessions/${created.id}/turns?after=-1`);
  for (const e of (page.turns ?? []) as any[]) {
    const tr = e.turn?.executionTrace;
    if (!tr || tr.durationMs < 1000) continue;
    const top = (tr.steps as any[]).filter((x) => x.durationMs > 500 && !["turn", "reasoning", "phase", "agent"].includes(x.kind))
      .sort((a, b) => b.durationMs - a.durationMs).slice(0, 5)
      .map((x) => `${x.name} ${Math.round(x.durationMs / 100) / 10}s`).join(", ");
    console.log(`    turn ${Math.round(tr.durationMs / 100) / 10}s: ${top}`);
  }
  if (args.includes("--keep")) console.log("  kept session:", created.id);
  else await api(`/api/sessions/${created.id}`, { method: "DELETE" }).catch(() => null);
}
const sorted = [...times].sort((a, b) => a - b);
console.log(`n=${times.length} mean=${(times.reduce((a, b) => a + b, 0) / times.length).toFixed(1)}s p50=${sorted[Math.floor(sorted.length / 2)].toFixed(1)}s max=${sorted[sorted.length - 1].toFixed(1)}s`);
