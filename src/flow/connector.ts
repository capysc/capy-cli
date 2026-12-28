/**
 * A connector: where one provider's sign-in, addresses and safe lookups are written down. Data only, never code.
 * capy-cli, capy/service, keep-app and capy-connectors each hold this file unchanged, so all four refuse the same connectors.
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
/** How Capy gets access to the provider. Every connector says so, and nothing may work it out from anything else in the file. */
export const Auth = {
  /** The person approves Capy on the provider's own page. */
  OAuth: 'oauth',
  /** The person signs in through the provider's own command line program. */
  ProviderCli: 'provider_cli',
  /** An owner or admin pastes a key once, and the organization keeps it. */
  OrgKey: 'org_key',
} as const;
export type Auth = (typeof Auth)[keyof typeof Auth];
type Named = Readonly<{ connector: 3; id: string; service: string; label: string; version: number }>;
/** A provider reached with requests. */
export type WebConnector = Named & Readonly<{
  auth: typeof Auth.OAuth;
  addresses: readonly string[];
  signIn: readonly (SendStep | OpenStep)[];
  signOut: readonly SendStep[];
  headers: Texts;
  show: readonly Readonly<{ method: string; url: string }>[];
}>;
/** The provider's own command line program. Capy downloads this exact copy into its own folder. */
export type Tool = Readonly<{
  name: string; version: string;
  /** The page about this exact version, where a person can see what the program is. */
  about: string;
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
  auth: typeof Auth.ProviderCli;
  tool: Tool;
  api?: ToolApi;
  /** Commands whose output the agent may read, word for word. */
  show: readonly (readonly string[])[];
}>;
export const KeyEnvironment = { Live: 'live', Sandbox: 'sandbox' } as const;
export type KeyEnvironment = (typeof KeyEnvironment)[keyof typeof KeyEnvironment];
/** A provider whose key a person copies from its website. Being published is what allows the organization to keep that key.
 * A sign-in or a grant that belongs to one person must never be one of these. */
export type KeyConnector = Named & Readonly<{
  auth: typeof Auth.OrgKey;
  /** `from` tells a person what the key is and where it comes from. `environments` is empty for a provider that has only one. */
  key: Readonly<{ from: string; environments: readonly KeyEnvironment[] }>;
}>;
/** One with a sign-in, which a person approves for a project. */
export type SignInConnector = WebConnector | ToolConnector;
export type Connector = SignInConnector | KeyConnector;
/** Values Capy makes fresh for each sign-in. */
export const oneTimeNames = ['redirect', 'oauth.verifier', 'oauth.challenge', 'oauth.state'] as const;

export const ConnectorIssue = {
  Invalid: 'INVALID_CONNECTOR',
  /** `auth` is missing, or isn't one of the types. */
  Auth: 'CONNECTOR_AUTH_INVALID',
  /** The rest of the file doesn't do what `auth` says. */
  AuthMismatch: 'CONNECTOR_AUTH_MISMATCH',
} as const;
export type ConnectorIssue = (typeof ConnectorIssue)[keyof typeof ConnectorIssue];
export class ConnectorRefused extends Error {
  readonly code: ConnectorIssue;
  constructor(code: ConnectorIssue) { super(code); this.name = 'ConnectorRefused'; this.code = code; }
}
const refuse = (issue: ConnectorIssue = ConnectorIssue.Invalid): never => { throw new ConnectorRefused(issue); };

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
/** Every {name} used in a value. A field's own name is never filled in, so it doesn't count. */
const uses = (x: unknown): readonly string[] => {
  if (typeof x === 'string') return Array.from(x.matchAll(placeholder), m => m[1]);
  return x && typeof x === 'object' ? Object.values(x).flatMap(uses) : [];
};

const shortText = /^[^\p{C}\p{Zl}\p{Zp}]{1,80}$/u;
const about = ['connector', 'id', 'service', 'label', 'version', 'auth'] as const;
/** What each type is made of. A section that belongs to another type is refused. */
const sections: Readonly<Record<Auth, Readonly<{ required: readonly string[]; optional: readonly string[] }>>> = {
  [Auth.OAuth]: { required: ['addresses', 'signIn', 'signOut', 'headers', 'show'], optional: [] },
  [Auth.ProviderCli]: { required: ['tool', 'show'], optional: ['api'] },
  [Auth.OrgKey]: { required: ['key'], optional: [] },
};
const sectionNames = Object.values(sections).flatMap(({ required, optional }) => [...required, ...optional]);

const named = (c: Row): Named => ({
  connector: c.connector === 3 ? 3 : refuse(), id: text(c.id, /^[a-z][a-z0-9_-]{0,62}$/), service: text(c.service, /^[a-z][a-z0-9_-]{0,62}$/),
  label: text(c.label, shortText),
  version: typeof c.version === 'number' && Number.isSafeInteger(c.version) && c.version >= 1 ? c.version : refuse(),
});
const page = (x: unknown): string => {
  const value = text(x, /^https:\/\/[^\s{}?#]{1,500}$/);
  return URL.canParse(value) && new URL(value).href === value && !new URL(value).username && !new URL(value).password ? value : refuse();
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
function readToolConnector(c: Row): ToolConnector {
  const t = only(c.tool, ['name', 'version', 'about', 'downloads', 'environment', 'signIn', 'signOut', 'run']);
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
  return { ...named(c), auth: Auth.ProviderCli, show, ...(c.api === undefined ? {} : { api: readToolApi(c.api) }), tool: {
    name: text(t.name, /^[a-z][a-z0-9_-]{0,62}$/), version: text(t.version, /^[0-9][A-Za-z0-9.+-]{0,40}$/), about: page(t.about), downloads, environment,
    signIn: { run: wordList(login.run), page: page(login.page), paste: typeof login.paste === 'boolean' ? login.paste : refuse(),
      ...(login.code === undefined ? {} : { code: text(login.code, /^[!-~](?:[ -~]{0,78}[!-~])?$/) }) },
    signOut: list(t.signOut, 24).length ? wordList(t.signOut) : [], run } };
}

function readKeyConnector(c: Row): KeyConnector {
  const k = only(c.key, ['from', 'environments']);
  const environments = list(k.environments, 2).map(x => Object.values(KeyEnvironment).find(e => e === x) ?? refuse());
  return new Set(environments).size === environments.length
    ? { ...named(c), auth: Auth.OrgKey, key: { from: text(k.from, shortText), environments } } : refuse();
}

/** The page gives a code, a later request exchanges it, and only what came of that reaches the provider. */
function isOAuth(signIn: readonly (SendStep | OpenStep)[], headers: Texts): boolean {
  const opened = signIn.findIndex(s => s.do === 'open');
  const codes = Object.keys(signIn[opened]?.hold ?? {});
  // What a request returns counts only when that request used the code, or something the code led to.
  const reached = signIn.slice(opened + 1).reduce<readonly string[]>((names, s) =>
    uses(s).some(name => names.includes(name)) ? [...names, ...Object.keys(s.hold ?? {})] : names, codes);
  const used = uses(headers);
  return used.length > 0 && used.every(name => reached.includes(name) && !codes.includes(name));
}

function readWebConnector(c: Row): WebConnector {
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
  // Each step may use only what an earlier step holds, so nothing is ever sent half filled. A name is held once, so it always means the same value.
  const known = signIn.reduce<readonly string[]>((names, step) => {
    const held = Object.keys(step.hold ?? {});
    return held.some(name => names.includes(name)) ? refuse() : [...checkUses(names, step), ...held];
  }, oneTimeNames);
  if (!addresses.length || !signIn.length || !Object.keys(headers).length || signIn.filter(s => s.do === 'open').length !== 1) return refuse();
  checkUses(known, headers);
  checkUses(known, signOut);
  if (!isOAuth(signIn, headers)) return refuse(ConnectorIssue.AuthMismatch);
  return {
    ...name, auth: Auth.OAuth, addresses, signIn, signOut, headers,
    show: list(c.show, 32).map(x => {
      const s = only(x, ['method', 'url']);
      return { method: readMethod(s.method), url: url(s.url) };
    }),
  };
}

const readers: Readonly<Record<Auth, (c: Row) => Connector>> = {
  [Auth.OAuth]: readWebConnector,
  [Auth.ProviderCli]: readToolConnector,
  [Auth.OrgKey]: readKeyConnector,
};

export function readConnector(raw: unknown): Connector {
  const c = row(raw);
  const auth = Object.values(Auth).find(a => a === c.auth) ?? refuse(ConnectorIssue.Auth);
  const { required, optional } = sections[auth];
  const allowed = [...required, ...optional];
  if (required.some(name => c[name] === undefined) || sectionNames.some(name => c[name] !== undefined && !allowed.includes(name))) return refuse(ConnectorIssue.AuthMismatch);
  return readers[auth](only(c, [...about, ...allowed]));
}

/** Refuses a key kept by the organization, because nobody is ever asked to approve that type. */
export function parseSignInConnector(source: string): SignInConnector {
  const connector = parseConnector(source);
  return connector.auth === Auth.OrgKey ? refuse(ConnectorIssue.AuthMismatch) : connector;
}

/** The exact text a person approves is what gets hashed, stored and run. */
export function parseConnector(source: string): Connector {
  if (new TextEncoder().encode(source).length > 15_000) return refuse();
  return readConnector((() => { try { return JSON.parse(source) as unknown; } catch { return refuse(); } })());
}
