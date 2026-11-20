export class SchemaRegistry { private schemas=new Map<string,unknown>(); register(id:string,schema:unknown){this.schemas.set(id,schema);} get(id:string){return this.schemas.get(id);} }
