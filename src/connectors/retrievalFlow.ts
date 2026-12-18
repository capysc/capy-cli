import { createHash } from 'node:crypto';
import { ConversationStop, type ConversationRun } from '../conversation/engine';
import { chooseAccess, dashboardKey, dashboardSource, recoverSource, type Access } from './supabaseAccess';
import { chooseProject } from './selectSupabase';
import type { supabaseTool } from './supabaseTool';
import { generate, type Plan, type Review } from './privatePlan';
import type { Location } from './localConnector';

export type Mode = 'add'|'edit';
type Flow = Pick<ConversationRun,'state'|'send'|'nextNumber'|'next'|'update'>;
type Mapping = Readonly<{variable:string; field:'url'|'publishable'}>;
export function mappings(names:readonly string[]):readonly Mapping[] {
  if (!names.length || names.length > 12 || new Set(names).size !== names.length) throw new Error('INVALID_VARIABLES');
  return names.map(variable => {
    if (variable.length > 128 || !/^(?:[A-Z][A-Z0-9_]*_)?SUPABASE_(URL|PUBLISHABLE_KEY)$/.test(variable)) {
      throw new Error('INVALID_VARIABLES');
    }
    return {variable,field:variable.endsWith('_URL') ? 'url' : 'publishable'};
  });
}

type Request = Access & Readonly<{
  binding:Location; projectName:string; revision:string; mode:Mode; names:readonly string[];
  existing?:Review;
  expectedSource?:string;
  tool:()=>ReturnType<typeof supabaseTool>;
  retryTool:()=>ReturnType<typeof supabaseTool>;
  save:(plans:readonly Plan[], values:Readonly<Record<string,string>>,method:'cli'|'dashboard')=>Promise<readonly string[]>;
}>;

async function confirm(run:Flow, deadline:number, goal:string, question:string, display:string, approve:string, scope:unknown) {
  const n = run.nextNumber;
  const id = goal+'-'+n;
  const fingerprint = createHash('sha256').update(JSON.stringify([id,scope,display])).digest('hex');
  const pending = {id,n,goal,fingerprint,kind:'confirm',fields:[]} as const;
  const elicitation = {kind:'confirm',question,display,approve,decline:'Cancel'};
  await run.send('turn',{v:1,turn:{kind:'question',id,goal,secret:false,elicitation,
    ...(goal==='refine' && run.state.purpose==='edit' ? {fresh:true} : {})}},s=>({...s,pending}));
  const event = await run.next(deadline);
  if (event.kind !== 'answer' || event.question.fingerprint !== fingerprint || event.answer.turn !== id || Date.now() >= deadline) return false;
  run.update(s=>({...s,pending:null}));
  return 'yes' in event.answer && event.answer.yes === true;
}

// A timed-out question conveys no decision. Keep this distinction through
// every prompt, including provider sign-in and dashboard fallback.
function interactiveFlow(run:Flow):Flow {
  return {
    get state() { return run.state; },
    get nextNumber() { return run.nextNumber; },
    send:(...args)=>run.send(...args),
    update:change=>run.update(change),
    next:async deadline=>{
      const event = await run.next(deadline);
      if (event.kind === 'ended') {
        throw new ConversationStop(event.outcome === 'expired' ? 'CONVERSATION_EXPIRED' : 'CONVERSATION_ENDED',true);
      }
      if (event.kind === 'timeout' || Date.now() >= deadline) throw new ConversationStop('CONVERSATION_EXPIRED',false);
      return event;
    },
  };
}

export async function retrieve(conversation:Flow, req:Request, deadline:number) {
  const run = interactiveFlow(conversation);
  const {binding,existing,mode,revision,names} = req;
  const fields = mappings(names);
  const check = async () => {
    if (run.state.userId !== binding.owner || run.state.orgId !== binding.organization ||
      run.state.projectId !== binding.project || run.state.purpose !== mode || run.state.pending ||
      !Number.isFinite(deadline) || Date.now() >= deadline || !await req.valid()) throw new Error('SCOPE_CHANGED');
  };
  await check();
  const original = existing?.plan;
  const expected = req.expectedSource ?? original?.source;
  if (expected !== undefined && (!/^[a-z0-9]{20}$/.test(expected) || (original && original.source !== expected))) {
    throw new Error('SCOPE_CHANGED');
  }
  if (original && (original.service !== 'supabase' || original.field !== 'publishable' ||
    original.templateRevision !== revision || original.owner !== binding.owner || original.organization !== binding.organization ||
    original.project !== binding.project || original.branch !== binding.branch || original.constraints.testOnly)) throw new Error('SCOPE_CHANGED');
  const verb = mode === 'add' ? 'Add' : 'Replace';
  const target = req.projectName+' / '+binding.branch;
  const steps = [
    {id:'find',name:original ? 'Verify the selected Supabase connector' : 'Set up a Supabase connector'},
    {id:'connector',name:'Choose how to access Supabase'},
    {id:'discover',name:'Choose a Supabase project'},
    {id:'refine',name:'Review variable mappings'},
    {id:'save',name:verb+' '+names.length+' variable'+(names.length === 1 ? '' : 's')+' in '+target},
  ];
  const progress = async (index:number,status:'started'|'succeeded'|'cancelled') => {
    const goals = steps.map((step,i)=>({...step,status:i < index ? 'succeeded' as const : i === index ? status : 'pending' as const}));
    await run.send('turn',{v:1,turn:{kind:'goal',goal:goals[index],goals}});
  };
  const cancel = async (index:number) => {
    await progress(index,'cancelled');
    return {code:'DECLINED',saved:[]} as const;
  };
  await progress(0,'started');
  const description = original
    ? ['Selected '+original.id+' (version '+original.version+')','Supabase project '+original.source,'Current mapping '+original.variable]
    : ['No matching approved connector was found for this branch.',
      ...(expected ? ['Existing Supabase project '+expected] : []),
      'Create a one-time connector from the built-in Supabase template.'];
  const destination = [target,'Capy project '+binding.project,'Organization '+binding.organization];
  if (!await confirm(run,deadline,'find',original ? 'Is this the right connector?' : 'Create a connector for this run?',
    [...description,...destination,'You will review the write separately.'].join('\n'),original ? 'Use this connector' : 'Create for this run',
    [binding,revision,existing?.hash])) return cancel(0);
  await check();
  await progress(1,'started');
  const access = await chooseAccess(run,deadline,req);
  if (!access) return cancel(1);
  await check();
  // Retry in a separate provider home. Never switch the approved source or
  // read with a different session from the one that listed the project.
  type Tool = ReturnType<typeof supabaseTool>;
  type Selection = Readonly<{tool:Tool|null; source:string|null}>;
  const select = async (tool:Tool|null,retried:boolean):Promise<Selection|null> => {
    if (!tool) {
      await progress(2,'started');
      return {tool,source:await dashboardSource(run,deadline,expected)};
    }
    const available = tool.projects();
    if (available === null && !await tool.authenticate(run,deadline)) throw new Error('SUPABASE_LOGIN_FAILED');
    await check();
    const projects = available ?? tool.projects();
    const eligible = projects?.filter(p=>!expected || p.ref === expected);
    if (!eligible?.length) {
      await check();
      const next = await recoverSource(run,deadline,expected,!!projects?.length,retried);
      if (!next) return null;
      await check();
      return select(next === 'retry' ? req.retryTool() : null,true);
    }
    await progress(2,'started');
    return {tool,source:await chooseProject(run,eligible,deadline,'discover')};
  };
  const selection = await select(access === 'cli' ? req.tool() : null,false);
  if (!selection) return cancel(1);
  const {tool,source} = selection;
  const method = tool ? 'cli' : 'dashboard';
  if (!source) return cancel(2);
  await check();
  const plans = fields.map(field=>generate({...binding,...field,id:original?.id ?? 'supabase',version:1,service:'supabase',
    templateRevision:revision,source,constraints:original?.constraints ?? {},preferences:original?.preferences ?? {}}));
  await progress(3,'started');
  const review = ['Supabase project '+source,...destination,
    ...(tool ? [] : ['Dashboard entry. You are confirming this source. Keep cannot independently check the project of a pasted key.']),
    ...plans.map(p=>(p.field === 'url' ? 'Project URL' : 'Existing publishable key')+' → '+p.variable),
    mode === 'edit' ? 'Replace only the listed variables once.' : 'Create only missing variables once.',
    'No key rotation or deployment. The connector’s ongoing permissions stay the same.'];
  if (!await confirm(run,deadline,'refine',verb+' these variables in Capy?',review.join('\n'),verb+' once',[mode,method,plans,existing?.hash])) return cancel(3);
  await progress(4,'started');
  await check();
  const requested = fields.find(f=>f.field === 'publishable');
  const key = !requested ? undefined : tool ? await tool.read(source,'publishable') :
    await dashboardKey(run,deadline,source,requested.variable);
  if (key && key.kind !== 'value') throw new Error('SUPABASE_READ_FAILED');
  const values = Object.fromEntries(plans.map(p=>{
    if (p.field === 'url') return [p.variable,'https://'+source+'.supabase.co'] as const;
    if (!key) throw new Error('SUPABASE_READ_FAILED');
    return [p.variable,key.value] as const;
  }));
  await check();
  const saved = await req.save(plans,values,method);
  return {code:'SAVED',saved,method,finish:async()=>{
    await progress(4,'succeeded');
    const display = [target,...names.map(name=>name+(saved.includes(name) ? ' — saved' : ' — unchanged'))].join('\n');
    await run.send('turn',{v:1,turn:{kind:'display',id:'saved-'+run.nextNumber,display}});
  }} as const;
}
