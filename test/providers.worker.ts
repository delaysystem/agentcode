// Synthetic binding contract fixtures. This Worker is never loaded by the CLI.
import { WorkersAiProvider } from '../cli/providers.ts';

export default {
  async fetch(request: Request) {
    const input=await request.json() as any;
    let invocation:any=null;
    const ai=input.missingBinding ? undefined : {async run(model:string,body:Record<string,unknown>,options?:AiOptions):Promise<any> {
      invocation={model,body,hasAbortSignal:options?.signal instanceof AbortSignal};
      if(input.error)throw Object.assign(new Error(input.error.message??'synthetic provider error'),input.error);
      return input.response;
    }};
    let provider:WorkersAiProvider|null=null;
    try {
      provider=new WorkersAiProvider(ai);
      const result=await provider.call(input.operation??'infer',input.context??{});
      return Response.json({result,usage:provider.lastUsage,exchange:provider.lastExchange??null,invocation});
    } catch(error) {
      return Response.json({error:(error as Error).message,exchange:provider?.lastExchange??null,invocation},{status:400});
    }
  }
};
