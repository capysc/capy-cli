import { ConversationStop, type ConversationRun } from '../conversation/engine';
import { isTargetConflict, type RawConflictFlags, type Resolution, type SourceConflict } from '../sync/conflicts';
import { openedForWrite } from '../portable/writeRequest';
import { syncFolder } from '../sync/gate';
import { ask } from './dashboardInput';
import { confirm, interactiveFlow, syncGoal } from './retrievalEngine';

type Flow = Pick<ConversationRun,'state'|'send'|'next'|'nextNumber'|'update'>;
type Check = () => Promise<boolean>;
export class FlowDeclined extends Error {}
const sources = ['remote','pinned','local'] as const;
const labels = {remote:'Capy',pinned:'Pinned',local:'Local',delete:'Delete'} as const;
const mark = (hash?:string|null) => hash ? '•••'+hash.slice(-4) : '—';
const available = (row:SourceConflict):readonly Resolution[] =>
  row.choices ?? [...sources.filter(source=>row[source]),'delete'];
type Comparison = Omit<SourceConflict,'choices'> & Readonly<{choices:readonly Resolution[]}>;
const describe = (row:Comparison,choice:Resolution) =>
  choice==='delete' ? 'Delete from both' : row[choice] ? labels[choice]+' '+mark(row[choice])
    : choice==='remote' ? 'Remove from this folder' : 'Remove from Capy';

async function choose(run:Flow,deadline:number,rows:readonly Comparison[],offset:number,total:number) {
  // One immutable comparison per group. Keep receives only display masks. The
  // original CLI gate still checks every answer and the exact revision.
  const masked = (hash?:string|null) => hash ? mark(hash) : null;
  const table = { batch: run.nextNumber, projectName: rows[0].project, branch: rows[0].branch,
    rows: rows.map(row=>({variable:row.name,type:row.type,pinned:masked(row.pinned),
      local:masked(row.local),remote:masked(row.remote),choices:row.choices})) };
  const select = async (question:string,options:readonly Readonly<{value:string;label:string}>[], index:number|null=null) => {
    const pattern=run.state.writeRequest ? '^(local|remote|pinned|individual|cancel)$'
      : '^(local|remote|pinned|delete|individual|cancel)$';
    const choice=await ask(run,deadline,syncGoal.id,question,'resolution',pattern,
      [...options,{value:'cancel',label:'Cancel retrieval'}],{...table,index});
    if (!choice || choice==='cancel') throw new FlowDeclined();
    return choice;
  };
  // Never offer a bulk choice that would remove a variable.
  const common=sources.filter(source=>rows.every(row=>row[source] && row.choices.includes(source)));
  const summary=rows.map(row=>row.name+' · '+sources.map(s=>labels[s]+' '+mark(row[s])).join(' · ')).join('\n');
  const group=rows.length>1 && common.length && summary.length<860
    ? await select('Which versions should both this folder and Capy use?\n'+summary,
        [...common.map(value=>({value,label:'Use '+labels[value]+' for these '+rows.length+' variables'})),
          {value:'individual',label:'Resolve individually'}]) : 'individual';
  const collect=async (index:number):Promise<readonly Resolution[]>=>{
    if (index===rows.length) return [];
    const row=rows[index];
    const {choices}=row;
    const answer=group==='individual' ? await select('Variable '+(offset+index+1)+' of '+total+' · '+row.name+
      '\nWhich version should both this folder and Capy use?',choices.map(value=>({value,label:describe(row,value)})),index) : group;
    const choice=choices.find(c=>c===answer);
    if (!choice) throw new FlowDeclined();
    return [choice,...await collect(index+1)];
  };
  return collect(0);
}

// Keep decisions in memory. Only the CLI's normal conflict gate can consume
// them, atomically bound to the exact folder, branch and compared versions.
export async function resolveFlowConflicts(conversation:Flow,deadline:number,branch:string,valid:Check,
  devMode=true,sync:typeof syncFolder=syncFolder,upcoming:readonly Readonly<{id:string;name:string}>[]=[],
  completed:readonly Readonly<{id:string;name:string;status:'succeeded'}>[]=[]) {
  const run=interactiveFlow(conversation);
  const request=run.state.writeRequest;
  const progress=async (status:'started'|'succeeded'|'cancelled')=>{
    if (request) return; // The choice stays on the active plan row.
    const goal={...syncGoal,status};
    await run.send('turn',{v:1,turn:{kind:'goal',goal,
      goals:[...completed,goal,...upcoming.map(step=>({...step,status:'pending'}))]}});
  };
  const check=async ()=>{
    const state=run.state;
    if (state.pending || (request && (!openedForWrite(state) || state.purpose!==request.action ||
      state.projectId!==request.project || state.orgId!==request.organization || branch!==request.branch)) ||
      !await valid()) throw new Error('SCOPE_CHANGED');
    if (!Number.isFinite(deadline) || Date.now()>=deadline) throw new ConversationStop('CONVERSATION_EXPIRED',false);
  };
  const review=async (rows:readonly Comparison[],id:string,offset=0):Promise<readonly string[]>=>{
    const group=rows.slice(offset,offset+8);
    if (!group.length) return [];
    const choices=await choose(run,deadline,group,offset,rows.length);
    if (!request) {
      const more=offset+group.length<rows.length;
      const display=[group[0].project+' / '+branch,...group.map((row,i)=>row.name+' → '+describe(row,choices[i])),
        'This sync updates your folder and Capy before the connector continues.',
        ...(more ? ['Nothing is applied until you confirm the last group.'] : [])].join('\n');
      if (!await confirm(run,deadline,syncGoal.id,more ? 'Review these choices?' : 'Apply all sync choices?',display,
        more ? 'Next group' : 'Apply and continue',[id,offset,choices])) throw new FlowDeclined();
    }
    return [...group.map((row,i)=>row.name+'='+choices[i]),...await review(rows,id,offset+group.length)];
  };
  const attempt=async (started:boolean,conflictFlags?:RawConflictFlags,notice?:string):Promise<boolean>=>{
    await check();
    const result=await sync(run.state.folder,{devMode,json:true,nonTty:true,conflictFlags});
    if (result.ok) {
      if (started) await progress('succeeded');
      return started;
    }
    if (result.code==='SECRETS_RESOLVE_INVALID' && conflictFlags) {
      return attempt(true,undefined,'A chosen version is unavailable. Choose another version.');
    }
    // Scoped decisions expire with their comparison. Re-read once without
    // answers on an empty or stale comparison, then stop if still unstable.
    if (request && (result.code==='SECRETS_STALE_BASE' || result.conflict?.conflicts.length===0)) {
      if (notice) throw new Error(result.code);
      return attempt(true,undefined,'The versions changed. Review the latest differences.');
    }
    if (result.code==='SECRETS_STALE_BASE') {
      if (!started) await progress('started');
      if (notice && !await confirm(run,deadline,syncGoal.id,'Check for new changes?',
        'This branch changed again. Recheck it before continuing.','Check again',[branch])) throw new FlowDeclined();
      return attempt(true,undefined,'The versions changed. Review the latest differences.');
    }
    if (!result.conflict) throw new Error(result.code);
    const {conflicts,conflict_id}=result.conflict;
    const rows=conflicts.map((row):Comparison=>{
      if (isTargetConflict(row) || row.branch!==branch) throw new Error('SCOPE_CHANGED');
      const permitted=available(row);
      if (!request) return {...row,choices:permitted};
      // Choosing an absent side also deletes a value. Limit both Keep's
      // masked comparison and accepted answers to versions that exist.
      const choices=permitted.filter(c=>c!=='delete' && !!row[c]);
      if (!choices.length || !request.fields.some(f=>f.variable===row.name)) throw new Error('SCOPE_CHANGED');
      return {...row,choices};
    });
    // The project column is a display name. The gate binds its folder IDs
    // and compared versions to conflict_id, while valid() checks the pairing.
    if (request && (new Set(rows.map(r=>r.name)).size!==rows.length ||
        rows.some(r=>r.project!==rows[0].project))) throw new Error('SCOPE_CHANGED');
    if (!rows.length) {
      if (!started) await progress('started');
      if (!await confirm(run,deadline,syncGoal.id,'Recheck this branch?',
        'The previous differences are out of date.','Check again',[branch])) throw new FlowDeclined();
      return attempt(true);
    }
    if (!started) await progress('started');
    const message=notice ?? (started ? 'The versions changed. Review the latest differences.' : 'Choose which versions to keep.');
    await run.send('turn',{v:1,turn:{kind:'display',id:'sync-'+run.nextNumber,
      display:rows[0].project+' / '+branch+' · '+rows.length+' conflicting variable'+(rows.length===1?'':'s')+'\n'+message}});
    const resolve=await review(rows,conflict_id);
    return attempt(true,{resolve,conflict:conflict_id});
  };
  try { return await attempt(false); }
  catch (error) {
    if (error instanceof FlowDeclined) await progress('cancelled');
    throw error;
  }
}
