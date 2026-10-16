// Web worker HTTP status classifier (dependency-free so unit tests can pin it).
// Diagnostic envelopes (COMPILATION_REJECTED/SOURCE_PARSE_REJECTED) embed raw
// compiler codes such as PROMPT_TEMPLATE_NOT_FOUND_OR_AMBIGUOUS: they are
// client-visible 400s and must be classified BEFORE the NOT_FOUND substring
// rule, otherwise a missing dependency reports as 404 Not Found.
export const errorStatus=(message:string)=>message.startsWith('COMPILATION_REJECTED')||message.startsWith('SOURCE_PARSE_REJECTED')?400:message.includes('NOT_FOUND')||message.startsWith('SOURCE_NOT_BUNDLED')?404:message.includes('EXPIRED')?410:/BUSY|STALE|MISMATCH|AWAITING|ENDED|PAUSED|REQUIRE_NEW_LIVE_SESSION/.test(message)?409:/REQUIRED|INVALID|TOO_LARGE|REJECTED/.test(message)?400:500;

/** Jittered backend retry delay: 250ms/1000ms bases, ±50%, capped at 2s. */
export const backendRetryDelayMs=(attempt:number,rand:()=>number=Math.random)=>{
  const base=attempt===0?250:1000;
  return Math.min(2000,Math.floor(base*(0.5+rand())));
};
