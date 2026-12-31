/** What an import does with a value Capy already has. Knows no provider. */

export interface ImportClassified {
  unchanged: readonly string[];
  skipped: ReadonlyArray<{ name: string; code: string }>;
  toImport: ReadonlyArray<{ name: string; value: string }>;
  /** Dry run only: a conflict a real run would have prompted about. */
  wouldAsk: readonly string[];
}

const EMPTY_IMPORT_CLASSIFIED: ImportClassified = { unchanged: [], skipped: [], toImport: [], wouldAsk: [] };

/**
 * Sorts values that could be imported against the local ones. Every import uses this one rule:
 *
 *   - Missing locally → import.
 *   - Same value locally → `unchanged`, a no-op.
 *   - Different value locally, dry run → `wouldAsk` (never prompts — a dry
 *     run changes nothing, regardless of TTY).
 *   - Different value locally, interactive → asks replace/keep (default
 *     KEEP — declining, or any non-interactive run, never silently
 *     overwrites a different local value).
 *   - Different value locally, non-interactive → keeps local,
 *     `IMPORT_CONFLICT_SKIPPED`.
 *
 * Sequential (not parallel): a conflict's `confirm()` is a real prompt when
 * interactive, and every entry is classified in selection order — a
 * `.reduce` over a promise keeps that order without a mutable accumulator.
 */
export async function classifyImportCandidates(
  candidates: ReadonlyArray<{ name: string; value: string }>,
  localPlaintext: Readonly<Record<string, string>>,
  opts: {
    dryRun: boolean;
    interactive: boolean;
    /** Names only — never the value on either side. */
    confirm: (message: string, defaultValue: boolean) => Promise<boolean>;
    /** The provider the value comes from, for the replace prompt. */
    providerLabel: string;
  },
): Promise<ImportClassified> {
  return candidates.reduce<Promise<ImportClassified>>(async (accPromise, e) => {
    const acc = await accPromise;
    const local = localPlaintext[e.name];
    if (local === undefined) {
      return { ...acc, toImport: [...acc.toImport, { name: e.name, value: e.value }] };
    }
    if (local === e.value) {
      return { ...acc, unchanged: [...acc.unchanged, e.name] };
    }
    if (opts.dryRun) {
      return { ...acc, wouldAsk: [...acc.wouldAsk, e.name] };
    }
    if (opts.interactive) {
      // COPY-FLAG: new user-facing string, minimal/neutral wording.
      const replace = await opts.confirm(
        `${e.name} is already set locally with a different value. Replace it with the ${opts.providerLabel} value?`,
        false,
      );
      return replace
        ? { ...acc, toImport: [...acc.toImport, { name: e.name, value: e.value }] }
        : { ...acc, skipped: [...acc.skipped, { name: e.name, code: 'IMPORT_CONFLICT_SKIPPED' }] };
    }
    return { ...acc, skipped: [...acc.skipped, { name: e.name, code: 'IMPORT_CONFLICT_SKIPPED' }] };
  }, Promise.resolve(EMPTY_IMPORT_CLASSIFIED));
}
