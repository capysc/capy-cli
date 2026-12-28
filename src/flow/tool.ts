/** Runs a provider's own command line program: the exact copy a connector names, signed in only while a command runs. */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { getGlobalCapyDir } from '../config/globalConfig';
import { opensPage, type Tool, type ToolConnector } from './connector';
import { readOutput, takeValues, type Access } from './request';

export enum ToolRefusal {
  System = 'TOOL_NOT_AVAILABLE_HERE',
  Download = 'TOOL_DOWNLOAD_FAILED',
  /** The download is not the file the approved connector names. */
  Changed = 'TOOL_CHANGED',
  SignIn = 'SIGN_IN_FAILED',
  /** The program signed in, but its sign-in is not where the connector says. */
  Token = 'TOOL_SIGN_IN_NOT_FOUND',
  /** No exit in time. A command that creates something may still have worked. */
  Unconfirmed = 'REPLY_UNCONFIRMED',
}
export class ToolRefused extends Error {
  constructor(readonly code: ToolRefusal) { super(code); this.name = 'ToolRefused'; }
}
const refuse = (code: ToolRefusal): never => { throw new ToolRefused(code); };

type Files = readonly Readonly<{ path: string; bytes: Buffer }>[];
type Run = Readonly<{ exit: number | null; stdout: string }>;
const MAX_OUTPUT = 4 * 1024 * 1024;
const MAX_KEPT = 5 * 1024 * 1024;

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const exited = (child: ReturnType<typeof spawn>) => new Promise<number | null>((done, reject) => {
  child.once('error', reject);
  child.once('exit', done);
});
/** Each program leads its own group, so anything it started stops with it. */
const stop = ({ pid }: ReturnType<typeof spawn>) => { try { if (pid) process.kill(-pid, 'SIGKILL'); } catch { /* Already gone. */ } };
const readAll = async (stream: Readable): Promise<string> => (await stream.reduce((before: Buffer, more: Buffer) =>
  before.length + more.length <= MAX_OUTPUT ? Buffer.concat([before, more]) : refuse(ToolRefusal.Unconfirmed), Buffer.alloc(0))).toString('utf8');

/** Waits beside this process. However this process ends, even killed, it stops the program and removes the folder. */
const cleaner = 'while read -r pid; do last=$pid; done; [ -z "$last" ] || kill -9 "-$last" 2>/dev/null; rm -rf "$1"';
function guard(folder: string): Readonly<{ running: (child: ReturnType<typeof spawn> | null) => void }> {
  const child = spawn('/bin/sh', ['-c', cleaner, 'sh', folder], { env: { PATH: '/usr/bin:/bin' }, stdio: ['pipe', 'ignore', 'ignore'], detached: true });
  child.on('error', () => undefined);
  child.stdin.on('error', () => undefined);
  child.unref();
  return { running: program => { child.stdin.write((program?.pid ?? '') + '\n'); } };
}

export type Download = (url: string) => Promise<Response>;
/** The exact archive the connector names. A copy is kept in Capy's own folder and checked on every use. */
async function archiveOf({ url, sha256 }: Tool['downloads'][string], get: Download): Promise<Buffer> {
  const tools = join(getGlobalCapyDir(), 'tools');
  const file = join(tools, sha256);
  const kept = (() => { try { return readFileSync(file); } catch { return null; } })();
  if (kept && sha(kept) === sha256) return kept;
  const response = await get(url).catch(() => refuse(ToolRefusal.Download));
  if (!response.ok) return refuse(ToolRefusal.Download);
  const bytes = Buffer.from(await response.arrayBuffer().catch(() => refuse(ToolRefusal.Download)));
  if (sha(bytes) !== sha256) return refuse(ToolRefusal.Changed);
  mkdirSync(tools, { recursive: true, mode: 0o700 });
  const fresh = join(tools, randomUUID());
  writeFileSync(fresh, bytes, { flag: 'wx', mode: 0o600 });
  renameSync(fresh, file);
  return bytes;
}
/** Unpacks the program for one flow. `unchanged` says whether it is still the file that came out of the archive. */
async function unpack(tool: Tool, folder: string, get: Download): Promise<Readonly<{ program: string; unchanged: () => boolean }>> {
  const from = tool.downloads[process.platform + '-' + process.arch] ?? refuse(ToolRefusal.System);
  const archive = await archiveOf(from, get);
  // Handed over directly, because the copy on disk could change after it was checked.
  const tar = spawn('/usr/bin/tar', ['-xzf', '-', '-C', folder, from.file], { env: { PATH: '/usr/bin:/bin' }, stdio: ['pipe', 'ignore', 'ignore'] });
  tar.stdin.on('error', () => undefined);
  const done = exited(tar).catch(() => null);
  tar.stdin.end(archive);
  const program = join(folder, from.file);
  if (await done !== 0 || !lstatSync(program).isFile()) return refuse(ToolRefusal.Changed);
  chmodSync(program, 0o500);
  const original = sha(readFileSync(program));
  return { program, unchanged: () => sha(readFileSync(program)) === original };
}

/** Joins this process's pipes to a terminal, because some programs only take a code from one. */
const bridge = 'set stty_init "columns 4000 rows 50"\nset timeout -1\nspawn -noecho {*}$argv\ninteract { eof { exit } }\ncatch wait result\nexit [lindex $result 3]\n';
const inTerminal = (command: readonly string[], folder: string): readonly [string, readonly string[]] => {
  if (process.platform === 'linux') {
    const quoted = command.map(word => "'" + word.replaceAll("'", "'\\''") + "'").join(' ');
    return ['/usr/bin/script', ['-qefc', 'stty cols 4000; exec ' + quoted, '/dev/null']];
  }
  const file = join(folder, 'terminal');
  writeFileSync(file, bridge, { mode: 0o600 });
  return ['/usr/bin/expect', [file, ...command]];
};

// A sign-in left in the Mac's keychain would outlive the flow, and with this home folder macOS asks the person to reset it.
const noKeychain = '(version 1)(allow default)(deny process-exec (literal "/usr/bin/security"))';
const contained = (command: readonly [string, ...string[]]): readonly [string, ...string[]] =>
  process.platform === 'darwin' ? ['/usr/bin/sandbox-exec', '-p', noKeychain, ...command] : command;

/** The code a program printed right after `label`, once something follows it. */
const codeAfter = (printed: string, label: string): string | undefined => {
  const at = printed.indexOf(label);
  return at < 0 ? undefined : /^\s*([A-Za-z0-9-]{4,64})\s/.exec(printed.slice(at + label.length))?.[1];
};

const filesIn = (folder: string): Files => readdirSync(folder, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name))
  .map(path => ({ path: path.slice(folder.length + 1), bytes: readFileSync(path) }));

/** Whether a command is one of those the connector marks as safe to show. */
export const isShown = (args: readonly string[], show: ToolConnector['show']): boolean =>
  show.some(rule => rule.length === args.length && rule.every((word, i) => word === args[i]));

/** Shows the person the page, and `code` to compare with the one there. Returns the code they paste, or null when the connector has none.
 * `again` is true when the last try did not sign in. */
export type AskPage = (url: string, again: boolean, code?: string) => Promise<string | null>;
export type SignedInTool = Readonly<{
  /** A command may renew the sign-in, so whoever runs one goes on with `next`. */
  exec: (args: readonly string[]) => Promise<Run & Readonly<{ next: SignedInTool }>>;
  /** Lets Capy send the requests the connector lists. Missing when it lists none. */
  web?: () => Access;
  signOut: () => Promise<boolean>;
}>;

// Many hosts redirect downloads. The checksum decides what is accepted, wherever it came from.
const download: Download = url => fetch(url, { signal: AbortSignal.timeout(300_000) });

/** `folder` must not exist yet. It holds the program, and the sign-in only while a command runs. */
export async function signInTool({ tool, api }: ToolConnector, folder: string, ask: AskPage,
  { settle = 30_000, get = download }: Readonly<{ settle?: number; get?: Download }> = {}): Promise<SignedInTool> {
  // Fails when something is already there, such as a link to another folder.
  mkdirSync(folder, { mode: 0o700 });
  const { running } = guard(folder);
  const [unpacked, home, work] = ['program', 'home', 'work'].map(name => join(folder, name));
  mkdirSync(unpacked, { mode: 0o700 });
  const { program, unchanged } = await unpack(tool, unpacked, get);
  const env = { PATH: '/usr/bin:/bin', HOME: home, TERM: 'dumb',
    ...Object.fromEntries(Object.entries(tool.environment).map(([key, value]) => [key, value.replace('{folder}', home)])) };
  /** Gives the program its files, runs `act` in an empty folder, and takes every file away again. */
  const using = async <T>(files: Files, act: () => Promise<T>): Promise<Readonly<{ result: T; files: Files }>> => {
    if (!unchanged()) return refuse(ToolRefusal.Changed);
    try {
      [home, work].forEach(path => mkdirSync(path, { mode: 0o700 }));
      files.forEach(({ path, bytes }) => {
        mkdirSync(dirname(join(home, path)), { recursive: true, mode: 0o700 });
        writeFileSync(join(home, path), bytes, { mode: 0o600 });
      });
      const result = await act();
      const after = filesIn(home);
      return after.reduce((size, { bytes }) => size + bytes.length, 0) <= MAX_KEPT ? { result, files: after } : refuse(ToolRefusal.SignIn);
    } finally {
      [home, work].forEach(path => rmSync(path, { recursive: true, force: true }));
    }
  };

  /** One run of the program's sign-in. False when it did not finish after the person was done. */
  const attempt = async (again: boolean): Promise<boolean> => {
    const [command, args] = inTerminal(contained([program, ...tool.signIn.run]), work);
    const child = spawn(command, args, { cwd: work, env, stdio: ['pipe', 'pipe', 'ignore'], detached: true });
    running(child);
    child.stdin.on('error', () => undefined);
    const done = exited(child).catch(() => null);
    const shown = new Promise<Readonly<{ url: string; code?: string }>>(found => {
      const read = (before: string) => child.stdout.once('data', (more: Buffer) => {
        const seen = (before + more.toString('latin1')).slice(-200_000);
        // Whole only once something follows it. Any other address the program prints is ignored.
        const printed = stripVTControlCharacters(seen);
        const url = printed.split(/[\s\x00-\x1f"'<>]+/).slice(0, -1).find(word => opensPage(word, tool.signIn.page));
        const { code: label } = tool.signIn;
        const code = label === undefined ? undefined : codeAfter(printed, label);
        if (!url || (label !== undefined && !code)) return read(seen);
        child.stdout.resume();
        return found({ url, ...(code ? { code } : {}) });
      });
      read('');
    });
    try {
      const { url, code: compare } = await Promise.race([shown, done.then(() => refuse(ToolRefusal.SignIn)),
        new Promise<never>((_, no) => setTimeout(() => no(new ToolRefused(ToolRefusal.SignIn)), 60_000).unref())]);
      // The program may finish or give up while the person is away. If it gave up, they get a new link once they answer.
      const code = await ask(url, again, compare);
      if (code !== null) {
        child.stdin.write(code);
        // Some prompts drop an Enter that arrives together with the text.
        await new Promise(next => setTimeout(next, 300));
        child.stdin.write('\r');
      }
      return await Promise.race([done, new Promise<null>(next => setTimeout(next, settle, null).unref())]) === 0;
    } finally {
      stop(child);
      await done;
      running(null);
    }
  };

  // A program may ask again, stop or hang after a wrong code. Starting it afresh works for all of them.
  const login = async (left = 3): Promise<Files> => {
    const { result, files } = await using([], () => attempt(left < 3));
    return result ? files : left > 1 ? login(left - 1) : refuse(ToolRefusal.SignIn);
  };

  const run = async (args: readonly string[]): Promise<Run> => {
    const [command, ...rest] = contained([program, ...args]);
    const child = spawn(command, rest, { cwd: work, env, stdio: ['ignore', 'pipe', 'ignore'], detached: true });
    running(child);
    // The exit ends the command, even if something it started still holds the output open.
    child.once('exit', () => { stop(child); setTimeout(() => child.stdout.destroy(), 1000).unref(); });
    const timer = setTimeout(stop, 90_000, child);
    try {
      const [exit, stdout] = await Promise.all([exited(child), readAll(child.stdout)]);
      return exit === null ? refuse(ToolRefusal.Unconfirmed) : { exit, stdout };
    } catch {
      return refuse(ToolRefusal.Unconfirmed);
    } finally {
      clearTimeout(timer);
      stop(child);
      running(null);
    }
  };

  const access = (files: Files, { token: { file, field }, headers, requests }: NonNullable<ToolConnector['api']>): Access => {
    const text = files.find(({ path }) => path === file)?.bytes.toString('utf8') ?? '';
    const held = field === undefined ? text.trim() : Object.values<string>(takeValues(text, { [field]: 'token' }, readOutput).held)[0] ?? '';
    // Anything else could not be sent in a header.
    if (!/^[!-~]{1,8000}$/.test(held)) return refuse(ToolRefusal.Token);
    return { addresses: requests.map(({ url }) => new URL(url).origin), requests, show: [],
      headers: Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, value.replaceAll('{token}', () => held)])) };
  };
  // Between commands the sign-in exists only in this process's memory.
  const signedIn = (files: Files): SignedInTool => ({
    exec: async args => {
      const { result, files: after } = await using(files, () => run(args));
      return { ...result, next: signedIn(after) };
    },
    ...(api ? { web: () => access(files, api) } : {}),
    signOut: async () => tool.signOut.length > 0 && using(files, () => run(tool.signOut)).then(({ result }) => result.exit === 0, () => false),
  });
  return signedIn(await login());
}
