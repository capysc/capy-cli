import { retrievalFlowDetails } from '../connectors/flowListing';
import { issueResend } from '../connectors/resendIssue';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Plan } from '../connectors/privatePlan';
import { getGlobalCapyDir, readLocalRoot, hasUsableOrgKeys } from '../config/globalConfig';
import { resolveActiveUrl } from '../config/profileConfig';
import { resolveKeepOrigin } from '../config/keepOrigin';
import { ConversationRun, ConversationStop, openConversation, conversationUrl, type EngineDeps } from '../conversation/engine';
import type { Location } from '../connectors/localConnector';
import { presentFlow } from '../connectors/presentFlow';
import { builtinFor, supabase, type Builtin } from '../connectors/builtins';
import { mapVariables } from '../connectors/connectorManifest';
import { confirm, interactiveFlow, retrievalSteps, retrieveWith, type Mode } from '../connectors/retrievalEngine';
import { FlowDeclined, resolveFlowConflicts } from '../connectors/resolveFlowConflicts';
import { isStaleBase, pinnedHashes, readSnapshot } from '../sync/commit';
import { location, same } from './connectorCommand';
import { lookup } from './kbCommand';
import { resolveContext, writeImportedAndSync, type ResolvedContext } from './connectors/shared';
import { classifyPipedWrite, variableExists } from './pipedWrite';
import { realConversationDeps } from './setupConversation';
import { hashValue } from './statusCommand';

const apiUrl = 'https://staging-api.capy.sc';
const refuse = ():never => {throw new Error('DESTINATION_UNAVAILABLE');};
type Flags = Readonly<Record<string,unknown>>;
const fail = (code:string)=>({ok:false,code} as const);
const pin = (ctx:ResolvedContext,name:string)=>ctx.keep.variables[name]?.find(v=>v.branch === ctx.branch);
async function context(binding:Location) {
  const ctx = await resolveContext({apiUrl,devMode:true,json:true,interactive:false,refuse});
  if (!same(binding,{organization:ctx.orgId,owner:ctx.userId,project:ctx.projectId,branch:ctx.branch}) ||
      ctx.keep.project_id !== binding.project || ctx.keep.org_id !== binding.organization ||
      ctx.pm.readActiveBranch() !== binding.branch || ctx.repoLinkWarnings?.length) refuse();
  return ctx;
}

// A saved source constrains discovery even if the original connector is
// missing on this runner. Discovery-only metadata grants no binding.
export function savedSource(initial:ResolvedContext,name:string,builtin:Builtin=supabase) {
  const entry = pin(initial,name)?.connector;
  if (!entry || entry.source === 'discovery') return undefined;
  const field = mapVariables(builtin.manifest,[name])[0].field;
  if (entry.provider !== builtin.manifest.service || entry.source !== field ||
      typeof entry.account_id !== 'string' || !builtin.validSource(entry.account_id)) return refuse();
  return entry.account_id;
}

export class SnapshotChanged extends Error {
  constructor() { super('DESTINATION_UNAVAILABLE'); }
}

// Only a known pre-write mismatch can be retried. Provider reads, key
// issuance and uncertain network failures never enter this loop.
export async function withFreshSnapshot<T>(initial:ResolvedContext,operation:(ctx:ResolvedContext)=>Promise<T>,
  review:()=>Promise<ResolvedContext>):Promise<T> {
  try { return await operation(initial); }
  catch (error) {
    if (!(error instanceof SnapshotChanged) && !isStaleBase(error)) throw error;
    return withFreshSnapshot(await review(),operation,review);
  }
}

export async function checkedSnapshot(initial:ResolvedContext,ctx:ResolvedContext,names:readonly string[]) {
  const seen = await readSnapshot(ctx.serviceClient,ctx.projectId,ctx.branch,ctx.projectKey);
  if (seen.keep && (seen.keep.project_id !== ctx.projectId || seen.keep.org_id !== ctx.orgId)) refuse();
  // A successful import rewrites the folder, including unrelated names.
  // Never discard an edit made elsewhere while the provider was open.
  if (ctx.keep.project_name !== initial.keep.project_name) refuse();
  if (!isDeepStrictEqual(ctx.localPlaintext,initial.localPlaintext) ||
      !isDeepStrictEqual(pinnedHashes(ctx.keep,ctx.branch),pinnedHashes(initial.keep,initial.branch))) {
    throw new SnapshotChanged();
  }
  for (const name of names) {
    const remote = seen.keep?.variables[name]?.find(v=>v.branch === ctx.branch);
    const expected = pin(initial,name);
    if (pin(ctx,name)?.resource_id !== expected?.resource_id || remote?.resource_id !== expected?.resource_id ||
        !isDeepStrictEqual(pin(ctx,name)?.connector,expected?.connector) ||
        !isDeepStrictEqual(remote?.connector,expected?.connector) || remote?.value_hash !== expected?.value_hash ||
        seen.entries[name]?.hash !== expected?.value_hash ||
        (expected && (typeof ctx.localPlaintext[name] !== 'string' || hashValue(ctx.localPlaintext[name]) !== expected.value_hash))) throw new SnapshotChanged();
  }
  return seen;
}

export async function saveRetrieval(initial:ResolvedContext,current:ResolvedContext,names:readonly string[],
  plans:readonly Plan[],values:Readonly<Record<string,string>>,method:'api'|'cli'|'dashboard',valid:()=>Promise<boolean>,builtin:Builtin=supabase) {
  const {manifest}=builtin;
  const expected=mapVariables(manifest,names);
  if (names.length !== plans.length || plans.some((plan,i)=>plan.variable !== names[i] ||
      plan.project !== current.projectId || plan.branch !== current.branch ||
      plan.organization !== current.orgId || plan.owner !== current.userId ||
      plan.service !== manifest.service || !builtin.validSource(plan.source) || plan.source !== plans[0].source ||
      plan.field !== expected[i].field ||
      (savedSource(initial,plan.variable,builtin) ?? plan.source) !== plan.source)) refuse();
  const seen = await checkedSnapshot(initial,current,names);
  const entries = plans.flatMap(({variable,source,field})=>{
    const value = values[variable];
    if (!value) refuse();
    if (classifyPipedWrite(current,variable,value)==='unchanged') return [];
    return [{varName:variable,value,entry:{provider:manifest.service,label:manifest.label,source:field,
      account_id:source,...(method!=='cli'?{mode:method}:{}),created_at:Math.floor(Date.now()/1000),fingerprint:'hidden'}}];
  });
  if (!await valid()) refuse();
  // Pin the server snapshot and omit gate retries. A stale approval must never be replayed.
  await writeImportedAndSync(current,entries,{push:true,seen});
  return entries.map(e=>e.varName);
}

// Wait for the page without spending the interactive lease on an unopened
// link. The read is only a wake-up signal. ConversationRun re-reads and
// authenticates the hello under its lock before any provider operation.
export async function waitForPage(engine:Pick<EngineDeps,'api'|'sleep'|'now'>,id:string,openBy:number):Promise<boolean> {
  const now = engine.now ?? Date.now;
  const remaining = openBy-now();
  if (!Number.isFinite(remaining) || remaining <= 0) return false;
  const page = await engine.api.read(id,0,Math.min(remaining,25000));
  if (page.state !== 'active') return false;
  if (page.records.length) return now() < openBy;
  const pause = Math.min(750,Math.max(0,openBy-now()));
  await (engine.sleep ?? (ms=>new Promise<void>(resolve=>setTimeout(resolve,ms))))(pause);
  return waitForPage(engine,id,openBy);
}

async function execute(mode:Mode,names:readonly string[],flags:Flags) {
  const builtin=builtinFor(flags.from);
  if (!builtin || flags.force || flags.dryRun || flags.push === false || flags.pr || flags.prBase ||
      flags.envPath || (Array.isArray(flags.resolve) && flags.resolve.length > 0) || flags.conflict || (mode === 'edit' && names.length !== 1)) return fail('INVALID_OPTIONS');
  const {service,label}=builtin.manifest;
  const source=flags.issueFor;
  if (source!==undefined && (service!=='resend' || mode!=='add' || typeof source!=='string' ||
    !builtin.validSource(source) || flags.json!==true || process.stdin.isTTY)) return fail('INVALID_OPTIONS');
  mapVariables(builtin.manifest,names);
  if (resolveActiveUrl(true) !== apiUrl || resolveKeepOrigin() !== 'https://staging-keep.capy.sc') return fail('STAGING_REQUIRED');
  const {binding,auth} = await location(apiUrl,true,flags.json === true);
  const localRoot = readLocalRoot(binding.organization,binding.owner);
  if (!localRoot || !hasUsableOrgKeys(binding.organization,binding.owner)) return fail('PAIR_REQUIRED');
  const token = await auth.getValidToken();
  if (!token) return fail('NOT_SIGNED_IN');
  const guide = await lookup(apiUrl,token.access_token,service);
  if (!guide.ok || !await builtin.verifyTemplate(apiUrl,token.access_token,guide.revision)) return fail('TEMPLATE_UNAVAILABLE');
  const base = getGlobalCapyDir();
  const {engine,folder,keepOrigin,identity} = await realConversationDeps({apiUrl,devMode:true,setup:async()=>refuse()});
  const user = await identity();
  if (keepOrigin !== resolveKeepOrigin() || !user || user.userId !== binding.owner || user.orgId !== binding.organization) return fail('SCOPE_CHANGED');
  if (engine.store.list(user.userId).some(s=>s.folder===folder && s.orgId===user.orgId)) return fail('FLOW_PENDING');
  const state = await openConversation(engine,{...user,projectId:binding.project,purpose:mode,folder,
    ...retrievalFlowDetails(mode,label,binding.branch,names,source!==undefined)});
  const stop = await presentFlow(conversationUrl(keepOrigin,state),{json:flags.json===true}).catch(()=>null);
  const opened = stop && await waitForPage(engine,state.id,Date.parse(state.openBy)).catch(()=>false);
  const run = opened ? await ConversationRun.start(engine,state,300).catch(()=>null) : null;
  if (!run || !stop) {
    await stop?.();
    await engine.api.cancel(state.id).catch(()=>undefined);
    engine.store.erase(state.userId,state.id);
    return fail(Date.now() >= Date.parse(state.openBy) ? 'FLOW_EXPIRED' : 'HANDOFF_UNAVAILABLE');
  }
  try {
    const deadline = Math.min(Date.now()+285000,Date.parse(state.endsAt));
    const event = await run.next(Math.min(deadline,Date.parse(state.openBy)));
    if (event.kind !== 'hello') {
      if (event.kind !== 'ended') await run.end('cancelled');
      return fail('FLOW_EXPIRED');
    }
    const inScope = async () => same(binding,(await location(apiUrl,true)).binding);
    const steps=retrievalSteps(label,label+(service==='resend'?' domain':' project'),'Save variables in '+binding.branch);
    const syncResolved = await resolveFlowConflicts(run,deadline,binding.branch,inScope,true,undefined,steps);
    const eligible = async () => {
      const ctx = await context(binding);
      if (mode === 'add' && names.some(name=>variableExists(ctx,name))) throw new Error('VARIABLE_EXISTS');
      if (mode === 'edit' && names.some(name=>!pin(ctx,name)?.value_hash)) throw new Error('VARIABLE_MISSING');
      return ctx;
    };
    const initial = await eligible();
    const projectName = initial.keep.project_name;
    const expectedSource = mode === 'edit' ? savedSource(initial,names[0],builtin) : undefined;
    const match = builtin.find({base,serviceOrigin:apiUrl,localRoot,location:binding},names,expectedSource);
    if (match && match.candidate.plan.templateRevision !== guide.revision) throw new Error('TEMPLATE_CHANGED');
    const temp = mkdtempSync(join(base,service+'-once-'));
    try {
      const valid = async () => await inScope() &&
        (!match || match.store.approved(match.candidate)) && Date.now() < deadline;
      const review = async (beforeIssue:boolean) => {
        await resolveFlowConflicts(run,deadline,binding.branch,valid,true,undefined,[steps[4]]);
        const latest=await eligible();
        if (latest.keep.project_name!==projectName || names.some(name=>
          !isDeepStrictEqual(pin(latest,name)?.connector,pin(initial,name)?.connector) ||
          pin(latest,name)?.resource_id!==pin(initial,name)?.resource_id)) refuse();
        const display=[projectName+' / '+binding.branch,...names.map(name=>{
          const hash=pin(latest,name)?.value_hash;
          return name+' · '+(hash ? '•••'+hash.slice(-4) : 'absent');
        }),beforeIssue ? 'Issue one sending key and add the requested variables.' :
          'Save the previously reviewed '+label+' values once. No further provider request.'].join('\n');
        const goal={...steps[4],status:'started'};
        await run.send('turn',{v:1,turn:{kind:'goal',goal,goals:[goal]}});
        if (!await confirm(interactiveFlow(run),deadline,'save','The destination changed. Approve the updated save?',
          display,beforeIssue ? 'Issue and add once' : mode==='edit' ? 'Replace once' : 'Add once',
          [binding,names.map(name=>pin(latest,name)?.value_hash)])) throw new FlowDeclined();
        if (!await valid()) refuse();
        return latest;
      };
      const provider=typeof source==='string' ? issueResend({binding,names,source},undefined,async()=>{
        await withFreshSnapshot(initial,async expected=>checkedSnapshot(expected,await context(binding),names),()=>review(true));
        if (!await valid()) refuse();
      }) : builtin.provider(temp,match,valid);
      const result = await retrieveWith(provider,run,{
        binding,mode,names,expectedSource,projectName,revision:guide.revision,existing:match?.candidate,valid,syncResolved,
        save:(plans,values,method)=>withFreshSnapshot(initial,async expected=>
          saveRetrieval(expected,await context(binding),names,plans,values,method,valid,builtin),()=>review(false)),
      },deadline);
      return await finishRetrieval(run,result,{service,mode,projectName,binding,existing:!!match});
    } finally { rmSync(temp,{recursive:true,force:true}); }
  } catch (error) {
    return await failRetrieval(run,error);
  } finally {
    try { await run.release(); } finally { await stop(); }
  }
}

// Keep the Workbench and the real command on the same outcome and summary paths.
export async function finishRetrieval(run:Pick<ConversationRun,'end'>,result:Awaited<ReturnType<typeof retrieveWith>>,
  {service,mode,projectName,binding,existing}:Readonly<{service:string;mode:Mode;projectName:string;binding:Location;existing:boolean}>) {
  if (result.code === 'DECLINED') {
    await run.end('cancelled');
    return fail(result.code);
  }
  const {saved,method} = result;
  const ended = await result.finish().then(()=>run.end('succeeded',{saved,provider:service,mode,method,
    project:{name:projectName},branch:{name:binding.branch}})).catch(()=>false);
  return {ok:true,code:saved.length ? 'SAVED':'UNCHANGED',saved,ended,method,selection:existing ? 'existing':'created',mode};
}

export async function failRetrieval(run:Pick<ConversationRun,'end'>,error:unknown) {
  if (error instanceof FlowDeclined) {
    await run.end('cancelled');
    return fail('DECLINED');
  }
  if (error instanceof ConversationStop) {
    if (error.code === 'CONVERSATION_EXPIRED') {
      if (!error.erased) await run.end('cancelled',undefined,error.code).catch(()=>false);
      return fail('FLOW_EXPIRED');
    }
    if (error.erased) return fail(error.code === 'CONVERSATION_ENDED' ? 'FLOW_ENDED' : 'RETRIEVAL_FAILED');
  }
  const result = failure(error);
  await run.end('failed',undefined,result.code).catch(()=>false);
  return result;
}

function failure(err:unknown) {
  const codes = ['VARIABLE_EXISTS','VARIABLE_MISSING','TEMPLATE_CHANGED','RESEND_DOMAIN_REQUIRED','RESEND_DNS_PENDING','RESEND_KEY_REQUIRED',
    'RESEND_RECONCILE_KEYS','SCOPE_CHANGED','DASHBOARD_INPUT_INVALID','SUPABASE_READ_FAILED','SUPABASE_LOGIN_FAILED','INVALID_VARIABLES',
    'DESTINATION_UNAVAILABLE','PROJECT_REQUIRED','NOT_SIGNED_IN','SECRETS_STALE_BASE'];
  return fail(err instanceof Error && codes.includes(err.message) ? err.message : 'RETRIEVAL_FAILED');
}
export async function retrieveCommand(mode:Mode,names:readonly string[],flags:Flags) {
  const result = await execute(mode,names,flags).catch(failure);
  console.log(JSON.stringify(result));
  if (!result.ok) process.exit(1);
}
