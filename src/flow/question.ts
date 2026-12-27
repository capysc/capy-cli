/** Asks one question in Keep and waits for the person's answer. */
import { generateKeyPairSync, privateDecrypt, randomUUID } from 'node:crypto';
import type { SavedPick } from '../conversation/protocol';
import type { leasedFlow } from './leasedFlow';
import { Version, type Choose } from './settle';
import { SignInRefusal, SignInRefused, type Person } from './signIn';
import type { AskPage } from './tool';

export type Flow = ReturnType<typeof leasedFlow>['flow'];
export enum FlowEnd {
  Declined = 'DECLINED',
  /** The person closed the flow in Keep. */
  Closed = 'FLOW_ENDED',
  Expired = 'FLOW_EXPIRED',
}
/** Why a saved value the person picked could not be used. Keep shows it when it asks again. */
export enum PickRefusal {
  Moved = 'SECRET_VALUE_MOVED',
  Unavailable = 'VALUE_UNAVAILABLE',
}
export class FlowStopped extends Error {
  constructor(readonly code: FlowEnd) { super(code); this.name = 'FlowStopped'; }
}
const stop = (code: FlowEnd): never => { throw new FlowStopped(code); };
/** The person left the automated steps to give the values themself. The flow goes on. */
export class SetManually extends Error {
  constructor() { super('SET_MANUALLY'); this.name = 'SetManually'; }
}

/** The person left a conflict to review the save again. Nothing was written. */
export class BackToSave extends Error {
  constructor() { super('BACK_TO_SAVE'); this.name = 'BackToSave'; }
}

type Turn = Readonly<{ kind: string; id: string }> & Readonly<Record<string, unknown>>;

async function put(flow: Flow, deadline: number, step: string, turn: Turn, kind: 'form' | 'confirm' | 'secret', names: readonly string[], manual = false) {
  const pending = { id: turn.id, n: flow.nextNumber, goal: step, fingerprint: turn.id, kind, fields: names.map(name => ({ name })) };
  await flow.send('turn', { v: 1, flowStep: step, ...(manual ? { manual } : {}), turn }, state => ({ ...state, pending,
    ...(kind === 'secret' ? { secretSince: new Date().toISOString() } : {}) }));
  const event = await flow.next(deadline);
  if (event.kind === 'ended') return stop(event.outcome === 'expired' ? FlowEnd.Expired : FlowEnd.Closed);
  return event.kind === 'answer' ? event : stop(FlowEnd.Expired);
}
/** `manual` lets the person set the values themself instead of answering. */
async function ask(flow: Flow, deadline: number, step: string, turn: Turn, field?: string, manual = false) {
  const event = await put(flow, deadline, step, turn, field ? 'form' : 'confirm', field ? [field] : [], manual);
  if (event.secret) return stop(FlowEnd.Expired);
  if (manual && !('yes' in event.answer) && event.answer.values.action === 'manual') throw new SetManually();
  return event.answer;
}
/** A value the person typed, or where one they picked lives. */
export async function askSecret(flow: Flow, deadline: number, step: string, turn: Turn, name: string): Promise<Readonly<{ value: string } | { pick: SavedPick }>> {
  const { secret, answer } = await put(flow, deadline, step, turn, 'secret', [name]);
  if ('yes' in answer || !secret) return stop(FlowEnd.Closed);
  return answer.pick ? { pick: answer.pick } : { value: answer.values[name] };
}
export async function askYes(flow: Flow, deadline: number, step: string, turn: Turn, manual = false): Promise<boolean> {
  const answer = await ask(flow, deadline, step, turn, undefined, manual);
  return 'yes' in answer && answer.yes;
}
/** What the person changed while approving, or null when they said no. */
export async function askEdited(flow: Flow, deadline: number, step: string, turn: Turn): Promise<Readonly<Record<string, string>> | null> {
  const answer = await ask(flow, deadline, step, turn);
  return 'yes' in answer && answer.yes ? answer.values ?? {} : null;
}
export async function askText(flow: Flow, deadline: number, step: string, turn: Turn, field: string, manual = false): Promise<string> {
  const answer = await ask(flow, deadline, step, turn, field, manual);
  return !('yes' in answer) && typeof answer.values[field] === 'string' ? answer.values[field] : stop(FlowEnd.Closed);
}

const mask = (hash: string | null) => hash === null ? null : '•••' + hash.slice(-4);
/** Keep's conflict screen shows every row at once and answers them one by one, against the same table. */
export const askVersions = (flow: Flow, deadline: number, step: string, place: Readonly<{ projectName: string; branch: string }>): Choose => async differences => {
  const batch = flow.nextNumber;
  const rows = differences.map(({ name, pinned, local, remote }) => ({ variable: name, type: 'changed', pinned: mask(pinned), local: mask(local),
    remote: mask(remote), choices: [Version.Flow, Version.Capy] }));
  const next = async (index: number): Promise<readonly (readonly [string, Version])[]> => {
    if (index === rows.length) return [];
    const answer = await askText(flow, deadline, step, { kind: 'conflict', id: 'conflict-' + batch + '-' + index, ...place, batch, index, rows, back: true }, 'resolution');
    if (answer === 'back') throw new BackToSave();
    const version = [Version.Flow, Version.Capy].find(v => v === answer) ?? stop(FlowEnd.Declined);
    return [[rows[index].variable, version], ...await next(index + 1)];
  };
  return Object.fromEntries(await next(0));
};

export type Approved = Readonly<{ connector: string; version: number; hash: string }>;
/** Asks for a sign-in code. It comes back sealed to a key only this process has, so the record of the flow never holds it. */
async function askSealed(flow: Flow, deadline: number, step: string, turn: Readonly<{ kind: string }> & Readonly<Record<string, unknown>>): Promise<string> {
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const session = randomUUID();
  const id = 'sign-in-' + randomUUID();
  const sealed = await askText(flow, deadline, step, { ...turn, id, session,
    modulus: keys.publicKey.export({ format: 'jwk' }).n }, 'sealed', true);
  try {
    return privateDecrypt({ key: keys.privateKey, oaepHash: 'sha256', oaepLabel: Buffer.from(session + '/' + id + '/sealed') },
      Buffer.from(sealed, 'base64url')).toString('utf8');
  } catch { throw new SignInRefused(SignInRefusal.Return); }
}
/** Keep has already matched the state. */
export const signInPerson = (flow: Flow, deadline: number, step: string, connector: Approved): Person => async (url, state) => {
  const code = await askSealed(flow, deadline, step, { kind: 'sign-in', ...connector, url, state });
  // Keep answers "!…" when the provider returned an error instead of a code.
  if (!/^[A-Za-z0-9._~-]{1,180}$/.test(code)) throw new SignInRefused(SignInRefusal.Return);
  return { state, code };
};
/** The person opens the page anywhere. With `paste` they bring back the code it shows, otherwise they say when they are done. */
export const pagePerson = (flow: Flow, deadline: number, step: string, connector: Approved, paste: boolean): AskPage => async (url, again, compare) => {
  const turn = { kind: 'sign-in-tool', ...connector, url, again, paste, ...(compare ? { code: compare } : {}) };
  if (!paste) return await askYes(flow, deadline, step, { ...turn, id: 'sign-in-' + randomUUID() }, true) ? null : stop(FlowEnd.Declined);
  const code = (await askSealed(flow, deadline, step, turn)).trim();
  // Typed into a program, so nothing that could act as a key press gets through.
  if (!/^[\x21-\x7e]{1,180}$/.test(code)) throw new SignInRefused(SignInRefusal.Return);
  return code;
};
