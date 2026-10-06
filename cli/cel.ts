export interface CelBinding {
  precompile(source: string, id?: string): Promise<any>;
  evaluate(source: string, context: Record<string, unknown>): Promise<any>;
}
export class Cel {
  constructor(private binding: CelBinding, public version: string) {}
  compile(source: string) { return this.binding.precompile(source); }
  async value(source:string,variables:Record<string,unknown>,outputs:Record<string,unknown>={}) {
    return this.binding.evaluate(source,{variables,outputs});
  }
  async evaluate(source: string, variables: Record<string,unknown>, snapshotVersion: number|string = 0, outputs:Record<string,unknown>={}) {
    const result = await this.binding.evaluate(source, {variables,outputs});
    return { celRule: source, celOutcome: result.success && typeof result.value === 'boolean' ? (result.value ? 'TRUE' : 'FALSE') : 'ERROR',
      snapshotVersion, durationUs: result.execution_time_us ?? 0, ...(result.success ? {} : {errorCode: result.error_code ?? 'CEL_ERROR'}) };
  }
}
