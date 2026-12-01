/**
 * Writes the full summary file (CAP-952, spec 3k §6.1): `.capy/summary.md` and the logos it links in `.capy/icons/`.
 * `.capy/*` is Git-ignored by the entries setup writes, so neither is committed. Names only, never a value, and
 * nothing leaves the machine. Never throws: a folder that can't be written gets no file, and the caller says so.
 *
 * Only `capy setup` and `capy summary` write it (Vincent, 2026-11-29: other commands don't refresh it). Each write
 * builds the whole file from the current state and renames it into place, so a reader never sees half of one.
 */
import { lstatSync, mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { SUMMARY_ICON_DIR, summaryDocument, summaryIconFiles, type SetupSummary } from './summary';
import { SERVICE_MARK_EVENODD, SERVICE_MARKS } from './serviceMarks';

export const SUMMARY_FILE = 'summary.md';
/** A mid grey reads on light and dark backgrounds alike; an `<img>` can't take the page's text colour. */
const ICON_FILL = '#888888';

export const iconSvg = (path: string, evenOdd = false): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16" fill="${ICON_FILL}"${evenOdd ? ' fill-rule="evenodd"' : ''}><path d="${path}"/></svg>\n`;

/** A service with no mark: its initial in a rounded box the size of a mark. The dot is for Other. */
export const initialSvg = (letter: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16"><rect x="1" y="1" width="22" height="22" rx="5" fill="none" stroke="${ICON_FILL}" stroke-width="2"/>`
  + (letter === 'dot' ? `<circle cx="12" cy="12" r="2.5" fill="${ICON_FILL}"/>`
    : `<text x="12" y="16.5" text-anchor="middle" font-family="system-ui,-apple-system,Segoe UI,sans-serif" font-size="13" font-weight="600" fill="${ICON_FILL}">${letter.toUpperCase()}</text>`)
  + '</svg>\n';

const svgFor = (file: string): string => {
  const initial = /^initial-([a-z0-9]|dot)\.svg$/.exec(file);
  const slug = file.replace(/\.svg$/, '');
  return initial ? initialSvg(initial[1]!) : iconSvg(SERVICE_MARKS[slug]!, SERVICE_MARK_EVENODD.has(slug));
};

export interface SummaryFileDeps {
  readonly mkdir: (path: string) => void;
  /** Replaces the file whole: written beside it, then renamed over it. A failed write leaves no temp file. */
  readonly write: (path: string, content: string) => void;
  /** Whether the path exists as a symbolic link (never followed: the files stay inside the folder). */
  readonly isLink: (path: string) => boolean;
  /** The file names in a folder; none when it doesn't exist. */
  readonly list: (path: string) => readonly string[];
  readonly remove: (path: string) => void;
  readonly now: () => Date;
}
export const fsSummaryDeps: SummaryFileDeps = {
  mkdir: (path) => { mkdirSync(path, { recursive: true }); },
  write: (path, content) => {
    const temp = `${path}.${process.pid}.tmp`;
    try {
      writeFileSync(temp, content, 'utf-8');
      renameSync(temp, path);
    } catch (error) {
      try { unlinkSync(temp); } catch { /* never written */ }
      throw error;
    }
  },
  isLink: (path) => { try { return lstatSync(path).isSymbolicLink(); } catch { return false; } },
  list: (path) => { try { return readdirSync(path); } catch { return []; } },
  remove: (path) => { unlinkSync(path); },
  now: () => new Date(),
};

/** Writes the file under `<root>/.capy/` and returns its absolute path, or null when it couldn't be written. */
export function writeSummaryFile(root: string, summary: SetupSummary, deps: SummaryFileDeps = fsSummaryDeps, bin = 'capy'): string | null {
  try {
    const dir = resolve(root, '.capy');
    const icons = join(dir, SUMMARY_ICON_DIR);
    const file = join(dir, SUMMARY_FILE);
    // A linked `.capy`, `icons` or summary file would send these writes outside the folder: nothing is written.
    if ([dir, icons, file].some((path) => deps.isLink(path))) return null;
    const files = summaryIconFiles(summary, SERVICE_MARKS);
    deps.mkdir(dir);
    deps.mkdir(icons);
    for (const name of files) deps.write(join(icons, name), svgFor(name));
    // The icons folder holds exactly what the file links: logos from an earlier summary go.
    for (const name of deps.list(icons)) {
      if (name.endsWith('.svg') && !files.includes(name)) deps.remove(join(icons, name));
    }
    deps.write(file, summaryDocument(summary, SERVICE_MARKS, deps.now().toISOString().replace(/\.\d{3}Z$/, 'Z'), bin));
    return file;
  } catch {
    return null;
  }
}
