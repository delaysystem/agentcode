import { assert } from './common.ts';

export function validateTimeZone(value:string):string {
  assert(typeof value==='string' && value.length<=100,'TIME_ZONE_INVALID');
  try {return new Intl.DateTimeFormat('en-US',{timeZone:value}).resolvedOptions().timeZone;}catch{throw new Error('TIME_ZONE_INVALID');}
}
export function turnClock(instant:number,timeZone:string) {
  const zone=validateTimeZone(timeZone),date=new Date(instant);
  const parts=new Intl.DateTimeFormat('en-US',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',weekday:'long',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23',timeZoneName:'longOffset'}).formatToParts(date);
  const get=(key:string)=>parts.find(p=>p.type===key)?.value??'';
  const localDate=get('year')+'-'+get('month')+'-'+get('day');
  const shift=(days:number)=>new Date(Date.parse(localDate+'T12:00:00Z')+days*86400000).toISOString().slice(0,10);
  return {instant:date.toISOString(),timeZone:zone,utcOffset:get('timeZoneName').replace('GMT','')||'+00:00',localDate,weekday:get('weekday'),localTime:get('hour')+':'+get('minute')+':'+get('second'),relativeDates:{today:localDate,tomorrow:shift(1),yesterday:shift(-1)}};
}
export type TurnClock=ReturnType<typeof turnClock>;
export function relativeDate(text:string,clock:TurnClock) {
  const words=[...text.toLowerCase().matchAll(/\b(tomorrow|today|yesterday)\b/g)].map(m=>m[1] as keyof TurnClock['relativeDates']);
  return words.length===1?{expression:words[0],date:clock.relativeDates[words[0]]}:null;
}
