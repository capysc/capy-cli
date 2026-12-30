/**
 * Whether `path` matches Dokploy's watch-path glob `pattern` — `**` for any
 * depth (including zero segments), `*` for anything within one path
 * segment, everything else literal. Deliberately conservative rather than a
 * full glob engine: Dokploy's own watch-path examples (`src/**`, `*.ts`,
 * an exact file path) are exactly what this covers, and CI preflight only
 * ever uses this to decide "definitely excluded" vs "let it through" — see
 * `watchPathsExcludeKeep`.
 */
export function matchesWatchPath(pattern: string, path: string): boolean {
  const DOUBLESTAR = '\u0000CAPY_DOUBLESTAR\u0000';
  const withPlaceholder = pattern.trim().split('**').join(DOUBLESTAR);
  const escaped = withPlaceholder.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const withWildcards = escaped.split('\\*').join('[^/]*').split(DOUBLESTAR).join('.*');
  return new RegExp(`^${withWildcards}$`).test(path);
}

/**
 * True when `watchPaths` is configured (non-null, non-empty) AND
 * none of its patterns cover `keepPath` — i.e. merging the deploy PR would
 * never trigger Dokploy's own auto-deploy. `null`/empty `watchPaths` means
 * Dokploy watches everything, so this is always `false` in that case —
 * never a refusal.
 */
export function watchPathsExcludeKeep(watchPaths: readonly string[] | null | undefined, keepPath: string): boolean {
  const patterns = (watchPaths ?? []).map((p) => p.trim()).filter((p) => p.length > 0);
  if (patterns.length === 0) return false;
  return !patterns.some((p) => matchesWatchPath(p, keepPath));
}
