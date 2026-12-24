import { expect, mock, test } from 'bun:test';
import { FlowDeclined, resolveFlowConflicts } from '../../src/connectors/resolveFlowConflicts';
import { SnapshotChanged, withFreshSnapshot } from '../../src/commands/retrieveCommand';
import type { FolderSync } from '../../src/sync/gate';
import type { ResolvedContext } from '../../src/commands/connectors/shared';
import { BRANCH } from '../helpers/pipedHarness';

type Flow = Parameters<typeof resolveFlowConflicts>[0];
const scoped=(names:readonly string[]=['X'],action:'add'|'edit'='edit')=>({
  purpose:action,projectId:'fixture-id',orgId:'org',pagePub:'verified',unlock:'remembered',protection:'passphrase',
  writeRequest:{action,project:'fixture-id',organization:'org',branch:BRANCH,
    fields:names.map(variable=>({field:variable.toLowerCase(),variable}))},
});
const row={name:'X',project:'fixture',branch:BRANCH,type:'changed',pinned:'1111222233334444',
  local:'2222333344445555',remote:'3333444455556666'} as const;
const conflict=(id:string,stale=false,rows:readonly unknown[]=[row]):FolderSync=>{
  const code=stale?'SECRETS_CONFLICT_STALE':'SECRETS_CONFLICT';
  return {ok:false,code,message:'',conflict:{ok:false,code,conflict_id:id,conflicts:rows}} as FolderSync;
};
const clean={ok:true} as const;
function fixture(results:readonly FolderSync[],answers:readonly (string|boolean)[],
  opening:Readonly<Record<string,unknown>>={}) {
  const sent=mock(async (_kind:string,_body:any,_update?:any)=>1);
  const questions=()=>sent.mock.calls.filter(([,body])=>body.turn.kind==='question');
  const state={folder:'/fixture',purpose:'edit',...opening};
  const flow={
    state,send:sent,update:()=>undefined,
    get nextNumber(){return sent.mock.calls.length+1;},
    next:async()=>{
      const [,body,change]=questions().at(-1)!;
      const response=answers[questions().length-1];
      if (response===undefined) throw new Error('Unexpected question');
      const turn=body.turn.id;
      return {kind:'answer',question:change(state).pending,secret:false,answer:typeof response==='boolean'
        ? {turn,yes:response} : {turn,values:{resolution:response}}};
    },
  } as unknown as Flow;
  const sync=mock(async (_dir:string,_opts:any):Promise<FolderSync>=>{
    const result=results[sync.mock.calls.length-1];
    if (!result) throw new Error('Unexpected sync');
    return result;
  });
  const run=(valid=async()=>true,deadline=Date.now()+5000)=>resolveFlowConflicts(flow,deadline,BRANCH,valid,true,sync);
  return {run,sent,sync,questions};
}

test('clean folders add no step or extra prompt',async()=>{
  const f=fixture([clean],[]);
  expect(await f.run()).toBeFalse();
  expect(f.sent).not.toHaveBeenCalled();
});

test('a changed conflict binds fresh answers to the latest id without disclosing hashes',async()=>{
  const f=fixture([conflict('first'),conflict('second',true),clean],['local',true,'remote',true]);
  expect(await f.run()).toBeTrue();
  expect(f.sync.mock.calls.map(([,opts])=>opts.conflictFlags)).toEqual([undefined,
    {resolve:['X=local'],conflict:'first'},{resolve:['X=remote'],conflict:'second'}]);
  expect(f.questions().map(([,body])=>body.turn.fresh)).toEqual([undefined,true,undefined,true]);
  const transcript=JSON.stringify(f.sent.mock.calls);
  expect(transcript).toContain('versions changed');
  expect(transcript).not.toContain(row.local);
  expect(transcript).not.toContain(row.remote);
});

test('the folder protocol limits choices and invalid answers cannot write',async()=>{
  const f=fixture([conflict('restricted',false,[{...row,local:null,choices:['remote']}])],['local']);
  await expect(f.run()).rejects.toBeInstanceOf(FlowDeclined);
  expect(f.questions()[0][1].turn.elicitation.fields[0].options.map((o:{readonly value:string})=>o.value))
    .toEqual(['remote','cancel']);
  expect(f.sync).toHaveBeenCalledTimes(1);
});

test('a rejected pinned choice reopens review and discards the previous answer',async()=>{
  const f=fixture([conflict('one'),{ok:false,code:'SECRETS_RESOLVE_INVALID',message:''},
    conflict('two'),clean],['pinned',true,'local',true]);
  await f.run();
  expect(f.sync.mock.calls[2][1].conflictFlags).toBeUndefined();
  expect(f.sync.mock.calls[3][1].conflictFlags).toEqual({resolve:['X=local'],conflict:'two'});
});

test('bulk choices cannot silently delete missing versions and individual choices apply together',async()=>{
  const f=fixture([conflict('batch',false,[row,{...row,name:'Y',local:null}]),clean],['individual','local','delete',true]);
  await f.run();
  expect(f.questions()[0][1].turn.elicitation.fields[0].options.map((o:{readonly value:string})=>o.value))
    .toEqual(['remote','pinned','individual','cancel']);
  expect(f.sync.mock.calls[1][1].conflictFlags).toEqual({resolve:['X=local','Y=delete'],conflict:'batch'});
});

test('a declined decision or changed scope cannot apply answers',async()=>{
  const f=fixture([conflict('one')],['remote',false]);
  await expect(f.run()).rejects.toBeInstanceOf(FlowDeclined);
  expect(f.sync).toHaveBeenCalledTimes(1);
  const g=fixture([conflict('two')],['remote',true]);
  await expect(g.run(async()=>g.questions().length===0)).rejects.toThrow('SCOPE_CHANGED');
  expect(g.sync).toHaveBeenCalledTimes(1);
});

test('repeated stale sync bases request review instead of stopping or looping silently',async()=>{
  const stale={ok:false,code:'SECRETS_STALE_BASE',message:''} as const;
  const f=fixture([stale,stale,clean],[true]);
  expect(await f.run()).toBeTrue();
  expect(f.questions()).toHaveLength(1);
  expect(f.sync.mock.calls.every(([,opts])=>!opts.conflictFlags)).toBeTrue();
});

test('a save requires new approval after drift and never retries an uncertain write',async()=>{
  const old={} as ResolvedContext;
  const latest={} as ResolvedContext;
  const review=mock(async()=>latest);
  const save=mock(async (ctx:ResolvedContext)=>{
    if (ctx===old) throw new SnapshotChanged();
    return 'saved';
  });
  expect(await withFreshSnapshot(old,save,review)).toBe('saved');
  expect(review).toHaveBeenCalledTimes(1);
  const failed=mock(async()=>{throw new Error('NETWORK');});
  await expect(withFreshSnapshot(old,failed,review)).rejects.toThrow('NETWORK');
  expect(failed).toHaveBeenCalledTimes(1);
  expect(review).toHaveBeenCalledTimes(1);
});

test('scoped Edit applies a genuine version choice once, with no Apply turn or extra goal',async()=>{
  const f=fixture([conflict('first'),conflict('second',true),clean],['remote','local'],scoped());
  expect(await f.run()).toBeTrue();
  expect(f.sent.mock.calls.map(([,body])=>body.turn.kind)).toEqual(['display','question','display','question']);
  expect(f.questions().map(([,body])=>body.turn.elicitation.kind)).toEqual(['form','form']);
  expect(f.sync.mock.calls.map(([,opts])=>opts.conflictFlags)).toEqual([undefined,
    {resolve:['X=remote'],conflict:'first'},{resolve:['X=local'],conflict:'second'}]);
  expect(JSON.stringify(f.sent.mock.calls)).not.toContain(row.local);
});

test('scoped Add keeps all batches together until the last choice',async()=>{
  const rows=Array.from({length:9},(_,i)=>({...row,name:'X'+i}));
  const names=rows.map(r=>r.name);
  const f=fixture([conflict('all',false,rows),clean],['local','remote'],{...scoped(names,'add'),unlock:'fresh'});
  await f.run();
  expect(f.questions()).toHaveLength(2);
  expect(f.sync.mock.calls[1][1].conflictFlags).toEqual({
    conflict:'all',resolve:names.map((name,i)=>name+(i<8?'=local':'=remote'))});
  const cancelled=fixture([conflict('all',false,rows)],['local','cancel'],scoped(names,'add'));
  await expect(cancelled.run()).rejects.toBeInstanceOf(FlowDeclined);
  expect(cancelled.sync).toHaveBeenCalledTimes(1);
});

test('scoped comparisons never offer or accept explicit or implicit deletion',async()=>{
  for (const [source,absent] of [['delete',row],['local',{...row,local:null,choices:['local','remote']}],
    ['remote',{...row,remote:null,choices:['local','remote']}]] as const) {
    const f=fixture([conflict('one',false,[absent])],[source],scoped());
    await expect(f.run()).rejects.toBeInstanceOf(FlowDeclined);
    const turn=f.questions()[0][1].turn;
    expect(turn.conflict.rows[0].choices).not.toContain(source);
    expect(turn.elicitation.fields[0].options.map((o:Readonly<{value:string}>)=>o.value)).not.toContain(source);
    expect(f.sync).toHaveBeenCalledTimes(1);
  }
});

test('scoped conflicts reject unrelated rows, targets, duplicate names and removal-only choices before asking',async()=>{
  for (const rows of [[row,{...row,name:'Y'}],[{...row,target:'other'}],[{...row,branch:BRANCH+'-elsewhere'}],
    [row,row],[{...row,local:null,choices:['local']}]]) {
    const f=fixture([conflict('one',false,rows)],[],scoped());
    await expect(f.run()).rejects.toThrow('SCOPE_CHANGED');
    expect(f.sent).not.toHaveBeenCalled();
    expect(f.sync).toHaveBeenCalledTimes(1);
  }
});

test('scoped sync checks opening, expiry and live access before applying a choice',async()=>{
  for (const change of [{pagePub:undefined},{orgId:'elsewhere'},{projectId:'elsewhere'},{purpose:'add'}]) {
    const f=fixture([clean],[],{...scoped(),...change});
    await expect(f.run()).rejects.toThrow('SCOPE_CHANGED');
    expect(f.sync).not.toHaveBeenCalled();
  }
  const expired=fixture([clean],[],scoped());
  await expect(expired.run(undefined,Date.now()-1)).rejects.toThrow();
  expect(expired.sync).not.toHaveBeenCalled();
  const f=fixture([conflict('one')],['remote'],scoped());
  await expect(f.run(async()=>f.questions().length===0)).rejects.toThrow('SCOPE_CHANGED');
  expect(f.sync).toHaveBeenCalledTimes(1);
});

test('scoped stale recovery drops prior answers and stops on repeated drift or uncertain sync',async()=>{
  const stale={ok:false,code:'SECRETS_STALE_BASE',message:''} as const;
  const f=fixture([conflict('one'),conflict('empty',true,[]),conflict('new'),clean],['local','remote'],scoped());
  await f.run();
  expect(f.sync.mock.calls.map(([,opts])=>opts.conflictFlags)).toEqual([undefined,
    {resolve:['X=local'],conflict:'one'},undefined,{resolve:['X=remote'],conflict:'new'}]);
  const moving=fixture([stale,stale],[],scoped());
  await expect(moving.run()).rejects.toThrow('SECRETS_STALE_BASE');
  expect(moving.questions()).toHaveLength(0);
  const uncertain=fixture([conflict('one'),{ok:false,code:'NETWORK',message:''}],['local'],scoped());
  await expect(uncertain.run()).rejects.toThrow('NETWORK');
  expect(uncertain.sync).toHaveBeenCalledTimes(2);
});
