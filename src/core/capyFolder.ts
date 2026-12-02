/**
 * The `.capy/` folder's file helpers (CAP-971: `.capy/discovery.json`). Git-ignored by `/.capy/*`; nothing written
 * here leaves the machine. Each write replaces the file whole, so a reader never sees half of one.
 */
import { lstatSync, mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'fs';

export interface CapyFolderDeps {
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
export const fsCapyFolderDeps: CapyFolderDeps = {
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
