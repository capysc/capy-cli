import { statSync } from 'fs';
import { win32 } from 'path';

/**
 * How to start `command args...` so that every argument reaches the child
 * exactly as it was given, on Windows as everywhere else.
 *
 * Node's `shell: true` joins the command and its arguments with spaces,
 * unquoted, and cmd.exe splits the result again, so `php -r "echo 'a b';"`
 * reaches php as `-r echo 'a b';` cut into words. It also lets an argument
 * such as `& calc` run as a command. `shell: true` was there so that `.cmd`
 * shims (`npm`, `npx`, `node_modules/.bin/*`) resolve through PATHEXT. This
 * module keeps that and drops the shell for arguments:
 *
 *  - The command is looked up on PATH + PATHEXT here (cwd first, as cmd.exe
 *    does; a command with a path separator is taken as a path).
 *  - A real executable (.exe / .com) is spawned directly with the argument
 *    array and no shell: Node quotes each argument correctly.
 *  - A .cmd / .bat script has to go through cmd.exe. The command line is built
 *    with the cross-spawn escaping algorithm (https://github.com/moxystudio/node-cross-spawn,
 *    based on https://qntm.org/cmd): each argument is quoted for the C runtime,
 *    then every cmd.exe metacharacter is caret-escaped, and escaped a second
 *    time for `node_modules/.bin` shims. One deliberate change: an embedded
 *    quote is written `""` rather than `\"`. Batch scripts re-parse `%*`, and
 *    after `\"` a following `&` is outside quotes there (the "BatBadBut"
 *    class of bug); after `""` it stays inside them.
 *  - Arguments cmd.exe cannot carry at all (a line break, NUL) are refused
 *    rather than guessed at.
 *  - A command that is not a file on PATH (a cmd.exe built-in such as `echo`
 *    or `dir`, or something cmd.exe cannot find either) goes through the same
 *    cmd.exe line, arguments escaped the same way (single escape), so built-ins
 *    keep working and an unknown command gets cmd.exe's own "not recognized"
 *    result and exit code, as it did with `shell: true`.
 *  - A file with an extension outside PATHEXT (`script.ps1`) goes through
 *    cmd.exe too, so file association behaves as before.
 *
 * Elsewhere the plan is the plain `spawn(command, args)`.
 *
 * Pure: the platform, environment, working directory and file system are
 * parameters, so the Windows decisions can be tested on any machine.
 */

export interface SpawnRequest {
  readonly command: string;
  readonly args: readonly string[];
  /** The environment the child will get; PATH, PATHEXT and ComSpec are read from it. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly platform: NodeJS.Platform;
  /** Whether a file (not a directory) exists at this path. */
  readonly isFile: (path: string) => boolean;
}

export interface SpawnPlanOptions {
  readonly windowsVerbatimArguments?: boolean;
}

export type SpawnPlan =
  | {
      readonly kind: 'spawn';
      readonly file: string;
      readonly args: readonly string[];
      readonly options: SpawnPlanOptions;
    }
  /** The arguments cannot be passed through cmd.exe safely. Same code Node uses for a batch file it will not run. */
  | { readonly kind: 'refused'; readonly code: 'EINVAL'; readonly command: string };

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';
const DEFAULT_SHELL = 'cmd.exe';

/** Characters cmd.exe treats specially (cross-spawn's list). */
const CMD_META = /[()[\]%!^"`<>&|;, *?]/g;
const NATIVE_EXECUTABLE = /\.(?:com|exe)$/i;
const NODE_MODULES_SHIM = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i;
/** A line break ends a cmd.exe command line and NUL ends a string; neither can be escaped. */
const UNCARRIABLE = /[\0\r\n]/;

/** A Windows environment variable by name, whatever its case. */
function envValue(env: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

function resolveWindowsCommand(req: SpawnRequest): string | undefined {
  const { command, env, cwd, isFile } = req;
  const pathExt = (envValue(env, 'PATHEXT') || DEFAULT_PATHEXT)
    .split(';')
    .map((e) => e.trim())
    .filter((e) => e !== '');
  const pathEntries = (envValue(env, 'PATH') ?? '')
    .split(';')
    .map((p) => p.trim().replace(/^"(.*)"$/, '$1'))
    .filter((p) => p !== '');
  const isPath = /[\\/]/.test(command) || /^[a-zA-Z]:/.test(command);
  const dirs = isPath ? [''] : [cwd, ...pathEntries];
  const ext = win32.extname(command).toLowerCase();
  const names = [...(ext !== '' ? [command] : []), ...pathExt.map((e) => command + e)];
  return dirs
    .flatMap((dir) => names.map((name) => win32.resolve(cwd, dir, name)))
    .find((candidate) => isFile(candidate));
}

/**
 * Argument → cmd.exe-safe text. Quoted per the C runtime rules (backslashes
 * only matter before a quote, or before the closing one; a quote inside is
 * doubled), then every cmd metacharacter, the quotes included, gets a caret.
 */
function escapeArgument(arg: string, doubleEscape: boolean): string {
  const body = arg.replace(/\\+|"/g, (run: string, offset: number, whole: string) => {
    if (run === '"') return '""';
    const next = whole[offset + run.length];
    return next === undefined || next === '"' ? run + run : run;
  });
  const once = `"${body}"`.replace(CMD_META, '^$&');
  return doubleEscape ? once.replace(CMD_META, '^$&') : once;
}

function escapeCommand(command: string): string {
  return command.replace(CMD_META, '^$&');
}

/** The plan for a command that cmd.exe has to run: a script, an associated file, or a built-in. */
function planThroughCmd(script: string, req: SpawnRequest, doubleEscape: boolean): SpawnPlan {
  if (req.args.some((a) => UNCARRIABLE.test(a))) {
    return { kind: 'refused', code: 'EINVAL', command: req.command };
  }
  const line = [escapeCommand(script), ...req.args.map((a) => escapeArgument(a, doubleEscape))].join(' ');
  return {
    kind: 'spawn',
    file: envValue(req.env, 'ComSpec') || DEFAULT_SHELL,
    args: ['/d', '/s', '/c', `"${line}"`],
    options: { windowsVerbatimArguments: true },
  };
}

export function planSpawn(req: SpawnRequest): SpawnPlan {
  if (req.platform !== 'win32') return { kind: 'spawn', file: req.command, args: req.args, options: {} };
  const resolved = resolveWindowsCommand(req);
  if (resolved === undefined) {
    // Not a file we can find: let cmd.exe decide (built-in, or "not recognized").
    return planThroughCmd(req.command === '' ? '' : win32.normalize(req.command), req, false);
  }
  return NATIVE_EXECUTABLE.test(resolved)
    ? { kind: 'spawn', file: resolved, args: req.args, options: {} }
    : planThroughCmd(resolved, req, NODE_MODULES_SHIM.test(resolved));
}

export function isFileOnDisk(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** {@link planSpawn} for this machine: its platform and its file system. */
export function planSpawnHere(
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  cwd: string = process.cwd(),
): SpawnPlan {
  return planSpawn({ command, args, env, cwd, platform: process.platform, isFile: isFileOnDisk });
}
