import type { ConversationRun } from '../conversation/engine';
import { validDashboardValue } from '../conversation/dashboardValue';

type Flow = Pick<ConversationRun,'state'|'send'|'nextNumber'|'next'|'update'>;
type Choice = Readonly<{value:string;label:string;description?:string}>;

export async function ask(run:Flow,deadline:number,goal:string,question:string,name:string,pattern:string,options?:readonly Choice[], conflict?:Readonly<Record<string,unknown>>) {
  const n = run.nextNumber;
  const id = name+'-'+n;
  const field = {name,type:'string',pattern,...(options ? {options} : {})};
  const pending = {id,n,kind:'form',goal,fields:[{name}],fingerprint:id} as const;
  const elicitation = {kind:'form',question,fields:[field]};
  await run.send('turn',{v:1,turn:{kind:'question',id,goal,secret:false,elicitation,...(conflict ? {conflict} : {})}},s=>({...s,pending}));
  const event = await run.next(deadline);
  if (event.kind !== 'answer' || event.secret || event.answer.turn !== id || event.question.fingerprint !== id || Date.now() >= deadline) return null;
  run.update(s=>({...s,pending:null}));
  if (!('values' in event.answer) || Object.keys(event.answer.values).length !== 1) return null;
  const choice = event.answer.values[name];
  if (!choice || (options && !options.some(o=>o.value===choice))) return null;
  return choice;
}

// A single typed field travels over the protected answer channel. Never
// include its value in a transcript, recovery record or command argument.
export async function protectedField(run:Flow,deadline:number,name:string,service:string,prefix:string,
  find:Readonly<{url:string;line:string}>) {
  const {purpose} = run.state;
  if (!['add','edit'].includes(purpose)) throw new Error('SCOPE_CHANGED');
  const n = run.nextNumber;
  const id = prefix+'-'+n;
  const goal = 'save';
  const pending = {id,n,goal,kind:'secret',fields:[{name}],fingerprint:id} as const;
  const elicitation = {kind:'secret',fields:[{name,service,exists:purpose==='edit',find}],reveal:false};
  await run.send('turn',{v:1,turn:{kind:'question',id,goal,secret:true,elicitation}},
    s=>({...s,pending,secretSince:s.secretSince ?? new Date().toISOString()}));
  const event = await run.next(deadline);
  if (event.kind !== 'answer' || !event.secret || event.answer.turn !== id || event.question.fingerprint !== id ||
      Date.now() >= deadline || !('values' in event.answer)) throw new Error('DASHBOARD_INPUT_INVALID');
  const value = event.answer.values[name];
  if (!value || Object.keys(event.answer.values).length!==1 || !validDashboardValue(id,name,value))
    throw new Error('DASHBOARD_INPUT_INVALID');
  run.update(s=>({...s,pending:null}));
  return value;
}
