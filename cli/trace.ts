export type TraceStatus = 'RUNNING'|'SUCCESS'|'FAILURE'|'SKIPPED'|'WAITING';
export interface TraceStep {
  id:number; parentId:number|null; depth:number; kind:string; name:string;
  startOffsetMs:number; durationMs:number; status:TraceStatus;
  input:number; output?:number; exchange?:number; error?:string; offsetPercent:number; durationPercent:number;
}
export interface ExecutionTrace {
  version:1; durationMs:number; steps:TraceStep[];
  values:Array<{value?:unknown;path?:string[]}>;
}
const secret=/authorization|password|secret|(?:access|refresh|auth)[_-]?token|authenticationkey|api[_-]?key|credential/i;
const ordered=(_key:string,item:any):any=>item===undefined?null:item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().map(name=>[name,item[name]])):item;
const encode=(value:unknown)=>JSON.stringify(value,(key,item)=>secret.test(key)?'[REDACTED]':ordered(key,item))??'null';
export function traceValue(trace:ExecutionTrace,turn:any,id:number|undefined):unknown {
  if(id===undefined)return null;
  const item=trace.values[id];
  return item?.path?item.path.reduce((value,key)=>value?.[key],turn):item?.value;
}

/** Request-local recorder. Payloads are captured once; persisted spans can refer to existing turn data. */
export class TraceRecorder {
  data?:ExecutionTrace;
  private origin=0;
  private elapsed=0;
  private stack:TraceStep[]=[];
  private values=new Map<string,number>();
  private previous=new Map<string,TraceStep[]>();
  private running=new Map<number,{started:number;duration:number;preserve:boolean}>();
  begin(turn:any,previousTurn?:any) {
    if(this.data&&!previousTurn)return;
    this.origin=performance.now();this.elapsed=previousTurn?.executionTrace?.durationMs??0;
    const previous:ExecutionTrace|undefined=previousTurn?.executionTrace;
    this.data=previous?structuredClone(previous):{version:1,durationMs:0,steps:[],values:[]};
    this.values.clear();this.previous.clear();this.running.clear();this.stack=[];
    this.data.values=this.data.values.map((_,id)=>({value:traceValue(this.data!,previousTurn,id)}));
    this.data.values.forEach((entry,id)=>this.values.set(encode(entry.value),id));
    for(const step of this.data.steps.slice(1)) {
      const key=this.key(step.kind,step.name,step.input),queue=this.previous.get(key)??[];
      queue.push(step);this.previous.set(key,queue);
    }
    if(previous) {
      const root=this.data.steps[0];root.status='RUNNING';delete root.error;delete root.output;
      this.stack=[root];this.running.set(root.id,{started:this.origin,duration:this.elapsed,preserve:false});
    } else this.start('turn',turn.kind==='session-init'?'Session initialization':'Agent turn',{message:turn.clientInput});
    turn.executionTrace=this.data;
  }
  private capture(value:unknown) {
    const json=encode(value),existing=this.values.get(json);
    if(existing!==undefined)return existing;
    const id=this.data!.values.length;this.values.set(json,id);this.data!.values.push({value:JSON.parse(json)});return id;
  }
  private key(kind:string,name:string,input:number) {return kind+'\n'+name+'\n'+encode(this.data!.values[input]?.value);}
  start(kind:string,name:string,input:unknown,replaying=false):TraceStep|undefined {
    if(!this.data)return;
    const value=this.capture(input),key=this.key(kind,name,value),queue=this.previous.get(key);
    const old=queue?.[0],reuse=old&&(replaying||old.status==='WAITING');
    const step=reuse?queue!.shift()!:{id:this.data.steps.length,parentId:this.stack.at(-1)?.id??null,depth:this.stack.length,kind,name,startOffsetMs:this.elapsed+performance.now()-this.origin,durationMs:0,status:'RUNNING' as const,input:value,offsetPercent:0,durationPercent:0};
    if(!reuse)this.data.steps.push(step);
    this.running.set(step.id,{started:performance.now(),duration:step.durationMs,preserve:!!reuse&&step.status!=='WAITING'});
    this.stack.push(step);return step;
  }
  end(step:TraceStep|undefined,output:unknown,error?:unknown,status?:TraceStatus) {
    if(!step||!this.data)return;
    const time=this.running.get(step.id);this.running.delete(step.id);
    this.stack=this.stack.filter(item=>item!==step);
    if(time?.preserve)return;
    step.durationMs=Math.max(0,(time?.duration??0)+performance.now()-(time?.started??performance.now()));
    step.output=this.capture(output);
    step.status=status??(error?(error instanceof Error&&error.message==='AWAITING_STUB'?'WAITING':'FAILURE'):'SUCCESS');
    if(error)step.error=error instanceof Error?error.message:String(error);else delete step.error;
  }
  exchange(step:TraceStep|undefined,value:unknown) {if(step&&this.data&&value)step.exchange=this.capture(value);}
  run<T>(kind:string,name:string,input:unknown,execute:()=>T,replaying=false,output:(result:any)=>unknown=result=>result):T {
    const step=this.start(kind,name,input,replaying);
    try {
      const result=execute();
      const done=(value:any)=>{const detail:any=output(value),error=detail?.status==='FAILURE'?detail.code??detail.errorCode??'EXECUTION_FAILED':detail?.celOutcome==='ERROR'?detail.errorCode??'CEL_ERROR':undefined;this.end(step,detail,error,detail?.executed===false&&!error?'SKIPPED':undefined);return value;};
      if(result instanceof Promise)return result.then(done,error=>{this.end(step,null,error);throw error;}) as T;
      return done(result);
    } catch(error){this.end(step,null,error);throw error;}
  }
  finish(turn:any,status:TraceStatus) {
    if(!this.data)return;
    this.end(this.data.steps[0],turn.turnOutput,turn.failure,status);
    this.data.durationMs=this.data.steps[0].durationMs;
    for(const step of this.data.steps) {
      step.offsetPercent=this.data.durationMs?100*step.startOffsetMs/this.data.durationMs:0;
      step.durationPercent=this.data.durationMs?100*step.durationMs/this.data.durationMs:0;
    }
    // Match complete payloads against retained operation records, without copying them into the trace.
    const shape=(value:any)=>value&&typeof value==='object'?(Array.isArray(value)?'array:'+value.length:'object:'+Object.keys(value).sort().join('\n')):typeof value;
    const shapes=new Set(this.data.values.map(entry=>shape(entry.value))),seen=new Set<object>();
    const walk=(value:any,path:string[])=>{
      if(shapes.has(shape(value))) {
        const id=this.values.get(JSON.stringify(value,ordered)??'null');
        if(id!==undefined&&!this.data!.values[id].path)this.data!.values[id]={path};
      }
      if(!value||typeof value!=='object'||seen.has(value))return;seen.add(value);
      for(const [key,item] of Object.entries(value))if(key!=='executionTrace'&&!secret.test(key))walk(item,[...path,key]);
    };
    for(const [key,value] of Object.entries(turn))if(key!=='executionTrace')walk(value,[key]);
    turn.executionTrace=this.data;
  }
}
