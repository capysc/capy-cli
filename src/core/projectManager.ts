import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'fs';
import { join, basename } from 'path';
import { ProjectState, KeepFile, SyncState, PendingSetup, CapyError, ERROR_CODES } from '../types/index';
import { keepLockTracking } from '../git/keepTracking';
import { branchesFromKeep, syncedBranchNames } from './branchResolver';
import { isReservedProjectName } from '../system/reservedProjectName';
import { PROJECT_FILE_COPY } from './projectFileCopy';

export class ProjectManager {
  private projectRoot: string;

  constructor(projectRoot: string = process.cwd()) {
    this.projectRoot = projectRoot;
  }

  async detectProjectState(): Promise<ProjectState> {
    const keepPath = this.getKeepPath();
    const envPath = this.getEnvPath();

    const hasKeepFile = existsSync(keepPath);
    const hasEnvFile = existsSync(envPath);

    const recoverWorkingCopy = !hasKeepFile && existsSync(this.getWorkingKeepPath()) && keepLockTracking(this.projectRoot) === 'local';
    const keep = (() => {
      if (!hasKeepFile && !recoverWorkingCopy) return undefined;
      const path = hasKeepFile ? keepPath : this.getWorkingKeepPath();
      try {
        const parsed = this.parseKeepFile(JSON.parse(readFileSync(path, 'utf-8')));
        this.validateKeepFile(parsed);
        return parsed;
      } catch (error) {
        if (error instanceof CapyError) throw error;
        throw new CapyError(PROJECT_FILE_COPY.damaged, ERROR_CODES.INVALID_FORMAT, { error, path });
      }
    })();

    const syncState = this.readSyncState();
    return {
      initialized: keep !== undefined,
      hasKeepFile,
      hasEnvFile,
      projectName: keep?.project_name,
      organizationId: keep?.org_id,
      projectId: keep?.project_id,
      activeBranch: this.deriveActiveBranch(),
      userId: syncState?.user_id,
    };
  }

  /**
   * The TRACKED keep.lock at the project root — the project marker `capy
   * run` and project-init detection read directly, and the only copy that
   * ever goes into git (see FileManager.writeKeepFile). Readers after
   * pins/variables should go through `readKeepFile()` instead, which prefers
   * the untracked working copy when one exists. (`--no-pr` on `capy add`,
   * `edit` and `remove` also writes it, uncommitted.)
   */
  getKeepPath(): string {
    return join(this.projectRoot, 'keep.lock');
  }

  /** capy's own untracked working copy of keep.lock (gitignored, may be absent). */
  getWorkingKeepPath(): string {
    return join(this.getCapyDir(), 'keep.lock');
  }

  getCapyDir(): string {
    return join(this.projectRoot, '.capy');
  }

  getActiveBranchPath(): string {
    return join(this.getCapyDir(), 'branch');
  }

  /**
   * Raw contents of `.capy/branch`, or null when absent/unreadable/empty.
   * `.capy/` is gitignored, so a missing file is a normal state (fresh clone,
   * new Conductor workspace) — never fabricate a branch name for it.
   */
  readActiveBranch(): string | null {
    const branchPath = this.getActiveBranchPath();
    if (!existsSync(branchPath)) return null;
    try {
      const content = readFileSync(branchPath, 'utf-8').trim();
      return content || null;
    } catch {
      return null;
    }
  }

  /**
   * Best-effort branch derivation for commands that need a branch without an
   * interactive resolution flow: `.env` header (what the secrets on disk were
   * actually encrypted for) → `.capy/branch` → sole branch in sync-state →
   * sole branch in keep.lock. Returns null when nothing is known — callers
   * must treat that as "no active branch", never substitute a default name.
   */
  deriveActiveBranch(): string | null {
    const envBranch = this.readEnvHeaderBranch();
    if (envBranch) return envBranch;

    const fileBranch = this.readActiveBranch();
    if (fileBranch) return fileBranch;

    const synced = syncedBranchNames(this.readSyncState());
    if (synced.length === 1) return synced[0];

    try {
      const keepBranches = branchesFromKeep(this.readKeepFile());
      if (keepBranches.length === 1) return keepBranches[0];
    } catch {
      // Corrupt keep.lock is reported by the paths that actually need it.
    }
    return null;
  }

  /**
   * Branch recorded in the .env metadata header (`# capy:branch=…`).
   * Mirrors FileManager.readEnvMeta's header parse for the one key this
   * class needs; kept local to avoid pulling crypto-heavy FileManager in.
   */
  private readEnvHeaderBranch(): string | null {
    const envPath = this.getEnvPath();
    if (!existsSync(envPath)) return null;
    try {
      const content = readFileSync(envPath, 'utf-8');
      for (const line of content.split('\n')) {
        if (!line.startsWith('# capy:')) break;
        const match = line.match(/^# capy:branch=(.+)$/);
        if (match) return match[1].trim() || null;
      }
    } catch {
      // Unreadable .env — treated the same as absent.
    }
    return null;
  }

  writeActiveBranch(branch: string): void {
    const name = (branch || '').trim();
    const branchPath = this.getActiveBranchPath();
    if (!name) {
      // Never fabricate a branch name — an empty write clears the cache.
      if (existsSync(branchPath)) unlinkSync(branchPath);
      return;
    }
    const capyDir = this.getCapyDir();
    if (!existsSync(capyDir)) mkdirSync(capyDir, { recursive: true });
    writeFileSync(branchPath, name, { encoding: 'utf-8', mode: 0o600 });
  }

  getSyncStatePath(): string {
    return join(this.getCapyDir(), 'sync-state');
  }

  getEnvPath(customPath?: string): string {
    return customPath || join(this.projectRoot, '.env');
  }

  getGitignorePath(): string {
    return join(this.projectRoot, '.gitignore');
  }

  getDefaultProjectName(): string {
    const raw = basename(this.projectRoot) || '';
    // `_system` is reserved for the org's system store (CAP-664). Checked
    // against the RAW folder name: the normalization below converts every
    // underscore to a dash, so a folder literally named `_system` would
    // otherwise default to the unreserved-looking "system" — but checking the
    // raw name is what actually matches the intent ("this folder is named
    // after the reserved word") and stays correct if the normalization regex
    // ever changes to allow underscores through.
    if (isReservedProjectName(raw)) return 'my-project';
    const normalized = raw
      .toLowerCase()
      .replace(/[^a-z0-9-]+/gi, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (!normalized) return 'my-project';
    if (isReservedProjectName(normalized)) return 'my-project';
    return normalized;
  }

  /**
   * Path to actually READ keep.lock from: the untracked working copy under
   * `.capy/` when present, else the tracked file at the project root. A
   * fresh git worktree (or a project that predates this working copy) has
   * only the tracked file, so falling back keeps behavior working there.
   */
  private resolveReadableKeepPath(): string {
    const workingPath = this.getWorkingKeepPath();
    return existsSync(workingPath) ? workingPath : this.getKeepPath();
  }

  readKeepFile(): KeepFile | null {
    const keepPath = this.resolveReadableKeepPath();
    if (!existsSync(keepPath)) {
      return null;
    }

    try {
      const content = readFileSync(keepPath, 'utf-8');
      const raw = JSON.parse(content);
      const keep = this.parseKeepFile(raw);
      this.validateKeepFile(keep);
      return keep;
    } catch (error) {
      if (error instanceof CapyError) {
        throw error;
      }
      throw new CapyError(
        PROJECT_FILE_COPY.damaged,
        ERROR_CODES.INVALID_FORMAT,
        { error, path: keepPath }
      );
    }
  }

  private parseKeepFile(raw: any): KeepFile {
    return raw as KeepFile;
  }

  private validateKeepFile(keep: any): void {
    const required = ['version', 'org_id', 'project_id', 'project_name'];
    for (const field of required) {
      if (!keep || keep[field] === undefined || keep[field] === null) {
        throw new CapyError(`Missing required field: ${field}`, ERROR_CODES.INVALID_FORMAT);
      }
    }
    if (keep.variables !== undefined && typeof keep.variables !== 'object') {
      throw new CapyError('Invalid variables structure', ERROR_CODES.INVALID_FORMAT);
    }
  }

  readSyncState(): SyncState | null {
    const syncStatePath = this.getSyncStatePath();
    if (!existsSync(syncStatePath)) {
      return null;
    }

    try {
      const content = readFileSync(syncStatePath, 'utf-8');
      return JSON.parse(content) as SyncState;
    } catch (error) {
      // If sync state is corrupted, return null (will be recreated)
      return null;
    }
  }

  /** Writes the sync state with `change` applied to what is stored (or to an empty state); the stored object is not modified. */
  private writeSyncStateWith(change: (existing: SyncState) => SyncState): void {
    const syncStatePath = this.getSyncStatePath();
    const capyDir = this.getCapyDir();
    if (!existsSync(capyDir)) mkdirSync(capyDir, { recursive: true });
    const next = change(this.readSyncState() || { last_sync: '', synced_variables: [] });
    writeFileSync(syncStatePath, JSON.stringify(next, null, 2), { encoding: 'utf-8', mode: 0o600 });
  }

  writeSyncStateUserId(userId: string): void {
    this.writeSyncStateWith((existing) => ({ ...existing, user_id: userId }));
  }

  writeSyncStateOrgId(orgId: string): void {
    this.writeSyncStateWith((existing) => ({ ...existing, org_id: orgId }));
  }

  /** Marks an agent-mode setup as unfinished (every other field of the sync state is kept). */
  writePendingSetup(pending: PendingSetup): void {
    this.writeSyncStateWith((existing) => ({ ...existing, pending_setup: pending }));
  }

  /** Setup is done: drops the marker. Nothing is written when there is none. */
  clearPendingSetup(): void {
    const existing = this.readSyncState();
    if (existing === null || existing.pending_setup === undefined) return;
    const { pending_setup: _done, ...rest } = existing;
    this.writeSyncStateWith(() => rest);
  }

  /**
   * Drop just the user_id field from sync-state. Used by `capy logout` so the
   * next `capy` run doesn't pin the previous user's session via
   * setSessionUserId(projectState.userId). org_id, keep_hash, last_sync, and
   * synced_variables are preserved — they're not user-scoped.
   */
  clearSyncStateUserId(): boolean {
    const existing = this.readSyncState();
    if (!existing || existing.user_id === undefined) return false;
    const { user_id: _dropped, ...rest } = existing;
    writeFileSync(this.getSyncStatePath(), JSON.stringify(rest, null, 2), { encoding: 'utf-8', mode: 0o600 });
    return true;
  }

  isGitRepository(): boolean {
    const gitPath = join(this.projectRoot, '.git');
    return existsSync(gitPath);
  }

  validateProjectConfiguration(state: ProjectState): void {
    if (!state.hasKeepFile) {
      return;
    }

    if (!state.organizationId) {
      throw new CapyError(
        "This folder's Capy project file does not name its organization",
        ERROR_CODES.INVALID_FORMAT
      );
    }

    if (!state.projectId) {
      throw new CapyError(
        "This folder's Capy project file does not name its project",
        ERROR_CODES.INVALID_FORMAT
      );
    }
  }
}
