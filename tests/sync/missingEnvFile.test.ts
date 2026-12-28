/**
 * A Capy folder with no `.env` FILE (capy-cli, bare `capy` and every command that runs it first).
 *
 * The rule these tests pin:
 *   - Off a terminal (`--json`, `--non-tty`, an agent), a missing `.env` is "no local copy": the whole file is retrieved in
 *     one run from the latest complete Keep snapshot. Nothing is read as deleted, nothing is sent to Capy,
 *     and no `--resolve` is needed. If the latest snapshot cannot be verified, no file is written
 *     and the run ends with a code.
 *   - At a terminal NOTHING changed: the same menu, byte for byte (the tests tagged [terminal] pin it).
 *   - A file that EXISTS keeps its behaviour, even when it is empty or lost lines (the tests tagged [present] pin it): the
 *     file's existence is the signal, never its text.
 *
 * The real commands (`capy push`, bare `capy`, `capy remove`, `capy checkout`), the real gate and the real sync run over a
 * real folder on disk and an in-memory Capy server (tests/helpers/fakeCapyServer.ts). Only the network edge is replaced
 * (auth, service client, key): no real service, no network, no credentials. The server's write calls are counted
 * (`pushSecrets`), so "nothing was sent" is asserted on the calls and on the server's whole state, not on what was printed.
 *
 * `mock.module()` is process-wide: this file runs on its own: `bun test tests/sync/missingEnvFile.test.ts`.
 */
import { describe, test, expect, beforeAll, afterAll, afterEach, mock, spyOn } from 'bun:test';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { getGlobalCapyDir } from '../../src/config/globalConfig';
import { FIXED_PROJECT_KEY } from '../helpers/deployServer';
import { fakeCapyServer, seedServer, serverValues } from '../helpers/fakeCapyServer';
import { makeFolder, removeFolder, type Folder } from '../helpers/folderWorld';
import { removeAndSync, type ResolvedContext } from '../../src/commands/connectors/shared';
import { ensureInSync, gateFirst, syncFolder } from '../../src/sync/gate';
import { Encryptor } from '../../src/crypto/encryptor';
import { deriveResourceId } from '../../src/crypto/resourceId';
import { SyncEngine } from '../../src/sync/syncEngine';
import { CapyError, ERROR_CODES, getSyncKeepHash, setSyncKeepHash, type KeepFile } from '../../src/types/index';

const KEY = FIXED_PROJECT_KEY;
const OTHER_KEY = 'a-different-project-key-this-profile-does-not-hold';
const DEV = 'development';
const STAGING = 'staging';
const VALUES = { A: 'a-1', B: 'b-1', C: 'c-1' } as const;
const STAGING_VALUES = { A: 'a-stg', S: 's-stg' } as const;

const serverOf = mock((): ReturnType<typeof fakeCapyServer> | undefined => undefined);
const asked = mock((_questions: unknown) => undefined);
const answer = mock((): { action: string } => ({ action: 'skip' }));
const pickBranch = mock((): string => DEV);
/** true: Capy no longer has the snapshot a keep.lock pin names (the pinned blob cannot be fetched). */
const blobGone = mock((): boolean => false);
/** true: fetching the pinned snapshot fails (the service cannot be reached). */
const blobFails = mock((): boolean => false);
const liveFails = mock((): boolean => false);
/** Branches registered on Capy that hold no variable yet (so no keep.lock entry names them). */
const emptyBranches = mock((): readonly string[] => []);
/** The branch Capy answers 403 for when its snapshot is read (a protected branch this member cannot read). */
const forbiddenBranch = mock((): string | undefined => undefined);

/** The branches the fake server knows (the names in its keep, and the registered empty ones). */
const branchesOnServer = (): readonly string[] => {
  const keep = serverOf()?.state().keep;
  return [...new Set([...Object.values(keep?.variables ?? {}).flatMap((entries) => entries.map((e) => e.branch)), ...emptyBranches()])];
};

mock.module('../../src/auth/authService', () => ({
  AuthService: class {
    setSessionUserId() {}
    async authenticateSilent() {
      return { success: true, user_id: 'user-b', organization_id: 'org', user_email: 'b@example.test', _auth_method: 'cached' };
    }
    async authenticate() {
      return { success: true, user_id: 'user-b', organization_id: 'org' };
    }
    getLastRefreshFailure() {
      return null;
    }
    getToken() {
      return { access_token: 't', refresh_token: 'r', expires_at: Date.now() + 3_600_000 };
    }
    async getValidToken() {
      return 't';
    }
  },
  silentAuthFailureMessage: () => 'no session',
}));
mock.module('../../src/service/serviceClient', () => ({
  ServiceClient: class {
    setTokenProvider() {}
    getDecryptData(...args: unknown[]) {
      if (liveFails()) throw new CapyError('unreachable', ERROR_CODES.NETWORK_ERROR);
      if (args[1] === forbiddenBranch()) throw new CapyError('no access', ERROR_CODES.PERMISSION_DENIED, { status: 403 });
      return serverOf()!.getDecryptData(...(args as [string, string]));
    }
    pushSecrets(...args: unknown[]) {
      return serverOf()!.pushSecrets(...(args as Parameters<ReturnType<typeof fakeCapyServer>['pushSecrets']>));
    }
    /** The pinned snapshot, by keep hash (what "Retrieve all pinned values" reads). */
    async getSecrets(_projectId: string, keepHash: string) {
      if (blobFails()) throw new CapyError('unreachable', ERROR_CODES.NETWORK_ERROR);
      const blob = serverOf()!.state().blobs[keepHash];
      return blob === undefined || blobGone() ? null : { env_file: blob };
    }
    async listBranches() {
      return branchesOnServer().map((name) => ({ name, is_protected: false }));
    }
    async coDecrypt() {
      return { plaintext: '' };
    }
    async wrapOuterLayer() {
      return { ciphertext: '' };
    }
  },
}));
mock.module('../../src/crypto/keyResolver', () => ({
  resolveProjectKey: async () => KEY,
  hasOrgKey: () => true,
}));
mock.module('inquirer', () => ({
  default: {
    prompt: async (questions: unknown) => {
      asked(questions);
      const question = (Array.isArray(questions) ? questions[0] : questions) as { name?: string };
      return question.name === 'selected' ? { selected: pickBranch() } : answer();
    },
  },
}));

import { CapyCommand } from '../../src/commands/capyCommand';
import { CheckoutCommand } from '../../src/commands/checkoutCommand';
import { PushCommand } from '../../src/commands/pushCommand';
import { RemoveCommand } from '../../src/commands/removeCommand';
import { StatusCommand } from '../../src/commands/statusCommand';
import { pinnedHashes } from '../../src/sync/commit';
import { hashValue } from '../../src/sync/compareSecrets';

const globalDirName = `.capy-test-missing-env-${process.pid}`;
const savedGlobalDirName = process.env.CAPY_GLOBAL_DIR_NAME;
const ORIGINAL_CWD = process.cwd();
// What tests/run-tests.sh sets for every test: no commit made in this repo, no browser, no repo link reported.
const NO_SIDE_EFFECTS = { CAPY_NO_AUTOCOMMIT: '1', CAPY_WEB_NO_OPEN: '1', CAPY_NO_REPO_LINK: '1' } as const;
const savedSideEffects = Object.fromEntries(Object.keys(NO_SIDE_EFFECTS).map((k) => [k, process.env[k]]));
beforeAll(() => {
  process.env.CAPY_GLOBAL_DIR_NAME = globalDirName;
  Object.assign(process.env, NO_SIDE_EFFECTS);
});
afterAll(() => {
  rmSync(getGlobalCapyDir(), { recursive: true, force: true });
  if (savedGlobalDirName === undefined) delete process.env.CAPY_GLOBAL_DIR_NAME;
  else process.env.CAPY_GLOBAL_DIR_NAME = savedGlobalDirName;
  Object.entries(savedSideEffects).forEach(([k, v]) => {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  });
});

const made = mock((_: Folder) => undefined);
afterEach(() => {
  process.chdir(ORIGINAL_CWD);
  // The keep cache is keyed by keep hash, which these worlds share: never let one test's blob serve the next.
  // Only ever this file's own throwaway global dir (checked: its name carries this process id).
  if (getGlobalCapyDir().includes(globalDirName)) rmSync(getGlobalCapyDir(), { recursive: true, force: true });
  made.mock.calls.forEach(([folder]) => removeFolder(folder));
  made.mockClear();
  serverOf.mockReset();
  asked.mockClear();
  answer.mockReset();
  answer.mockImplementation(() => ({ action: 'skip' }));
  pickBranch.mockReset();
  pickBranch.mockImplementation(() => DEV);
  blobGone.mockReset();
  blobGone.mockImplementation(() => false);
  blobFails.mockReset();
  blobFails.mockImplementation(() => false);
  liveFails.mockReset();
  liveFails.mockImplementation(() => false);
  emptyBranches.mockReset();
  emptyBranches.mockImplementation(() => []);
  forbiddenBranch.mockReset();
  forbiddenBranch.mockImplementation(() => undefined);
});

// ── The worlds ──────────────────────────────────────────────────────────────

type Seed = ReturnType<typeof seedServer>;
const MARKER = { provider: 'vercel', reason: 'sensitive_unreadable' } as const;

/** `seed` where `names` are placeholders on `development` (keep.lock entries with a marker and no hash; no snapshot line). */
function withPlaceholders(seed: Seed, names: readonly string[]): Seed {
  if (names.length === 0 || seed.keep === undefined) return seed;
  const before = SyncEngine.computeKeepHash(seed.keep, DEV);
  const keep: KeepFile = {
    ...seed.keep,
    variables: { ...seed.keep.variables, ...Object.fromEntries(names.map((name) => [name, [{ resource_id: deriveResourceId(DEV, name), branch: DEV, value_hash: '', placeholder: MARKER }]])) },
  };
  return { keep, blobs: { ...seed.blobs, [SyncEngine.computeKeepHash(keep, DEV)]: seed.blobs[before] } };
}

/** `seed` whose `development` snapshot also holds lines for `extra` (name -> value) that keep.lock does not pin. */
function withUnpinnedLines(seed: Seed, extra: Record<string, string>): Seed {
  if (Object.keys(extra).length === 0 || seed.keep === undefined) return seed;
  const hash = SyncEngine.computeKeepHash(seed.keep, DEV);
  const lines = Object.entries(extra).map(([name, value]) => `${name}=capy:${deriveResourceId(DEV, name)}:${Encryptor.encrypt(value, KEY)}`);
  return { ...seed, blobs: { ...seed.blobs, [hash]: [seed.blobs[hash], ...lines].join('\n') } };
}

/** `blob` with the lines of `names` taken from `foreign` (a blob of the same branch encrypted with another key). */
function mixedBlob(blob: string, foreign: string, names: readonly string[]): string {
  const foreignLines = Object.fromEntries(foreign.split('\n').map((line) => [line.slice(0, line.indexOf('=')), line]));
  return blob
    .split('\n')
    .map((line) => {
      const name = line.slice(0, line.indexOf('='));
      return names.includes(name) ? (foreignLines[name] ?? line) : line;
    })
    .join('\n');
}

interface World {
  readonly server: ReturnType<typeof fakeCapyServer>;
  readonly folder: Folder;
  readonly seed: ReturnType<typeof seedServer>;
}

/**
 * A folder on `development` pinned to what Capy holds, plus a Capy holding `serverValues` per branch.
 *  - `env`: 'missing' (the file is deleted), or 'present' with `local` in it (an empty `local` is a file with the header and no variables);
 *  - `branchFile`: whether `.capy/branch` names `development` (a fresh clone has no `.capy/` at all);
 *  - `serverKey`: the key Capy's values were encrypted with (a different one: this profile cannot decrypt them).
 */
function world(opts: {
  readonly env: 'missing' | 'present';
  readonly local?: Record<string, string>;
  readonly branchFile?: boolean;
  readonly serverKey?: string;
  readonly branches?: Record<string, Record<string, string>>;
  /** What keep.lock pins, when it is not what Capy holds now (a teammate saved since). */
  readonly pinned?: Record<string, Record<string, string>>;
  /** Names whose value on Capy was encrypted with a key this profile does not hold (the rest are readable). */
  readonly unreadable?: readonly string[];
  /** Lines on `development`'s snapshot that keep.lock does NOT pin (name -> value). */
  readonly unpinned?: Record<string, string>;
  /** Names that are placeholders on `development` (a typed flag in keep.lock, no value, no line in the snapshot). */
  readonly placeholders?: readonly string[];
}): World {
  const values = opts.branches ?? { [DEV]: VALUES, [STAGING]: STAGING_VALUES };
  const plain = seedServer({ projectKey: opts.serverKey ?? KEY, values });
  const foreign = seedServer({ projectKey: OTHER_KEY, values });
  const readable = withUnpinnedLines(withPlaceholders(plain, opts.placeholders ?? []), opts.unpinned ?? {});
  const seed = opts.unreadable === undefined ? readable : { ...readable, blobs: Object.fromEntries(Object.entries(readable.blobs).map(([hash, blob]) => [hash, mixedBlob(blob, foreign.blobs[hash] ?? blob, opts.unreadable ?? [])])) };
  const server = fakeCapyServer({ initial: seed });
  serverOf.mockReturnValue(server);
  const pins = opts.pinned === undefined ? seed : seedServer({ projectKey: KEY, values: opts.pinned });
  // The folder's keep.lock pins `pins`; its blob is what "Retrieve all pinned values" fetches, so Capy keeps it too.
  const withPinnedBlobs = opts.pinned === undefined ? seed : { ...seed, blobs: { ...seed.blobs, ...pins.blobs } };
  const server2 = opts.pinned === undefined ? server : fakeCapyServer({ initial: withPinnedBlobs });
  serverOf.mockReturnValue(server2);
  const folder = makeFolder({ git: 'tracked', projectKey: KEY, branch: DEV, keep: pins.keep as KeepFile, env: opts.local ?? VALUES, client: server2.client });
  made(folder);
  if (opts.branchFile !== false) folder.pm.writeActiveBranch(DEV);
  if (opts.env === 'missing') rmSync(join(folder.dir, '.env'));
  process.chdir(folder.dir);
  return { server: server2, folder, seed: withPinnedBlobs };
}

const envPath = (folder: Folder): string => join(folder.dir, '.env');
const branchFilePath = (folder: Folder): string => join(folder.dir, '.capy', 'branch');

/** What the process did: the exit code it was asked to end with (if any), and everything printed. */
class Exited extends Error {
  constructor(readonly code: number | undefined) {
    super('exit');
  }
}

interface Run<T> {
  readonly exit: number | undefined;
  readonly value: T | undefined;
  /** What was thrown that is not an exit (a coded error). */
  readonly error: { readonly code?: string; readonly payload?: Record<string, unknown> } | undefined;
  readonly stdout: string;
  readonly stderr: string;
}

async function run<T>(work: () => Promise<T>, opts: { readonly terminal?: boolean } = {}): Promise<Run<T>> {
  const exit = spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Exited(code);
  }) as never);
  const tty = spyOn(process.stdin, 'isTTY', 'get' as never).mockReturnValue((opts.terminal === true) as never);
  const log = spyOn(console, 'log').mockImplementation(() => {});
  const err = spyOn(console, 'error').mockImplementation(() => {});
  const text = (spy: typeof log): string => spy.mock.calls.map((c) => c.map(String).join(' ')).join('\n');
  try {
    const settled = await work().then(
      (value) => ({ value, thrown: undefined as unknown }),
      (thrown: unknown) => ({ value: undefined, thrown }),
    );
    const exited = settled.thrown instanceof Exited ? settled.thrown : undefined;
    return {
      exit: exited?.code,
      value: settled.value,
      error: settled.thrown !== undefined && exited === undefined ? (settled.thrown as Run<T>['error']) : undefined,
      stdout: text(log),
      stderr: text(err),
    };
  } finally {
    exit.mockRestore();
    tty.mockRestore();
    log.mockRestore();
    err.mockRestore();
  }
}

const menuChoices = (): readonly string[] =>
  asked.mock.calls.flatMap(([q]) => {
    const question = (Array.isArray(q) ? q[0] : q) as { name?: string; choices?: Array<{ value: string }> };
    return question.name === 'action' ? (question.choices ?? []).map((c) => c.value) : [];
  });

const jsonOf = (stdout: string): { ok?: boolean; code?: string; conflict_id?: string; conflicts?: Array<{ name: string; type: string; local: string | null; pinned: string | null; remote: string | null }> } =>
  JSON.parse(stdout);

const noWrites = (w: World): void => {
  expect(w.server.pushSecrets.mock.calls).toHaveLength(0);
  expect(w.server.state()).toEqual(w.seed);
};

/** keep.lock exactly as its bytes are on disk (the tracked file and capy's working copy), so "unchanged" means byte for byte. */
const keepBytes = (folder: Folder): readonly (string | null)[] =>
  [join(folder.dir, 'keep.lock'), join(folder.dir, '.capy', 'keep.lock')].map((path) => (existsSync(path) ? readFileSync(path, 'utf-8') : null));

/** The property of a retrieve: `.env` exists and reads to exactly `values`, Capy got no write, keep.lock is byte for byte as it was. */
function expectRetrieved(w: World, values: Record<string, string>, keepBefore: readonly (string | null)[]): void {
  expect(existsSync(envPath(w.folder))).toBe(true);
  expect(w.folder.env()).toEqual(values);
  expect(w.folder.fileManager.readEnvMeta().branch).toBe(DEV);
  expect(w.server.pushSecrets.mock.calls).toHaveLength(0);
  expect(w.server.state()).toEqual(w.seed);
  expect(keepBytes(w.folder)).toEqual(keepBefore);
}

// ── A. `.env` deleted, `.capy/branch` still names the branch ────────────────

describe('A1. `.env` missing, `.capy/branch` set, off a terminal (--json / --non-tty): the whole file is retrieved', () => {
  test('`capy push --non-tty` retrieves `.env` (the pinned values of the branch in `.capy/branch`); no exit, no write to Capy, keep.lock byte for byte', async () => {
    const w = world({ env: 'missing' });
    const keepBefore = keepBytes(w.folder);
    const r = await run(() => new PushCommand().execute({ nonTty: true }));
    expect(r.exit).toBeUndefined();
    expect(r.error).toBeUndefined();
    expectRetrieved(w, VALUES, keepBefore);
  });

  test('bare `capy` off a terminal (the protocol) retrieves it the same way, and prints no payload on stdout', async () => {
    const w = world({ env: 'missing' });
    const keepBefore = keepBytes(w.folder);
    const r = await run(() => new CapyCommand({ protocol: true }).execute());
    expect(r.exit).toBeUndefined();
    expect(r.stdout).toBe('');
    expectRetrieved(w, VALUES, keepBefore);
  });

  test('what an agent reads is what it read after answering every row `pinned`: the run reports `changed` (so the gate compares again), prose only on stderr, no secret value anywhere', async () => {
    const w = world({ env: 'missing' });
    const r = await run(() => new CapyCommand({ protocol: true, quiet: true }).runSync());
    expect(r.value).toBe('changed');
    expect(r.stdout).toBe('');
    [...Object.values(VALUES), ...Object.values(STAGING_VALUES)].forEach((secret) => {
      expect(r.stdout).not.toContain(secret);
      expect(r.stderr).not.toContain(secret);
    });
    expect(w.folder.env()).toEqual(VALUES);
  });

  test('the next pass has nothing to report: the gate is in sync, and a second run changes nothing', async () => {
    const w = world({ env: 'missing' });
    const done = await run(() => ensureInSync({ nonTty: true }));
    expect(done.value).toBe('in-sync');
    expect(w.folder.env()).toEqual(VALUES);
    const again = await run(() => new CapyCommand({ protocol: true, quiet: true }).runSync());
    expect(again.value).toBe('up-to-date');
    expect(w.server.pushSecrets.mock.calls).toHaveLength(0);
  });

  test('a missing file receives the latest values even when the saved baseline is stale', async () => {
    const old = { A: 'a-old', B: 'b-old' };
    const latest = { A: 'a-new', B: 'b-old', Z: 'z-new' };
    const w = world({ env: 'missing', branches: { [DEV]: latest, [STAGING]: STAGING_VALUES }, pinned: { [DEV]: old, [STAGING]: STAGING_VALUES } });
    const tracked = keepBytes(w.folder)[0];
    const result = await run(() => ensureInSync({ nonTty: true }));
    expect(result.value).toBe('in-sync');
    expect(w.folder.env()).toEqual(latest);
    expect(pinnedHashes(w.folder.keep(), DEV)).toEqual({ A: hashValue(latest.A), B: hashValue(latest.B), Z: hashValue(latest.Z) });
    expect(keepBytes(w.folder)[0]).toBe(tracked);
    noWrites(w);
  });

  test('`--dry-run` still changes nothing: the rows are reported (exit 3) and no file is made', async () => {
    const w = world({ env: 'missing' });
    const r = await run(() => new CapyCommand({ protocol: true, dryRun: true }).execute());
    expect(r.exit).toBe(3);
    expect(jsonOf(r.stdout).conflicts?.map((c) => c.name)).toEqual(['A', 'B', 'C']);
    expect(existsSync(envPath(w.folder))).toBe(false);
    noWrites(w);
  });

  test('when `--resolve` answers are given the person is deciding rows, so they are applied as before: `local` has no local value and is refused (SECRETS_RESOLVE_INVALID; as a command, exit 1); no file, nothing sent', async () => {
    const w = world({ env: 'missing' });
    const first = await run(() => new CapyCommand({ protocol: true, dryRun: true }).execute());
    const id = jsonOf(first.stdout).conflict_id;
    const flags = { resolve: ['A=local', 'B=local', 'C=local'], conflict: id };
    const sync = await run(() => new CapyCommand({ protocol: true, conflictFlags: flags }).runSync());
    expect(sync.error?.code).toBe(ERROR_CODES.SECRETS_RESOLVE_INVALID);
    const command = await run(() => new CapyCommand({ protocol: true, conflictFlags: flags }).execute());
    expect(command.exit).toBe(1);
    expect(existsSync(envPath(w.folder))).toBe(false);
    noWrites(w);
  });

  test('...and an explicit `--resolve NAME=delete` is still the one way a variable leaves Capy from this state (shown for one name, on the fake)', async () => {
    const w = world({ env: 'missing' });
    const first = await run(() => new CapyCommand({ protocol: true, dryRun: true }).execute());
    const id = jsonOf(first.stdout).conflict_id;
    const r = await run(() => new CapyCommand({ protocol: true, conflictFlags: { resolve: ['A=pinned', 'B=pinned', 'C=delete'], conflict: id } }).runSync());
    expect(r.exit).toBeUndefined();
    expect(serverValues(w.server.state(), DEV, KEY)).toEqual({ A: VALUES.A, B: VALUES.B });
  });

  test('`--env-path` pointing at a file that does not exist: nothing is retrieved, the default `.env` (with its local edit and local-only variable) is left byte for byte, and the run stops as before (exit 3, SECRETS_CONFLICT); nothing is sent', async () => {
    const w = world({ env: 'present', local: { A: 'a-EDITED-HERE', B: VALUES.B, C: VALUES.C, LOCAL_ONLY: 'only-here' } });
    const before = readFileSync(envPath(w.folder), 'utf-8');
    const keepBefore = keepBytes(w.folder);
    const r = await run(() => new CapyCommand({ protocol: true, envPath: join(w.folder.dir, 'custom.env') }).execute());
    expect(r.exit).toBe(3);
    expect(jsonOf(r.stdout)).toMatchObject({ ok: false, code: ERROR_CODES.SECRETS_CONFLICT });
    expect(readFileSync(envPath(w.folder), 'utf-8')).toBe(before);
    expect(existsSync(join(w.folder.dir, 'custom.env'))).toBe(false);
    expect(keepBytes(w.folder)).toEqual(keepBefore);
    noWrites(w);
  });

  test('`--env-path`: the file looked at is that path. A complete file there is a local copy, so nothing is retrieved', async () => {
    const w = world({ env: 'present' });
    const custom = join(w.folder.dir, 'custom.env');
    copyFileSync(envPath(w.folder), custom);
    rmSync(envPath(w.folder));
    const r = await run(() => new CapyCommand({ protocol: true, quiet: true, envPath: custom }).runSync());
    expect(r.value).toBe('up-to-date');
    expect(w.server.pushSecrets.mock.calls).toHaveLength(0);
  });
});

describe('A2. `.env` missing, `.capy/branch` set, in a terminal', () => {
  test('[OK] bare `capy` / `capy push` offers only "Retrieve all pinned values" and "Continue working": no "commit and push local"', async () => {
    const w = world({ env: 'missing' });
    const r = await run(() => new CapyCommand().runSync(), { terminal: true });
    expect(r.value).toBe('stopped');
    expect(menuChoices()).toEqual(['retrieve_pinned', 'skip']);
    expect(menuChoices()).not.toContain('commit_local');
    expect(menuChoices()).not.toContain('individual');
    noWrites(w);
    expect(existsSync(envPath(w.folder))).toBe(false);
  });

  test('[OK] `capy push` in a terminal reaches the same menu; choosing "Continue working" ends with exit 0 and nothing sent', async () => {
    const w = world({ env: 'missing' });
    const r = await run(() => new PushCommand().execute({}), { terminal: true });
    expect(r.exit).toBe(0);
    expect(menuChoices()).toEqual(['retrieve_pinned', 'skip']);
    noWrites(w);
  });

  test('[OK] choosing "Retrieve all pinned values" writes `.env` from Capy, and nothing is sent', async () => {
    const w = world({ env: 'missing' });
    answer.mockImplementation(() => ({ action: 'retrieve_pinned' }));
    const r = await run(() => new CapyCommand().runSync(), { terminal: true });
    expect(r.value).toBe('changed');
    expect(w.folder.env()).toEqual(VALUES);
    expect(w.server.pushSecrets.mock.calls).toHaveLength(0);
    expect(w.server.state()).toEqual(w.seed);
  });
});

describe('A3. `capy remove NAME` with `.env` missing, `.capy/branch` set', () => {
  test('off a terminal (`--json --yes --no-pr`): `.env` is retrieved first, then ONLY B is removed: one write to Capy, A and C stay, JSON on stdout', async () => {
    const w = world({ env: 'missing' });
    const r = await run(() => new RemoveCommand().execute(['B'], { yes: true, json: true, nonTty: true, pr: { noPr: true } }));
    expect(r.exit).toBeUndefined();
    expect(r.error).toBeUndefined();
    expect(JSON.parse(r.stdout)).toMatchObject({ removed: ['B'], branch: DEV });
    expect(w.server.pushSecrets.mock.calls).toHaveLength(1);
    expect(serverValues(w.server.state(), DEV, KEY)).toEqual({ A: VALUES.A, C: VALUES.C });
    expect(w.folder.env()).toEqual({ A: VALUES.A, C: VALUES.C });
  });

  test('[OK] in a terminal: the same retrieve-only menu, then "Continue working" ends with exit 0, nothing removed or sent', async () => {
    const w = world({ env: 'missing' });
    const r = await run(() => new RemoveCommand().execute(['B'], { yes: true }), { terminal: true });
    expect(r.exit).toBe(0);
    expect(menuChoices()).toEqual(['retrieve_pinned', 'skip']);
    noWrites(w);
  });

  test('[OK] once the folder has been brought in sync (retrieve), the removal itself sends only the named name: A and C stay on Capy', async () => {
    const w = world({ env: 'missing' });
    answer.mockImplementation(() => ({ action: 'retrieve_pinned' }));
    await run(() => new CapyCommand().runSync(), { terminal: true });
    const ctx = { ...w.folder.ctx, keep: w.folder.keep(), localPlaintext: w.folder.env() } as unknown as ResolvedContext;
    await removeAndSync(ctx, ['B']);
    expect(serverValues(w.server.state(), DEV, KEY)).toEqual({ A: VALUES.A, C: VALUES.C });
  });
});

describe('A4. `capy checkout staging` with `.env` missing, `.capy/branch` set', () => {
  test('off a terminal: `.env` is retrieved first, then the switch works: staging\'s values, `.capy/branch` = staging, no "uncommitted" message, nothing sent', async () => {
    const w = world({ env: 'missing' });
    const r = await run(() => new CheckoutCommand().execute(STAGING, { nonTty: true }));
    expect(r.exit).toBeUndefined();
    expect(r.stderr).not.toContain('uncommitted');
    expect(w.folder.pm.readActiveBranch()).toBe(STAGING);
    expect(w.folder.env()).toEqual(STAGING_VALUES);
    expect(w.folder.fileManager.readEnvMeta().branch).toBe(STAGING);
    noWrites(w);
  });

  test('[OK] in a terminal: the retrieve-only menu comes first; "Continue working" ends with exit 1 (the switch did not happen, CAP-834) and the branch does not change', async () => {
    const w = world({ env: 'missing' });
    const r = await run(() => new CheckoutCommand().execute(STAGING, {}), { terminal: true });
    expect(r.exit).toBe(1);
    expect(menuChoices()).toEqual(['retrieve_pinned', 'skip']);
    expect(w.folder.pm.readActiveBranch()).toBe(DEV);
    noWrites(w);
  });

  test('[OK] in a terminal, after choosing "Retrieve all pinned values": the switch works, `.env` holds staging\'s values, nothing is sent', async () => {
    const w = world({ env: 'missing' });
    answer.mockImplementation(() => ({ action: 'retrieve_pinned' }));
    const r = await run(() => new CheckoutCommand().execute(STAGING, {}), { terminal: true });
    expect(r.exit).toBeUndefined();
    expect(r.stderr).not.toContain('uncommitted');
    expect(w.folder.pm.readActiveBranch()).toBe(STAGING);
    expect(w.folder.env()).toEqual(STAGING_VALUES);
    expect(w.server.pushSecrets.mock.calls).toHaveLength(0);
  });
});

describe('A5. `.env` missing, `.capy/branch` set, and Capy holds values this key cannot decrypt', () => {
  test('in a terminal, unreadable Keep values stop before offering destructive choices', async () => {
    const w = world({ env: 'missing', serverKey: OTHER_KEY });
    const result = await run(() => new CapyCommand().runSync(), { terminal: true });
    expect(result.error?.code).toBe(ERROR_CODES.DECRYPT_KEY_MISMATCH);
    expect(menuChoices()).toEqual([]);
    expect(existsSync(envPath(w.folder))).toBe(false);
    noWrites(w);
  });

  test('with a complete .env, one unreadable Keep value still stops the sync: .env and keep.lock are left byte for byte', async () => {
    const w = world({ env: 'present', unreadable: ['B'] });
    const [envBefore, keepBefore] = [readFileSync(envPath(w.folder)), keepBytes(w.folder)];
    const result = await run(() => new CapyCommand().runSync(), { terminal: true });
    expect(result.error?.code).toBe(ERROR_CODES.DECRYPT_KEY_MISMATCH);
    expect(readFileSync(envPath(w.folder))).toEqual(envBefore);
    expect(keepBytes(w.folder)).toEqual(keepBefore);
    noWrites(w);
  });

  test('off a terminal: nothing in the pinned snapshot can be read with this key, so NO file is written and the run ends with a code (exit 1); nothing is sent', async () => {
    const w = world({ env: 'missing', serverKey: OTHER_KEY });
    const r = await run(() => new PushCommand().execute({ nonTty: true }));
    expect(r.exit).toBe(1);
    expect(r.stderr).toContain(ERROR_CODES.DECRYPT_KEY_MISMATCH);
    expect(existsSync(envPath(w.folder))).toBe(false);
    noWrites(w);
  });
});

// ── B. A fresh clone: keep.lock, no `.env`, no `.capy/` ─────────────────────

describe('B. a fresh clone (keep.lock is there; no `.env`, and no `.capy/branch`)', () => {
  const fresh = (branches?: Record<string, Record<string, string>>): World => world({ env: 'missing', branchFile: false, ...(branches === undefined ? {} : { branches }) });

  test('[OK] in a terminal, a project with two branches: asks which branch, then offers only retrieve; choosing it writes `.env` and `.capy/branch`; nothing is sent', async () => {
    const w = fresh();
    expect(existsSync(branchFilePath(w.folder))).toBe(false);
    answer.mockImplementation(() => ({ action: 'retrieve_pinned' }));
    const r = await run(() => new CapyCommand().runSync(), { terminal: true });
    expect(r.value).toBe('changed');
    expect(asked.mock.calls.some(([q]) => ((Array.isArray(q) ? q[0] : q) as { name?: string }).name === 'selected')).toBe(true);
    expect(menuChoices()).toEqual(['retrieve_pinned', 'skip']);
    expect(w.folder.pm.readActiveBranch()).toBe(DEV);
    expect(w.folder.env()).toEqual(VALUES);
    expect(w.server.pushSecrets.mock.calls).toHaveLength(0);
  });

  test('[OK] in a terminal, a project with ONE branch: no branch question; offers only retrieve; choosing it writes `.env`', async () => {
    const w = fresh({ [DEV]: VALUES });
    answer.mockImplementation(() => ({ action: 'retrieve_pinned' }));
    await run(() => new CapyCommand().runSync(), { terminal: true });
    expect(asked.mock.calls.some(([q]) => ((Array.isArray(q) ? q[0] : q) as { name?: string }).name === 'selected')).toBe(false);
    expect(menuChoices()).toEqual(['retrieve_pinned', 'skip']);
    expect(w.folder.env()).toEqual(VALUES);
    expect(existsSync(branchFilePath(w.folder))).toBe(true);
  });

  test('[OK] in a terminal, "Continue working" leaves the folder without `.env` (nothing is fetched by itself)', async () => {
    const w = fresh();
    const r = await run(() => new CapyCommand().runSync(), { terminal: true });
    expect(r.value).toBe('stopped');
    expect(existsSync(envPath(w.folder))).toBe(false);
    noWrites(w);
  });

  test('[BAD for an agent] off a terminal, two branches: bare `capy` does NOT make `.env`; it ends with the code NO_ACTIVE_BRANCH (run `capy checkout <branch>` first); nothing is sent', async () => {
    const w = fresh();
    const r = await run(() => new CapyCommand({ protocol: true }).runSync());
    expect(r.error?.code).toBe(ERROR_CODES.NO_ACTIVE_BRANCH);
    expect(existsSync(envPath(w.folder))).toBe(false);
    noWrites(w);
  });

  test('[OK for an agent] `capy checkout development --non-tty` in that fresh clone names the branch itself: no exit, `.env` written for development, `.capy/branch` names it, nothing sent', async () => {
    const w = fresh();
    const r = await run(() => new CheckoutCommand().execute(DEV, { nonTty: true }));
    expect(r.exit).toBeUndefined();
    expect(w.folder.env()).toEqual(VALUES);
    expect(w.folder.fileManager.readEnvMeta().branch).toBe(DEV);
    expect(w.folder.pm.readActiveBranch()).toBe(DEV);
    noWrites(w);
  });

  test('off a terminal, ONE branch: bare `capy` retrieves `.env` by itself (the branch is the only one, so it is chosen); no write to Capy, keep.lock byte for byte', async () => {
    const w = fresh({ [DEV]: VALUES });
    const keepBefore = keepBytes(w.folder);
    const r = await run(() => new CapyCommand({ protocol: true }).execute());
    expect(r.exit).toBeUndefined();
    expect(existsSync(branchFilePath(w.folder))).toBe(true);
    expectRetrieved(w, VALUES, keepBefore);
  });

  test('off a terminal, ONE branch: `capy checkout development --non-tty` works too (the file is retrieved first)', async () => {
    const w = fresh({ [DEV]: VALUES });
    const r = await run(() => new CheckoutCommand().execute(DEV, { nonTty: true }));
    expect(r.exit).toBeUndefined();
    expect(w.folder.env()).toEqual(VALUES);
    expect(w.server.pushSecrets.mock.calls).toHaveLength(0);
  });
});

// ── C. Contrast: the file is there with its header, every line deleted ──────

describe('C. `.env` present (header kept) but every variable line deleted', () => {
  test('[OK] in a terminal: the full menu offers "Commit and push all local values" (the deliberate delete path), "Retrieve all pinned values" and "Individually resolve"', async () => {
    const w = world({ env: 'present', local: {} });
    expect(existsSync(envPath(w.folder))).toBe(true);
    await run(() => new CapyCommand().runSync(), { terminal: true });
    expect(menuChoices()).toEqual(['commit_local', 'retrieve_pinned', 'individual', 'skip']);
    noWrites(w);
  });

  test('[OK] choosing "Commit and push all local values" there really empties the branch on Capy (deliberate): this is the path that must stay', async () => {
    const w = world({ env: 'present', local: {} });
    answer.mockImplementation(() => ({ action: 'commit_local' }));
    await run(() => new CapyCommand().runSync(), { terminal: true });
    expect(w.server.pushSecrets.mock.calls).toHaveLength(1);
    expect(serverValues(w.server.state(), DEV, KEY)).toEqual({});
  });

  test('[OK] off a terminal it is the same report (exit 3, every variable), and sends nothing until a name is answered with delete', async () => {
    const w = world({ env: 'present', local: {} });
    const r = await run(() => new PushCommand().execute({ nonTty: true }));
    expect(r.exit).toBe(3);
    expect(jsonOf(r.stdout).conflicts?.map((c) => c.name)).toEqual(['A', 'B', 'C']);
    noWrites(w);
  });

  test('checkout reports real local deletions before switching', async () => {
    const w = world({ env: 'present', local: {} });
    const r = await run(() => new CheckoutCommand().execute(STAGING, { json: true }));
    expect(r.exit).toBe(3);
    expect(jsonOf(r.stdout).conflicts?.map((row) => row.name)).toEqual(['A', 'B', 'C']);
    expect(w.folder.pm.readActiveBranch()).toBe(DEV);
    noWrites(w);
  });
});

// ── E. Every command that runs the sync gate gets the same answer ───────────

describe('E. the gate itself (what edit, add, rotate, connect, org, deploy, push, remove, checkout all run first), `.env` missing', () => {
  test('off a terminal: in sync after retrieving the file; nothing sent, keep.lock byte for byte', async () => {
    const w = world({ env: 'missing' });
    const keepBefore = keepBytes(w.folder);
    const r = await run(() => ensureInSync({ nonTty: true }));
    expect(r.value).toBe('in-sync');
    expectRetrieved(w, VALUES, keepBefore);
  });

  test('[terminal] asks (retrieve only); "Continue working" is "stopped" and the command would write nothing', async () => {
    const w = world({ env: 'missing' });
    const r = await run(() => ensureInSync({ nonTty: false }), { terminal: true });
    expect(r.value).toBe('stopped');
    expect(menuChoices()).toEqual(['retrieve_pinned', 'skip']);
    noWrites(w);
  });

  test('another folder (connect/deploy discovery syncs each checkout this way), off a terminal: that folder gets its file, ok', async () => {
    const w = world({ env: 'missing' });
    const dir = w.folder.dir;
    const keepBefore = keepBytes(w.folder);
    process.chdir(ORIGINAL_CWD);
    const r = await run(() => syncFolder(dir, { nonTty: true }));
    expect(r.value).toEqual({ ok: true });
    expectRetrieved(w, VALUES, keepBefore);
  });
});

// ── F. What a retrieve writes today ─────────────────────────────────────────

describe('F. what "Retrieve" writes when `.env` is missing (the same menu choices a fresh clone uses)', () => {
  const OLD = { A: 'a-old', B: 'b-old' } as const;
  const NEWER = { A: 'a-NEW', B: 'b-old', Z: 'z-new' } as const;
  const teammateSaved = (): World => world({ env: 'missing', branches: { [DEV]: NEWER, [STAGING]: STAGING_VALUES }, pinned: { [DEV]: OLD, [STAGING]: STAGING_VALUES } });

  test('[OK] pinned = remote: one retrieve choice, "pinned"; it writes keep.lock\'s snapshot of the branch in `.capy/branch`, headed with that branch', async () => {
    const w = world({ env: 'missing' });
    answer.mockImplementation(() => ({ action: 'retrieve_pinned' }));
    await run(() => new CapyCommand().runSync(), { terminal: true });
    expect(menuChoices()).toEqual(['retrieve_pinned', 'skip']);
    expect(w.folder.env()).toEqual(VALUES);
    expect(w.folder.fileManager.readEnvMeta().branch).toBe(DEV);
  });

  test('[OK] a teammate saved since the pin: two retrieve choices, no commit', async () => {
    const w = teammateSaved();
    await run(() => new CapyCommand().runSync(), { terminal: true });
    expect(menuChoices()).toEqual(['retrieve_pinned', 'retrieve_remote', 'skip']);
    noWrites(w);
  });

  test('[OK] "Retrieve all pinned values" writes the PINNED snapshot (what keep.lock names), not Capy\'s latest; keep.lock is unchanged; nothing is sent', async () => {
    const w = teammateSaved();
    const keepBefore = w.folder.keep();
    answer.mockImplementation(() => ({ action: 'retrieve_pinned' }));
    await run(() => new CapyCommand().runSync(), { terminal: true });
    expect(w.folder.env()).toEqual(OLD);
    expect(w.folder.keep()).toEqual(keepBefore);
    expect(w.server.pushSecrets.mock.calls).toHaveLength(0);
  });

  test('[OK] "Retrieve all remote values" writes Capy\'s LATEST for the branch; keep.lock\'s pins follow it; nothing is sent', async () => {
    const w = teammateSaved();
    answer.mockImplementation(() => ({ action: 'retrieve_remote' }));
    await run(() => new CapyCommand().runSync(), { terminal: true });
    expect(w.folder.env()).toEqual(NEWER);
    expect(w.folder.pin('Z')).toBeDefined();
    expect(w.server.pushSecrets.mock.calls).toHaveLength(0);
  });

  test('an explicitly selected historical restore refuses a missing snapshot without writing .env', async () => {
    const w = world({ env: 'missing' });
    blobGone.mockImplementation(() => true);
    answer.mockImplementation(() => ({ action: 'retrieve_pinned' }));
    const result = await run(() => new CapyCommand().runSync(), { terminal: true });
    expect(result.error?.code).toBe(ERROR_CODES.SNAPSHOT_NOT_FOUND);
    expect(existsSync(envPath(w.folder))).toBe(false);
    noWrites(w);
  });
});

describe('G. retrieving a missing environment from the latest snapshot', () => {
  test('an unavailable latest snapshot leaves the file absent and the baseline intact', async () => {
    const w = world({ env: 'missing' });
    const keepBefore = keepBytes(w.folder);
    liveFails.mockImplementation(() => true);
    const result = await run(() => gateFirst({ nonTty: true, json: true }));
    expect(result.exit).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, code: ERROR_CODES.NETWORK_ERROR });
    expect(existsSync(envPath(w.folder))).toBe(false);
    expect(keepBytes(w.folder)).toEqual(keepBefore);
    noWrites(w);
  });

  test('only SOME pinned values can be read with this key (B is not): NO file is written, keep.lock is byte for byte, nothing is sent, and the same code ends the run (exit 1)', async () => {
    const w = world({ env: 'missing', unreadable: ['B'] });
    const keepBefore = keepBytes(w.folder);
    const r = await run(() => new PushCommand().execute({ nonTty: true }));
    expect(r.exit).toBe(1);
    expect(r.stderr).toContain(ERROR_CODES.DECRYPT_KEY_MISMATCH);
    expect(existsSync(envPath(w.folder))).toBe(false);
    expect(keepBytes(w.folder)).toEqual(keepBefore);
    noWrites(w);
  });

  test('a verified value absent from the old pins is restored and recorded', async () => {
    const w = world({ env: 'missing', unpinned: { D: 'd-1' } });
    const result = await run(() => ensureInSync({ nonTty: true }));
    expect(result.value).toBe('in-sync');
    expect(w.folder.env()).toEqual({ ...VALUES, D: 'd-1' });
    expect(w.folder.pin('D')).toBe(hashValue('d-1'));
    noWrites(w);
  });

  test('a normal snapshot with a placeholder entry (P: pinned as a placeholder, no line in the snapshot) is NOT refused: the file gets exactly the real values, keep.lock byte for byte, nothing sent', async () => {
    const w = world({ env: 'missing', placeholders: ['P'] });
    expect(w.folder.keep().variables.P?.[0]?.placeholder).toBeDefined();
    const keepBefore = keepBytes(w.folder);
    const r = await run(() => new PushCommand().execute({ nonTty: true }));
    expect(r.exit).toBeUndefined();
    expect(r.error).toBeUndefined();
    expectRetrieved(w, VALUES, keepBefore);
  });
});

// ── H. `capy checkout <existing branch>` in a fresh clone names the branch itself ───────────────────────────────

describe('H. `capy checkout <existing branch>` in a fresh clone (keep.lock only; two branches on Capy): the named branch answers "which branch"', () => {
  const fresh = (): World => world({ env: 'missing', branchFile: false });
  const asksWhichBranch = (): boolean => asked.mock.calls.some(([q]) => ((Array.isArray(q) ? q[0] : q) as { name?: string }).name === 'selected');
  const syncedBranches = (w: World): readonly string[] => {
    const hashes = w.folder.pm.readSyncState()?.keep_hash;
    return hashes === undefined || typeof hashes === 'string' ? [] : Object.keys(hashes);
  };

  /** The property: the folder is exactly what a successful checkout of `branch` leaves, with the branch's own values and nothing sent. */
  function expectCheckedOut(w: World, branch: string, values: Record<string, string>, keepBefore: readonly (string | null)[]): void {
    expect(w.folder.pm.readActiveBranch()).toBe(branch);
    expect(w.folder.fileManager.readEnvMeta().branch).toBe(branch);
    expect(w.folder.env()).toEqual(values);
    expect(syncedBranches(w)).toContain(branch);
    expect(asksWhichBranch()).toBe(false);
    expect(w.server.pushSecrets.mock.calls).toHaveLength(0);
    expect(w.server.state()).toEqual(w.seed);
    expect(keepBytes(w.folder)).toEqual(keepBefore);
  }

  test('`--non-tty`: succeeds without a prompt; `.capy/branch`, the `.env` header and the decrypted values are the named branch\'s', async () => {
    const w = fresh();
    const keepBefore = keepBytes(w.folder);
    const r = await run(() => new CheckoutCommand().execute(STAGING, { nonTty: true }));
    expect(r.exit).toBeUndefined();
    expect(r.error).toBeUndefined();
    expectCheckedOut(w, STAGING, STAGING_VALUES, keepBefore);
  });

  test('`--json`: the same', async () => {
    const w = fresh();
    const keepBefore = keepBytes(w.folder);
    const r = await run(() => new CheckoutCommand().execute(DEV, { json: true }));
    expect(r.exit).toBeUndefined();
    expect(r.error).toBeUndefined();
    expectCheckedOut(w, DEV, VALUES, keepBefore);
  });

  test('no terminal and no flags (an agent): the same', async () => {
    const w = fresh();
    const keepBefore = keepBytes(w.folder);
    const r = await run(() => new CheckoutCommand().execute(STAGING, {}));
    expect(r.exit).toBeUndefined();
    expectCheckedOut(w, STAGING, STAGING_VALUES, keepBefore);
  });

  test('a second run changes nothing: the folder is on the branch and in sync', async () => {
    const w = fresh();
    const keepBefore = keepBytes(w.folder);
    await run(() => new CheckoutCommand().execute(STAGING, { nonTty: true }));
    const again = await run(() => new CheckoutCommand().execute(STAGING, { nonTty: true }));
    expect(again.exit).toBeUndefined();
    expect(w.folder.env()).toEqual(STAGING_VALUES);
    expect(keepBytes(w.folder)).toEqual(keepBefore);
    expect(w.server.pushSecrets.mock.calls).toHaveLength(0);
  });

  test('a branch Capy does not have: today\'s refusal (exit 1, NO_ACTIVE_BRANCH), and nothing is written', async () => {
    const w = fresh();
    const r = await run(() => new CheckoutCommand().execute('no-such-branch', { nonTty: true }));
    expect(r.exit).toBe(1);
    expect(r.stderr).toContain(ERROR_CODES.NO_ACTIVE_BRANCH);
    expect(existsSync(envPath(w.folder))).toBe(false);
    expect(existsSync(branchFilePath(w.folder))).toBe(false);
    expect(syncedBranches(w)).toEqual([]);
    noWrites(w);
  });

  test('a folder with an `.env` file of any kind keeps today\'s behaviour: a header-less `.env` still ends with NO_ACTIVE_BRANCH, and the file is left byte for byte', async () => {
    const w = fresh();
    writeFileSync(envPath(w.folder), 'SOME_KEY=some-value\n');
    const before = readFileSync(envPath(w.folder), 'utf-8');
    const r = await run(() => new CheckoutCommand().execute(STAGING, { nonTty: true }));
    expect(r.exit).toBe(1);
    expect(r.stderr).toContain(ERROR_CODES.NO_ACTIVE_BRANCH);
    expect(readFileSync(envPath(w.folder), 'utf-8')).toBe(before);
    expect(existsSync(branchFilePath(w.folder))).toBe(false);
    noWrites(w);
  });

  test('a folder with `.capy/branch` keeps today\'s behaviour: the first step runs on THAT branch (here development), then the switch works', async () => {
    const w = world({ env: 'missing' });
    const keepBefore = keepBytes(w.folder);
    const r = await run(() => new CheckoutCommand().execute(STAGING, { nonTty: true }));
    expect(r.exit).toBeUndefined();
    expect(w.folder.pm.readActiveBranch()).toBe(STAGING);
    expect(w.folder.env()).toEqual(STAGING_VALUES);
    expect(keepBytes(w.folder)).toEqual(keepBefore);
    noWrites(w);
  });

  test('inferred signals do not block the named branch: keep.lock pins ONE branch (development) while Capy has two (staging holds no variable yet); `checkout staging` and `checkout development` both succeed with that branch\'s values', async () => {
    emptyBranches.mockImplementation(() => [STAGING]);
    const onePinned = (): World => world({ env: 'missing', branchFile: false, branches: { [DEV]: VALUES } });
    const staging = onePinned();
    expect(staging.folder.pm.deriveActiveBranch()).toBe(DEV);
    const other = await run(() => new CheckoutCommand().execute(STAGING, { nonTty: true }));
    expect(other.exit).toBeUndefined();
    expect(other.stderr).not.toContain(ERROR_CODES.NO_ACTIVE_BRANCH);
    expect(asksWhichBranch()).toBe(false);
    expect(staging.folder.pm.readActiveBranch()).toBe(STAGING);
    expect(staging.folder.fileManager.readEnvMeta().branch).toBe(STAGING);
    expect(staging.folder.env()).toEqual({});
    expect(staging.server.pushSecrets.mock.calls).toHaveLength(0);
    const pinned = onePinned();
    const same = await run(() => new CheckoutCommand().execute(DEV, { nonTty: true }));
    expect(same.exit).toBeUndefined();
    expect(same.stderr).not.toContain(ERROR_CODES.NO_ACTIVE_BRANCH);
    expect(pinned.folder.pm.readActiveBranch()).toBe(DEV);
    expect(pinned.folder.fileManager.readEnvMeta().branch).toBe(DEV);
    expect(pinned.folder.env()).toEqual(VALUES);
    expect(pinned.server.pushSecrets.mock.calls).toHaveLength(0);
  });

  test('sync-state present (one synced branch) but no `.env` and no `.capy/branch`: the named branch still wins', async () => {
    const w = fresh();
    const synced = { last_sync: '', synced_variables: [], user_id: 'user-b', keep_hash: { [DEV]: SyncEngine.computeKeepHash(w.folder.keep(), DEV) } };
    mkdirSync(join(w.folder.dir, '.capy'), { recursive: true });
    writeFileSync(join(w.folder.dir, '.capy', 'sync-state'), JSON.stringify(synced));
    expect(w.folder.pm.deriveActiveBranch()).toBe(DEV);
    const r = await run(() => new CheckoutCommand().execute(STAGING, { nonTty: true }));
    expect(r.exit).toBeUndefined();
    expect(r.stderr).not.toContain(ERROR_CODES.NO_ACTIVE_BRANCH);
    expect(asksWhichBranch()).toBe(false);
    expect(w.folder.pm.readActiveBranch()).toBe(STAGING);
    expect(w.folder.fileManager.readEnvMeta().branch).toBe(STAGING);
    expect(w.folder.env()).toEqual(STAGING_VALUES);
    expect(w.server.pushSecrets.mock.calls).toHaveLength(0);
    // The property that differs from picking the synced branch: Capy was never asked for `development`'s snapshot.
    const snapshotBranches = w.server.getDecryptData.mock.calls.map(([, branch]) => branch);
    expect(snapshotBranches.length).toBeGreaterThan(0);
    expect(snapshotBranches.every((branch) => branch === STAGING)).toBe(true);
  });

  test('a hinted checkout that fails before `.env` exists leaves the folder as found: the snapshot cannot be fetched (NETWORK_ERROR, exit 1) and no `.capy/branch` is left', async () => {
    const w = fresh();
    liveFails.mockImplementation(() => true);
    const r = await run(() => new CheckoutCommand().execute(STAGING, { nonTty: true }));
    expect(r.exit).toBe(1);
    expect(r.stderr).toContain(ERROR_CODES.NETWORK_ERROR);
    expect(existsSync(branchFilePath(w.folder))).toBe(false);
    expect(existsSync(envPath(w.folder))).toBe(false);
    noWrites(w);
  });

  test('a hinted checkout of a branch this member cannot read (403) leaves no `.capy/branch`, and a following checkout of a readable branch succeeds', async () => {
    const w = fresh();
    forbiddenBranch.mockImplementation(() => STAGING);
    const denied = await run(() => new CheckoutCommand().execute(STAGING, { nonTty: true }));
    expect(denied.exit).toBe(1);
    expect(denied.stderr).toContain(ERROR_CODES.PERMISSION_DENIED);
    expect(existsSync(branchFilePath(w.folder))).toBe(false);
    expect(existsSync(envPath(w.folder))).toBe(false);
    noWrites(w);
    const next = await run(() => new CheckoutCommand().execute(DEV, { nonTty: true }));
    expect(next.exit).toBeUndefined();
    expect(w.folder.pm.readActiveBranch()).toBe(DEV);
    expect(w.folder.fileManager.readEnvMeta().branch).toBe(DEV);
    expect(w.folder.env()).toEqual(VALUES);
    noWrites(w);
  });

  test('a folder that already had `.capy/branch` is not touched by a failed checkout: the record stays', async () => {
    const w = world({ env: 'missing' });
    forbiddenBranch.mockImplementation(() => STAGING);
    const r = await run(() => new CheckoutCommand().execute(STAGING, { nonTty: true }));
    expect(r.exit).toBe(1);
    expect(w.folder.pm.readActiveBranch()).toBe(DEV);
  });

  test('with no local file, a named checkout retrieves verified values even when the previous baseline was empty', async () => {
    const w = world({ env: 'missing', branchFile: false, pinned: { [DEV]: VALUES } });
    const result = await run(() => new CheckoutCommand().execute(STAGING, { json: true }));
    expect(result.exit).toBeUndefined();
    expect(result.error).toBeUndefined();
    expect(w.folder.pm.readActiveBranch()).toBe(STAGING);
    expect(w.folder.env()).toEqual(STAGING_VALUES);
    expect(pinnedHashes(w.folder.keep(), STAGING)).toEqual({
      A: hashValue(STAGING_VALUES.A), S: hashValue(STAGING_VALUES.S),
    });
    noWrites(w);
  });

  test('[terminal] choosing "Continue working" at the first step\'s menu: exit 1 (the switch did not happen, CAP-834), the named branch stays recorded, no `.env`', async () => {
    const w = fresh();
    const r = await run(() => new CheckoutCommand().execute(STAGING, {}), { terminal: true });
    expect(r.exit).toBe(1);
    expect(menuChoices()).toEqual(['retrieve_pinned', 'skip']);
    expect(w.folder.pm.readActiveBranch()).toBe(STAGING);
    expect(existsSync(envPath(w.folder))).toBe(false);
    noWrites(w);
  });

  test('a folder whose `.env` header names a branch keeps today\'s behaviour: its uncommitted edit still stops the switch', async () => {
    const edited = { A: 'a-EDITED-HERE', B: VALUES.B, C: VALUES.C };
    const w = world({ env: 'present', branchFile: false, local: edited });
    const r = await run(() => new CheckoutCommand().execute(STAGING, { nonTty: true }));
    expect(r.exit).toBe(3);
    expect(w.folder.env()).toEqual(edited);
    expect(w.folder.fileManager.readEnvMeta().branch).toBe(DEV);
    noWrites(w);
  });

  test('[terminal] the same rule: no "which branch" question; the first step\'s retrieve-only menu comes next, and retrieving ends on the named branch', async () => {
    const w = fresh();
    answer.mockImplementation(() => ({ action: 'retrieve_pinned' }));
    const r = await run(() => new CheckoutCommand().execute(STAGING, {}), { terminal: true });
    expect(r.exit).toBeUndefined();
    expect(asksWhichBranch()).toBe(false);
    expect(menuChoices()).toEqual(['retrieve_pinned', 'skip']);
    expect(w.folder.pm.readActiveBranch()).toBe(STAGING);
    expect(w.folder.env()).toEqual(STAGING_VALUES);
  });

  test('bare `capy` (no branch named) in the same folder is unchanged: still NO_ACTIVE_BRANCH off a terminal', async () => {
    const w = fresh();
    const r = await run(() => new CapyCommand({ protocol: true }).runSync());
    expect(r.error?.code).toBe(ERROR_CODES.NO_ACTIVE_BRANCH);
    expect(existsSync(branchFilePath(w.folder))).toBe(false);
    noWrites(w);
  });
});

describe('I. `capy checkout <existing branch>` from a folder whose saved hash is stale but where nothing differs (CAP-834, fault 1)', () => {
  /** On `development`, equal to its pins and to Capy everywhere, with a sync-state hash for `development` from an earlier release. */
  const stuck = (): World => {
    const w = world({ env: 'present' });
    const state = w.folder.pm.readSyncState();
    w.folder.fileManager.writeSyncState({ last_sync: '2026-10-26T00:00:00.000Z', synced_variables: Object.keys(VALUES), ...state, keep_hash: setSyncKeepHash(state, DEV, 'f'.repeat(64)) });
    return w;
  };



  for (const [label, options] of [['`--non-tty`', { nonTty: true }], ['`--json`', { json: true }]] as const) {
    test(`${label}: the switch happens (the gate records the hash), and nothing is sent to Capy`, async () => {
      const w = stuck();
      const r = await run(() => new CheckoutCommand().execute(STAGING, options));
      expect(r.exit).toBeUndefined();
      expect(r.error).toBeUndefined();
      expect(w.folder.pm.readActiveBranch()).toBe(STAGING);
      expect(w.folder.env()).toEqual(STAGING_VALUES);
      expect(w.server.pushSecrets.mock.calls).toHaveLength(0);
    });
  }

  test('`capy push`, the remedy the old refusal named, now clears it too', async () => {
    const w = stuck();
    await run(() => new PushCommand().execute({}));
    expect(w.folder.pm.readSyncState()?.keep_hash).toMatchObject({ [DEV]: SyncEngine.computeKeepHash(w.folder.keep(), DEV) });
    expect(w.server.pushSecrets.mock.calls).toHaveLength(0);
  });
});

describe('checkout and status use latest Keep, with pins only for direction', () => {
  test('an old, missing, or deleted pin is refreshed after agreement and cannot block a switch', async () => {
    const old = { A: 'old-pin', DELETED: 'old-deleted' };
    const latest = { A: 'current', NEW: 'already-on-Keep' };
    const w = world({ env: 'present', local: latest, pinned: { [DEV]: old }, branches: { [DEV]: latest, [STAGING]: STAGING_VALUES } });
    const tracked = keepBytes(w.folder)[0];
    const status = await run(() => new StatusCommand().execute({ json: true }));
    expect(JSON.parse(status.stdout)).toMatchObject({
      inSync: true, localMatchesPinned: false, remoteMatchesPinned: false, diffs: [],
    });
    expect(pinnedHashes(w.folder.keep(), DEV)).toEqual({ A: hashValue(old.A), DELETED: hashValue(old.DELETED) });

    const result = await run(() => new CheckoutCommand().execute(STAGING, { json: true }));
    expect(result.exit).toBeUndefined();
    expect(result.error).toBeUndefined();
    expect(w.folder.pm.readActiveBranch()).toBe(STAGING);
    expect(w.folder.env()).toEqual(STAGING_VALUES);
    expect(getSyncKeepHash(w.folder.pm.readSyncState(), STAGING)).toBe(SyncEngine.computeKeepHash(w.folder.keep(), STAGING));
    expect(pinnedHashes(w.folder.keep(), DEV)).toEqual({ A: hashValue(latest.A), NEW: hashValue(latest.NEW) });
    expect(keepBytes(w.folder)[0]).toBe(tracked);
    noWrites(w);
  });

  test('a confirmed empty branch clears old pins when the local file is also empty', async () => {
    const w = world({ env: 'present', local: {}, pinned: { [DEV]: VALUES }, branches: { [DEV]: {}, [STAGING]: STAGING_VALUES } });
    const result = await run(() => new CapyCommand({ protocol: true }).runSync());
    expect(result.value).toBe('up-to-date');
    expect(pinnedHashes(w.folder.keep(), DEV)).toEqual({});
    expect(w.folder.env()).toEqual({});
    noWrites(w);
  });

  test('a confirmed empty Keep branch does not silently discard local values', async () => {
    const w = world({ env: 'present', local: VALUES, pinned: { [DEV]: VALUES }, branches: { [DEV]: {}, [STAGING]: STAGING_VALUES } });
    const result = await run(() => new CheckoutCommand().execute(STAGING, { json: true }));
    expect(result.exit).toBe(3);
    expect(jsonOf(result.stdout).conflicts?.map((row) => row.name)).toEqual(['A', 'B', 'C']);
    expect(w.folder.pm.readActiveBranch()).toBe(DEV);
    expect(w.folder.env()).toEqual(VALUES);
    noWrites(w);
  });

  test.each(['local', 'remote'] as const)('records the %s value after explicit conflict resolution', async (choice) => {
    const local = { A: 'local-edit' };
    const latest = { A: 'remote-edit' };
    const w = world({ env: 'present', local, pinned: { [DEV]: { A: 'old-pin' } }, branches: { [DEV]: latest, [STAGING]: STAGING_VALUES } });
    const conflict = await run(() => new CheckoutCommand().execute(STAGING, { json: true }));
    expect(conflict.exit).toBe(3);
    const result = await run(() => new CheckoutCommand().execute(STAGING, {
      json: true,
      conflictFlags: { conflict: jsonOf(conflict.stdout).conflict_id, resolve: [`A=${choice}`] },
    }));
    const selected = choice === 'local' ? local : latest;
    expect(result.exit).toBeUndefined();
    expect(result.error).toBeUndefined();
    expect(serverValues(w.server.state(), DEV, KEY)).toEqual(selected);
    expect(pinnedHashes(w.folder.keep(), DEV)).toEqual({ A: hashValue(selected.A) });
    expect(w.folder.env()).toEqual(STAGING_VALUES);
    expect(w.server.pushSecrets).toHaveBeenCalledTimes(choice === 'local' ? 1 : 0);
  });

  test('an unreadable target does not replace the current environment', async () => {
    const w = world({ env: 'present', unreadable: ['S'] });
    const result = await run(() => new CheckoutCommand().execute(STAGING, { json: true }));
    expect(result.exit).toBe(1);
    expect(w.folder.pm.readActiveBranch()).toBe(DEV);
    expect(w.folder.env()).toEqual(VALUES);
    noWrites(w);
  });
});
