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
type Named = Readonly<{ connector: 3; id: string; service: string; label: string; version: number }>;
/** A provider reached with requests. */
export type WebConnector = Named & Readonly<{
  tool?: undefined;
  key?: undefined;
  addresses: readonly string[];
  signIn: readonly (SendStep | OpenStep)[];
  signOut: readonly SendStep[];
  headers: Texts;
  show: readonly Readonly<{ method: string; url: string }>[];
}>;
/** The provider's own command line program. Capy downloads this exact copy into its own folder. */
export type Tool = Readonly<{
  name: string; version: string;
  /** One gzipped tar archive for each system, by Node's platform and processor names. */
  downloads: Readonly<Record<string, Readonly<{ url: string; sha256: string; file: string }>>>;
  /** {folder} is a private folder that exists only while a command runs. The sign-in must be kept inside it. */
  environment: Texts;
  /** Prints a link at or below `page`. With `paste` it then takes the code the person was shown there. Without, it finishes by itself.
   * `code` is the exact text printed right before a code that the page shows too, so the person can compare them. */
  signIn: Readonly<{ run: readonly string[]; page: string; paste: boolean; code?: string }>;
  /** Empty when the program can only forget the sign-in here, so the person has to end it at the provider. */
  signOut: readonly string[];
  /** What an agent may run: these first words, then the listed options, each as --name or --name=value. Only with `words`
   * may other words follow, such as a name for something new. The program can read the sign-in, so a command that sends
   * files, or an option that changes where it connects, doesn't belong here. `creates` is true when it makes a new
   * credential, so Capy never makes one twice. */
  run: readonly Readonly<{ command: readonly string[]; options: readonly string[]; words: boolean; creates: boolean }>[];
}>;
/** Requests an agent may send with the program's sign-in, for what the program itself can't do. */
export type ToolApi = Readonly<{
  /** The file inside {folder} that holds the sign-in, and the field when the file is JSON or TOML. Without one it is the whole text. */
  token: Readonly<{ file: string; field?: string }>;
  /** Headers that carry it, as {token}. */
  headers: Texts;
  /** Nothing else is sent, because this sign-in can often do everything the person can. A * stands for one part of the path, such as an ID.
   * `creates` is true when it makes a new credential, so Capy never makes one twice or without a name. */
  requests: readonly Readonly<{ method: string; url: string; creates: boolean }>[];
}>;
export type ToolConnector = Named & Readonly<{
  key?: undefined;
  tool: Tool;
  api?: ToolApi;
  /** Commands whose output the agent may read, word for word. */
  show: readonly (readonly string[])[];
}>;
/** What kind of credential a person may save once for the whole organization. A sign-in or a grant that belongs to one person must never be listed here. */
export const KeyKind = { SharedApp: 'shared-app-key' } as const;
export type KeyKind = (typeof KeyKind)[keyof typeof KeyKind];
export const KeyEnvironment = { Live: 'live', Sandbox: 'sandbox' } as const;
export type KeyEnvironment = (typeof KeyEnvironment)[keyof typeof KeyEnvironment];
/** A provider whose key a person copies from its website. Being published is what allows the organization to keep that key. */
export type KeyConnector = Named & Readonly<{
  tool?: undefined;
  /** `environments` is empty for a provider that has only one. */
  key: Readonly<{ kind: KeyKind; environments: readonly KeyEnvironment[] }>;
}>;
/** One with a sign-in, which a person approves for a project. */
export type SignInConnector = WebConnector | ToolConnector;
export type Connector = SignInConnector | KeyConnector;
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

const named = (c: Row): Named => ({
  connector: c.connector === 3 ? 3 : refuse(), id: text(c.id, /^[a-z][a-z0-9_-]{0,62}$/), service: text(c.service, /^[a-z][a-z0-9_-]{0,62}$/),
  label: text(c.label, /^[^\p{C}\p{Zl}\p{Zp}]{1,80}$/u),
  version: typeof c.version === 'number' && Number.isSafeInteger(c.version) && c.version >= 1 ? c.version : refuse(),
});
const page = (x: unknown): string => {
  const value = text(x, /^https:\/\/[^\s{}?#]+$/);
  return URL.canParse(value) && new URL(value).href === value && !new URL(value).username ? value : refuse();
};
/** Whether a link a program printed is at or below the page the connector names. */
export const opensPage = (link: string, start: string): boolean => {
  if (!URL.canParse(link)) return false;
  const [to, from] = [new URL(link), new URL(start)];
  return to.origin === from.origin && !to.username && !to.password &&
    (to.pathname === from.pathname || to.pathname.startsWith(from.pathname.replace(/\/?$/, '/')));
};
/** Whether a command is one of those listed, with nothing after it that isn't listed too. */
export const mayRun = (args: readonly string[], run: Tool['run']): boolean =>
  run.some(({ command, options, words }) => command.every((word, i) => word === args[i]) &&
    args.slice(command.length).every(arg => arg.startsWith('-') ? options.includes(arg.split('=', 1)[0]) : words));
/** Whether a request is one of those listed. Only a * may differ, and never in the address or the query. */
export const mayRequest = (method: string, { origin, pathname, search, hash }: URL, requests: ToolApi['requests']): boolean =>
  requests.some(rule => {
    const to = new URL(rule.url);
    const [wanted, given] = [to.pathname.split('/'), pathname.split('/')];
    return rule.method === method && to.origin === origin && to.search === search && !hash && wanted.length === given.length &&
      wanted.every((part, i) => part === '*' ? /^[A-Za-z0-9_-]+$/.test(given[i]) : part === given[i]);
  });
const readMethod = (x: unknown) => text(x, /^(GET|POST|PUT|PATCH|DELETE)$/);
function readToolApi(raw: unknown): ToolApi {
  const a = only(raw, ['token', 'headers', 'requests']);
  const headers = texts(a.headers);
  const token = only(a.token, ['file', 'field']);
  if (Object.entries(headers).some(([name, value]) => !/^[A-Za-z0-9-]{1,64}$/.test(name) || !/^[ -~]+$/.test(value))) return refuse();
  const requests = list(a.requests, 32).map(x => {
    const r = only(x, ['method', 'url', 'creates']);
    const url = text(r.url, /^https:\/\/[a-z0-9.-]+(:\d+)?\/[^\s{}#]{0,500}$/);
    if (typeof r.creates !== 'boolean' || !URL.canParse(url) || new URL(url).href !== url || new URL(url).search.includes('*') ||
      new URL(url).pathname.split('/').some(part => part.includes('*') && part !== '*')) return refuse();
    return { method: readMethod(r.method), url, creates: r.creates };
  });
  const used = uses(headers);
  if (!requests.length || !used.length || used.some(name => name !== 'token')) return refuse();
  return { headers, requests, token: { file: text(token.file, /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/),
    ...(token.field === undefined ? {} : { field: text(token.field, /^[\w-]+(\.[\w-]+)*$/) }) } };
}
const wordList = (x: unknown): readonly string[] => {
  const all = list(x, 24).map(word => text(word, /^[A-Za-z0-9_@%+=:,./-]{1,200}$/));
  return all.length ? all : refuse();
};
function readToolConnector(raw: Row): ToolConnector {
  const c = only(raw, ['connector', 'id', 'service', 'label', 'version', 'tool', 'api', 'show']);
  const t = only(c.tool, ['name', 'version', 'downloads', 'environment', 'signIn', 'signOut', 'run']);
  const login = only(t.signIn, ['run', 'page', 'paste', 'code']);
  const downloads = Object.fromEntries(Object.entries(row(t.downloads)).map(([system, value]) => {
    const d = only(value, ['url', 'sha256', 'file']);
    const file = text(d.file, /^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/);
    return [text(system, /^(darwin|linux)-(arm64|x64)$/), { url: page(d.url), sha256: text(d.sha256, /^[a-f0-9]{64}$/), file }];
  }));
  const environment = texts(t.environment);
  const plainValue = /^(?:\{folder\})?[A-Za-z0-9_./-]*$/;
  // These three belong to Capy: they decide what is run and where the sign-in lands.
  const own = ['PATH', 'HOME', 'TERM'];
  if (!Object.keys(downloads).length || Object.entries(environment).some(([key, value]) =>
    !/^[A-Z][A-Z0-9_]{0,63}$/.test(key) || own.includes(key) || /^(LD|DYLD|NODE|BUN)_/.test(key) || !plainValue.test(value) || value.includes('..'))) return refuse();
  const run = list(t.run, 32).map(x => {
    const r = only(x, ['command', 'options', 'words', 'creates']);
    if (typeof r.words !== 'boolean' || typeof r.creates !== 'boolean') return refuse();
    return { command: wordList(r.command), options: list(r.options, 32).map(o => text(o, /^--?[A-Za-z][A-Za-z0-9-]{0,40}$/)), words: r.words, creates: r.creates };
  });
  const show = list(c.show, 32).map(wordList);
  if (!run.length || !show.every(args => mayRun(args, run))) return refuse();
  return { ...named(c), show, ...(c.api === undefined ? {} : { api: readToolApi(c.api) }), tool: {
    name: text(t.name, /^[a-z][a-z0-9_-]{0,62}$/), version: text(t.version, /^[0-9][A-Za-z0-9.+-]{0,40}$/), downloads, environment,
    signIn: { run: wordList(login.run), page: page(login.page), paste: typeof login.paste === 'boolean' ? login.paste : refuse(),
      ...(login.code === undefined ? {} : { code: text(login.code, /^[!-~](?:[ -~]{0,78}[!-~])?$/) }) },
    signOut: list(t.signOut, 24).length ? wordList(t.signOut) : [], run } };
}

function readKeyConnector(raw: Row): KeyConnector {
  const c = only(raw, ['connector', 'id', 'service', 'label', 'version', 'key']);
  const k = only(c.key, ['kind', 'environments']);
  const environments = list(k.environments, 2).map(x => Object.values(KeyEnvironment).find(e => e === x) ?? refuse());
  return new Set(environments).size === environments.length
    ? { ...named(c), key: { kind: Object.values(KeyKind).find(kind => kind === k.kind) ?? refuse(), environments } } : refuse();
}

export function readConnector(raw: unknown): Connector {
  if (row(raw).key !== undefined) return readKeyConnector(row(raw));
  if (row(raw).tool !== undefined) return readToolConnector(row(raw));
  const c = only(raw, ['connector', 'id', 'service', 'label', 'version', 'addresses', 'signIn', 'signOut', 'headers', 'show']);
  const name = named(c);
  const addresses = list(c.addresses, 16).map(a => {
    const origin = text(a, /^https:\/\/[a-z0-9.-]+(:\d+)?$/);
    return URL.canParse(origin) && new URL(origin).origin === origin ? origin : refuse();
  });
  // A fixed URL at a listed address. Held values never change where a request goes.
  const url = (x: unknown): string => {
    const value = text(x, /^https:\/\/[^\s{}?#]+$/);
    return URL.canParse(value) && new URL(value).href === value && addresses.includes(new URL(value).origin) ? value : refuse();
  };
  const hold = (x: unknown) => {
    const names = texts(x);
    return Object.entries(names).every(([name, path]) => heldName.test(name) && /^[\w-]+(\.[\w-]+)*$/.test(path)) ? names : refuse();
  };
  const sendStep = (x: unknown): SendStep => {
    const s = only(x, ['do', 'method', 'url', 'json', 'form', 'headers', 'hold']);
    if (s.do !== 'send' || (s.json !== undefined && s.form !== undefined)) return refuse();
    return { do: 'send', method: readMethod(s.method), url: url(s.url),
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
    ...name, addresses, signIn, signOut, headers,
    show: list(c.show, 32).map(x => {
      const s = only(x, ['method', 'url']);
      return { method: readMethod(s.method), url: url(s.url) };
    }),
  };
}

/** Refuses one without a sign-in, because nobody is ever asked to approve that kind. */
export function parseSignInConnector(source: string): SignInConnector {
  const connector = parseConnector(source);
  return connector.key ? refuse() : connector;
}

/** The exact text a person approves is what gets hashed, stored and run. */
export function parseConnector(source: string): Connector {
  if (new TextEncoder().encode(source).length > 15_000) return refuse();
  return readConnector((() => { try { return JSON.parse(source) as unknown; } catch { return refuse(); } })());
}
