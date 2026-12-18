import { supabaseApi } from '../../src/connectors/supabaseTool';
import { expect,mock,test } from 'bun:test';
import { resendApi, issueForGrant } from '../../src/connectors/resendApi';
import { issuedValues, issueResend } from '../../src/connectors/resendIssue';
import { describeRoutes,resendRoutes,supabaseRoutes } from '../../src/connectors/providerRoutes';
import { retrieveWith } from '../../src/connectors/retrievalEngine';
import { fixtureBinding as binding } from './fixtureBinding';

const domain='mail.example.invalid';
const domainId='8d4112a2-b39e-4e17-90b7-1f90f3a25848';
const name='test-key';
const source={domain,domainId,name};
const sending='re_synthetic_fixture_key_add';
const sender='app@'+domain;
const names=['FIXTURE_RESEND_API_KEY','FIXTURE_EMAIL_FROM_ADDRESS'];
const verified={id:domainId,name:domain,status:'verified',capabilities:{sending:'enabled'}};
const empty={data:[],has_more:false};
const created={id:domainId,token:sending};

function simulate(record:unknown,keys:unknown,result:unknown) {
  const request=mock(async(url:string,init:RequestInit)=>{
    expect(init.redirect).toBe('error');
    if (url==='https://api.resend.com/domains/'+domainId) return Response.json(record);
    if (url==='https://api.resend.com/api-keys?limit=100') return Response.json(keys);
    expect(url).toBe('https://api.resend.com/api-keys');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({name,domain_id:domainId,permission:'sending_access'});
    return Response.json(result);
  });
  const api=resendApi('synthetic',source,request);
  return {api,request};
}

test('the REST runner scopes one issuance and refuses mismatch, pending DNS and duplicates',async()=>{
  const ok=simulate(verified,empty,created);
  expect(await ok.api.issue()).toBe(sending);
  expect(ok.request).toHaveBeenCalledTimes(3);
  for (const s of [
    simulate({...verified,name:'other.invalid'},empty,created),
    simulate({...verified,status:'pending'},empty,created),
    simulate({...verified,capabilities:{sending:'disabled'}},empty,created),
    simulate(verified,{data:[{name}],has_more:false},created),
    simulate(verified,{...empty,has_more:true},created),
  ]) {
    await expect(s.api.issue()).rejects.toThrow('RESEND_');
    expect(s.request.mock.calls.some(([,init])=>init.method==='POST')).toBeFalse();
  }
  const uncertain=simulate(verified,empty,{id:domainId});
  await expect(uncertain.api.issue()).rejects.toThrow('RESEND_ISSUANCE_UNCERTAIN');
  expect(uncertain.request).toHaveBeenCalledTimes(3);
});

test('the runner releases a scoped value once only after Keep confirms issuance',async()=>{
  for (const approve of [false,true]) {
    const state={userId:binding.owner,orgId:binding.organization,projectId:binding.project,purpose:'add',pending:null};
    const send=mock(async(_kind:string,_body:any,_fn?:(s:unknown)=>any)=>1);
    const run={state,send,nextNumber:1,update:()=>undefined,next:async()=>{
      const [,body,fn]=send.mock.calls.at(-1)!;
      return {kind:'answer',question:fn!(state).pending,answer:{turn:body.turn.id,yes:approve||body.turn.goal==='find'}};
    }} as unknown as Parameters<typeof retrieveWith>[1];
    const read=mock(async()=>JSON.stringify({domain,sending,sender}));
    const provider=issueResend({source:domain,binding,names},read);
    const save=mock(async()=>names);
    const result=await retrieveWith(provider,run,{binding,mode:'add',projectName:'fixture',revision:'c'.repeat(64),
      names,valid:async()=>true,save},Date.now()+5000);
    expect(result.code).toBe(approve?'SAVED':'DECLINED');
    expect(read).toHaveBeenCalledTimes(approve?1:0);
    expect(save).toHaveBeenCalledTimes(approve?1:0);
    expect(JSON.stringify(send.mock.calls)).toContain('Issue and add once');
    expect(JSON.stringify(send.mock.calls)).not.toContain(sending);
  }
  for (const data of [{domain,sending},{domain,sending,sender,extra:'x'},{domain,sending,sender:'a@other.invalid'}])
    expect(()=>issuedValues(JSON.stringify(data),domain,true)).toThrow('RESEND_RECONCILE_KEYS');
});

test('all providers check API, CLI and browser per operation without inferring authorization',()=>{
  for(const provider of [resendRoutes,supabaseRoutes]) {
    const report=describeRoutes({...provider,cliState:()=>'missing'});
    expect(report.authorization).toBe('unchecked');
    expect(report.authentication).toMatchObject({
      preferred:'remote_device_grant',localhostCallback:false,
      withSession:{route:'runner_session'},denied:{route:'stop'},
    });
    for (const op of report.operations) expect(op.routes.map(r=>r.route)).toEqual(['api','cli','browser']);
  }
  expect(describeRoutes(supabaseRoutes).authentication.withoutSession).toEqual({route:'remote_code',via:'keep'});
  const resend=describeRoutes(resendRoutes);
  expect(resend.authentication.withoutSession).toEqual({route:'browser',reason:'auth is unreachable',via:'keep'});
  expect(resend.operations.find(o=>o.operation==='recover-existing-token')?.firstToCheck).toBeNull();
  expect(resend.operations.find(o=>o.operation==='issue-sending-key')?.firstToCheck).toBe('api');
});

test('Supabase prefers its bound API session and never asks to reveal privileged keys',async()=>{
  const ref='p'.repeat(20);
  const token='sbp_'+'x'.repeat(40);
  const request=mock(async (url:string,init:RequestInit)=>{
    expect(init.redirect).toBe('error');
    expect(init.method).toBe('GET');
    if (url==='https://api.supabase.com/v1/projects') return Response.json([{id:ref,name:'fixture'}]);
    expect(url).toBe('https://api.supabase.com/v1/projects/'+ref+'/api-keys?reveal=false');
    return Response.json([{type:'publishable',api_key:'sb_publishable_synthetic_only_here'},{type:'secret'}]);
  });
  expect(supabaseApi('invalid',request)).toBeNull();
  const api=supabaseApi(token,request)!;
  expect(await api.projects()).toEqual([{ref,name:'fixture'}]);
  expect((await api.read(ref,'publishable')).kind).toBe('value');
  expect((await api.read(ref,'secret')).kind).toBe('refused');
  expect(request).toHaveBeenCalledTimes(2);
  await expect(supabaseApi(token,async()=>new Response(null,{status:403}))!.projects()).rejects.toThrow('SUPABASE_READ_FAILED');
});

test('issuance consumes only the exact grant from the paired CLI',async()=>{
  const s=simulate(verified,empty,created);
  const grant={binding,names,source:domain,code:'RESEND_ISSUE_APPROVED'};
  const expected={binding,names,domain,sender};
  for(const patch of [{binding:{...binding,project:'other'}},{names:[]},{source:'other.invalid'},{code:'SAVED'}])
    await expect(issueForGrant(s.api,{...grant,...patch},expected)).rejects.toThrow('INVALID_RESEND_SCOPE');
  expect(s.request).not.toHaveBeenCalled();
  expect(issuedValues(await issueForGrant(s.api,grant,expected),domain,true)).toEqual({sending,sender});
});
