/**
 * The agent's discovery (CAP-971), kept in `.capy/discovery.json` beside the full summary, so a later `capy summary`
 * shows what the agent found until discovery runs again. Git-ignored by `/.capy/*`. Names and file paths only, never
 * a value, and nothing leaves the machine. Kept findings that exist but can't be read throw SCAN_INCOMPLETE (CAP-980).
 */
import { readFileSync } from 'fs';
import { CapyError, ERROR_CODES } from '../types/index';
import { STEP_FAILURE_COPY } from './stepFailure';
import { join, resolve } from 'path';
import { parseFindings, type Findings } from './discovery/findings';
import { fsSummaryDeps, type SummaryFileDeps } from './summaryFile';

export const DISCOVERY_FILE = 'discovery.json';
const VERSION = 1;

export function writeFindingsFile(root: string, findings: Findings, deps: SummaryFileDeps = fsSummaryDeps): string | null {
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
export function readFindingsFile(root: string, projectNames: readonly string[], read: (path: string) => string = (path) => readFileSync(path, 'utf-8'), isLink: (path: string) => boolean = fsSummaryDeps.isLink): Findings | undefined {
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
