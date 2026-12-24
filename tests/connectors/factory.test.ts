import { test,expect,mock } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { digest, mapVariables, parseManifest, readMapped } from '../../src/connectors/connectorManifest';
import { retrieveWith, type Provider } from '../../src/connectors/retrievalEngine';
import { generate, review } from '../../src/connectors/privatePlan';
import { testData } from '../connectorTestData';

const { manifest, fixture, names, sources } = testData<Readonly<{
  manifest: unknown;
  fixture: Readonly<Record<string, string>>;
  names: readonly [string, string, string];
  sources: readonly [string, string];
}>>('factory.json');
const sample = parseManifest(manifest);
const [primary, alternate] = sources;
const [, credential] = sample.outputs;
const revision='b'.repeat(64);
const binding={owner:'alice',organization:'org',project:'app',branch:'development'};
const intent={...binding,service:sample.service,source:primary,variable:names[1],field:credential.field,
  templateRevision:revision,constraints:{},preferences:{},id:'local-demo',version:2};
const existing=review(generate(intent),intent,'unrestricted');

function runExample(reuse:boolean,decline=false,source=primary) {
  const state={userId:binding.owner,orgId:binding.organization,projectId:binding.project,purpose:reuse?'edit':'add',pending:null};
  const send=mock(async (_kind:string,_body:any,_fn?:(s:unknown)=>any)=>1);
  const run={
    state,send,nextNumber:1,update:()=>undefined,
    next:async()=>{
      const [,body,fn]=send.mock.calls.at(-1)!;
      return {kind:'answer',question:fn!(state).pending,answer:{
        turn:body.turn.id,yes:!decline || body.turn.goal!=='refine',
      }};
    },
  } as unknown as Parameters<typeof retrieveWith>[1];
  const read=mock(async (fields:readonly {readonly field:string}[])=>Object.fromEntries(
    fields.map(({field})=>[field,fixture[field as keyof typeof fixture]])));
  const connect=mock<Provider['connect']>(async ({discover,check})=>{
    await check();
    await discover();
    return {source,method:'cli',read};
  });
  const save=mock(async (_plans:unknown,values:Readonly<Record<string,string>>)=>Object.keys(values));
  const start=()=>retrieveWith({
    manifest:sample,connect,validSource:s=>sources.includes(s),supports:plan=>plan.field===credential.field,
  },run,{binding,mode:reuse?'edit':'add',projectName:'example',names:reuse?[names[1]]:names,
    revision,existing:reuse?existing:undefined,valid:async()=>true,save},Date.now()+10000);
  return {start,send,read,save,connect};
}

test('another provider uses all five steps for a new connector or a verified existing one',async()=>{
  for (const reuse of [false,true]) {
    const s=runExample(reuse);
    const result=await s.start();
    expect(result.code).toBe('SAVED');
    if(result.code==='SAVED') await result.finish();
    expect(s.read).toHaveBeenCalledTimes(1);
    expect(s.read.mock.calls[0][0].length).toBe(reuse?1:2);
    expect(s.save).toHaveBeenCalledTimes(1);
    expect(s.save.mock.calls[0][0]).toMatchObject((reuse?[names[1]]:names).map(variable=>({
      ...binding,variable,version:reuse?2:1,service:sample.service,source:primary,
    })));
    const transcript=JSON.stringify(s.send.mock.calls);
    expect(transcript).toContain(sample.label);
    expect(transcript).not.toContain(fixture[credential.field]);
    expect(s.send.mock.calls.filter(([,b])=>b.turn.kind==='goal'&&b.turn.goal.status==='started')
      .map(([,b])=>b.turn.goal.id)).toEqual(['find','connector','discover','refine','save']);
  }
});

test('a provider cannot substitute a source or fetch before approval',async()=>{
  const swapped=runExample(true,false,alternate);
  await expect(swapped.start()).rejects.toThrow('SCOPE_CHANGED');
  const refused=runExample(false,true);
  expect((await refused.start()).code).toBe('DECLINED');
  for (const s of [swapped,refused]) {
    expect(s.read).not.toHaveBeenCalled();
    expect(s.save).not.toHaveBeenCalled();
  }
});

test('portable definitions reject extra powers, account data and ambiguous or unsafe outputs',async()=>{
  for(const patch of [
    {operations:['discover','read','rotate']},{dependencies:['tool@latest']},{hosts:['*.example.org']},
    {hosts:['https://example.org?token=hidden']},{source:'personal'},{script:'run.sh'},
    {project:'private'},{authentication:'backend'},{outputs:[...sample.outputs,sample.outputs[0]]},
    {outputs:[...sample.outputs,{...sample.outputs[1],field:'extra',suffix:'WEST_'+credential.suffix}]},
  ]) expect(()=>parseManifest({...sample,...patch})).toThrow('INVALID_MANIFEST');
  for (const name of ['PUBLIC_','NEXT_PUBLIC_','VITE_','EXPO_PUBLIC_'].map(prefix=>prefix+credential.suffix))
    expect(()=>mapVariables(sample,[name])).toThrow('INVALID_VARIABLES');
  const mappings=mapVariables(sample,names);
  for(const invalid of [{}, {...fixture,extra:'no'}, {...fixture,[sample.outputs[0].field]:'https://user:pass@example.invalid'},
    {...fixture,[sample.outputs[0].field]:'http://insecure.invalid'}, {...fixture,[credential.field]:'one\ntwo'}])
    await expect(readMapped(sample,mappings,async()=>invalid)).rejects.toThrow('INVALID_PROVIDER_OUTPUT');
  const never=mock(async()=>fixture);
  await expect(readMapped(sample,[{field:credential.field,variable:names[0]}],never)).rejects.toThrow('INVALID_VARIABLES');
  expect(never).not.toHaveBeenCalled();
});

test('installed agent commands run offline without credentials, refuse overwrite and redact invalid input',()=>{
  const dir=mkdtempSync(join(tmpdir(),'factory-test-'));
  try {
    const run=(...args:readonly string[])=>{
      const r=spawnSync(process.execPath.includes('bun')?'node':process.execPath,
        [join(__dirname,'../../bin/capy'),'connector',...args,'--json'],{
          encoding:'utf8',cwd:dir,env:{PATH:process.env.PATH,HOME:dir},
        });
      expect(r.stderr).toBe('');
      expect(r.stdout).not.toContain(fixture[credential.field]);
      const body=JSON.parse(r.stdout);
      expect(r.status).toBe(body.ok===false?1:0);
      return body;
    };
    expect(run('guide').builtins).toEqual([]);
    expect(run('schema').additionalProperties).toBeFalse();
    expect(run('init','warehouse','--out','good.json').created).toBeTrue();
    expect(run('init','other','--out','good.json').code).toBe('FILE_EXISTS');
    const scaffold = parseManifest(JSON.parse(readFileSync(join(dir,'good.json'),'utf8')));
    expect(run('check','good.json')).toMatchObject({builtin:false,hash:digest(scaffold)});
    expect(run('test','good.json').results.checked).toEqual(['endpoint']);
    expect(run('init','other','--out','other.json').ok).toBeTrue();
    expect(run('test','other.json')).toMatchObject({offline:true,builtin:false});
    writeFileSync(join(dir,'broken.json'),JSON.stringify({...sample,dependencies:[fixture[credential.field]]}));
    expect(run('check','broken.json')).toMatchObject({
      code:'INVALID_MANIFEST',file:'broken.json',location:'/dependencies/0',remedy:expect.any(String),
    });
    symlinkSync(join(dir,'good.json'),join(dir,'link.json'));
    expect(run('test','link.json').code).toBe('FILE_UNAVAILABLE');
  } finally {rmSync(dir,{recursive:true,force:true});}
},30000);
