import { isDeepStrictEqual } from 'node:util';
import { ConversationRun, ConversationStop, type EngineDeps, type Event } from '../conversation/engine';
import type { ConversationState } from '../conversation/recovery';

type Flow = Pick<ConversationRun, 'state' | 'nextNumber' | 'send' | 'next' | 'update' | 'end'>;

// A lease bounds one transport wait, never the time the user gets to decide.
// Only the read is repeated. In particular no provider request, prompt,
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
  return { flow, leased } as const;
}

// Wait for the page without spending the interactive lease on an unopened
// link. The read is only a wake-up signal. ConversationRun re-reads and
// authenticates the hello under its lock before any provider operation.
export async function waitForPage(engine:Pick<EngineDeps,'api'|'sleep'|'now'>,id:string,openBy:number):Promise<boolean> {
  const now = engine.now ?? Date.now;
  const remaining = openBy-now();
  if (!Number.isFinite(remaining) || remaining <= 0) return false;
  const page = await engine.api.read(id,0,Math.min(remaining,25000));
  if (page.state !== 'active') return false;
  if (page.records.length) return now() < openBy;
  const pause = Math.min(750,Math.max(0,openBy-now()));
  await (engine.sleep ?? (ms=>new Promise<void>(resolve=>setTimeout(resolve,ms))))(pause);
  return waitForPage(engine,id,openBy);
}
