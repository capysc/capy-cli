// Offline only. The installed CLI owns the turns, decisions, listings and
// outcomes. Replace transport, vendor I/O, folder state and persistence.
const { mock } = require('node:test');
const assert = require('node:assert/strict');
const { writeFileSync } = require('node:fs');
const { createHash, createPublicKey, publicEncrypt } = require('node:crypto');
const { mapVariables } = require('../dist/connectors/connectorManifest');
const { retrieveWith, retrievalSteps } = require('../dist/connectors/retrievalEngine');
const { resolveFlowConflicts } = require('../dist/connectors/resolveFlowConflicts');
const { finishRetrieval, failRetrieval } = require('../dist/commands/retrieveCommand');
const { supabaseProvider } = require('../dist/connectors/supabaseProvider');
const { resendProvider } = require('../dist/connectors/resendProvider');
const { issueResend } = require('../dist/connectors/resendIssue');
const { sourceFlow, approvalFlow, retrievalFlowDetails } = require('../dist/connectors/flowListing');
const { generate, review } = require('../dist/connectors/privatePlan');
const { runInFlow } = require('../dist/connectors/reviewFlow');
const { completeSource } = require('../dist/connectors/selectSupabase');
const { askVendorCode, publishableKey } = require('../dist/connectors/supabaseTool');
const { challenge } = require('../dist/connectors/vendorSession');
const { gateConflicts, parseConflictFlags, isConflictRefusal } = require('../dist/sync/conflicts');

const binding={organization:'organization-fixture',owner:'user-fixture',project:'project-fixture',branch:'development'};
const projectName='quill-edge-api';
const source='quilldashboarddemoaa';
const domain='mail.example.test';
const revision='a'.repeat(64);
const supaNames=['PUBLIC_SUPABASE_URL','PUBLIC_SUPABASE_PUBLISHABLE_KEY'];
const resendNames=['RESEND_API_KEY','EMAIL_FROM_ADDRESS'];
const plan=generate({...binding,id:'supabase-quill',version:1,service:'supabase',field:'publishable',
  variable:supaNames[1],templateRevision:revision,source,constraints:{},preferences:{}});
const approved=review(plan,plan,'unrestricted');
const fixtureKey='sb_publishable_SYNTHETIC_FIXTURE_ONLY';
const resendKey='re_SYNTHETIC_FIXTURE_ONLY_token';
const sender='hello@'+domain;
const code='TEST-ONLY';
const login=run=>challenge('https://supabase.com/dashboard/cli/login?session_id=00000000-0000-4000-8000-0000000000'+String(11+run.nextNumber).padStart(2,'0')+'&token_name=Capy&public_key=04'+'1'.repeat(128));
const deadline=()=>Date.now()+120000;
const history=recorder=>recorder.mock.calls.map(c=>c.arguments[0]);
const hash=s=>createHash('sha256').update(s).digest('hex').slice(0,16);
const valid=async()=>true;

function phaseOf(turn,field,config) {
  if (turn.kind==='provider-auth') return 'signin';
  if (turn.secret) return field===resendNames[1]?'enter-sender':'enter-key';
  if (turn.goal==='find') return config.reuse?'reuse':'create';
  if (turn.goal==='refine') return 'review';
  if (turn.goal==='sync') return turn.elicitation.kind==='confirm'?'confirm-sync':
    turn.elicitation.fields[0].options.some(o=>o.value==='individual')?'conflicts':'resolve';
  return ({method:'access',source:'source',recovery:'recovery',status:'domain-status',domain:'domain',access:'key-available'})[field] ?? turn.goal;
}

function conflictTable(rows) {
  const [{project:projectName,branch}]=rows;
  const mark=value=>value?'•••'+value.slice(-4):null;
  assert(rows.every(row=>row.project===projectName && row.branch===branch && !('target' in row)));
  return {projectName,branch,rows:rows.map(row=>({
    variable:row.name,type:row.type,pinned:mark(row.pinned),local:mark(row.local),remote:mark(row.remote),
  }))};
}

// Keep's presentation contract accompanies, but never rewrites, the runner
// transcript. A snapshot is pre-answer. Do not inspect later steps or values.
function withConnectorDetails(result,config,provider,existing) {
  const {service,label,outputs}=provider.manifest;
  const fields=mapVariables(provider.manifest,config.names);
  const base={
    service,organization:'Quill',
    destination:{project_id:binding.project,project_name:projectName,branch:binding.branch,protected:false,service:null},
    runAs:{id:binding.owner,name:'Alex Rivera',email:'alex@example.test'},
  };
  const details=(step,prior)=>{
    const {phase,snapshot:{end}}=step;
    if(phase==='conflicts' && prior.some(s=>s.phase==='conflicts'))
      return {...base,message:'Values changed while you reviewed them. Check the updated choices.'};
    if(phase==='create') return {...base,connector:'Built-in '+label+' template',
      ...(config.expectedSource?{source:config.expectedSource}:{}),
      message:'Create a one-time connector from the built-in template.'};
    if(phase==='reuse') return {...base,connector:existing.id+' (version '+existing.version+')',
      source:existing.source,message:'Verify this connector before continuing.'};
    const chosen=prior.find(s=>s.phase==='create'||s.phase==='reuse');
    if(chosen?.accepted!==true) return base;
    const connector=existing?.id??'One-time '+label+' connector';
    const reviewed=phase==='review'||prior.some(s=>s.phase==='review');
    const selected=prior.find(s=>s.phase==='source'||s.phase==='domain')?.accepted;
    const dashboard=prior.some(s=>s.phase==='access' && s.accepted==='dashboard');
    const project=service==='supabase' && !dashboard && projects.find(p=>p.ref===selected);
    const ref=project?project.name+' ('+project.ref+')':selected??config.expectedSource??(config.issue&&reviewed?domain:undefined);
    const facts={...base,connector,...(ref && (reviewed||service==='resend')?{source:ref}:{})};
    if(!reviewed) return facts;
    const variables=fields.map(({variable:name,field})=>{
      const caption=provider.action && field==='sending'?'New domain-restricted sending key':
        outputs.find(o=>o.field===field).label;
      const status=!end?undefined:end.outcome!=='succeeded'?'Not saved':
        end.summary.saved.includes(name)?'Saved':'Unchanged';
      return {name,field:caption,...(status?{status}:{})};
    });
    const message=phase!=='review'?undefined:provider.action??(dashboard && service==='supabase'
      ?'Confirm the source project before entering the key from its dashboard.'
      :config.mode==='edit'?'Replace only the listed variables once.':'Add only the listed variables once.');
    return {...facts,variables,...(message?{message}:{})};
  };
  return {...result,steps:result.steps.map((step,index)=>({...step,snapshot:{
    ...step.snapshot,connectorDetails:details(step,result.steps.slice(0,index)),
  }}))};
}

function makeRun(config,details) {
  const reviews=mock.fn();
  const turns=mock.fn(), revisions=mock.fn(), answers=mock.fn(), steps=mock.fn();
  const state={userId:binding.owner,orgId:binding.organization,projectId:binding.project,purpose:config.mode,folder:'/fixture',pending:null};
  const current=()=>history(revisions).at(-1) ?? state;
  const update=change=>revisions(change(current()));
  const snapshot=()=>({title:details.about.title,...details,purpose:config.mode,
    // The fresh RSA modulus is only used while answering. Keep a fixed public
    // placeholder so successive captures are byte-identical and non-operational.
    turns:history(turns).map(t=>t.kind==='provider-auth'?{...t,modulus:Buffer.alloc(256,171).toString('base64url')}:t),
    answered:Object.fromEntries(history(answers))});
  const record=(phase,extra={})=>{
    const conflict=['conflicts','resolve','confirm-sync'].includes(phase)?history(reviews).at(-1):undefined;
    steps({phase,snapshot:snapshot(),...extra,...(conflict?{conflict}:{})});
  };
  return {
    get nextNumber(){return turns.mock.callCount()+1;},
    get state(){return current();},
    update,record,reviews,
    async send(kind,body,change){
      assert.equal(kind,'turn');
      turns(body.turn);
      if (change) update(change);
      return turns.mock.callCount();
    },
    async next(){
      const turn=history(turns).at(-1);
      const question=current().pending;
      assert.equal(question.id,turn.id);
      const field=turn.elicitation?.fields?.[0]?.name;
      const phase=phaseOf(turn,field,config);
      const choice=config.choose?.(phase,turn,[...history(steps),{phase}]);
      if (choice==='timeout') {record(phase);return {kind:'timeout'};}
      const auth=turn.kind==='provider-auth';
      const answer=auth ? {values:{sealed:publicEncrypt({
        key:createPublicKey({key:{kty:'RSA',e:'AQAB',n:turn.modulus},format:'jwk'}),
        oaepHash:'sha256',oaepLabel:Buffer.from(turn.session+'/'+turn.id+'/sealed')},Buffer.from(code)).toString('base64url')}}
        : turn.secret ? {values:{[field]:field===resendNames[1]?sender:config.provider==='resend'?resendKey:fixtureKey}}
        : turn.elicitation.kind==='confirm' ? {yes:choice??true}
        : {values:{[field]:choice??({method:'dashboard',source,status:'verified',domain,access:'saved',resolution:'remote'})[field]}};
      const value=answer.values?.[field]??answer.yes;
      if (!auth && !turn.secret) {
        assert.notEqual(value,undefined);
        const options=turn.elicitation.fields?.[0]?.options;
        if (options) assert(options.some(o=>o.value===value));
      }
      record(phase,{accepted:turn.secret?'protected':auth?'sealed':value});
      answers([turn.id,turn.secret?{}:auth?{sealed:'synthetic'}:answer.values??answer.yes]);
      return {kind:'answer',question,answer:{turn:turn.id,...answer},secret:!!turn.secret};
    },
    async end(outcome,summary,code){
      steps({phase:'result',snapshot:{...snapshot(),end:{outcome,summary,code}}});
      return true;
    },
    result(){
      const result=history(steps);
      assert.equal(result.filter(s=>s.phase==='result').length,1);
      assert(result.at(-1).snapshot.end);
      return {config:config.slug,steps:result};
    },
  };
}

function folder(config,reviews) {
  const synced=mock.fn();
  return async (_dir,{conflictFlags})=>{
    if (!config.conflict) return {ok:true};
    const changed=config.conflict==='stale' && synced.mock.callCount()>0;
    const conflicts=[supaNames[1],'OTHER_SETTING'].map(name=>({
      name,project:projectName,branch:binding.branch,type:'changed',pinned:hash(name+'pin'),
      local:hash(name+'local'),remote:hash(name+(changed?'updated':'old')),
    }));
    synced();
    try {
      gateConflicts(parseConflictFlags(conflictFlags??{}),[{project:projectName,branch:binding.branch,
        serverKeepHash:hash(changed?'updated':'old'),conflicts}]);
      return {ok:true};
    } catch(error) {
      if (!isConflictRefusal(error)) throw error;
      const rows=error.payload.conflicts;
      reviews(rows.length?conflictTable(rows):undefined);
      return {ok:false,code:error.code,conflict:error.payload};
    }
  };
}
const signIn=async run=>(await askVendorCode(run,login(run),1,deadline()))===code;
const projects=[{ref:source,name:'Quill Dashboard'},{ref:'otherprojectfixturea',name:'Other project'}];
function supabase(config) {
  const installed=mock.fn();
  const tool=(mismatch,authorized)=>{
    const session=mock.fn();
    return {usesApi:()=>!!authorized,remoteAvailable:()=>config.tool!=='unreachable',
      projects:async()=>authorized||session.mock.callCount()?(mismatch?[projects[1]]:projects):null,
      authenticate:async run=>{
        if (!await signIn(run)||config.failLogin) return false;
        session();
        return true;
      },
      read:async()=>publishableKey([{type:'publishable',api_key:fixtureKey}])};
  };
  return supabaseProvider({
    available:()=>!['missing','install-fails'].includes(config.tool)||installed.mock.callCount()>0,
    canInstall:()=>true,install:async()=>{
      if (config.tool==='install-fails') return false;
      installed();
      return true;
    },valid,tool:()=>tool(config.wrongAccount,config.authorized),retryTool:()=>tool(false,false)});
}
async function scenario(config) {
  const {provider:service,mode,names,issue}=config;
  const label=service==='supabase'?'Supabase':'Resend';
  const run=makeRun(config,retrievalFlowDetails(mode,label,binding.branch,names,!!issue));
  const provider=service==='supabase'?supabase(config):issue?issueResend({source:domain,binding,names},async()=>{
    run.record('runner');
    if(config.issueFails) throw Error('RESEND_RECONCILE_KEYS');
    return JSON.stringify({domain,sending:resendKey,sender});
  }):resendProvider;
  const save=mock.fn(async(plans,values)=>{
    assert.deepEqual(plans.map(p=>p.variable),names);
    assert.deepEqual(Object.keys(values),names);
    return config.unchanged?[]:names;
  });
  try {
    const upcoming=retrievalSteps(label,label+(service==='resend'?' domain':' project'),'Save variables in '+binding.branch);
    const syncResolved=await resolveFlowConflicts(run,deadline(),binding.branch,valid,true,folder(config,run.reviews),upcoming);
    const result=await retrieveWith(provider,run,{binding,mode,names,revision,projectName,valid,save,syncResolved,
      existing:config.reuse?approved:undefined,expectedSource:config.expectedSource},deadline());
    await finishRetrieval(run,result,{service,mode,projectName,binding,existing:!!config.reuse});
  } catch(error) {
    if (error.code==='ERR_ASSERTION') throw error;
    await failRetrieval(run,error);
  }
  const result=run.result();
  const end=result.steps.at(-1).snapshot.end;
  assert.notEqual(end.code,'RETRIEVAL_FAILED');
  assert.equal(save.mock.callCount(),end.outcome==='succeeded'?1:0);
  return withConnectorDetails(result,config,provider,config.reuse?approved.plan:undefined);
}
const sa={provider:'supabase',mode:'add',names:supaNames};
const se={...sa,mode:'edit',names:[supaNames[1]],reuse:true,expectedSource:source};
const ra={provider:'resend',mode:'add',names:resendNames};
const re={...ra,mode:'edit',names:[resendNames[0]],expectedSource:domain};
const configs=[
  {...sa,slug:'supabase-add'},
  {...se,slug:'supabase-edit',authorized:true,conflict:'individual',choose:phase=>phase==='conflicts'?'individual':undefined},
  {...se,slug:'supabase-unchanged',authorized:true,unchanged:true},
  {...sa,slug:'supabase-install',tool:'missing',choose:phase=>phase==='access'?'install':undefined},
  {...sa,slug:'supabase-dashboard',tool:'install-fails',choose:(phase,turn,steps)=>phase==='access'&&steps.filter(step=>step.phase==='access').length===1?'install':undefined},
  {...sa,slug:'supabase-unreachable',tool:'unreachable'},
  {...se,slug:'supabase-account',wrongAccount:true,choose:phase=>phase==='recovery'?'retry':undefined},
  {...sa,slug:'supabase-signin-failed',failLogin:true},
  {...sa,slug:'supabase-expired',choose:phase=>phase==='source'?'timeout':undefined},
  {...se,slug:'supabase-stale',authorized:true,conflict:'stale',choose:(phase,turn,steps)=>phase==='conflicts'?'remote':undefined},
  {...se,slug:'supabase-stop',authorized:true,conflict:'stop',choose:phase=>phase==='conflicts'?'cancel':undefined},
  {...ra,slug:'resend-add'},
  {...re,slug:'resend-edit'},
  {...re,slug:'resend-unchanged',unchanged:true},
  {...ra,slug:'resend-missing-domain',choose:phase=>phase==='domain-status'?'missing':undefined},
  {...ra,slug:'resend-dns-pending',choose:phase=>phase==='domain-status'?'pending':undefined},
  {...ra,slug:'resend-missing-key',choose:phase=>phase==='key-available'?'missing':undefined},
  {...ra,slug:'resend-issue',issue:true},
  {...ra,slug:'resend-issue-failed',issue:true,issueFails:true},
  {...ra,slug:'resend-declined',choose:phase=>phase==='review'?false:undefined},
];

async function legacy(){
  const auth=makeRun({...sa,slug:'supabase-login-only',mode:'setup'},sourceFlow(binding.branch));
  const list=mock.fn(async()=>projects);
  list.mock.mockImplementationOnce(async()=>null);
  const project=await completeSource(auth,{projects:list,
    authenticate:signIn},deadline());
  assert.equal(project,source);
  const proposal=makeRun({...sa,slug:'supabase-proposal',mode:'setup'},approvalFlow(binding.branch,plan.variable));
  const approval=mock.fn(async()=>true);
  const transfer=mock.fn(async()=>'saved');
  transfer.mock.mockImplementationOnce(async()=>'signed_out');
  const decision=async()=>({id:approved.id,version:approved.version,hash:approved.hash,status:approval.mock.callCount()?'approved':'draft'});
  const result=await runInFlow(proposal,{load:async()=>({spec:plan,runtime:{binding:plan,isolation:'unrestricted',decision,transfer}}),
    approve:approval,authenticate:()=>signIn(proposal)},deadline());
  assert.equal(result.code,'SAVED');
  return [auth.result(),proposal.result()];
}

async function capture(){
  const runs=[...await Promise.all(configs.map(scenario)),...await legacy()];
  const content=JSON.stringify(runs);
  for(const forbidden of [fixtureKey,resendKey,sender,code,'#k=','access_token','privateKey']) assert(!content.includes(forbidden));
  return content;
}
module.exports={capture};
if(require.main===module){
  const output=process.argv[2];
  assert(output?.endsWith('.json'),'Pass a new output.json path');
  capture().then(content=>{
    writeFileSync(output,content+'\n',{mode:0o600,flag:'wx'});
    const runs=JSON.parse(content);
    console.log(JSON.stringify({scenarios:runs.length,snapshots:runs.flatMap(r=>r.steps).length}));
  });
}
