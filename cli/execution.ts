import { assert, canonical, clone, hash } from './common.ts';
import type { Session } from './store.ts';

export interface PendingAction {
  id: string;
  kind: 'action'|'provider'|'context';
  action: string;
  target: string;
  arguments: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  outputKey: string;
  operation: string;
  fanout?: { tool: string; action: string; specs: Array<{ name: string; items: string[] }> };
}
export const dependencyOutputKey=(kind:PendingAction['kind'],target:string,args:unknown)=>hash(['agentcode-output-v1',kind,target,args]);
export class AwaitingStub extends Error {
  constructor(readonly pending: PendingAction) { super('AWAITING_STUB'); }
}

// A paused interpreter reconstructs its local frames from this encrypted journal.
// Completed model calls and effects return their recorded result, never execute
// again. Pure directives reconstruct locals; persistence stays disabled until
// execution reaches the exact operation that paused. This works at any nesting
// depth without a second workflow interpreter or serialized JavaScript closures.
export function executionState(s: Session) {
  const { working, trace, traceCount, traceOffset, version, updated, mockWait, dependencyOutputs, promptContext, ...state } = s;
  return clone(state);
}
export interface ExecutionRecord {
  base: ReturnType<typeof executionState>;
  initialTurn: any;
  message: any;
  clock: number;
  elapsed: number;
  entries: Array<{ key: string; value?: any; error?: string; state: ReturnType<typeof executionState>; meter: any }>;
}
export class Execution {
  private cursor = 0;
  private depth = 0;
  private lastReplayModel?:{value:any;state:ReturnType<typeof executionState>};
  replaying: boolean;
  get prefixExhausted(): boolean { return this.cursor >= this.record.entries.length; }
  constructor(readonly record: ExecutionRecord, private s: Session, private meter: { read(): any; restore(value: any): void }, private pending?: PendingAction) {
    this.replaying = !!pending;
    if (pending) this.restore(record.base);
  }
  private restore(state: ReturnType<typeof executionState>) {
    for (const name of ['inputForm','pendingIdentity','pendingOperations','goal','ended']) delete (this.s as any)[name];
    Object.assign(this.s, clone(state));
  }
  async run<T>(operation: string, input: unknown, execute: () => Promise<T>): Promise<T> {
    if (this.depth) return execute();
    const key = operation + ':' + hash(input);
    if(this.replaying&&this.pending?.operation===key) {
      while(this.record.entries[this.cursor]&&this.record.entries[this.cursor].key!==key) {
        const skipped=this.record.entries[this.cursor];
        const repeated=skipped?.key.startsWith('model:')&&skipped.error===undefined&&this.lastReplayModel!==undefined
          &&canonical(skipped.value)===canonical(this.lastReplayModel.value)
          &&canonical(skipped.state)===canonical(this.lastReplayModel.state)
          &&canonical(executionState(this.s))===canonical(this.lastReplayModel.state);
        assert(repeated,'CONTINUATION_EXECUTION_MISMATCH');
        this.cursor++;this.meter.restore(clone(skipped.meter));
      }
    }
    const entry = this.record.entries[this.cursor++];
    if (entry) {
      assert(this.replaying && entry.key === key, 'CONTINUATION_EXECUTION_MISMATCH');
      this.restore(entry.state); this.meter.restore(clone(entry.meter));
      if (entry.error) throw new Error(entry.error);
      if(entry.key.startsWith('model:'))this.lastReplayModel={value:clone(entry.value),state:clone(entry.state)};
      return clone(entry.value);
    }
    if (this.replaying) {
      assert(this.pending?.operation === key, 'CONTINUATION_EXECUTION_MISMATCH');
      this.replaying = false;
    }
    this.depth++;
    const before=this.meter.read().modelRecords.length;
    const meter=()=>{const m=this.meter.read();return clone({...m,modelRecords:m.modelRecords.slice(before)});};
    try {
      const value = await execute();
      this.record.entries.push({ key, value: clone(value), state: executionState(this.s), meter: meter() });
      return value;
    } catch (error) {
      if (!(error instanceof AwaitingStub)) this.record.entries.push({ key, error: (error as Error).message, state: executionState(this.s), meter: meter() });
      throw error;
    } finally { this.depth--; }
  }
}
