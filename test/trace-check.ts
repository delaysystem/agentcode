import { strict as assert } from 'node:assert';
import { traceValue, type ExecutionTrace } from '../cli/trace.ts';

/** Only called on turns returned by actual Workers and independently read from D1. */
export function assertTrace(turn:any) {
  const trace:ExecutionTrace=turn.executionTrace;
  assert.equal(trace?.version,1,'The executed turn must retain a structured trace.');
  assert.ok(trace.durationMs>0);
  assert.equal(trace.steps[0].status,turn.failure?'FAILURE':turn.status==='AWAITING_STUB'?'WAITING':'SUCCESS');
  assert.equal(new Set(trace.steps.map(step=>step.id)).size,trace.steps.length);
  const steps=new Map(trace.steps.map(step=>[step.id,step]));
  for(const step of trace.steps) {
    assert.ok(Number.isFinite(step.durationMs)&&step.durationMs>=0,step.name);
    assert.ok(Number.isFinite(step.startOffsetMs)&&step.startOffsetMs>=0,step.name);
    assert.notEqual(step.status,'RUNNING',step.name);
    assert.ok(step.parentId===null||steps.has(step.parentId),step.name);
    assert.ok(step.input>=0&&step.input<trace.values.length,step.name+' input');
    assert.notEqual(traceValue(trace,turn,step.input),undefined,step.name+' input');
    assert.ok(step.output!==undefined&&step.output>=0&&step.output<trace.values.length,step.name+' output');
    assert.notEqual(traceValue(trace,turn,step.output),undefined,step.name+' output');
    assert.ok(Number.isFinite(step.offsetPercent)&&Number.isFinite(step.durationPercent),step.name);
  }
  assert.equal(trace.steps.filter(step=>step.kind==='model-attempt').length,(turn.modelCalls??[]).filter((call:any)=>call.operation!=='connected').length,'Every hosted model attempt must appear once.');
  if(turn.failure)assert.ok(trace.steps.some(step=>step.status==='FAILURE'));
  return trace;
}
