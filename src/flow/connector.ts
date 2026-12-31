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
/** One request that delivers values. It has only a path, so the key never goes anywhere but the connector's address.
 * A value may use the {names} its place allows. One that is only a {name} keeps its type. One that uses a name nothing was given for is left out. */
export type OutRequest = Readonly<{ method: string; path: string; query?: Texts; json?: Readonly<Record<string, unknown>> }>;
/** What a saved target may say, under the names in its `options`. */
export const OptionUse = {
  Required: 'required',
  Optional: 'optional',
  /** Allowed there, but nothing here needs it. */
  Unused: 'unused',
} as const;
export type OptionUse = (typeof OptionUse)[keyof typeof OptionUse];
/** What only Capy knows and a reply can be held to, when a pull request is what starts the deployment. */
export const PullRequestFact = {
  /** The field is the branch the pull request merges into. */
  MergesHere: 'merges_here',
  /** The field is empty, or lists paths that cover keep.lock. */
  WatchesLock: 'watches_lock',
} as const;
export type PullRequestFact = (typeof PullRequestFact)[keyof typeof PullRequestFact];
type Match = Readonly<{ field: string; is: string | boolean }>;
/** Must hold before anything is written. `otherwise` tells the person what to do when it doesn't. */
export type OutCheck = Readonly<{
  /** Absent: the reply that holds the variables. */
  read?: OutRequest;
  /** Checked only when this holds in the reply that holds the variables. */
  when?: Match;
  /** The first of these fields that has a value counts. Empty: the reply itself, for one that is a single text. */
  fields: readonly string[];
  /** Without this, `atLeast` or `fact`, the field only has to have a value. */
  is?: string | boolean;
  /** A version like 1.2.3, which the field has to reach. */
  atLeast?: string;
  fact?: PullRequestFact;
  /** Only when a pull request is what starts the deployment. Always true with `fact`. */
  pullRequest: boolean;
  otherwise: string;
  /** Shown with `otherwise`, for looking it up. Capy never decides anything by it. */
  code?: string;
  /** Say it and go on, even when the check couldn't be made. */
  warn?: boolean;
}>;
/** The provider keeps all variables in one text, as NAME=value lines. Capy changes only its own marked part of it. */
export type TextDelivery = Readonly<{
  read: OutRequest;
  /** Where the text is in the reply. */
  field: string;
  /** Uses {text}, and {read.FIELD} for a field that has to be sent back as it was. */
  write: OutRequest;
  /** A value with one of these in it is refused, because the provider would replace that part. With `when`, only where that holds in the reply that holds the text. */
  reserved: readonly Readonly<{ text: string; when?: Match }>[];
}>;
/** Holds when the record's field is `is`, or is none of `not`. Capy saves and shows `code`, and never decides anything by it. */
export type ImportCase = Readonly<{ field: string; is?: string | boolean; not?: readonly string[]; code: string }>;
/** The provider keeps one record for each variable, and a record can serve several environments. */
export type RecordDelivery = Readonly<{
  list: OutRequest;
  /** Where the records are in the reply. */
  items: string;
  /** The list is complete only when `next` is empty and each of `zero` is missing or 0. */
  complete: Readonly<{ next?: string; zero: readonly string[] }>;
  id: string;
  name: string;
  value: string;
  environment: Readonly<{
    /** The option that names it. */
    option: string;
    /** Names the provider always has, and the record field that lists them. */
    fixed: Readonly<{ names: readonly string[]; field: string }>;
    /** Any other name is looked up as {environment}: the text of `option` here when the target has it, else the name itself. */
    lookup?: Readonly<{ read: OutRequest; option?: string; id: string; field: string }>;
  }>;
  /** A field that limits a record further, which counts only for one fixed environment. */
  narrow: readonly Readonly<{ field: string; option: string; environment: string;
    /** Why an import leaves out a record that is limited further than the place. */
    code?: string }>[];
  /** Records an import leaves out. The first that holds counts, before `narrow`. */
  skip?: readonly ImportCase[];
  /** Values the provider has but won't show. An import keeps the name without a value. Checked after `narrow`. */
  unreadable?: readonly ImportCase[];
  /** Reads one record with its value, as {record.id}. */
  read: OutRequest;
  /** The value can be compared only when one of these holds. Otherwise it is written, and reported as not verified. */
  readable: readonly Match[];
  /** Marks a value the provider never shows again. A record made in place of such a one gets the same mark. */
  hidden?: Match;
  /** Uses {name} and {value}. Capy adds the environment fields itself. */
  create: OutRequest;
  /** Where a reply that reads as a success lists what failed. */
  failed?: string;
  /** Changes {record.id}. Uses {value}. Capy sends its environment fields instead of `json` when it takes one environment off. */
  edit: OutRequest;
}>;
/** Starts the deployment, and says how to follow the one it started. */
export type OutRelease = Readonly<{
  request: OutRequest;
  /** Ours is the first one that wasn't listed before the request. `items` is absent when the reply is the list itself. */
  follow?: Readonly<{ list: OutRequest; items?: string; id: string; status: string; done: readonly string[]; failed: readonly string[];
    /** Reads the log of a deployment that failed, as {deployment.id}. `field` is absent when the reply is the log itself. */
    log?: Readonly<{ read: OutRequest; field?: string }> }>;
}>;
/** Where a step of `find` gets its rows. */
export type FindSource =
  /** Rows that are always there. `onlyWhenAlone`: finding targets passes over them when the same project has variables in any other row. */
  | Readonly<{ rows: readonly Texts[]; onlyWhenAlone?: boolean }>
  /** A list inside an earlier row, as STEP.FIELD. */
  | Readonly<{ in: string }>
  /** Without `items` the reply is the list, or the one row. `next` is the reply field that says where the next page starts, and the query it goes into. */
  | Readonly<{ read: OutRequest; items?: string; next?: Readonly<{ field: string; query: string }> }>;
/** Runs once for each row of the step before it, which it uses as {STEP.FIELD}. The first row with the same `id` field counts. */
export type FindStep = Readonly<{ as: string; id?: string; from: readonly FindSource[];
  /** Reads the one row a person named, as {given}, for a key that can't list them all. */
  one?: OutRequest;
  /** What to go on with when the key may not read that row. The first that works counts. `read` can use what a person named for another step, as {named.STEP}, and is passed over when they didn't.
   * What a person typed is never saved: the row's `id` comes from the reply, and nothing filled with {given} may go into `options` or `imports`. */
  refused?: readonly Readonly<{ read: OutRequest; row: Texts }>[] }>;
/** What Capy knows how to show about a place, and to match with a repository. */
export const FindColumn = {
  Account: 'account', Project: 'project', Environment: 'environment', Name: 'name',
  Owner: 'owner', Repo: 'repo', Branch: 'branch',
  /** Has a value when the place is linked to a repository, on any host. With no `owner` or `repo` beside it, Capy can't match that host. */
  GitHost: 'gitHost',
  /** The folder that is built, from the top of the repository. */
  Folder: 'folder',
  /** A file in that folder, for a provider that names only the file. */
  File: 'file',
} as const;
export type FindColumn = (typeof FindColumn)[keyof typeof FindColumn];
/** Lists the places a key can see. A row of the last step is one place. */
export type OutFind = Readonly<{
  steps: readonly FindStep[];
  /** The options a target gets for that row. One without a value is left out. */
  options: Texts;
  /** The first value that is there counts. `when` names a field as STEP.FIELD. */
  shows: Readonly<Partial<Record<FindColumn, readonly Readonly<{ value: string; when?: Match }>[]>>>;
}>;
/** Lets a person bring the values of a place into Capy. Nothing at the provider changes. */
export type OutImports = Readonly<{
  /** What keep.lock records with each variable: one {STEP.FIELD}, or {record.FIELD} for a provider that keeps records. One without a value is left out. */
  fields: Texts;
  /** Flags of the command, and the step of `find` whose row each one names. */
  flags: Texts;
  /** The values belong to the whole repository, whatever folder `find` shows. */
  root?: true;
}>;
/** One kind of place values can go. A saved target belongs to the first that needs nothing the target lacks and knows everything it has. */
export type OutPlace = Readonly<{
  options: Readonly<Record<string, OptionUse>>;
  /** What keep.lock records about the place. Each is exactly one option, so a change to the target can be seen. */
  ref: Texts;
  checks: readonly OutCheck[];
  /** Exactly one of these two. */
  text?: TextDelivery;
  records?: RecordDelivery;
  /** Absent when the provider only deploys by itself, once a pull request is merged. */
  release?: OutRelease;
  /** Absent: a person types the options. */
  find?: OutFind;
  /** Absent: values only go there. Needs `find`. */
  imports?: OutImports;
}>;
/** Which variables start out ticked when a target is set up. The person can change them, and nothing else depends on it. */
export const Ticked = {
  All: 'all',
  /** All but the ones build tools put in the browser. */
  NotPublic: 'not_public',
} as const;
export type Ticked = (typeof Ticked)[keyof typeof Ticked];
/** How `capy deploy` delivers values to this provider. The key itself is never in here. */
export type Out = Readonly<{
  /** What Capy asks for each option when a person sets up a target. */
  asks: Texts;
  /** Absent: all of them. */
  ticked?: Ticked;
  /** Fixed for everyone, or each organization's own: named by `option`, and used only when it is the one saved with the key. */
  address: string | Readonly<{ option: string; saved: string; path: string }>;
  key: Readonly<{
    /** The organization's saved key, and the one it may use instead. */
    saved: string; shared: string;
    /** The variable that can hold a person's own key. */
    variable: string;
    /** Where a key is made. Starts with / when that is at the organization's own address. */
    page: string;
  }>;
  /** Headers that carry it, as {key}. */
  headers: Texts;
  places: readonly OutPlace[];
}>;
/** A provider whose key a person copies from its website. Being published is what allows the organization to keep that key.
 * A sign-in or a grant that belongs to one person must never be one of these. */
export type KeyConnector = Named & Readonly<{
  auth: typeof Auth.OrgKey;
  /** `from` tells a person what the key is and where it comes from. `environments` is empty for a provider that has only one.
   * Only the organization keeps the key. `projectCopy` is a temporary exception: the app reads the key itself,
   * until the key can create a separate one for each project. Remove it then. */
  key: Readonly<{ from: string; environments: readonly KeyEnvironment[]; projectCopy?: true }>;
  out?: Out;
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
  [Auth.OrgKey]: { required: ['key'], optional: ['out'] },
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

const fieldPath = (x: unknown): string => text(x, /^[\w-]{1,64}(\.[\w-]{1,64}){0,7}$/);
const optionName = (x: unknown): string => text(x, /^[a-z][A-Za-z0-9]{0,63}$/);
const sentence = (x: unknown): string => text(x, /^[^\p{C}\p{Zl}\p{Zp}]{1,200}$/u);
const some = <T>(all: readonly T[]): readonly T[] => all.length ? all : refuse();
const memberOf = <T extends string>(all: Readonly<Record<string, T>>, x: unknown): T => Object.values(all).find(v => v === x) ?? refuse();
const flag = (x: unknown): boolean => typeof x === 'boolean' ? x : refuse();
const readMatch = (x: unknown): Match => {
  const m = only(x, ['field', 'is']);
  return { field: fieldPath(m.field), is: typeof m.is === 'boolean' ? m.is : text(m.is, shortText) };
};
/** Every text inside a value. A field's own name is never filled in. */
const textsIn = (x: unknown): readonly string[] => typeof x === 'string' ? [x] : x && typeof x === 'object' ? Object.values(x).flatMap(textsIn) : [];
/** Whether every {name} is one that will be there, with no brace left over that would be sent as it is. */
const fills = (x: unknown, known: (name: string) => boolean): boolean => textsIn(x).every(value =>
  Array.from(value.matchAll(/\{([A-Za-z][\w.-]*)\}/g), m => m[1]).every(known) && !/[{}]/.test(value.replace(/\{[A-Za-z][\w.-]*\}/g, '')));

function readOutRequest(raw: unknown, inPath: (name: string) => boolean, inBody: (name: string) => boolean = inPath): OutRequest {
  const r = only(raw, ['method', 'path', 'query', 'json']);
  const path = text(r.path, /^(\/([A-Za-z0-9_.~-]+|\{[A-Za-z][\w.]*\}))+$/);
  if (path.split('/').some(part => part === '.' || part === '..')) return refuse();
  const query = r.query === undefined ? undefined : texts(r.query);
  const json = r.json === undefined ? undefined : row(r.json);
  if (!fills([path, query], inPath) || !fills(json, inBody)) return refuse();
  return { method: readMethod(r.method), path, ...(query && { query }), ...(json && { json }) };
}

function readFind(raw: unknown, wanted: Readonly<Record<string, OptionUse>>, addressOption: string | null): OutFind {
  const f = only(raw, ['steps', 'options', 'shows']);
  const steps = some(list(f.steps, 6));
  const names = steps.map(step => text(row(step).as, /^[a-z][A-Za-z0-9]{0,31}$/));
  // These already mean something else in a request.
  if (new Set(names).size !== names.length || names.some(name => ['option', 'next', 'key', 'given', 'record', 'named', 'reply'].includes(name))) return refuse();
  const from = (earlier: readonly string[]) => (name: string): boolean => name.includes('.') && earlier.includes(name.split('.')[0]);
  const column = (x: unknown, earlier: readonly string[]): string => { const path = fieldPath(x); return from(earlier)(path) ? path : refuse(); };
  const lookup = (x: unknown, known: (name: string) => boolean): OutRequest => {
    const request = readOutRequest(x, known);
    return request.method === 'GET' && request.json === undefined ? request : refuse();
  };
  const readSource = (x: unknown, earlier: readonly string[]): FindSource => {
    const s = only(x, ['rows', 'onlyWhenAlone', 'in', 'read', 'items', 'next']);
    if (s.rows !== undefined) {
      const { rows, onlyWhenAlone } = only(x, ['rows', 'onlyWhenAlone']);
      return { rows: some(list(rows, 16)).map(texts), ...(onlyWhenAlone === undefined ? {} : { onlyWhenAlone: flag(onlyWhenAlone) }) };
    }
    if (s.in !== undefined) return { in: column(only(x, ['in']).in, earlier) };
    const { read, items, next } = only(x, ['read', 'items', 'next']);
    const page = next === undefined ? undefined : only(next, ['field', 'query']);
    return { read: lookup(read, from(earlier)), ...(items === undefined ? {} : { items: fieldPath(items) }),
      ...(page && { next: { field: fieldPath(page.field), query: text(page.query, /^[A-Za-z][\w-]{0,63}$/) } }) };
  };
  const options = texts(f.options);
  const all = (value: string): string => fills(value, from(names)) && value.includes('{') ? value : refuse();
  // The address is never found, because the list itself is asked for there.
  if (Object.entries(options).some(([name, value]) => name === addressOption || !Object.hasOwn(wanted, name) || wanted[name] === OptionUse.Unused || !/^\{[^{}]*\}$/.test(all(value))) ||
    Object.entries(wanted).some(([name, use]) => use === OptionUse.Required && name !== addressOption && !Object.hasOwn(options, name))) return refuse();
  const shows = Object.fromEntries(Object.entries(row(f.shows)).map(([name, choices]) => [memberOf(FindColumn, name), some(list(choices, 4)).map(raw => {
    const choice = only(raw, ['value', 'when']);
    const match = choice.when === undefined ? undefined : readMatch(choice.when);
    if (match) column(match.field, names);
    return { value: all(text(choice.value, /^.{1,200}$/)), ...(match && { when: match }) };
  })]));
  const found: OutFind = { options, shows, steps: steps.map((raw, i) => {
    const step = only(raw, ['as', 'id', 'from', 'one', 'refused']);
    const earlier = names.slice(0, i);
    const refused = step.refused === undefined ? undefined : some(list(step.refused, 2)).map(raw => {
      const { read, row: made } = only(raw, ['read', 'row']);
      const fields = texts(made);
      if (step.one === undefined || step.id === undefined || !Object.hasOwn(fields, String(step.id)) || !fields[String(step.id)].startsWith('{reply.') ||
        !Object.values(fields).every(value => /^\{[^{}]*\}$/.test(value) && fills(value, name => name === 'given' || name.startsWith('reply.')))) return refuse();
      return { read: lookup(read, name => name === 'given' || from(earlier)(name) || names.some(other => name === 'named.' + other)), row: fields };
    });
    return { as: names[i], ...(step.id === undefined ? {} : { id: fieldPath(step.id) }), from: some(list(step.from, 4)).map(source => readSource(source, earlier)),
      ...(step.one === undefined ? {} : { one: lookup(step.one, name => name === 'given' || from(earlier)(name)) }), ...(refused && { refused }) };
  }) };
  return Object.values(options).some(isTyped(found)) ? refuse() : found;
}
/** Whether a {STEP.FIELD} can be what a person typed. */
const isTyped = ({ steps }: OutFind) => (value: string): boolean =>
  steps.some(({ as, refused = [] }) => refused.some(({ row: made }) => Object.entries(made).some(([field, from]) => from === '{given}' && value === `{${as}.${field}}`)));

/** Capy fills these in itself for every import. */
const importNames = ['provider', 'source', 'created_at', 'fingerprint', 'imported_at'];
const importCode = (x: unknown): string => text(x, /^[a-z][a-z0-9_]{0,63}$/);
const readCase = (x: unknown): ImportCase => {
  const c = only(x, ['field', 'is', 'not', 'code']);
  if ((c.is === undefined) === (c.not === undefined)) return refuse();
  return { field: fieldPath(c.field), code: importCode(c.code),
    ...(c.not === undefined ? { is: typeof c.is === 'boolean' ? c.is : text(c.is, shortText) } : { not: some(list(c.not, 16)).map(v => text(v, shortText)) }) };
};
function readImports(raw: unknown, find: OutFind | undefined, records: RecordDelivery | undefined): OutImports {
  const { fields, flags, root } = only(raw, ['fields', 'flags', 'root']);
  const [named, given] = [Object.entries(texts(fields)), Object.entries(texts(flags))];
  const steps = find?.steps ?? refuse();
  const known = (name: string): boolean => name.includes('.') && (steps.some(({ as }) => as === name.split('.')[0]) || (records !== undefined && name.startsWith('record.')));
  if (!named.length || !find || named.some(([, value]) => isTyped(find)(value)) || named.some(([name, value]) => !heldName.test(name) || importNames.includes(name) || !/^\{[^{}]*\}$/.test(value) || !fills(value, known)) ||
    // Naming a row needs something to name it by.
    !given.length || given.some(([, as]) => !steps.some(step => step.as === as && step.id !== undefined)) || new Set(given.map(([, as]) => as)).size !== given.length ||
    // Without these an import couldn't say why it left a variable out.
    (records && (!records.skip || !records.unreadable || records.narrow.some(({ code }) => code === undefined))) ||
    (root !== undefined && root !== true)) return refuse();
  return { fields: Object.fromEntries(named), flags: Object.fromEntries(given.map(([name, as]) => [optionName(name), as])), ...(root && { root }) };
}

function readOutPlace(raw: unknown, addressOption: string | null): OutPlace {
  const p = only(raw, ['options', 'ref', 'checks', 'text', 'records', 'release', 'find', 'imports']);
  const options = Object.fromEntries(Object.entries(row(p.options)).map(([name, use]) => [optionName(name), memberOf(OptionUse, use)]));
  const used = (x: unknown): string => { const name = optionName(x); return Object.hasOwn(options, name) && options[name] !== OptionUse.Unused ? name : refuse(); };
  const known = (name: string): boolean => {
    const [kind, option, ...rest] = name.split('.');
    return kind === 'option' && !rest.length && Object.hasOwn(options, option) && options[option] !== OptionUse.Unused;
  };
  const also = (...names: readonly string[]) => (name: string) => known(name) || names.includes(name);
  const request = (x: unknown) => readOutRequest(x, known);
  /** A path can't lose a part, so it only uses what is always there. */
  const steady = (r: OutRequest): OutRequest => fills(r.path, name => !known(name) || options[name.split('.')[1]] === OptionUse.Required) ? r : refuse();
  /** Only a lookup may read, so nothing changes at the provider before every check has passed. */
  const lookup = (r: OutRequest): OutRequest => r.method === 'GET' && r.json === undefined ? steady(r) : refuse();
  const change = (r: OutRequest): OutRequest => r.method === 'GET' ? refuse() : steady(r);

  const readReserved = (x: unknown): TextDelivery['reserved'][number] => {
    const r = only(x, ['text', 'when']);
    return { text: text(r.text, shortText), ...(r.when === undefined ? {} : { when: readMatch(r.when) }) };
  };
  const readText = (x: unknown): TextDelivery => {
    const t = only(x, ['read', 'field', 'write', 'reserved']);
    const write = change(readOutRequest(t.write, known, name => also('text')(name) || name.startsWith('read.')));
    return { read: lookup(request(t.read)), field: fieldPath(t.field), reserved: list(t.reserved, 8).map(readReserved),
      write: textsIn(write.json).filter(v => v === '{text}').length === 1 ? write : refuse() };
  };
  const readRecords = (x: unknown): RecordDelivery => {
    const r = only(x, ['list', 'items', 'complete', 'id', 'name', 'value', 'environment', 'narrow', 'read', 'readable', 'hidden', 'create', 'failed', 'edit', 'skip', 'unreadable']);
    const [complete, environment] = [only(r.complete, ['next', 'zero']), only(r.environment, ['option', 'fixed', 'lookup'])];
    const fixed = only(environment.fixed, ['names', 'field']);
    const names = some(list(fixed.names, 16)).map(n => text(n, shortText));
    const readLookup = (raw: unknown) => {
      const l = only(raw, ['read', 'option', 'id', 'field']);
      return { read: lookup(readOutRequest(l.read, also('environment'))), id: fieldPath(l.id), field: fieldPath(l.field),
        ...(l.option === undefined ? {} : { option: used(l.option) }) };
    };
    const option = used(environment.option);
    return {
      list: lookup(request(r.list)), items: fieldPath(r.items), id: fieldPath(r.id), name: fieldPath(r.name), value: fieldPath(r.value),
      complete: { zero: list(complete.zero, 8).map(fieldPath), ...(complete.next === undefined ? {} : { next: fieldPath(complete.next) }) },
      environment: { option: options[option] === OptionUse.Required ? option : refuse(), fixed: { names, field: fieldPath(fixed.field) },
        ...(environment.lookup === undefined ? {} : { lookup: readLookup(environment.lookup) }) },
      narrow: list(r.narrow, 4).map(raw => {
        const n = only(raw, ['field', 'option', 'environment', 'code']);
        return { field: fieldPath(n.field), option: used(n.option), environment: names.find(name => name === n.environment) ?? refuse(),
          ...(n.code === undefined ? {} : { code: importCode(n.code) }) };
      }),
      read: lookup(readOutRequest(r.read, also('record.id'))), readable: list(r.readable, 4).map(readMatch),
      create: change(readOutRequest(r.create, known, also('name', 'value'))), edit: change(readOutRequest(r.edit, also('record.id'), also('record.id', 'value'))),
      ...(r.hidden === undefined ? {} : { hidden: readMatch(r.hidden) }), ...(r.failed === undefined ? {} : { failed: fieldPath(r.failed) }),
      ...(r.skip === undefined ? {} : { skip: list(r.skip, 8).map(readCase) }), ...(r.unreadable === undefined ? {} : { unreadable: list(r.unreadable, 8).map(readCase) }),
    };
  };
  const readCheck = (x: unknown): OutCheck => {
    const k = only(x, ['read', 'when', 'fields', 'is', 'atLeast', 'fact', 'pullRequest', 'otherwise', 'code', 'warn']);
    const [fact, pullRequest] = [k.fact === undefined ? undefined : memberOf(PullRequestFact, k.fact), flag(k.pullRequest)];
    // The records reply is a list, so a check on it has no field to look at.
    const fields = list(k.fields, 4).map(fieldPath);
    if ([k.is, k.atLeast, fact].filter(rule => rule !== undefined).length > 1 || (fact && !pullRequest) || (!fields.length && k.read === undefined) ||
      ((k.read === undefined || k.when !== undefined) && p.text === undefined)) return refuse();
    return { fields, pullRequest, otherwise: sentence(k.otherwise), ...(fact && { fact }),
      ...(k.when === undefined ? {} : { when: readMatch(k.when) }), ...(k.atLeast === undefined ? {} : { atLeast: text(k.atLeast, /^\d{1,9}\.\d{1,9}\.\d{1,9}$/) }),
      ...(k.warn === undefined ? {} : { warn: flag(k.warn) }), ...(k.code === undefined ? {} : { code: text(k.code, /^[A-Z][A-Z0-9_]{0,63}$/) }),
      ...(k.read === undefined ? {} : { read: lookup(request(k.read)) }), ...(k.is === undefined ? {} : { is: typeof k.is === 'boolean' ? k.is : text(k.is, shortText) }) };
  };
  const readRelease = (x: unknown): OutRelease => {
    const r = only(x, ['request', 'follow']);
    const started = change(request(r.request));
    if (r.follow === undefined) return { request: started };
    const f = only(r.follow, ['list', 'items', 'id', 'status', 'done', 'failed', 'log']);
    const states = (raw: unknown) => some(list(raw, 8)).map(v => text(v, shortText));
    const [done, failed] = [states(f.done), states(f.failed)];
    const readLog = (raw: unknown) => {
      const l = only(raw, ['read', 'field']);
      return { read: lookup(readOutRequest(l.read, also('deployment.id'))), ...(l.field === undefined ? {} : { field: fieldPath(l.field) }) };
    };
    return { request: started, follow: { list: lookup(request(f.list)), id: fieldPath(f.id), status: fieldPath(f.status), done,
      failed: failed.some(state => done.includes(state)) ? refuse() : failed, ...(f.items === undefined ? {} : { items: fieldPath(f.items) }), ...(f.log === undefined ? {} : { log: readLog(f.log) }) } };
  };

  const ref = texts(p.ref);
  if ((p.text === undefined) === (p.records === undefined) || !Object.values(options).includes(OptionUse.Required) ||
    !Object.keys(ref).length || !Object.keys(ref).every(name => /^[a-z][A-Za-z0-9]{0,63}$/.test(name)) ||
    !fills(ref, known) || !Object.values(ref).every(value => /^\{[^{}]*\}$/.test(value))) return refuse();
  const records = p.records === undefined ? undefined : readRecords(p.records);
  const find = p.find === undefined ? undefined : readFind(p.find, options, addressOption);
  return { options, ref, checks: list(p.checks, 16).map(readCheck), ...(records ? { records } : { text: readText(p.text) }),
    ...(p.release === undefined ? {} : { release: readRelease(p.release) }), ...(find && { find }),
    ...(p.imports === undefined ? {} : { imports: readImports(p.imports, find, records) }) };
}

function readOut(raw: unknown, id: string): Out {
  const o = only(raw, ['asks', 'ticked', 'address', 'key', 'headers', 'places']);
  // The organization's store holds other providers' keys too, so a connector can only name its own. Only one published connector has this id.
  const own = id.toUpperCase().replaceAll('-', '_') + '_';
  const saved = (x: unknown, kinds: readonly string[]): string => {
    const name = text(x, /^[A-Z0-9_]{1,128}$/);
    return kinds.some(kind => name.startsWith(kind + own) && name.length > (kind + own).length) ? name : refuse();
  };
  const address = ((): Out['address'] => {
    if (typeof o.address === 'string') {
      const origin = text(o.address, /^https:\/\/[a-z0-9.-]+(:\d+)?$/);
      return URL.canParse(origin) && new URL(origin).origin === origin ? origin : refuse();
    }
    const a = only(o.address, ['option', 'saved', 'path']);
    return { option: optionName(a.option), saved: saved(a.saved, ['_CONNECTOR_', '_TARGET_']), path: text(a.path, /^(\/[A-Za-z0-9_-]+)*$/) };
  })();
  const k = only(o.key, ['saved', 'shared', 'variable', 'page']);
  const key = { saved: saved(k.saved, ['_TARGET_']), shared: saved(k.shared, ['_CONNECTOR_']), variable: saved(k.variable, ['']),
    page: typeof address !== 'string' && typeof k.page === 'string' && k.page.startsWith('/') ? text(k.page, /^(\/[A-Za-z0-9_-]+)+$/) : page(k.page) };
  const headers = texts(o.headers);
  const places = some(list(o.places, 8)).map(place => readOutPlace(place, typeof address === 'string' ? null : address.option));
  const asks = Object.fromEntries(Object.entries(row(o.asks)).map(([name, ask]) => [optionName(name), sentence(ask)]));
  const asked = new Set(places.flatMap(({ options }) => Object.keys(options).filter(name => options[name] !== OptionUse.Unused)));
  if (Object.entries(headers).some(([name, value]) => !/^[A-Za-z0-9-]{1,64}$/.test(name) || !/^[ -~]+$/.test(value)) ||
    !fills(headers, name => name === 'key') || !uses(headers).length ||
    Object.keys(asks).length !== asked.size || !Object.keys(asks).every(name => asked.has(name)) ||
    (typeof address !== 'string' && (address.saved === key.saved || address.saved === key.shared || places.some(({ options }) => options[address.option] !== OptionUse.Required)))) return refuse();
  const ticked = o.ticked === undefined ? undefined : Object.values(Ticked).find(t => t === o.ticked) ?? refuse();
  return { asks, ...(ticked && { ticked }), address, key, headers, places };
}

function readKeyConnector(c: Row): KeyConnector {
  const k = only(c.key, ['from', 'environments', 'projectCopy']);
  const environments = list(k.environments, 2).map(x => Object.values(KeyEnvironment).find(e => e === x) ?? refuse());
  return new Set(environments).size === environments.length && (k.projectCopy === undefined || k.projectCopy === true)
    ? { ...named(c), auth: Auth.OrgKey, key: { from: text(k.from, shortText), environments, ...(k.projectCopy && { projectCopy: k.projectCopy }) },
      ...(c.out === undefined ? {} : { out: readOut(c.out, named(c).id) }) } : refuse();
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
