import Ajv from "ajv"; import addFormats from "ajv-formats";
export class JsonValidator { private ajv: Ajv; constructor(){ this.ajv=new Ajv({ allErrors:true, strict:true }); addFormats(this.ajv); }
  validate(schema: unknown, data: unknown): { ok:true } | { ok:false; errors:string[] } {
    const v=this.ajv.compile(schema as any); const ok=v(data);
    if (ok) return { ok:true }; return { ok:false, errors:(v.errors??[]).map(e=>`${e.instancePath||"/"} ${e.message||"invalid"}`) };
  }
}
