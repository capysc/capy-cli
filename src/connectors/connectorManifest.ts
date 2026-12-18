import { createHash } from 'node:crypto';

// Portable declarations never carry a destination, user, URL with parameters,
// credentials, a command line or executable code. Only registered adapters run.
type Output = Readonly<{
  field:string; suffix:string; label:string; type:'url'|'publishable'|'secret';
}>;
export type Manifest = Readonly<{
  format:1; service:string; label:string;
  authentication:'tool_login'|'ambient'|'client_sealed'|'none';
  dependencies:readonly string[]; hosts:readonly string[];
  operations:readonly ['discover','read']; outputs:readonly Output[];
}>;
export type Mapping = Readonly<{variable:string;field:string}>;
const identifier = '^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$';
const label = '^[A-Za-z][A-Za-z0-9 ._-]{0,62}$';
const pin = '^[a-z][a-z0-9-]{0,47}@[0-9]{1,6}[.][0-9]{1,6}[.][0-9]{1,6}$';
const host = '^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?[.])+[a-z]{2,63}$';
const suffix = '^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$';
const modes = ['tool_login','ambient','client_sealed','none'] as const;
const types = ['url','publishable','secret'] as const;
const text = (pattern:string,maxLength:number)=>({type:'string',pattern,maxLength});
const object = <T extends Readonly<Record<string,unknown>>>(properties:T)=>({
  type:'object',properties,required:Object.keys(properties),additionalProperties:false,
});
const strings = (pattern:string,maxLength:number)=>({
  type:'array',items:text(pattern,maxLength),uniqueItems:true,maxItems:12,
});
export const schema = {
  $schema:'https://json-schema.org/draft/2020-12/schema',
  ...object({
    format:{const:1}, service:text(identifier,48),label:text(label,63),authentication:{enum:modes},
    dependencies:strings(pin,72),hosts:strings(host,253),operations:{const:['discover','read']},
    outputs:{type:'array',minItems:1,maxItems:12,items:object({
      field:text(identifier,48),suffix:text(suffix,96),label:text(label,63),type:{enum:types},
    })},
  }),
};

const invalid = (location:string,remedy:string):never=>{
  throw new ManifestError(location,remedy);
};
export class ManifestError extends Error {
  constructor(readonly location:string,readonly remedy:string) { super('INVALID_MANIFEST'); }
}
const shape = (value:unknown,keys:readonly string[],location:string):Record<string,unknown> => {
  if (!value || typeof value!=='object' || Array.isArray(value) ||
    Object.keys(value).length!==keys.length || keys.some(k=>!Object.hasOwn(value,k))) {
    return invalid(location,'Use only the required fields '+keys.join(', ')+'.');
  }
  return value as Record<string,unknown>;
};
function checked(value:unknown,pattern:string,max:number,location:string,remedy:string) {
  return typeof value==='string' && value.length<=max && new RegExp(pattern).test(value)
    ? value : invalid(location,remedy);
}
function choice<T extends string>(value:unknown,choices:readonly T[],location:string):T {
  return choices.find(c=>c===value) ?? invalid(location,'Choose one of '+choices.join(', ')+'.');
}
function list(input:unknown,pattern:string,max:number,location:string,remedy:string) {
  if (!Array.isArray(input) || input.length>12 || new Set(input).size!==input.length)
    return invalid(location,'Supply at most twelve distinct entries.');
  return input.map((v,i)=>checked(v,pattern,max,location+'/'+i,remedy));
}
function output(raw:unknown,index:number):Output {
  const path='/outputs/'+index;
  const row=shape(raw,schema.properties.outputs.items.required,path);
  return {
    field:checked(row.field,identifier,48,path+'/field','Use a lowercase field identifier.'),
    suffix:checked(row.suffix,suffix,96,path+'/suffix','Use an uppercase variable suffix with underscores.'),
    label:checked(row.label,label,63,path+'/label','Use a short plain label.'),
    type:choice(row.type,types,path+'/type'),
  };
}

export function parseManifest(raw:unknown):Manifest {
  const m=shape(raw,schema.required,'/');
  if (m.format!==1) return invalid('/format','Use format 1.');
  if (JSON.stringify(m.operations)!=='["discover","read"]')
    return invalid('/operations','Allow only discover and read, in that order.');
  if (!Array.isArray(m.outputs) || !m.outputs.length || m.outputs.length>12)
    return invalid('/outputs','Describe between one and twelve fields.');
  const outputs=m.outputs.map(output);
  if (outputs.some((a,i)=>outputs.some((b,j)=>i!==j &&
      (a.field===b.field || a.suffix===b.suffix || a.suffix.endsWith('_'+b.suffix)))))
    return invalid('/outputs','Use distinct fields and unambiguous suffixes.');
  return {
    format:1,service:checked(m.service,identifier,48,'/service','Use a lowercase service identifier.'),
    label:checked(m.label,label,63,'/label','Use a short plain label.'),
    authentication:choice(m.authentication,modes,'/authentication'),
    dependencies:list(m.dependencies,pin,72,'/dependencies','Pin a tool to name@major.minor.patch.'),
    hosts:list(m.hosts,host,253,'/hosts','Use exact lowercase DNS names without wildcards, paths or credentials.'),
    operations:['discover','read'],outputs,
  };
}

export const digest = (m:Manifest)=>createHash('sha256').update(JSON.stringify(parseManifest(m))).digest('hex');

export function mapVariables(m:Manifest,names:readonly string[]):readonly Mapping[] {
  if (!names.length || names.length>12 || new Set(names).size!==names.length) throw new Error('INVALID_VARIABLES');
  return names.map(variable=>{
    const field=m.outputs.find(o=>variable===o.suffix || variable.endsWith('_'+o.suffix));
    if (!field || !/^[A-Z][A-Z0-9_]{0,127}$/.test(variable) ||
      (field.type==='secret' && /^(?:PUBLIC|NEXT_PUBLIC|VITE|REACT_APP|EXPO_PUBLIC|NUXT_PUBLIC|GATSBY|VUE_APP|REACT_NATIVE_PUBLIC|STORYBOOK|SVELTE_PUBLIC|NG_APP|PLASMO_PUBLIC)_/.test(variable)))
      throw new Error('INVALID_VARIABLES');
    return {variable,field:field.field};
  });
}

// Adapters receive only unique approved fields. Refuse a partial result or any
// extra output before a single batch reaches the encrypted destination.
export async function readMapped(m:Manifest,mappings:readonly Mapping[],
  read:(fields:readonly Mapping[])=>Promise<Readonly<Record<string,string>>>) {
  const expected=mapVariables(m,mappings.map(f=>f.variable));
  if (mappings.some((f,i)=>expected[i].field!==f.field)) throw new Error('INVALID_VARIABLES');
  const unique=expected.filter((f,i)=>expected.findIndex(g=>f.field===g.field)===i);
  const values=await read(unique);
  if (Object.keys(values).length!==unique.length || unique.some(({field})=>
    !Object.hasOwn(values,field) || typeof values[field]!=='string' || !values[field] ||
    values[field].length>65536 || /[\r\n\0]/.test(values[field]) ||
    (m.outputs.find(o=>o.field===field)?.type==='url' && !safeUrl(values[field]))))
    throw new Error('INVALID_PROVIDER_OUTPUT');
  return Object.fromEntries(expected.map(({variable,field})=>[variable,values[field]]));
}
function safeUrl(value:string) {
  try {
    const url=new URL(value);
    return url.protocol==='https:' && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}
