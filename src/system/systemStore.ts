/**
 * The org system store (CAP-664).
 *
 * One store per org, holding connector credentials (`_CONNECTOR_<PROVIDER>_
 * <NAME>`) — never repo secrets. See docs/org-system-store.md for the full
 * contract this module implements ("CLI" section) and the security model
 * ("Security model" section).
 *
 * WHAT THIS IS NOT: `ProjectManager` / `FileManager` / `resolveContext`
 * (commands/connectors/shared.ts). Those are all cwd-based and assume a repo
 * keep.lock. This module never reads or writes anything in the current
 * working directory, never calls git, and is never read by `capy run`. Its
 * local state lives entirely under `~/.capy/orgs/<orgId>/system/` (see
 * `src/config/globalConfig.ts`'s "Org system store" section).
 *
 * WHAT THIS REUSES, NOT COPIES: `Encryptor`, `SyncEngine`, the one commit path
 * (`sync/commit.ts`), `resolveProjectKey`,
 * and the existing `ServiceClient` secrets routes (`pushSecrets`,
 * `getDecryptData`) plus `writeKeepCache`. The only new service call is
 * `getOrCreateSystemStore` — the create-or-get endpoint. Everything else goes
 * through the SAME client methods every other project's secrets do; the
 * admin-only restriction is enforced by the server on those same routes, not
 * by anything special about how this module calls them.
 */
import { signInRequired } from '../auth/agentSignIn';
import inquirer from 'inquirer';
import { AuthService } from '../auth/authService';
import { ServiceClient } from '../service/serviceClient';
import { ProjectManager } from '../core/projectManager';
import { resolveOrgContext } from '../core/orgContext';
import { resolveProjectKey } from '../crypto/keyResolver';
import { Encryptor } from '../crypto/encryptor';
import { SyncEngine } from '../sync/syncEngine';
import { adoptedKeepFor, envBlobOf, uploadChangesRereading, type Changes } from '../sync/commit';
import {
  writeKeepCache,
  readSystemKeepFile,
  saveSystemKeepFile,
  readSystemSyncState,
  saveSystemSyncState,
} from '../config/globalConfig';
import {
  CapyError,
  ERROR_CODES,
  KeepFile,
  KeepVariableEntry,
  SyncState,
  setSyncKeepHash,
} from '../types/index';
import { SYSTEM_PROJECT_NAME } from './reservedProjectName';
import { formatKeyHelp, keyHelpForName } from '../deploy/keyHelp';

export { SYSTEM_PROJECT_NAME } from './reservedProjectName';

/** Every entry on the system store lives on this fixed branch. */
export const SYSTEM_STORE_BRANCH = 'system';

/**
 * `_CONNECTOR_<PROVIDER>_<NAME>` (inbound — `capy connect`) or
 * `_TARGET_<PROVIDER>_<NAME>` (outbound — `capy deploy`, CAP-679 follow-up)
 * — see docs/org-system-store.md "Naming". Same store, same validation, two
 * directions: a name is never ambiguous about which one it is.
 */
const CONNECTOR_NAME_RE = /^_(?:CONNECTOR|TARGET)_[A-Z0-9]+_[A-Z0-9_]+$/;

/** COPY-FLAG: minimal neutral wording. */
const BAD_NAME_MESSAGE = (name: string) =>
  `"${name}" is not a valid system store name. Names must match _CONNECTOR_<PROVIDER>_<NAME> or _TARGET_<PROVIDER>_<NAME>.`;

/** COPY-FLAG: minimal neutral wording. */
const ADMIN_ONLY_MESSAGE = 'This org\'s system store is only available to owners and admins.';

/**
 * Throws `SYSTEM_STORE_BAD_NAME` when `name` doesn't match
 * `^_(CONNECTOR|TARGET)_[A-Z0-9]+_[A-Z0-9_]+$`. Callers must call this
 * BEFORE any network call — see docs/org-system-store.md Proof 3. Name kept
 * as `assertValidConnectorName` (not renamed) even though it now also
 * accepts `_TARGET_` names — every existing call site already imports it
 * under this name, and the check itself is identical either way: "is this a
 * well-formed system store name".
 */
export function assertValidConnectorName(name: string): void {
  if (!CONNECTOR_NAME_RE.test(name)) {
    throw new CapyError(BAD_NAME_MESSAGE(name), ERROR_CODES.SYSTEM_STORE_BAD_NAME, { name });
  }
}

// ── One-level references (CAP-679 follow-up) ────────────────────────────────
//
// A `_TARGET_*` entry can point at a `_CONNECTOR_*` entry (or vice versa)
// instead of holding its own copy of the secret — "use the key I already
// have" rather than typing/pasting it twice. Stored as a plain marker STRING
// in the same encrypted slot every other value uses (so `capy system list`
// can recognize one without decrypting anything extra), resolved to the
// referenced name's own value on every read. One level only: a reference
// whose target is ITSELF a reference is a coded refusal, never followed —
// see `resolveStoredValue`.

const REFERENCE_PREFIX = 'capy-ref:1:';

function isReferenceValue(raw: string): boolean {
  return raw.startsWith(REFERENCE_PREFIX);
}

function referenceTargetName(raw: string): string {
  return raw.slice(REFERENCE_PREFIX.length);
}

function makeReferenceValue(targetName: string): string {
  return `${REFERENCE_PREFIX}${targetName}`;
}

export interface OpenSystemStoreOptions {
  /** Explicit org id (e.g. `--org`). Falls back to the cwd's keep.lock org, then an interactive/resolved pick. */
  orgId?: string;
  apiUrl?: string;
  devMode?: boolean;
}

export interface SystemStoreEntry {
  name: string;
  /** ISO8601 UTC, server-assigned. Absent when this entry has never round-tripped through a push response. */
  changed_at?: string;
  /**
   * Present when this entry is a REFERENCE (CAP-679 follow-up) rather than
   * its own value — the name it points at. Safe to show even in `--json`
   * output: it's a NAME, never a secret. Absent for an ordinary entry.
   */
  referencesName?: string;
}

export interface SystemStoreHandle {
  readonly orgId: string;
  readonly userId: string;
  /** Names + `changed_at` only — values are never listed. */
  listNames(): SystemStoreEntry[];
  /** Decrypts in memory. `null` when `name` has no entry. */
  get(name: string): string | null;
  set(name: string, value: string): Promise<void>;
  remove(name: string): Promise<void>;
}

/** Immutable snapshot resolved once at open time; every operation below is a pure function of one of these. */
interface SystemStoreContext {
  orgId: string;
  userId: string;
  projectId: string;
  branch: string;
  projectKey: string;
  serviceClient: ServiceClient;
  keep: KeepFile;
  plaintextEnv: Readonly<Record<string, string>>;
}

/** A 403 whose body carries `SYSTEM_STORE_ADMIN_ONLY` becomes a typed error with that same top-level code. */
function isSystemStoreAdminOnly(err: unknown): boolean {
  return (
    err instanceof CapyError &&
    err.code === ERROR_CODES.PERMISSION_DENIED &&
    err.details?.code === 'SYSTEM_STORE_ADMIN_ONLY'
  );
}

async function withAdminOnlyTranslation<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (isSystemStoreAdminOnly(err)) {
      throw new CapyError(ADMIN_ONLY_MESSAGE, ERROR_CODES.SYSTEM_STORE_ADMIN_ONLY, (err as CapyError).details);
    }
    throw err;
  }
}

/** Blank keep.lock for a system store that has never been pushed to. */
function blankSystemKeep(orgId: string, projectId: string): KeepFile {
  return {
    version: '3.0',
    org_id: orgId,
    project_id: projectId,
    project_name: SYSTEM_PROJECT_NAME,
    variables: {},
  };
}

/** `KEY=capy:{resourceId}:{cipher}` lines, one per var — the exact shape this module writes and reads back. */
function parseEnvBlob(blob: string): Record<string, string> {
  const entries = blob
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      const eq = line.indexOf('=');
      return eq === -1 ? null : ([line.slice(0, eq), line.slice(eq + 1)] as const);
    })
    .filter((pair): pair is readonly [string, string] => pair !== null);
  return Object.fromEntries(entries);
}

/** Decrypts a `capy:{resourceId}:{cipher}` value written by this module (never snippet-wrapped — see module header). */
function decryptStoredValue(raw: string, projectKey: string): string | null {
  if (raw === 'capy:deleted') return null;
  if (!raw.startsWith('capy:')) return null;
  const parts = raw.split(':');
  if (parts.length < 3) return null;
  const cipher = parts.slice(2).join(':');
  return Encryptor.decrypt(cipher, projectKey);
}

/**
 * Commit `changes` to the system store's `ctx.branch` through the shared upload (sync/commit.ts) and
 * self-heal the local cache. Only the changed names move: another admin's entries are never re-sent from
 * this (possibly older) snapshot, and the upload names the keep it was built from (`base_keep_hash`), read
 * again once if another admin saved in between.
 */
async function commitSystemStore(ctx: SystemStoreContext, changes: Changes): Promise<void> {
  const startKeep = readSystemKeepFile(ctx.orgId) ?? ctx.keep;
  const committed = await withAdminOnlyTranslation(() =>
    uploadChangesRereading({
      client: ctx.serviceClient,
      projectId: ctx.projectId,
      branch: ctx.branch,
      projectKey: ctx.projectKey,
      startKeep,
      changes,
    }),
  );

  const adopted = adoptedKeepFor(startKeep, committed, ctx.branch);
  writeKeepCache(ctx.orgId, ctx.projectId, committed.result?.keep_hash ?? SyncEngine.computeKeepHash(committed.keep, ctx.branch), envBlobOf(committed.lines));
  saveSystemKeepFile(ctx.orgId, adopted);

  const existingSyncState = readSystemSyncState(ctx.orgId);
  const nextSyncState: SyncState = {
    ...(existingSyncState ?? { last_sync: '', synced_variables: [] }),
    last_sync: new Date().toISOString(),
    synced_variables: Object.keys(committed.env),
    user_id: ctx.userId,
    keep_hash: setSyncKeepHash(existingSyncState, ctx.branch, SyncEngine.computeKeepHash(adopted, ctx.branch)),
  };
  saveSystemSyncState(ctx.orgId, nextSyncState);
}

const setting = (name: string, value: string): Changes => ({ set: { [name]: value }, remove: [] });

/** Silent-then-interactive auth, pinned to `orgId`. Throws `AUTH_FAILED` rather than exiting — this is a library, not a command. */
async function authenticateOrThrow(authService: AuthService, orgId: string): Promise<string> {
  const silent = await authService.authenticateSilent(orgId);
  const result = silent.success ? silent : await authService.authenticate(orgId);
  if (!result.success || !result.user_id) {
    throw signInRequired(result.error || 'Authentication failed.', { orgId, reason: result.error_code });
  }
  return result.user_id;
}

/** `opts.orgId`, else the cwd's keep.lock org (read-only — never falls through to writing anything there), else `null`. */
async function resolveHintedOrgId(explicitOrgId: string | undefined): Promise<{ orgId: string | null; userIdHint?: string }> {
  if (explicitOrgId) return { orgId: explicitOrgId };
  const pm = new ProjectManager();
  const projectState = await pm.detectProjectState();
  return { orgId: projectState.organizationId ?? null, userIdHint: projectState.userId };
}

/**
 * Resolves org + auth + the system project + the project key, and pulls the
 * latest ciphertext for `SYSTEM_STORE_BRANCH` — everything every operation
 * below needs, gathered exactly once. A 403 anywhere in here (create-or-get,
 * or the secrets read) means the caller isn't an org owner/admin, and comes
 * back as a typed `SYSTEM_STORE_ADMIN_ONLY` error.
 */
async function openSystemStoreContext(opts: OpenSystemStoreOptions): Promise<SystemStoreContext> {
  const devMode = opts.devMode ?? false;
  const { orgId: hinted, userIdHint } = await resolveHintedOrgId(opts.orgId);

  const { orgId, userId, serviceClient } = hinted
    ? await (async () => {
        const authService = new AuthService(opts.apiUrl, devMode, userIdHint);
        const serviceClient = new ServiceClient(opts.apiUrl, devMode);
        serviceClient.setTokenProvider((rejected, refusal) => authService.getValidToken(rejected, refusal));
        const userId = await authenticateOrThrow(authService, hinted);
        return { orgId: hinted, userId, serviceClient };
      })()
    : await (async () => {
        const ctx = await resolveOrgContext(opts.apiUrl, devMode);
        return { orgId: ctx.orgId, userId: ctx.userId, serviceClient: ctx.serviceClient };
      })();

  const keyServiceOps = {
    coDecrypt: (oid: string, ct: string) => serviceClient.coDecrypt(oid, ct).then((r) => r.plaintext),
    wrapOuterLayer: (oid: string, pt: string) => serviceClient.wrapOuterLayer(oid, pt).then((r) => r.ciphertext),
  };

  const { project_id: projectId, branch } = await withAdminOnlyTranslation(() =>
    serviceClient.getOrCreateSystemStore(orgId),
  );

  const projectKey = await resolveProjectKey(orgId, projectId, userId, keyServiceOps);

  const decryptData = await withAdminOnlyTranslation(() =>
    serviceClient.getDecryptData(projectId, branch || SYSTEM_STORE_BRANCH, undefined, true),
  );

  const localKeep = readSystemKeepFile(orgId);
  const keep = SyncEngine.adoptServerKeep(
    decryptData.keep_file,
    localKeep ?? blankSystemKeep(orgId, projectId),
    branch || SYSTEM_STORE_BRANCH,
  );
  // Self-heal the local cache on every open, same as a normal checkout/sync.
  saveSystemKeepFile(orgId, keep);

  const rawEntries = Object.entries(parseEnvBlob(decryptData.env_content || ''));
  const decryptedEntries = rawEntries
    .map(([k, v]): [string, string | null] => [k, decryptStoredValue(v, projectKey)])
    .filter((pair): pair is [string, string] => pair[1] !== null);
  const plaintextEnv = Object.fromEntries(decryptedEntries);

  return {
    orgId,
    userId,
    projectId,
    branch: branch || SYSTEM_STORE_BRANCH,
    projectKey,
    serviceClient,
    keep,
    plaintextEnv,
  };
}

function listNamesFrom(ctx: SystemStoreContext): SystemStoreEntry[] {
  const unsorted = Object.entries(ctx.keep.variables)
    .map(([name, entries]) => ({ name, entry: entries.find((e) => e.branch === ctx.branch) }))
    .filter((x): x is { name: string; entry: KeepVariableEntry } => x.entry !== undefined)
    .map(({ name, entry }) => {
      const raw = ctx.plaintextEnv[name];
      const referencesName = raw !== undefined && isReferenceValue(raw) ? referenceTargetName(raw) : undefined;
      return { name, changed_at: entry.changed_at, ...(referencesName ? { referencesName } : {}) };
    });
  // `.toSorted()` needs ES2023, which this package's tsconfig `lib` doesn't
  // include — sort a fresh copy instead of mutating `unsorted` in place.
  return Array.from(unsorted).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Resolves `name`'s stored value, following ONE reference hop if the raw
 * value is one (see the "One-level references" section above) — never a
 * second hop. `null` when `name` itself has no entry at all (a normal "not
 * set", not an error). Throws a coded `CapyError` when `name` IS a
 * reference but can't be resolved: `SYSTEM_STORE_REFERENCE_MISSING` when the
 * referenced name has no entry, `SYSTEM_STORE_REFERENCE_CHAIN` when the
 * referenced name is ITSELF a reference (chains are refused, never followed).
 */
function resolveStoredValue(ctx: SystemStoreContext, name: string): string | null {
  const raw = ctx.plaintextEnv[name];
  if (raw === undefined) return null;
  if (!isReferenceValue(raw)) return raw;
  const targetName = referenceTargetName(raw);
  const targetRaw = ctx.plaintextEnv[targetName];
  if (targetRaw === undefined) {
    throw new CapyError(
      // COPY-FLAG: minimal neutral wording.
      `"${name}" references "${targetName}", which has no entry in this org's system store.`,
      ERROR_CODES.SYSTEM_STORE_REFERENCE_MISSING,
      { name, targetName },
    );
  }
  if (isReferenceValue(targetRaw)) {
    throw new CapyError(
      // COPY-FLAG: minimal neutral wording.
      `"${name}" references "${targetName}", which is itself a reference — references cannot chain.`,
      ERROR_CODES.SYSTEM_STORE_REFERENCE_CHAIN,
      { name, targetName },
    );
  }
  return targetRaw;
}

function getFrom(ctx: SystemStoreContext, name: string): string | null {
  assertValidConnectorName(name);
  return resolveStoredValue(ctx, name);
}

/** Resolves org + auth, opens/creates the org's system store, and pulls its current entries. */
export async function openSystemStore(opts: OpenSystemStoreOptions = {}): Promise<SystemStoreHandle> {
  const ctx = await openSystemStoreContext(opts);
  return {
    orgId: ctx.orgId,
    userId: ctx.userId,
    listNames: () => listNamesFrom(ctx),
    get: (name: string) => getFrom(ctx, name),
    set: async (name: string, value: string) => {
      assertValidConnectorName(name);
      await commitSystemStore(ctx, setting(name, value));
    },
    remove: async (name: string) => {
      assertValidConnectorName(name);
      await commitSystemStore(ctx, { set: {}, remove: [name] });
    },
  };
}

export interface GetConnectorSecretOptions {
  orgId?: string;
  apiUrl?: string;
  devMode?: boolean;
  /** No terminal → never prompts; a missing entry resolves to `null`. */
  interactive: boolean;
  /** Where the caller's service lives (Dokploy's dashboard URL), so the key help can link to the page that makes the key. */
  helpBaseUrl?: string;
  /** The slug of the Vercel team that owns the project, when known, so the token instructions can name it. */
  helpTeam?: string;
}

/** Before a hidden key prompt: where to get that key, for the four known key names ("paste it here" — the prompt is right below). Stderr, so it never mixes with machine output. */
function printKeyHelpBeforePrompt(name: string, helpBaseUrl: string | undefined, helpTeam: string | undefined): void {
  const help = keyHelpForName(name, { baseUrl: helpBaseUrl, team: helpTeam, mode: 'paste' });
  if (help) console.error(formatKeyHelp(help));
}

/**
 * The hidden prompt for one secret, then the save, then one line saying it was
 * saved (the name only, never the value). The line goes to stderr with the key
 * help, so it never mixes with machine output. An empty answer saves nothing.
 */
async function promptAndSaveSecret(
  ctx: SystemStoreContext,
  name: string,
  help: { baseUrl: string | undefined; team: string | undefined },
): Promise<string | null> {
  printKeyHelpBeforePrompt(name, help.baseUrl, help.team);

  const { value } = await inquirer.prompt([
    {
      type: 'password',
      name: 'value',
      message: `Enter a value for ${name}:`, // COPY-FLAG
      mask: '*',
    },
  ]);
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) return null;

  await commitSystemStore(ctx, setting(name, trimmed));
  process.stderr.write(`Saved ${name} in the org system store.\n`); // COPY-FLAG
  return trimmed;
}

/**
 * Asks for a NEW value of a connector's secret (hidden input) and saves it
 * over the stored one, through the same save path as the first-use prompt.
 * Opening the store requires org owner/admin: anyone else gets the store's own
 * coded refusal. Returns `null` when nothing was entered (nothing is saved).
 */
export async function replaceConnectorSecret(name: string, opts: GetConnectorSecretOptions): Promise<string | null> {
  assertValidConnectorName(name);
  const ctx = await openSystemStoreContext(opts);
  return promptAndSaveSecret(ctx, name, { baseUrl: opts.helpBaseUrl, team: opts.helpTeam });
}

/**
 * Returns a connector's secret, prompting to collect and save it when it's
 * missing and the caller can ask a human.
 *
 * Opening the store already requires org owner/admin (the server enforces
 * this on every call inside `openSystemStoreContext`), so reaching the
 * "missing" check below means the caller already has that access — there is
 * no separate admin check to make here.
 */
export async function getConnectorSecret(name: string, opts: GetConnectorSecretOptions): Promise<string | null> {
  assertValidConnectorName(name);
  const ctx = await openSystemStoreContext(opts);

  const existing = getFrom(ctx, name);
  if (existing !== null) return existing;
  if (!opts.interactive) return null;

  return promptAndSaveSecret(ctx, name, { baseUrl: opts.helpBaseUrl, team: opts.helpTeam });
}

/**
 * Where a key is about to be sent, checked against the address saved beside it. A repository file can name any
 * server, so without this whoever can edit that file could have the organization's key sent to their own.
 */
export interface KeyAddress {
  /** The entry that holds the saved address. */
  readonly name: string;
  readonly value: string;
  /** A person just approved this exact address, so it may be used before one is saved. It never overrides a saved one. */
  readonly approved?: boolean;
}

const sameAddress = (a: string, b: string): boolean => {
  const plain = (x: string): string => new URL(x.trim()).href.replace(/\/+$/, '');
  return URL.canParse(a.trim()) && URL.canParse(b.trim()) && plain(a) === plain(b);
};

/** Returns only when the key may go to `address`. Asks once, and saves the answer, when no address is saved yet. */
async function requireKeyAddress(ctx: SystemStoreContext, keyName: string, address: KeyAddress, interactive: boolean): Promise<void> {
  const saved = getFrom(ctx, address.name);
  if (saved !== null) {
    if (sameAddress(saved, address.value)) return;
    throw new CapyError(
      // COPY-FLAG: minimal neutral wording.
      `The address isn't the one saved with "${keyName}".`,
      ERROR_CODES.SYSTEM_STORE_ADDRESS_DIFFERS,
      { name: address.name },
    );
  }
  if (address.approved) return;
  const { proceed } = interactive
    ? await inquirer.prompt([
        {
          type: 'confirm',
          name: 'proceed',
          // COPY-FLAG: minimal neutral wording.
          message: `Send ${keyName} to ${address.value}? Capy saves this address and won't send the key anywhere else.`,
          default: false,
        },
      ])
    : { proceed: false };
  if (proceed !== true) {
    throw new CapyError(
      // COPY-FLAG: minimal neutral wording.
      `No address is saved with "${keyName}".`,
      ERROR_CODES.SYSTEM_STORE_ADDRESS_MISSING,
      { name: address.name },
    );
  }
  await commitSystemStore(ctx, setting(address.name, address.value));
}

/** Returns only when a key that isn't in the store may go to `address`. Asks and refuses the same way as for a saved key. */
export async function checkKeyAddress(
  keyName: string,
  address: KeyAddress,
  opts: Pick<GetDirectionalSecretOptions, 'orgId' | 'devMode' | 'interactive'>,
): Promise<void> {
  await requireKeyAddress(await openSystemStoreContext(opts), keyName, address, opts.interactive);
}

export interface GetDirectionalSecretOptions {
  orgId?: string;
  apiUrl?: string;
  devMode?: boolean;
  /** No terminal → never prompts; refuses instead when `fallbackName` has a value to offer (see below). */
  interactive: boolean;
  /** Where the caller's service lives (Dokploy's dashboard URL), so the key help can link to the page that makes the key. */
  helpBaseUrl?: string;
  /** The slug of the Vercel team that owns the project, when known, so the token instructions can name it. */
  helpTeam?: string;
  /**
   * Code to refuse with when `primaryName` is missing, `fallbackName` DOES
   * have a value, and there is no terminal to ask which one the caller
   * wants — e.g. `DOKPLOY_TARGET_KEY_MISSING` / `DOKPLOY_CONNECTOR_KEY_MISSING`.
   */
  missingWithFallbackCode: string;
  /** Where the key will be sent. Absent: the person gave the address themselves, or the provider has only one. */
  address?: KeyAddress;
  /** The person named one of `otherKeys`, so neither name is looked at. */
  onlyOtherKeys?: boolean;
  /** Keys kept under other names, for when neither name has one. Null when there are none. The address is settled before it picks one. */
  otherKeys?: (store: Pick<SystemStoreHandle, 'listNames' | 'get'>) => Promise<(() => Promise<string>) | null>;
}

/**
 * Resolves `primaryName`, with one-directional "borrow" support from
 * `fallbackName` when `primaryName` has no entry of its own yet (CAP-679
 * follow-up — `_TARGET_DOKPLOY_API_KEY` borrowing from
 * `_CONNECTOR_DOKPLOY_API_KEY`, or the reverse for `capy connect dokploy`):
 *
 *   1. `primaryName` already has an entry (a real value, or a reference this
 *      resolves transparently) → use it, no prompt.
 *   2. `primaryName` is missing, `fallbackName` also has no entry → same
 *      "missing, prompt for a brand-new one if interactive" behavior as
 *      `getConnectorSecret` — this org has configured NEITHER direction yet.
 *   3. `primaryName` is missing, `fallbackName` DOES have an entry:
 *      - interactive: asks "use the stored `fallbackName` / add a new
 *        `primaryName`". "Use stored" saves a REFERENCE (`primaryName` →
 *        `fallbackName`, one level, resolved on read) and returns the
 *        fallback's value; "add new" prompts for and saves a fresh
 *        `primaryName` value, same as case 2.
 *      - non-interactive: refuses with `opts.missingWithFallbackCode` — never
 *        silently falls back to using `fallbackName`'s value un-referenced,
 *        and never silently mints a new value either, since either would be
 *        guessing which the caller wanted.
 *
 * Backward compatible by construction: an org that has only ever set
 * `fallbackName` (the pre-CAP-679-follow-up world) lands in case 3 the first
 * time the OTHER direction is needed — it is asked (interactive) or refused
 * with a code that names both avenues (non-interactive), never silently
 * broken.
 */
export async function getDirectionalConnectorSecret(
  primaryName: string,
  fallbackName: string,
  opts: GetDirectionalSecretOptions,
): Promise<string | null> {
  assertValidConnectorName(primaryName);
  assertValidConnectorName(fallbackName);
  const ctx = await openSystemStoreContext(opts);
  const neither = [primaryName, fallbackName].every((name) => !Object.hasOwn(ctx.plaintextEnv, name));
  const pickOther = opts.onlyOtherKeys || neither ? await opts.otherKeys?.({ listNames: () => listNamesFrom(ctx), get: (name) => getFrom(ctx, name) }) : null;
  if (pickOther) {
    if (opts.address) await requireKeyAddress(ctx, primaryName, opts.address, opts.interactive);
    return pickOther();
  }
  const value = await directionalSecretFrom(ctx, primaryName, fallbackName, opts);
  if (value !== null && opts.address) await requireKeyAddress(ctx, primaryName, opts.address, opts.interactive);
  return value;
}

async function directionalSecretFrom(
  ctx: SystemStoreContext,
  primaryName: string,
  fallbackName: string,
  opts: GetDirectionalSecretOptions,
): Promise<string | null> {
  const existing = getFrom(ctx, primaryName);
  if (existing !== null) return existing;

  const fallbackExists = Object.prototype.hasOwnProperty.call(ctx.plaintextEnv, fallbackName);

  if (!opts.interactive) {
    if (fallbackExists) {
      throw new CapyError(
        // COPY-FLAG: minimal neutral wording.
        `"${primaryName}" is not set, but "${fallbackName}" already holds a key.`,
        opts.missingWithFallbackCode,
        { primaryName, fallbackName },
      );
    }
    return null;
  }

  if (fallbackExists) {
    const { choice } = await inquirer.prompt([
      {
        type: 'list',
        name: 'choice',
        // COPY-FLAG: minimal neutral wording.
        message: `${primaryName} is not set. ${fallbackName} already holds a key — use it, or add a new one?`,
        choices: [
          { name: `Use the stored ${fallbackName}`, value: 'use' },
          { name: 'Add a new key', value: 'new' },
        ],
        default: 'use',
      },
    ]);
    if (choice === 'use') {
      const fallbackValue = getFrom(ctx, fallbackName);
      if (fallbackValue === null) {
        // Vanished between the existence check above and here (e.g. removed
        // concurrently) — refuse rather than silently falling through to a
        // fresh-value prompt the person didn't ask for.
        throw new CapyError(
          // COPY-FLAG: minimal neutral wording.
          `"${fallbackName}" has no value to reuse.`,
          ERROR_CODES.SYSTEM_STORE_REFERENCE_MISSING,
          { primaryName, fallbackName },
        );
      }
      await commitSystemStore(ctx, setting(primaryName, makeReferenceValue(fallbackName)));
      return fallbackValue;
    }
    // else "add new" — fall through to the same prompt case 2 uses.
  }

  return promptAndSaveSecret(ctx, primaryName, { baseUrl: opts.helpBaseUrl, team: opts.helpTeam });
}
