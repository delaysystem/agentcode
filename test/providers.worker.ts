// Synthetic binding contract fixtures. This Worker is never loaded by the CLI.
// Groq transport: prompt-building, response parsing, and error taxonomy live
// in the shared JsonReasoningProvider base, so Groq exercises them exactly
// like the retired Workers AI fixture did (workers-ai disabled 2026-11-26).
import { GroqProvider, GROQ_QWEN_27B_MODEL } from '../cli/providers.ts';

export default {
  async fetch(request: Request) {
    const input=await request.json() as any;
    let invocation:any=null;
    const ai=input.missingBinding ? undefined : {gateway:(_id:string)=>({async run(req:any,opts:any):Promise<any> {
      invocation={gateway:true,endpoint:req.endpoint,query:req.query,hasAbortSignal:opts?.signal instanceof AbortSignal};
      if(input.error)throw Object.assign(new Error(input.error.message??'synthetic provider error'),input.error);
      return new Response(JSON.stringify(input.response),{status:input.status??200,headers:{'content-type':'application/json'}});
    }})};
    let provider:GroqProvider|null=null;
    try {
      provider=new GroqProvider(input.missingKey?undefined:'test-key',GROQ_QWEN_27B_MODEL,ai as any,'test-gateway');
      const result=await provider.call(input.operation??'infer',input.context??{});
      return Response.json({result,usage:provider.lastUsage,exchange:provider.lastExchange??null,invocation});
    } catch(error) {
      return Response.json({error:(error as Error).message,exchange:provider?.lastExchange??null,invocation},{status:400});
    }
  }
};
