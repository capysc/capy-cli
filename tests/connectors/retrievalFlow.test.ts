import { test, expect, mock } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { findSupabase,localConnector } from '../../src/connectors/localConnector';
import { mappings,retrieve } from '../../src/connectors/retrievalFlow';
import { generate,review } from '../../src/connectors/privatePlan';
import { checkedSnapshot,savedSource } from '../../src/commands/retrieveCommand';

const binding = {owner:'alice',organization:'org',project:'project',branch:'development'};
const revision = 'a'.repeat(64);
const source = 'p'.repeat(20);
const intent = {...binding,id:'existing',version:1,service:'supabase',field:'publishable',variable:'SUPABASE_PUBLISHABLE_KEY',
  templateRevision:revision,source,preferences:{},constraints:{}};
const existing = review(generate(intent),intent,'unrestricted');
const names = ['PUBLIC_SUPABASE_URL','PUBLIC_SUPABASE_PUBLISHABLE_KEY'];
const fixture = 'FIXTURE_SUPABASE_PUBLISHABLE_KEY';
const sample = 'sb_publishable_only_for_testing';

test('find requires an intact approved same-user, same-project and branch connector',async()=>{
  const base = mkdtempSync(join(tmpdir(),'find-'));
  try {
    const config = {base,serviceOrigin:'staging',location:binding,localRoot:randomBytes(32)};
    const store = localConnector({...config,id:intent.id});
    const approval = store.save(intent);
    expect(findSupabase(config,names)).toBeUndefined();
    expect(await store.approve(approval)).toBeTrue();
    expect(findSupabase(config,[fixture])?.candidate.id).toBe(intent.id);
    for(const change of [{project:'other'},{owner:'other'},{organization:'other'},{branch:'other'}]) {
      expect(findSupabase({...config,location:{...binding,...change}},names)).toBeUndefined();
    }
    expect(findSupabase({...config,localRoot:randomBytes(32)},names)).toBeUndefined();
    store.disconnect();
    expect(findSupabase(config,names)).toBeUndefined();
  } finally { rmSync(base,{recursive:true,force:true}); }
});

function scenario(reuse:boolean,decline='',selected=source,requested=reuse?[fixture]:names,
  route:'ready'|'install'|'dashboard'|'cancel'|'failed'|'tamper'|'ordinary'|'unreachable'|'denied'='ready',
  recovery?:'retry'|'dashboard'|'cancel'|'twice'|'empty',expectedSource?:string) {
  const state = {userId:binding.owner,orgId:binding.organization,projectId:binding.project,purpose:reuse||expectedSource?'edit':'add',pending:null};
  const send = mock(async (_kind:string,_body:any,_fn?:(s:unknown)=>any)=>1);
  const flow = {
    state,send,nextNumber:1,update:()=>undefined,
    next:async()=>{
      const [,body,fn]=send.mock.calls.at(-1)!;
      const {id,goal}=body.turn;
      if (decline==='timeout:'+goal) return {kind:'timeout'};
      if (decline==='expired:'+goal) return {kind:'ended',outcome:'expired'};
      if (decline==='ended:'+goal) return {kind:'ended',outcome:'cancelled'};
      if (goal==='connector' && body.turn.elicitation.fields[0].name==='recovery') {
        const choice = recovery==='twice' ? 'retry' : recovery==='empty' ? 'cancel' : recovery;
        return {kind:'answer',question:fn!(state).pending,answer:{turn:id,values:{recovery:choice}}};
      }
      if (goal==='connector') {
        const method = route==='failed' ? (install.mock.calls.length ? 'dashboard':'install') :
          route==='tamper' || route==='ordinary' || route==='unreachable' ? 'dashboard' : route;
        return {kind:'answer',question:fn!(state).pending,answer:{turn:id,values:{method}}};
      }
      if (body.turn.secret) {
        const key = route==='tamper' ? 'sb_secret_should_not_be_accepted' : sample;
        return {kind:'answer',secret:route!=='ordinary',question:fn!(state).pending,answer:{turn:id,values:{[body.turn.elicitation.fields[0].name]:key}}};
      }
      const answer = goal==='discover'?{turn:id,values:{source:selected}}:{turn:id,yes:decline!==goal};
      return {kind:'answer',question:fn!(state).pending,answer};
    },
  } as unknown as Parameters<typeof retrieve>[0];
  const install = mock(async()=>route==='install');
  const authenticate = mock(async()=>route!=='denied');
  const other = {ref:'x'.repeat(20),name:'unrelated project'};
  const projects = mock(()=> (!reuse || route==='install') && !authenticate.mock.calls.length ? null :
    recovery==='empty' ? [] : recovery ? [other] : [{ref:source,name:'source'},other]);
  const retryAuth = mock(async()=>true);
  const retryRead = mock(async()=>({kind:'value',value:sample} as const));
  const retryTool = mock(()=>({
    authenticate:retryAuth,read:retryRead,
    projects:()=> !retryAuth.mock.calls.length ? null : recovery==='twice' ? [other] : [{ref:source,name:'source'}],
  }));
  const read = mock(async()=>({kind:'value',value:sample} as const));
  const save = mock(async (_plans:unknown,values:Readonly<Record<string,string>>)=>Object.keys(values));
  const start = () => retrieve(flow,{binding,revision,expectedSource,mode:reuse||expectedSource?'edit':'add',names:requested,projectName:'fixture',
    ...(reuse?{existing}:{}),available:()=>route==='ready'||route==='unreachable'||route==='denied'||(route==='install'&&!!install.mock.calls.length),canInstall:()=>true,install,tool:()=>({authenticate,projects,read,remoteAvailable:()=>route!=='unreachable'}),retryTool,valid:async()=>true,save},Date.now()+10000);
  return {send,projects,read,save,start,authenticate,install,retryTool,retryAuth,retryRead};
}
test('new connector authenticates, selects, refines and saves the two values once without displaying them',async()=>{
  const s=scenario(false);
  const result=await s.start();
  expect(result.code).toBe('SAVED');
  if(result.code==='SAVED') await result.finish();
  expect(s.authenticate).toHaveBeenCalledTimes(1);
  expect(s.read).toHaveBeenCalledTimes(1);
  expect(s.save).toHaveBeenCalledTimes(1);
  expect(s.save.mock.calls[0][1]).toEqual({[names[0]]:'https://'+source+'.supabase.co',[names[1]]:sample});
  expect(JSON.stringify(s.send.mock.calls)).not.toContain(sample);
  expect(s.send.mock.calls.filter(([,b])=>b.turn.kind==='goal').at(-1)?.[1].turn.goals.map((g:any)=>g.status)).toEqual(Array.from({length:5},()=> 'succeeded'));
});
test('existing connector is automatically selected, then verified before any provider call',async()=>{
  const s=scenario(true,'find');
  expect((await s.start()).code).toBe('DECLINED');
  expect(s.send.mock.calls[1][1].turn.elicitation.display).toContain('Selected existing');
  expect(s.projects).not.toHaveBeenCalled();
  expect(s.save).not.toHaveBeenCalled();
});
test('unanswered prompts expire without declining, reading or saving',async()=>{
  for (const goal of ['find','connector','discover','refine','save']) {
    for (const kind of ['timeout','expired','ended']) {
      const s=scenario(true,kind+':'+goal,source,[fixture],goal==='connector'||goal==='save'?'dashboard':'ready');
      await expect(s.start()).rejects.toMatchObject({
        code:kind==='ended'?'CONVERSATION_ENDED':'CONVERSATION_EXPIRED',erased:kind!=='timeout',
      });
      expect(s.send.mock.calls.at(-1)?.[1].turn.goal).toBe(goal);
      expect(s.read).not.toHaveBeenCalled();
      expect(s.save).not.toHaveBeenCalled();
    }
  }
});
test('existing session never grants a different source or an unapproved mapping',async()=>{
  for(const s of [scenario(true,'','x'.repeat(20)),scenario(true,'refine'),scenario(false,'refine')]){
    expect((await s.start()).code).toBe('DECLINED');
    expect(s.read).not.toHaveBeenCalled();
    expect(s.save).not.toHaveBeenCalled();
  }
});
test('edit targets only the requested binding, leaving the pilot mapping alone',async()=>{
  const s=scenario(true);
  expect((await s.start()).saved).toEqual([fixture]);
  expect(s.authenticate).not.toHaveBeenCalled();
  expect(s.save.mock.calls[0][1]).toEqual({[fixture]:sample});
});
test('URL only skips key retrieval and unsupported or duplicate bindings fail closed',async()=>{
  const s=scenario(false,'',source,[names[0]]);
  await s.start();
  expect(s.read).not.toHaveBeenCalled();
  for(const input of [[],[fixture,fixture],['SUPABASE_SERVICE_ROLE_KEY'],['OTHER_URL'],['ANON_KEY']]) expect(()=>mappings(input)).toThrow();
});
test('a new server pin during review invalidates create permission',async()=>{
  const ctx={keep:{variables:{},project_name:'app'},branch:'development',localPlaintext:{},
    serviceClient:{getDecryptData:async()=>({keep_file:JSON.stringify({variables:{[fixture]:[{branch:'development',value_hash:'added'}]}}),env_file:''})}
  } as unknown as Parameters<typeof checkedSnapshot>[0];
  await expect(checkedSnapshot(ctx,ctx,[fixture])).rejects.toThrow();
});

test('compiled add and edit accept default Commander options and refuse non-staging origins before access',async()=>{
  const {DEV_CLI,withHarness}=await import('../helpers/pipedHarness');
  await withHarness(async h=>{
    const env={CAPY_GLOBAL_DIR_NAME:'.capy',CAPY_API_URL:h.apiUrl,CAPY_KEEP_ORIGIN:h.apiUrl};
    for(const args of [['add',...names],['edit',fixture]]){
      const run=async(...flags:readonly string[])=>{
        const r=await h.run([...args,'--from','supabase','--json',...flags],undefined,DEV_CLI,env);
        return JSON.parse(r.stdout).code;
      };
      expect(await run()).toBe('STAGING_REQUIRED');
      expect(await run('--dry-run')).toBe('INVALID_OPTIONS');
      expect(await run('--no-push')).toBe('INVALID_OPTIONS');
    }
  });
});

test('unopened link keeps its own open window and only a page record wakes the runner',async()=>{
  const {waitForPage}=await import('../../src/commands/retrieveCommand');
  const idle={state:'active',records:[]};
  const read=mock(async()=>idle).mockResolvedValueOnce(idle).mockResolvedValueOnce({...idle,records:[{}]});
  const deps={api:{read},sleep:async()=>undefined,now:()=>100} as unknown as Parameters<typeof waitForPage>[0];
  expect(await waitForPage(deps,'id',100)).toBeFalse();
  expect(read).not.toHaveBeenCalled();
  expect(await waitForPage(deps,'id',100000)).toBeTrue();
  expect(read.mock.calls).toEqual([['id',0,25000],['id',0,25000]]);
  expect(await waitForPage({...deps,api:{...deps.api,read:async()=>({...idle,state:'cancelled'} as never)}},'id',110)).toBeFalse();
});

test('encrypted add and edit each commit once with provenance and preserve the pilot',async()=>{
  const {DEV_CLI,withHarness,BRANCH}=await import('../helpers/pipedHarness');
  await withHarness(async h=>{
    const env={CAPY_GLOBAL_DIR_NAME:'.capy',CAPY_API_URL:h.apiUrl,CAPY_KEEP_ORIGIN:h.apiUrl};
    const activeLock=()=>readFileSync(join(h.project,'.capy','keep.lock'),'utf8');
    const root=join(DEV_CLI,'..','commands');
    const put=async (bindings:readonly string[],value:string)=>{
      const script=[
        'const {resolveContext,writeImportedAndSync}=require('+JSON.stringify(join(root,'connectors/shared.js'))+')',
        'const {checkedSnapshot}=require('+JSON.stringify(join(root,'retrieveCommand.js'))+')',
        'const names='+JSON.stringify(bindings),
        'const entries=names.map(varName=>({varName,value:'+JSON.stringify(value)+',entry:{provider:"supabase",source:varName.endsWith("_URL")?"url":"publishable",created_at:1,fingerprint:"hidden"}}))',
        'async function write(){',
        'const ctx=await resolveContext({apiUrl:process.env.CAPY_API_URL,devMode:true,json:true,interactive:false})',
        'const seen=await checkedSnapshot(ctx,ctx,names)',
        'await writeImportedAndSync(ctx,entries,{push:true,seen})',
        '}',
        'write().catch(()=>process.exit(1))',
      ].join('\n');
      const count=h.pushCount();
      const r=await h.run([script],undefined,'-e',env);
      expect(r.code).toBe(0);
      expect(h.pushCount()).toBe(count+1);
      expect(r.stdout+r.stderr).not.toContain(value);
      for(const name of bindings){
        expect(h.envValue(name)).toBe(value);
        expect(JSON.parse(activeLock()).variables[name].find((v:{readonly branch:string})=>v.branch===BRANCH).connector.provider).toBe('supabase');
      }
    };
    await put(names,sample);
    await put([fixture],'synthetic-old');
    await put([fixture],'synthetic-new');
    expect(h.envValue(names[1])).toBe(sample);
    expect(activeLock()).not.toContain(sample);
    expect(JSON.stringify(h.requests())).not.toContain(sample);
  });
});

test('installation follows connector verification and an explicit choice, then uses sign-in and discovery',async()=>{
  const s=scenario(false,'',source,names,'install');
  const result=await s.start();
  expect(result).toMatchObject({code:'SAVED',method:'cli'});
  expect(s.install).toHaveBeenCalledTimes(1);
  expect(s.authenticate).toHaveBeenCalledTimes(1);
  expect(s.read).toHaveBeenCalledTimes(1);
  const turns=s.send.mock.calls.map(([,b])=>b.turn).filter(t=>t.kind==='question');
  expect(turns.map(t=>t.goal)).toEqual(['find','connector','discover','refine']);
  expect(turns[1].elicitation.fields[0].options.map((o:{readonly value:string})=>o.value)).toEqual(['install','dashboard','cancel']);
});
test('dashboard path and failed installation both preserve the source, with one private entry after approval',async()=>{
  for (const route of ['dashboard','failed'] as const) {
    const s=scenario(true,'',source,[fixture],route);
    const result=await s.start();
    expect(result).toMatchObject({code:'SAVED',method:'dashboard'});
    if(result.code==='SAVED') await result.finish();
    expect(s.install).toHaveBeenCalledTimes(route==='failed'?1:0);
    expect(s.projects).not.toHaveBeenCalled();
    expect(s.authenticate).not.toHaveBeenCalled();
    expect(s.read).not.toHaveBeenCalled();
    const questions=s.send.mock.calls.map(([,b])=>b.turn).filter(t=>t.kind==='question');
    expect(questions.at(-2)).toMatchObject({goal:'refine',fresh:true});
    expect(questions.at(-1)).toMatchObject({secret:true,elicitation:{kind:'secret',reveal:false}});
    expect(questions.at(-1).elicitation.fields[0].find.url).toContain('/'+source+'/');
    expect(JSON.stringify(s.send.mock.calls)).not.toContain(sample);
    expect(s.save.mock.calls[0][1]).toEqual({[fixture]:sample});
  }
});
test('manual URL derives from a valid project ref with neither a key prompt nor a provider call',async()=>{
  const s=scenario(false,'',source,[names[0]],'dashboard');
  await s.start();
  expect(s.save.mock.calls[0][1]).toEqual({[names[0]]:'https://'+source+'.supabase.co'});
  expect(s.send.mock.calls.some(([,b])=>b.turn.secret===true)).toBeFalse();
  expect(s.projects).not.toHaveBeenCalled();
});
test('no tool access or save on declined connector, method, mapping or wrong source',async()=>{
  for(const s of [scenario(true,'find',source,[fixture],'install'),scenario(true,'',source,[fixture],'cancel'),
    scenario(true,'refine',source,[fixture],'dashboard'),scenario(true,'','x'.repeat(20),[fixture],'dashboard')]) {
    expect((await s.start()).code).toBe('DECLINED');
    expect(s.install).not.toHaveBeenCalled();
    expect(s.read).not.toHaveBeenCalled();
    expect(s.save).not.toHaveBeenCalled();
  }
});
test('dashboard refuses privileged keys and replies from ordinary fields',async()=>{
  for (const route of ['tamper','ordinary'] as const) {
    const s=scenario(true,'',source,[fixture],route);
    await expect(s.start()).rejects.toThrow('DASHBOARD_INPUT_INVALID');
    expect(s.save).not.toHaveBeenCalled();
  }
});

test('install and sign-in to a different account offers recovery without exposing its projects',async()=>{
  const s=scenario(true,'',source,[fixture],'install','retry');
  expect(await s.start()).toMatchObject({code:'SAVED',method:'cli',saved:[fixture]});
  expect(s.install).toHaveBeenCalledTimes(1);
  expect(s.authenticate).toHaveBeenCalledTimes(1);
  expect(s.read).not.toHaveBeenCalled();
  expect(s.retryAuth).toHaveBeenCalledTimes(1);
  expect(s.retryRead).toHaveBeenCalledWith(source,'publishable');
  expect(s.save).toHaveBeenCalledTimes(1);
  const turns=s.send.mock.calls.map(([,b])=>b.turn).filter(t=>t.kind==='question');
  expect(turns.map(t=>t.goal)).toEqual(['find','connector','connector','discover','refine']);
  expect(turns[2].elicitation.question).toContain(source);
  expect(JSON.stringify(turns)).not.toContain('unrelated project');
  expect(JSON.stringify(turns)).not.toContain(sample);
});

test('decline, empty discovery, repeated mismatch and source substitution cannot read or write',async()=>{
  for(const [route,selected] of [['cancel',source],['empty',source],['twice',source],['retry','x'.repeat(20)]] as const){
    const s=scenario(true,'',selected,[fixture],'ready',route);
    expect((await s.start()).code).toBe('DECLINED');
    expect(s.read).not.toHaveBeenCalled();
    expect(s.retryRead).not.toHaveBeenCalled();
    expect(s.save).not.toHaveBeenCalled();
    expect(s.retryTool).toHaveBeenCalledTimes(route==='twice'||route==='retry'?1:0);
    const recovery=s.send.mock.calls.map(([,b])=>b.turn.elicitation).filter(e=>e?.fields?.[0]?.name==='recovery');
    if(route==='twice') expect(recovery.at(-1).fields[0].options.map((o:{readonly value:string})=>o.value)).toEqual(['dashboard','cancel']);
    if(route==='empty') expect(recovery[0].question).toContain('no usable project list');
  }
});

test('dashboard recovery requires the pinned source and a separate write review',async()=>{
  const s=scenario(true,'',source,[fixture],'ready','dashboard');
  expect(await s.start()).toMatchObject({code:'SAVED',method:'dashboard'});
  expect(s.read).not.toHaveBeenCalled();
  expect(s.retryTool).not.toHaveBeenCalled();
  expect(s.save).toHaveBeenCalledTimes(1);
  const turns=s.send.mock.calls.map(([,b])=>b.turn).filter(t=>t.kind==='question');
  expect(turns.at(-2).elicitation.display).toContain('cannot independently check');
  expect(turns.at(-1)).toMatchObject({secret:true,elicitation:{kind:'secret',reveal:false}});
  const decline=scenario(true,'refine',source,[fixture],'ready','dashboard');
  expect((await decline.start()).code).toBe('DECLINED');
  expect(decline.save).not.toHaveBeenCalled();
});

test('a saved source remains binding on a runner with no approved connector',async()=>{
  const other='x'.repeat(20);
  for (const method of ['ready','dashboard'] as const) {
    const s=scenario(false,'',other,[fixture],method,undefined,source);
    expect((await s.start()).code).toBe('DECLINED');
    expect(s.send.mock.calls[1][1].turn.elicitation.display).toContain(source);
    expect(s.save).not.toHaveBeenCalled();
    expect(s.read).not.toHaveBeenCalled();
  }
  const mismatch=scenario(true,'',source,[fixture],'ready',undefined,other);
  await expect(mismatch.start()).rejects.toThrow('SCOPE_CHANGED');
  expect(mismatch.projects).not.toHaveBeenCalled();
});

test('an edit refuses inconsistent provider, project and field pins before access',()=>{
  const pinned={provider:'supabase',source:'publishable',account_id:source};
  const ctx=(connector:unknown)=>({branch:binding.branch,keep:{variables:{[fixture]:[{branch:binding.branch,connector}]}}} as unknown as Parameters<typeof savedSource>[0]);
  expect(savedSource(ctx(pinned),fixture)).toBe(source);
  expect(savedSource(ctx(undefined),fixture)).toBeUndefined();
  expect(savedSource(ctx({source:'discovery'}),fixture)).toBeUndefined();
  for(const patch of [{provider:'other'},{source:'url'},{account_id:''},{account_id:undefined}]){
    expect(()=>savedSource(ctx({...pinned,...patch}),fixture)).toThrow('DESTINATION_UNAVAILABLE');
  }
});

test('an unavailable remote sign-in offers protected browser input without attempting a login',async()=>{
  const s=scenario(false,'',source,names,'unreachable');
  await s.start();
  expect(JSON.stringify(s.send.mock.calls)).toContain('auth is unreachable');
  expect(s.authenticate).not.toHaveBeenCalled();
  expect(s.read).not.toHaveBeenCalled();
  expect(s.save).toHaveBeenCalledTimes(1);
});

test('a rejected challenge never offers a browser bypass',async()=>{
  const s=scenario(false,'',source,names,'denied');
  await expect(s.start()).rejects.toThrow('SUPABASE_LOGIN_FAILED');
  expect(s.authenticate).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(s.send.mock.calls)).not.toContain('auth is unreachable');
  expect(s.save).not.toHaveBeenCalled();
});
