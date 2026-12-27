/** Asks one question in Keep and waits for the person's answer. */
import { generateKeyPairSync, privateDecrypt, randomUUID } from 'node:crypto';
import type { leasedFlow } from './leasedFlow';
import { SignInRefusal, SignInRefused, type Person } from './signIn';

export type Flow = ReturnType<typeof leasedFlow>['flow'];
export enum FlowEnd {
  Declined = 'DECLINED',
  /** The person closed the flow in Keep. */
  Closed = 'FLOW_ENDED',
  Expired = 'FLOW_EXPIRED',
}
export class FlowStopped extends Error {
  constructor(readonly code: FlowEnd) { super(code); this.name = 'FlowStopped'; }
}
const stop = (code: FlowEnd): never => { throw new FlowStopped(code); };

type Turn = Readonly<{ kind: string; id: string }> & Readonly<Record<string, unknown>>;

async function ask(flow: Flow, deadline: number, step: string, turn: Turn, field?: string) {
  const pending = { id: turn.id, n: flow.nextNumber, goal: step, fingerprint: turn.id,
    ...(field ? { kind: 'form' as const, fields: [{ name: field }] } : { kind: 'confirm' as const, fields: [] }) };
  await flow.send('turn', { v: 1, flowStep: step, turn }, state => ({ ...state, pending }));
  const event = await flow.next(deadline);
  if (event.kind === 'ended') return stop(event.outcome === 'expired' ? FlowEnd.Expired : FlowEnd.Closed);
  return event.kind === 'answer' && !event.secret ? event.answer : stop(FlowEnd.Expired);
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
