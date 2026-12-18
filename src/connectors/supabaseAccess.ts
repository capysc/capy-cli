import { ask, protectedField } from './dashboardInput';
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

export async function dashboardSource(run:Flow,deadline:number,expected?:string) {
  const question = expected
    ? 'Sign in at supabase.com/dashboard. Open project '+expected+' and confirm its project reference.'
    : 'Sign in at supabase.com/dashboard and open your project. Enter the 20-character project reference from its URL. Keep will ask for any key separately.';
  const selected = await ask(run,deadline,'discover',question,'source','^[a-z0-9]{20}$',
    expected ? [{value:expected,label:'Use '+expected},{value:'cancel',label:'Cancel'}] : undefined);
  if (!selected || selected==='cancel') return null;
  if (!/^[a-z0-9]{20}$/.test(selected) || (expected && selected!==expected)) throw new Error('DASHBOARD_INPUT_INVALID');
  return selected;
}

// Use Keep's dedicated secret input, with no reveal and no value in transcript,
// recovery, ordinary answers, agent output, or a command argument.
export async function dashboardKey(run:Flow,deadline:number,ref:string,name:string) {
  const {purpose} = run.state;
  if (!['add','edit'].includes(purpose) || !/^[a-z0-9]{20}$/.test(ref)) throw new Error('SCOPE_CHANGED');
  const find = {url:'https://supabase.com/dashboard/project/'+ref+'/settings/api-keys',
    line:'Check the project reference, then copy its existing publishable key (sb_publishable_). Paste only that key here.'};
  const value = await protectedField(run,deadline,name,'supabase','publishable',find);
  return {kind:'value',value} as const;
}
