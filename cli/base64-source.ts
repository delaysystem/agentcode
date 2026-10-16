// Single-line base64 helpers for agent sources. Salesforce ships some .agent
// payloads multi-encoded; unwrapping accepts only content a caller verifies
// (e.g. a clean re-parse), so undecodable sources fail exactly as before.
export const tryBase64=(text:string):string|null=>{
  const blob=text.trim();
  if(!blob||/\s/.test(blob)||!/^[A-Za-z0-9+/]*={0,2}$/.test(blob)||blob.length%4!==0)return null;
  try{const bin=atob(blob);return new TextDecoder().decode(Uint8Array.from(bin,c=>c.charCodeAt(0)));}catch{return null;}
};
export function unwrapBase64Source(text:string,parse:(t:string)=>{rootNode:any},isClean:(root:any)=>boolean,maxRounds=3):{text:string;rootNode:any}|null {
  let candidate=text;
  for(let round=0;round<maxRounds;) {
    const decoded=tryBase64(candidate);
    if(decoded===null)return null;
    round++;candidate=decoded;
    const rootNode=parse(candidate).rootNode;
    if(isClean(rootNode))return{text:candidate,rootNode};
  }
  return null;
}
