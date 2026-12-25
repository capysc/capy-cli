/** Sends the agent's own request with the person's sign-in. A thin wrapper on the built-in fetch(). */
import { scrub } from '../utils/scrub';

export type Access = Readonly<{
  /** Origins the approved connector lists. Nothing else is contacted. */
  addresses: readonly string[];
  /** Headers that carry the sign-in, already filled in. */
  headers: Readonly<Record<string, string>>;
  /** Lookups whose replies the agent may read. The whole address must match, since a query can change what comes back. */
  show: readonly Readonly<{ method: string; url: string }>[];
}>;
export type FlowRequest = Readonly<{
  url: string;
  method: string;
  body?: string;
  /** Reply field to variable name, for values that go straight into Capy. */
  save: Readonly<Record<string, string>>;
}>;
export type FlowReply = Readonly<{
  status: number;
  /** Present only for a lookup the connector marks as safe to show. */
  body?: unknown;
  hidden: boolean;
  held: Readonly<Record<string, string>>;
  /** Set when the provider accepted the request but a value to save wasn't in its reply: the field names that were. */
  missing?: readonly string[];
}>;
export enum RequestRefusal {
  Address = 'ADDRESS_NOT_ALLOWED',
  Method = 'INVALID_METHOD',
  Body = 'INVALID_BODY',
  Variable = 'VARIABLE_NOT_IN_PLAN',
  /** No complete reply. A request that creates something may still have worked, so never repeat it blindly. */
  Unconfirmed = 'REPLY_UNCONFIRMED',
  MissingValue = 'SAVED_FIELD_MISSING',
}
export class RequestRefused extends Error {
  constructor(readonly code: RequestRefusal) { super(code); this.name = 'RequestRefused'; }
}
const refuse = (code: RequestRefusal): never => { throw new RequestRefused(code); };

const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const address = (text: string, access: Access) => {
  const url = URL.canParse(text) ? new URL(text) : refuse(RequestRefusal.Address);
  return access.addresses.includes(url.origin) && !url.username && !url.password ? url : refuse(RequestRefusal.Address);
};
const at = (value: unknown, path: string): unknown => path.split('.').reduce<unknown>((x, key) =>
  x && typeof x === 'object' && Object.hasOwn(x, key) ? (x as Readonly<Record<string, unknown>>)[key] : undefined, value);
/** Names of the text fields in a reply, never their contents. */
const fieldNames = (value: unknown, before = '', depth = 3): readonly string[] =>
  !value || typeof value !== 'object' || Array.isArray(value) || !depth ? [] : Object.entries(value).flatMap(([key, inner]) => {
    if (!/^[A-Za-z_][\w-]{0,40}$/.test(key) || scrub(key) !== key) return [];
    return typeof inner === 'string' ? [before + key] : fieldNames(inner, before + key + '.', depth - 1);
  }).slice(0, 50);
const json = (text: string): unknown => { try { return JSON.parse(text); } catch { return undefined; } };

/** Checks everything that can be checked before the provider is contacted. */
export function checkRequest(request: FlowRequest, access: Access, allowed: readonly string[]): URL {
  const url = address(request.url, access);
  if (!methods.includes(request.method)) return refuse(RequestRefusal.Method);
  if (request.body !== undefined && (request.method === 'GET' || json(request.body) === undefined)) return refuse(RequestRefusal.Body);
  const names = Object.values(request.save);
  if (names.some(name => !allowed.includes(name)) || new Set(names).size !== names.length) return refuse(RequestRefusal.Variable);
  return url;
}

type Send = (url: URL, options: RequestInit) => Promise<Response>;
export async function sendRequest(request: FlowRequest, access: Access, allowed: readonly string[],
  send: Send = fetch): Promise<FlowReply> {
  const url = checkRequest(request, access, allowed);
  const { body } = request;
  const exchange = async () => {
    // A redirect could carry the sign-in somewhere the connector never listed.
    const response = await send(url, {
      method: request.method, redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...access.headers },
      ...(body === undefined ? {} : { body }),
    });
    return { status: response.status, ok: response.ok, text: await response.text() };
  };
  // The original error may quote the request, so it goes no further.
  const { status, ok, text } = await exchange().catch(() => refuse(RequestRefusal.Unconfirmed));
  if (!ok) return { status, hidden: true, held: {} };
  const parsed = json(text);
  const found = Object.entries(request.save).map(([path, name]) => [name, at(parsed, path)] as const);
  const values = found.filter((entry): entry is readonly [string, string] => typeof entry[1] === 'string' && entry[1] !== '');
  if (values.length < found.length) return { status, hidden: true, held: {}, missing: fieldNames(parsed) };
  const held = Object.fromEntries(values);
  // A reply that holds a value being saved is never shown, whatever the connector says. Nor is a reply to a request
  // that can change something, since it could hold a new credential.
  const shown = request.method === 'GET' && !Object.keys(held).length && access.show.some(rule =>
    rule.method === request.method && rule.url === url.href);
  return { status, hidden: !shown, held, ...(shown ? { body: parsed } : {}) };
}
