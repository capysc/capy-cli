import { CredentialStorageFailure, DiscoveryFailure, discoveryCode } from '../portable/discoveryFailure';
import { ProviderFailure } from '../portable/providerFailure';
import { isDeepStrictEqual } from 'node:util';
import type { Plan } from '../connectors/privatePlan';
import { ConversationStop, type ConversationRun, type EngineDeps } from '../conversation/engine';
import { mapVariables } from '../connectors/connectorManifest';
import type { Location, Mode, Provider, retrieveWith } from '../connectors/retrievalEngine';
import { FlowDeclined } from '../connectors/resolveFlowConflicts';
import { isStaleBase, pinnedHashes, readSnapshot } from '../sync/commit';
import { writeImportedAndSync, type ResolvedContext } from './connectors/shared';
import { classifyPipedWrite } from './pipedWrite';
import { hashValue } from './statusCommand';

type Source = Pick<Provider, 'manifest' | 'validSource'>;
const refuse = ():never => {throw new Error('DESTINATION_UNAVAILABLE');};
const fail = (code:string)=>({ok:false,code} as const);
const pin = (ctx:ResolvedContext,name:string)=>ctx.keep.variables[name]?.find(v=>v.branch === ctx.branch);
// A saved source constrains discovery even if the original connector is
// missing on this runner. Discovery-only metadata grants no binding.
export function savedSource(initial:ResolvedContext,name:string,provider:Source) {
  const entry = pin(initial,name)?.connector;
  if (!entry || entry.source === 'discovery') return undefined;
  const field = mapVariables(provider.manifest,[name])[0].field;
  if (entry.provider !== provider.manifest.service || entry.source !== field ||
      typeof entry.account_id !== 'string' || !provider.validSource(entry.account_id)) return refuse();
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
  plans:readonly Plan[],values:Readonly<Record<string,string>>,method:'api'|'cli'|'dashboard',valid:()=>Promise<boolean>,provider:Source) {
  const {manifest}=provider;
  const expected=mapVariables(manifest,names);
  if (names.length !== plans.length || plans.some((plan,i)=>plan.variable !== names[i] ||
      plan.project !== current.projectId || plan.branch !== current.branch ||
      plan.organization !== current.orgId || plan.owner !== current.userId ||
      plan.service !== manifest.service || !provider.validSource(plan.source) || plan.source !== plans[0].source ||
      plan.field !== expected[i].field ||
      (savedSource(initial,plan.variable,provider) ?? plan.source) !== plan.source)) refuse();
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

export async function finishRetrieval(run:Pick<ConversationRun,'end'>,result:Awaited<ReturnType<typeof retrieveWith>>,
  {service,mode,projectName,binding}:Readonly<{service:string;mode:Mode;projectName:string;binding:Location}>) {
  if (result.code === 'DECLINED') {
    await run.end('cancelled');
    return fail(result.code);
  }
  const {saved,method} = result;
  const ended = await result.finish().then(()=>run.end('succeeded',{saved,provider:service,mode,method,
    project:{name:projectName},branch:{name:binding.branch}})).catch(()=>false);
  return {ok:true,code:saved.length ? 'SAVED':'UNCHANGED',saved,ended,method,mode};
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
  if (err instanceof CredentialStorageFailure) return fail(err.code);
  if (err instanceof DiscoveryFailure) return fail(discoveryCode(err.code) ?? 'RETRIEVAL_FAILED');
  if (err instanceof ProviderFailure && err.stage === 'discover' && err.reason === 'source')
    return fail('SOURCE_UNAVAILABLE');
  const codes = ['SECRET_VALUE_MOVED','VALUE_UNAVAILABLE','VARIABLE_EXISTS','VARIABLE_MISSING','TEMPLATE_CHANGED','SCOPE_CHANGED','DASHBOARD_INPUT_INVALID','INVALID_VARIABLES',
    'DESTINATION_UNAVAILABLE','PROJECT_REQUIRED','NOT_SIGNED_IN','SECRETS_STALE_BASE'];
  return fail(err instanceof Error && codes.includes(err.message) ? err.message : 'RETRIEVAL_FAILED');
}
