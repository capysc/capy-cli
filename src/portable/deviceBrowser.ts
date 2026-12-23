import { execFile, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { ask } from '../connectors/dashboardInput';
import { code } from './toolLogin';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { confirm, type interactiveFlow } from '../connectors/retrievalEngine';
import { FlowDeclined } from '../connectors/resolveFlowConflicts';
import type { Source } from './configuration';
import { operationRunner, type Portable } from './exercise';
import { approvedArgs, localGrant, type Scope } from './localTool';
import { ProviderFailure, providerResponse } from './providerFailure';

type Flow = ReturnType<typeof interactiveFlow>;
type Row = Readonly<Record<string, unknown>>;
const refuse = (): never => { throw Error('RUNNER_UNAVAILABLE'); };
const row = (v: unknown): Row => v && typeof v === 'object' && !Array.isArray(v) ? v as Row : refuse();
function publicAccount(stdout: string): Row {
  try {
    const account = row(JSON.parse(stdout));
    if (isDeepStrictEqual(Object.keys(account).toSorted(), ['account_id','account_label']) &&
        typeof account.account_id === 'string' && typeof account.account_label === 'string') return account;
  } catch {
    // Parser diagnostics can contain raw host output.
  }
  return refuse();
}
// Migrate the original pairing guard. The runner pins both the browser
// origin and the continuation, including the legacy same-origin poll path.
function pairing(stdout: string, login:Row, policy:Row, complete:readonly string[]) {
  const start = stdout.indexOf('{');
  const end = stdout.lastIndexOf('}');
  if (start < 0 || end <= start) return refuse();
  const data = row(JSON.parse(stdout.slice(start,end+1)));
  const code = data.verification_code;
  if (typeof code !== 'string' || typeof data.browser_url !== 'string') return refuse();
  if (data.next_step === login.next && /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code) &&
      [login.challenge,login.challenge+'?user_code='+code].includes(data.browser_url))
    return {endpoint:login.challenge+'?user_code='+code,code,args:complete};
  const legacy = row(login.legacy);
  if (!isDeepStrictEqual(legacy,policy.legacy) || !Array.isArray(legacy.complete) ||
      typeof data.next_step !== 'string' || !/^[a-z]+(?:-[a-z]+){3}$/.test(code) || code.length>79)
    return refuse();
  const browser = new URL(data.browser_url);
  const match = /^https:\/\/[^\s'"]+$/.test(data.browser_url) && /'([^']+)'$/.exec(data.next_step);
  if (!match || browser.origin+browser.pathname!==legacy.challenge || browser.protocol!=='https:' ||
      browser.username || browser.password || browser.hash || !/^\?t=[A-Za-z0-9_-]{8,240}$/.test(browser.search) ||
      data.next_step!==[login.tool,...legacy.complete,"'"+match[1]+"'"].join(' ')) return refuse();
  const poll = new URL(match[1]);
  if (poll.origin!==browser.origin || poll.username || poll.password || poll.hash ||
      !poll.pathname.startsWith(String(legacy.pollPath)) || !/^\?secret=[A-Za-z0-9_-]+$/.test(poll.search) ||
      poll.searchParams.get('secret')!==browser.searchParams.get('t')) return refuse();
  return {endpoint:browser.href,code,args:[...legacy.complete,poll.href]};
}

const sealedName = (name: string) => !/^(?:NEXT_PUBLIC_|PUBLIC_|VITE_|EXPO_PUBLIC_|NUXT_PUBLIC_)/.test(name);

// Only a separately pinned executable can pair. A provider's next_step is
// compared with the reviewed operation and never interpreted as a command.
export function deviceRoute({spec}: Portable, id: string) {
  const access = spec.access.find(a => a.id === id && a.method === 'cli' && a.auth === 'tool_login');
  const route = (verb:string, method:string) => spec.access.find(a => a.method === method &&
    spec.operations.some(op => op.verb === verb && op.access.includes(a.id)));
  const browser = route('read','browser');
  const verify = route('inspect','api');
  const field = spec.fields[0];
  if (!access || !browser || browser.auth !== 'client_sealed' || spec.fields.length !== 1 ||
      field.type !== 'secret' || field.exposure !== 'server' || spec.operations.length !== (verify ? 3 : 2) ||
      !spec.operations.some(op => op.verb === 'discover' && op.access.includes(id)) ||
      !spec.operations.some(op => op.verb === 'read' && op.fields.includes(field.field)) ||
      new Set(spec.operations.map(op => op.resource)).size !== 1) return;
  return {browser,verify,field,access};
}

// Only the reviewed policy and coarse failure codes may contribute to the prompt.
// Never include the submitted prefix, response body or provider identifiers.
function keyFailure(error: ProviderFailure, prefix: string) {
  if (error.reason === 'scope' && error.status === undefined)
    return 'The key format doesn’t match this connector. Enter the complete key starting with ' + prefix + ' for the selected environment.';
  if (error.reason === 'source' && error.status === undefined)
    return 'This key belongs to a different account. Use a key from the selected account or cancel and choose another connector.';
  if (error.status === 401 || error.reason === 'expired')
    return 'The provider rejected the key. Check that you copied the complete, active key from the selected environment.';
  if (error.status === 403 || error.reason === 'permission' || error.reason === 'scope')
    return 'The provider denied the account check. Check the key’s account read permissions and access restrictions.';
  if (error.reason === 'limited')
    return 'The provider is limiting account checks. Wait before trying again.';
  return 'The account check could not finish. Wait a moment and try again with the same key.';
}

export async function deviceBrowser(release: Portable, scope: Scope, grant: ReturnType<typeof localGrant>) {
  const route = deviceRoute(release,grant.access);
  const mapping = scope.fields[0];
  if (!route || scope.mode === 'configure' || scope.fields.length !== 1 ||
      !sealedName(mapping.variable) || mapping.field !== route.field.field ||
      scope.hash !== release.hash || scope.version !== release.spec.version ||
      route.access.tool !== grant.tool || !release.spec.tools.some(t=>t.name===grant.tool && t.exact===grant.version) ||
      !('device' in grant)) return refuse();
  const policy = row(grant.device);
  const invoke = await operationRunner(release);
  // An installation may have a dedicated authorization path. The package
  // validates its shape and the local grant still pins the exact endpoint.
  const targets = Array.isArray(policy.targets) ? policy.targets.map(row) : [];
  const login = row(invoke('discover',grant.access,{phase:'login',
    ...(policy.clientId || targets.some(t => t.clientId) ? {endpoint: grant.challenge.base} : {})}));
  const start = approvedArgs(grant.login,login,grant.tool);
  const complete = grant.read;
  const validPrefix = (prefix: unknown): prefix is string => typeof prefix === 'string' && /^\w{2,32}$/.test(prefix);
  const app = login.reply === 'sealed_verification_code' && login.protocol === 'oauth-app';
  // The trusted grant binds each installation environment to its public client.
  // A single client on the policy is the original one-target grant format.
  const clients = app ? targets.map(target => {
    const environment = target.id;
    const clientId = target.clientId ?? policy.clientId;
    if ((environment !== 'sandbox' && environment !== 'test') ||
        typeof clientId !== 'string' || !/^[A-Za-z0-9_-]{6,128}$/.test(clientId) ||
        (policy.clientId !== undefined && (targets.length !== 1 || target.clientId !== undefined))) return refuse();
    return { environment, clientId, label: String(target.label) } as const;
  }) : [];
  if (login.challenge !== grant.challenge.base ||
      (app ? !clients.length || new Set(clients.map(c => c.clientId)).size !== clients.length || complete.length !== 0
        : login.reply !== 'device_code' || !complete.length || !isDeepStrictEqual(complete,login.complete)) ||
      (policy.targets === undefined ? !validPrefix(policy.prefix) :
        !targets.length || targets.some(t => typeof t.id !== 'string' || !/^[a-z]{1,32}$/.test(t.id) ||
          typeof t.label !== 'string' || !t.label.trim() || !validPrefix(t.prefix) || typeof t.page !== 'string') ||
          new Set(targets.map(t => t.id)).size !== targets.length)) return refuse();
  const targetFor = (id: string, account: string) => targets.find(t => id === t.id + '_' + account);
  const savedSource = (id: string, account: string, pinned: string | undefined, label: string): Source | undefined => {
    if (!targets.length && id !== account) return undefined;
    const target = targets.length ? targetFor(id, account) ?? refuse() : undefined;
    return { id, account_id: account, label: pinned ?? (target ? String(target.label) : 'Saved ' + label) };
  };
  const discoverArgs = approvedArgs(grant.discover,invoke('discover',grant.access,{phase:'request'}),grant.tool);
  const root = mkdtempSync(join(tmpdir(),'capy-device-'));
  const home = join(root, 'session');
  const cleanup = () => rmSync(root,{recursive:true,force:true});
  const check = () => { if (!isDeepStrictEqual(localGrant(scope),grant)) refuse(); };
  // Only after the user requests another sign-in. A still-valid login for
  // the wrong resource can trigger a different, unapproved reauth protocol.
  // Discard only this runner's isolated profile. Never revoke the session.
  const resetSession = () => {
    check();
    rmSync(home,{recursive:true,force:true});
  };
  const execute = async (args:readonly string[],timeout:number) => {
    check();
    const result = await promisify(execFile)(grant.file,args,{
      cwd:home,env:{HOME:home,XDG_CONFIG_HOME:home,PATH:'/usr/bin:/bin',NO_COLOR:'1'},
      encoding:'utf8',timeout:Math.max(1,timeout),maxBuffer:131072,shell:false,
    }).catch(()=>undefined);
    check();
    return result?.stdout;
  };
  const resources = (facts: unknown, environment?: string) => {
    const sources = invoke('discover',grant.access,{phase:'response',response:facts,...(environment ? {environment} : {})}) as readonly Source[];
    if (sources.length>100 || sources.some(r=>!r.account_id || r.label.length>128 ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,126}$/.test(r.id))) return refuse();
    return targets.length ? sources.map(source => {
      const target = targetFor(source.id, source.account_id ?? refuse()) ?? refuse();
      const label = String(target.label);
      if ((environment && target.id !== environment) || !source.label.includes('(' + label + ')')) return refuse();
      return { ...source, resource_label: label };
    }) : sources;
  };
  const discover = async () => {
    if (app) return refuse();
    const response = await execute(discoverArgs,20000);
    if (!response) throw new ProviderFailure('unavailable','discover');
    const legacyAccount = async () => {
      const legacy = row(login.legacy);
      if (!isDeepStrictEqual(legacy,policy.legacy) || !Array.isArray(legacy.account)) return refuse();
      const body = await execute(legacy.account,20000);
      if (!body) throw new ProviderFailure('expired','discover');
      const account = row(JSON.parse(body));
      const profile = account.business_profile ? row(account.business_profile) : {};
      const settings = account.settings ? row(account.settings) : {};
      const dashboard = settings.dashboard ? row(settings.dashboard) : {};
      return {object:account.object,id:account.id,name:profile.name || dashboard.display_name};
    };
    const facts = response.startsWith('Available profiles:') ? await legacyAccount() : response;
    return resources(facts);
  };
  const pair = async (flow:Flow,deadline:number,validate:()=>Promise<void>) => {
    await validate();
    mkdirSync(home,{recursive:true,mode:0o700});
    if (app) {
      const selected = clients.length === 1 ? clients[0].environment :
        await ask(flow, deadline, 'connector', 'Which environment do you want to connect?', 'environment',
          '^[a-z]{1,32}$', clients.map(c => ({ value: c.environment, label: c.label })));
      const client = clients.find(c => c.environment === selected);
      if (!client) throw new FlowDeclined();
      await validate();
      check();
      const { clientId, environment } = client;
      const answer = await code(flow, release.spec.service, { protocol: 'oauth-app', environment,
        session: randomUUID(), clientId, endpoint: grant.challenge.base }, deadline);
      if (!answer) throw new FlowDeclined();
      await validate();
      check();
      // The pinned host gets the code once on stdin. Only public discovery facts
      // can cross from that host into the connector's isolated operation.
      const reply = spawnSync(grant.file, discoverArgs, {
        input: JSON.stringify({ code: answer, clientId }), cwd: home, shell: false,
        env: { HOME: home, PATH: '/usr/bin:/bin' }, stdio: ['pipe','pipe','ignore'],
        encoding: 'utf8', timeout: Math.min(25000, Math.max(1,deadline-Date.now())), maxBuffer: 4096,
      });
      await validate();
      check();
      if (reply.status !== 0) throw new ProviderFailure('unavailable','signin');
      return { sources: resources(publicAccount(reply.stdout), environment) };
    }
    if (await execute(discoverArgs,15000).then(text => {
      try { return !!text && (invoke('discover',grant.access,{phase:'response',response:text}) as readonly Source[]).length>0; }
      catch { return false; }
    })) return true;
    const out = await execute(start,20000);
    if (!out) throw new ProviderFailure('unavailable','signin');
    const challenge = pairing(out,login,policy,complete);
    await validate();
    const turn = {kind:'provider-auth',protocol:'device',provider:release.spec.service,
      id:'device-'+flow.nextNumber,endpoint:challenge.endpoint,code:challenge.code};
    await flow.send('turn',{v:1,turn},s=>s);
    const done = await execute(challenge.args,Math.min(deadline-Date.now(),300000));
    await validate();
    return done !== undefined;
  };
  const guide = async (flow:Flow, deadline:number, resource:Source, validate:()=>Promise<void>) => {
    const page = row(invoke('read',route.browser.id,{phase:'request',resource}));
    const account = resource.account_id ?? refuse();
    const target = targets.length ? targetFor(resource.id, account) ?? refuse() : policy;
    const prefix = target.prefix;
    if (typeof target.page !== 'string' || !validPrefix(prefix) ||
        page.url !== target.page.replaceAll('{resource}',resource.id).replaceAll('{account}',account) ||
        page.prefix !== prefix) return refuse();
    const line = row(page.line)[mapping.field];
    if (typeof line !== 'string' || !line.trim() || line.length>300) return refuse();
    const enter = async () => {
      await validate();
      const n = flow.nextNumber;
      const id = 'guided-'+n;
      const field = {name:mapping.variable,service:release.spec.service,exists:scope.mode==='edit',find:{url:page.url,line}};
      const turn = {kind:'question',id,goal:'refine',secret:true,elicitation:{kind:'secret',fields:[field],reveal:false}};
      const pending = {id,n,goal:'refine',fingerprint:id,kind:'secret',fields:[{name:field.name}]} as const;
      await flow.send('turn',{v:1,turn},s=>({...s,pending,secretSince:s.secretSince??new Date().toISOString()}));
      const event = await flow.next(deadline);
      if (event.kind!=='answer' || !event.secret || event.question.fingerprint!==id ||
          event.answer.turn!==id || !('values' in event.answer)) throw new FlowDeclined();
      await validate();
      return event.answer.values[mapping.variable];
    };
    // A guided read transfers the answer directly to Keep's normal review.
    // Only a separately declared and pinned inspection may use it with a provider.
    const inspection = route.verify;
    if (!inspection) {
      const value = await enter();
      if (typeof value !== 'string' || !value.length) return refuse();
      return [{ ...mapping, value }] as const;
    }
    const probe = row(invoke('inspect',inspection.id,{phase:'request',resource}));
    if (probe.url !== policy.verify || typeof probe.url !== 'string' || probe.method !== 'GET') return refuse();
    const url = probe.url;
    const verify = async (value: string) => {
      if (!value || !value.startsWith(prefix) || !/^[A-Za-z0-9]{8,240}$/.test(value.slice(prefix.length)))
        throw new ProviderFailure('scope','inspect');
      check();
      const response = await fetch(url,{method:'GET',redirect:'error',signal:AbortSignal.timeout(15000),
        headers:{Authorization:'Bearer '+value}}).catch(()=>{ throw new ProviderFailure('unavailable','inspect'); });
      const checked = await providerResponse(response, 'inspect');
      const account = row(await checked.json().catch(() => { throw new ProviderFailure('unavailable','inspect'); }));
      // Only identity facts enter the sandbox, never the credential or account details.
      if (typeof account.id !== 'string' || !account.id) throw new ProviderFailure('unavailable','inspect');
      if (account.id !== resource.account_id) throw new ProviderFailure('source','inspect');
      const result = row(invoke('inspect',inspection.id,{phase:'response',resource,
        response:{object:account.object,id:account.id}}));
      if (result.ready !== true) throw new ProviderFailure('unavailable','inspect');
      check();
    };
    // A rejected entry stays on the same source and step. Never replay login,
    // discovery, source creation or the final approved write to correct a key.
    const collect = async (): Promise<string> => {
      const value = await enter();
      try {
        await verify(value);
        return value;
      } catch (error) {
        if (!(error instanceof ProviderFailure) || error.stage !== 'inspect') throw error;
        await validate();
        const detail = keyFailure(error, prefix);
        if (!await confirm(flow, deadline, 'refine', 'Enter the key again?', detail, 'Enter key again',
          [scope.id, resource.id, error.reason, error.status], undefined, 'access-retry')) throw new FlowDeclined();
        return collect();
      }
    };
    const value = await collect();
    await validate();
    return [{ ...mapping, value }] as const;
  };
  return {guide,inspectsKey:!!route.verify,savedSource,explicitSelection:!app && targets.length > 0,pinnedTarget:targets.length > 0,login:pair,discover,check,cleanup,resetSession,expires:grant.expires};
}
