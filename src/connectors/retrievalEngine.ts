import { createHash } from 'node:crypto';
import { ConversationStop, type ConversationRun } from '../conversation/engine';
import { digest, mapVariables, parseManifest, readMapped, type Manifest, type Mapping } from './connectorManifest';
import { generate, type Plan, type Review } from './privatePlan';
export type Location = Pick<Plan, 'organization' | 'owner' | 'project' | 'branch'>;

export type Mode = 'add'|'edit';
type Flow = Pick<ConversationRun,'state'|'send'|'nextNumber'|'next'|'update'>;

export type Provider = Readonly<{
  manifest:Manifest;
  sourceLabel?:string; dashboardNotice?:string;
  validSource:(ref:string)=>boolean;
  supports:(plan:Plan)=>boolean;
  connect:(context:Readonly<{
    run:Flow; deadline:number; fields:readonly Mapping[]; expected?:string; check:()=>Promise<void>; discover:()=>Promise<void>;
  }>)=>Promise<Readonly<{
    source:string; method:'api'|'cli'|'dashboard';
    read:(fields:readonly Mapping[])=>Promise<Readonly<Record<string,string>>>;
  }>|'cancelled-discovery'|null>;
}>;

export const syncGoal = {id:'sync',name:'Resolve conflicting variables'} as const;
export function retrievalSteps({label}:Pick<Manifest,'service'|'label'>,sourceLabel:string,save:string,existing?:boolean) {
  return [
    {id:'find',name:existing===undefined ? 'Choose a '+label+' connector' :
      existing ? 'Verify the selected '+label+' connector' : 'Set up a '+label+' connector'},
    {id:'connector',name:'Access '+label},
    {id:'discover',name:'Choose a '+sourceLabel},
    {id:'refine',name:'Review variable mappings'},
    {id:'save',name:save},
  ] as const;
}

export type Request = Readonly<{
  syncResolved?:boolean;
  valid:()=>Promise<boolean>;
  binding:Location; projectName:string; revision:string; mode:Mode; names:readonly string[];
  existing?:Review;
  expectedSource?:string;
  save:(plans:readonly Plan[], values:Readonly<Record<string,string>>,method:'api'|'cli'|'dashboard')=>Promise<readonly string[]>;
}>;

// Encrypted per-question facts for Keep. No values, credentials or local paths.
// The fallback transcript and the actual approval are identical on every client.
type ConnectorFacts = Readonly<{
  service:string; project:string; organization:string; branch:string;
  definition?:Readonly<{id:string;version:number}>;
  existing?:Readonly<{id:string;version:number;variable:string}>; source?:string;
  review?:Readonly<{sourceLabel?:string;method:'cli'|'api'|'dashboard'; issue:boolean; fields:readonly (Mapping & Readonly<{ publicInput?:string }>)[]}>;
}>;
// Scoped effects use the same checked facts as legacy prompts. Each caller
// must name its exact effect. Access, sync and other decisions remain human.
type ConfirmationStep = string | Readonly<{ goal: 'refine'; action: 'issue' | 'write' }>;
export async function confirm(run:Flow, deadline:number, step:ConfirmationStep, question:string, display:string, approve:string, scope:unknown, connector?:ConnectorFacts,
  prefix?:'access-retry', expectedEffect?: 'use' | 'mapping' | 'issue' | 'save') {
  const effect = run.state.writeRequest && expectedEffect ? { effect: expectedEffect } : {};
  const goal = typeof step === 'string' ? step : step.goal;
  const n = run.nextNumber;
  const id = (prefix ?? goal)+'-'+n;
  const fingerprint = createHash('sha256').update(JSON.stringify(connector ? [id,scope,display,connector] : [id,scope,display])).digest('hex');
  const pending = {id,n,goal,fingerprint,kind:'confirm',fields:[],...effect} as const;
  const elicitation = {kind:'confirm',question,display,approve,decline:'Cancel'};
  const protectedWrite = !!connector?.review || step === 'save' || step === 'sync' ||
    (typeof step !== 'string' && step.action === 'write');
  const fresh = protectedWrite && (run.state.purpose === 'add' || run.state.purpose === 'edit');
  await run.send('turn',{v:1,...effect,turn:{kind:'question',id,goal,secret:false,elicitation,
    ...(typeof step !== 'string' && step.action === 'issue' ? {action:'issue'} : {}),
    ...(fresh ? {fresh:true} : {}),...(connector ? {connector} : {})}},s=>({...s,pending}));
  const event = await run.next(deadline);
  if (event.kind !== 'answer' || event.secret || event.question.fingerprint !== fingerprint || event.answer.turn !== id || Date.now() >= deadline) return false;
  run.update(s=>({...s,pending:null}));
  if (effect.effect) return 'effect' in event.answer && event.answer.effect === effect.effect;
  return 'yes' in event.answer && event.answer.yes === true;
}

// A timed-out question conveys no decision. Keep this distinction through
// every prompt, including provider sign-in and dashboard fallback.
export function interactiveFlow(run:Flow):Flow {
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

export async function retrieveWith(provider:Provider,conversation:Flow, req:Request, deadline:number) {
  const run = interactiveFlow(conversation);
  const {binding,existing,mode,revision,names} = req;
  const manifest=parseManifest(provider.manifest);
  const {label,service}=manifest;
  const sourceLabel=label+' '+(provider.sourceLabel ?? 'project');
  const fields=mapVariables(manifest,names);
  const implementation=digest(manifest);
  const check = async () => {
    if (run.state.userId !== binding.owner || run.state.orgId !== binding.organization ||
      run.state.projectId !== binding.project || run.state.purpose !== mode || run.state.pending ||
      !Number.isFinite(deadline) || Date.now() >= deadline || !await req.valid()) throw new Error('SCOPE_CHANGED');
  };
  await check();
  const original = existing?.plan;
  const expected = req.expectedSource ?? original?.source;
  if (expected !== undefined && (!provider.validSource(expected) || (original && original.source !== expected))) {
    throw new Error('SCOPE_CHANGED');
  }
  if (original && (original.service !== service || !provider.supports(original) ||
    original.templateRevision !== revision || original.owner !== binding.owner || original.organization !== binding.organization ||
    original.project !== binding.project || original.branch !== binding.branch || original.constraints.testOnly)) throw new Error('SCOPE_CHANGED');
  const verb = mode === 'add' ? 'Add' : 'Replace';
  const target = req.projectName+' / '+binding.branch;
  const steps = retrievalSteps(manifest,sourceLabel,verb+' '+names.length+' variable'+(names.length === 1 ? '' : 's')+' in '+target,!!original);
  const progress = async (index:number,status:'started'|'succeeded'|'cancelled') => {
    const goals = steps.map((step,i)=>({...step,status:i < index ? 'succeeded' as const : i === index ? status : 'pending' as const}));
    await run.send('turn',{v:1,turn:{kind:'goal',goal:goals[index],
      goals:req.syncResolved ? [{...syncGoal,status:'succeeded'},...goals] : goals}});
  };
  const cancel = async (index:number) => {
    await progress(index,'cancelled');
    return {code:'DECLINED',saved:[]} as const;
  };
  await progress(0,'started');
  const description = original
    ? ['Selected '+original.id+' (version '+original.version+')',sourceLabel+' '+original.source,'Current mapping '+original.variable]
    : [expected && provider.sourceLabel ? 'Use the saved source for this variable. Confirm access again.' : 'No matching approved connector was found for this branch.',
      ...(expected ? ['Existing '+sourceLabel+' '+expected] : []),
      'Create a connector for '+label+'.'];
  const facts = {service,project:binding.project,organization:binding.organization,branch:binding.branch};
  const destination = [target,'Capy project '+binding.project,'Organization '+binding.organization];
  if (!await confirm(run,deadline,'find',original ? 'Is this the right connector?' : 'Create a connector?',
    [...description,...destination,'You will review the write separately.'].join('\n'),original ? 'Use this connector' : 'Create a connector',
    [binding,revision,implementation,existing?.hash],{
      ...facts,...(expected ? {source:expected} : {}),
      ...(original ? {existing:{id:original.id,version:original.version,variable:original.variable}} : {}),
    })) return cancel(0);
  await check();
  await progress(1,'started');
  const selection=await provider.connect({run,deadline,fields,expected,check,discover:()=>progress(2,'started')});
  if (!selection) return cancel(1);
  if (selection==='cancelled-discovery') return cancel(2);
  const {source,method}=selection;
  if (!source) return cancel(2);
  if (!provider.validSource(source) || (expected!==undefined && expected!==source)) throw new Error('SCOPE_CHANGED');
  await check();
  const plans = fields.map(field=>generate({...binding,...field,id:original?.id ?? service,version:original?.version ?? 1,service,
    templateRevision:revision,source,constraints:original?.constraints ?? {},preferences:original?.preferences ?? {}}));
  await progress(3,'started');
  const review = [sourceLabel+' '+source,...destination,
    ...(method!=='dashboard' ? [] : [provider.dashboardNotice ?? 'Dashboard entry. You are confirming this source. Keep cannot independently check the project of a pasted key.']),
    ...plans.map(p=>manifest.outputs.find(o=>o.field===p.field)!.label+' → '+p.variable)];
  if (!await confirm(run,deadline,'refine',verb+' these variables in Capy?',review.join('\n'),verb,
    [mode,method,plans,implementation,existing?.hash], {...facts,source,review:{method,issue:false,fields}})) return cancel(3);
  await progress(4,'started');
  await check();
  const values=await readMapped(manifest,fields,selection.read);
  await check();
  const saved = await req.save(plans,values,method);
  return {code:'SAVED',saved,method,finish:async()=>{
    await progress(4,'succeeded');
    const display = [target,...names.map(name=>name+(saved.includes(name) ? ' — saved' : ' — unchanged'))].join('\n');
    await run.send('turn',{v:1,turn:{kind:'display',id:'saved-'+run.nextNumber,display}});
  }} as const;
}
