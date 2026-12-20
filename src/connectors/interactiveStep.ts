import { realConversationDeps, type ConversationSetupDeps } from '../commands/setupConversation';
import { pairedOrigins } from '../commands/kbCommand';
import { resolveActiveUrl } from '../config/profileConfig';
import { resolveKeepOrigin } from '../config/keepOrigin';
import { ConversationRun, openConversation, conversationFingerprint, conversationUrl } from '../conversation/engine';
import { review } from './privatePlan';
import { approvalFlow } from './flowListing';
import { runInFlow } from './reviewFlow';

type Dependencies = Pick<ConversationSetupDeps,'engine'|'identity'|'folder'|'keepOrigin'>;
type Request = Readonly<{
  action: Parameters<typeof runInFlow>[1];
  inSession?: (run:ConversationRun,deadline:number)=>ReturnType<Parameters<typeof runInFlow>[1]['load']>;
  // Send directly to the person. Never return a link in the model result.
  present: (handoff: Readonly<{url:string; fingerprint:string; expiresAt:string}>) => Promise<void | (() => Promise<void>)>;
}>;

const blocked = {code:'HANDOFF_UNAVAILABLE',ended:false} as const;

/** For a private host that already determined it needs an interactive step.
 * Only the trusted host supplies the action, session and presentation channel.
 * A pending setup belongs to its caller and must never be commandeered here.
 */
export async function interactiveStep(deps: Dependencies, request: Request) {
  try {
    const identity = await deps.identity();
    if (!identity) return blocked;
    const {engine,folder,keepOrigin} = deps;
    const {spec,runtime} = await request.action.load();
    const expected = review(spec,runtime.binding,runtime.isolation);
    if (identity.userId !== spec.owner || identity.orgId !== spec.organization ||
        engine.store.list(identity.userId).some(s=>s.folder===folder && s.orgId===identity.orgId)) return blocked;

    const state = await openConversation(engine,{...identity,projectId:spec.project,purpose:'setup',folder,...approvalFlow(spec.branch,spec.variable)});
    const start = async () => {
      try {
        const stop = await request.present({
          url:conversationUrl(keepOrigin,state,engine.localRoot), fingerprint:conversationFingerprint(state.k), expiresAt:state.openBy,
        });
        try {
          return {run:await ConversationRun.start(engine,state,300),stop};
        } catch (error) { if (stop) await stop(); throw error; }
      } catch {
        await engine.api.cancel(state.id).catch(()=>undefined);
        engine.store.erase(state.userId,state.id);
        return null;
      }
    };
    const started = await start();
    if (!started) return blocked;
    const {run,stop} = started;
    try {
      const deadline = Math.min(Date.now()+270000,Date.parse(state.endsAt));
      const event = await run.next(Math.min(deadline,Date.parse(state.openBy)));
      if (event.kind !== 'hello') {
        if (event.kind !== 'ended') await run.end('cancelled');
        return blocked;
      }
      const load = async () => {
        const current = await (request.inSession ? request.inSession(run,deadline) : request.action.load());
        if (review(current.spec,current.runtime.binding,current.runtime.isolation).hash !== expected.hash) {
          throw new Error('SPEC_CHANGED');
        }
        return current;
      };
      return await runInFlow(run,{...request.action,load},deadline);
    } catch {
      await run.end('failed',undefined,'HANDOFF_UNAVAILABLE');
      return blocked;
    } finally { if (stop) await stop(); await run.release(); }
  } catch { return blocked; }
}

// No production entry point or profile fallback for the trial.
export async function privateTrialFlow(request: Request) {
  const apiUrl = resolveActiveUrl(true);
  const keepOrigin = resolveKeepOrigin();
  if (!apiUrl.startsWith('http://') || !pairedOrigins(apiUrl,keepOrigin,true)) return blocked;
  const deps = await realConversationDeps({
    apiUrl,devMode:true,setup:async()=>{throw new Error('SETUP_UNAVAILABLE');},
  });
  return interactiveStep(deps,request);
}
