import { createHash } from 'node:crypto';

export const VERSION = '0.5.1';
export const IR_VERSION = '2';
export function canonical(value: unknown): string {
  if (value === undefined) throw new Error('UNDEFINED_VALUE');
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.entries(value).filter(([,v]) => v !== undefined).sort(([a],[b]) => a.localeCompare(b))
    .map(([k,v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}';
}
export const hash = (value: unknown) => 'sha256:' + createHash('sha256').update(canonical(value)).digest('hex');
/** Compiled-bundle cache identity (web_bundles, gateway_bundles). The
 * runtime asserts the stamped irVersion + celEngine on every load, so both
 * ride in the key: an engine or IR bump misses (recompile) instead of
 * serving a bundle the runtime would reject. */
export function bundleCacheKey(parts: { scope?: string; source: string; content: string; actionMode: string; provider?: string; celEngine: string; irVersion: string }): string {
  return hash(parts);
}
export const clone = <T>(v: T): T => structuredClone(v);
export function assert(condition: unknown, code: string): asserts condition { if (!condition) throw new Error(code); }
export interface Span { file: string; line: number; column: number; endLine?: number }
export interface Diagnostic { code: string; severity: 'error'|'warning'; span: Span; message: string; originalExpression: string|null; emittedExpression: string|null; suggestedFix: string }
export interface Variable { type: string; kind: 'mutable'|'linked'|'constant'; default?: any; tier: number; writers: string[]; operations: string[]; pattern?: string; enum?: any[]; min?: number; max?: number; scale?: number; currency?: string; linkedTo?: string; identityAdjacent?: boolean; overwritePolicy?: 'free'|'confirm' }
export interface Action { id: string; target: string; class: 'A'|'B'|'C'|'escalation'; gate: string; inputs: Record<string, any>; outputs: Record<string, any>; bindings: Record<string, any>; writes: Record<string,string|{literal?:any; ownerEquals?:string}>; faults: string[]; confirmation?: { kind: 'always'|'never'|'amount-threshold'|'condition'; source: string; threshold?: number; amount?: string; condition?: string; windowTurns?: number }; assurance?: { auth: string; authTime?: string; owner: string; risk?: string; riskTime?: string; maxRisk?: number }; role?: 'auth'|'risk'; ownershipFromOutput?: string; humanApproval?: boolean }
export interface Topic { id: string; description: string; scope?: string; canAccess: string[]; extraction: string[]; critical?: string[]; visible: string[]; instructions: any[]; kind?: string }
export interface Subagent { id: string; priority: number; entryCondition: string; actionsAllowed: string[]; topics: string[]; synthesis: 'LLM'|'TEMPLATE'; template?: string; before: any[]; after: any[]; instructions: any[] }
export interface Policy { handoffRoutingRules?:string; agentforceProfile?:import("./agentforce-input.ts").AgentforceProfile; schemaDefinitions?:Record<string,any>;  actionMode?: 'console'|'real'; bundleRegistry?:Record<string,string>; connections?:Record<string,import('./prompts.ts').LiveTarget>; executionMode?: 'local-live'; failOnGroundingError?: boolean; promptOptions?: Record<string,{version?:string;responseField?:string;failOnGroundingError?:boolean;verbatimMergeExclusions?:string[];verbatimMergeFallback?:'append'}>; resolvers?: Record<string,import('./prompts.ts').LiveTarget>; simulationOnly: true; synthetic: boolean; salesforceApiVersion: string; variables: Record<string,Variable>; actions: Record<string,Partial<Action>>; topics: Topic[]; subagents: Subagent[]; initialTopic: string; initActions: string[]; interrupts: { id: string; condition: string; kind: string; security: boolean }[]; intercepts: Record<string,{mutations: Record<string,any>; template: string; action?: string; reason: string}>; templates: Record<string,string>; provider: any; budgets?: { maxLlmCalls?: number; maxToolRounds?: number; maxMessageBytes?: number; maxEvaluations?: number; phaseTimeoutMs?: number; maxTurns?: number }; keywordIntercept?: Record<string,string[]>; consent?: {optOut: string; granted: string; regulated: boolean}; retention?: { idleHours?: number; absoluteDays?: number; contentDays?: number; traceDays?: number } }
export interface Bundle { irVersion: string; compilerVersion: string; celEngine: string; bundleHash: string; sourceHash: string; engine: 'agentforce'|'einstein'; source: string; sources: {path:string;hash:string}[]; parsedSource: any; promptTemplates?: Record<string,import('./prompts.ts').PromptTemplate>; nativeProgram?: import('./native.ts').NativeProgram; policy: Policy; diagnostics: Diagnostic[]; lossReport: Diagnostic[] }

/** Visitor queue-naming contract for escalations: "send me to the <name>
 * queue" with a queue developer-name token. Shared by the escalate
 * extractor (authoritative read of the raw text) and the moderation
 * scan-sanitizer (the raw token's underscores read as obfuscation to
 * the toxicity model, so the scan sees a benign placeholder instead).
 * The phrasing is case-insensitive but the trailing "queue" is
 * lowercase-only, so a multi-word span cannot partial-match. */
export const QUEUE_NAMING_RE = /(?i:send me to the )([A-Za-z0-9_\-]{1,64}) queue/;
