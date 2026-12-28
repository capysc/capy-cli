import { ProjectManager } from '../core/projectManager';
import { FileManager } from '../files/fileManager';
import { AuthService, silentAuthFailureMessage } from '../auth/authService';
import { ServiceClient } from '../service/serviceClient';
import { SyncEngine } from '../sync/syncEngine';
import { compareSecrets, hashValue, type DiffResult } from '../sync/compareSecrets';
import { CapyError, ERROR_CODES, KeepFile } from '../types/index';
import { readSecretsLocal } from '../config/globalConfig';
import { isLocalOnly } from '../config/profileConfig';
import { resolveLocalProjectKey } from '../core/localUnlock';
import { pinnedHashes, readSnapshot, verifiedSnapshotHashes } from '../sync/commit';
import { placeholdersOnBranch, placeholderSetCommand } from '../core/placeholder';
import { isProjectDeletedError } from '../errors/projectDeleted';
import { PROJECT_FILE_COPY } from '../core/projectFileCopy';

const B = (s: string) => `\x1b[1m${s}\x1b[0m`;

type RemoteFailure = 'access_denied' | 'network_error' | 'not_signed_in' | 'no_data';

/** Why the remote column is missing: the sentence a person reads, and the verdict the report branches on. */
interface RemoteSkip {
  reason: string;
  kind: RemoteFailure;
}

/**
 * Why the remote column is missing — from the ERROR, not from its sentence.
 *
 * This badge is not decoration. `access_denied` is what makes the report tell
 * someone to run `capy redeem` instead of `capy`, because syncing will fail
 * the same way again; getting it wrong sends them round a loop. It used to be
 * decided with `reason.includes('do not have access')` against `err.message`,
 * and that sentence is thrown in two places in `keyResolver` — both of which
 * already carry `ERROR_CODES.PERMISSION_DENIED`, which is the actual fact.
 *
 * `no_data` was worse: the CLI matched `'no data'` against a string the CLI
 * itself had just assigned four lines earlier. That case is now set where it
 * is known and never re-read.
 */
export function classifyRemoteFailure(err: unknown): RemoteFailure {
  if (!(err instanceof CapyError)) return 'network_error';
  if (err.code === ERROR_CODES.PERMISSION_DENIED) return 'access_denied';
  if (err.code === ERROR_CODES.AUTH_FAILED) return authFailureKind(err.details?.reason);
  return 'network_error';
}

/** A sign-in that failed for a reason the network or the service explains is a network failure; any other reason (or none) means there is no usable sign-in. */
function authFailureKind(reason: unknown): RemoteFailure {
  return reason === 'network' || reason === 'server_error' ? 'network_error' : 'not_signed_in';
}

/**
 * Create a value snippet in abc...xyz format.
 */
export function formatSnippet(value: string): string {
  if (!value) return '-';
  const len = value.length;
  if (len <= 6) return value;
  return `${value.slice(0, 3)}...${value.slice(-3)}`;
}

/**
 * Names whose value on Capy differs from what keep.lock pins for the branch: the changes Capy holds that this folder
 * does not. `new` is on Capy and not pinned, `removed` is pinned and no longer on Capy, `changed` is on both with
 * another value. Names only: a diff carries hashes, never a value.
 */
export interface RemoteChanges {
  readonly new: readonly string[];
  readonly changed: readonly string[];
  readonly removed: readonly string[];
}

export function remoteChangesOf(diffs: readonly DiffResult[]): RemoteChanges {
  const names = (keep: (d: DiffResult) => boolean): readonly string[] => diffs.filter(keep).map((d) => d.variable);
  const onCapyDiffers = (d: DiffResult): boolean => d.remote !== d.pinned;
  return {
    new: names((d) => onCapyDiffers(d) && d.pinned === undefined),
    changed: names((d) => onCapyDiffers(d) && d.pinned !== undefined && d.remote !== undefined),
    removed: names((d) => onCapyDiffers(d) && d.pinned !== undefined && d.remote === undefined),
  };
}

/**
 * How long a terse (git hook) run waits for Capy. It runs after every checkout and merge, so an unreachable network
 * must cost it seconds, not the client's usual half minute; the read then fails as any other unreachable remote does.
 */
const TERSE_READ_TIMEOUT_MS = 3000;

// Where they have always been imported from (the comparison itself lives in sync/compareSecrets.ts).
export { compareSecrets, hashValue };
export type { DiffResult };

export class StatusCommand {
  private projectManager: ProjectManager;
  private fileManager: FileManager;
  private authService: AuthService;
  private serviceClient: ServiceClient;
  private terse: boolean;

  constructor(terse: boolean = false, devMode: boolean = false) {
    this.terse = terse;
    this.projectManager = new ProjectManager();
    this.fileManager = new FileManager();
    this.authService = new AuthService(undefined, devMode);
    this.serviceClient = new ServiceClient(undefined, devMode);

    this.serviceClient.setTokenProvider((rejected, refusal) => this.authService.getValidToken(rejected, refusal));
  }

  async execute(opts: { json?: boolean } = {}): Promise<void> {
    try {
      await this._execute(opts);
    } catch (err) {
      // CAP-729: a deleted project is the one failure that is not silent (the git-hook form stays silent: it must never block git).
      if (isProjectDeletedError(err) && !this.terse) return this.endProjectDeleted(err, opts.json === true);
      // Exit silently on any other error (auth, network, etc.)
      // Hooks must never block git operations
      process.exit(0);
    }
  }

  /** The folder's project was deleted: the coded failure (JSON under `--json`, the error screen otherwise), exit 1. */
  private async endProjectDeleted(err: CapyError, json: boolean): Promise<never> {
    if (json) {
      console.log(JSON.stringify({ ok: false, code: err.code, error: err.message }, null, 2));
      return process.exit(1);
    }
    const { displayErrorAndExit } = await import('../ui/errorScreen');
    return displayErrorAndExit(err);
  }

  /** `--json` in a folder with no keep.lock: the coded failure, exit 1 (as `capy remove --json` does). */
  private endNoKeepFile(): never {
    const err = new CapyError(PROJECT_FILE_COPY.notSetUp('`capy`'), ERROR_CODES.NO_KEEP_FILE); // COPY-FLAG
    console.log(JSON.stringify({ ok: false, code: err.code, error: err.message }, null, 2));
    return process.exit(1);
  }

  /** The project key, or why it could not be had. Never throws. */
  private async resolveEncryptionKey(
    projectState: { userId?: string; organizationId?: string; projectId?: string },
    localMode: boolean,
  ): Promise<{ encryptionKey: string } | { skip: RemoteSkip }> {
    try {
      if (localMode) {
        return { encryptionKey: await resolveLocalProjectKey(projectState.projectId!) };
      }
      if (projectState.userId) {
        this.authService.setSessionUserId(projectState.userId);
      }
      const { resolveProjectKey } = await import('../crypto/keyResolver');
      const authResult = await this.authService.authenticateSilent(projectState.organizationId);
      // The message becomes the skip reason, which the report shows.
      // "auth failed" told the reader nothing about whether to sign in again or
      // check the network.
      if (!authResult.success) {
        throw new CapyError(silentAuthFailureMessage(authResult), ERROR_CODES.AUTH_FAILED, { reason: authResult.error_code });
      }

      const keyOps = {
        coDecrypt: (oid: string, ct: string) => this.serviceClient.coDecrypt(oid, ct).then(r => r.plaintext),
        wrapOuterLayer: (oid: string, pt: string) => this.serviceClient.wrapOuterLayer(oid, pt).then(r => r.ciphertext),
      };
      return {
        encryptionKey: await resolveProjectKey(
          projectState.organizationId!,
          projectState.projectId!,
          authResult.user_id!,
          keyOps,
        ),
      };
    } catch (err: any) {
      if (isProjectDeletedError(err)) throw err;
      // Auth or key resolution failed — compare pinned vs local only
      return { skip: { reason: err?.message || 'auth or key resolution failed', kind: classifyRemoteFailure(err) } };
    }
  }

  /** Hashes of the local .env values; a value this key cannot decrypt is left out. */
  private hashLocalEnv(encryptionKey: string): Record<string, string> {
    const rawLocal = this.fileManager.readEnvFile();
    return Object.fromEntries(
      Object.entries(rawLocal).flatMap(([key, value]) => {
        if (!(value.startsWith('capy:') && encryptionKey)) return [[key, hashValue(value)] as const];
        try {
          return [[key, hashValue(this.fileManager.decryptValue(value, encryptionKey))] as const];
        } catch {
          return [];
        }
      }),
    );
  }

  /** The key (when there is one) and the hashes of the local .env, or the reason the comparison is local-only. */
  private async readLocalState(
    projectState: { userId?: string; organizationId?: string; projectId?: string },
    localMode: boolean,
  ): Promise<{ encryptionKey: string | undefined; localHashes: Record<string, string>; skip: RemoteSkip | undefined }> {
    const keyed = await this.resolveEncryptionKey(projectState, localMode);
    if ('skip' in keyed) return { encryptionKey: undefined, localHashes: {}, skip: keyed.skip };
    try {
      return { encryptionKey: keyed.encryptionKey, localHashes: this.hashLocalEnv(keyed.encryptionKey), skip: undefined };
    } catch (err: any) {
      return {
        encryptionKey: keyed.encryptionKey,
        localHashes: {},
        skip: { reason: err?.message || 'auth or key resolution failed', kind: classifyRemoteFailure(err) },
      };
    }
  }

  /**
   * Hashes of what Capy holds for the branch now, or why there are none to show.
   *
   * Capy's LATEST for the branch, read the way bare `capy` reads it (`readSnapshot`, no pinned keep_hash). Reading at
   * the folder's own pinned state could only ever return what the folder already has, so a push from another folder
   * was invisible. Local-only mode has no Capy: its own copy at the pinned state is all there is.
   */
  private async fetchRemoteHashes(args: {
    keep: KeepFile;
    branch: string;
    pinned: Record<string, string>;
    encryptionKey: string;
    organizationId: string;
    projectId: string;
    localMode: boolean;
  }): Promise<{ remoteHashes: Record<string, string>; complete: boolean; skip: RemoteSkip | undefined }> {
    const { keep, branch, pinned, encryptionKey, organizationId, projectId, localMode } = args;
    try {
      const hasVariables = Object.keys(pinned).length > 0;
      if (!localMode) {
        const latest = await readSnapshot(this.serviceClient, projectId, branch, encryptionKey, this.terse ? TERSE_READ_TIMEOUT_MS : undefined);
        const hashes = verifiedSnapshotHashes(latest, branch);
        return hashes
          ? { remoteHashes: hashes, complete: true, skip: undefined }
          : { remoteHashes: {}, complete: false, skip: { reason: 'Could not verify the latest Keep values', kind: 'no_data' } }; // COPY-FLAG
      }
      if (!hasVariables) return { remoteHashes: {}, complete: false, skip: undefined };
      const remoteHashes = this.localCopyHashes(readSecretsLocal(organizationId, projectId, SyncEngine.computeKeepHash(keep, branch)), encryptionKey);
      if (Object.keys(remoteHashes).length === 0) {
        // Known here, so recorded here. Nothing downstream re-reads the
        // sentence to work out what this line already knew.
        return { remoteHashes: {}, complete: false, skip: { reason: 'no local snapshot', kind: 'no_data' } }; // COPY-FLAG
      }
      return { remoteHashes, complete: false, skip: undefined };
    } catch (err: any) {
      if (isProjectDeletedError(err)) throw err;
      return { remoteHashes: {}, complete: false, skip: { reason: err?.message || 'network error', kind: classifyRemoteFailure(err) } };
    }
  }

  /** Hashes of the values in a local-only copy of the branch; a value this key cannot decrypt is left out. */
  private localCopyHashes(blob: { env_file: string } | null, encryptionKey: string): Record<string, string> {
    if (!blob?.env_file) return {};
    return Object.fromEntries(
      Object.entries(this.fileManager.parseEnvContent(blob.env_file)).flatMap(([key, value]) => {
        try {
          return [[key, hashValue(this.fileManager.decryptValue(value, encryptionKey))] as const];
        } catch {
          return []; // Skip values we can't decrypt
        }
      }),
    );
  }

  private async _execute(opts: { json?: boolean } = {}): Promise<void> {
    const projectState = await this.projectManager.detectProjectState();
    if (!projectState.initialized) {
      if (this.terse) return;
      if (opts.json) return this.endNoKeepFile();
      console.log(PROJECT_FILE_COPY.notSetUp(B('capy')));
      return;
    }

    const keep = this.projectManager.readKeepFile();
    if (!keep) return;

    const branch = this.fileManager.readEnvMeta().branch || projectState.activeBranch;
    if (!branch) {
      // Runs from git hooks — report and bail rather than guessing a branch.
      if (!this.terse) console.log(`No active branch. Run ${B('capy')} to select a branch.`);
      return;
    }
    const branchLabel = branch;

    // Build pinned hashes from keep.lock for active branch
    // A placeholder pins no value, so it is never compared; it is listed on its own.
    const pinned = pinnedHashes(keep, branch);
    const placeholders = placeholdersOnBranch(keep, branch).map((p) => p.name);

    // Build local hashes from .env. Two facts, deliberately separate: the
    // sentence a person reads, and the verdict the report branches on.
    // Deriving the second from the first is what this pair replaces.
    const localMode = isLocalOnly();
    const local = await this.readLocalState(projectState, localMode);
    const { encryptionKey, localHashes } = local;

    // Build remote hashes (fetch from Keep)
    const remote = encryptionKey
      ? await this.fetchRemoteHashes({
          keep,
          branch,
          pinned,
          encryptionKey,
          organizationId: projectState.organizationId!,
          projectId: projectState.projectId!,
          localMode,
        })
      : { remoteHashes: {} as Record<string, string>, complete: false, skip: undefined };
    const { remoteHashes } = remote;
    // The remote step's skip, when it has one, is the later write and wins.
    const skip = remote.skip ?? local.skip;
    const remoteSkipReason = skip?.reason;

    const hasRemote = remote.complete || Object.keys(remoteHashes).length > 0;
    const remoteFailure: RemoteFailure | undefined =
      !hasRemote && remoteSkipReason ? (skip?.kind ?? 'network_error') : undefined;
    const { diffs, showLocal, showRemote } = compareSecrets(pinned, localHashes, remoteHashes, remote.complete);
    const matchesPinned = (hashes: Record<string, string>): boolean =>
      Object.keys(pinned).length === Object.keys(hashes).length &&
      Object.entries(pinned).every(([name, hash]) => hashes[name] === hash);

    // ONE report object, rendered two ways. `--json` prints it, and the TTY
    // draws the same numbers below — so what a person reads and what a script
    // parses cannot describe different states. diffs carry value HASHES only
    // (sha256 prefix), never plaintext.
    const remoteChanges = remoteChangesOf(diffs);
    const totalSecrets = new Set([...Object.keys(pinned), ...Object.keys(localHashes), ...Object.keys(remoteHashes)]).size;
    const report = {
      projectName: keep.project_name,
      branch,
      totalSecrets,
      inSync: diffs.length === 0 && (localMode || remote.complete),
      localMatchesPinned: matchesPinned(localHashes),
      remoteMatchesPinned: remote.complete && matchesPinned(remoteHashes),
      remoteFailure: remoteFailure ?? null,
      // What Capy holds on this branch that keep.lock does not pin (by name). Empty when Capy could not be read.
      remoteHasChanges: remoteChanges.new.length + remoteChanges.changed.length + remoteChanges.removed.length > 0,
      remoteChanges,
      diffs,
      // Names with no value yet (see `capy list`); they are not differences.
      placeholders,
    };

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    if (this.terse) {
      // Terse mode for git hooks
      if (diffs.length === 0) return; // Silent when synced
      const count = diffs.length;
      const word = count === 1 ? 'secret differs' : 'secrets differ';
      console.log(`${B('capy')}: ${count} ${word} from remote. Run ${B('capy')} to sync.`);
      return;
    }

    // Full output
    console.log(`${B('capy')}: ${keep.project_name} (${branchLabel})`);
    console.log('');
    if (placeholders.length > 0) {
      // COPY-FLAG: new user-facing string, minimal/neutral wording.
      console.log(`  No value yet: ${placeholders.join(', ')}. Set one with: ${placeholderSetCommand('NAME')}`);
      console.log('');
    }

    if (diffs.length === 0) {
      const source = remote.complete ? 'Keep' : 'the local baseline';
      console.log(`> Local values match ${source}.`);
      if (!hasRemote) {
        if (remoteSkipReason) {
          console.log(`! Could not reach remote: ${remoteSkipReason}`);
        } else {
          console.log('! Remote is empty.');
          console.log('');
          console.log(`  Run ${B('capy push')} to share these secrets with your team.`);
        }
      } else {
        console.log('> Remote is up to date.');
      }
      const { printExpiryWarnings } = await import('./connectors/shared');
      printExpiryWarnings();
      process.exit(0);
    }

    // Check local vs pinned
    const localMatchesPinned = !showLocal;
    const remoteMatchesPinned = !showRemote;

    if (localMatchesPinned) {
      console.log(`> ${totalSecrets} secret${totalSecrets !== 1 ? 's' : ''} match pinned branch.`);
    } else if (remoteFailure) {
      console.log(`x Out of sync (${diffs.length} difference${diffs.length !== 1 ? 's' : ''})`);
    } else {
      const localDiffs = diffs.filter(d => d.local !== d.pinned);
      console.log(`x Local has changes (${localDiffs.length} difference${localDiffs.length !== 1 ? 's' : ''})`);
    }

    if (!hasRemote) {
      if (remoteSkipReason) {
        console.log(`! Could not reach remote: ${remoteSkipReason}`);
      } else {
        console.log('! Remote is empty.');
      }
    } else if (remoteMatchesPinned) {
      console.log('> Remote is up to date.');
    } else {
      const remoteDiffs = diffs.filter(d => d.remote !== d.pinned);
      console.log(`x Remote has changes (${remoteDiffs.length} difference${remoteDiffs.length !== 1 ? 's' : ''})`);
    }

    console.log('');

    const failureLabel = remoteFailure === 'access_denied' ? '(access denied)'
      : remoteFailure === 'network_error' ? '(network error)'
      : remoteFailure === 'not_signed_in' ? '(not signed in)'
      : remoteFailure === 'no_data' ? '(no data)' : undefined;

    for (const diff of diffs) {
      const { prefix, desc } = describeDiff(diff, failureLabel);
      console.log(`  ${prefix} ${diff.variable.padEnd(20)} ${desc}`);
    }

    console.log('');
    if (remoteFailure === 'access_denied') {
      console.log(`  If you have already been invited, run ${B('capy redeem [invite-code]')} to access these secrets.`);
    } else {
      console.log(`  Run ${B('capy')} to sync these changes.`);
    }

    if (!this.terse) {
      const { printExpiryWarnings } = await import('./connectors/shared');
      printExpiryWarnings();
    }
    process.exit(0);
  }
}

/** The marker and the wording for one diff row. `failureLabel` replaces both when the remote could not be read. */
function describeDiff(diff: DiffResult, failureLabel: string | undefined): { prefix: string; desc: string } {
  if (failureLabel) return { prefix: '?', desc: failureLabel };
  if (diff.type === 'new') {
    if (diff.remote && !diff.pinned) return { prefix: '+', desc: '(new on remote)' };
    if (diff.local && !diff.pinned) return { prefix: '+', desc: '(new locally)' };
    return { prefix: '+', desc: '(new)' };
  }
  if (diff.type === 'deleted') {
    if (!diff.remote && diff.pinned) return { prefix: '-', desc: '(missing from remote)' };
    if (!diff.local && diff.pinned) return { prefix: '-', desc: '(missing locally)' };
    return { prefix: '-', desc: '(missing)' };
  }
  if (diff.local !== diff.pinned && diff.remote === diff.pinned) return { prefix: '~', desc: '(changed locally)' };
  if (diff.remote !== diff.pinned && diff.local === diff.pinned) return { prefix: '~', desc: '(changed on remote)' };
  return { prefix: '~', desc: '(changed)' };
}
