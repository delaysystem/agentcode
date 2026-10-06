import { assert, clone, type Policy } from './common.ts';

// Request-scoped projection. Tokens and the reverse map never leave the Worker
// in persistent plaintext; authority-bearing state is omitted by the caller.
export class PrivacyProjection {
  private values=new Map<string,string>();
  private reverse=new Map<string,{value:string;replyAllowed:boolean}>();
  private prefix='⟦private:'+crypto.randomUUID()+':';
  constructor(private policy:Policy,private state:Record<string,any>,private visible:string[]=[]) {
    const collect=(value:any,allowed:boolean)=>{if(typeof value==='string' && value.length)this.add(value,allowed);else if(Array.isArray(value))value.forEach(v=>collect(v,allowed));else if(value&&typeof value==='object')Object.values(value).forEach(v=>collect(v,allowed));};
    for(const [name,v] of Object.entries(state))if((policy.provider.privacy?.variables?.[name]===true || policy.variables[name]?.tier<2))collect(v,this.allowed(name));
  }
  private allowed(name:string) {return this.visible.includes(name) && this.policy.variables[name]?.tier>0;}
  private add(value:string,replyAllowed=true) {
    if(this.values.has(value))return this.values.get(value)!;
    const token=this.prefix+(this.values.size+1)+'⟧';this.values.set(value,token);this.reverse.set(token,{value,replyAllowed});return token;
  }
  private detect(value:string) {
    for(const match of value.matchAll(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi))this.add(match[0]);
    for(const match of value.matchAll(/(?:\+\d{1,3}[ -]?)?(?:\(\d{3}\)|\d{3})[ -]\d{3}[ -]\d{4}\b/g))this.add(match[0]);
    for(const match of value.matchAll(/\b(?:my name is|me llamo|name on (?:the|my) account is)\s+([\p{L}][\p{L}'’-]*(?:\s+[\p{L}][\p{L}'’-]*){0,2})/giu))this.add(match[1]);
  }
  project(input:any):any {
    const scan=(v:any)=>{if(typeof v==='string')this.detect(v);else if(Array.isArray(v))v.forEach(scan);else if(v&&typeof v==='object')Object.values(v).forEach(scan);};scan(input);
    const replace=(v:any):any=> {
      if(typeof v==='string'){for(const [raw,token] of [...this.values].sort(([a],[b])=>b.length-a.length))v=v.split(raw).join(token);return v;}
      if(Array.isArray(v))return v.map(replace);
      if(v&&typeof v==='object')return Object.fromEntries(Object.entries(v).map(([key,value])=>[key,replace(value)]));
      return v;
    };return replace(clone(input));
  }
  restore(value:any,reply=false):any {
    if(typeof value==='string') {
      assert(!value.includes('⟦private:') || [...value.matchAll(/⟦private:[^⟧]+⟧/g)].every(match=>this.reverse.has(match[0])),'UNKNOWN_PRIVACY_TOKEN');
      for(const [token,raw] of this.reverse){if(value.includes(token)){assert(!reply || raw.replyAllowed,'UNAUTHORIZED_PRIVACY_UNMASK');value=value.split(token).join(raw.value);}}
      return value;
    }
    if(Array.isArray(value))return value.map(v=>this.restore(v,reply));
    if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,v])=>[key,this.restore(v,reply||key==='reply')]));
    return value;
  }
}
