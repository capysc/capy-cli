/** Sends the agent's own request with the person's sign-in. A thin wrapper on the built-in fetch(). */
import { scrub } from '../utils/scrub';
import { mayRequest, type ToolApi } from './connector';

export type Access = Readonly<{
  /** Origins the approved connector lists. Nothing else is contacted. */
  addresses: readonly string[];
  /** When present, the only requests that are sent. */
  requests?: ToolApi['requests'];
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
  /** The connector lists exact requests, and this isn't one. */
  Listed = 'REQUEST_NOT_ALLOWED',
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
type Fields = Readonly<Record<string, unknown>>;
/** One part of a path: a field, a position in a list, or `field:text` for the only item in a list with that field. */
const inside = (x: unknown, key: string): unknown => {
  if (!x || typeof x !== 'object') return undefined;
  const colon = key.indexOf(':');
  if (!Array.isArray(x) || colon < 1) return Object.hasOwn(x, key) ? (x as Fields)[key] : undefined;
  const matches = x.filter((item: unknown) => !!item && typeof item === 'object' && Object.hasOwn(item, key.slice(0, colon)) &&
    (item as Fields)[key.slice(0, colon)] === key.slice(colon + 1));
  return matches.length === 1 ? matches[0] : undefined;
};
const at = (value: unknown, path: string): unknown => path.split('.').reduce(inside, value);
/** Names of the text fields in a reply, never their contents. */
const fieldNames = (value: unknown, before = '', depth = 3): readonly string[] =>
  !value || typeof value !== 'object' || !depth ? [] : Object.entries(value).flatMap(([key, inner]) => {
    if (!/^(?:[A-Za-z_][\w-]{0,40}|\d{1,3})$/.test(key) || scrub(key) !== key) return [];
    return typeof inner === 'string' ? [before + key] : fieldNames(inner, before + key + '.', depth - 1);
  }).slice(0, 50);
const json = (text: string): unknown => { try { return JSON.parse(text); } catch { return undefined; } };
/** What a tool printed: JSON, or the part of TOML that settings files use, which is text on one line, at the top or under one [name]. The rest of the TOML is left out.
 * shortcut: no nested tables, numbers or text over several lines, add them when a tool's output needs them. */
export function readOutput(text: string): unknown {
  const parsed = json(text);
  if (parsed !== undefined) return parsed;
  if (/'''|"""|[\u2028\u2029]/.test(text)) return undefined;
  const quoted = (value: string) => value.startsWith("'") ? value.slice(1, -1) : json(value);
  const parts = text.split(/\r?\n(?=[ \t]*\[)/).map(part => {
    const name = /^\s*\[([^\]]*)\]/.exec(part)?.[1].trim();
    const fields = Array.from(part.matchAll(/^[ \t]*([\w-]+)[ \t]*=[ \t]*('[^'\r\n]*'|"(?:[^"\\\r\n]|\\.)*")[ \t]*(?:#.*)?$/gm), m => [m[1], quoted(m[2])] as const);
    return { name, fields };
  });
  const entries = parts.flatMap(({ name, fields }) => name === undefined ? fields : /^[\w-]+$/.test(name) ? [[name, Object.fromEntries(fields)] as const] : []);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

/** Checks everything that can be checked before the provider is contacted. */
export function checkRequest(request: FlowRequest, access: Access, allowed: readonly string[]): URL {
  const url = address(request.url, access);
  if (!methods.includes(request.method)) return refuse(RequestRefusal.Method);
  if (request.body !== undefined && (request.method === 'GET' || json(request.body) === undefined)) return refuse(RequestRefusal.Body);
  if (access.requests && !mayRequest(request.method, url, access.requests)) return refuse(RequestRefusal.Listed);
  const names = Object.values(request.save);
  if (names.some(name => !allowed.includes(name)) || new Set(names).size !== names.length) return refuse(RequestRefusal.Variable);
  return url;
}

/** Takes the values to save out of a reply. If any is missing, only the names of the fields that were there come back. */
export function takeValues(text: string, save: Readonly<Record<string, string>>, read = json) {
  const parsed = read(text);
  const found = Object.entries(save).map(([path, name]) => [name, at(parsed, path)] as const);
  const values = found.filter((entry): entry is readonly [string, string] => typeof entry[1] === 'string' && entry[1] !== '');
  return values.length < found.length ? { parsed, held: {}, missing: fieldNames(parsed) } : { parsed, held: Object.fromEntries(values) };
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
  const { parsed, held, missing } = takeValues(text, request.save);
  if (missing) return { status, hidden: true, held, missing };
  // A reply that holds a value being saved is never shown, whatever the connector says. Nor is a reply to a request
  // that can change something, since it could hold a new credential.
  const shown = request.method === 'GET' && !Object.keys(held).length && access.show.some(rule =>
    rule.method === request.method && rule.url === url.href);
  return { status, hidden: !shown, held, ...(shown ? { body: parsed } : {}) };
}
