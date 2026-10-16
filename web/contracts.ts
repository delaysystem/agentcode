import type { IntegrationSettings } from '../cli/integration-settings';
import type { PendingAction } from '../cli/execution';
import type { ExecutionTrace } from '../cli/trace';

export interface CreateSessionInput {
  integrations?: Partial<IntegrationSettings>;
  source: string; tenant: string; subject: string; channel: string; timeZone: string;
  actionMode: 'auto'|'console'|'live'|'real'; mockWait: boolean; linked?: Record<string, unknown>;
  /** Salesforce saved-agent selector: when set, source must be ''. */
  sfAuth?: { org: string; agent?: string };
  /** Explicit org for real-mode local-corpus sessions (sfAuth sessions use the selector org). */
  sfOrg?: string;
}
export interface LinkedVariable { name:string; linkedTo:string; type:string; description:string; hasDefault:boolean }
export interface SourceSetup { routingRules?:string;source:string; format?:string; policyError?:string|null; hasBundledPolicy?:boolean; preferredActionMode?:'auto'|'console'|'live'|'real'; linkedVariables:LinkedVariable[]; actionNames?:string[] }
export interface TracedTurn { executionTrace?:ExecutionTrace; [key:string]:any }
export interface TurnEntry { turn: TracedTurn }
export interface SessionSnapshot {
  integrationMetrics:{operation:string;lane?:'input'|'output';status:'success'|'failure';durationMs:number}[];
  // Needle disabled: activationOutputsProvided: boolean;
  integrations: IntegrationSettings;
  handoff: {channel:string;pausedAt:number}|null;
  // Needle disabled: activatedTools: string[];
  id: string; workerSession: string; revision: number;
  sessionStatus: 'OPEN'|'ENDED'|'AWAITING_STUB'|'HANDOFF_PAUSED';
  pendingAction: PendingAction|null;
  summary: {sessionStatus: string; outcome: string; provider?: string; model?: string};
  bundle: {source: string; actions: string[]; subagents: string[]; topics: string[]; actionMode?: string; provider: any};
  mockWait: boolean;
  allowExtraOutputKeys: boolean;
}
export interface SessionUpdate extends SessionSnapshot { turn?: TracedTurn }
export interface TurnsPage extends SessionSnapshot { turns: TurnEntry[]; cursor: number }
export interface SessionPatch { integrations?:Partial<IntegrationSettings>;revision?:number;resumeHandoff?:boolean; mockWait?: boolean; allowExtraOutputKeys?: boolean }
