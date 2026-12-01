/**
 * The agent's discovery (CAP-971), kept in `.capy/discovery.json` (validated JSON, never a display file), so a later `capy summary`
 * shows what the agent found until discovery runs again. Git-ignored by `/.capy/*`. Names and file paths only, never
 * a value, and nothing leaves the machine. Kept findings that exist but can't be read throw SCAN_INCOMPLETE (CAP-980).
 */
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { CapyError, ERROR_CODES } from '../types/index';
import { STEP_FAILURE_COPY } from './stepFailure';
import { join, resolve } from 'path';
import { parseFindings, type Findings } from './discovery/findings';

export const DISCOVERY_FILE = 'discovery.json';
const VERSION = 1;

export interface FindingsFileDeps {
  readonly mkdir: (path: string) => void;
  /** Replaces the file whole: written beside it, then renamed over it. A failed write leaves no temp file. */
  readonly write: (path: string, content: string) => void;
  /** Whether the path exists as a symbolic link (never followed: the file stays inside the folder). */
  readonly isLink: (path: string) => boolean;
  readonly now: () => Date;
}
export const fsFindingsDeps: FindingsFileDeps = {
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
  now: () => new Date(),
};

export function writeFindingsFile(root: string, findings: Findings, deps: FindingsFileDeps = fsFindingsDeps): string | null {
  try {
    const dir = resolve(root, '.capy');
    const file = join(dir, DISCOVERY_FILE);
    if ([dir, file].some((path) => deps.isLink(path))) return null;
    deps.mkdir(dir);
    deps.write(file, `${JSON.stringify({ version: VERSION, found_at: deps.now().toISOString().replace(/\.\d{3}Z$/, 'Z'), ...findings }, null, 2)}\n`);
    return file;
  } catch {
    return null;
  }
}

/** The findings last kept, checked again against the project's current names; undefined when there are none. */
export function readFindingsFile(root: string, projectNames: readonly string[], read: (path: string) => string = (path) => readFileSync(path, 'utf-8'), isLink: (path: string) => boolean = fsFindingsDeps.isLink): Findings | undefined {
  try {
    const file = join(resolve(root, '.capy'), DISCOVERY_FILE);
    if (isLink(resolve(root, '.capy')) || isLink(file)) return undefined;
    const kept = JSON.parse(read(file)) as unknown;
    if (typeof kept !== 'object' || kept === null || (kept as { version?: unknown }).version !== VERSION) return undefined;
    const parsed = parseFindings(kept, projectNames);
    return parsed.ok ? parsed.findings : undefined;
  } catch (err) {
    // CAP-980: no findings kept yet is undefined; findings that are there but can't be read are said, not "none".
    if ((err as { code?: unknown }).code === 'ENOENT') return undefined;
    throw new CapyError(STEP_FAILURE_COPY.scanIncomplete, ERROR_CODES.SCAN_INCOMPLETE);
  }
}
