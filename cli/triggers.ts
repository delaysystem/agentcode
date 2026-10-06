import { assert } from './common.ts';
const ranges:[[number,number],[number,number],[number,number],[number,number],[number,number]]=[[0,59],[0,23],[1,31],[1,12],[0,7]];
export function parseCron(schedule:string):Set<number>[] {
  const fields=schedule.trim().split(/\s+/);assert(fields.length===5,'TRIGGER_CRON_INVALID');
  return fields.map((field,index)=>{
    const [minimum,maximum]=ranges[index],values=new Set<number>();
    for(const part of field.split(',')) {
      const match=part.match(/^(\*|\d+|\d+-\d+)(?:\/(\d+))?$/);assert(match,'TRIGGER_CRON_UNSUPPORTED:'+field);
      const step=Number(match[2]??1);assert(Number.isInteger(step)&&step>=1&&step<=maximum-minimum+1,'TRIGGER_CRON_INVALID');
      const [start,end]=match[1]==='*'?[minimum,maximum]:match[1].includes('-')?match[1].split('-').map(Number):[Number(match[1]),match[2]?maximum:Number(match[1])];
      assert(start>=minimum && end<=maximum && start<=end,'TRIGGER_CRON_INVALID');
      for(let value=start;value<=end;value+=step)values.add(index===4 && value===7?0:value);
    }
    return values;
  });
}
export function cronDue(schedule:string,time:number) {
  const fields=parseCron(schedule),date=new Date(time),values=[date.getUTCMinutes(),date.getUTCHours(),date.getUTCDate(),date.getUTCMonth()+1,date.getUTCDay()];
  const source=schedule.trim().split(/\s+/);
  const dayMatches=source[2]==='*'||source[4]==='*'?fields[2].has(values[2])&&fields[4].has(values[4]):fields[2].has(values[2])||fields[4].has(values[4]);
  return fields[0].has(values[0])&&fields[1].has(values[1])&&fields[3].has(values[3])&&dayMatches;
}
