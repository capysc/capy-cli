/** Sends the requests of a connector's `out` section. The key goes only into its headers, and no reply's text is ever repeated. */
import type { Out, OutRequest, TextDelivery } from '../flow/connector';
import { ERROR_CODES, type ErrorCode } from '../types/index';
import { baseUrlProblem, parseUrl } from './serverUrl';

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export const OutIssue = {
  KeyRejected: ERROR_CODES.DEPLOY_KEY_REJECTED,
  NotFound: ERROR_CODES.DEPLOY_PLACE_NOT_FOUND,
  /** It said no, or asked to wait longer than Capy does. */
  Refused: ERROR_CODES.DEPLOY_PROVIDER_REFUSED,
  /** No clear answer. */
  Unreachable: ERROR_CODES.DEPLOY_PROVIDER_UNREACHABLE,
  /** The answer isn't the one the connector describes. */
  BadReply: ERROR_CODES.DEPLOY_REPLY_UNEXPECTED,
} as const;
export type OutIssue = (typeof OutIssue)[keyof typeof OutIssue];

/** A delivery that stopped. The message is a code and a status, because a provider's own text can repeat the value it was sent. */
export class OutFailure extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly status?: number,
    /** No clear answer came, so the request may have done its work. */
    readonly uncertain: boolean = false,
  ) {
    super(status === undefined ? code : `${code} (HTTP ${status})`);
    this.name = 'OutFailure';
  }
}

/** What fills each {name}: `{record.id}` is `record.id` here, or `id` inside `record`. */
type Fill = Readonly<Record<string, unknown>>;
/**
 * Sends one request to the connector's own address with the key. `fill` holds the {names} that the target's options don't,
 * and each of them is sent even when it is empty. `json` replaces the request's own body.
 */
export type OutSend = (request: OutRequest, fill: Fill, json?: Readonly<Record<string, unknown>>) => Promise<unknown>;

export const present = (value: unknown): boolean => value !== undefined && value !== null && value !== '';
/** An empty option counts as one the target doesn't have. */
export const optionsFill = (options: Readonly<Record<string, unknown>>): Fill =>
  Object.fromEntries(Object.entries(options).filter(([, value]) => present(value)).map(([name, value]) => ['option.' + name, value]));

const REPLY_MS = 30_000;
const LONGEST_WAIT_SECONDS = 60;
const TRIES = 3;

/** The value at a dotted path, and undefined when any part of it is missing. */
export const fieldAt = (value: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((at, name) =>
    at !== null && typeof at === 'object' && Object.hasOwn(at, name) ? (at as Readonly<Record<string, unknown>>)[name] : undefined, value);

/** What a value can't have in it at this place, going by the reply that holds the text. */
export const reservedIn = ({ reserved }: TextDelivery, reply: unknown): readonly string[] =>
  reserved.filter(({ when }) => when === undefined || fieldAt(reply, when.field) === when.is).map(({ text }) => text);

const valueOf = (fill: Fill, name: string): unknown => Object.hasOwn(fill, name) ? fill[name] : fieldAt(fill, name);

function filledText(text: string, fill: Fill): unknown {
  const whole = /^\{([A-Za-z][\w.-]*)\}$/.exec(text);
  if (whole) return valueOf(fill, whole[1]);
  const names = Array.from(text.matchAll(/\{([A-Za-z][\w.-]*)\}/g), m => m[1]);
  return names.some(name => valueOf(fill, name) === undefined) ? undefined
    : text.replace(/\{([A-Za-z][\w.-]*)\}/g, (_, name: string) => String(valueOf(fill, name)));
}

/** The same shape with every {name} filled in. */
export function filled(value: unknown, fill: Fill): unknown {
  if (typeof value === 'string') return filledText(value, fill);
  if (Array.isArray(value)) return value.map(item => filled(item, fill)).filter(item => item !== undefined);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, filled(item, fill)] as const).filter(([, item]) => item !== undefined));
}

/** One path part. Only letters, digits, - and _ , so a saved option can never lead to another request. */
const pathPart = (part: string, fill: Fill): string => {
  if (!part.includes('{')) return part;
  const value = String(filledText(part, fill) ?? '');
  if (!/^[\w-]+$/.test(value)) throw new OutFailure(OutIssue.NotFound);
  return value;
};

/** Why the organization's own address can't be used, or null. */
export function ownAddressProblem(raw: unknown): string | null {
  const text = typeof raw === 'string' ? raw : undefined;
  const problem = baseUrlProblem(text);
  if (problem !== null) return problem;
  const url = parseUrl(text!.trim())!;
  // A lone ? or # leaves nothing in search or hash, but would still cut off the path that follows it.
  return url.username || url.password || /[?#]/.test(text!) ? 'must be only the address of the server' : null;
}

/** Where the requests go: the connector's own address, or the organization's with the connector's path. */
export function baseOf(address: Out['address'], options: Readonly<Record<string, unknown>>): string {
  if (typeof address === 'string') return address;
  const own = String(options[address.option]).trim().replace(/\/+$/, '');
  return address.path !== '' && own.endsWith(address.path) ? own : own + address.path;
}

const issueFor = (status: number): OutIssue =>
  status === 401 || status === 403 ? OutIssue.KeyRejected : status === 404 ? OutIssue.NotFound : status >= 500 ? OutIssue.Unreachable : OutIssue.Refused;

export function outSender(
  { address, headers }: Pick<Out, 'address' | 'headers'>,
  options: Readonly<Record<string, unknown>>,
  key: string,
  { fetch: request = fetch, sleep }: Readonly<{ fetch?: FetchLike; sleep: (ms: number) => Promise<void> }>,
): OutSend {
  const base = baseOf(address, options);
  const fromOptions = optionsFill(options);
  const signed = filled(headers, { key }) as Readonly<Record<string, string>>;

  const once = async (url: string, method: string, body: string | undefined): Promise<Response> => {
    try {
      return await request(url, {
        method,
        headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...signed },
        ...(body === undefined ? {} : { body }),
        // A redirect could take the key to another address.
        redirect: 'manual',
        signal: AbortSignal.timeout(REPLY_MS),
      });
    } catch {
      throw new OutFailure(OutIssue.Unreachable, undefined, method !== 'GET');
    }
  };

  const patiently = async (url: string, method: string, body: string | undefined, tries: number): Promise<Response> => {
    const response = await once(url, method, body);
    const wait = response.headers.get('retry-after') ?? '';
    if (response.status !== 429 || tries <= 1 || !/^\d{1,4}$/.test(wait) || Number(wait) > LONGEST_WAIT_SECONDS) return response;
    await sleep(Number(wait) * 1000);
    return patiently(url, method, body, tries - 1);
  };

  return async ({ method, path, query, json: described }, given, json = described) => {
    const fill = { ...given, ...fromOptions };
    const search = new URLSearchParams(Object.entries(filled(query ?? {}, fill) as Record<string, unknown>).map(([name, value]): [string, string] => [name, String(value)]));
    const url = base + path.split('/').map(part => pathPart(part, fill)).join('/') + (search.size ? '?' + search : '');
    const response = await patiently(url, method, json === undefined ? undefined : JSON.stringify(filled(json, fill)), TRIES);
    if (!response.ok) throw new OutFailure(issueFor(response.status), response.status, method !== 'GET' && response.status >= 500);
    const text = await response.text().catch(() => { throw new OutFailure(OutIssue.Unreachable, response.status, method !== 'GET'); });
    try {
      return JSON.parse(text) as unknown;
    } catch {
      // Some providers answer a write with nothing. A lookup without an answer is no use.
      if (method === 'GET' || text.trim() !== '') throw new OutFailure(OutIssue.BadReply, response.status, method !== 'GET');
      return undefined;
    }
  };
}
