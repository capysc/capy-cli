/**
 * CAP-960 (spec "Setup wires the app's scripts to capy run", Vincent 2026-11-30): after setup the `.env` holds
 * ciphertext, so the app's own scripts only get real values through `capy run`. Setup wraps the local scripts of the
 * folder's package.json in place (`"dev": "capy run -- next dev"`), so `npm run dev` keeps working.
 *
 * Only local scripts are wrapped. Build, deploy, publish and install scripts are left alone, because hosting platforms
 * and CI run them without Capy. A script whose command line chains or redirects shell commands is left alone too: only
 * the first command would run under `capy run`, so it is listed for the human instead of being half wrapped.
 *
 * Pure: text in, text out. The file I/O is in `wireScripts` at the bottom, the one place that writes package.json.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SETUP_COPY } from './setupCopy';

/** The local scripts, by name: these run the app or its tests on the developer's machine. `name:variant` counts too. */
const LOCAL_SCRIPT = /^(dev|develop|serve|preview|test|e2e|storybook)(:.+)?$/;

/** A variant that builds, ships or installs (`storybook:build`, `dev:deploy`, `serve:prod`): CI and hosts run those without Capy. */
const NOT_LOCAL_PART = /^(build|deploy|release|publish|install|prepare|prod|production|ci|export|generate)$/;

function isLocalName(name: string): boolean {
  return LOCAL_SCRIPT.test(name) && !name.split(':').slice(1).some((part) => NOT_LOCAL_PART.test(part));
}

/** A command line that already runs through Capy (`capy run`, `capy-staging run`, `capy-dev run`). */
const ALREADY_WRAPPED = /(^|[\s;&|(])capy(-staging|-dev)?\s+run(\s|$)/;

/** Why a local script is not wrapped. */
export type NotWrappedReason = 'already_wrapped' | 'shell_chain';

export interface ScriptPlan {
  /** The scripts that become `<bin> run -- <command>`, in package.json order. */
  readonly wrap: readonly string[];
  /** Local scripts left as they are, and why (shown to the human, so they can change them by hand). */
  readonly skipped: readonly { readonly name: string; readonly reason: NotWrappedReason }[];
}

/** `scripts` of a package.json's text, or undefined when there is none or the file is not JSON. */
export function scriptsOf(text: string): Readonly<Record<string, string>> | undefined {
  try {
    const json = JSON.parse(text) as Record<string, unknown>;
    const scripts = json.scripts;
    if (scripts === null || typeof scripts !== 'object' || Array.isArray(scripts)) return undefined;
    return Object.fromEntries(Object.entries(scripts as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'));
  } catch {
    return undefined;
  }
}

/**
 * Whether a command line has shell operators outside quotes (`&&`, `||`, `;`, `|`, `&`, `<`, `>`, `` ` ``, `$(`) or
 * starts with a `NAME=value` assignment. Either way `capy run -- <line>` would not run the whole line under Capy.
 */
export function isShellChain(command: string): boolean {
  if (/^\s*[A-Za-z_][A-Za-z0-9_]*=/.test(command)) return true;
  let quote: string | undefined;
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i];
    if (quote !== undefined) {
      if (c === '\\' && quote === '"') i += 1;
      else if (c === quote) quote = undefined;
      continue;
    }
    if (c === '\\') { i += 1; continue; }
    if (c === '"' || c === '\'') { quote = c; continue; }
    if (';&|<>`'.includes(c)) return true;
    if (c === '$' && command[i + 1] === '(') return true;
  }
  return false;
}

/** Which scripts setup wraps. `start` counts as local only when there is no `dev` script (where it is the local command). */
export function planScripts(scripts: Readonly<Record<string, string>>): ScriptPlan {
  const hasDev = Object.prototype.hasOwnProperty.call(scripts, 'dev');
  const local = Object.keys(scripts).filter((name) => isLocalName(name) || (name === 'start' && !hasDev));
  const wrap: string[] = [];
  const skipped: { name: string; reason: NotWrappedReason }[] = [];
  for (const name of local) {
    const command = scripts[name];
    if (ALREADY_WRAPPED.test(command)) skipped.push({ name, reason: 'already_wrapped' });
    else if (isShellChain(command)) skipped.push({ name, reason: 'shell_chain' });
    else if (command.trim() !== '') wrap.push(name);
  }
  return { wrap, skipped };
}

/** The wrapped command line. */
export function wrappedCommand(bin: string, command: string): string {
  return `${bin} run -- ${command.trim()}`;
}

function detectIndent(text: string): string | number {
  const m = text.match(/\n([ \t]+)"/);
  return m === null ? 2 : m[1];
}

/**
 * package.json's text with `names` wrapped. Each script's line is changed in place, so the rest of the file (key order,
 * indentation, spacing, line endings) stays byte for byte. If a script's text can't be found exactly once (an unusual
 * escape), the file is written out again from its JSON with its own indentation and final newline.
 */
export function wrapScriptsText(text: string, names: readonly string[], bin: string): string {
  const scripts = scriptsOf(text);
  if (scripts === undefined || names.length === 0) return text;
  let out = text;
  for (const name of names) {
    const command = scripts[name];
    if (command === undefined) continue;
    const key = JSON.stringify(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const value = JSON.stringify(command).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`(${key}\\s*:\\s*)${value}`, 'g');
    const matches = out.match(pattern);
    if (matches === null || matches.length !== 1) return rewritten(text, names, bin);
    out = out.replace(pattern, (_m, head: string) => `${head}${JSON.stringify(wrappedCommand(bin, command))}`);
  }
  const check = scriptsOf(out);
  return check !== undefined && names.every((n) => scripts[n] === undefined || check[n] === wrappedCommand(bin, scripts[n])) ? out : rewritten(text, names, bin);
}

function rewritten(text: string, names: readonly string[], bin: string): string {
  const json = JSON.parse(text) as { scripts: Record<string, string> };
  for (const name of names) if (typeof json.scripts[name] === 'string') json.scripts[name] = wrappedCommand(bin, json.scripts[name]);
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const body = JSON.stringify(json, null, detectIndent(text)).split('\n').join(newline);
  return text.endsWith('\n') ? `${body}${newline}` : body;
}

/** The folder's package.json scripts plan, or undefined when there is no package.json with scripts. */
export function folderScriptPlan(folder: string): ScriptPlan | undefined {
  const file = join(folder, 'package.json');
  if (!existsSync(file)) return undefined;
  const scripts = scriptsOf(readFileSync(file, 'utf8'));
  return scripts === undefined ? undefined : planScripts(scripts);
}

/** What setup did to package.json, as every finished setup reports it (`scripts`). */
export interface WiredScripts {
  readonly file: 'package.json';
  /** The scripts now run through Capy. Empty when the human said no or nothing could be wrapped. */
  readonly wrapped: readonly string[];
  readonly skipped: ScriptPlan['skipped'];
}

/** Wraps the planned scripts of the folder's package.json. Returns what changed; undefined when there is nothing to plan. */
export function wireScripts(folder: string, bin: string, run: boolean): WiredScripts | undefined {
  const file = join(folder, 'package.json');
  if (!existsSync(file)) return undefined;
  const text = readFileSync(file, 'utf8');
  const scripts = scriptsOf(text);
  if (scripts === undefined) return undefined;
  const plan = planScripts(scripts);
  if (plan.wrap.length === 0 && plan.skipped.length === 0) return undefined;
  if (!run || plan.wrap.length === 0) return { file: 'package.json', wrapped: [], skipped: plan.skipped };
  writeFileSync(file, wrapScriptsText(text, plan.wrap, bin), 'utf8');
  return { file: 'package.json', wrapped: plan.wrap, skipped: plan.skipped };
}

/**
 * CAP-960: whether package.json's only uncommitted change is Capy's wrapping, so a shared setup commits it with keep.lock
 * (as CAP-948 does for the .gitignore). `committed` is the file at HEAD; undefined when it is not tracked.
 */
export function onlyCapyWrapped(committed: string | undefined, current: string): boolean {
  if (committed === undefined) return false;
  // Git can hand back LF while the working file has CRLF (core.autocrlf): compare the text, not the line endings.
  const lf = (text: string) => text.replace(/\r\n/g, '\n');
  const before = lf(committed);
  const now = lf(current);
  if (before === now) return false;
  const scripts = scriptsOf(before);
  if (scripts === undefined) return false;
  const wrap = planScripts(scripts).wrap;
  return CAPY_BINS.some((bin) => wrapScriptsText(before, wrap, bin) === now);
}

/** The names Capy runs as; setup writes the one it was run as. */
const CAPY_BINS = ['capy', 'capy-staging', 'capy-dev'] as const;

/**
 * CAP-960: the base branch's package.json with the same wrapping the setup commit made, for a pull request built through
 * the API. Undefined when the setup commit wrapped nothing or the base needs no change.
 */
export function wrapForBase(base: string | null, before: string | undefined, after: string | undefined): string | undefined {
  if (base === null || before === undefined || after === undefined) return undefined;
  const was = scriptsOf(before) ?? {};
  const now = scriptsOf(after) ?? {};
  const onBase = scriptsOf(base);
  if (onBase === undefined) return undefined;
  // Exactly the scripts the setup commit wrapped, and only where the base still has the command it wrapped.
  const changed = Object.keys(now).flatMap((name) => {
    const m = now[name].match(/^(capy(?:-staging|-dev)?) run -- (.*)$/s);
    return m !== null && was[name] === m[2] && onBase[name] === m[2] ? [{ name, bin: m[1] }] : [];
  });
  if (changed.length === 0) return undefined;
  const out = wrapScriptsText(base, changed.map((c) => c.name), changed[0].bin);
  return out === base ? undefined : out;
}

/** The package manager's own `run`, from the lockfile next to package.json. */
export function packageRunner(folder: string): string {
  if (existsSync(join(folder, 'pnpm-lock.yaml'))) return 'pnpm run';
  if (existsSync(join(folder, 'yarn.lock'))) return 'yarn run';
  if (existsSync(join(folder, 'bun.lockb')) || existsSync(join(folder, 'bun.lock'))) return 'bun run';
  return 'npm run';
}

/** CAP-960: how a finished setup says to run the app (`run` in the JSON; the terminal prints its lines). */
export interface RunReport {
  /** The command that starts the app with the decrypted .env; null when no package.json script names one. */
  readonly command: string | null;
  readonly message: string;
  /** Local scripts that were not changed, with what to do about them. */
  readonly note?: string;
}

/** The scripts that start the app, in the order a person reaches for them. */
const APP_SCRIPTS: readonly string[] = ['dev', 'develop', 'start', 'serve', 'preview'];

export function runReport(scripts: WiredScripts | undefined, bin: string, folder: string = process.cwd()): RunReport {
  const runner = packageRunner(folder);
  const chained = (scripts?.skipped ?? []).filter((s) => s.reason === 'shell_chain').map((s) => s.name);
  const note = chained.length === 0 ? {} : { note: SETUP_COPY.run.skipped(chained, bin) };
  if (scripts !== undefined && scripts.wrapped.length > 0) {
    const first = APP_SCRIPTS.find((n) => scripts.wrapped.includes(n));
    return { command: first === undefined ? null : `${runner} ${first}`, message: SETUP_COPY.run.wrapped(scripts.wrapped, bin), ...note };
  }
  const already = (scripts?.skipped ?? []).find((s) => s.reason === 'already_wrapped');
  if (already !== undefined) return { command: APP_SCRIPTS.includes(already.name) ? `${runner} ${already.name}` : null, message: SETUP_COPY.run.wrapped([already.name], bin), ...note };
  const pkg = existsSync(join(folder, 'package.json')) ? scriptsOf(readFileSync(join(folder, 'package.json'), 'utf8')) : undefined;
  const local = pkg === undefined ? undefined : ['dev', 'start'].find((n) => pkg[n] !== undefined);
  return { command: local === undefined ? null : `${bin} run -- ${runner} ${local}`, message: SETUP_COPY.run.prefix(bin), ...note };
}
