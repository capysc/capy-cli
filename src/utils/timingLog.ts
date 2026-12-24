/**
 * Onboarding speed benchmark (CAP-953, spec "process and tests" §5.1).
 *
 * With `CAPY_TIMING_LOG=<file>` set, every CLI process appends ONE JSON line to that file when it ends (exit, error,
 * Ctrl+C or SIGTERM): the command words and the names of the flags given on the command line (never values), wall
 * time, exit code, the result `code` of the JSON answer, every HTTP call (method, service, route with identifiers as
 * `:id`, status, ms to the response headers) and named waits: time spent waiting on a person, such as polling for a
 * Keep approval. Unset, nothing is installed and nothing is written.
 *
 * It never records flag values, arguments, query strings, identifiers or names in a path, hosts, request or response
 * bodies, headers, secrets or codes. The benchmark kit (project files `bench/`) reads these lines to split a run into
 * CLI local time, network time and waiting on the person.
 */
import { appendFileSync } from 'fs';
import { performance } from 'perf_hooks';
import { DEFAULT_KEEP_ORIGIN } from '../config/keepOrigin';
import { DEFAULT_CLOUD_URL } from '../config/profileConfig';

export const TIMING_LOG_ENV = 'CAPY_TIMING_LOG';

export interface TimingHttp {
  readonly method: string;
  /** `capy-api`, `keep`, `vercel`, `workos`, `github` or `other`: never a host name. */
  readonly service: string;
  readonly route: string;
  readonly status: number | null;
  readonly start_ms: number;
  /** Until the response headers arrived (a body read afterwards counts as local time). */
  readonly ms: number;
  /** True when the call started while a named wait was open: it is part of waiting on the person. */
  readonly in_wait: boolean;
}

export interface TimingWait {
  readonly name: string;
  readonly start_ms: number;
  readonly ms: number;
}

export interface TimingRecord {
  readonly v: 1;
  readonly bin: string;
  readonly version: string;
  readonly command: string[];
  readonly flags: string[];
  readonly pid: number;
  /** The parent's pid: a capy run by capy (a git merge driver, `capy run`) nests inside its parent's wall time. */
  readonly ppid: number;
  /** Epoch ms when the process started (before Node booted the CLI). */
  readonly started_at: number;
  readonly ended_at: number;
  readonly wall_ms: number;
  /** Process start until the timing log was installed: Node startup and module loading. */
  readonly boot_ms: number;
  readonly exit: number;
  readonly signal: string | null;
  readonly code: string | null;
  readonly http: TimingHttp[];
  /** Union of HTTP time outside waits, so parallel calls are not counted twice. */
  readonly network_ms: number;
  readonly waits: TimingWait[];
  readonly wait_ms: number;
  /** wall − network − waits: what the CLI itself spent. */
  readonly local_ms: number;
}

export interface TimingState {
  readonly file: string;
  readonly bin: string;
  readonly startedAt: number;
  readonly installedAt: number;
  readonly http: TimingHttp[];
  readonly waits: TimingWait[];
  openWaits: number;
  command: string[];
  flags: string[];
  stdout: string;
  signal: string | null;
  written: boolean;
  version: string;
}

let state: TimingState | null = null;

const STDOUT_LIMIT = 256 * 1024;
/** A result code: upper case words joined by underscores (INIT_INPUT_REQUIRED). A pairing code never has one. */
const RESULT_CODE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
/** Path segments that name a collection: the segment after one is an identifier or a name, never logged. */
const COLLECTIONS = new Set([
  'orgs', 'projects', 'branches', 'members', 'grants', 'repos', 'deploy', 'secrets', 'transports', 'devices', 'users',
  'flows', 'conversations', 'pairings', 'env', 'deployments', 'teams', 'environments', 'instructions',
]);

/**
 * The route, not the resource: a segment is kept only when it is a plain lower-case word that does not follow a
 * collection word; everything else (ids, slugs, project or branch names, anything under `repos/`) becomes `:id`.
 */
export function routeOf(pathname: string): string {
  return pathname.split('/').reduce((path, seg, index) => {
    const prefix = index === 0 ? '' : path.route + '/';
    if (!seg) return { ...path, route: prefix };
    const word = /^[a-z][a-z-]{0,23}$/.test(seg) && !COLLECTIONS.has(path.prev) && !path.underRepos;
    // `v9`, `v10`: API versions are kept.
    const part = word || (/^v\d{1,2}$/.test(seg) && index <= 2) ? seg : ':id';
    return { route: prefix + part, underRepos: path.underRepos || seg === 'repos', prev: word ? seg : '' };
  }, { route: '', prev: '', underRepos: false }).route;
}

/** Which service a call went to, never the host itself (a BYOC host names the customer's infrastructure). */
export function serviceOf(host: string, env: NodeJS.ProcessEnv = process.env): string {
  const hostOf = (u?: string): string | null => { try { return u ? new URL(u).host : null; } catch { return null; } };
  if (host === hostOf(env.CAPY_API_URL || DEFAULT_CLOUD_URL)) return 'capy-api';
  if (host === hostOf(env.CAPY_KEEP_ORIGIN || DEFAULT_KEEP_ORIGIN)) return 'keep';
  if (/(^|\.)vercel\.com$/.test(host)) return 'vercel';
  if (/(^|\.)workos\.com$/.test(host)) return 'workos';
  if (/(^|\.)github\.com$/.test(host)) return 'github';
  return 'other';
}

/** The top-level `code` of the JSON answer the command printed, when it is a result code. Never a nested one. */
export function resultCodeOf(stdout: string): string | null {
  const text = stdout.trim();
  const first = text.search(/^\{/m);
  const last = text.lastIndexOf('}');
  const candidates = first > 0 && last > first ? [text, text.slice(first, last + 1)] : [text];
  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c);
      const code = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.code : undefined;
      return typeof code === 'string' && RESULT_CODE.test(code) ? code : null;
    } catch {
      // not JSON
    }
  }
  return null;
}

/** Length of the union of [start, start + ms) intervals. */
export function unionMs(spans: ReadonlyArray<{ start_ms: number; ms: number }>): number {
  const sorted = [...spans].sort((a, b) => a.start_ms - b.start_ms);
  let total = 0;
  let curStart = -Infinity;
  let curEnd = -Infinity;
  for (const s of sorted) {
    const end = s.start_ms + s.ms;
    if (s.start_ms > curEnd) {
      if (curEnd > curStart) total += curEnd - curStart;
      curStart = s.start_ms;
      curEnd = end;
    } else if (end > curEnd) {
      curEnd = end;
    }
  }
  if (curEnd > curStart) total += curEnd - curStart;
  return total;
}

const round = (n: number): number => Math.round(n * 10) / 10;

/** Builds the record written at the end. Exported for tests. */
export function buildRecord(s: TimingState, endedAt: number, exit: number): TimingRecord {
  const wall = endedAt - s.startedAt;
  const network = unionMs(s.http.filter((h) => !h.in_wait));
  const wait = unionMs(s.waits);
  return {
    v: 1,
    bin: s.bin,
    version: s.version,
    command: s.command,
    flags: s.flags,
    pid: process.pid,
    ppid: process.ppid,
    started_at: round(s.startedAt),
    ended_at: round(endedAt),
    wall_ms: round(wall),
    boot_ms: round(s.installedAt - s.startedAt),
    exit,
    signal: s.signal,
    code: resultCodeOf(s.stdout),
    http: s.http,
    network_ms: round(network),
    waits: s.waits,
    wait_ms: round(wait),
    local_ms: round(Math.max(0, wall - network - wait)),
  };
}

function write(s: TimingState, exit: number): void {
  if (s.written) return;
  s.written = true;
  try {
    appendFileSync(s.file, JSON.stringify(buildRecord(s, Date.now(), exit)) + '\n', { mode: 0o600 });
  } catch {
    // A benchmark log must never break the command it measures.
  }
}

function wrapFetch(s: TimingState): void {
  const original = globalThis.fetch;
  if (typeof original !== 'function') return;
  const wrapped = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const start = Date.now();
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    let service = 'other';
    let route = '';
    try {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      service = serviceOf(url.host);
      route = routeOf(url.pathname); // never the query string (it can carry codes), never identifiers or names
    } catch {
      // an unparsable URL is still timed
    }
    const inWait = s.openWaits > 0;
    let status: number | null = null;
    try {
      const res = await original(input, init);
      status = res.status;
      return res;
    } finally {
      s.http.push({ method, service, route, status, start_ms: start, ms: Date.now() - start, in_wait: inWait });
    }
  }) as typeof fetch;
  globalThis.fetch = Object.assign(wrapped, original);
}

function captureStdout(s: TimingState): void {
  const out = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
    if (s.stdout.length < STDOUT_LIMIT) {
      s.stdout += typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : '';
    }
    return (out as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write;
}

const SIGNAL_EXIT: Record<string, number> = { SIGINT: 130, SIGTERM: 143 };

function onSignals(s: TimingState): void {
  for (const sig of Object.keys(SIGNAL_EXIT) as NodeJS.Signals[]) {
    const handler = (): void => {
      s.signal = sig;
      // Another handler (a prompt, an editor screen) ends the process itself, and the exit listener writes the line.
      if (process.listenerCount(sig) > 1) return;
      write(s, SIGNAL_EXIT[sig]);
      process.removeListener(sig, handler);
      process.kill(process.pid, sig);
    };
    process.on(sig, handler);
  }
}

/**
 * Installs the timing log when `CAPY_TIMING_LOG` is set. Call once, first thing in the entrypoint, after the prod pins.
 * `defaultBin` is the entrypoint's own name (`capy`, `capy-dev`) when CAPY_BIN_NAME does not say.
 */
export function startTimingLog(version: string, defaultBin: string, env: NodeJS.ProcessEnv = process.env): void {
  const file = env[TIMING_LOG_ENV];
  if (!file || state) return;
  const s: TimingState = {
    file,
    bin: env.CAPY_BIN_NAME || defaultBin,
    startedAt: performance.timeOrigin,
    installedAt: Date.now(),
    http: [],
    waits: [],
    openWaits: 0,
    command: [],
    flags: [],
    stdout: '',
    signal: null,
    written: false,
    version,
  };
  state = s;
  wrapFetch(s);
  captureStdout(s);
  onSignals(s);
  process.on('exit', (code) => write(s, code ?? 0));
}

interface CommandLike {
  name(): string;
  parent: CommandLike | null;
  options: ReadonlyArray<{ long?: string; short?: string; attributeName(): string }>;
  getOptionValueSource(key: string): string | undefined;
}

/**
 * From Commander's preAction hook: the command words (e.g. ["secrets", "set"]) and the flags given on the command line,
 * as Commander parsed them, so a flag's value is never mistaken for a flag. Never arguments or values.
 */
export function setTimingCommand(actionCommand: CommandLike): void {
  if (!state) return;
  const words: string[] = [];
  const flags: string[] = [];
  for (let c: CommandLike | null = actionCommand; c; c = c.parent) {
    if (c.parent) words.unshift(c.name());
    for (const o of c.options) {
      const name = o.long ?? o.short;
      if (name && c.getOptionValueSource(o.attributeName()) === 'cli' && !flags.includes(name)) flags.push(name);
    }
  }
  state.command = words;
  state.flags = flags;
}

/** Times `fn` as waiting on a person (e.g. `wait.approval`). A plain call when the log is off. */
export async function timedWait<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const s = state;
  if (!s) return fn();
  const start = Date.now();
  s.openWaits += 1;
  try {
    return await fn();
  } finally {
    s.openWaits -= 1;
    s.waits.push({ name, start_ms: start, ms: Date.now() - start });
  }
}
