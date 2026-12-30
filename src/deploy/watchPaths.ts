/** Whether `path` matches a watch path: `**` for any depth, `*` within one path segment, everything else literal. */
export function matchesWatchPath(pattern: string, path: string): boolean {
  const DOUBLESTAR = '\u0000CAPY_DOUBLESTAR\u0000';
  const withPlaceholder = pattern.trim().split('**').join(DOUBLESTAR);
  const escaped = withPlaceholder.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const withWildcards = escaped.split('*').join('[^/]*').split(DOUBLESTAR).join('.*');
  return new RegExp(`^${withWildcards}$`).test(path);
}

/** True when there are watch paths and none covers `keepPath`, so merging would start no deployment. No watch paths means everything is watched. */
export function watchPathsExcludeKeep(watchPaths: readonly string[] | null | undefined, keepPath: string): boolean {
  const patterns = (watchPaths ?? []).map((p) => p.trim()).filter((p) => p.length > 0);
  if (patterns.length === 0) return false;
  return !patterns.some((p) => matchesWatchPath(p, keepPath));
}
