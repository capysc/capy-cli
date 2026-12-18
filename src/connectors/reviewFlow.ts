import type { ConversationRun } from '../conversation/engine';
import { execute, review, type PrivateRuntime, type Plan, type Review } from './privatePlan';

type Flow = Pick<ConversationRun, 'state'|'next'|'nextNumber'|'send'|'update'|'end'>;
type Action = Readonly<{
  // Re-read the authenticated user's immutable draft and its grant at each boundary.
  load: () => Promise<Readonly<{ spec: Plan; runtime: PrivateRuntime }>>;
  approve: (expected: Review) => Promise<boolean>;
  // Trusted host adapter. The spec never supplies executable code or a URL.
  authenticate: (expected: Review, flow: Flow, deadline: number) => Promise<boolean>;
}>;

const reviewGoal = { id: 'connector', name: 'Review connector' } as const;

async function confirm(run: Flow, candidate: Review, deadline: number) {
  const { plan, hash } = candidate;
  const goal = { ...reviewGoal, status: 'started' } as const;
  await run.send('turn', {v:1,turn:{kind:'goal',goal,goals:[goal]}});
  const n = run.nextNumber;
  const id = 'review-' + n;
  const pending = {id, n, kind:'confirm', fields:[], goal:goal.id, fingerprint:hash} as const;
  const display = [
    'Allow this runner to repeat this read until disconnected. Existing values are never replaced.',
    'Read ' + plan.service + ' / ' + plan.source + ' / ' + plan.field,
    'Save ' + plan.variable + ' in ' + plan.project + ' / ' + plan.branch,
    plan.constraints.testOnly ? 'Test only' : 'No test-only restriction',
    'Template ' + plan.templateRevision + ' · SHA-256 ' + hash,
  ].join('\n');
  const elicitation = { kind:'confirm', question:'Approve ' + plan.id + ' version ' + plan.version + '?',
    display, approve:'Approve version', decline:'Decline' };
  await run.send('turn',{v:1,turn:{kind:'question',id,goal:goal.id,secret:false,elicitation}},state=>({...state,pending}));
  const event = await run.next(deadline);
  if (event.kind !== 'answer' || event.question.fingerprint !== hash || event.answer.turn !== id) return false;
  run.update(state=>({...state,pending:null}));
  return 'yes' in event.answer && event.answer.yes === true;
}

async function perform(run: Flow, action: Action, deadline: number) {
  if (!Number.isFinite(deadline) || Date.now() >= deadline) return 'TRANSFER_REFUSED';
  const initial = await action.load();
  const { runtime, spec } = initial;
  const candidate = review(spec,runtime.binding,runtime.isolation);
  if (run.state.userId !== spec.owner || run.state.orgId !== spec.organization ||
      run.state.projectId !== spec.project || run.state.purpose !== 'setup' || run.state.pending) return 'TRANSFER_REFUSED';
  const decision = await runtime.decision(candidate);
  if (!decision || decision.id !== candidate.id || decision.version !== candidate.version || decision.hash !== candidate.hash) return 'SPEC_CHANGED';
  if (decision.status === 'draft') {
    if (!await confirm(run,candidate,deadline)) return 'DECLINED';
    if (Date.now() >= deadline || !await action.approve(candidate)) return 'SPEC_CHANGED';
    const goal = { ...reviewGoal, status: 'succeeded' } as const;
    await run.send('turn', {v:1,turn:{kind:'goal',goal,goals:[goal]}});
  } else if (decision.status !== 'approved') return 'APPROVAL_REQUIRED';

  const attempt = async () => {
    const current = await action.load();
    const checked = review(current.spec,current.runtime.binding,current.runtime.isolation);
    if (checked.hash !== candidate.hash || Date.now() >= deadline) return 'SPEC_CHANGED';
    return execute(current.spec,{
      ...current.runtime,
      transfer: grant => Date.now() >= deadline ? Promise.resolve('refused') : current.runtime.transfer(grant),
    });
  };
  const first = await attempt();
  if (first !== 'SIGN_IN_REQUIRED') return first;
  if (Date.now() >= deadline || !await action.authenticate(candidate,run,deadline)) return 'SIGN_IN_REQUIRED';
  return attempt();
}

/** Use the existing conversation only for interactive work. Autonomous calls can use execute directly. */
export async function runInFlow(run: Flow, action: Action, deadline: number) {
  const code = await perform(run,action,deadline).catch(() => 'TRANSFER_REFUSED' as const);
  const stored = code === 'SAVED';
  const ended = await run.end(stored ? 'succeeded' : code === 'DECLINED' ? 'cancelled' : 'failed',
    { connector:true, stored, tested:false, deployed:false },stored ? undefined : code);
  return {code,ended};
}
