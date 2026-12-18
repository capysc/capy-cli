import type { ConversationRun } from '../conversation/engine';

type Flow = Pick<ConversationRun,'state'|'send'|'nextNumber'|'next'|'update'>;
export type Access = Readonly<{
  available:()=>boolean;
  canInstall:()=>boolean;
  install:(deadline:number,valid:()=>Promise<boolean>)=>Promise<boolean>;
  valid:()=>Promise<boolean>;
}>;
type Choice = Readonly<{value:string;label:string;description?:string}>;

async function ask(run:Flow,deadline:number,goal:string,question:string,name:string,pattern:string,options?:readonly Choice[]) {
  const n = run.nextNumber;
  const id = name+'-'+n;
  const field = {name,type:'string',pattern,...(options ? {options} : {})};
  const pending = {id,n,kind:'form',goal,fields:[{name}],fingerprint:id} as const;
  const elicitation = {kind:'form',question,fields:[field]};
  await run.send('turn',{v:1,turn:{kind:'question',id,goal,secret:false,elicitation}},s=>({...s,pending}));
  const event = await run.next(deadline);
  if (event.kind !== 'answer' || event.secret || event.answer.turn !== id || event.question.fingerprint !== id || Date.now() >= deadline) return null;
  run.update(s=>({...s,pending:null}));
  if (!('values' in event.answer) || Object.keys(event.answer.values).length !== 1) return null;
  const choice = event.answer.values[name];
  if (!choice || (options && !options.some(o=>o.value===choice))) return null;
  return choice;
}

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
    'Supabase CLI is unavailable on this runner. Use the dashboard instead?');
  if (method !== 'install') return method === 'dashboard' ? 'dashboard' : null;
  if (!await access.valid() || Date.now() >= deadline) throw new Error('SCOPE_CHANGED');
  const installed = await access.install(deadline,access.valid).catch(()=>false);
  if (!await access.valid() || Date.now() >= deadline) throw new Error('SCOPE_CHANGED');
  if (installed && access.available()) return 'cli';
  const fallback = await choose(false,'The verified install could not finish. Continue in the Supabase dashboard?');
  return fallback === 'dashboard' ? 'dashboard' : null;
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
  const n = run.nextNumber;
  const id = 'publishable-'+n;
  const goal = 'save';
  const pending = {id,n,goal,kind:'secret',fields:[{name}],fingerprint:id} as const;
  const find = {url:'https://supabase.com/dashboard/project/'+ref+'/settings/api-keys',
    line:'Check the project reference, then copy its existing publishable key (sb_publishable_). Paste only that key here.'};
  const elicitation = {kind:'secret',fields:[{name,service:'supabase',exists:purpose==='edit',find}],reveal:false};
  await run.send('turn',{v:1,turn:{kind:'question',id,goal,secret:true,elicitation}},
    s=>({...s,pending,secretSince:s.secretSince ?? new Date().toISOString()}));
  const event = await run.next(deadline);
  if (event.kind !== 'answer' || !event.secret || event.answer.turn !== id || event.question.fingerprint !== id ||
      Date.now() >= deadline || !('values' in event.answer)) throw new Error('DASHBOARD_INPUT_INVALID');
  const value = event.answer.values[name];
  if (!value || !/^sb_publishable_[A-Za-z0-9_-]{16,256}$/.test(value)) throw new Error('DASHBOARD_INPUT_INVALID');
  run.update(s=>({...s,pending:null}));
  return {kind:'value',value} as const;
}
