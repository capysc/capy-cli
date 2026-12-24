const {test}=require('node:test');
const {randomUUID}=require('node:crypto');
const {mkdtempSync,readFileSync,readdirSync}=require('node:fs');
const {join}=require('node:path');
const {spawnSync,fork}=require('node:child_process');
const {once}=require('node:events');
const {tmpdir}=require('node:os');
const assert=require('node:assert/strict');
const {operationArgs}=require('../dist/commands/continuousFlow');
const command=(home,...args)=>spawnSync(process.execPath,['bin/capy-staging','flow',...args],{
  env:{PATH:process.env.PATH, HOME:home},encoding:'utf8',timeout:6000
});
const argv=['add','FIRST','SECOND','--from',randomUUID(),'--definition-version','2','--hash','a'.repeat(64),
  '--map','a=FIRST','--map','b=SECOND'];
if (process.argv[2]==='restart') {
  const {planAgent}=require('../dist/portable/planAgent');
  const {bindPlan}=require('../dist/portable/planSession');
  const {mock}=require('node:test');
  const plan={connector:'test@1',action:'add',bind:{secret:'FIRST'},steps:[
    {id:'value-source',title:'Choose a source',panels:['ValueSourceList']},
    {id:'save',title:'Save',panels:[]}]};
  const agent=planAgent(plan);
  const conversation=(id,channel,ack)=>{
    const initial={id,sent:1,pagePub:'page',purpose:'add',goals:[]};
    const send=mock.fn((_kind,_body,change)=>({...change(initial),sent:2}));
    return bindPlan({
      get state(){return send.mock.calls.at(-1)?.result??initial},
      send:async (...args)=>send(...args).sent,
      end:async ()=>ack,
    },plan,channel.emit,channel.suggest);
  };
  const run=async()=>{
    const ack=process.argv[3]==='confirmed';
    const first=conversation(randomUUID(),await agent.prepare(),ack);
    await first.start();
    const nextFlow=randomUUID();
    const channel=await agent.prepare();
    assert.equal(await first.flow.end('cancelled',{nextFlow},'SOURCE_RESTARTED'),ack);
    const status=()=>JSON.parse(command(process.env.HOME,'status',process.env.CAPY_CONTINUOUS_ID,'--json').stdout);
    const prior=status();
    if (!ack) {
      assert.equal(prior.status,'unconfirmed');
      assert.equal(prior.terminal,true);
      return;
    }
    assert.ok(!prior.terminal);
    const replacement=conversation(nextFlow,channel,true);
    await replacement.start();
    const fresh=status();
    assert.ok(fresh.revision>prior.revision);
    assert.equal(fresh.conversation,nextFlow);
    assert.equal(fresh.status,'started');
    assert.equal(fresh.step,'value-source');
    await replacement.flow.end('cancelled');
    assert.equal(status().status,'cancelled');
    assert.equal(status().terminal,true);
  };
  run().finally(()=>agent.close());
} else if (process.argv[2]==='channel') {
  const {planAgent}=require('../dist/portable/planAgent');
  const plan={connector:'test@1',bind:{publishable:'FIRST'},steps:[
    {id:'discover',title:'Choose a project',panels:['select'],inputs:['project']},
    {id:'outbound',title:'Supply the address',panels:['text'],inputs:['outbound']}]};
  const agent=planAgent(plan);
  agent.prepare().then(async channel=>{
    channel.emit({status:'started',step:'discover',turn:2});
    const result=channel.suggest('discover',3,'project','public-account',Date.now()+12000,v=>v==='public-selection',{inputKind:'reference',count:2});
    process.send('ready');
    assert.equal(await result,'public-selection');
    const address=channel.suggest('outbound',4,'outbound','public-account',Date.now()+12000,
      v=>v==='team@example.test',{inputKind:'email',parent:'public-selection'});
    process.send('email');
    assert.equal(await address,'team@example.test');
    channel.emit({status:'waiting',step:'review',panel:'mapping.confirm'});
    process.send('waiting');
    await once(process,'message');
    agent.close();
    process.disconnect();
  });
} else {
test('Only a confirmed source restart keeps the continuous owner open',()=>{
  for (const outcome of ['confirmed','lost']) {
    const home=mkdtempSync(join(process.platform==='darwin'?'/private/tmp':tmpdir(),'cf-'));
    const child=spawnSync(process.execPath,[__filename,'restart',outcome],{
      env:{HOME:home,PATH:process.env.PATH,CAPY_GLOBAL_DIR_NAME:'.capy-staging',CAPY_CONTINUOUS_ID:randomUUID()},
      encoding:'utf8',timeout:20000});
    assert.equal(child.status,0,child.stderr);
  }
});
test('Flow commands preserve exact operation and disallow conflicting flags',()=>{
  assert.deepEqual(operationArgs(argv,'p.json').slice(0,argv.length),argv);
  for (const flag of ['--plan','--plan-agent-fd','--force','--yes','--non-tty','--org']) {
    assert.throws(()=>operationArgs([...argv,flag,'other'],'p.json'));
  }
});
test('Node detached owner and separate public replies, scope, replay and consent',async()=>{
  const home=mkdtempSync(join(process.platform==='darwin'?'/private/tmp':tmpdir(),'cf-'));
  const flow=randomUUID();
  const child=fork(__filename,['channel'],{env:{HOME:home,PATH:process.env.PATH,CAPY_GLOBAL_DIR_NAME:'.capy-staging',CAPY_CONTINUOUS_ID:flow},detached:true,stdio:['ignore','ignore','inherit','ipc']});
  const ready=await once(child,'message');
  try{
    assert.equal(ready[0],'ready');
    const invoke=(...args)=>JSON.parse(command(home,...args).stdout);
    const q=invoke('status',flow,'--json');
    assert.equal(q.status,'input');
    assert.equal(q.steps[0].title,'Choose a project');
    const send=(revision,request,value)=>invoke('step',flow,'--step','discover','--request',request,'--if-revision',String(revision),'--value',value,'--json');
    assert.equal(send(1,q.request,'public-selection').code,'STALE_REVISION');
    assert.equal(send(q.revision,randomUUID(),'public-selection').code,'NOT_A_PUBLIC_REQUEST');
    assert.equal(send(q.revision,q.request,'sk_forbidden').code,'INVALID_PUBLIC_INPUT');
    assert.equal(q.inputKind,'reference');
    assert.equal(send(q.revision,q.request,'team@example.test').code,'INVALID_PUBLIC_INPUT');
    const address=once(child,'message');
    assert.equal(send(q.revision,q.request,'public-selection').status,'submitted');
    assert.equal((await address)[0],'email');
    const email=invoke('status',flow,'--json');
    assert.equal(email.inputKind,'email');
    assert.equal(email.field,'outbound');
    assert.equal(email.parent,'public-selection');
    const reply=value=>invoke('step',flow,'--step','outbound','--request',email.request,
      '--if-revision',String(email.revision),'--value',value,'--json');
    assert.equal(reply('not-an-email').code,'INVALID_PUBLIC_INPUT');
    assert.equal(reply('sk_forbidden@example.test').code,'INVALID_PUBLIC_INPUT');
    const waiting=once(child,'message');
    assert.equal(reply('team@example.test').status,'submitted');
    assert.equal((await waiting)[0],'waiting');
    const review=invoke('wait',flow,'--after',String(q.revision),'--seconds','1','--json');
    assert.equal(review.status,'waiting');
    assert.equal(send(q.revision,q.request,'public-selection').code,'STALE_REVISION');
    assert.equal(invoke('step',flow,'--step','review','--if-revision',String(review.revision),'--request',q.request,'--value','true').code,'NOT_A_PUBLIC_REQUEST');
    const dir=join(home,'.capy-staging','active-plans',flow);
    assert.deepEqual(readdirSync(dir),['public.json']);
    assert.doesNotMatch(readFileSync(join(dir,'public.json'),'utf8'), /public-selection|team@example\.test/);
  } finally {if(child.connected)child.send('stop')}
  await once(child,'exit');
  assert.equal(JSON.parse(command(home,'status',flow).stdout).status,'unconfirmed');
});
}
