const {test}=require('node:test');
const {createHash,randomUUID}=require('node:crypto');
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
const scope={id:'example',mode:'add',hash:'a'.repeat(64),version:1,fields:[],binding:{project:'private-project'}};
const scopeDigest=createHash('sha256').update(JSON.stringify(scope)).digest('hex');
if (process.argv[2]==='grant') {
  const {waitForAccess}=require('../dist/commands/portableRetrieval');
  const input={id:scope.id,json:true,contract:{steps:[{id:'connector',title:'Access'}]},release:{spec:{label:'Example'}}};
  const run={
    state:{id:'conversation'},nextNumber:1,
    send:async (_kind,{turn},update)=>{
      if(turn.kind==='goal') {
        const [local]=update({}).goals;
        assert.equal(local.code,'RUNNER_AUTHORIZATION_REQUIRED');
        assert.equal(local.result.scopeDigest,scopeDigest);
        assert.ok(!JSON.stringify(turn).includes(scopeDigest));
      } else assert.equal(turn.elicitation.approve,'Wait for access');
    },
    next:async()=>{throw Error('no grant')},
  };
  assert.rejects(waitForAccess(input,scope,run,Date.now()+30), /no grant/).then(()=>console.log('refused'));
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
test('direct JSON reports the grant request privately, detached owners use only local recovery',()=>{
  for (const detached of [false,true]) {
    const home=mkdtempSync(join(tmpdir(),'grant-'));
    const result=spawnSync(process.execPath,[__filename,'grant'],{
      env:{HOME:home,PATH:process.env.PATH,...(detached?{CAPY_CONTINUOUS_ID:randomUUID()}:{})},
      encoding:'utf8',timeout:6000,
    });
    assert.equal(result.status,0,result.stderr);
    assert.equal(result.stdout.trim(),'refused');
    if(detached) assert.equal(result.stderr,'');
    else assert.deepEqual(JSON.parse(result.stderr),{
      code:'RUNNER_AUTHORIZATION_REQUIRED',flow:'conversation',connector:scope.id,scopeDigest,
    });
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
