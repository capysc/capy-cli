/**
 * CAP-979: the two stages of a `.capy/deploy.json` target.
 *
 * Discovery (a summary built from the agent's findings) writes a MINIMAL
 * target for each deployment it found: `{name, kind, repo?, branch}`, with no
 * `vars` and no `options`. `kind` is the platform the findings named
 * (`vercel`, `dokploy`, `cloudflare`, `aws-ssm`). The file is usable in that
 * state: it is sent to Keep and indexed by kind, `capy deploy list` shows the
 * target as needing connection, and `capy deploy <name>` refuses with
 * `DEPLOY_TARGET_INCOMPLETE` before doing anything.
 *
 * A target is COMPLETE when it has `vars`, written with its `options` (manual
 * configuration, or `capy deploy dokploy|vercel --discover --confirm` with
 * the platform's connection key). Completeness is read from the entry, never
 * stored. A complete target of a platform replaces that platform's minimal
 * one, so the file never holds both.
 */
import type { TargetConfig } from './adapter';

export interface MinimalTarget {
  readonly name: string;
  readonly kind: string;
  /** `<owner>/<name>` of the folder's `origin` remote; absent when there is none. */
  readonly repo?: string;
  readonly branch: string;
}

/** What a deploy.json may hold for a target: complete, or minimal from discovery. */
export type StoredTarget = TargetConfig | MinimalTarget;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A complete target: its `vars` are filled in (configuration writes `options` with them). */
export function isCompleteTarget(value: unknown): value is TargetConfig {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.kind === 'string' &&
    typeof value.branch === 'string' &&
    Array.isArray(value.vars) &&
    value.vars.every((v) => typeof v === 'string')
  );
}

/** A minimal target written by discovery: a name and a kind, nothing filled in yet. */
export function isMinimalTarget(value: unknown): value is MinimalTarget {
  return isRecord(value) && typeof value.name === 'string' && typeof value.kind === 'string' && !isCompleteTarget(value);
}

/** The platform a kind belongs to: Cloudflare's Worker and Pages adapters are one platform. */
export function platformOf(kind: string): string {
  return kind === 'cf-worker' || kind === 'cf-pages' ? 'cloudflare' : kind;
}

/** The command that fills a minimal target of this kind. */
export function fillCommandFor(target: MinimalTarget): string {
  if (target.kind === 'dokploy' || target.kind === 'vercel') return `capy deploy ${target.kind} --discover`;
  if (target.kind === 'cloudflare') return 'capy deploy --target cf-worker (or --target cf-pages)';
  return `capy deploy --target ${target.kind}`;
}

/**
 * `targets` with the minimal entries of the platforms in `filled` removed: the complete targets now written for those
 * platforms take their place. Complete targets and other platforms' minimal targets are kept as they are.
 */
export function withoutMinimalFor<T>(targets: Record<string, T>, filled: readonly string[]): Record<string, T> {
  const platforms = new Set(filled.map(platformOf));
  return Object.fromEntries(
    Object.entries(targets).filter(([, t]) => !(isMinimalTarget(t) && platforms.has(platformOf(t.kind)))),
  );
}

/**
 * The minimal targets discovery adds for `kinds` (the findings' deployment ids), next to `existing`: one per platform
 * that has no target yet (complete or minimal), named after its kind (or `<kind>-2`… when that name is taken).
 */
export function minimalTargetsToAdd(
  existing: Record<string, unknown>,
  kinds: readonly string[],
  branch: string,
  repo: string | undefined,
): readonly MinimalTarget[] {
  const present = new Set(
    Object.values(existing).flatMap((t) => (isRecord(t) && typeof t.kind === 'string' ? [platformOf(t.kind)] : [])),
  );
  const taken = new Set(Object.keys(existing));
  const added: MinimalTarget[] = [];
  for (const kind of kinds) {
    const platform = platformOf(kind);
    if (present.has(platform)) continue;
    present.add(platform);
    let name = kind;
    for (let i = 2; taken.has(name); i++) name = `${kind}-${i}`;
    taken.add(name);
    added.push({ name, kind, ...(repo === undefined ? {} : { repo }), branch });
  }
  return added;
}
