import { checkSourceRestart } from './sourceRestart';
import type { ConversationRun } from '../conversation/engine';

type Flow = Pick<ConversationRun,'state'|'send'|'nextNumber'|'next'|'update'>;
type Choice = Readonly<{value:string;label:string;description?:string}>;

export async function ask(run:Flow,deadline:number,goal:string,question:string,name:string,pattern:string,options?:readonly Choice[], conflict?:Readonly<Record<string,unknown>>, preferred?:string, emailHint?:string, picker?:Readonly<{ connectorChoices: Readonly<Record<string,unknown>>; restartable: boolean }>,
  sourceOptions?: readonly Readonly<{ id: string; account: string }>[]) {
  const connectorChoices = picker?.connectorChoices;
  const allowRestart = picker?.restartable && goal === 'find' && name === 'connector' && run.state.purpose === 'add';
  const n = run.nextNumber;
  const id = name+'-'+n;
  const field = {name,type:emailHint ? 'email' : 'string',pattern,...(emailHint ? {description:emailHint} : {}),...(options ? {options} : {}),
    ...(preferred && options?.some(o=>o.value===preferred) ? {default:preferred} : {})};
  const pending = {id,n,kind:'form',goal,fields:[{name}],fingerprint:id} as const;
  const elicitation = {kind:'form',question,fields:[field]};
  await run.send('turn',{v:1,...(sourceOptions ? { sourceOptions } : {}),turn:{kind:'question',id,goal,secret:false,elicitation,...(allowRestart ? { restartable: true } : {}),...(connectorChoices ? {connectorChoices} : {}),...(conflict ? {conflict} : {})}},s=>({...s,pending}));
  const event = await run.next(deadline);
  if (event.kind !== 'answer' || event.secret || event.answer.turn !== id || event.question.fingerprint !== id || Date.now() >= deadline) return null;
  if (allowRestart) checkSourceRestart(event, id);
  run.update(s=>({...s,pending:null}));
  if (!('values' in event.answer) || Object.keys(event.answer.values).length !== 1) return null;
  const choice = event.answer.values[name];
  if (!choice || (options && !options.some(o=>o.value===choice))) return null;
  return choice;
}
