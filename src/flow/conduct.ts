/**
 * Conducts one flow once Keep is open. It alone holds the sign-in and any new credential, and it does what the agent
 * asks: send a request, ask the person a question, and save everything after one approval.
 */
import { EventEmitter, on } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { ConversationStop } from '../conversation/engine';
import type { Goal, SavedPick } from '../conversation/protocol';
import { FlowRuntimeError } from '../errors/flowRuntimeError';
import { passes, type leasedFlow } from './leasedFlow';
import { scrub } from '../utils/scrub';
import { fitsEnding, MAX_COMMAND_BYTES, readCommand, type Ask, type Copy, type Enter, type Exec, type Fetch, type FlowCommand, type Result, type Save } from './commands';
import { codeOf } from './codeOf';
import type { Found, Proposal } from './findConnector';
import { HoldRefusal, type heldValue, type HeldValue } from './heldValue';
import type { FlowPlan } from './plan';
import type { SavedKeys } from './savedKeys';
import { close, enter, found, pending, type Left } from './progress';
import { askEdited, askSecret, askText, askVersions, askYes, BackToSave, FlowEnd, FlowStopped, pagePerson, PickRefusal, SetManually, signInPerson } from './question';
import { FlowStatus, type FlowRecord, type Leftover } from './record';
import { checkRequest, readOutput, RequestRefusal, sendRequest, takeValues, type Access } from './request';
import type { Choose } from './settle';
import { signIn } from './signIn';
import { mayRequest, mayRun } from './connector';
import { isShown, signInTool, type SignedInTool } from './tool';

type Row = Readonly<Record<string, unknown>>;
type State = Readonly<{ goals: readonly Goal[]; revision: number; answers: ReadonlyMap<string, string>;
  /** What the current step becomes when the flow moves on. */
  left: Left;
  /** The person left the automated steps to give the values themself. */
  manual?: true }>;
type Outcome = Readonly<{ status: FlowStatus.Saved | FlowStatus.Declined | FlowStatus.Failed; code?: string; saved: readonly string[]; leftover: readonly Leftover[] }>;
/** What a checked command will do. `act` runs once the step has moved, so an error in it never loses the step. */
type Work = Readonly<{ status: FlowStatus; act: (state: State) => Promise<Done>; last?: true }>;
type Done = Readonly<{ reply: Row; answer?: string; outcome?: Outcome; reach?: Reach }>;
/** How a signed-in flow reaches the provider: with requests, or through the provider's own tool. */
type Reach = Readonly<{ web: Access; tool?: undefined }> | Readonly<{ tool: SignedInTool }>;

/** One value to write. `credential` is present when Capy received it from the provider or from the person in Keep. */
export type Saved = Readonly<{ name: string; value: string; credential?: HeldValue }>;
export type Session = Readonly<{
  /** Names this flow, so a retried proposal is not made twice. */
  id: string;
  plan: FlowPlan;
  /** Missing when the plan has no connector. */
  release?: Found & Readonly<{ instance?: string }>;
  branch: string; projectName: string;
  /** Keep's page that a provider sends the person back to. */
  redirect: string;
  conversation: ReturnType<typeof leasedFlow>;
  openBy: number; deadline: number;
  held: readonly (Readonly<{ name: string }> & ReturnType<typeof heldValue>)[];
  propose: (release: Found, request: string) => Promise<Proposal>;
  isApproved: (id: string, release: Found) => Promise<boolean>;
  /** Reads a value the person picked from another place in Capy. */
  readPick: (pick: SavedPick) => Promise<string>;
  /** Reads a key the organization saved. */
  readKey: SavedKeys['read'];
  /** Returns the names it saved. For any other name the person kept the value Capy already had. */
  save: (values: readonly Saved[], choose: Choose) => Promise<readonly string[]>;
  record: (facts: Pick<FlowRecord, 'revision' | 'status' | 'steps' | 'held' | 'terminal'> & Partial<FlowRecord>) => void;
  /** Where the agent's commands arrive. */
  socket: string;
  /** Holds a provider tool's sign-in while one of its commands runs. */
  toolFolder: string;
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

const opening = (plan: FlowPlan): State => ({ goals: pending(plan.steps), revision: 1, answers: new Map(), left: 'succeeded' });

export async function conduct(session: Session): Promise<void> {
  const { plan, release, branch, projectName, redirect, conversation, openBy, deadline, held, socket, toolFolder } = session;
  const connector = release?.connector;
  const { flow: keep, leased } = conversation;
  const kept = held.map(h => ({ name: h.name, value: () => { try { return h.read(); } catch { return null; } } }));
  const planned = plan.save.map(v => v.name);
  /** What this flow made at the provider. A value it only read, or one the person gave, leaves nothing behind. */
  const holding = (): readonly Leftover[] => kept.flatMap(({ name, value }) => {
    const credential = value();
    return credential?.created ? [{ name, made: credential.made ?? name }] : [];
  });
  const entered = () => kept.filter(({ value }) => value()?.entered).map(({ name }) => name);
  const unconfirmed = () => held.flatMap(({ name, unconfirmed: madeAs }) => {
    const made = madeAs();
    return made === null ? [] : [{ name, made }];
  });
  const record = (state: State, status: FlowStatus, more: Partial<FlowRecord> = {}) => {
    const doubtful = unconfirmed();
    const given = more.terminal ? [] : entered();
    return session.record({ revision: state.revision, status, steps: state.goals, held: holding().map(({ name }) => name), terminal: false,
      ...(state.manual ? { manual: true } : {}), ...(given.length ? { entered: given } : {}), ...(doubtful.length ? { unconfirmed: doubtful } : {}), ...more });
  };

  const progress = (goals: readonly Goal[], opening: Row = {}) =>
    ({ v: 1, turn: { kind: 'goal', flowContract: 1, goal: goals.findLast(g => g.status !== 'pending'), goals, ...opening } });
  const show = async (goals: readonly Goal[], opening?: Row) => { await keep.send('turn', progress(goals, opening)); };
  const move = async (state: State, step: string, status: FlowStatus): Promise<State> => {
    const goals = enter(state.goals, step, state.left);
    const same = state.goals.some(g => g.id === step && g.status === 'started');
    const next = { ...state, goals, revision: state.revision + 1, left: same ? state.left : 'succeeded' as const };
    if (goals.some((g, i) => g.status !== state.goals[i].status)) await show(goals);
    record(next, status);
    return next;
  };

  const askRemoved = async (step: string, doubtful: readonly Leftover[]) => {
    const names = Array.from(new Set(doubtful.map(({ made }) => '“' + made + '”'))).join(', ');
    const answer = await askText(keep, deadline, step, { kind: 'choose', id: 'removed-' + keep.nextNumber,
      question: 'An earlier try may have left a key named ' + names + ' in ' + (connector?.label ?? 'the provider') + ' that Capy never received. If it’s there, delete it before making a new one.', // COPY-FLAG
      options: [{ value: 'removed', label: 'I deleted it, or it isn’t there' }, { value: 'kept', label: 'Don’t make a new key' }] }, 'choice'); // COPY-FLAG
    return answer === 'removed';
  };

  /** Takes a value straight from the person. Asks again when the one they picked could not be read. */
  const take = async (step: string, name: string, how: Pick<Enter, 'service' | 'find'>, problem?: PickRefusal): Promise<void> => {
    const { service = connector?.service, find } = how;
    const given = await askSecret(keep, deadline, step, { kind: 'secret', id: 'enter-' + keep.nextNumber, ...(problem ? { problem } : {}),
      fields: [{ name, ...(service ? { service } : {}), ...(find ? { find } : {}) }] }, name);
    const read = 'pick' in given ? await session.readPick(given.pick).then(value => ({ value }), (error: unknown) =>
      Object.values(PickRefusal).find(code => code === codeOf(error)) ?? Promise.reject(error)) : given;
    if (typeof read === 'string') return take(step, name, how, read);
    held.find(h => h.name === name)?.hold({ value: read.value, created: false, source: '', entered: 'pick' in given ? 'existing' : 'typed' });
  };
  /** Keep takes one value at a time. */
  const takeMissing = async (step: string): Promise<void> => {
    const missing = held.find(h => h.read() === null);
    if (!missing) return;
    await take(step, missing.name, { find: plan.find?.[missing.name] });
    return takeMissing(step);
  };

  const entering = ({ step, variable, ...how }: Enter): Work => {
    const target = held.find(h => h.name === variable) ?? fail(RequestRefusal.Variable);
    const before = target.read();
    const reply = { ok: true, entered: [variable] };
    if (before?.entered) return { status: FlowStatus.Ready, act: async () => ({ reply }) };
    if (before) return fail('CREDENTIAL_ALREADY_HELD');
    return { status: FlowStatus.Person, act: async () => { await take(step, variable, how); return { reply }; } };
  };

  const copying = ({ variable, service, label }: Copy): Work => {
    // It would put the key straight back where it came from.
    if (plan.savedKey) return fail('SAVED_KEY_NOT_ALLOWED');
    const target = held.find(h => h.name === variable) ?? fail(RequestRefusal.Variable);
    const before = target.read();
    const reply = { ok: true, copied: [variable] };
    if (before?.savedKey?.service === service && before.savedKey.label === label) return { status: FlowStatus.Ready, act: async () => ({ reply }) };
    if (before) return fail('CREDENTIAL_ALREADY_HELD');
    return { status: FlowStatus.Working, act: async () => {
      const { key, value } = await session.readKey(service, label);
      target.hold({ value, created: false, source: '', savedKey: key });
      return { reply };
    } };
  };

  type Got = Readonly<{ reply: Row; held: Readonly<Record<string, string>>; ok: boolean; refused: boolean; reach?: Reach }>;
  /** Asks the provider for something. With `made`, whatever is asked for is new, and is never asked for twice by accident. */
  const getting = ({ step, save, made, again }: Pick<Fetch, 'step' | 'save' | 'made' | 'again'>, get: () => Promise<Got>): Work => {
    const names = Object.values(save);
    const wanted = held.filter(h => names.includes(h.name));
    const doubtful = unconfirmed().filter(({ name }) => names.includes(name));
    if (doubtful.length && !again) return fail(HoldRefusal.Unconfirmed);
    // A value it only read can be read again.
    const already = wanted.filter(h => { const value = h.unconfirmed() === null ? h.read() : null; return value?.created || value?.entered || value?.savedKey; });
    // This flow already made this credential. Asking again would make a second one.
    if (names.length && already.length === names.length && already.every(h => h.read()?.created))
      return { status: FlowStatus.Ready, act: async () => ({ reply: { ok: true, reused: true, held: names } }) };
    if (already.length) return fail('CREDENTIAL_ALREADY_HELD');
    return { status: doubtful.length ? FlowStatus.Person : FlowStatus.Working, act: async state => {
      // Only the person can see whether it exists, so only the person can clear the doubt.
      if (doubtful.length && !await askRemoved(step, doubtful)) return fail(HoldRefusal.Unconfirmed);
      wanted.forEach(h => h.forget());
      if (made) wanted.forEach(h => h.request(made));
      // If this process dies while the provider answers, its record still says what may exist there.
      if (made && wanted.length) record(state, FlowStatus.Working);
      const { reply, held: values, ok, refused, reach } = await get();
      Object.entries(values).forEach(([name, value]) => wanted.find(h => h.name === name)?.hold({ value, created: made !== undefined, ...(made === undefined ? {} : { made }),
        source: Object.keys(save).find(path => save[path] === name) ?? '' }));
      // The provider said no, so nothing was made. Any other failure proves nothing and keeps the mark.
      if (refused) wanted.forEach(h => h.forget());
      return { reply: { ok, ...reply, ...(names.length && ok ? { held: names } : {}) }, ...(reach ? { reach } : {}) };
    } };
  };

  const fetching = (command: Fetch, reach: Reach | null): Work => {
    if (!reach) return fail('NO_PROVIDER_SIGN_IN');
    const web = reach.tool ? (reach.tool.web ?? fail('USE_FLOW_EXEC'))() : reach.web;
    const { step, made, again, ...request } = command;
    const url = checkRequest(request, web, planned);
    // When several listed requests match, the one that creates counts.
    const creates = web.requests && mayRequest(request.method, url, web.requests.filter(r => r.creates));
    // The connector knows whether this makes something new. Without a name and a place to keep it, nobody could find it again.
    if (creates && (made === undefined || !Object.keys(request.save).length)) return fail('CREDENTIAL_NAME_REQUIRED');
    if (creates === false && made !== undefined) return fail('CREDENTIAL_NOT_NEW');
    return getting(command, async () => {
      const { status, hidden, body, missing, held: values } = await sendRequest(request, web, planned);
      const ok = status < 400 && !missing;
      const code = missing ? { code: RequestRefusal.MissingValue, fields: missing } : { ...(ok ? {} : { code: 'PROVIDER_REFUSED' }),
        ...(hidden ? { hidden } : { body }) };
      return { ok, held: values, refused: status >= 400 && status < 500, reply: { status, ...code } };
    });
  };

  const running = (command: Exec, reach: Reach | null): Work => {
    if (!reach) return fail('NO_PROVIDER_SIGN_IN');
    if (!reach.tool || !connector?.tool) return fail('USE_FLOW_FETCH');
    const { tool } = reach;
    const { args, save } = command;
    const { show, tool: { name, run } } = connector;
    if (command.tool !== name) return fail('TOOL_NOT_ALLOWED');
    const rule = run.find(r => mayRun(args, [r])) ?? fail('COMMAND_NOT_ALLOWED');
    const names = Object.values(save);
    // The connector knows whether this makes something new. An agent that is wrong about it could make a key twice.
    if (names.length && rule.creates !== (command.made !== undefined)) return fail(rule.creates ? 'CREDENTIAL_NAME_REQUIRED' : 'CREDENTIAL_NOT_NEW');
    if (names.some(v => !planned.includes(v)) || new Set(names).size !== names.length) return fail(RequestRefusal.Variable);
    return getting(command, async () => {
      const { exit, stdout, next } = await tool.exec(args);
      // An exit code can't tell a refusal from a failure halfway, so a new credential stays in doubt.
      if (exit !== 0) return { ok: false, held: {}, refused: false, reply: { exit, code: 'PROVIDER_REFUSED', hidden: true }, reach: { tool: next } };
      const { parsed, held: values, missing } = takeValues(stdout, save, names.length ? readOutput : undefined);
      if (missing) return { ok: false, held: {}, refused: false, reply: { exit, code: RequestRefusal.MissingValue, fields: missing }, reach: { tool: next } };
      // A new credential is never shown, whatever the connector lists.
      const shown = !names.length && !rule.creates && isShown(args, show);
      return { ok: true, held: values, refused: false, reply: { exit, ...(shown ? { body: parsed ?? stdout } : { hidden: true }) }, reach: { tool: next } };
    });
  };

  const asking = (state: State, { step, question, options }: Ask): Work => {
    const before = state.answers.get(JSON.stringify([step, question, options]));
    if (before !== undefined) return { status: FlowStatus.Ready, act: async () => ({ reply: { ok: true, answer: before } }) };
    return { status: FlowStatus.Person, act: async () => {
      const answer = await askText(keep, deadline, step, { kind: 'choose', id: 'choose-' + keep.nextNumber, question, options }, 'choice',
        // A value given by hand would hide that a key may exist at the provider.
        unconfirmed().length === 0);
      return options.some(o => o.value === answer) ? { answer, reply: { ok: true, answer } } : fail('INVALID_ANSWER');
    } };
  };

  const saving = ({ step, values, endings, code }: Save): Work => {
    const secrets = held.flatMap(h => { const value = h.read(); return value ? [{ name: h.name, ...value }] : []; });
    const given = Object.entries(values);
    // Only the person may give a key that the organization keeps.
    if (plan.savedKey && given.length) return fail('SAVED_KEY_NOT_ALLOWED');
    if (given.some(([name]) => secrets.some(s => s.name === name))) return fail('SECRET_HAS_VALUE');
    if (given.some(([name]) => !planned.includes(name)) ||
        planned.some(name => !Object.hasOwn(values, name) && !secrets.some(s => s.name === name))) return fail('VALUES_INCOMPLETE');
    // These are shown to the person and came through the agent, so a secret must never arrive this way.
    if (given.some(([, value]) => scrub(value) !== value)) return fail('SECRET_IN_VALUE');
    // The agent's own account of how it did this. It is kept in the flow's encrypted history, in the approval's entry.
    const used = scrub(code, secrets.map(s => s.value));
    if (Buffer.byteLength(JSON.stringify(used)) > MAX_CODE_BYTES) return fail('CODE_TOO_LONG');
    /** Asks again, with what the person had changed, when they go back from a conflict. */
    const review = async (before: Readonly<Record<string, string>>): ReturnType<Work['act']> => {
      const edits = await askEdited(keep, deadline, step, { kind: 'save', id: 'save-' + keep.nextNumber, ...(connector ? { service: connector.service, label: connector.label } : {}), ...(plan.savedKey ? { savedKey: plan.savedKey } : {}), branch, values: plan.save.map(({ name, from }) => {
        const secret = secrets.find(s => s.name === name);
        // What Keep shows follows from the type, and only holding the value here makes it a secret.
        if (secret) return { name, type: 'secret', from, ...(secret.entered ? { entered: secret.entered } : {}), ...(secret.savedKey ? { savedKey: secret.savedKey } : {}) };
        return { name, type: 'value', from, value: before[name] ?? values[name], ...(endings[name] ? { ending: endings[name] } : {}) };
      }), code: used });
      if (!edits) {
        const answer = { code: FlowEnd.Declined, saved: [], leftover: holding() };
        return { reply: { ok: false, ...answer }, outcome: { status: FlowStatus.Declined, ...answer } as const };
      }
      if (Object.keys(edits).some(name => !Object.hasOwn(values, name) || !fitsEnding(edits[name], endings[name]))) return fail('INVALID_ANSWER');
      const now = { ...before, ...edits };
      const saved = await session.save(planned.map(name => {
        const credential = secrets.find(s => s.name === name);
        return { name, value: credential?.value ?? now[name] ?? values[name], ...(credential ? { credential } : {}) };
      }), askVersions(keep, deadline, step, { projectName, branch }))
        .catch((error: unknown) => error instanceof BackToSave ? null : Promise.reject(error));
      if (!saved) return review(now);
      // The agent learns which values the person changed, not what they typed.
      const edited = Object.keys(now).filter(name => now[name] !== values[name] && saved.includes(name));
      return { reply: { ok: true, saved, ...(edited.length ? { changed: edited } : {}) },
        outcome: { status: FlowStatus.Saved, saved, leftover: holding().filter(({ name }) => !saved.includes(name)) } as const };
    };
    return { status: FlowStatus.Person, act: () => review({}), last: true };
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
    await leased(run => run.end(result[outcome.status], { saved: outcome.saved, ...(plan.savedKey ? {} : { project: { name: projectName }, branch: { name: branch } }) }, outcome.code)).catch(() => false);
    return left;
  };
  const failed = (error: unknown): Outcome => {
    // Running out of time is not the person saying no.
    const stopped = (error instanceof FlowStopped && error.code !== FlowEnd.Expired) || (error instanceof ConversationStop && error.code === 'CONVERSATION_ENDED');
    return { status: stopped ? FlowStatus.Declined : FlowStatus.Failed, code: codeOf(error), saved: [], leftover: holding() };
  };

  const approve = async (step: string, release: NonNullable<Session['release']>): Promise<string> => {
    if (release.instance) return release.instance;
    const proposal = await session.propose(release, session.id);
    if (!await askYes(keep, deadline, step, { kind: 'connector-version', id: 'connector', proposal }, true)) throw new FlowStopped(FlowEnd.Declined);
    // The service decides whether it was approved. The answer alone is not enough.
    return await session.isApproved(proposal.id, release) ? proposal.id : fail('CONNECTOR_NOT_APPROVED');
  };

  const signedIn = async (step: string, release: NonNullable<Session['release']>): Promise<Readonly<{ reach: Reach; signOut: SignOut }>> => {
    const { connector: provider, hash } = release;
    const approved = { connector: await approve(step, release), version: provider.version, hash };
    if (provider.tool) {
      const tool = await signInTool(provider, toolFolder, pagePerson(keep, deadline, step, approved, provider.tool.signIn.paste));
      return { reach: { tool }, signOut: tool.signOut };
    }
    const { access, signOut } = await signIn(provider, redirect, signInPerson(keep, deadline, step, approved));
    return { reach: { web: access }, signOut };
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

  /** After the final approval Keep takes only conflicts, so a failed save ends the flow. */
  const refused = (error: unknown, last = false): Done =>
    ({ reply: { ok: false, code: codeOf(error) }, ...(last || ends(error) ? { outcome: failed(error) } : {}) });
  /** Goes to the plan's last step and asks the person there for every value that is still missing. */
  const setManually = async (from: State) => {
    const { id: step } = plan.steps[plan.steps.length - 1];
    const state = await move({ ...from, left: 'skipped', manual: true }, step, FlowStatus.Person);
    const done = await takeMissing(step).then(() => ({ reply: { ok: true, manual: true, entered: entered() }, outcome: undefined }), refused);
    return { ...done, state: { ...state, left: done.reply.ok ? 'succeeded' as const : 'failed' as const } };
  };

  const noting = async (state: State, { step, result }: Result): Promise<Done & Readonly<{ state: State }>> => {
    const secrets = held.flatMap(h => { const value = h.read(); return value ? [value.value] : []; });
    if (Object.entries(result).flat().some(part => scrub(part, secrets) !== part)) return fail('SECRET_IN_VALUE');
    const next = { ...state, goals: found(state.goals, step, result), revision: state.revision + 1 };
    await show(next.goals);
    record(next, FlowStatus.Ready);
    return { state: next, reply: { ok: true } };
  };

  const perform = async (state: State, command: Exclude<FlowCommand, Result>, reach: Reach | null): Promise<Done & Readonly<{ state: State }>> => {
    const byHand = async (from: State) => {
      const done = await setManually(from);
      if (!done.outcome) record(done.state, FlowStatus.Ready);
      return done;
    };
    // The agent repeats a question it stopped waiting for. Its step is over by now.
    if (state.manual && command.do === 'ask') return byHand(state);
    const work = (): Work => {
      if (command.do === 'fetch') return fetching(command, reach);
      if (command.do === 'exec') return running(command, reach);
      if (command.do === 'enter') return entering(command);
      if (command.do === 'copy') return copying(command);
      return command.do === 'ask' ? asking(state, command) : saving(command);
    };
    const { status, act, last } = work();
    const next = await move(state, command.step, status);
    const done = await act(next).catch((error: unknown) => error instanceof SetManually ? error : refused(error, last));
    if (done instanceof SetManually) return byHand(next);
    if (!done.outcome) record(next, FlowStatus.Ready);
    const worked = done.reply.ok ? 'succeeded' as const : 'failed' as const;
    const after = { ...next, left: command.do === 'ask' && next.left !== 'skipped' ? next.left : worked };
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
  const serve = async (state: State, reach: Reach | null, signOut?: SignOut, next = queue.next()): Promise<unknown> => {
    const got = await Promise.race([next, new Promise<undefined>(done => setTimeout(done, 15_000, undefined))]);
    if (!got) {
      const stopped = await stillOpen().then(() => null, (error: unknown) => ends(error) ? failed(error) : null);
      return stopped ? finish(state, stopped, signOut) : serve(state, reach, signOut, next);
    }
    const [{ command, reply }] = got.value as readonly [Waiting];
    const done = await stillOpen().then(() => command.do === 'result' ? noting(state, command) : perform(state, command, reach)).catch((error: unknown): Done & Readonly<{ state: State }> =>
      ({ state, reply: { ok: false, code: codeOf(error) }, outcome: ends(error) ? failed(error) : undefined }));
    if (done.outcome) return reply({ ...done.reply, ...await finish(done.state, done.outcome, signOut) });
    reply(done.reply);
    return done.reach?.tool ? serve(done.state, done.reach, done.reach.tool.signOut) : serve(done.state, reach, signOut);
  };

  const first = opening(plan);
  record(first, FlowStatus.Person);
  const run = async (): Promise<unknown> => {
    const hello = await keep.next(Math.min(deadline, openBy));
    if (hello.kind !== 'hello') return finish(first, failed(new FlowRuntimeError('CONVERSATION_NOT_OPENED')));
    const [{ id: step }] = plan.steps;
    const started: State = { ...first, goals: enter(first.goals, step), revision: 2 };
    const { find: _pages, ...flowPlan } = plan;
    await show(started.goals, { flowPlan });
    record(started, FlowStatus.Person);
    try {
      const nobody = { reach: null, signOut: undefined };
      const opened = release ? await signedIn(step, release).catch((error: unknown) => error instanceof SetManually ? error : Promise.reject(error)) : nobody;
      const byHand = opened instanceof SetManually ? await setManually(started) : null;
      if (byHand?.outcome) return finish(byHand.state, byHand.outcome);
      const { reach, signOut } = opened instanceof SetManually ? nobody : opened;
      const begun = byHand?.state ?? started;
      try {
        await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(socket, done); });
        // Without a sign-in Capy has done nothing for this step yet, so it is not ticked.
        const ready: State = { ...begun, revision: begun.revision + 1, left: byHand ? begun.left : reach ? 'succeeded' : 'skipped' };
        record(ready, FlowStatus.Ready);
        return await serve(ready, reach, signOut);
      } catch (error) {
        return await finish(begun, failed(error), signOut);
      }
    } catch (error) {
      return finish(started, failed(error));
    }
  };
  await run().finally(() => { over.abort(); server.close(); });
}
