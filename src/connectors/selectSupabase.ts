import { realConversationDeps } from '../commands/setupConversation';
import { ConversationRun, openConversation, conversationUrl } from '../conversation/engine';
import { sourceFlow } from './flowListing';
import { presentFlow } from './presentFlow';
import type { Location } from './localConnector';
import { supabaseTool, type SupabaseProject } from './supabaseTool';

type Options = Readonly<{ apiUrl: string; dev: boolean; tailscale: boolean; json?: boolean; home: string; location: Location }>;
type Prompt = Pick<ConversationRun, 'nextNumber'|'send'|'next'|'update'>;

// Never silently select the only or the first project. The explicit cancel
// option also keeps a single project from becoming an auto-filled form.
export async function chooseProject(run: Prompt, projects: readonly SupabaseProject[], deadline: number, goal = 'connector') {
  if (projects.length === 0 || projects.length > 150 || Date.now() >= deadline) return null;
  const n = run.nextNumber;
  const id = 'choose-source-' + n;
  const options = [...projects.map(({ref, name}) => ({value:ref, label:name+' ('+ref+')'})),
    {value:'cancel',label:'Cancel'}];
  const field = {name:'source', type:'string', pattern:'^[a-z0-9]{20}$', options};
  const pending = {id,n,kind:'form',goal,fields:[{name:'source'}],fingerprint:id} as const;
  const elicitation = {kind:'form',question:'Which Supabase project should this connector read?',fields:[field]};
  await run.send('turn',{v:1,turn:{kind:'question',id,goal,secret:false,elicitation}},s=>({...s,pending}));
  const event = await run.next(deadline);
  if (event.kind !== 'answer' || event.answer.turn !== id || event.question.fingerprint !== id || Date.now() >= deadline) return null;
  run.update(s=>({...s,pending:null}));
  if (!('values' in event.answer) || Object.keys(event.answer.values).length !== 1) return null;
  const ref = event.answer.values.source;
  return projects.some(p => p.ref === ref) ? ref : null;
}

export async function selectSource(run: ConversationRun, tool: Pick<ReturnType<typeof supabaseTool>,'projects'|'authenticate'>, deadline: number) {
  const goal = {id:'connector',name:'Choose a Supabase project',status:'started'} as const;
  await run.send('turn',{v:1,turn:{kind:'goal',goal,goals:[goal]}});
  const available = await tool.projects();
  if (available === null && !await tool.authenticate(run,deadline)) return null;
  const projects = available ?? await tool.projects();
  const ref = projects ? await chooseProject(run,projects,deadline) : null;
  if (ref) {
    const completed = {...goal,status:'succeeded'} as const;
    await run.send('turn',{v:1,turn:{kind:'goal',goal:completed,goals:[completed]}});
  }
  return ref;
}

export async function selectSupabase(opts: Options): Promise<string|null> {
  if (!opts.dev || opts.apiUrl !== 'https://staging-api.capy.sc') return null;
  const deps = await realConversationDeps({apiUrl:opts.apiUrl,devMode:true,
    setup:async()=>{throw new Error('SETUP_UNAVAILABLE');}});
  const identity = await deps.identity();
  const { engine,folder,keepOrigin } = deps;
  if (keepOrigin !== 'https://staging-keep.capy.sc' || !identity || identity.userId !== opts.location.owner
      || identity.orgId !== opts.location.organization
      || engine.store.list(identity.userId).some(s=>s.folder===folder && s.orgId===identity.orgId)) return null;
  const state = await openConversation(engine,{...identity,projectId:opts.location.project,purpose:'setup',folder,
    ...sourceFlow(opts.location.branch)});
  const stop = await presentFlow(conversationUrl(keepOrigin,state), opts).catch(()=>null);
  const run = stop ? await ConversationRun.start(engine,state,300).catch(()=>null) : null;
  if (!run || !stop) {
    await stop?.();
    await engine.api.cancel(state.id).catch(()=>undefined);
    engine.store.erase(state.userId,state.id);
    return null;
  }
  try {
    const deadline = Math.min(Date.now()+270000,Date.parse(state.endsAt));
    const event = await run.next(Math.min(deadline,Date.parse(state.openBy)));
    if (event.kind !== 'hello') {
      if (event.kind !== 'ended') await run.end('cancelled');
      return null;
    }
    return await completeSource(run,supabaseTool(opts.home),deadline);
  } catch {
    await run.end('failed',undefined,'HANDOFF_UNAVAILABLE').catch(()=>false);
    return null;
  } finally {
    try { await run.release(); } finally { await stop(); }
  }
}

export async function completeSource(run:ConversationRun,tool:Parameters<typeof selectSource>[1],deadline:number) {
    const ref = await selectSource(run,tool,deadline);
    const ended = await run.end(ref ? 'succeeded':'cancelled',{provider:'supabase',signedIn:!!ref,sourceSelected:!!ref,stored:false});
    return ended ? ref : null;
}
