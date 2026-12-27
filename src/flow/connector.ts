/**
 * A connector: where one provider's sign-in, addresses and safe lookups are written down. Data only, never code.
 * capy-cli, capy/service and keep-app each hold this file unchanged, so all three refuse the same connectors.
 */

type Texts = Readonly<Record<string, string>>;
export type SendStep = Readonly<{
  do: 'send'; method: string; url: string;
  json?: Readonly<Record<string, unknown>>; form?: Texts; headers?: Texts;
  /** Name to keep a reply field under, and the field's path. */
  hold?: Texts;
}>;
export type OpenStep = Readonly<{
  do: 'open'; url: string; query: Texts;
  /** What the return must carry, so an answer to another request is refused. */
  expect: Texts;
  hold: Texts;
}>;
export type Connector = Readonly<{
  connector: 3;
  id: string; service: string; label: string; version: number;
  addresses: readonly string[];
  signIn: readonly (SendStep | OpenStep)[];
  signOut: readonly SendStep[];
  headers: Texts;
  show: readonly Readonly<{ method: string; url: string }>[];
}>;
/** Values Capy makes fresh for each sign-in. */
export const oneTimeNames = ['redirect', 'oauth.verifier', 'oauth.challenge', 'oauth.state'] as const;

export class ConnectorRefused extends Error {
  readonly code = 'INVALID_CONNECTOR';
  constructor() { super('INVALID_CONNECTOR'); this.name = 'ConnectorRefused'; }
}
const refuse = (): never => { throw new ConnectorRefused(); };

type Row = Readonly<Record<string, unknown>>;
const row = (x: unknown): Row => x && typeof x === 'object' && !Array.isArray(x) ? x as Row : refuse();
const only = (x: unknown, keys: readonly string[]): Row => {
  const value = row(x);
  return Object.keys(value).every(k => keys.includes(k)) ? value : refuse();
};
const list = (x: unknown, max: number): readonly unknown[] => Array.isArray(x) && x.length <= max ? x : refuse();
const text = (x: unknown, pattern: RegExp): string => typeof x === 'string' && pattern.test(x) ? x : refuse();
const texts = (x: unknown): Texts => Object.fromEntries(Object.entries(row(x)).map(([k, v]) =>
  [k, typeof v === 'string' && v.length <= 500 ? v : refuse()]));
const heldName = /^[a-z][a-z0-9_]{0,63}$/;
const placeholder = /\{([a-z][a-z0-9_.]*)\}/g;
/** Every {name} used anywhere inside a value. */
const uses = (x: unknown): readonly string[] => Array.from(JSON.stringify(x ?? null).matchAll(placeholder), m => m[1]);

export function readConnector(raw: unknown): Connector {
  const c = only(raw, ['connector', 'id', 'service', 'label', 'version', 'addresses', 'signIn', 'signOut', 'headers', 'show']);
  if (c.connector !== 3 || typeof c.version !== 'number' || !Number.isSafeInteger(c.version) || c.version < 1) return refuse();
  const addresses = list(c.addresses, 16).map(a => {
    const origin = text(a, /^https:\/\/[a-z0-9.-]+(:\d+)?$/);
    return URL.canParse(origin) && new URL(origin).origin === origin ? origin : refuse();
  });
  // A fixed URL at a listed address. Held values never change where a request goes.
  const url = (x: unknown): string => {
    const value = text(x, /^https:\/\/[^\s{}?#]+$/);
    return URL.canParse(value) && new URL(value).href === value && addresses.includes(new URL(value).origin) ? value : refuse();
  };
  const method = (x: unknown) => text(x, /^(GET|POST|PUT|PATCH|DELETE)$/);
  const hold = (x: unknown) => {
    const names = texts(x);
    return Object.entries(names).every(([name, path]) => heldName.test(name) && /^[\w-]+(\.[\w-]+)*$/.test(path)) ? names : refuse();
  };
  const sendStep = (x: unknown): SendStep => {
    const s = only(x, ['do', 'method', 'url', 'json', 'form', 'headers', 'hold']);
    if (s.do !== 'send' || (s.json !== undefined && s.form !== undefined)) return refuse();
    return { do: 'send', method: method(s.method), url: url(s.url),
      ...(s.json === undefined ? {} : { json: row(s.json) }), ...(s.form === undefined ? {} : { form: texts(s.form) }),
      ...(s.headers === undefined ? {} : { headers: texts(s.headers) }), ...(s.hold === undefined ? {} : { hold: hold(s.hold) }) };
  };
  const openStep = (x: unknown): OpenStep => {
    const s = only(x, ['do', 'url', 'query', 'expect', 'hold']);
    const step: OpenStep = { do: 'open', url: url(s.url), query: texts(s.query), expect: texts(s.expect), hold: hold(s.hold) };
    // Without the one-time state in both directions, someone else's answer could be accepted.
    const state = '{oauth.state}';
    // shortcut: Keep's return page carries only `state` and `code`. Refused here, before a person is asked. Widen both together.
    const carried = Object.keys(step.expect).every(k => k === 'state') && Object.values(step.hold).every(k => k === 'code');
    return carried && Object.values(step.query).includes(state) && step.expect.state === state ? step : refuse();
  };
  const signIn = list(c.signIn, 12).map(s => row(s).do === 'open' ? openStep(s) : sendStep(s));
  const signOut = list(c.signOut, 4).map(sendStep);
  const headers = texts(c.headers);
  const checkUses = (known: readonly string[], x: unknown) => uses(x).every(name => known.includes(name)) ? known : refuse();
  // Each step may use only what an earlier step holds, so nothing is ever sent half filled.
  const known = signIn.reduce<readonly string[]>((names, step) =>
    [...checkUses(names, step), ...Object.keys(step.hold ?? {})], oneTimeNames);
  if (!addresses.length || !signIn.length || !Object.keys(headers).length || signIn.filter(s => s.do === 'open').length !== 1) return refuse();
  checkUses(known, headers);
  checkUses(known, signOut);
  return {
    connector: 3, id: text(c.id, /^[a-z][a-z0-9_-]{0,62}$/), service: text(c.service, /^[a-z][a-z0-9_-]{0,62}$/),
    label: text(c.label, /^[^\p{C}\p{Zl}\p{Zp}]{1,80}$/u), version: c.version, addresses, signIn, signOut, headers,
    show: list(c.show, 32).map(x => {
      const s = only(x, ['method', 'url']);
      return { method: method(s.method), url: url(s.url) };
    }),
  };
}

/** The exact text a person approves is what gets hashed, stored and run. */
export function parseConnector(source: string): Connector {
  if (new TextEncoder().encode(source).length > 15_000) return refuse();
  return readConnector((() => { try { return JSON.parse(source) as unknown; } catch { return refuse(); } })());
}
