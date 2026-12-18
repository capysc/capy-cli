// Run only as a child of the disposable pipedHarness. No real provider,
// browser, user profile or service is used. The conversation, connector
// store, source selection, snapshot checks and encrypted save are real.
const assert = require('node:assert/strict');
const { mock } = require('node:test');
const { randomBytes, randomUUID } = require('node:crypto');
const { join } = require('node:path');
const { realpathSync } = require('node:fs');
const wire = require('../../dist/crypto/conversationWire');
const { openConversation, ConversationRun } = require('../../dist/conversation/engine');
const { memoryRecoveryStore } = require('../../dist/conversation/recovery');
const { encodeBody } = require('../../dist/conversation/protocol');
const { localConnector, findSupabase } = require('../../dist/connectors/localConnector');
const { retrieve } = require('../../dist/connectors/retrievalFlow');
const { resolveFlowConflicts } = require('../../dist/connectors/resolveFlowConflicts');
const { savedSource, saveRetrieval, checkedSnapshot, SnapshotChanged } = require('../../dist/commands/retrieveCommand');
const { resolveContext } = require('../../dist/commands/connectors/shared');

const source = 'a'.repeat(20);
const other = 'b'.repeat(20);
const revision = 'c'.repeat(64);
const url = 'PUBLIC_SUPABASE_URL';
const pilot = 'PUBLIC_SUPABASE_PUBLISHABLE_KEY';
const fixture = 'FIXTURE_SUPABASE_PUBLISHABLE_KEY';
const sample = 'sb_publishable_fixture_original_value';
const replacement = 'sb_publishable_fixture_replacement';
const apiUrl = process.env.CAPY_API_URL;
const load = () => resolveContext({ apiUrl, devMode:true, json:true, interactive:false });
const noValues = data => {
  const text = JSON.stringify(data);
  assert(!text.includes('re_synthetic_fixture_key_') && !text.includes('fixture@'));
  assert(!text.includes(sample) && !text.includes(replacement));
};

// The synthetic page receives only sealed records. Check the hello and
// acknowledgments, and answer the current question over the actual wire.
async function conversation(input, localRoot, reply) {
  const id = randomUUID();
  const store = memoryRecoveryStore();
  const endsAt = new Date(Date.now()+60000).toISOString();
  const create = async () => ({id,openBy:endsAt,endsAt});
  const state = await openConversation({store,localRoot,api:{create,pageAuth:async()=>{}}},input);
  const page = wire.newKeyPair();
  const cli = wire.unb64u(state.cliPub);
  const ctx = {...input,id,k:wire.unb64u(state.k)};
  const auth = wire.authKey(localRoot(),id,ctx.k);
  const keys = wire.sessionKeys(page,'page',auth,ctx,cli,page.publicKey);
  const hello = wire.helloKey(page,'page',ctx,cli,page.publicKey);
  const tag = wire.b64u(wire.helloTag(auth,ctx,page.publicKey,'remembered','passkey'));
  const sent = mock.fn();
  const opened = mock.fn();
  const post = async (flow,r) => {
    assert.equal(flow,id);
    assert.equal(r.n,opened.mock.callCount()+1);
    const acked = r.ack>=2 ? {acked:wire.ackedHash(sent.mock.calls[r.ack-1].arguments[0])} : {};
    const header = {id,direction:'c2p',n:r.n,ack:r.ack,kind:r.kind,name:'',...acked};
    const body = JSON.parse(wire.openRecord(keys.c2p,header,r.record).toString('utf8'));
    if (r.kind==='cli-hello') assert.equal(body.tag,wire.b64u(wire.cliTag(auth,ctx,cli,page.publicKey)));
    noValues([body,store.load(input.userId,id)]);
    opened(body);
    return r.kind==='end' ? 'ended' : 'stored';
  };
  const read = async (flow,after) => {
    assert.equal(flow,id);
    assert.equal(after,sent.mock.callCount());
    const n = after+1;
    const ack = opened.mock.callCount();
    const question = opened.mock.calls.at(-1)?.arguments[0]?.turn;
    const kind = after===0 ? 'hello' : question?.secret ? 'secret-answer' : 'answer';
    const body = after===0 ? {v:1,unlock:'remembered',protection:'passkey',tag} : reply(question);
    const header = {id,direction:'p2c',name:'',n,ack,kind};
    const prev = n>=3 ? {prev:wire.ackedHash(sent.mock.calls.at(-1).arguments[0])} : {};
    const record = wire.sealRecord(n===1 ? hello : keys.p2c,{...header,...prev},encodeBody(body));
    sent(record);
    return {state:'active',pagePub:wire.b64u(page.publicKey),records:[{...header,record}]};
  };
  const api = {read,post,lease:async()=>({leaseId:randomUUID()}),release:async()=>{},cancel:async()=>{}};
  const run = await ConversationRun.start({store,localRoot,api},state,30);
  return {run,opened,store};
}

async function main() {
  const [home,project,serialized,scenario] = process.argv.slice(2);
  assert.match(apiUrl,/^http:\/\/127\.0\.0\.1:[0-9]+$/);
  assert.equal(process.env.CAPY_KEEP_ORIGIN,apiUrl);
  assert.equal(process.env.HOME,home);
  assert.equal(realpathSync(project),process.cwd());
  const binding = JSON.parse(serialized);
  const root = randomBytes(32);
  const config = {location:binding,base:join(home,'.capy'),localRoot:root,serviceOrigin:apiUrl};
  if (scenario==='resend') {
    const { resend } = require('../../dist/connectors/builtins');
    const { retrieveWith } = require('../../dist/connectors/retrievalEngine');
    const domain = 'mail.example.invalid';
    const sender = 'EMAIL_FROM_ADDRESS';
    const key = 'RESEND_API_KEY';
    const perform = async (mode,status,access,expectedError) => {
      const names = mode==='add' ? [key,sender] : [key];
      const initial = await load();
      const expectedSource = mode==='edit' ? savedSource(initial,key,resend) : undefined;
      assert.equal(expectedSource,mode==='edit' ? domain : undefined);
      const input = {userId:binding.owner,orgId:binding.organization,projectId:binding.project,
        transportId:randomUUID(),folder:project,purpose:mode};
      const reply = question => {
        const base = {v:1,turn:question.id};
        if (question.elicitation.kind==='confirm') {
          if (question.goal==='refine') {
            assert(question.elicitation.display.includes('Resend sending domain '+domain));
            assert(question.elicitation.display.includes(binding.project));
            assert(question.elicitation.display.includes(key));
            assert.equal(question.elicitation.display.includes(sender),mode==='add');
          }
          return {...base,yes:access!=='decline' || question.goal!=='refine'};
        }
        const field = question.elicitation.fields[0];
        if (question.secret) {
          assert.equal(question.goal,'save');
          assert.equal(field.service,'resend');
          assert.equal(question.elicitation.reveal,false);
          assert.equal(field.exists,mode==='edit');
          const value = field.name===sender ? 'fixture@'+(access==='wrong'?'other.invalid':domain)
            : 're_synthetic_fixture_key_'+mode;
          return {...base,values:{[field.name]:value},entered:{[field.name]:'typed'}};
        }
        if (field.name==='domain') assert.equal(mode,'add');
        const value = {method:'dashboard',domain,status,access:access==='missing'?'missing':'saved'}[field.name];
        assert(value && (!field.options || field.options.some(o=>o.value===value)));
        return {...base,values:{[field.name]:value}};
      };
      const {run,opened} = await conversation(input,()=>root,reply);
      const valid = async()=>true;
      const save = mock.fn(async (plans,values,method)=>
        saveRetrieval(initial,await load(),names,plans,values,method,valid,resend));
      try {
        const deadline=Date.now()+10000;
        assert.equal((await run.next(deadline)).kind,'hello');
        const exec = ()=>retrieveWith(resend.provider('',undefined,valid),run,
          {binding,names,mode,revision,expectedSource,projectName:'fixture',valid,save},deadline);
        if (expectedError) {
          await assert.rejects(exec(),{message:expectedError});
          assert.equal(save.mock.callCount(),0);
          assert(await run.end('failed',undefined,expectedError));
        } else {
          const result=await exec();
          const decline=access==='decline';
          assert.equal(result.code,decline?'DECLINED':'SAVED');
          assert.equal(save.mock.callCount(),decline?0:1);
          if (!decline) {
            assert.deepEqual(result.saved,names);
            await result.finish();
          }
          assert(await run.end(decline?'cancelled':'succeeded',{saved:result.saved}));
        }
        const secrets=opened.mock.calls.map(c=>c.arguments[0].turn).filter(t=>t?.secret)
          .map(t=>t.elicitation.fields[0].name);
        assert.deepEqual(secrets,access==='wrong'?[sender]:expectedError||access==='decline'?[]:mode==='edit'?[key]:[sender,key]);
        const current=await load();
        await checkedSnapshot(current,current,names);
      } finally { await run.release(); }
    };
    await perform('add','missing','saved','RESEND_DOMAIN_REQUIRED');
    await perform('add','pending','saved','RESEND_DNS_PENDING');
    await perform('add','verified','missing','RESEND_KEY_REQUIRED');
    await perform('add','verified','decline');
    await perform('add','verified','wrong','DASHBOARD_INPUT_INVALID');
    await perform('add','verified','saved');
    await perform('edit','verified','saved');
    return;
  }
  const approveFixture = async (id,variable,ref) => {
    const store = localConnector({...config,id});
    const review = store.save({...binding,id,variable,source:ref,service:'supabase',field:'publishable',
      templateRevision:revision,version:1,constraints:{},preferences:{}});
    assert(await store.approve(review));
  };
  const exercise = async (mode,names,route) => {
    const greenfield = route==='greenfield';
    const input = {userId:binding.owner,orgId:binding.organization,projectId:binding.project,
      transportId:randomUUID(),folder:project,purpose:mode};
    const reply = question => {
      assert.equal(question.kind,'question');
      const base = {v:1,turn:question.id};
      if (question.goal==='sync') {
        assert.equal(scenario,'conflict');
        if (question.elicitation.kind==='confirm') {
          assert.equal(question.fresh,true);
          return {...base,yes:true};
        }
        assert(question.elicitation.fields[0].options.some(o=>o.value==='remote'));
        return {...base,values:{resolution:'remote'}};
      }
      if (question.elicitation.kind==='confirm') {
        if (greenfield) {
          const {display,approve} = question.elicitation;
          assert(display.includes(binding.project) && display.includes(binding.organization) && display.includes(binding.branch));
          if (question.goal==='find') assert.equal(approve,'Create for this run');
          else {
            assert.equal(approve,'Add once');
            assert(display.includes('Supabase project '+source));
            assert(display.includes('Project URL → '+url));
            assert(display.includes('Existing publishable key → '+pilot));
            assert(!display.includes(fixture));
          }
        }
        return {...base,yes:route!=='decline' || question.goal!=='refine'};
      }
      const field = question.elicitation.fields[0];
      if (question.secret) {
        assert.equal(question.goal,'save');
        assert.equal(field.name,pilot);
        return {...base,values:{[pilot]:sample},entered:{[pilot]:'typed'}};
      }
      const value = {method:'dashboard',source,recovery:route==='cancel'?'cancel':'retry'}[field.name];
      assert(value);
      if (field.options) assert(field.options.some(o=>o.value===value));
      return {...base,values:{[field.name]:value}};
    };
    const {run,opened,store} = await conversation(input,()=>root,reply);
    const deadline = Date.now()+10000;
    const signIn = mock.fn(async()=>true);
    const read = mock.fn(async ref=>{
      assert.equal(ref,source);
      return {kind:'value',value:greenfield ? sample : replacement};
    });
    const forbidden = () => assert.fail('unexpected provider operation');
    try {
      assert.equal((await run.next(deadline)).kind,'hello');
      const syncResolved=(scenario==='conflict' || scenario==='greenfield') && await resolveFlowConflicts(run,deadline,binding.branch,async()=>true);
      assert.equal(syncResolved,scenario==='conflict');
      const initial = await load();
      assert.deepEqual({owner:initial.userId,organization:initial.orgId,project:initial.projectId,branch:initial.branch},binding);
      const expectedSource = mode==='edit' ? savedSource(initial,names[0]) : undefined;
      const match = findSupabase(config,names,expectedSource);
      assert.equal(match?.candidate.id,mode==='add' ? undefined : 'correct');
      const valid = async()=>!match || match.store.approved(match.candidate);
      const save = mock.fn(async (plans,values,method)=>
        saveRetrieval(initial,await load(),names,plans,values,method,valid));
      const result = await retrieve(run,{
        syncResolved,binding,names,mode,revision,expectedSource,existing:match?.candidate,projectName:'fixture',valid,
        available:()=>greenfield || mode==='edit',canInstall:()=>true,install:forbidden,
        tool:()=>greenfield ? {
          projects:()=>signIn.mock.callCount() ? [{ref:other,name:'other'},{ref:source,name:'correct'}] : null,
          authenticate:signIn,read,
        } : {projects:()=>[{ref:other,name:'other'}],authenticate:forbidden,read:forbidden},
        retryTool:greenfield ? forbidden : ()=>({authenticate:signIn,read,projects:()=>signIn.mock.callCount() ? [{ref:source,name:'correct'}] : null}),
        save,
      },deadline);
      const stop = ['cancel','decline'].includes(route);
      assert.equal(result.code,stop?'DECLINED':'SAVED');
      assert.deepEqual(result.saved,stop || route==='unchanged' ? [] : names);
      assert.equal(save.mock.callCount(),stop?0:1);
      assert.equal(read.mock.callCount(),stop || route==='dashboard'?0:1);
      assert.equal(signIn.mock.callCount(),route==='dashboard' || route==='cancel'?0:1);
      if (!stop) await result.finish();
      const outcome = stop?'cancelled':'succeeded';
      assert(await run.end(outcome,{saved:result.saved}));
      assert.equal(opened.mock.calls.at(-1).arguments[0].outcome,outcome);
      assert.equal(store.list(binding.owner).length,0);
      const turns=opened.mock.calls.map(c=>c.arguments[0].turn).filter(Boolean);
      assert.equal(turns.filter(t=>t.secret).length,route==='dashboard'?1:0);
      if (!stop) assert.deepEqual(turns.filter(t=>t.kind==='goal' && t.goal.status==='started')
        .map(t=>t.goal.id),[...(syncResolved ? ['sync'] : []),'find','connector','discover','refine','save']);
      noValues(turns);
      if (syncResolved) {
        assert(!JSON.stringify(turns).includes('SENTINEL'));
        assert.equal(turns.filter(t=>t.kind==='goal').at(-1).goals[0].status,'succeeded');
      }
    } finally { await run.release(); }
  };
  if (scenario==='greenfield' || scenario==='conflict') {
    await exercise('add',[url,pilot],'greenfield');
    const after = await load();
    await checkedSnapshot(after,after,[url,pilot]);
    assert.equal(findSupabase(config,[url,pilot]),undefined);
    return;
  }
  await exercise('add',[url,pilot,fixture],'dashboard');
  // A metadata-only change cannot reuse an approval, even if both sides
  // still hold the original value and hash.
  const before = await load();
  const concurrent={...before,localPlaintext:{...before.localPlaintext,UNRELATED:'synthetic'}};
  await assert.rejects(checkedSnapshot(before,concurrent,[fixture]),SnapshotChanged);
  const variables = before.keep.variables;
  const changed = variables[fixture].map(entry=>({
    ...entry,connector:{...entry.connector,account_id:other},
  }));
  const drift = {...before,keep:{...before.keep,variables:{...variables,[fixture]:changed}}};
  await assert.rejects(checkedSnapshot(before,drift,[fixture]),/DESTINATION_UNAVAILABLE/);
  await assert.rejects(checkedSnapshot(drift,drift,[fixture]),/DESTINATION_UNAVAILABLE/);
  // The wrong project has a better name match. The saved ref must win.
  await approveFixture('wrong',fixture,other);
  await approveFixture('correct',pilot,source);
  for (const route of ['cancel','decline','retry','unchanged']) await exercise('edit',[fixture],route);
}

main().catch(error=>{
  console.error(error.name,error.code,error.stack?.split('\n').filter(line=>line.includes('retrievalFixture.cjs')).slice(0,2));
  process.exit(1);
});
