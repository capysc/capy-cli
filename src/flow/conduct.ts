/**
 * Conducts one flow once Keep is open. It alone holds the sign-in and any new credential, and it does what the agent
 * asks: send a request, ask the person a question, and save everything after one approval.
 */
import { EventEmitter, on } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { ConversationStop } from '../conversation/engine';
import type { Goal } from '../conversation/protocol';
import { FlowRuntimeError } from '../errors/flowRuntimeError';
import { passes, type leasedFlow } from './leasedFlow';
import { scrub } from '../utils/scrub';
import { fitsEnding, MAX_COMMAND_BYTES, readCommand, type Ask, type Fetch, type FlowCommand, type Save } from './commands';
import { codeOf } from './codeOf';
import type { Found, Proposal } from './findConnector';
import { HoldRefusal, type heldValue, type HeldValue } from './heldValue';
import type { FlowPlan } from './plan';
import { close, enter, pending } from './progress';
import { askEdited, askText, askYes, FlowEnd, FlowStopped, signInPerson } from './question';
import { FlowStatus, type FlowRecord, type Leftover } from './record';
import { checkRequest, RequestRefusal, sendRequest, type Access } from './request';
import { signIn } from './signIn';

type Row = Readonly<Record<string, unknown>>;
type State = Readonly<{ goals: readonly Goal[]; revision: number; answers: ReadonlyMap<string, string>;
  /** The last request in the current step failed. */
  failed: boolean }>;
type Outcome = Readonly<{ status: FlowStatus.Saved | FlowStatus.Declined | FlowStatus.Failed; code?: string; saved: readonly string[]; leftover: readonly Leftover[] }>;
/** What a checked command will do. `act` runs once the step has moved, so an error in it never loses the step. */
type Work = Readonly<{ status: FlowStatus; act: (state: State) => Promise<Readonly<{ reply: Row; answer?: string; outcome?: Outcome }>>; last?: true }>;

/** One value to write. `credential` is present when Capy received it from the provider. */
export type Saved = Readonly<{ name: string; value: string; credential?: HeldValue }>;
export type Session = Readonly<{
  /** Names this flow, so a retried proposal is not made twice. */
  id: string;
  plan: FlowPlan;
  release: Found & Readonly<{ instance?: string }>;
  branch: string; projectName: string;
  /** Keep's page that a provider sends the person back to. */
  redirect: string;
  conversation: ReturnType<typeof leasedFlow>;
  openBy: number; deadline: number;
  held: readonly (Readonly<{ name: string }> & ReturnType<typeof heldValue>)[];
  propose: (release: Found, request: string) => Promise<Proposal>;
  isApproved: (id: string, release: Found) => Promise<boolean>;
  save: (values: readonly Saved[]) => Promise<void>;
  record: (facts: Pick<FlowRecord, 'revision' | 'status' | 'steps' | 'held' | 'terminal'> & Partial<FlowRecord>) => void;
  /** Where the agent's commands arrive. */
  socket: string;
}>;

type SignOut = () => Promise<boolean>;
const fail = (code: string): never => { throw new FlowRuntimeError(code); };
/** The approval is one sealed record, and the service takes at most 64 KB a record. */
const MAX_CODE_BYTES = 24_000;
/** Errors that end the flow. Anything else is told to the agent, who can try something different. */
const ends = (error: unknown) => error instanceof FlowStopped || error instanceof ConversationStop;

function commandFrom(client: Socket): Promise<unknown> {
  return new Promise((done, reject) => {
    const refuse = () => reject(new FlowRuntimeError('INVALID_FLOW_COMMAND'));
    const read = (before: Buffer) => client.once('data', (more: Buffer) => {
      const bytes = Buffer.concat([before, more]);
      if (bytes.length > MAX_COMMAND_BYTES) return refuse();
      const end = bytes.indexOf('\n');
      if (end < 0) return read(bytes);
      try { return done(JSON.parse(bytes.subarray(0, end).toString('utf8'))); } catch { return refuse(); }
    });
    client.once('close', refuse);
    read(Buffer.alloc(0));
  });
}

const opening = (plan: FlowPlan): State => ({ goals: pending(plan.steps), revision: 1, answers: new Map(), failed: false });

export async function conduct(session: Session): Promise<void> {
  const { plan, release, branch, projectName, redirect, conversation, openBy, deadline, held, socket } = session;
  const { connector } = release;
  const { flow: keep, leased } = conversation;
  const holding = (): readonly Leftover[] => held.flatMap(h => {
    try { const value = h.read(); return value ? [{ name: h.name, made: value.made }] : []; } catch { return []; }
  });
  const unconfirmed = () => held.flatMap(({ name, unconfirmed: madeAs }) => {
    const made = madeAs();
    return made === null ? [] : [{ name, made }];
  });
  const record = (state: State, status: FlowStatus, more: Partial<FlowRecord> = {}) => {
    const doubtful = unconfirmed();
    return session.record({ revision: state.revision, status, steps: state.goals, held: holding().map(({ name }) => name), terminal: false,
      ...(doubtful.length ? { unconfirmed: doubtful } : {}), ...more });
  };

  const progress = (goals: readonly Goal[], opening: Row = {}) =>
    ({ v: 1, turn: { kind: 'goal', flowContract: 1, goal: goals.findLast(g => g.status !== 'pending'), goals, ...opening } });
  const show = async (goals: readonly Goal[], opening?: Row) => { await keep.send('turn', progress(goals, opening)); };
  const move = async (state: State, step: string, status: FlowStatus): Promise<State> => {
    const goals = enter(state.goals, step, state.failed);
    const same = state.goals.some(g => g.id === step && g.status === 'started');
    const next = { ...state, goals, revision: state.revision + 1, failed: same && state.failed };
    if (goals.some((g, i) => g.status !== state.goals[i].status)) await show(goals);
    record(next, status);
    return next;
  };

  const askRemoved = async (step: string, doubtful: readonly Leftover[]) => {
    const names = Array.from(new Set(doubtful.map(({ made }) => '“' + made + '”'))).join(', ');
    const answer = await askText(keep, deadline, step, { kind: 'choose', id: 'removed-' + keep.nextNumber,
      question: 'An earlier try may have left a key named ' + names + ' in ' + connector.label + ' that Capy never received. If it’s there, delete it before making a new one.', // COPY-FLAG
      options: [{ value: 'removed', label: 'I deleted it, or it isn’t there' }, { value: 'kept', label: 'Don’t make a new key' }] }, 'choice'); // COPY-FLAG
    return answer === 'removed';
  };

  const fetching = (command: Fetch, access: Access): Work => {
    const { step, save, made, again, ...request } = command;
    const names = Object.values(save);
    const wanted = held.filter(h => names.includes(h.name));
    checkRequest({ ...request, save }, access, plan.save);
    const doubtful = unconfirmed().filter(({ name }) => names.includes(name));
    if (doubtful.length && !again) return fail(HoldRefusal.Unconfirmed);
    const already = wanted.filter(h => h.unconfirmed() === null && h.read() !== null);
    // This flow already made this credential. Asking again would make a second one.
    if (names.length && already.length === names.length)
      return { status: FlowStatus.Ready, act: async () => ({ reply: { ok: true, reused: true, held: names } }) };
    if (already.length) return fail('CREDENTIAL_ALREADY_HELD');
    return { status: doubtful.length ? FlowStatus.Person : FlowStatus.Working, act: async state => {
      // Only the person can see whether it exists, so only the person can clear the doubt.
      if (doubtful.length && !await askRemoved(step, doubtful)) return fail(HoldRefusal.Unconfirmed);
      wanted.forEach(h => h.forget());
      wanted.forEach(h => h.request(made ?? h.name));
      // If this process dies while the provider answers, its record still says what may exist there.
      if (wanted.length) record(state, FlowStatus.Working);
      const { status, hidden, body, missing, held: values } = await sendRequest({ ...request, save }, access, plan.save);
      Object.entries(values).forEach(([name, value]) => wanted.find(h => h.name === name)?.hold({ value, made: made ?? name,
        source: Object.keys(save).find(path => save[path] === name) ?? '' }));
      // The provider said no, so nothing was made. A server error proves nothing and keeps the mark.
      if (status >= 400 && status < 500) wanted.forEach(h => h.forget());
      if (missing) return { reply: { ok: false, status, code: RequestRefusal.MissingValue, fields: missing } };
      const ok = status < 400;
      return { reply: { ok, status, ...(ok ? {} : { code: 'PROVIDER_REFUSED' }), ...(names.length && ok ? { held: names } : {}),
        ...(hidden ? { hidden } : { body }) } };
    } };
  };

  const asking = (state: State, { step, question, options }: Ask): Work => {
    const before = state.answers.get(JSON.stringify([step, question, options]));
    if (before !== undefined) return { status: FlowStatus.Ready, act: async () => ({ reply: { ok: true, answer: before } }) };
    return { status: FlowStatus.Person, act: async () => {
      const answer = await askText(keep, deadline, step, { kind: 'choose', id: 'choose-' + keep.nextNumber, question, options }, 'choice');
      return options.some(o => o.value === answer) ? { answer, reply: { ok: true, answer } } : fail('INVALID_ANSWER');
    } };
  };

  const saving = ({ step, values, endings, code }: Save): Work => {
    const secrets = held.flatMap(h => { const value = h.read(); return value ? [{ name: h.name, ...value }] : []; });
    const given = Object.entries(values);
    if (given.some(([name]) => !plan.save.includes(name) || secrets.some(s => s.name === name)) ||
        plan.save.some(name => !Object.hasOwn(values, name) && !secrets.some(s => s.name === name))) return fail('VALUES_INCOMPLETE');
    // These are shown to the person and came through the agent, so a secret must never arrive this way.
    if (given.some(([, value]) => scrub(value) !== value)) return fail('SECRET_IN_VALUE');
    // The agent's own account of how it did this. It is kept in the flow's encrypted history, in the approval's entry.
    const used = scrub(code, secrets.map(s => s.value));
    if (Buffer.byteLength(JSON.stringify(used)) > MAX_CODE_BYTES) return fail('CODE_TOO_LONG');
    const act = async () => {
      const edits = await askEdited(keep, deadline, step, { kind: 'save', id: 'save', service: connector.service, branch, values: plan.save.map(name => {
        const secret = secrets.find(s => s.name === name);
        return secret ? { name, made: secret.made } : { name, value: values[name], ...(endings[name] ? { ending: endings[name] } : {}) };
      }), code: used });
      if (!edits) {
        const answer = { code: FlowEnd.Declined, saved: [], leftover: holding() };
        return { reply: { ok: false, ...answer }, outcome: { status: FlowStatus.Declined, ...answer } as const };
      }
      const changed = Object.keys(edits);
      if (changed.some(name => !Object.hasOwn(values, name) || !fitsEnding(edits[name], endings[name]))) return fail('INVALID_ANSWER');
      await session.save(plan.save.map(name => {
        const credential = secrets.find(s => s.name === name);
        return { name, value: credential?.value ?? edits[name] ?? values[name], ...(credential ? { credential } : {}) };
      }));
      // The agent learns which values the person changed, not what they typed.
      return { reply: { ok: true, saved: plan.save, ...(changed.length ? { changed } : {}) }, outcome: { status: FlowStatus.Saved, saved: plan.save, leftover: [] } as const };
    };
    return { status: FlowStatus.Person, act, last: true };
  };

  /** Until sign-ins are kept between flows, each one ends with its flow. Says so when the provider didn't confirm it. */
  const finish = async (state: State, outcome: Outcome, signOut: SignOut = async () => true): Promise<Row> => {
    const left = { ...(outcome.leftover.length ? { leftover: outcome.leftover } : {}), ...(await signOut() ? {} : { signedOut: false } as const) };
    const result = { [FlowStatus.Saved]: 'succeeded', [FlowStatus.Declined]: 'cancelled', [FlowStatus.Failed]: 'failed' } as const;
    const goals = close(state.goals, result[outcome.status]);
    record({ ...state, goals, revision: state.revision + 1 }, outcome.status, { terminal: true, held: [], saved: outcome.saved,
      ...(outcome.code ? { code: outcome.code } : {}), ...left });
    held.forEach(h => h.forget());
    // One try each. The flow is over and recorded, so the agent's answer never waits for Keep to be back.
    if (goals.some(g => g.status !== 'pending')) await leased(run => run.send('turn', progress(goals))).catch(() => undefined);
    await leased(run => run.end(result[outcome.status], { saved: outcome.saved, project: { name: projectName }, branch: { name: branch } }, outcome.code)).catch(() => false);
    return left;
  };
  const failed = (error: unknown): Outcome => {
    const stopped = error instanceof FlowStopped || (error instanceof ConversationStop && error.code === 'CONVERSATION_ENDED');
    return { status: stopped ? FlowStatus.Declined : FlowStatus.Failed, code: codeOf(error), saved: [], leftover: holding() };
  };

  const approve = async (step: string): Promise<string> => {
    if (release.instance) return release.instance;
    const proposal = await session.propose(release, session.id);
    if (!await askYes(keep, deadline, step, { kind: 'connector-version', id: 'connector', proposal })) throw new FlowStopped(FlowEnd.Declined);
    // The service decides whether it was approved. The answer alone is not enough.
    return await session.isApproved(proposal.id, release) ? proposal.id : fail('CONNECTOR_NOT_APPROVED');
  };

  const events = new EventEmitter();
  const queue = on(events, 'command');
  type Waiting = Readonly<{ command: FlowCommand; reply: (row: Row) => void }>;
  // A command still waiting its turn when the flow ends is hung up on. The flow's record says how it ended.
  const over = new AbortController();
  const server = createServer(client => {
    client.on('error', () => client.destroy());
    over.signal.addEventListener('abort', () => { if (!client.writableEnded) client.destroy(); });
    const reply = (value: Row) => { if (!client.destroyed) client.end(JSON.stringify(value)); };
    commandFrom(client).then(readCommand).then(command => events.emit('command', { command, reply } satisfies Waiting),
      error => reply({ ok: false, code: codeOf(error) }));
  });

  const perform = async (state: State, command: FlowCommand, access: Access) => {
    const work = (): Work => {
      if (command.do === 'fetch') return fetching(command, access);
      return command.do === 'ask' ? asking(state, command) : saving(command);
    };
    const { status, act, last } = work();
    const next = await move(state, command.step, status);
    const done = await act(next).catch((error: unknown) => ({ reply: { ok: false, code: codeOf(error) }, answer: undefined,
      // Keep takes nothing after the final approval, so a failed save ends the flow.
      ...(last || ends(error) ? { outcome: failed(error) } : {}) }));
    if (!done.outcome) record(next, FlowStatus.Ready);
    const after = { ...next, failed: command.do === 'ask' ? next.failed : !done.reply.ok };
    const key = command.do === 'ask' ? JSON.stringify([command.step, command.question, command.options]) : '';
    return { ...done, state: done.answer === undefined ? after : { ...after, answers: new Map([...next.answers, [key, done.answer]]) } };
  };

  /** Stops the flow if the person closed the page or time ran out. The clock starts once the lease is held, so a slow connection still gets its read. */
  const stillOpen = async (): Promise<void> => {
    if (Date.now() >= deadline) throw new FlowStopped(FlowEnd.Expired);
    const event = await leased(run => run.next(Date.now() + 500)).catch((error: unknown) => {
      // It must not cost the person a key that was already made.
      throw passes(error) ? new FlowRuntimeError(codeOf(error)) : error;
    });
    if (event.kind === 'ended') throw new FlowStopped(event.outcome === 'expired' ? FlowEnd.Expired : FlowEnd.Closed);
  };

  // One command at a time, in the order they arrive. A closed page is noticed between commands and before each one.
  const serve = async (state: State, access: Access, signOut: SignOut, next = queue.next()): Promise<unknown> => {
    const got = await Promise.race([next, new Promise<undefined>(done => setTimeout(done, 15_000, undefined))]);
    if (!got) {
      const stopped = await stillOpen().then(() => null, (error: unknown) => ends(error) ? failed(error) : null);
      return stopped ? finish(state, stopped, signOut) : serve(state, access, signOut, next);
    }
    const [{ command, reply }] = got.value as readonly [Waiting];
    const done = await stillOpen().then(() => perform(state, command, access)).catch((error: unknown) =>
      ({ state, reply: { ok: false, code: codeOf(error) }, outcome: ends(error) ? failed(error) : undefined }));
    if (done.outcome) return reply({ ...done.reply, ...await finish(done.state, done.outcome, signOut) });
    reply(done.reply);
    return serve(done.state, access, signOut);
  };

  const first = opening(plan);
  record(first, FlowStatus.Person);
  const run = async (): Promise<unknown> => {
    const hello = await keep.next(Math.min(deadline, openBy));
    if (hello.kind !== 'hello') return finish(first, failed(new FlowRuntimeError('CONVERSATION_NOT_OPENED')));
    const [{ id: step }] = plan.steps;
    const started: State = { ...first, goals: enter(first.goals, step), revision: 2 };
    await show(started.goals, { flowPlan: plan });
    record(started, FlowStatus.Person);
    try {
      const instance = await approve(step);
      const { access, signOut } = await signIn(connector, redirect,
        signInPerson(keep, deadline, step, { connector: instance, version: connector.version, hash: release.hash }));
      try {
        await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(socket, done); });
        const ready = { ...started, revision: 3 };
        record(ready, FlowStatus.Ready);
        return await serve(ready, access, signOut);
      } catch (error) {
        return await finish(started, failed(error), signOut);
      }
    } catch (error) {
      return finish(started, failed(error));
    }
  };
  await run().finally(() => { over.abort(); server.close(); });
}
