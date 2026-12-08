/**
 * `${NAME}` references inside `.env` values, for `capy run`.
 *
 * A `.env` reader such as Laravel's fills in `MAIL_FROM_NAME="${APP_NAME}"` when it reads the file itself. Under
 * `capy run` the values arrive as environment variables, which those readers use as they are, so the child would see
 * the literal text `${APP_NAME}`. `capy run` therefore fills the references in before it starts the child.
 *
 * Rules:
 * - Only the `${NAME}` form is a reference. A bare `$NAME` is left alone: it is common inside passwords.
 * - Only values that came from the `.env` (or the deployed secrets) are rewritten. A value the shell supplied is
 *   passed on untouched, and is used untouched when another value refers to it.
 * - A reference to a name that has no value stays as written.
 * - A reference to a protected name stays as written, so a value can never be made to carry a copy of it.
 * - References resolve through other `.env` values to any depth. Values that refer to each other in a loop (or one
 *   that refers to itself) keep those references as written.
 * - A value that would grow past {@link MAX_EXPANDED_LENGTH} is passed on as written, with none of its references
 *   filled in. Every value is worked out once, so the work is bounded however the references are nested.
 */

/** `${NAME}`, where NAME is a valid environment variable name. This module's purpose is parsing that documented form. */
const REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** The longest value a filled-in value may become, in characters. Linux refuses a longer environment string. */
export const MAX_EXPANDED_LENGTH = 131072;

type Env = Readonly<Record<string, string | undefined>>;

export interface ExpandOptions {
  /** The names whose values came from the `.env` or the deployed secrets. Only these are rewritten. */
  readonly rewritableNames: Iterable<string>;
  /** Names no reference may resolve to. */
  readonly protectedNames?: Iterable<string>;
}

interface Context {
  readonly env: Env;
  readonly rewritable: ReadonlySet<string>;
  readonly protectedNames: ReadonlySet<string>;
}

/** The rewritable names a value refers to, each once. A value that is not rewritable refers to nothing. */
function rewritableReferences(name: string, ctx: Context): readonly string[] {
  const raw = ctx.env[name];
  if (raw === undefined || !ctx.rewritable.has(name)) return [];
  const referenced = [...raw.matchAll(REFERENCE)].map((match) => match[1]);
  return [...new Set(referenced)].filter(
    (ref) => ctx.rewritable.has(ref) && ctx.env[ref] !== undefined && !ctx.protectedNames.has(ref),
  );
}

/** Every name reachable from `start` by following references. Holds `start` itself only when a loop leads back to it. */
function reachableFrom(start: string, ctx: Context): ReadonlySet<string> {
  const walk = (frontier: readonly string[], seen: ReadonlySet<string>): ReadonlySet<string> => {
    if (frontier.length === 0) return seen;
    const found = [...new Set(frontier.flatMap((name) => rewritableReferences(name, ctx)))].filter((name) => !seen.has(name));
    return walk(found, new Set([...seen, ...found]));
  };
  return walk([start], new Set());
}

type Reach = ReadonlyMap<string, ReadonlySet<string>>;

/** True when filling `ref` into `name`'s value would follow a loop back to `name`. */
function closesLoop(name: string, ref: string, reach: Reach): boolean {
  return reach.get(ref)?.has(name) === true;
}

/** Adds `name`'s filled-in value to `done`, after the values it refers to. Each name is worked out once. */
function expandInto(name: string, ctx: Context, reach: Reach, done: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
  if (done.has(name)) return done;
  const raw = ctx.env[name] as string;
  const needed = rewritableReferences(name, ctx).filter((ref) => !closesLoop(name, ref, reach));
  const withNeeded = needed.reduce((acc, ref) => expandInto(ref, ctx, reach, acc), done);

  const valueOf = (ref: string): string | undefined => {
    if (ctx.protectedNames.has(ref) || closesLoop(name, ref, reach)) return undefined;
    return ctx.rewritable.has(ref) ? withNeeded.get(ref) : ctx.env[ref];
  };
  // The length is added up before anything is built, so an oversized value is never assembled.
  const length = [...raw.matchAll(REFERENCE)].reduce(
    (total, match) => total + (valueOf(match[1])?.length ?? match[0].length) - match[0].length,
    raw.length,
  );
  const value = length > MAX_EXPANDED_LENGTH ? raw : raw.replace(REFERENCE, (written: string, ref: string) => valueOf(ref) ?? written);
  return new Map([...withNeeded, [name, value]]);
}

/**
 * Returns a copy of `env` in which every `${NAME}` reference inside the values named by `rewritableNames` is filled
 * in from `env`. Values of every other name are returned exactly as given.
 */
export function expandEnvReferences(env: Env, options: ExpandOptions): Record<string, string | undefined> {
  const ctx: Context = {
    env,
    rewritable: new Set([...options.rewritableNames].filter((name) => env[name] !== undefined)),
    protectedNames: new Set(options.protectedNames ?? []),
  };
  const names = [...ctx.rewritable];
  const reach: Reach = new Map(names.map((name) => [name, reachableFrom(name, ctx)] as const));
  const expanded = names.reduce((done, name) => expandInto(name, ctx, reach, done), new Map<string, string>() as ReadonlyMap<string, string>);
  return Object.fromEntries(Object.keys(env).map((name) => [name, expanded.get(name) ?? env[name]] as const));
}
