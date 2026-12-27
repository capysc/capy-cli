/** Runs a connector's sign-in list. Capy can send a request, open a page and catch its return, and hold a value. */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { WebConnector, OpenStep, SendStep } from './connector';
import type { Access } from './request';

type Held = Readonly<Record<string, string>>;
type Send = (url: string, options: RequestInit) => Promise<Response>;
/** Shows the sign-in page to the person and returns what the provider sent back. */
export type Person = (url: string, state: string) => Promise<Held>;

export enum SignInRefusal {
  /** The provider refused a request, or its reply lacked what the list needs. */
  Provider = 'SIGN_IN_FAILED',
  /** The answer belongs to another request, or the person declined. */
  Return = 'SIGN_IN_NOT_COMPLETED',
}
export class SignInRefused extends Error {
  constructor(readonly code: SignInRefusal) { super(code); this.name = 'SignInRefused'; }
}
const refuse = (code: SignInRefusal): never => { throw new SignInRefused(code); };

const fill = (text: string, held: Held): string => text.replace(/\{([a-z][a-z0-9_.]*)\}/g, (_, name: string) =>
  Object.hasOwn(held, name) ? held[name] : refuse(SignInRefusal.Provider));
const fillAll = (row: Held, held: Held): Held => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, fill(v, held)]));
const fillJson = (x: unknown, held: Held): unknown => {
  if (typeof x === 'string') return fill(x, held);
  if (Array.isArray(x)) return x.map(v => fillJson(v, held));
  return x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, fillJson(v, held)])) : x;
};
const at = (x: unknown, path: string): unknown => path.split('.').reduce<unknown>((v, key) =>
  v && typeof v === 'object' && Object.hasOwn(v, key) ? (v as Readonly<Record<string, unknown>>)[key] : undefined, x);
const take = (body: unknown, hold: Held, code: SignInRefusal): Held => Object.fromEntries(Object.entries(hold).map(([name, path]) => {
  const value = at(body, path);
  return [name, typeof value === 'string' && value ? value : refuse(code)];
}));

const post = async (step: SendStep, held: Held, send: Send): Promise<Held> => {
  // The original error may quote the request, so only a code leaves here.
  const response = await send(step.url, {
    method: step.method, redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { ...(step.json ? { 'Content-Type': 'application/json' } : {}), ...fillAll(step.headers ?? {}, held) },
    ...(step.json ? { body: JSON.stringify(fillJson(step.json, held)) } : {}),
    ...(step.form ? { body: new URLSearchParams(fillAll(step.form, held)) } : {}),
  }).catch(() => refuse(SignInRefusal.Provider));
  if (!response.ok) return refuse(SignInRefusal.Provider);
  return step.hold ? take(await response.json().catch(() => refuse(SignInRefusal.Provider)), step.hold, SignInRefusal.Provider) : {};
};
const open = async (step: OpenStep, held: Held, person: Person): Promise<Held> => {
  const answer = await person(step.url + '?' + new URLSearchParams(fillAll(step.query, held)), held['oauth.state']);
  return Object.entries(step.expect).every(([key, value]) => answer[key] === fill(value, held))
    ? take(answer, step.hold, SignInRefusal.Return) : refuse(SignInRefusal.Return);
};

export async function signIn(connector: WebConnector, redirect: string, person: Person, send: Send = fetch) {
  const verifier = randomBytes(32).toString('base64url');
  const run = async (index: number, held: Held): Promise<Held> => {
    const step = connector.signIn[index];
    if (!step) return held;
    const more = step.do === 'send' ? await post(step, held, send) : await open(step, held, person);
    return run(index + 1, { ...held, ...more });
  };
  const held = await run(0, { redirect, 'oauth.verifier': verifier, 'oauth.state': randomUUID(),
    'oauth.challenge': createHash('sha256').update(verifier).digest('base64url') });
  const access: Access = { addresses: connector.addresses, headers: fillAll(connector.headers, held), show: connector.show };
  /** True only when the provider confirmed every sign-out request. */
  const signOut = async (): Promise<boolean> => (await Promise.allSettled(connector.signOut.map(step => post(step, held, send))))
    .every(result => result.status === 'fulfilled');
  return { access, signOut };
}
