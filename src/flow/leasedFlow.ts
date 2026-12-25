import { isDeepStrictEqual } from 'node:util';
import { ConversationRun, ConversationStop, type EngineDeps, type Event } from '../conversation/engine';
import { ConversationApiError, type ConversationApi } from '../conversation/api';
import type { ConversationState } from '../conversation/recovery';
import { CapyError, ERROR_CODES } from '../types/index';

type Flow = Pick<ConversationRun, 'state' | 'nextNumber' | 'send' | 'next' | 'update' | 'end'>;

type Engine = Pick<EngineDeps, 'api' | 'sleep' | 'now'>;
const LEASE_TAKEN = 'CONVERSATION_LEASE_INVALID';
const RETRY_MS = 1000;
/** The longest value Keep sends. */
const MAX_SECRET_CHARS = 16_384;
/** The service is busy, briefly down or out of reach, or an earlier lease hasn't lapsed. It says nothing about the page. */
export const passes = (error: unknown): boolean => {
  if (error instanceof ConversationApiError || error instanceof ConversationStop)
    return error.code === LEASE_TAKEN || error.status === 429 || (error.status ?? 0) >= 500;
  return error instanceof CapyError && error.code === ERROR_CODES.NETWORK_ERROR;
};

/**
 * The conversation's own calls, repeated through a brief failure. Each is safe to repeat: a read changes nothing, and the
 * service recognizes a record it already has. Provider requests and the save never come through here.
 */
function steady(engine: Engine, until: number): ConversationApi {
  const { api, now = Date.now, sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)) } = engine;
  const again = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (error) {
      if (!passes(error) || now() + RETRY_MS >= until) throw error;
    }
    await sleep(RETRY_MS);
    return again(call);
  };
  // An outage can outlast the lease, and a record needs a live one.
  const post: ConversationApi['post'] = (id, record, leaseId) => api.post(id, record, leaseId).catch(async (error: unknown) => {
    if (!(error instanceof ConversationApiError) || error.code !== LEASE_TAKEN) throw error;
    const fresh = await api.lease(id, 30);
    return api.post(id, record, fresh.leaseId).finally(() => api.release(id, fresh.leaseId).catch(() => undefined));
  });
  return { ...api,
    lease: (...args) => again(() => api.lease(...args)),
    read: (...args) => again(() => api.read(...args)),
    post: (...args) => again(() => post(...args)) };
}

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
  const engine: EngineDeps = { validateDashboardValue: (_turn, _name, value) => value.length > 0 && value.length <= MAX_SECRET_CHARS, ...deps };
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
  const under = (using: EngineDeps) => async <T>(operation: (run: ConversationRun) => Promise<T>) => {
    const run = await ConversationRun.start(using, state, 300);
    try {
      current();
      return await operation(run);
    } finally {
      await run.release();
    }
  };
  /** One try. A check before a provider request must fail rather than wait. */
  const leased = under(engine);
  /** For what the person is shown and asked. A brief failure there must not cost them a key that was already made. */
  const lasting = under({ ...engine, api: steady(deps, Date.parse(state.endsAt)) });
  const next = async (deadline: number) => {
    const before = current();
    const read = (until: number) =>
      lasting(async (run) => {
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
          run.update((s) => ({ ...s, pending: null, secretSince: null }));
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
    send: (...args) => lasting((run) => run.send(...args)),
    end: (...args) => lasting((run) => run.end(...args)),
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
export async function waitForPage(engine:Engine,id:string,openBy:number):Promise<boolean> {
  const now = engine.now ?? Date.now;
  const remaining = openBy-now();
  if (!Number.isFinite(remaining) || remaining <= 0) return false;
  const page = await steady(engine,openBy).read(id,0,Math.min(remaining,25000));
  if (page.state !== 'active') return false;
  if (page.records.length) return now() < openBy;
  const pause = Math.min(750,Math.max(0,openBy-now()));
  await (engine.sleep ?? (ms=>new Promise<void>(resolve=>setTimeout(resolve,ms))))(pause);
  return waitForPage(engine,id,openBy);
}
