import { openedForWrite } from './writeRequest';
import { isDeepStrictEqual } from 'node:util';
import { ConversationRun, ConversationStop, writeDigest, type EngineDeps, type Event } from '../conversation/engine';
import type { ConversationState } from '../conversation/recovery';

type Flow = Pick<ConversationRun, 'state' | 'nextNumber' | 'send' | 'next' | 'update' | 'end'>;

// A lease bounds one transport wait, never the time the user gets to decide.
// Only the read is repeated. In particular no PTY, provider request, prompt,
// or approved write is replayed when a lease rolls over.
export async function waitForAnswer(
  deadline: number,
  now: () => number,
  read: (until: number) => Promise<Event>,
): Promise<Event> {
  const start = now();
  if (!Number.isFinite(deadline) || start >= deadline) return { kind: 'timeout' };
  const until = Math.min(start + 240_000, deadline);
  const event = await read(until);
  if (event.kind !== 'timeout' || until === deadline || now() < until) return event;
  return waitForAnswer(deadline, now, read);
}

export function leasedFlow(deps: EngineDeps, state: ConversationState) {
  const { store } = deps;
  const { userId, id } = state;
  const current = () => {
    const value = store.load(userId, id);
    if (!value) throw new ConversationStop('CONVERSATION_NOT_FOUND', true);
    if (
      value.id !== id ||
      value.userId !== userId ||
      value.projectId !== state.projectId ||
      value.orgId !== state.orgId ||
      value.folder !== state.folder ||
      value.purpose !== state.purpose ||
      !isDeepStrictEqual(value.writeRequest, state.writeRequest) ||
      (state.writeRequest && value.pagePub && !openedForWrite(value)) ||
      value.cliPub !== state.cliPub
    )
      throw new ConversationStop('CONVERSATION_REFUSED', false);
    return value;
  };
  const leased = async <T>(operation: (run: ConversationRun) => Promise<T>) => {
    const run = await ConversationRun.start(deps, state, 300);
    try {
      current();
      return await operation(run);
    } finally {
      await run.release();
    }
  };
  const next = async (deadline: number) => {
    const before = current();
    const read = (until: number) =>
      leased(async (run) => {
        if (
          !isDeepStrictEqual(run.state.pending, before.pending) ||
          run.state.received < before.received ||
          run.state.sent !== before.sent
        )
          throw new ConversationStop('CONVERSATION_REFUSED', false);
        const event = await run.next(until);
        // The engine holds accepted counters in memory until update. Commit
        // them under this lease, without persisting the answer or its contents.
        if (event.kind === 'answer') {
          const effect = 'effect' in event.answer ? event.answer.effect : undefined;
          if (effect !== before.pending?.effect ||
              (effect && (!state.writeRequest || event.secret || !openedForWrite(run.state))))
            throw new ConversationStop('CONVERSATION_REFUSED', false);
          run.update((s) => ({ ...s, pending: null }));
        }
        return event;
      });
    return waitForAnswer(deadline, deps.now ?? Date.now, read);
  };
  const flow: Flow = {
    get state() {
      return current();
    },
    get nextNumber() {
      return current().sent + 1;
    },
    next,
    send: (...args) => leased((run) => run.send(...args)),
    end: (...args) => leased((run) => run.end(...args)),
    // Existing question helpers acknowledge after next(). The marker was
    // cleared atomically above. No other state edits belong to this adapter.
    update: (change) => {
      const before = current();
      if (before.pending || !isDeepStrictEqual(change(before), before))
        throw new ConversationStop('CONVERSATION_REFUSED', false);
    },
  };
  // A lease also permits draining an ended conversation. Require live service
  // authority again immediately before each scoped effect, including after a
  // long provider call or a conflict decision. This check never grants access.
  const writeCheck = async (deadline: number) => {
    const request = state.writeRequest;
    if (!request || !deps.api.writeCheck) throw new ConversationStop('CONVERSATION_REFUSED', false);
    const active = () => {
      const value = current();
      const now = (deps.now ?? Date.now)();
      if (value.pending || !openedForWrite(value) || value.purpose !== request.action ||
          value.orgId !== request.organization || value.projectId !== request.project)
        throw new ConversationStop('CONVERSATION_REFUSED', false);
      if (!Number.isFinite(deadline) || now >= deadline || ConversationRun.expiredCode(value, now))
        throw new ConversationStop('CONVERSATION_EXPIRED', false);
    };
    active();
    const digest = writeDigest(request);
    if (!digest) throw new ConversationStop('CONVERSATION_REFUSED', false);
    await deps.api.writeCheck(id, { write_digest: digest, project_id: request.project, branch: request.branch });
    active();
  };
  return { flow, leased, writeCheck } as const;
}
