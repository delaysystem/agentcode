// Pure call-saving decisions: deterministic router bypass, array-argument
// fan-out, echo reply composition. The runtime calls these at thin
// interception points; all policy lives here and is unit-tested directly.
// Every helper fails closed to null (caller keeps the model path).
export interface TopicCandidate { topicId: string; selfScore: number }
export interface BypassRequest {
  tools: Array<{ kind: string; target?: string }>;
  subagents: Array<{ id: string; topics?: string[] }>;
  candidates: TopicCandidate[] | undefined;
}
// A pure-router first leg (transition-only tools) whose top infer topic maps
// to exactly one subagent needs no model call to choose the transition.
export function resolveRouterBypass(request: BypassRequest): string | null {
  if (!request.tools.length || !request.tools.every(t => t.kind === 'transition')) return null;
  const [top, second] = [...(request.candidates ?? [])].sort((a, b) => b.selfScore - a.selfScore);
  if (!top || top.selfScore < 0.5 || (second && second.selfScore >= top.selfScore)) return null;
  const owners = request.subagents.filter(a => (a.topics ?? []).includes(top.topicId)).map(a => a.id);
  if (owners.length !== 1) return null;
  const tools = request.tools.filter(t => t.target === owners[0]);
  return tools.length === 1 ? owners[0] : null;
}
export interface FanoutRequest {
  inputs: Record<string, { required?: boolean; type?: string; lightningType?: string }>;
  args: Record<string, unknown>;
}
// Fan-out runs only for the narrow eligible shape: every array-valued
// argument must target a plain string input; otherwise null (model path).
export function fanoutItems(request: FanoutRequest): Array<{ name: string; items: string[] }> | null {
  const arrays = Object.entries(request.args).filter(([, v]) => Array.isArray(v)) as Array<[string, unknown[]]>;
  if (!arrays.length) return null;
  const out: Array<{ name: string; items: string[] }> = [];
  for (const [name, values] of arrays) {
    const input = request.inputs[name] as any;
    if (!input || input['lightning:type'] !== undefined || (input.type !== undefined && input.type !== 'string')) return null;
    if (!values.length || values.length > 8 || !values.every(v => typeof v === 'string' && v.length > 0 && v.length <= 500)) return null;
    out.push({ name, items: values as string[] });
  }
  const counts = new Set(out.map(o => o.items.length));
  if (counts.size !== 1) return null;
  return out;
}
export function fanoutArguments(args: Record<string, unknown>, specs: Array<{ name: string; items: string[] }>, index: number): Record<string, unknown> {
  const scalar = { ...args };
  for (const spec of specs) scalar[spec.name] = spec.items[index];
  return scalar;
}
// Items already dispatched in this pass are those with a matching SUCCESS
// result for this action; everything else still needs its live call. Frame
// results (not stored outputs) are the signal: a resumed output still needs
// its dispatch reached so the execution journal stays aligned.
export function fanoutRemaining(specs: Array<{ name: string; items: string[] }>, results: any[], actionId: string): number[] {
  const invoked = new Set((results ?? []).filter((r: any) => r?.action === actionId && r?.status === 'SUCCESS' && r?.arguments).map((r: any) => JSON.stringify(specs.map((spec) => r.arguments[spec.name]))));
  return specs[0].items.map((_, index) => index).filter((index) => !invoked.has(JSON.stringify(specs.map((spec) => spec.items[index]))));
}
// An echo reply is safe only when every result already carries the user
// visible text as a displayable summary string; otherwise null (model path).
export function composeEchoReply(results: any[]): string | null {
  if (!results.length) return null;
  const parts: string[] = [];
  for (const result of results) {
    const summary = result?.outputs?.resultSummary;
    if (typeof summary !== 'string' || !summary.trim()) return null;
    parts.push(summary.trim());
  }
  return parts.join('\n\n');
}
// Single implementation of entity-list splitting (conjunctions, commas,
// ampersands between single tokens); prose, codes and numbers return null.
export function splitListValue(value: string): string[] | null {
  if (!/\s+(?:and|or)\s+|\s*,\s*|\s+&\s+/i.test(value)) return null;
  const parts = value.split(/\s+&\s+|\s*,\s*|\s+(?:and|or)\s+/i).map(part => part.trim()).filter(part => part.length > 0);
  if (parts.length < 2 || parts.some(part => /\s/.test(part)) || !parts.some(part => /[A-Za-z]/.test(part))) return null;
  return parts;
}
function containsSplittable(value: unknown, depth = 0): boolean {
  if (depth > 4) return false;
  if (typeof value === 'string') return splitListValue(value) !== null;
  if (Array.isArray(value)) return value.some(item => containsSplittable(item, depth + 1));
  if (value && typeof value === 'object') return Object.values(value).some(item => containsSplittable(item, depth + 1));
  return false;
}
// Rewrites top-level merged strings into arrays when every split targets a
// plain string input and nothing merged remains; otherwise null (the caller
// keeps the legacy reject-and-repair path).
export function autosplitMergedArgs(inputs: Record<string, any>, args: Record<string, unknown>): Record<string, unknown> | null {
  let changed = false;
  const out: Record<string, unknown> = { ...args };
  for (const [name, value] of Object.entries(args)) {
    if (typeof value !== 'string') continue;
    const parts = splitListValue(value);
    if (!parts) continue;
    const input = inputs?.[name] as any;
    if (!input || input['lightning:type'] !== undefined || (input.type !== undefined && input.type !== 'string')) return null;
    if (parts.length > 8 || parts.some(part => part.length === 0 || part.length > 500)) return null;
    out[name] = parts; changed = true;
  }
  if (!changed) return null;
  if (containsSplittable(out)) return null;
  if (!fanoutItems({ inputs, args: out })) return null;
  return out;
}
