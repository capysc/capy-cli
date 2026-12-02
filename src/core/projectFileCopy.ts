/**
 * CAP-982 (spec copy rule 8, Vincent 2026-12-02): user-facing copy never names keep.lock. These are the words a
 * person reads instead, in one place. Agent-facing text (PR bodies, the AGENTS block, `capy help --json` docs, JSON
 * field names, codes and logs) may still name the file.
 *
 * Pure: no imports, so any layer can read it. Commands come in already formatted (bold or plain).
 */

// COPY-FLAG: the whole file is user-facing copy (CAP-982).
export const PROJECT_FILE_COPY = {
  /** keep.lock missing: the folder is not a Capy project. */
  notSetUp: (capy: string): string => `This folder is not set up with Capy yet. Run ${capy} here to set it up.`,
  /** Same, for a folder named by path. */
  folderNotSetUp: (folder: string): string => `${folder} is not set up with Capy yet.`,
  /** keep.lock unreadable or malformed. */
  damaged: "This folder's Capy project file could not be read.",
  damagedNext: (capy: string): string => `This folder's Capy project file could not be read. Run ${capy} to re-sync.`,
  /** keep.lock lacks its org or project id. */
  incomplete: (capy: string): string => `This folder's Capy project file does not name its organization and project. Run ${capy} to re-sync.`,
  /** The local pins are behind the server. */
  outOfSync: "This folder's Capy project file is out of sync with Capy",
} as const;
