import type { Mapping } from './connectorManifest';
import { ask } from './dashboardInput';
import type { ConversationRun } from '../conversation/engine';

type Flow = Pick<ConversationRun,'state'|'send'|'nextNumber'|'next'|'update'>;
export type Access = Readonly<{
  available:()=>boolean;
  canInstall:()=>boolean;
  install:(deadline:number,valid:()=>Promise<boolean>)=>Promise<boolean>;
  valid:()=>Promise<boolean>;
}>;
export async function chooseAccess(run:Flow,deadline:number,access:Access) {
  if (access.available()) return 'cli';
  const installable = access.canInstall();
  const choose = (install:boolean,question:string) => ask(run,deadline,'connector',question,'method',
    install ? '^(install|dashboard|cancel)$' : '^(dashboard|cancel)$',[
      ...(install ? [{value:'install',label:'Install Supabase CLI 3.6.0 and sign in',
        description:'Download the verified tool from npm to this runner only. Your project dependencies stay unchanged.'}] : []),
      {value:'dashboard',label:'Use the Supabase dashboard',description:'Sign in on Supabase and bring the requested details back to Keep. Nothing is installed.'},
      {value:'cancel',label:'Cancel'},
    ]);
  const method = await choose(installable,installable ? 'Supabase CLI is missing. How would you like to continue?' :
    'Remote auth is unreachable because Supabase CLI is unavailable. Use the dashboard instead?');
  if (method !== 'install') return method === 'dashboard' ? 'dashboard' : null;
  if (!await access.valid() || Date.now() >= deadline) throw new Error('SCOPE_CHANGED');
  const installed = await access.install(deadline,access.valid).catch(()=>false);
  if (!await access.valid() || Date.now() >= deadline) throw new Error('SCOPE_CHANGED');
  if (installed && access.available()) return 'cli';
  const fallback = await choose(false,'The verified install could not finish. Remote auth is unreachable. Continue in the Supabase dashboard?');
  return fallback === 'dashboard' ? 'dashboard' : null;
}

export async function offerDashboard(run:Flow,deadline:number) {
  const choice = await ask(run,deadline,'connector',
    'Remote auth is unreachable on this runner. Continue in the Supabase dashboard?',
    'method','^(dashboard|cancel)$',[
      {value:'dashboard',label:'Use the Supabase dashboard'},
      {value:'cancel',label:'Cancel'},
    ]);
  return choice === 'dashboard';
}

export async function recoverSource(run:Flow,deadline:number,expected:string|undefined,hasProjects:boolean,retried:boolean) {
  const reason = expected && hasProjects
    ? 'The signed-in account does not list project '+expected+'. This connector can only read that project.'
    : 'Supabase returned no usable project list.'+(expected ? ' This connector requires project '+expected+'.' : '');
  const choice = await ask(run,deadline,'connector',reason+' No variables have changed. How would you like to continue?',
    'recovery',retried ? '^(dashboard|cancel)$' : '^(retry|dashboard|cancel)$',[
      ...(retried ? [] : [{value:'retry',label:'Sign in with another Supabase account',
        description:'Switch accounts in Supabase before authorizing. The runner discards this local session after the flow.'}]),
      {value:'dashboard',label:'Use the Supabase dashboard',description:'Confirm the project yourself and enter the requested details in Keep.'},
      {value:'cancel',label:'Cancel'},
    ]);
  return choice === 'retry' || choice === 'dashboard' ? choice : null;
}

// Browser retrieval uses Keep's normal Add/Edit panel. The URL identifies
// the source without asking the user to extract or type a project reference.
export async function dashboardValues(run:Flow,deadline:number,requested:readonly Mapping[],expected?:string) {
  const purpose=run.state.purpose;
  if (purpose!=='add' && purpose!=='edit') throw new Error('SCOPE_CHANGED');
  const url=requested.find(f=>f.field==='url')?.variable;
  const key=requested.find(f=>f.field==='publishable')?.variable;
  const sourceName=url ?? (expected ? undefined : 'SUPABASE_URL');
  const base='https://supabase.com/dashboard/project/'+(expected ?? '_');
  const fields=[
    ...(sourceName ? [{name:sourceName,service:'supabase',exists:!!url && purpose==='edit',find:{
      url:base+'?showConnect=true',line:'Select the project, open Connect and copy Project URL.'}}] : []),
    ...(key ? [{name:key,service:'supabase',exists:purpose==='edit',find:{
      url:base+'/settings/api-keys',line:'In Project Settings, open API Keys and copy the publishable key beginning with sb_publishable_ from the same project.'}}] : []),
  ];
  const n=run.nextNumber;
  const id='supabase-browser-'+n;
  const goal='discover';
  const pending={id,n,goal,kind:'secret',fields:fields.map(({name})=>({name})),fingerprint:id} as const;
  const elicitation={kind:'secret',fields,reveal:false} as const;
  await run.send('turn',{v:1,turn:{kind:'question',id,goal,secret:true,elicitation}},
    s=>({...s,pending,secretSince:s.secretSince ?? new Date().toISOString()}));
  const event=await run.next(deadline);
  if (event.kind!=='answer' || !event.secret || event.question.fingerprint!==id || event.answer.turn!==id ||
    Date.now()>=deadline || !('values' in event.answer)) throw new Error('DASHBOARD_INPUT_INVALID');
  run.update(s=>({...s,pending:null}));
  const values=event.answer.values;
  const source=sourceName ? /^https:\/\/([a-z0-9]{20})\.supabase\.co\/?$/.exec(values[sourceName] ?? '')?.[1] : expected;
  if (!source || (expected && expected!==source)) throw new Error('DASHBOARD_INPUT_INVALID');
  // A URL needed only for discovery never becomes a write.
  return {source,method:'dashboard' as const,read:async()=>({
    ...(url ? {url:'https://'+source+'.supabase.co'} : {}),
    ...(key ? {publishable:values[key]} : {}),
  })};
}
