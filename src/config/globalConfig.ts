import { installation } from './installation';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync, rmSync, unlinkSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import type { KeepFile, SyncState } from '../types/index';

// Resolved lazily so `capy-dev` can isolate its state at `~/.capy-dev/` by
// setting CAPY_GLOBAL_DIR_NAME at startup — without this, dev tooling like
// sandbox/*/nuke.sh would clobber the user's prod `~/.capy/` (recovery-equivalent
// state). Reading env on every call also keeps tests overriding HOME safe.
export function getGlobalCapyDir(): string {
  return join(homedir(), installation?.state ?? (process.env.CAPY_GLOBAL_DIR_NAME || '.capy'));
}

export function getAuthSessionPath(userId?: string): string {
  if (userId) {
    return join(getGlobalCapyDir(), 'auth', 'sessions', `${userId}.json`);
  }
  return join(getGlobalCapyDir(), 'auth', 'session.json');
}

/**
 * The one pending `capy pair` grant (agent mode): written by the start run, read by `capy pair --wait`. Removal is
 * decided in `auth/pairing/pendingGrant.ts` (approval seen, expiry, denial, cancel, an expired grant at the start of
 * any other agent-mode run, an unreadable file, replacement by a new start run). Under the global dir, so `capy-dev`
 * and `capy-staging` keep their own.
 */
export function getPairPendingPath(): string {
  return join(getGlobalCapyDir(), 'pair', 'pending.json');
}

export function getOrgKeyPath(orgId: string, userId?: string): string {
  if (userId) {
    return join(getGlobalCapyDir(), 'orgs', orgId, 'users', userId, 'key.enc');
  }
  return join(getGlobalCapyDir(), 'orgs', orgId, 'key.enc');
}

export function getProjectKeyCachePath(orgId: string, projectId: string): string {
  return join(getGlobalCapyDir(), 'orgs', orgId, 'projects', projectId, 'key.cache');
}

// --- K_local (machine-local inner-wrap root) ---
//
// Lives beside key.enc under ~/.capy/orgs/<orgId>/users/<userId>/ — the
// recovery-equivalent area `capy logout` never wipes. Never transmitted.
// Losing it means re-redeeming an invite, same as a lost device.

export function getLocalRootPath(orgId: string, userId?: string): string {
  const base = userId
    ? join(getGlobalCapyDir(), 'orgs', orgId, 'users', userId)
    : join(getGlobalCapyDir(), 'orgs', orgId);
  return join(base, 'local.key');
}

const K_LOCAL_BYTES = 32;

/** Persists K_local (raw 32 bytes, base64) with mode 0600. */
export function saveLocalRoot(orgId: string, kLocal: Buffer, userId?: string): void {
  writeSecureFile(getLocalRootPath(orgId, userId), kLocal.toString('base64'));
}

/**
 * Persists K_local only if no local.key exists yet (O_EXCL). Returns false if
 * the file already exists. This is the arbitration primitive for concurrent
 * first-run migrations: exactly one process wins the create; the loser must
 * re-read and adopt the winner's root, or both could wrap key.enc under
 * different roots and orphan the blob.
 */
export function saveLocalRootExclusive(orgId: string, kLocal: Buffer, userId?: string): boolean {
  const path = getLocalRootPath(orgId, userId);
  ensureDir(join(path, '..'));
  try {
    writeFileSync(path, kLocal.toString('base64'), { mode: 0o600, flag: 'wx' });
    return true;
  } catch (err: any) {
    if (err?.code === 'EEXIST') return false;
    throw err;
  }
}

/**
 * Reads K_local, or null if this machine has never minted one for this
 * org+user. A file that does not decode to exactly 32 bytes (truncated or
 * corrupt write) is treated as absent: deriving from a short buffer would
 * silently wrap M under a weak or constant key.
 */
export function readLocalRoot(orgId: string, userId?: string): Buffer | null {
  const content = readFileOrNull(getLocalRootPath(orgId, userId));
  if (!content) return null;
  const kLocal = Buffer.from(content.trim(), 'base64');
  return kLocal.length === K_LOCAL_BYTES ? kLocal : null;
}

// --- Source Transport (CAP-921) ---
//
// Which Keep Transport this machine's K_local came from. Not secret: a Keep conversation names it so the page unlocks
// the same Transport and can prove it holds the same K_local. A wrong id only makes that proof fail.

export function getSourceTransportPath(orgId: string, userId: string): string {
  return join(getGlobalCapyDir(), 'orgs', orgId, 'users', userId, 'transport.json');
}

const TRANSPORT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function saveSourceTransport(orgId: string, userId: string, transportId: string): void {
  if (!TRANSPORT_UUID.test(transportId)) return;
  writeSecureFile(getSourceTransportPath(orgId, userId), JSON.stringify({ v: 1, org_id: orgId, user_id: userId, transport_id: transportId }, null, 2));
}

/** A K_local installed without a Transport id must not keep an older pairing's id beside it. */
export function clearSourceTransport(orgId: string, userId: string): void {
  try { unlinkSync(getSourceTransportPath(orgId, userId)); } catch { /* not there */ }
}

export function readSourceTransport(orgId: string, userId: string): string | null {
  const content = readFileOrNull(getSourceTransportPath(orgId, userId));
  if (!content) return null;
  try {
    const value = JSON.parse(content) as Record<string, unknown>;
    return value.v === 1 && value.org_id === orgId && value.user_id === userId && typeof value.transport_id === 'string'
      && TRANSPORT_UUID.test(value.transport_id) ? value.transport_id : null;
  } catch { return null; }
}

export function hasLocalRoot(orgId: string, userId?: string): boolean {
  return existsSync(getLocalRootPath(orgId, userId));
}

// --- K_local backend mode marker (read-only legacy detection) ---
//
// The OS-keychain backend was removed, so nothing writes this file anymore
// and 'file' is the only mode capy mints. The read stays because installs
// that opted in via CAPY_LOCAL_KEY_BACKEND=keychain while it existed still
// have the marker on disk and their K_local in the OS keychain; keyResolver
// uses this to fail closed for them instead of silently minting a second
// root. Absence of the file means 'file', so every other install is
// unaffected.

export function getLocalRootModePath(orgId: string, userId?: string): string {
  return getLocalRootPath(orgId, userId) + '.mode';
}

export type LocalRootMode = 'file' | 'keychain';

export function getLocalRootMode(orgId: string, userId?: string): LocalRootMode {
  const content = readFileOrNull(getLocalRootModePath(orgId, userId));
  return content?.trim() === 'keychain' ? 'keychain' : 'file';
}

export function getGlobalConfigPath(): string {
  return join(getGlobalCapyDir(), 'config.json');
}

function ensureDir(dirPath: string): void {
  if (!existsSync(dirPath)) {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
}

function writeSecureFile(filePath: string, content: string): void {
  ensureDir(join(filePath, '..'));
  writeFileSync(filePath, content, { mode: 0o600 });
}

function readFileOrNull(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }
}

export function saveMasterKey(orgId: string, encryptedBlob: string, userId?: string): void {
  const keyPath = getOrgKeyPath(orgId, userId);
  const data = {
    // Format stamp, not a parser input: readMasterKey only consumes
    // encrypted_master_key, and pre-K_local binaries ignore these fields too.
    // Stamping 2.0/local_root lets future versions tell "written by a newer
    // capy" apart from a corrupt or foreign blob when the format moves again.
    version: '2.0',
    org_id: orgId,
    encrypted_master_key: encryptedBlob,
    wrapping_method: 'local_root' as const,
    created_at: new Date().toISOString(),
  };
  writeSecureFile(keyPath, JSON.stringify(data, null, 2));
}

export function readMasterKey(orgId: string, userId?: string): string | null {
  const content = readFileOrNull(getOrgKeyPath(orgId, userId));
  if (!content) return null;
  const data = JSON.parse(content);
  return data.encrypted_master_key;
}

export function hasOrgKey(orgId: string, userId?: string): boolean {
  return existsSync(getOrgKeyPath(orgId, userId));
}

/**
 * Whether both key files of this org+user are on this machine and shaped like what `capy pair` and `capy transport`
 * write: `local.key` decodes to a 32-byte K_local, and `key.enc` is JSON with a non-empty `encrypted_master_key`. A
 * missing, truncated or corrupt file is not usable. This is a shape check only: it cannot tell a stale key from a
 * current one, which needs the service.
 */
export function hasUsableOrgKeys(orgId: string, userId?: string): boolean {
  if (readLocalRoot(orgId, userId) === null) return false;
  const raw = readFileOrNull(getOrgKeyPath(orgId, userId));
  if (raw === null) return false;
  try {
    const data: unknown = JSON.parse(raw);
    if (typeof data !== 'object' || data === null) return false;
    const blob = (data as { readonly encrypted_master_key?: unknown }).encrypted_master_key;
    return typeof blob === 'string' && blob !== '';
  } catch {
    return false;
  }
}

/** The names of the subdirectories of `dir`, or none when it cannot be read. */
function subdirectories(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

/**
 * Whether this machine holds usable keys (see {@link hasUsableOrgKeys}) of any user for `orgId`, or for any org when
 * `orgId` is null. Read before anyone has signed in, so it cannot know whose keys they are: it only tells a machine
 * that was never given keys from one that was.
 */
export function hasAnyUsableOrgKeys(orgId: string | null): boolean {
  const orgsDir = join(getGlobalCapyDir(), 'orgs');
  const orgIds = orgId === null ? subdirectories(orgsDir) : [orgId];
  return orgIds.some((id) => hasUsableOrgKeys(id)
    || subdirectories(join(orgsDir, id, 'users')).some((userId) => hasUsableOrgKeys(id, userId)));
}

/**
 * Reads `key.enc`'s file content verbatim (the JSON `saveMasterKey` wrote,
 * unparsed) — for `capy transport`/`capy pair` (CAP-684), which move the
 * file "as-is" rather than decomposing and re-wrapping it. `readMasterKey`
 * is for callers that want just the `encrypted_master_key` field; this is
 * for callers that want the exact bytes.
 */
export function readOrgKeyFileRaw(orgId: string, userId?: string): string | null {
  return readFileOrNull(getOrgKeyPath(orgId, userId));
}

/** Writes `key.enc`'s content verbatim, mode 0600. Sibling of {@link readOrgKeyFileRaw}. */
export function writeOrgKeyFileRaw(orgId: string, content: string, userId?: string): void {
  writeSecureFile(getOrgKeyPath(orgId, userId), content);
}

export function saveProjectKeyCache(
  orgId: string,
  projectId: string,
  keyHex: string,
): void {
  const cachePath = getProjectKeyCachePath(orgId, projectId);
  writeSecureFile(cachePath, keyHex);
}

export function readProjectKeyCache(
  orgId: string,
  projectId: string,
): string | null {
  return readFileOrNull(getProjectKeyCachePath(orgId, projectId));
}

export function saveAuthSession(token: object, userId?: string): void {
  writeSecureFile(getAuthSessionPath(userId), JSON.stringify(token, null, 2));
}

/**
 * Writes the pending pair grant, mode 0600, replacing any earlier one. The new content is staged in its own fresh file
 * (so no earlier file's mode carries over) and moved over the old one, so a failed write leaves the earlier grant whole,
 * still naming its QR image, instead of deleting it first.
 */
export function savePairPendingRaw(content: string): void {
  const target = getPairPendingPath();
  const staged = `${target}.new`;
  const discardStaged = (): void => {
    try {
      rmSync(staged, { force: true });
    } catch {
      // Best effort: the original failure is the one to report.
    }
  };
  try {
    rmSync(staged, { force: true });
    writeSecureFile(staged, content);
    renameSync(staged, target);
  } catch (error) {
    discardStaged();
    throw error;
  }
}

export function readPairPendingRaw(): string | null {
  return readFileOrNull(getPairPendingPath());
}

export function deletePairPending(): void {
  rmSync(getPairPendingPath(), { force: true });
}

export function readAuthSession(userId?: string): object | null {
  const content = readFileOrNull(getAuthSessionPath(userId));
  if (!content) return null;
  return JSON.parse(content);
}

// --- Local keep cache (~/.capy/keep/{orgId}/{projectId}/{keepHash}) ---
//
// Path is scoped by org+project to mirror the S3 layout and prevent cross-org
// collisions: keep_hash is derived from plaintext variable names + value hashes,
// so two different orgs with overlapping variable sets would otherwise share a
// cache file.

export function getKeepCachePath(orgId: string, projectId: string, keepHash: string): string {
  return join(getGlobalCapyDir(), 'keep', orgId, projectId, keepHash);
}

export function writeKeepCache(orgId: string, projectId: string, keepHash: string, envBlob: string): void {
  try {
    writeSecureFile(getKeepCachePath(orgId, projectId, keepHash), envBlob);
  } catch {
    // Best-effort — silent on error
  }
}

export function readKeepCache(orgId: string, projectId: string, keepHash: string): string | null {
  return readFileOrNull(getKeepCachePath(orgId, projectId, keepHash));
}

// --- Org system store (~/.capy/orgs/<orgId>/system/) ---
//
// CAP-664. Its own internal keep.lock + sync-state, entirely separate from any
// repo's — nothing here is ever written into a repo, and nothing here is ever
// read by `capy run` (see src/system/systemStore.ts). Same 0700/0600 modes as
// every other secret-adjacent path in this file.

export function getSystemStoreDir(orgId: string): string {
  return join(getGlobalCapyDir(), 'orgs', orgId, 'system');
}

export function getSystemKeepPath(orgId: string): string {
  return join(getSystemStoreDir(orgId), 'keep.lock');
}

export function getSystemSyncStatePath(orgId: string): string {
  return join(getSystemStoreDir(orgId), 'sync-state');
}

export function saveSystemKeepFile(orgId: string, keep: KeepFile): void {
  writeSecureFile(getSystemKeepPath(orgId), JSON.stringify(keep, null, 2));
}

export function readSystemKeepFile(orgId: string): KeepFile | null {
  const content = readFileOrNull(getSystemKeepPath(orgId));
  if (!content) return null;
  try {
    return JSON.parse(content) as KeepFile;
  } catch {
    return null;
  }
}

export function saveSystemSyncState(orgId: string, state: SyncState): void {
  writeSecureFile(getSystemSyncStatePath(orgId), JSON.stringify(state, null, 2));
}

export function readSystemSyncState(orgId: string): SyncState | null {
  const content = readFileOrNull(getSystemSyncStatePath(orgId));
  if (!content) return null;
  try {
    return JSON.parse(content) as SyncState;
  } catch {
    return null;
  }
}

// --- Recovery session (~/.capy/recover/) ---

export function getRecoverySessionPath(): string {
  return join(getGlobalCapyDir(), 'recover', 'session.json');
}

export function isRecoveryActive(): boolean {
  return existsSync(getRecoverySessionPath());
}

export function saveRecoverySession(masterKeyHex: string, orgId: string): void {
  const data = {
    master_key: masterKeyHex,
    org_id: orgId,
    created_at: new Date().toISOString(),
  };
  writeSecureFile(getRecoverySessionPath(), JSON.stringify(data, null, 2));
}

export function readRecoverySession(): { master_key: string; org_id: string } | null {
  const content = readFileOrNull(getRecoverySessionPath());
  if (!content) return null;
  try {
    return JSON.parse(content);
  } catch {
    return null;
  }
}

export function deleteRecoverySession(): void {
  const recoverDir = join(getGlobalCapyDir(), 'recover');
  if (existsSync(recoverDir)) {
    rmSync(recoverDir, { recursive: true, force: true });
  }
}

// --- Local-only mode (~/.capy/local/) ---
//
// Fixed identity for local-only mode. There is no identity provider and no
// server user, so org/user are synthetic constants. projectId remains real
// and per-project, so deriveProjectKey(M, projectId, LOCAL_ORG_ID) still
// yields distinct keys per project.
export const LOCAL_ORG_ID = 'local';
export const LOCAL_USER_ID = 'local';

// The passphrase-wrapped master key lives under ~/.capy/local/ — deliberately
// NOT under ~/.capy/orgs/, so `capy logout` (which sweeps org/session state)
// can never delete the only copy of M.
export function getLocalKeyPath(): string {
  return join(getGlobalCapyDir(), 'local', 'key.local');
}

export interface LocalKeyRecord {
  version: string;
  wrapping_method: 'passphrase';
  /** base64 random salt for the passphrase KDF */
  salt: string;
  iterations: number;
  /** base64(iv || ciphertext || authTag) of M */
  encrypted_master_key: string;
  created_at: string;
}

export function saveLocalKeyRecord(record: LocalKeyRecord): void {
  writeSecureFile(getLocalKeyPath(), JSON.stringify(record, null, 2));
}

export function readLocalKeyRecord(): LocalKeyRecord | null {
  const content = readFileOrNull(getLocalKeyPath());
  if (!content) return null;
  try {
    return JSON.parse(content) as LocalKeyRecord;
  } catch {
    return null;
  }
}

export function hasLocalKey(): boolean {
  return existsSync(getLocalKeyPath());
}

// --- Local-only session (~/.capy/local/session.json) ---
//
// After a successful passphrase unlock, the decrypted M is cached here (mode
// 0600) so subsequent commands in the same window don't re-prompt — mirroring
// the recovery-session model. Idle auto-lock: the cached key is treated as
// locked once `now - last_used_at` exceeds the configured timeout.

export function getLocalSessionPath(): string {
  return join(getGlobalCapyDir(), 'local', 'session.json');
}

interface LocalSessionRecord {
  master_key: string;
  last_used_at: string;
}

export function saveLocalSession(masterKeyHex: string): void {
  const data: LocalSessionRecord = {
    master_key: masterKeyHex,
    last_used_at: new Date().toISOString(),
  };
  writeSecureFile(getLocalSessionPath(), JSON.stringify(data, null, 2));
}

function readLocalSessionRecord(): LocalSessionRecord | null {
  const content = readFileOrNull(getLocalSessionPath());
  if (!content) return null;
  try {
    const data = JSON.parse(content);
    if (typeof data?.master_key === 'string') return data as LocalSessionRecord;
    return null;
  } catch {
    return null;
  }
}

export function clearLocalSession(): void {
  try {
    rmSync(getLocalSessionPath(), { force: true });
  } catch {
    // best effort
  }
}

/**
 * Whether an unexpired local session exists. Enforces idle auto-lock lazily:
 * if the session is older than `timeoutMs` of inactivity, it is cleared and
 * treated as locked. No background daemon — checked on every use.
 */
export function isLocalUnlocked(timeoutMs: number): boolean {
  const rec = readLocalSessionRecord();
  if (!rec) return false;
  const last = Date.parse(rec.last_used_at);
  if (Number.isNaN(last)) {
    clearLocalSession();
    return false;
  }
  if (Date.now() - last > timeoutMs) {
    clearLocalSession();
    return false;
  }
  return true;
}

/** Read the cached master key hex, or null if no (unexpired) session. */
export function readLocalSession(timeoutMs: number): string | null {
  if (!isLocalUnlocked(timeoutMs)) return null;
  return readLocalSessionRecord()?.master_key ?? null;
}

/** Refresh the idle clock on an active session (call after each use). */
export function touchLocalSession(): void {
  const rec = readLocalSessionRecord();
  if (!rec) return;
  saveLocalSession(rec.master_key);
}

// --- Force-login marker (~/.capy/auth/.force-login) ---
//
// Written by `capy logout` so the next interactive OAuth flow tells the
// service to ask WorkOS for a fresh login instead of reusing the AuthKit
// SSO cookie. Without this, `logout` followed by `capy` silently re-auths
// the previous user — which is what shared-machine evaluators hit.

export function getForceLoginMarkerPath(): string {
  return join(getGlobalCapyDir(), 'auth', '.force-login');
}

export function setForceLoginMarker(): void {
  writeSecureFile(getForceLoginMarkerPath(), '');
}

export function consumeForceLoginMarker(): boolean {
  const path = getForceLoginMarkerPath();
  if (!existsSync(path)) return false;
  try {
    rmSync(path, { force: true });
  } catch {
    // best effort
  }
  return true;
}

/**
 * Local-only counterpart to fetchSecretsWithCache: reads the encrypted blob
 * from the local keep cache ONLY, returning null on a miss. Never touches the
 * network — used by local-only mode so a cache miss can't fall through to a
 * server fetch.
 */
export function readSecretsLocal(
  orgId: string,
  projectId: string,
  keepHash: string,
): { env_file: string } | null {
  const cached = readKeepCache(orgId, projectId, keepHash);
  return cached !== null ? { env_file: cached } : null;
}

export async function fetchSecretsWithCache(
  serviceClient: { getSecrets(projectId: string, keepHash: string): Promise<{ env_file: string } | null> },
  orgId: string,
  projectId: string,
  keepHash: string,
): Promise<{ env_file: string } | null> {
  const cached = readKeepCache(orgId, projectId, keepHash);
  if (cached !== null) {
    return { env_file: cached };
  }
  const result = await serviceClient.getSecrets(projectId, keepHash);
  if (result?.env_file) {
    writeKeepCache(orgId, projectId, keepHash, result.env_file);
  }
  return result;
}
