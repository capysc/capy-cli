import { expect, mock, test } from 'bun:test';
import { join } from 'node:path';
import { fixtureBinding } from './fixtureBinding';
import { FlowDeclined, resolveFlowConflicts } from '../../src/connectors/resolveFlowConflicts';
import { SnapshotChanged, withFreshSnapshot } from '../../src/commands/retrieveCommand';
import type { FolderSync } from '../../src/sync/gate';
import type { ResolvedContext } from '../../src/commands/connectors/shared';
import { createHash } from 'node:crypto';
import { Encryptor } from '../../src/crypto/encryptor';
import { deriveResourceId } from '../../src/crypto/resourceId';
import { FileManager } from '../../src/files/fileManager';
import { SyncEngine } from '../../src/sync/syncEngine';
import type { KeepFile } from '../../src/types/index';
import { withHarness, trackFixtureKeep, BRANCH, ORG_ID, PROJECT_ID, type Harness } from '../helpers/pipedHarness';

const hash16 = (v: string): string => createHash('sha256').update(v).digest('hex').slice(0, 16);

const keepOf = (values: Readonly<Record<string, string>>): KeepFile => ({
  version: '3.0',
  org_id: ORG_ID,
  project_id: PROJECT_ID,
  project_name: 'piped-test',
  variables: Object.fromEntries(
    Object.entries(values).map(([name, value]) => [
      name,
      [{ resource_id: deriveResourceId(BRANCH, name), branch: BRANCH, value_hash: hash16(value), changed_at: '2026-10-01T21:44:18.000Z' }],
    ]),
  ),
});

/** The folder: pinned to `pinned`, its `.env` holding `local`. */
function seedFolder(h: Harness, pinned: Readonly<Record<string, string>>, local: Readonly<Record<string, string>>): void {
  const files = new FileManager(h.project);
  const keep = keepOf(pinned);
  files.writeKeepFile(keep);
  files.writeEncryptedEnvFile({ ...local }, h.projectKey, undefined, keep, BRANCH);
}


function seedServer(h: Harness, values: Readonly<Record<string, string>>): void {
  const lines = Object.entries(values).map(([name, value]) => `${name}=capy:${deriveResourceId(BRANCH, name)}:${Encryptor.encrypt(value, h.projectKey)}`);
  h.setBranchData(PROJECT_ID, BRANCH, { env_file: lines.join('\n'), permissions: [], keep_hash: SyncEngine.computeKeepHash(keepOf(values), BRANCH), keep_file: JSON.stringify(keepOf(values)) });
}

test('a real conflict and encrypted greenfield retrieval complete in one conversation',async()=>{
  await withHarness(async h=>{
    trackFixtureKeep(h.project);
    seedFolder(h,{X:'SENTINEL-old'},{X:'SENTINEL-local'});
    seedServer(h,{X:'SENTINEL-remote'});
    const worker=join(__dirname,'retrievalFixture.cjs');
    const result=await h.run([h.home,h.project,JSON.stringify(fixtureBinding),'conflict'],undefined,worker,
      {CAPY_GLOBAL_DIR_NAME:'.capy',CAPY_API_URL:h.apiUrl,CAPY_KEEP_ORIGIN:h.apiUrl});
    expect(result.stderr).not.toContain('SENTINEL');
    expect(result.code).toBe(0);
    expect(result.stdout).toBe('');
    expect(h.envValue('X')).toBe('SENTINEL-remote');
    expect(h.envValue('PUBLIC_SUPABASE_PUBLISHABLE_KEY')).toBe('sb_publishable_fixture_original_value');
  });
},20000);

type Flow=Parameters<typeof resolveFlowConflicts>[0];
const row={name:'X',project:'fixture',branch:BRANCH,type:'changed',pinned:'1111222233334444',
  local:'2222333344445555',remote:'3333444455556666'} as const;
const conflict=(id:string,stale=false,rows:readonly unknown[]=[row]):FolderSync=>{
  const code=stale?'SECRETS_CONFLICT_STALE':'SECRETS_CONFLICT';
  return {ok:false,code,message:'',conflict:{ok:false,code,conflict_id:id,conflicts:rows}} as FolderSync;
};
const clean={ok:true} as const;
function fixture(results:readonly FolderSync[],answers:readonly (string|boolean)[]) {
  const sent=mock(async (_kind:string,_body:any,_update?:any)=>1);
  const questions=()=>sent.mock.calls.filter(([,body])=>body.turn.kind==='question');
  const state={folder:'/fixture',purpose:'edit'};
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
  const run=(valid=async()=>true)=>resolveFlowConflicts(flow,Date.now()+5000,BRANCH,valid,true,sync);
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
  const displays=f.sent.mock.calls.map(([,body])=>body.turn).filter(turn=>turn.kind==='display');
  expect(displays.map(turn=>turn.display)).toEqual(['The versions changed. Review the latest differences.']);
  expect(transcript).not.toContain('Choose which versions to keep.');
  expect(transcript).not.toContain(' · 1 conflicting variable');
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
