import { registerFactory, runOffline } from './connectorFactoryCommand';
import type { Command } from 'commander';
import { startAgentSignInInstead } from '../auth/agentSignIn';
import { ERROR_CODES } from '../types/index';
import { AuthService } from '../auth/authService';
import { resolveActiveUrl } from '../config/profileConfig';
import { resolveKeepOrigin } from '../config/keepOrigin';
import { getGlobalCapyDir, hasUsableOrgKeys, readLocalRoot } from '../config/globalConfig';
import { ProjectManager } from '../core/projectManager';
import { syncFolder } from '../sync/gate';
import { isStaleBase, readSnapshot } from '../sync/commit';
import { confirm, interactiveFlow } from '../connectors/retrievalEngine';
import { FlowDeclined, resolveFlowConflicts } from '../connectors/resolveFlowConflicts';
import type { ConversationRun } from '../conversation/engine';
import { presentFlow } from '../connectors/presentFlow';
import { execute, type Intent, type PrivateRuntime, type Review } from '../connectors/privatePlan';
import { localConnector, type Location } from '../connectors/localConnector';
import { interactiveStep } from '../connectors/interactiveStep';
import { realConversationDeps } from './setupConversation';
import { resolveContext, writeAndSync } from './connectors/shared';
import { classifyPipedWrite, variableExists } from './pipedWrite';
import { pairedOrigins, verifyTemplate } from './kbCommand';

type Options = Readonly<{
  project?:string; branch?:string; organization?:string; id?:string; revision?:string; source?:string; field?:string; variable?:string;
  testOnly?:string|true; preferCli?:string; json?:boolean; tailscale?:boolean;
}>;
type Action = 'draft'|'check'|'propose'|'run'|'disconnect';
const failure = (code:string) => ({ok:false,code});
const refuse = ():never => { throw new Error('TRANSFER_REFUSED'); };
function bool(input:string|true) {
  if (input === 'true' || input === true) return true;
  if (input === 'false') return false;
  throw new Error('INVALID_OPTIONS');
}

// Treat the folder and the signed-in user's selection as independent inputs.
export function matchesDestination(location:Location, opts:Options, staging:boolean):boolean {
  if (!staging && opts.project === undefined && opts.branch === undefined) return true;
  return location.organization === opts.organization && location.project === opts.project
    && location.branch === opts.branch;
}

function draftFields(location:Location, id:string, opts:Options):Omit<Intent,'source'> {
  if (opts.organization !== location.organization || !opts.revision || !/^[a-f0-9]{64}$/.test(opts.revision)
      || opts.field !== 'publishable' || !opts.variable || !/^[A-Z_][A-Z0-9_]{0,127}$/.test(opts.variable)) {
    throw new Error('INVALID_OPTIONS');
  }
  return {
    ...location, id, version:1, service:'supabase', templateRevision:opts.revision,
    field:opts.field, variable:opts.variable,
    preferences:opts.preferCli === undefined ? {} : {preferCli:bool(opts.preferCli)},
    constraints:opts.testOnly === undefined ? {} : {testOnly:bool(opts.testOnly)},
  };
}

export function draftIntent(location:Location,id:string,opts:Options):Intent {
  if (!opts.source) throw new Error('INVALID_OPTIONS');
  return {...draftFields(location,id,opts),source:opts.source};
}
const toolUnavailable = () => ({
  ...failure('SUPABASE_TOOL_UNAVAILABLE'),
  remedy:'Install the pinned Supabase CLI 3.6.0 for macOS or Linux arm64 in the runner tools directory. See docs/private-connectors.md.',
});

// Match the active user and working project again at every privilege boundary.
export async function location(apiUrl:string, dev:boolean, offerSignIn = false) {
  const pm = new ProjectManager();
  const state = await pm.detectProjectState();
  const keep = pm.readKeepFile();
  const {organizationId:organization,projectId:project,activeBranch:branch} = state;
  if (!organization || !project || !branch || pm.readActiveBranch() !== branch || keep?.org_id !== organization || keep.project_id !== project) {
    throw new Error('PROJECT_REQUIRED');
  }
  const auth = new AuthService(apiUrl,dev,state.userId);
  const user = await auth.authenticateSilent(organization);
  // Never trigger a new sign-in during a transfer or change the account on a scope mismatch.
  if (!user.success && offerSignIn) startAgentSignInInstead(true, ERROR_CODES.AUTH_FAILED, user.error_code);
  if (!user.success || !user.user_id || user.organization_id !== organization || (state.userId && user.user_id !== state.userId)) {
    throw new Error('NOT_SIGNED_IN');
  }
  return { binding:{owner:user.user_id,organization,project,branch}, auth };
}
export const same = (a:Location,b:Location) => a.owner===b.owner && a.organization===b.organization && a.project===b.project && a.branch===b.branch;

// Use the same in-process encrypted write as piped add. No value travels via
// argv, environment, model output or a shell. Never retry a stale overwrite.
type Sync = (changed?:boolean)=>Promise<'ready'|'needs_sync'|'declined'|'refused'>;
const unattendedSync = async (devMode:boolean) => {
  const result=await syncFolder(process.cwd(),{devMode,json:true,nonTty:true});
  return result.ok ? 'ready' : result.conflict || result.code==='SECRETS_STALE_BASE' ? 'needs_sync' : 'refused';
};
export async function savePublishable(candidate:Review,value:string,dev:boolean,approved:()=>boolean,
  sync:Sync=changed=>changed ? Promise.resolve('needs_sync') : unattendedSync(dev),changed=false):ReturnType<PrivateRuntime['transfer']> {
  const {plan} = candidate;
  if (plan.field !== 'publishable' || !/^sb_publishable_[A-Za-z0-9_-]{12,256}$/.test(value) || !approved()) return 'refused';
  const status=await sync(changed);
  if (status!=='ready') return status;
  const ctx = await resolveContext({devMode:dev,interactive:false,json:true,refuse});
  if (!same({owner:ctx.userId,organization:ctx.orgId,project:ctx.projectId,branch:ctx.branch},plan)
    || ctx.keep.org_id !== plan.organization || ctx.keep.project_id !== plan.project || !approved()) return 'refused';
  if (variableExists(ctx,plan.variable)) {
    return classifyPipedWrite(ctx,plan.variable,value)==='unchanged' ? 'saved' : 'refused';
  }
  const seen=await readSnapshot(ctx.serviceClient,ctx.projectId,ctx.branch,ctx.projectKey);
  if (!approved() || (seen.keep &&
    (seen.keep.project_id!==plan.project || seen.keep.org_id!==plan.organization))) return 'refused';
  if (seen.entries[plan.variable]) return savePublishable(candidate,value,dev,approved,sync,true);
  try { await writeAndSync(ctx,plan.variable,value,{push:true,seen}); }
  catch (error) {
    if (!isStaleBase(error)) throw error;
    return savePublishable(candidate,value,dev,approved,sync,true);
  }
  return 'saved';
}

async function perform(action:Action, arg:string, opts:Options, dev:boolean) {
  const apiUrl = resolveActiveUrl(dev);
  const keepOrigin = resolveKeepOrigin();
  if (!pairedOrigins(apiUrl,keepOrigin,dev)) return failure('PROFILE_UNAVAILABLE');
  const id = action === 'draft' ? opts.id : arg;
  if (!id || (action === 'draft' && arg !== 'supabase')) return failure('INVALID_OPTIONS');
  const {binding,auth} = await location(apiUrl,dev,opts.json === true);
  const localRoot = readLocalRoot(binding.organization,binding.owner);
  if (!localRoot || !hasUsableOrgKeys(binding.organization,binding.owner)) {
    if (opts.json) startAgentSignInInstead(true, ERROR_CODES.ORG_KEYS_MISSING, undefined);
    return failure('PAIR_REQUIRED');
  }
  const storage = localConnector({base:getGlobalCapyDir(),serviceOrigin:apiUrl,localRoot,location:binding,id});
  if (action === 'disconnect') {
    storage.disconnect();
    return {ok:true,code:'DISCONNECTED',id};
  }
  if (storage.revoked()) return failure('DISCONNECTED');
  const staging = dev && keepOrigin === 'https://staging-keep.capy.sc';
  if (opts.tailscale && !staging) return failure('TAILSCALE_STAGING_ONLY');
  if (action === 'draft') {
    if (!matchesDestination(binding,opts,staging)) return failure('DESTINATION_MISMATCH');
    const intent = draftFields(binding,id,opts);
    if (intent.constraints.testOnly) return failure('TEST_ISOLATION_UNAVAILABLE');
    const token = await auth.getValidToken();
    if (!token || !await verifyTemplate(apiUrl,token.access_token,intent.templateRevision)) return failure('TEMPLATE_UNAVAILABLE');
    if (opts.source === undefined && !staging) return failure('SOURCE_REQUIRED');
    const choose = async () => {
      const {supabaseAvailable} = await import('../connectors/supabaseTool');
      if (!supabaseAvailable()) return toolUnavailable();
      const {selectSupabase} = await import('../connectors/selectSupabase');
      const candidate = await storage.select(async home => {
        const source = await selectSupabase({apiUrl,dev,tailscale:opts.tailscale===true,json:opts.json===true,home,location:binding});
        if (!source || !same((await location(apiUrl,dev)).binding,binding)) return null;
        return {...intent,source};
      });
      return candidate ?? failure('SELECTION_INCOMPLETE');
    };
    const result = opts.source === undefined ? await choose() : storage.save(draftIntent(binding,id,opts));
    if ('code' in result) return result;
    return {ok:true,code:'DRAFT_SAVED',id,version:result.version,hash:result.hash};
  }
  const expected = storage.current();
  if (action === 'check') {
    const decision = await storage.decision(expected);
    return {ok:true,code:'CHECKED',...expected,status:decision.status};
  }
  if (action === 'run' && !storage.approved(expected)) return failure('APPROVAL_REQUIRED');
  const {supabaseAvailable,supabaseTool} = await import('../connectors/supabaseTool');
  if (!supabaseAvailable()) return toolUnavailable();
  const load = async (run?:ConversationRun,deadline=0) => {
    const current = storage.current();
    const active = await location(apiUrl,dev);
    if (!same(active.binding,binding) || expected.hash !== current.hash) throw new Error('SPEC_CHANGED');
    const spec = current.plan;
    const runtime:PrivateRuntime = {
      binding:{...spec,...active.binding}, isolation:'unrestricted', decision:storage.decision,
      transfer:async candidate=>{
        const approved = () => candidate.hash === expected.hash && storage.approved(candidate);
        if (!approved()) return 'refused';
        const sync:Sync = async changed=>{
          const valid = async ()=>approved() && same((await location(apiUrl,dev)).binding,binding);
          if (!await valid()) return 'refused';
          if (!run) return changed ? 'needs_sync' : unattendedSync(dev);
          try {
            await resolveFlowConflicts(run,deadline,binding.branch,valid,dev);
            if (changed && !await confirm(interactiveFlow(run),deadline,'sync','Recheck the changed destination?',
              'Add '+spec.variable+' only if it is still missing on '+binding.branch+'.','Check and add',[binding,candidate.hash])) return 'declined';
            return Date.now()<deadline && await valid() ? 'ready' : 'refused';
          } catch (error) {
            if (error instanceof FlowDeclined) return 'declined';
            throw error;
          }
        };
        const status=await sync();
        if (status!=='ready') return status;
        const tool = supabaseTool(storage.home(candidate));
        const result = await tool.read(candidate.plan.source,'publishable');
        if (result.kind !== 'value') return result.kind;
        if (!same((await location(apiUrl,dev)).binding,binding)) return 'refused';
        return savePublishable(candidate,result.value,dev,approved,sync);
      },
    };
    return {spec,runtime};
  };
  if (action === 'run') {
    const {spec,runtime} = await load();
    const code = await execute(spec,runtime);
    if (code !== 'SIGN_IN_REQUIRED' && code !== 'SYNC_REQUIRED') return {ok:code==='SAVED',code,id};
  }
  const deps = await realConversationDeps({
    apiUrl,devMode:dev,setup:async()=>{throw new Error('SETUP_UNAVAILABLE');},
  });
  const outcome = await interactiveStep(deps,{
    inSession:load,
    action:{
      load,approve:storage.approve,
      authenticate:async (candidate,run,deadline) => {
        if (!same((await location(apiUrl,dev)).binding,binding) || !storage.approved(candidate)) return false;
        return supabaseTool(storage.home(candidate)).authenticate(run,deadline);
      },
    },
    present:({url}) => presentFlow(url,opts),
  });
  return {ok:outcome.code==='SAVED' && outcome.ended,id,...outcome};
}

const safeErrors = ['SPEC_INVALID','SPEC_CHANGED','PROJECT_REQUIRED','SCOPE_UNAVAILABLE','STORAGE_UNAVAILABLE','NOT_SIGNED_IN','INVALID_OPTIONS','NOT_FOUND'];
async function invoke(action:Action,arg:string,options:Options,cmd:Command,dev:boolean) {
  const result = cmd.optsWithGlobals().dryRun ? failure('DRY_RUN_UNSUPPORTED')
    : await perform(action,arg,options,dev).catch((error:unknown)=>{
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code==='EEXIST') return failure('ID_ALREADY_USED');
      if (code==='ENOENT') return failure('NOT_FOUND');
      return failure(error instanceof Error && safeErrors.includes(error.message) ? error.message : 'CONNECTOR_UNAVAILABLE');
    });
  console.log(JSON.stringify(result,null,options.json ? undefined : 2));
  process.exit(result.ok ? 0 : 1);
}

export function registerConnector(program:Command,dev:boolean) {
  const connector = program.command('connector').description(dev
    ? 'Design and test read-only connectors or manage local approvals'
    : 'Manage private Supabase connectors on this runner');
  if (dev) registerFactory(connector);
  const draft = connector.command('draft <service>').description('Save an unapproved plan for an existing Supabase project')
    .requiredOption('--id <id>','new local connector name')
    .requiredOption('--organization <id>','Capy organization ID from Keep')
    .option('--project <id>','selected Capy project ID, required on staging')
    .option('--branch <name>','selected Capy branch, required on staging')
    .requiredOption('--revision <sha256>','Brain template revision from Keep')
    .option('--source <ref>','existing Supabase project reference, omit on staging to select in Keep')
    .requiredOption('--field <field>','publishable')
    .requiredOption('--variable <name>','new Capy variable')
    .option('--prefer-cli <boolean>','record true or false')
    .option('--test-only [boolean]','require verified test isolation, currently refused')
    .option('--json','print compact JSON')
    .action((arg,opts,cmd)=>invoke('draft',arg,opts,cmd,dev));
  if (dev) draft.option('--tailscale','Use a temporary owner-only Tailscale link for staging project selection');
  for (const [name,description] of [
    ['check','Validate and inspect the plan and local approval'],
    ['propose','Open Keep for approval, sign-in and the first read'],
    ['run','Reuse the approved read, asking Keep only if sign-in is needed'],
    ['disconnect','Revoke this local approval and remove the isolated tool session'],
  ] as const) {
    const step = connector.command(name+(dev && name==='check'?' <id-or-file>':' <id>')).description(dev && name==='check' ? 'Check an offline .json file or inspect a private connector ID' : description).option('--json','print compact JSON');
    if (dev && (name==='propose' || name==='run')) step.option('--tailscale','Open staging Keep through a temporary owner-only Tailscale link');
    step.action((arg:string,opts,cmd)=>dev && name==='check' && arg.endsWith('.json')
      ? runOffline('check',arg,opts) : invoke(name,arg,opts,cmd,dev));
  }
}
