/** Asks one question in Keep and waits for the person's answer. */
import { generateKeyPairSync, privateDecrypt, randomUUID } from 'node:crypto';
import type { SavedPick } from '../conversation/protocol';
import type { leasedFlow } from './leasedFlow';
import { Version, type Choose } from './settle';
import { SignInRefusal, SignInRefused, type Person } from './signIn';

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

type Turn = Readonly<{ kind: string; id: string }> & Readonly<Record<string, unknown>>;

async function put(flow: Flow, deadline: number, step: string, turn: Turn, kind: 'form' | 'confirm' | 'secret', names: readonly string[]) {
  const pending = { id: turn.id, n: flow.nextNumber, goal: step, fingerprint: turn.id, kind, fields: names.map(name => ({ name })) };
  await flow.send('turn', { v: 1, flowStep: step, turn }, state => ({ ...state, pending,
    ...(kind === 'secret' ? { secretSince: new Date().toISOString() } : {}) }));
  const event = await flow.next(deadline);
  if (event.kind === 'ended') return stop(event.outcome === 'expired' ? FlowEnd.Expired : FlowEnd.Closed);
  return event.kind === 'answer' ? event : stop(FlowEnd.Expired);
}
async function ask(flow: Flow, deadline: number, step: string, turn: Turn, field?: string) {
  const event = await put(flow, deadline, step, turn, field ? 'form' : 'confirm', field ? [field] : []);
  return event.secret ? stop(FlowEnd.Expired) : event.answer;
}
/** A value the person typed, or where one they picked lives. Null when they went back to choose another way. */
export async function askSecret(flow: Flow, deadline: number, step: string, turn: Turn, name: string): Promise<Readonly<{ value: string } | { pick: SavedPick }> | null> {
  const { secret, answer } = await put(flow, deadline, step, turn, 'secret', [name]);
  if ('yes' in answer) return stop(FlowEnd.Closed);
  if (!secret) return answer.values.action === 'restart' ? null : stop(FlowEnd.Closed);
  return answer.pick ? { pick: answer.pick } : { value: answer.values[name] };
}
export async function askYes(flow: Flow, deadline: number, step: string, turn: Turn): Promise<boolean> {
  return (await askEdited(flow, deadline, step, turn)) !== null;
}
/** What the person changed while approving, or null when they said no. */
export async function askEdited(flow: Flow, deadline: number, step: string, turn: Turn): Promise<Readonly<Record<string, string>> | null> {
  const answer = await ask(flow, deadline, step, turn);
  return 'yes' in answer && answer.yes ? answer.values ?? {} : null;
}
export async function askText(flow: Flow, deadline: number, step: string, turn: Turn, field: string): Promise<string> {
  const answer = await ask(flow, deadline, step, turn, field);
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
    const answer = await askText(flow, deadline, step, { kind: 'conflict', id: 'conflict-' + batch + '-' + index, ...place, batch, index, rows }, 'resolution');
    const version = [Version.Flow, Version.Capy].find(v => v === answer) ?? stop(FlowEnd.Declined);
    return [[rows[index].variable, version], ...await next(index + 1)];
  };
  return Object.fromEntries(await next(0));
};

/** The provider's answer comes back sealed to a key only this process has. Keep has already matched the state. */
export const signInPerson = (flow: Flow, deadline: number, step: string,
  connector: Readonly<{ connector: string; version: number; hash: string }>): Person => async (url, state) => {
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const session = randomUUID();
  const id = 'sign-in-' + randomUUID();
  const sealed = await askText(flow, deadline, step, { kind: 'sign-in', id, ...connector, url, state, session,
    modulus: keys.publicKey.export({ format: 'jwk' }).n }, 'sealed');
  const code = (() => {
    try {
      return privateDecrypt({ key: keys.privateKey, oaepHash: 'sha256', oaepLabel: Buffer.from(session + '/' + id + '/sealed') },
        Buffer.from(sealed, 'base64url')).toString('utf8');
    } catch { throw new SignInRefused(SignInRefusal.Return); }
  })();
  // Keep answers "!…" when the provider returned an error instead of a code.
  if (!/^[A-Za-z0-9._~-]{1,180}$/.test(code)) throw new SignInRefused(SignInRefusal.Return);
  return { state, code };
};
