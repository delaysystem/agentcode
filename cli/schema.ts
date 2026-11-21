import { assert, canonical } from './common.ts';
const keywords=new Set(['$schema','$id','$ref','$defs','definitions','type','enum','const','required','properties','additionalProperties','items','uniqueItems','minItems','maxItems','minimum','maximum','exclusiveMinimum','exclusiveMaximum','multipleOf','minLength','maxLength','pattern','allOf','anyOf','oneOf','not','title','description','default','examples','readOnly','writeOnly','deprecated','visible','unevaluatedProperties']);
const lightningTypes:Record<string,string>={lightning__textType:'string',lightning__richTextType:'string',lightning__recordIdType:'string',lightning__dateType:'string',lightning__dateTimeType:'string',lightning__booleanType:'boolean',lightning__numberType:'number',lightning__integerType:'integer',lightning__objectType:'object',lightning__listType:'array'};
export function validateSchemaSubset(schema:any,depth=0):void {
  assert(depth<=32,'ACTION_SCHEMA_DEPTH_BUDGET');
  if(typeof schema==='boolean')return;
  assert(schema && typeof schema==='object'&&!Array.isArray(schema),'ACTION_SCHEMA_INVALID');
  for(const [key,value] of Object.entries<any>(schema)) {
    assert(keywords.has(key)||key.startsWith('lightning:')||key.startsWith('x-')||key.startsWith('copilotAction:')||key.startsWith('einstein:'),'UNSUPPORTED_ACTION_SCHEMA_KEYWORD:'+key);
    if(key==='pattern')assert(typeof value==='string' && value.length<=4096 && !/\\[1-9]|\(\?[=!<]|[+*?]\+/.test(value),'UNSUPPORTED_RE2_SCHEMA_PATTERN');
    if(['properties','$defs','definitions'].includes(key))for(const child of Object.values(value))validateSchemaSubset(child,depth+1);
    if(['items','not','additionalProperties'].includes(key)&&typeof value==='object')validateSchemaSubset(value,depth+1);
    if(['allOf','anyOf','oneOf'].includes(key))for(const child of value)validateSchemaSubset(child,depth+1);
  }
}
// Argument provenance: model-supplied values must be traceable to the
// conversation, prior results, trusted config, or clock dates. Anything else
// is invention (a guessed amount, ID, or contact) and must be asked for, not
// dispatched. Returns top-level names with ungrounded scalar leaves.
// Deliberately lenient: short plain strings (enums the model may infer) and
// booleans are skipped; numbers and identifiers must match exactly.
const MONTH_WORDS=[['january','jan'],['february','feb'],['march','mar'],['april','apr'],['may'],['june','jun'],['july','jul'],['august','aug'],['september','sep','sept'],['october','oct'],['november','nov'],['december','dec']];
// Month and day mentions must sit this close (chars) to ground an ISO value:
// covers "9th of december" and "december, the 9th" while excluding
// cross-clause coincidences ("may I ... 9 ... december").
const ISO_DATE_EVIDENCE_WINDOW=24;
// An ISO date value is derived (not invented) when the evidence names its
// month and day near each other ("9 of december" → 2026-12-09). The year is
// clock-inferred, like relative dates. String-typed date params (production
// Check_Weather: Date-typed invocable vars GACK the deploy) need this because
// the inferred ISO spelling never appears verbatim in the utterance.
function isoDateMentioned(iso:string,blob:string):boolean {
  const parts=iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if(!parts)return false;
  const month=Number(parts[2]),day=Number(parts[3]);
  if(!(month>=1&&month<=12&&day>=1&&day<=31))return false;
  const monthHits=[...blob.matchAll(new RegExp('\\b('+MONTH_WORDS[month-1].join('|')+')\\b','g'))].map(hit=>hit.index??-1);
  if(!monthHits.length)return false;
  const dayHits=[...blob.matchAll(new RegExp('\\b0?'+day+'(?:st|nd|rd|th)?\\b','g'))].map(hit=>hit.index??-1);
  if(!dayHits.length)return false;
  return monthHits.some(mpos=>dayHits.some(dpos=>Math.abs(mpos-dpos)<=ISO_DATE_EVIDENCE_WINDOW));
}
export function ungroundedValues(values:any,texts:string[],isoDates:string[]=[]):string[] {
  const blob=texts.join('\n').toLowerCase();
  const alnumBlob=blob.replace(/[^a-z0-9]/g,'');
  // Number evidence must be standalone: ISO datetimes, clock times, and
  // record IDs donate digit runs ("000" in timestamps coerces to 0) that
  // would otherwise ground any invented amount (observed live 2026-11-05:
  // amount 0 dispatched on timestamp evidence, orphaning $0 rows; same
  // hole grounded a repair-spiraled 15 from a clock time). Strip temporal
  // shapes and thousands separators, then accept only numbers that are
  // not embedded in longer alphanumerics.
  const temporalScrubbed=blob.replace(/\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}(\.\d+)?(\+\d+|z)?/g,' ').replace(/\b\d{4}-\d{2}-\d{2}\b/g,' ').replace(/\b\d{1,2}:\d{2}(:\d{2})?(\.\d+)?\b/g,' ').replace(/(\d),(\d)/g,'$1$2');
  const numbers=new Set([...temporalScrubbed.matchAll(/(?:^|[^a-z0-9_.-])(-?\d+(?:\.\d+)?)(?![a-z0-9_])/g)].map(m=>Number(m[1])));
  const bad=new Set<string>();
  const wordHit=(w:string)=>blob.includes(w)||blob.includes(w+'s')||(w.endsWith('s')&&blob.includes(w.slice(0,-1)))||alnumBlob.includes(w.replace(/[^a-z0-9]/g,''));
  const scalarGrounded=(value:any):boolean=>{
    if(typeof value==='number')return numbers.has(value);
    if(typeof value!=='string')return true;
    const folded=value.trim().toLowerCase();
    if(!folded||(!/\d/.test(folded)&&folded.length<8))return true;
    if(/^\d{4}-\d{2}-\d{2}$/.test(folded)&&(isoDates.includes(folded)||isoDateMentioned(folded,blob)))return true;
    if(!/\s/.test(folded))return blob.includes(folded)||alnumBlob.includes(folded.replace(/[^a-z0-9]/g,''));
    const words=folded.split(/\s+/).filter(w=>w.length>=4);
    if(!words.length)return blob.includes(folded);
    return words.filter(wordHit).length>words.length/2;
  };
  const walk=(node:any,name:string,depth=0)=>{
    if(depth>8)return;
    if(Array.isArray(node)){node.forEach(v=>walk(v,name,depth+1));return;}
    if(node&&typeof node==='object'){Object.values(node).forEach(v=>walk(v,name,depth+1));return;}
    if(!scalarGrounded(node))bad.add(name);
  };
  if(values&&typeof values==='object'&&!Array.isArray(values))for(const [name,value] of Object.entries(values))walk(value,name);
  return [...bad];
}
// Dynamic action schemas cannot use Ajv's generated functions inside a Worker
// request. This bounded data validator handles the imported JSON-schema subset.
// CEL remains the sole expression engine; no JavaScript expression evaluation.
export async function schemaMatches(schema:any,value:any,pattern:(expression:string,value:string)=>Promise<boolean>,root=schema,depth=0,allowExtraKeys=false):Promise<boolean> {
  if(depth>32)return false;
  if(schema===true)return true;if(schema===false)return false;
  if(!schema||typeof schema!=='object')return false;
  if(schema.$ref) {
    if(!schema.$ref.startsWith('#/'))return false;
    let target=root;for(const key of schema.$ref.slice(2).split('/'))target=target?.[key.replace(/~1/g,'/').replace(/~0/g,'~')];
    return schemaMatches(target,value,pattern,root,depth+1,allowExtraKeys);
  }
  const check=(s:any,v:any)=>schemaMatches(s,v,pattern,root,depth+1,allowExtraKeys);
  if(schema.allOf && !(await Promise.all(schema.allOf.map((s:any)=>check(s,value)))).every(Boolean))return false;
  if(schema.anyOf && !(await Promise.all(schema.anyOf.map((s:any)=>check(s,value)))).some(Boolean))return false;
  if(schema.oneOf && (await Promise.all(schema.oneOf.map((s:any)=>check(s,value)))).filter(Boolean).length!==1)return false;
  if(schema.not && await check(schema.not,value))return false;
  if(schema.enum && !schema.enum.some((v:any)=>canonical(v)===canonical(value)))return false;
  if(Object.hasOwn(schema,'const')&&canonical(schema.const)!==canonical(value))return false;
  const type=schema.type??lightningTypes[schema['lightning:type']];
  const types=Array.isArray(type)?type:type?[type]:[];
  const actual=value===null?'null':Array.isArray(value)?'array':typeof value;
  if(types.length&&!types.includes(actual)&&!(actual==='number'&&Number.isSafeInteger(value)&&types.includes('integer')))return false;
  if(typeof value==='number') {
    if(!Number.isFinite(value))return false;
    if(schema.minimum!==undefined&&value<schema.minimum)return false;if(schema.maximum!==undefined&&value>schema.maximum)return false;
    if(schema.exclusiveMinimum!==undefined&&value<=schema.exclusiveMinimum)return false;if(schema.exclusiveMaximum!==undefined&&value>=schema.exclusiveMaximum)return false;
    if(schema.multipleOf!==undefined&&schema.multipleOf>0) {
      // Raw floating-point modulo is meaningless when the granularity sits far
      // below the value's magnitude (Salesforce emits multipleOf 1e-34 on every
      // Number field, which rejects all nonzero values). Compare the quotient
      // against its rounded value with a relative epsilon instead.
      const q=value/schema.multipleOf;
      if(Number.isFinite(q)&&Math.abs(q-Math.round(q))>1e-9*Math.max(1,Math.abs(q)))return false;
    } else if(schema.multipleOf!==undefined&&value%schema.multipleOf!==0)return false;
  }
  if(typeof value==='string') {
    if(value.length>(schema.maxLength??4000)||value.length<(schema.minLength??0))return false;
    if(schema.pattern && !(await pattern(schema.pattern,value)))return false;
  }
  if(Array.isArray(value)) {
    if(value.length>(schema.maxItems??1000)||value.length<(schema.minItems??0))return false;
    if(schema.uniqueItems && new Set(value.map(canonical)).size!==value.length)return false;
    if(schema.items)for(const item of value)if(!await check(schema.items,item))return false;
  }
  if(value && typeof value==='object'&&!Array.isArray(value)) {
    if((schema.required??[]).some((k:string)=>!Object.hasOwn(value,k)))return false;
    for(const [name,v] of Object.entries(value)) {
      if(schema.properties?.[name]) {if(!await check(schema.properties[name],v))return false;}
      else if(!allowExtraKeys && (schema.additionalProperties===false||schema.unevaluatedProperties===false))return false;
      else if(!allowExtraKeys && typeof schema.additionalProperties==='object'&&!await check(schema.additionalProperties,v))return false;
    }
  }
  return true;
}
