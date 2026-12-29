/**
 * Conducts one flow once Keep is open. It alone holds the sign-in and any new credential, and it does what the agent
 * asks: send a request, ask the person a question, and save everything after one approval.
 */
import { randomUUID } from 'node:crypto';
import { EventEmitter, on } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { ConversationStop } from '../conversation/engine';
import type { Goal, SavedPick } from '../conversation/protocol';
import { FlowRuntimeError } from '../errors/flowRuntimeError';
import { passes, type leasedFlow } from './leasedFlow';
import { scrub } from '../utils/scrub';
import { fitsEnding, MAX_COMMAND_BYTES, readCommand, type Ask, type Copy, type Enter, type Exec, type Fetch, type FlowCommand, type Result, type Save, type SignInAgain } from './commands';
import { codeOf } from './codeOf';
import type { Found, KeyConnector, Proposal } from './findConnector';
import { HoldRefusal, type heldValue, type HeldValue } from './heldValue';
import type { FlowPlan } from './plan';
import { sameKey, type KeyCard, type KeySaved, type SavedKey } from './savedKey';
import type { SavedKeys } from './savedKeys';
import { close, enter, found, pending, tried, type Left } from './progress';
import { askEdited, askSecret, askText, askVersions, askYes, BackToSave, FlowEnd, FlowStopped, pagePerson, PickRefusal, SetManually, signInPerson } from './question';
import { FlowStatus, type FlowRecord, type Leftover, OrganizationKey } from './record';
import { checkRequest, readOutput, RequestRefusal, sendRequest, takeValues, type Access } from './request';
import type { Choose } from './settle';
import { signIn } from './signIn';
import { Auth, mayRequest, mayRun } from './connector';
import { isShown, signInTool, type SignedInTool } from './tool';

type Row = Readonly<Record<string, unknown>>;
type State = Readonly<{ goals: readonly Goal[]; revision: number; answers: ReadonlyMap<string, string>;
  /** What the current step becomes when the flow moves on. */
  left: Left;
  /** The person left the automated steps to give the values themself. */
  manual?: true;
  /** The person chose to stay with this account, so a refusal doesn't ask them again. */
  stays?: true;
  /** How many times the person signed in with another account. */
  switched?: number }>;
type Outcome = Readonly<{ keySaved?: KeySaved; kept?: readonly string[]; organizationKey?: OrganizationKey; reason?: string; status: FlowStatus.Saved | FlowStatus.Declined | FlowStatus.Failed; code?: string; saved: readonly string[]; leftover: readonly Leftover[] }>;
/** What a checked command will do. `act` runs once the step has moved, so an error in it never loses the step. */
type Work = Readonly<{ status: FlowStatus; act: (state: State) => Promise<Done>; last?: true }>;
type Done = Readonly<{ reply: Row; answer?: string; outcome?: Outcome; reach?: Reach; account?: 'changed' | 'kept' }>;
/** How a signed-in flow reaches the provider: with requests, or through the provider's own tool. */
type Reach = (Readonly<{ auth: typeof Auth.OAuth; web: Access }> | Readonly<{ auth: typeof Auth.ProviderCli; tool: SignedInTool }>) & Readonly<{
  /** The approved connector this sign-in used. */
  instance: string; signOut: () => Promise<boolean>;
  /** An earlier account's sign-out was not confirmed. */
  leftSignedIn: boolean }>;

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
  /** The connector of each saved key this flow saves or copies, in this project. */
  keyConnectors: (keys: readonly Readonly<{ key: SavedKey; card: KeyCard }>[], flow: string) => Promise<readonly KeyConnector[]>;
  isKeyApproved: (connector: KeyConnector) => Promise<boolean>;
  /** Tells Capy that the organization has the connector's key. */
  confirmKey: (connector: KeyConnector) => Promise<void>;
  /** Reads a value the person picked from another place in Capy. */
  readPick: (pick: SavedPick) => Promise<string>;
  /** What Keep shows about the key this flow saves for the organization. */
  card?: KeyCard;
  /** Reads a key the organization saved. */
  readKey: (service: string, label: string) => Promise<Readonly<{ key: SavedKey; value: string; card: KeyCard }>>;
  /**
   * Returns the names it saved. For any other name the person kept the value Capy already had. `keySaved` is set when the
   * organization now has the key, and `keyFailed` says why it doesn't although the project was saved.
   */
  save: (values: readonly Saved[], choose: Choose) => Promise<Readonly<{ names: readonly string[]; keySaved?: KeySaved; keyFailed?: string }>>;
  record: (facts: Pick<FlowRecord, 'revision' | 'status' | 'steps' | 'held' | 'terminal'> & Partial<FlowRecord>) => void;
  /** Where the agent's commands arrive. */
  socket: string;
  /** Holds a provider tool's sign-in while one of its commands runs. */
  toolFolder: string;
}>;

const organizationKey = {
  add: { done: OrganizationKey.Saved, failed: OrganizationKey.NotSaved },
  edit: { done: OrganizationKey.Replaced, failed: OrganizationKey.NotReplaced },
} as const;
const fail = (code: string): never => { throw new FlowRuntimeError(code); };
/** The approval is one sealed record, and the service takes at most 64 KB a record. */
const MAX_CODE_BYTES = 24_000;
/** What a provider answers when the account that signed in may not do this. */
const DENIED: readonly unknown[] = [401, 403];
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

/** The steps after a command. A reply that says neither yes nor no leaves them as they were. */
function answered(goals: readonly Goal[], { do: what, step }: FlowCommand, { reply, account }: Done): readonly Goal[] {
  if (account === 'changed') return tried(goals, step, true);
  if (what !== 'fetch' && what !== 'exec') return goals;
  if (reply.code === 'PROVIDER_REFUSED') return tried(goals, step, false);
  return reply.ok ? tried(goals, step, true) : goals;
}

const opening = (plan: FlowPlan): State => ({ goals: pending(plan.steps), revision: 1, answers: new Map(), left: 'succeeded' });

export async function conduct(session: Session): Promise<void> {
  const { plan, release, branch, projectName, redirect, conversation, openBy, deadline, held, socket, toolFolder } = session;
  const connector = release?.connector;
  const { flow: keep, leased } = conversation;
  const kept = held.map(h => ({ name: h.name, value: () => { try { return h.read(); } catch { return null; } } }));
  const planned = plan.save.map(v => v.name);
  /** The variable that holds the key this flow saves for the organization. */
  const keyName = plan.savedKey ? plan.keyVariable ?? planned[0] : undefined;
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
      ...(state.manual ? { manual: true } : {}), ...(state.switched ? { switched: state.switched } : {}), ...(given.length ? { entered: given } : {}), ...(doubtful.length ? { unconfirmed: doubtful } : {}), ...more });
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
    // Keep lists the page by its name, because there is no variable to name it after.
    if (plan.savedKey && variable === keyName && how.find && !how.find.name) return fail('PAGE_NAME_REQUIRED');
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
      const { key, value, card } = await session.readKey(service, label);
      target.hold({ value, created: false, source: '', savedKey: key, card });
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
    const web = reach.auth === Auth.ProviderCli ? (reach.tool.web ?? fail('USE_FLOW_EXEC'))() : reach.web;
    const { step, made, again, ...request } = command;
    const url = checkRequest(request, web, planned);
    // When several listed requests match, the one that creates counts.
    const creates = web.requests && mayRequest(request.method, url, web.requests.filter(r => r.creates));
    // The connector knows whether this makes something new. Without a name and a place to keep it, nobody could find it again.
    if (creates && (made === undefined || !Object.keys(request.save).length)) return fail('CREDENTIAL_NAME_REQUIRED');
    if (creates === false && made !== undefined) return fail('CREDENTIAL_NOT_NEW');
    const work = getting(command, async () => {
      const { status, hidden, body, missing, held: values } = await sendRequest(request, web, planned);
      const ok = status < 400 && !missing;
      const code = missing ? { code: RequestRefusal.MissingValue, fields: missing } : { ...(ok ? {} : { code: 'PROVIDER_REFUSED' }),
        ...(hidden ? { hidden } : { body }) };
      return { ok, held: values, refused: status >= 400 && status < 500, reply: { status, ...code } };
    });
    return { ...work, act: async state => {
      const done = await work.act(state);
      // A key this flow made belongs to this account, so there is no switching away from it.
      if (state.stays || holding().length || !DENIED.includes(done.reply.status)) return done;
      const { account, reach: fresh } = await changeAccount(state, step, reach, label => label + ' didn’t allow this. The account you signed in with may not have access. To use another account, first switch to it on the ' + label + ' website.'); // COPY-FLAG
      return account === 'kept' ? { ...done, account } : { reply: { ok: false, code: 'ACCOUNT_CHANGED' }, reach: fresh, account };
    } };
  };

  const running = (command: Exec, reach: Reach | null): Work => {
    if (!reach) return fail('NO_PROVIDER_SIGN_IN');
    if (reach.auth !== Auth.ProviderCli || connector?.auth !== Auth.ProviderCli) return fail('USE_FLOW_FETCH');
    const { tool } = reach;
    const renewed = (next: SignedInTool): Reach => ({ ...reach, tool: next, signOut: next.signOut });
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
      if (exit !== 0) return { ok: false, held: {}, refused: false, reply: { exit, code: 'PROVIDER_REFUSED', hidden: true }, reach: renewed(next) };
      const { parsed, held: values, missing } = takeValues(stdout, save, names.length ? readOutput : undefined);
      if (missing) return { ok: false, held: {}, refused: false, reply: { exit, code: RequestRefusal.MissingValue, fields: missing }, reach: renewed(next) };
      // A new credential is never shown, whatever the connector lists.
      const shown = !names.length && !rule.creates && isShown(args, show);
      return { ok: true, held: values, refused: false, reply: { exit, ...(shown ? { body: parsed ?? stdout } : { hidden: true }) }, reach: renewed(next) };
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
    if (given.some(([name]) => name === keyName)) return fail('SAVED_KEY_NOT_ALLOWED');
    if (given.some(([name]) => secrets.some(s => s.name === name))) return fail('SECRET_HAS_VALUE');
    if (given.some(([name]) => !planned.includes(name)) ||
        planned.some(name => !Object.hasOwn(values, name) && !secrets.some(s => s.name === name))) return fail('VALUES_INCOMPLETE');
    // These are shown to the person and came through the agent, so a secret must never arrive this way.
    if (given.some(([, value]) => scrub(value) !== value)) return fail('SECRET_IN_VALUE');
    // The agent's own account of how it did this. It is kept in the flow's encrypted history, in the approval's entry.
    const used = scrub(code, secrets.map(s => s.value));
    if (Buffer.byteLength(JSON.stringify(used)) > MAX_CODE_BYTES) return fail('CODE_TOO_LONG');
    const copied = secrets.flatMap(({ savedKey, card }) => savedKey && card ? [{ key: savedKey, card }] : []);
    const keys = [...(plan.savedKey && session.card ? [{ key: plan.savedKey, card: session.card }] : []), ...copied.filter(({ key }, i) => copied.findIndex(other => sameKey(other.key, key)) === i)];
    /** Asks again, with what the person had changed, when they go back from a conflict. */
    const review = async (before: Readonly<Record<string, string>>, connectors: readonly KeyConnector[]): ReturnType<Work['act']> => {
      const approvals = connectors.flatMap(({ approval }) => approval ? [approval] : []);
      const edits = await askEdited(keep, deadline, step, { kind: 'save', id: 'save-' + keep.nextNumber, ...(connector ? { service: connector.service, label: connector.label } : {}), ...(plan.savedKey ? { savedKey: plan.savedKey } : {}), branch, values: plan.save.map(({ name, from }) => {
        const secret = secrets.find(s => s.name === name);
        // What Keep shows follows from the type, and only holding the value here makes it a secret.
        if (secret) return { name, type: 'secret', from, ...(secret.entered ? { entered: secret.entered } : {}), ...(secret.savedKey ? { savedKey: secret.savedKey, card: secret.card } : {}) };
        return { name, type: 'value', from, value: before[name] ?? values[name], ...(endings[name] ? { ending: endings[name] } : {}) };
      }), ...(approvals.length ? { connectors: approvals } : {}), code: used });
      if (!edits) {
        const answer = { code: FlowEnd.Declined, saved: [], leftover: holding() };
        return { reply: { ok: false, ...answer }, outcome: { status: FlowStatus.Declined, ...answer } as const };
      }
      if (Object.keys(edits).some(name => !Object.hasOwn(values, name) || !fitsEnding(edits[name], endings[name]))) return fail('INVALID_ANSWER');
      // The person's yes saves these connectors too. The service decides whether it did.
      if (!(await Promise.all(connectors.map(c => c.approval === null || session.isKeyApproved(c)))).every(Boolean)) return fail('CONNECTOR_NOT_APPROVED');
      const now = { ...before, ...edits };
      const done = await session.save(planned.map(name => {
        const credential = secrets.find(s => s.name === name);
        return { name, value: credential?.value ?? now[name] ?? values[name], ...(credential ? { credential } : {}) };
      }), askVersions(keep, deadline, step, { projectName, branch }))
        .catch((error: unknown) => error instanceof BackToSave ? null : Promise.reject(error));
      if (!done) return review(now, connectors);
      const { names: saved, keySaved, keyFailed } = done;
      // shortcut: a failed confirmation leaves the connector pending until the next flow that uses the key. Repair it once something retries it.
      if (!keyFailed) await Promise.all(connectors.map(c => session.confirmKey(c).catch(() => undefined)));
      const leftover = holding().filter(({ name }) => !saved.includes(name));
      const kept = planned.filter(name => !saved.includes(name));
      const both = plan.savedKey ? { ...(kept.length ? { kept } : {}), organizationKey: organizationKey[plan.action][keyFailed ? 'failed' : 'done'] } : {};
      if (keyFailed) return { reply: { ok: false, code: 'SAVED_KEY_FAILED', reason: keyFailed, saved, ...both },
        outcome: { status: FlowStatus.Failed, code: 'SAVED_KEY_FAILED', reason: keyFailed, saved, ...both, leftover } as const };
      // The agent learns which values the person changed, not what they typed.
      const edited = Object.keys(now).filter(name => now[name] !== values[name] && saved.includes(name));
      return { reply: { ok: true, saved, ...both, ...(edited.length ? { changed: edited } : {}) },
        outcome: { status: FlowStatus.Saved, saved, ...both, ...(keySaved ? { keySaved } : {}), leftover } as const };
    };
    return { status: FlowStatus.Person, act: async () => {
      // Nobody was asked yet, so when Capy can't be reached the agent can try the save again.
      const connectors = await (keys.length ? session.keyConnectors(keys, session.id) : Promise.resolve([])).catch(refused);
      return 'reply' in connectors ? connectors : review({}, connectors);
    }, last: true };
  };

  /** Until sign-ins are kept between flows, each one ends with its flow. Says so when the provider didn't confirm it. */
  const finish = async (state: State, outcome: Outcome, reach: Reach | null = null): Promise<Row> => {
    const signedOut = !reach || (await reach.signOut() && !reach.leftSignedIn);
    const left = { ...(outcome.leftover.length ? { leftover: outcome.leftover } : {}), ...(signedOut ? {} : { signedOut: false } as const) };
    const result = { [FlowStatus.Saved]: 'succeeded', [FlowStatus.Declined]: 'cancelled', [FlowStatus.Failed]: 'failed' } as const;
    const goals = close(state.goals, result[outcome.status]);
    const organization = { ...(outcome.kept ? { kept: outcome.kept } : {}), ...(outcome.organizationKey ? { organizationKey: outcome.organizationKey } : {}) };
    record({ ...state, goals, revision: state.revision + 1 }, outcome.status, { terminal: true, held: [], saved: outcome.saved, ...organization,
      ...(outcome.code ? { code: outcome.code } : {}), ...(outcome.reason ? { reason: outcome.reason } : {}), ...left });
    held.forEach(h => h.forget());
    // One try each. The flow is over and recorded, so the agent's answer never waits for Keep to be back.
    if (goals.some(g => g.status !== 'pending')) await leased(run => run.send('turn', progress(goals))).catch(() => undefined);
    await leased(run => run.end(result[outcome.status], { saved: outcome.saved, ...organization, ...(outcome.keySaved ? { keySaved: outcome.keySaved } : {}), ...(plan.savedKey && plan.keyVariable === undefined ? {} : { project: { name: projectName }, branch: { name: branch } }) }, outcome.code)).catch(() => false);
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

  /** `before` is the sign-in this one replaces. Its connector is approved already, and its tool still uses its own folder. */
  const signedIn = async (step: string, release: NonNullable<Session['release']>, before?: Reach): Promise<Reach> => {
    const { connector: provider, hash } = release;
    const instance = before?.instance ?? await approve(step, release);
    const approved = { connector: instance, version: provider.version, hash };
    const signed = { instance, leftSignedIn: false };
    if (provider.auth === Auth.ProviderCli) {
      const tool = await signInTool(provider, before ? join(toolFolder, randomUUID()) : toolFolder, pagePerson(keep, deadline, step, approved, provider.tool.signIn.paste));
      return { ...signed, auth: provider.auth, tool, signOut: tool.signOut };
    }
    const { access, signOut } = await signIn(provider, redirect, signInPerson(keep, deadline, step, approved));
    return { ...signed, auth: provider.auth, web: access, signOut };
  };

  /** Offers another account at the provider. The first one stays signed in until the new one works. */
  const changeAccount = async (state: State, step: string, reach: Reach, question: (label: string) => string): Promise<Readonly<{ account: 'kept'; reach?: undefined } | { account: 'changed'; reach: Reach }>> => {
    if (!release) return fail('NO_PROVIDER_SIGN_IN');
    record(state, FlowStatus.Person);
    const answer = await askText(keep, deadline, step, { kind: 'choose', id: 'account-' + keep.nextNumber, question: question(release.connector.label),
      options: [{ value: 'change', label: 'Use another account' }, { value: 'keep', label: 'Stay with this account' }] }, 'choice', unconfirmed().length === 0); // COPY-FLAG
    if (answer !== 'change') return { account: 'kept' };
    // Whatever an earlier try left behind is in the account they are leaving, so it is settled first.
    const doubtful = unconfirmed();
    if (doubtful.length && !await askRemoved(step, doubtful)) return fail(HoldRefusal.Unconfirmed);
    held.filter(h => doubtful.some(({ name }) => name === h.name)).forEach(h => h.forget());
    const fresh = await signedIn(step, release, reach).catch((error: unknown) =>
      ends(error) || error instanceof SetManually ? Promise.reject(error) : fail('ACCOUNT_NOT_CHANGED'));
    const signedOut = await reach.signOut().catch(() => false);
    // It was read from the account they left.
    held.filter(h => { const value = h.read(); return value && !value.entered && !value.savedKey; }).forEach(h => h.forget());
    return { account: 'changed', reach: { ...fresh, leftSignedIn: reach.leftSignedIn || !signedOut } };
  };
  const signingInAgain = ({ step }: SignInAgain, reach: Reach | null): Work => {
    if (!reach) return fail('NO_PROVIDER_SIGN_IN');
    if (holding().length) return fail('ACCOUNT_IN_USE');
    return { status: FlowStatus.Person, act: async state => {
      const { account, reach: fresh } = await changeAccount(state, step, reach, label => 'What this app needs isn’t in the ' + label + ' account you signed in with. To use another account, first switch to it on the ' + label + ' website.'); // COPY-FLAG
      return { reply: { ok: true, changed: account === 'changed' }, account, ...(fresh ? { reach: fresh } : {}) };
    } };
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
      if (command.do === 'sign-in') return signingInAgain(command, reach);
      return command.do === 'ask' ? asking(state, command) : saving(command);
    };
    const { status, act, last } = work();
    const next = await move(state, command.step, status);
    const done = await act(next).catch((error: unknown) => error instanceof SetManually ? error : refused(error, last));
    if (done instanceof SetManually) return byHand(next);
    // The person sees that the provider said no until something works on this step.
    const goals = answered(next.goals, command, done);
    const switched = (next.switched ?? 0) + (done.account === 'changed' ? 1 : 0);
    const marked = goals === next.goals && !done.account ? next : { ...next, goals, revision: next.revision + 1, ...(switched ? { switched } : {}) };
    // Only a notice. The agent's answer never depends on it, and the next update carries it too.
    if (goals !== next.goals && !done.outcome) await show(goals).catch(() => undefined);
    if (!done.outcome) record(marked, FlowStatus.Ready);
    const worked = done.reply.ok ? 'succeeded' as const : 'failed' as const;
    const asked = command.do === 'ask' || command.do === 'sign-in';
    const after: State = { ...marked, left: asked && next.left !== 'skipped' ? next.left : worked,
      // An answer about the last account may not hold for this one.
      ...(done.account === 'changed' ? { answers: new Map(), stays: undefined } : {}), ...(done.account === 'kept' ? { stays: true } : {}) };
    const key = command.do === 'ask' ? JSON.stringify([command.step, command.question, command.options]) : '';
    return { ...done, state: done.answer === undefined ? after : { ...after, answers: new Map([...after.answers, [key, done.answer]]) } };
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
  const serve = async (state: State, reach: Reach | null, next = queue.next()): Promise<unknown> => {
    const got = await Promise.race([next, new Promise<undefined>(done => setTimeout(done, 15_000, undefined))]);
    if (!got) {
      const stopped = await stillOpen().then(() => null, (error: unknown) => ends(error) ? failed(error) : null);
      return stopped ? finish(state, stopped, reach) : serve(state, reach, next);
    }
    const [{ command, reply }] = got.value as readonly [Waiting];
    const done = await stillOpen().then(() => command.do === 'result' ? noting(state, command) : perform(state, command, reach)).catch((error: unknown): Done & Readonly<{ state: State }> =>
      ({ state, reply: { ok: false, code: codeOf(error) }, outcome: ends(error) ? failed(error) : undefined }));
    if (done.outcome) return reply({ ...done.reply, ...await finish(done.state, done.outcome, done.reach ?? reach) });
    reply(done.reply);
    return serve(done.state, done.reach ?? reach);
  };

  const first = opening(plan);
  record(first, FlowStatus.Person);
  const run = async (): Promise<unknown> => {
    const hello = await keep.next(Math.min(deadline, openBy));
    if (hello.kind !== 'hello') return finish(first, failed(new FlowRuntimeError('CONVERSATION_NOT_OPENED')));
    const [{ id: step }] = plan.steps;
    const started: State = { ...first, goals: enter(first.goals, step), revision: 2 };
    const { find: _pages, ...flowPlan } = plan;
    await show(started.goals, { flowPlan, ...(session.card ? { card: session.card } : {}) });
    record(started, FlowStatus.Person);
    try {
      const opened = release ? await signedIn(step, release).catch((error: unknown) => error instanceof SetManually ? error : Promise.reject(error)) : null;
      const byHand = opened instanceof SetManually ? await setManually(started) : null;
      if (byHand?.outcome) return finish(byHand.state, byHand.outcome);
      const reach = opened instanceof SetManually ? null : opened;
      const begun = byHand?.state ?? started;
      try {
        await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(socket, done); });
        // Without a sign-in Capy has done nothing for this step yet, so it is not ticked.
        const ready: State = { ...begun, revision: begun.revision + 1, left: byHand ? begun.left : reach ? 'succeeded' : 'skipped' };
        record(ready, FlowStatus.Ready);
        return await serve(ready, reach);
      } catch (error) {
        return await finish(begun, failed(error), reach);
      }
    } catch (error) {
      return finish(started, failed(error));
    }
  };
  await run().finally(() => { over.abort(); server.close(); });
}
