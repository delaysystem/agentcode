import type { PendingAction } from '../cli/execution';

export interface CreateSessionInput {
  source: string; tenant: string; subject: string; channel: string; timeZone: string;
  actionMode: 'auto'|'console'|'live'; mockWait: boolean;
}
export interface TurnEntry { turn: any; thinking: string[] }
export interface SessionSnapshot {
  id: string; workerSession: string; revision: number;
  sessionStatus: 'OPEN'|'ENDED'|'AWAITING_STUB';
  pendingAction: PendingAction|null;
  summary: {sessionStatus: string; outcome: string; provider?: string; model?: string};
  bundle: {source: string; actions: string[]; subagents: string[]; topics: string[]; actionMode?: string; provider: any};
  mockWait: boolean;
  allowExtraOutputKeys: boolean;
}
export interface SessionUpdate extends SessionSnapshot { turn?: any; thinking?: string[] }
export interface TurnsPage extends SessionSnapshot { turns: TurnEntry[]; cursor: number }
export interface SessionPatch { mockWait?: boolean; allowExtraOutputKeys?: boolean }
