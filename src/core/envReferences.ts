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
 * - References resolve through other `.env` values to any depth. A value that refers back to itself, directly or
 *   through others, keeps that reference as written.
 */

/** `${NAME}`, where NAME is a valid environment variable name. This module's purpose is parsing that documented form. */
const REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

type Env = Readonly<Record<string, string | undefined>>;

function resolveValue(name: string, env: Env, rewritable: ReadonlySet<string>, visiting: readonly string[]): string | undefined {
  const raw = env[name];
  if (raw === undefined || !rewritable.has(name)) return raw;
  const path = [...visiting, name];
  return raw.replace(REFERENCE, (written: string, referenced: string) => {
    if (path.includes(referenced)) return written;
    return resolveValue(referenced, env, rewritable, path) ?? written;
  });
}

/**
 * Returns a copy of `env` in which every `${NAME}` reference inside the values named by `rewritableNames` is filled
 * in from `env`. Values of every other name are returned exactly as given.
 */
export function expandEnvReferences(env: Env, rewritableNames: Iterable<string>): Record<string, string | undefined> {
  const rewritable = new Set(rewritableNames);
  return Object.fromEntries(Object.keys(env).map((name) => [name, resolveValue(name, env, rewritable, [])] as const));
}
