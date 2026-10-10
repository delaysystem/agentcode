import type { PendingAction } from '../cli/execution';
import type { ExecutionTrace } from '../cli/trace';

export interface CreateSessionInput {
  source: string; tenant: string; subject: string; channel: string; timeZone: string;
  actionMode: 'auto'|'console'|'live'; mockWait: boolean; linked?: Record<string, unknown>;
}
export interface LinkedVariable { name:string; linkedTo:string; type:string; description:string; hasDefault:boolean }
export interface SourceSetup { source:string; format?:string; policyError?:string|null; hasBundledPolicy?:boolean; preferredActionMode?:'auto'|'console'|'live'; linkedVariables:LinkedVariable[]; actionNames?:string[] }
export interface TracedTurn { executionTrace?:ExecutionTrace; [key:string]:any }
export interface TurnEntry { turn: TracedTurn }
export interface SessionSnapshot {
  id: string; workerSession: string; revision: number;
  sessionStatus: 'OPEN'|'ENDED'|'AWAITING_STUB';
  pendingAction: PendingAction|null;
  summary: {sessionStatus: string; outcome: string; provider?: string; model?: string};
  bundle: {source: string; actions: string[]; subagents: string[]; topics: string[]; actionMode?: string; provider: any};
  mockWait: boolean;
  allowExtraOutputKeys: boolean;
}
export interface SessionUpdate extends SessionSnapshot { turn?: TracedTurn }
export interface TurnsPage extends SessionSnapshot { turns: TurnEntry[]; cursor: number }
export interface SessionPatch { mockWait?: boolean; allowExtraOutputKeys?: boolean }
