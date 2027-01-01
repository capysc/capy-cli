/**
 * Bare `capy` in a folder that is not a project yet, with nobody to ask (agent mode).
 *
 * Real `CapyCommand`, `FileManager`, `ProjectManager` and `SyncEngine` in a temp directory that is a real git
 * repository, so the assertions are about files on disk and about which service calls were made, and in what order.
 * Sign-in, the service, key resolution and the global cache are faked (the service as spies on the real client).
 *
 * Isolated: `mock.module()` is process-wide (tests/run-tests.sh).
 */
import { describe, test, expect, mock, beforeEach, afterEach, spyOn } from 'bun:test';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SETUP_COPY } from '../../src/core/setupCopy';
import * as realKeyResolver from '../../src/crypto/keyResolver';
import * as realGlobalConfig from '../../src/config/globalConfig';
import * as realProfileConfig from '../../src/config/profileConfig';

let orgKeyHere = true;
mock.module('../../src/crypto/keyResolver', () => ({
  ...realKeyResolver,
  hasOrgKey: () => orgKeyHere,
  resolveProjectKey: async () => 'a'.repeat(64),
}));
mock.module('../../src/config/globalConfig', () => ({
  ...realGlobalConfig,
  writeKeepCache: () => undefined,
}));
mock.module('../../src/config/profileConfig', () => ({
  ...realProfileConfig,
  isLocalOnly: () => false,
}));
const prompts = mock((_questions: unknown) => Promise.resolve({}));
mock.module('inquirer', () => ({
  default: { prompt: prompts, createPromptModule: () => prompts, Separator: class Separator {} },
}));

import { CapyCommand } from '../../src/commands/capyCommand';
import { AuthService } from '../../src/auth/authService';
import { ProjectManager } from '../../src/core/projectManager';
import { ServiceClient } from '../../src/service/serviceClient';
import { PromptEngine } from '../../src/ui/promptEngine';
import { CapyError, ERROR_CODES } from '../../src/types/index';
import type { CliOptions, KeepFile, SetupOptions, SyncState } from '../../src/types/index';
import { FileManager } from '../../src/files/fileManager';
import { deriveResourceId } from '../../src/crypto/resourceId';
import { hashValue } from '../../src/sync/compareSecrets';
import { SyncEngine } from '../../src/sync/syncEngine';
import { Encryptor } from '../../src/crypto/encryptor';
import { FIRST_BRANCH_QUESTION } from '../../src/core/branchNameRule';

const ORIGIN = process.cwd();
const dirs = mock((_: string) => undefined);

/** A value that must never reach stdout or stderr. */
const SENTINEL = 'sentinel-secret-value-7f3a9c';

const ORG = { id: 'org-1', name: 'Acme' };
const OTHER_ORG = { id: 'org-2', name: 'Other' };

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'capy-agent-setup-'));
  dirs(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  process.chdir(dir);
  prompts.mockClear();
});
afterEach(() => {
  mock.restore();
  process.chdir(ORIGIN);
  dirs.mock.calls.forEach(([dir]) => rmSync(dir, { recursive: true, force: true }));
  dirs.mockClear();
});

interface Calls {
  /** The service calls, in the order they were made. */
  readonly events: () => readonly string[];
  readonly initializeProject: ReturnType<typeof spyOn>;
  readonly createBranch: ReturnType<typeof spyOn>;
  readonly pushSecrets: ReturnType<typeof spyOn>;
  readonly listProjects: ReturnType<typeof spyOn>;
  readonly listBranches: ReturnType<typeof spyOn>;
  readonly authenticateSilent: ReturnType<typeof spyOn>;
  readonly authenticate: ReturnType<typeof spyOn>;
}

interface World {
  readonly orgs?: ReadonlyArray<{ id: string; name: string }>;
  readonly projects?: ReadonlyArray<{ id: string; name: string; organization_id: string }>;
  readonly listFails?: boolean;
  readonly signedIn?: boolean;
  readonly branchFails?: boolean;
  /** The branches every project has. Default: none, as for a project whose first branch is not created yet. */
  readonly branches?: ReadonlyArray<{ name: string; is_protected: boolean }>;
}

/** Fakes every network and sign-in edge; returns the spies and the order the service was called in. */
function fakeWorld(world: World = {}): Calls {
  const { orgs = [ORG], projects = [], listFails = false, signedIn = true, branchFails = false, branches = [] } = world;
  const record = mock((_event: string) => undefined);
  const authenticateSilent = spyOn(AuthService.prototype, 'authenticateSilent').mockImplementation(async (orgId?: string) =>
    signedIn
      ? ({ success: true, user_id: 'user-1', user_email: 'dev@example.com', organization_id: orgId ?? orgs[0].id, organizations: orgs, _auth_method: 'cached' } as never)
      : ({ success: false, error: 'No valid session available', error_code: 'no_session' } as never),
  );
  const authenticate = spyOn(AuthService.prototype, 'authenticate').mockResolvedValue({ success: false, error: 'a browser was opened' } as never);
  const listProjects = spyOn(ServiceClient.prototype, 'listProjects').mockImplementation(async () => {
    record('listProjects');
    if (listFails) throw new CapyError('Failed to connect', ERROR_CODES.NETWORK_ERROR);
    return projects.map((p) => ({ ...p })) as never;
  });
  const initializeProject = spyOn(ServiceClient.prototype, 'initializeProject').mockImplementation(async (name: string) => {
    record('initializeProject');
    return { org_id: ORG.id, project_id: 'proj-new', project_name: name, created: true };
  });
  const createBranch = spyOn(ServiceClient.prototype, 'createBranch').mockImplementation(async (_projectId: string, name: string, isProtected?: boolean) => {
    // The folder is already linked to the project when the first branch is created.
    record(`createBranch(keep.lock:${existsSync(join(process.cwd(), 'keep.lock'))})`);
    if (branchFails) throw new CapyError('Failed to create the branch', ERROR_CODES.SERVICE_ERROR);
    return { id: 'b1', name, project_id: 'proj-new', is_protected: isProtected === true } as never;
  });
  const listBranches = spyOn(ServiceClient.prototype, 'listBranches').mockImplementation(async () => {
    record('listBranches');
    return branches.map((b) => ({ id: `id-${b.name}`, project_id: 'proj-web', ...b })) as never;
  });
  const pushSecrets = spyOn(ServiceClient.prototype, 'pushSecrets').mockImplementation(async () => {
    record('pushSecrets');
    return { keep_hash: 'a'.repeat(64) } as never;
  });
  return { events: () => record.mock.calls.map(([event]) => event), initializeProject, createBranch, pushSecrets, listProjects, listBranches, authenticateSilent, authenticate };
}

class ExitSignal extends Error {
  constructor(public readonly code: number | undefined) {
    super('exit');
  }
}

interface Captured {
  readonly exitCode: number | undefined;
  readonly stdout: string;
  readonly stderr: string;
  readonly json: Record<string, any> | undefined;
}

/** How many variables the folder's .env holds (0 without one). */
function envVariables(): number {
  const path = join(process.cwd(), '.env');
  return existsSync(path) ? readFileSync(path, 'utf-8').split('\n').filter((l) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(l)).length : 0;
}

/** Runs bare `capy` in agent mode with these flags and captures what it printed and how it ended. */
async function run(answers: Partial<SetupOptions> = {}, extra: Partial<CliOptions> = {}, devMode: boolean = false): Promise<Captured> {
  const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new ExitSignal(code);
  }) as never);
  const logSpy = spyOn(console, 'log').mockImplementation(() => {});
  const errSpy = spyOn(console, 'error').mockImplementation(() => {});
  // `--folder .` by default, and `--share-setup no --encrypt-env yes` in a folder that is not set up yet: those questions have tests of their own.
  const notSetUp = !existsSync(join(process.cwd(), 'keep.lock'));
  // CAP-936: the Set up step is answered too (it has tests of its own): linking when --project names an existing one, else a new project.
  const choice = answers.project !== undefined && answers.project !== 'new' ? 'import' : envVariables() > 0 ? 'existing' : 'new';
  const setup: SetupOptions = { json: true, nonTty: true, agentMode: true, folder: '.', ...(notSetUp ? { shareAnswer: 'no', encryptAnswer: 'yes', choice } : {}), ...answers };
  const thrown: unknown = await new CapyCommand({ setup, protocol: true, ...extra }, devMode).execute().then(() => null, (err: unknown) => err);
  const stdout = logSpy.mock.calls.map((args) => args.map(String).join('\n')).join('\n');
  const stderr = errSpy.mock.calls.map((args) => args.map(String).join('\n')).join('\n');
  const exitCode = exitSpy.mock.calls.length > 0 ? (exitSpy.mock.calls[exitSpy.mock.calls.length - 1][0] as number | undefined) : undefined;
  exitSpy.mockRestore();
  logSpy.mockRestore();
  errSpy.mockRestore();
  if (thrown !== null && !(thrown instanceof ExitSignal)) throw thrown;
  return { exitCode, stdout, stderr, json: stdout.trim().startsWith('{') ? JSON.parse(stdout) : undefined };
}

const folder = (...parts: string[]) => join(process.cwd(), ...parts);
const readJson = (path: string): KeepFile => JSON.parse(readFileSync(path, 'utf-8')) as KeepFile;
const ALL_ANSWERS = { name: 'demo', branch: 'development', protectedAnswer: 'no' } as const;
const fieldNames = (json: Record<string, any> | undefined): string[] => (json?.elicitation.fields as Array<{ name: string }>).map((f) => f.name);

describe('questions left: one INIT_INPUT_REQUIRED form, nothing created or written', () => {
  test('one organization with projects, "Use existing Capy project": asks which existing project only; not the organization or protection', async () => {
    const calls = fakeWorld({ projects: [{ id: 'proj-web', name: 'web', organization_id: ORG.id }] });
    writeFileSync(folder('.env'), `API_KEY=${SENTINEL}\nDB_URL=other\n`, 'utf-8');

    const out = await run({ choice: 'import' });

    expect(out.exitCode).toBe(3);
    expect(out.json).toMatchObject({ ok: false, code: 'INIT_INPUT_REQUIRED' });
    const form = out.json!.elicitation;
    expect(form.kind).toBe('form');
    expect(fieldNames(out.json)).toEqual(['project']);
    expect(form.fields[0].options).toEqual([
      { value: 'proj-web', label: 'web', description: 'Link this folder to it. Its secrets replace this folder\'s variables, and a copy of the old ones is kept' },
    ]);
    expect(form.fields[0].description).toBe('The Capy project this folder links to.');
    expect(form.answer.rerun).toBe('capy --folder . --project <project> --share-setup no --encrypt-env yes --choice import --json');
    expect(form.details).toMatchObject({ org: ORG, variables: 2 });
    expect(form.display).toContain('2 variables here: nothing is pushed');
    expect(form.display).toContain('Acme');
    // Nothing was created, linked or written.
    expect(calls.initializeProject).not.toHaveBeenCalled();
    expect(calls.createBranch).not.toHaveBeenCalled();
    expect(calls.pushSecrets).not.toHaveBeenCalled();
    expect(existsSync(folder('keep.lock'))).toBe(false);
    expect(existsSync(folder('.capy'))).toBe(false);
    expect(readFileSync(folder('.env'), 'utf-8')).toBe(`API_KEY=${SENTINEL}\nDB_URL=other\n`);
    expect(prompts).not.toHaveBeenCalled();
  });

  test('one organization with no projects: the organization and the project are not asked (one possible answer each)', async () => {
    fakeWorld();
    const out = await run();
    expect(out.exitCode).toBe(3);
    expect(fieldNames(out.json)).toEqual(['name', 'branch']);
    expect(out.json!.elicitation.answer.rerun).toBe('capy --folder . --name <name> --branch <branch> --share-setup no --encrypt-env yes --choice new --json');
    const [name, branch] = out.json!.elicitation.fields;
    // The same field names, wording, defaults and rules as `capy project create`.
    expect(name).toMatchObject({ name: 'name', pattern: '^[a-zA-Z0-9-_]+$', question: 'What should the project be called?' });
    expect(branch).toMatchObject({ name: 'branch', question: 'What should its first branch be called?', default: 'development' });
    expect(branch.description).toBe('A Capy branch works like a git branch. Capy branches can be used to set different variables for different environments.');
    // Protection is not asked, so the summary has no Protected row at all (run 18).
    expect(out.json!.elicitation.display).not.toContain('Protected');
  });

  test('only what is unanswered is asked, and the typed answers are repeated in the rerun', async () => {
    fakeWorld();
    const out = await run({ name: 'demo' });
    expect(out.exitCode).toBe(3);
    expect(fieldNames(out.json)).toEqual(['branch']);
    expect(out.json!.elicitation.answer.rerun).toBe('capy --folder . --name demo --branch <branch> --share-setup no --encrypt-env yes --choice new --json');
  });

  test('protection is never asked: without --protected the first branch starts open, as in the terminal (Vincent, 2026-11-27)', async () => {
    const calls = fakeWorld();
    const out = await run({ name: 'demo', branch: 'development' });
    expect(out.exitCode).toBeUndefined();
    expect(calls.createBranch).toHaveBeenCalledWith('proj-new', 'development', false);
    expect(out.json).toMatchObject({ ok: true, created: true, branch: { name: 'development', protected: false } });
  });

  test('under another binary (CAPY_BIN_NAME) the rerun command starts with that binary', async () => {
    fakeWorld();
    const env = spyOn(process, 'env', 'get' as never).mockReturnValue({ ...process.env, CAPY_BIN_NAME: 'capy-staging' } as never);
    const out = await run({ name: 'demo' }).finally(() => env.mockRestore());
    expect(out.exitCode).toBe(3);
    expect(out.json!.elicitation.answer.rerun).toBe('capy-staging --folder . --name demo --branch <branch> --share-setup no --encrypt-env yes --choice new --json');
  });

  test('under capy-dev (no CAPY_BIN_NAME) the rerun command starts with capy-dev', async () => {
    fakeWorld();
    const { CAPY_BIN_NAME: _unset, ...rest } = process.env;
    const env = spyOn(process, 'env', 'get' as never).mockReturnValue(rest as never);
    const out = await run({ name: 'demo' }, {}, true).finally(() => env.mockRestore());
    expect(out.exitCode).toBe(3);
    expect(out.json!.elicitation.answer.rerun).toBe('capy-dev --folder . --name demo --branch <branch> --share-setup no --encrypt-env yes --choice new --json');
  });

  test('several organizations and no --org: the organization is asked first, alone, as options of id and name; no project is looked up', async () => {
    const calls = fakeWorld({ orgs: [ORG, OTHER_ORG] });
    const out = await run();
    expect(out.exitCode).toBe(3);
    expect(out.json).toMatchObject({ code: 'INIT_INPUT_REQUIRED' });
    expect(fieldNames(out.json)).toEqual(['org']);
    expect(out.json!.elicitation.fields[0].options).toEqual([{ value: 'org-1', label: 'Acme', description: 'Set up this folder\'s project in Acme.' }, { value: 'org-2', label: 'Other', description: 'Set up this folder\'s project in Other.' }]);
    expect(out.json!.elicitation.answer.rerun).toBe('capy --folder . --org <org> --share-setup no --encrypt-env yes --choice new --json');
    expect(calls.listProjects).not.toHaveBeenCalled();
    expect(calls.initializeProject).not.toHaveBeenCalled();
  });

  test('the form never carries a value of the .env', async () => {
    fakeWorld({ projects: [{ id: 'proj-web', name: 'web', organization_id: ORG.id }] });
    writeFileSync(folder('.env'), `API_KEY=${SENTINEL}\n`, 'utf-8');
    const out = await run();
    expect(out.stdout).not.toContain(SENTINEL);
    expect(out.stderr).not.toContain(SENTINEL);
  });
});

describe('every answer given: create, then link, then push', () => {
  test('the service calls happen in that order, keep.lock exists before the first branch is made, and the result says what happened', async () => {
    const calls = fakeWorld();
    writeFileSync(folder('.env'), `API_KEY=${SENTINEL}\nDB_URL=two\n`, 'utf-8');

    const out = await run({ ...ALL_ANSWERS, protectedAnswer: 'yes' });

    expect(out.exitCode).toBeUndefined();
    expect(calls.events()).toEqual(['listProjects', 'initializeProject', 'createBranch(keep.lock:true)', 'pushSecrets']);
    expect(calls.createBranch).toHaveBeenCalledWith('proj-new', 'development', true);
    expect(out.json).toEqual({
      ok: true,
      shared_through_git: false,
      created: true,
      org: ORG,
      project: { id: 'proj-new', name: 'demo' },
      branch: { name: 'development', protected: true },
      pushed: 2,
      env_found: true,
      keep_lock_written: true,
      env_encrypted: true,
      setup_choice: 'existing',
      scope: { encrypt: true, discover: true, deployments: true, run_scripts: false },
      run: { command: null, message: SETUP_COPY.run.prefix('capy') },
    });
    expect(readJson(folder('keep.lock'))).toMatchObject({ org_id: 'org-1', project_id: 'proj-new', project_name: 'demo' });
    expect(Object.keys(readJson(folder('keep.lock')).variables).toSorted()).toEqual(['API_KEY', 'DB_URL']);
    expect(readFileSync(folder('.capy', 'branch'), 'utf-8')).toBe('development');
    // The .env is ciphertext now, and no value reached the output.
    expect(readFileSync(folder('.env'), 'utf-8')).not.toContain(SENTINEL);
    expect(out.stdout).not.toContain(SENTINEL);
    expect(out.stderr).not.toContain(SENTINEL);
    // Agent mode never opened a prompt or a browser.
    expect(prompts).not.toHaveBeenCalled();
    expect(calls.authenticate).not.toHaveBeenCalled();
  });

  test('a folder with no .env is set up all the same: project, branch and link, nothing pushed, and the result says so', async () => {
    const calls = fakeWorld();
    const out = await run(ALL_ANSWERS);
    expect(out.exitCode).toBeUndefined();
    expect(out.json).toMatchObject({ ok: true, created: true, pushed: 0, env_found: false });
    expect(calls.pushSecrets).not.toHaveBeenCalled();
    expect(calls.createBranch).toHaveBeenCalledWith('proj-new', 'development', false);
    expect(readJson(folder('keep.lock'))).toMatchObject({ project_id: 'proj-new', variables: {} });
  });

  test('--org picks the organization by name or id, so it is not asked', async () => {
    const calls = fakeWorld({ orgs: [ORG, OTHER_ORG] });
    const out = await run({ ...ALL_ANSWERS, org: 'Acme' });
    expect(out.json).toMatchObject({ ok: true, org: ORG });
    expect(calls.initializeProject).toHaveBeenCalledWith('demo', 'org-1');
    expect(calls.authenticateSilent).toHaveBeenCalledWith('org-1');
  });

  test('an unknown --org is ORG_NOT_FOUND and nothing is created', async () => {
    const calls = fakeWorld({ orgs: [ORG, OTHER_ORG] });
    const out = await run({ ...ALL_ANSWERS, org: 'nope' });
    expect(out.exitCode).toBe(1);
    expect(out.json).toMatchObject({ ok: false, code: 'ORG_NOT_FOUND' });
    expect(calls.initializeProject).not.toHaveBeenCalled();
    expect(existsSync(folder('keep.lock'))).toBe(false);
  });

  test('a name the organization already has is asked again (exit 3, a form for the name with a free default), and nothing is created', async () => {
    const calls = fakeWorld({ projects: [{ id: 'proj-demo', name: 'Demo', organization_id: ORG.id }, { id: 'proj-demo2', name: 'demo-2', organization_id: ORG.id }] });
    const out = await run(ALL_ANSWERS);
    expect(out.exitCode).toBe(3);
    expect(out.json).toMatchObject({ ok: false, code: 'PROJECT_NAME_EXISTS', project: { id: 'proj-demo' } });
    expect(fieldNames(out.json)).toEqual(['name']);
    const field = out.json!.elicitation.fields[0];
    expect(field.default).not.toBe('demo');
    expect(field.default).not.toBe('demo-2');
    expect(out.json!.elicitation.display).toStartWith('demo is taken in this organization. Choose another name.');
    expect(out.json!.elicitation.answer.rerun).toContain('--name <name>');
    expect(calls.initializeProject).not.toHaveBeenCalled();
  });

  test('a name only the service refuses (409, a deleted project\'s name) is asked again too', async () => {
    const calls = fakeWorld();
    calls.initializeProject.mockImplementation(async () => { throw new CapyError('exists', ERROR_CODES.SERVICE_ERROR, { status: 409 }); });
    const out = await run(ALL_ANSWERS);
    expect(out.exitCode).toBe(3);
    expect(out.json).toMatchObject({ ok: false, code: 'PROJECT_NAME_EXISTS' });
    expect(fieldNames(out.json)).toEqual(['name']);
    expect(out.json!.elicitation.fields[0].default).not.toBe('demo');
  });

  test('a name or branch that breaks the rule is refused with its code before the service is asked anything', async () => {
    const calls = fakeWorld();
    const badName = await run({ ...ALL_ANSWERS, name: 'has space' });
    expect(badName.json).toMatchObject({ code: 'PROJECT_NAME_INVALID' });
    const badBranch = await run({ ...ALL_ANSWERS, branch: '.hidden' });
    expect(badBranch.json).toMatchObject({ code: 'BRANCH_NAME_INVALID' });
    const badProtected = await run({ ...ALL_ANSWERS, protectedAnswer: 'maybe' });
    expect(badProtected.json).toMatchObject({ code: 'BRANCH_PROTECTION_INVALID' });
    expect(calls.authenticateSilent).not.toHaveBeenCalled();
    expect(calls.initializeProject).not.toHaveBeenCalled();
  });

  test('--dry-run creates and writes nothing and says what it would do', async () => {
    const calls = fakeWorld();
    const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new ExitSignal(code);
    }) as never);
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    await new CapyCommand({ dryRun: true, setup: { json: true, nonTty: true, agentMode: true, folder: '.', shareAnswer: 'no', encryptAnswer: 'yes', choice: 'new', ...ALL_ANSWERS } }, false).execute();
    const printed = logSpy.mock.calls.map((a) => a.join('\n')).join('\n');
    logSpy.mockRestore();
    exitSpy.mockRestore();
    expect(JSON.parse(printed)).toMatchObject({ ok: true, dry_run: true, project: { name: 'demo' } });
    expect(calls.initializeProject).not.toHaveBeenCalled();
    expect(existsSync(folder('keep.lock'))).toBe(false);
  });
});

describe('an existing project', () => {
  const PROD = [{ name: 'prod', is_protected: false }];
  const PROD_AND_STAGING = [...PROD, { name: 'staging', is_protected: true }];

  test('--project and --branch link the folder to that branch: no project is created, and no branch name is assumed', async () => {
    const calls = fakeWorld({ projects: [{ id: 'proj-web', name: 'web', organization_id: ORG.id }], branches: PROD });
    spyOn(ServiceClient.prototype, 'getDecryptData').mockRejectedValue(
      new CapyError('No secrets', ERROR_CODES.NO_SECRETS, { status: 404 }),
    );
    const read = ServiceClient.prototype.getDecryptData as unknown as ReturnType<typeof spyOn>;
    const out = await run({ project: 'web', branch: 'prod' });
    expect(out.exitCode).toBeUndefined();
    expect(out.json).toMatchObject({ ok: true, created: false, project: { id: 'proj-web', name: 'web' }, branch: { name: 'prod', protected: false }, pushed: 0 });
    expect(read.mock.calls[0]?.[1]).toBe('prod');
    expect(calls.initializeProject).not.toHaveBeenCalled();
    expect(calls.createBranch).not.toHaveBeenCalled();
    expect(readJson(folder('keep.lock'))).toMatchObject({ project_id: 'proj-web' });
    expect(readFileSync(folder('.capy', 'branch'), 'utf-8').trim()).toBe('prod');
  });

  test('--project with no --branch asks which of the project branches, even when it has one: INIT_INPUT_REQUIRED, nothing read or written', async () => {
    fakeWorld({ projects: [{ id: 'proj-web', name: 'web', organization_id: ORG.id }], branches: PROD });
    const read = spyOn(ServiceClient.prototype, 'getDecryptData');
    const out = await run({ project: 'web' });
    expect(out.exitCode).toBe(3);
    expect(out.json).toMatchObject({ ok: false, code: 'INIT_INPUT_REQUIRED' });
    expect(fieldNames(out.json)).toEqual(['branch']);
    const field = out.json!.elicitation.fields[0];
    expect(field.options).toEqual([{ value: 'prod', label: 'prod', description: 'Everyone on the project can use its secrets' }]);
    expect(field.default).toBeUndefined();
    expect(out.json!.elicitation.details).toMatchObject({ project: { id: 'proj-web', name: 'web' }, branches: [{ name: 'prod', protected: false }] });
    expect(out.json!.elicitation.answer.rerun).toContain('--project web --branch <branch> --share-setup no --encrypt-env yes --choice import --json');
    expect(out.json!.elicitation.display).not.toContain('First branch');
    expect(read).not.toHaveBeenCalled();
    expect(existsSync(folder('keep.lock'))).toBe(false);
    expect(existsSync(folder('.capy', 'branch'))).toBe(false);
  });

  test('several branches: the form offers each, and marks the protected one', async () => {
    fakeWorld({ projects: [{ id: 'proj-web', name: 'web', organization_id: ORG.id }], branches: PROD_AND_STAGING });
    const out = await run({ project: 'web' });
    expect(out.json!.elicitation.fields[0].options).toEqual([
      { value: 'prod', label: 'prod', description: 'Everyone on the project can use its secrets' },
      { value: 'staging', label: 'staging (protected)', description: 'Invite-only: only people added to the branch can use its secrets' },
    ]);
  });

  test('the result reports the picked branch\'s own protection, as the form showed it, never null (run 15)', async () => {
    fakeWorld({ projects: [{ id: 'proj-web', name: 'web', organization_id: ORG.id }], branches: PROD_AND_STAGING });
    spyOn(ServiceClient.prototype, 'getDecryptData').mockRejectedValue(new CapyError('No secrets', ERROR_CODES.NO_SECRETS, { status: 404 }));
    const out = await run({ project: 'web', branch: 'staging' });
    expect(out.json).toMatchObject({ ok: true, created: false, branch: { name: 'staging', protected: true } });
  });

  test('--branch the project does not have is BRANCH_NOT_FOUND naming its branches: nothing read or written', async () => {
    fakeWorld({ projects: [{ id: 'proj-web', name: 'web', organization_id: ORG.id }], branches: PROD });
    const read = spyOn(ServiceClient.prototype, 'getDecryptData');
    const out = await run({ project: 'web', branch: 'development' });
    expect(out.exitCode).toBe(1);
    expect(out.json).toMatchObject({ ok: false, code: 'BRANCH_NOT_FOUND', branches: ['prod'] });
    expect(read).not.toHaveBeenCalled();
    expect(existsSync(folder('keep.lock'))).toBe(false);
  });

  test('a project with no branches and no --branch: the form asks for its first branch, as the terminal does; nothing is created (CAP-909)', async () => {
    const calls = fakeWorld({ projects: [{ id: 'proj-web', name: 'web', organization_id: ORG.id }] });
    const out = await run({ project: 'web' });
    expect(out.exitCode).toBe(3);
    expect(out.json).toMatchObject({ ok: false, code: 'INIT_INPUT_REQUIRED' });
    expect(fieldNames(out.json)).toEqual(['branch']);
    const field = out.json!.elicitation.fields[0];
    expect(field.question).toBe(FIRST_BRANCH_QUESTION);
    expect(field.default).toBe('development');
    expect(field.options).toBeUndefined();
    expect(out.json!.elicitation.details).toMatchObject({ project: { id: 'proj-web', name: 'web' } });
    expect(out.json!.elicitation.answer.rerun).toContain('--project web --branch <branch> --share-setup no --encrypt-env yes --choice import --json');
    expect(calls.createBranch).not.toHaveBeenCalled();
    expect(existsSync(folder('keep.lock'))).toBe(false);
  });

  test('a project with no branches and --branch: that branch is created open to the project, then the folder is linked to it (CAP-909)', async () => {
    const calls = fakeWorld({ projects: [{ id: 'proj-web', name: 'web', organization_id: ORG.id }] });
    spyOn(ServiceClient.prototype, 'getDecryptData').mockRejectedValue(
      new CapyError('No secrets', ERROR_CODES.NO_SECRETS, { status: 404 }),
    );
    const out = await run({ project: 'web', branch: 'development' });
    expect(out.exitCode).toBeUndefined();
    expect(calls.createBranch).toHaveBeenCalledWith('proj-web', 'development', false);
    expect(out.json).toMatchObject({ ok: true, created: false, project: { id: 'proj-web', name: 'web' }, branch: { name: 'development' } });
    expect(readJson(folder('keep.lock'))).toMatchObject({ project_id: 'proj-web' });
    expect(readFileSync(folder('.capy', 'branch'), 'utf-8').trim()).toBe('development');
  });

  test('a project with no branches: the form shows that a first branch is made, open to the project', async () => {
    fakeWorld({ projects: [{ id: 'proj-web', name: 'web', organization_id: ORG.id }] });
    const out = await run({ project: 'web' });
    expect(out.json!.elicitation.display).toContain('| First branch |');
    expect(out.json!.elicitation.display).toContain('open to the project');
  });

  test('a project with no branches, and answers given for a new project (--name, --protected): its own first-branch question is asked, nothing is created (CAP-909 review)', async () => {
    const calls = fakeWorld({ projects: [{ id: 'proj-web', name: 'web', organization_id: ORG.id }] });
    const out = await run({ project: 'web', name: 'demo', branch: 'development', protectedAnswer: 'yes' });
    expect(out.exitCode).toBe(3);
    expect(out.json).toMatchObject({ ok: false, code: 'INIT_INPUT_REQUIRED' });
    expect(fieldNames(out.json)).toEqual(['branch']);
    const rerun: string = out.json!.elicitation.answer.rerun;
    expect(rerun).toContain('--project web --branch <branch> --share-setup no --encrypt-env yes --choice import --json');
    expect(rerun).not.toContain('--protected');
    expect(rerun).not.toContain('--name');
    expect(calls.createBranch).not.toHaveBeenCalled();
    expect(existsSync(folder('keep.lock'))).toBe(false);
  });

  test('a project with no branches, --branch and --dry-run: says what would happen, creates nothing', async () => {
    const calls = fakeWorld({ projects: [{ id: 'proj-web', name: 'web', organization_id: ORG.id }] });
    const out = await run({ project: 'web', branch: 'development' }, { dryRun: true });
    expect(out.json).toMatchObject({ ok: true, dry_run: true, branch: { name: 'development' } });
    expect(calls.createBranch).not.toHaveBeenCalled();
    expect(existsSync(folder('keep.lock'))).toBe(false);
  });

  test('a project with no branches, --branch, and not a project admin: FIRST_BRANCH_NEEDS_ADMIN, nothing linked', async () => {
    const calls = fakeWorld({ projects: [{ id: 'proj-web', name: 'web', organization_id: ORG.id }] });
    calls.createBranch.mockImplementation(async () => { throw new CapyError('Forbidden', ERROR_CODES.PERMISSION_DENIED, { status: 403 }); });
    const out = await run({ project: 'web', branch: 'development' });
    expect(out.exitCode).toBe(1);
    expect(out.json).toMatchObject({ ok: false, code: 'FIRST_BRANCH_NEEDS_ADMIN' });
    expect(existsSync(folder('keep.lock'))).toBe(false);
  });

  const WEB = { id: 'proj-web', name: 'web', organization_id: ORG.id };
  /** What the form tells the human about the folder's variables, which the human approves before choosing a project. */
  const variablesRowOf = (display: string): string => display.split('\n').find((line) => line.includes('Variables')) ?? '';

  test('"Use existing Capy project": the summary states what linking does, and choosing an existing project does what it says (secrets: replaced, copy kept, nothing pushed)', async () => {
    const calls = fakeWorld({ projects: [WEB], branches: [{ name: 'development', is_protected: false }] });
    writeFileSync(folder('.env'), `API_KEY=${SENTINEL}\nDB_URL=other\n`, 'utf-8');

    const asked = await run({ choice: 'import' });
    const row = variablesRowOf(asked.json!.elicitation.display);
    // CAP-936: linking an existing project is its own choice, so the summary states only that outcome.
    expect(row).toContain('2 variables here');
    expect(row).not.toContain('to encrypt and push');
    expect(row).toContain('nothing is pushed');
    expect(row).toContain('replace');
    expect(row).toContain('.pre-capy.old');

    const keep = { version: '3.0', org_id: ORG.id, project_id: WEB.id, project_name: WEB.name, variables: {} };
    spyOn(ServiceClient.prototype, 'getDecryptData').mockResolvedValue({
      keep_hash: 'a'.repeat(64),
      keep_file: JSON.stringify(keep),
      env_content: `API_KEY=capy:${deriveResourceId('development', 'API_KEY')}:${Encryptor.encrypt('remote-value', 'a'.repeat(64))}\n`,
    } as never);
    const out = await run({ project: WEB.id, branch: 'development' });

    expect(out.json).toMatchObject({ ok: true, created: false, pushed: 0, pulled: 1 });
    expect(calls.pushSecrets).not.toHaveBeenCalled();
    const env = readFileSync(folder('.env'), 'utf-8');
    expect(env).toContain('API_KEY=capy:');
    expect(env).not.toContain('DB_URL');
    expect(env).not.toContain(SENTINEL);
    const backup = readFileSync(folder('.env.pre-capy.old'), 'utf-8');
    expect(backup).toContain(`# API_KEY=${SENTINEL}`);
    expect(backup).toContain('# DB_URL=other');
  });

  test('with a project to choose, an existing project with no secrets leaves the .env as it is and pushes nothing, as the summary says', async () => {
    const calls = fakeWorld({ projects: [WEB], branches: [{ name: 'development', is_protected: false }] });
    writeFileSync(folder('.env'), `API_KEY=${SENTINEL}\n`, 'utf-8');
    const asked = await run({ choice: 'import' });
    expect(variablesRowOf(asked.json!.elicitation.display)).toContain('nothing is pushed');
    spyOn(ServiceClient.prototype, 'getDecryptData').mockRejectedValue(new CapyError('No secrets', ERROR_CODES.NO_SECRETS, { status: 404 }));
    const out = await run({ project: WEB.id, branch: 'development' });
    expect(out.json).toMatchObject({ ok: true, created: false, pushed: 0 });
    expect(calls.pushSecrets).not.toHaveBeenCalled();
    expect(readFileSync(folder('.env'), 'utf-8')).toBe(`API_KEY=${SENTINEL}\n`);
  });

  test('with no project to choose (a new one), the summary keeps saying only what will be encrypted and pushed', async () => {
    fakeWorld();
    writeFileSync(folder('.env'), `API_KEY=${SENTINEL}\n`, 'utf-8');
    const asked = await run();
    const row = variablesRowOf(asked.json!.elicitation.display);
    expect(row).toContain('1 variable to encrypt and push');
    expect(row).not.toContain('Existing project');
  });

  test('--project that matches nothing is PROJECT_NOT_FOUND and nothing is created', async () => {
    const calls = fakeWorld({ projects: [{ id: 'proj-web', name: 'web', organization_id: ORG.id }] });
    const out = await run({ project: 'api' });
    expect(out.exitCode).toBe(1);
    expect(out.json).toMatchObject({ code: 'PROJECT_NOT_FOUND' });
    expect(calls.initializeProject).not.toHaveBeenCalled();
  });
});

describe('a failed project lookup', () => {
  test('refuses with PROJECT_LOOKUP_FAILED and makes no create call, whatever else was answered', async () => {
    const calls = fakeWorld({ listFails: true });
    const out = await run(ALL_ANSWERS);
    expect(out.exitCode).toBe(1);
    expect(out.json).toMatchObject({ ok: false, code: 'PROJECT_LOOKUP_FAILED', cause: 'NETWORK_ERROR' });
    expect(calls.initializeProject).not.toHaveBeenCalled();
    expect(calls.createBranch).not.toHaveBeenCalled();
    expect(existsSync(folder('keep.lock'))).toBe(false);
  });
});

describe('no session', () => {
  test('refuses with the not-signed-in code and names `capy --remote` as the next command; no browser, no calls', async () => {
    const calls = fakeWorld({ signedIn: false });
    const out = await run(ALL_ANSWERS);
    expect(out.exitCode).toBe(1);
    expect(out.json).toMatchObject({ ok: false, code: 'AUTH_FAILED', reason: 'no_session', next_command: 'capy --remote --json' });
    expect(calls.authenticate).not.toHaveBeenCalled();
    expect(calls.listProjects).not.toHaveBeenCalled();
    expect(calls.initializeProject).not.toHaveBeenCalled();
  });
});

describe('signed in, but no key for the organization here (CAP-1039)', () => {
  afterEach(() => { orgKeyHere = true; });

  test('refuses with ORG_KEYS_MISSING and names `capy pair --json`: a key problem, never a sign-in', async () => {
    orgKeyHere = false;
    const calls = fakeWorld();
    const out = await run(ALL_ANSWERS);
    expect(out.exitCode).toBe(1);
    expect(out.json).toMatchObject({ ok: false, code: 'ORG_KEYS_MISSING', next_command: 'capy pair --json' });
    expect(out.json.reason).toBeUndefined();
    expect(String(out.json.error)).toContain('capy pair');
    expect(calls.authenticate).not.toHaveBeenCalled();
    expect(calls.initializeProject).not.toHaveBeenCalled();
  });
});

describe('a run that stopped after the project was created', () => {
  test('the same command run again finishes the job on the same project: no second project', async () => {
    writeFileSync(folder('.env'), `API_KEY=${SENTINEL}\n`, 'utf-8');
    const first = fakeWorld({ branchFails: true });
    const failed = await run(ALL_ANSWERS);
    expect(failed.exitCode).toBe(1);
    expect(failed.json).toMatchObject({ ok: false, code: 'BRANCH_CREATE_FAILED', project: { id: 'proj-new', name: 'demo' } });
    expect(first.initializeProject).toHaveBeenCalledTimes(1);
    // The folder already names the project, so the next run can find it.
    expect(readJson(folder('keep.lock'))).toMatchObject({ project_id: 'proj-new', project_name: 'demo' });
    expect(readFileSync(folder('.env'), 'utf-8')).toContain(SENTINEL);
    mock.restore();

    const second = fakeWorld();
    const finished = await run(ALL_ANSWERS);
    expect(finished.exitCode).toBeUndefined();
    expect(second.initializeProject).not.toHaveBeenCalled();
    expect(second.createBranch).toHaveBeenCalledWith('proj-new', 'development', false);
    expect(second.pushSecrets).toHaveBeenCalledTimes(1);
    expect(finished.json).toMatchObject({ ok: true, created: false, resumed: true, project: { id: 'proj-new', name: 'demo' }, pushed: 1 });
    expect(readFileSync(folder('.capy', 'branch'), 'utf-8')).toBe('development');
    expect(readFileSync(folder('.env'), 'utf-8')).not.toContain(SENTINEL);
    expect(finished.stdout).not.toContain(SENTINEL);
    expect(finished.stderr).not.toContain(SENTINEL);
  });
});

const readSyncStateFile = (): SyncState => JSON.parse(readFileSync(folder('.capy', 'sync-state'), 'utf-8')) as SyncState;
const MARKER = { org_id: 'org-1', project_id: 'proj-new', branch: 'development', protected: false } as const;
/** What a run must not have printed, on either stream. */
const expectNoLeak = (out: Captured): void => {
  expect(out.stdout).not.toContain(SENTINEL);
  expect(out.stderr).not.toContain(SENTINEL);
};

/** A setup that created the project and linked the folder and then failed on the first branch: the marker is left behind. */
async function strandedSetup(world: World = {}): Promise<void> {
  writeFileSync(folder('.env'), `API_KEY=${SENTINEL}\n`, 'utf-8');
  const first = fakeWorld({ ...world, branchFails: true });
  const failed = await run({ ...ALL_ANSWERS, ...(world.orgs === undefined ? {} : { org: 'Acme' }) });
  expect(failed.json).toMatchObject({ ok: false, code: 'BRANCH_CREATE_FAILED' });
  expect(first.initializeProject).toHaveBeenCalledTimes(1);
  mock.restore();
}

/** The folder, the marker and the .env exactly as a refused rerun must leave them. */
function expectStranded(calls: Calls): void {
  expect(calls.initializeProject).not.toHaveBeenCalled();
  expect(calls.createBranch).not.toHaveBeenCalled();
  expect(calls.pushSecrets).not.toHaveBeenCalled();
  expect(readSyncStateFile().pending_setup).toEqual(MARKER);
  expect(readJson(folder('keep.lock'))).toMatchObject({ project_id: 'proj-new', variables: {} });
  expect(existsSync(folder('.capy', 'branch'))).toBe(false);
  expect(readFileSync(folder('.env'), 'utf-8')).toBe(`API_KEY=${SENTINEL}\n`);
}

describe('the pending-setup marker', () => {
  test('is written when the folder is linked, next to what the sync state already held, and is gone when setup is done', async () => {
    writeFileSync(folder('.env'), `API_KEY=${SENTINEL}\n`, 'utf-8');
    fakeWorld({ branchFails: true });
    await run(ALL_ANSWERS);
    expect(readSyncStateFile()).toMatchObject({ user_id: 'user-1', pending_setup: MARKER });
    mock.restore();

    fakeWorld();
    const finished = await run(ALL_ANSWERS);
    expect(finished.json).toMatchObject({ ok: true, resumed: true });
    expect(readSyncStateFile().pending_setup).toBeUndefined();
    expect(readSyncStateFile().user_id).toBe('user-1');
    expectNoLeak(finished);
  });

  test('a setup that finishes in one run never leaves one', async () => {
    fakeWorld();
    const out = await run(ALL_ANSWERS);
    expect(out.json).toMatchObject({ ok: true, created: true });
    expect(readSyncStateFile().pending_setup).toBeUndefined();
  });

  test('a setup that fails at the push keeps it, so the rerun can finish', async () => {
    writeFileSync(folder('.env'), `API_KEY=${SENTINEL}\n`, 'utf-8');
    const calls = fakeWorld();
    calls.pushSecrets.mockImplementation(async () => {
      throw new CapyError('The service is down', ERROR_CODES.NETWORK_ERROR);
    });
    const failed = await run(ALL_ANSWERS);
    expect(failed.exitCode).toBe(1);
    expect(failed.json).toMatchObject({ ok: false, code: 'NETWORK_ERROR' });
    expect(readSyncStateFile().pending_setup).toEqual(MARKER);
    expectNoLeak(failed);
  });
});

function serveLinkedRemoteValue(): void {
  const branch = 'development';
  const resource_id = deriveResourceId(branch, 'API_KEY');
  const keep = { ...JSON.parse(readFileSync(folder('keep.lock'), 'utf8')), variables: {
    API_KEY: [{ branch, resource_id, value_hash: hashValue('remote-value') }],
  } };
  const line = 'API_KEY=capy:' + resource_id + ':' + Encryptor.encrypt('remote-value', 'a'.repeat(64));
  spyOn(ServiceClient.prototype, 'getDecryptData').mockResolvedValue({
    keep_hash: SyncEngine.computeKeepHash(keep, branch), keep_file: JSON.stringify(keep), env_content: line,
  } as never);
}

describe('a normal sync does not carry the marker forward', () => {
  test('a setup finished by hand with bare capy leaves no marker behind', async () => {
    writeFileSync(folder('.env'), `API_KEY=${SENTINEL}\n`, 'utf-8');
    const first = fakeWorld();
    first.pushSecrets.mockImplementation(async () => {
      throw new CapyError('The service is down', ERROR_CODES.NETWORK_ERROR);
    });
    await run(ALL_ANSWERS);
    expect(readSyncStateFile().pending_setup).toEqual(MARKER);
    mock.restore();

    fakeWorld();
    spyOn(AuthService.prototype, 'getToken').mockReturnValue('token');
    serveLinkedRemoteValue();
    rmSync(folder('.env'), { force: true });
    const recovered = await run({});
    expect(recovered.exitCode ?? 0).toBe(0);
    expect(new FileManager(process.cwd()).decryptValue(new FileManager(process.cwd()).readEnvFile().API_KEY, 'a'.repeat(64))).toBe('remote-value');
    expect(readSyncStateFile().pending_setup).toBeUndefined();
  });
});

describe('a normal sync from the menu does not carry the marker forward', () => {
  test('retrieving the remote values in a terminal clears a stranded marker', async () => {
    writeFileSync(folder('.env'), `API_KEY=${SENTINEL}\n`, 'utf-8');
    const first = fakeWorld();
    first.pushSecrets.mockImplementation(async () => {
      throw new CapyError('The service is down', ERROR_CODES.NETWORK_ERROR);
    });
    await run(ALL_ANSWERS);
    expect(readSyncStateFile().pending_setup).toEqual(MARKER);
    mock.restore();

    fakeWorld();
    spyOn(AuthService.prototype, 'getToken').mockReturnValue('token');
    serveLinkedRemoteValue();
    prompts.mockImplementation(() => Promise.resolve({ choice: 'remote' }));
    const log = spyOn(console, 'log').mockImplementation(() => {});
    const err = spyOn(console, 'error').mockImplementation(() => {});
    const exit = spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new ExitSignal(code); }) as never);
    await new CapyCommand({}, false).execute().catch((e: unknown) => (e instanceof ExitSignal ? undefined : Promise.reject(e))).finally(() => {
      exit.mockRestore();
      log.mockRestore();
      err.mockRestore();
    });
    expect(prompts).toHaveBeenCalledTimes(1);
    expect(readSyncStateFile().pending_setup).toBeUndefined();
  });
});

describe('a linked folder with no marker is a healthy project', () => {
  test('the same --name, --branch and --protected are not a resume: it syncs as it always has, creates and pushes nothing, and says the flags were not applied', async () => {
    writeFileSync(folder('.env'), `API_KEY=${SENTINEL}\n`, 'utf-8');
    fakeWorld();
    await run(ALL_ANSWERS);
    expect(readSyncStateFile().pending_setup).toBeUndefined();
    mock.restore();

    const calls = fakeWorld();
    const sync = spyOn(CapyCommand.prototype as unknown as { syncProject: () => Promise<string> }, 'syncProject').mockResolvedValue('up-to-date');
    const before = readFileSync(folder('keep.lock'), 'utf-8');
    const out = await run(ALL_ANSWERS);

    expect(out.exitCode).toBeUndefined();
    expect(sync).toHaveBeenCalledTimes(1);
    expect(calls.initializeProject).not.toHaveBeenCalled();
    expect(calls.listBranches).not.toHaveBeenCalled();
    expect(calls.createBranch).not.toHaveBeenCalled();
    expect(calls.pushSecrets).not.toHaveBeenCalled();
    expect(readFileSync(folder('keep.lock'), 'utf-8')).toBe(before);
    expect(out.json).toEqual({ ok: true, ignored_flags: ['--name', '--branch', '--protected'] });
    expectNoLeak(out);
  });

  test('a different --branch on a healthy project creates no branch either', async () => {
    fakeWorld();
    await run(ALL_ANSWERS);
    mock.restore();

    const calls = fakeWorld();
    spyOn(CapyCommand.prototype as unknown as { syncProject: () => Promise<string> }, 'syncProject').mockResolvedValue('up-to-date');
    const out = await run({ name: 'demo', branch: 'feature', protectedAnswer: 'yes', org: 'Acme' });
    expect(calls.createBranch).not.toHaveBeenCalled();
    expect(calls.listBranches).not.toHaveBeenCalled();
    expect(out.json).toEqual({ ok: true, ignored_flags: ['--org', '--name', '--branch', '--protected'] });
  });

  test('no setup flags: nothing extra is printed', async () => {
    fakeWorld();
    await run(ALL_ANSWERS);
    mock.restore();
    fakeWorld();
    spyOn(CapyCommand.prototype as unknown as { syncProject: () => Promise<string> }, 'syncProject').mockResolvedValue('up-to-date');
    const out = await run({});
    expect(out.stdout).toBe('');
  });

  test('a marker that names another project than keep.lock does is stale: the normal sync, nothing created', async () => {
    fakeWorld();
    await run(ALL_ANSWERS);
    mock.restore();
    const fm = new FileManager(process.cwd());
    fm.writeSyncState({ ...readSyncStateFile(), pending_setup: { ...MARKER, project_id: 'proj-other' } });

    const calls = fakeWorld();
    const sync = spyOn(CapyCommand.prototype as unknown as { syncProject: () => Promise<string> }, 'syncProject').mockResolvedValue('up-to-date');
    const out = await run(ALL_ANSWERS);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(calls.createBranch).not.toHaveBeenCalled();
    expect(calls.pushSecrets).not.toHaveBeenCalled();
    expect(out.json).toMatchObject({ ok: true, ignored_flags: ['--name', '--branch', '--protected'] });
  });
});

describe('a marker and answers that differ from it: refused, nothing changed', () => {
  test('--org naming another organization (by name) is SETUP_PENDING_MISMATCH', async () => {
    await strandedSetup({ orgs: [ORG, OTHER_ORG] });
    const calls = fakeWorld({ orgs: [ORG, OTHER_ORG] });
    const out = await run({ ...ALL_ANSWERS, org: 'Other' });
    expect(out.exitCode).toBe(1);
    expect(out.json).toMatchObject({ ok: false, code: 'SETUP_PENDING_MISMATCH', differs: ['--org'], project: { id: 'proj-new', name: 'demo' } });
    expectStranded(calls);
    expectNoLeak(out);
  });

  test('--org naming another organization (by id), or one that does not exist, is refused the same way', async () => {
    await strandedSetup({ orgs: [ORG, OTHER_ORG] });
    const calls = fakeWorld({ orgs: [ORG, OTHER_ORG] });
    const byId = await run({ ...ALL_ANSWERS, org: 'org-2' });
    expect(byId.json).toMatchObject({ code: 'SETUP_PENDING_MISMATCH', differs: ['--org'] });
    const unknown = await run({ ...ALL_ANSWERS, org: 'nope' });
    expect(unknown.json).toMatchObject({ code: 'SETUP_PENDING_MISMATCH', differs: ['--org'] });
    expectStranded(calls);
    expectNoLeak(byId);
    expectNoLeak(unknown);
  });

  test('--org naming another organization is refused even when it is the only setup flag, or comes with only --name', async () => {
    await strandedSetup({ orgs: [ORG, OTHER_ORG] });
    const calls = fakeWorld({ orgs: [ORG, OTHER_ORG] });
    const sync = spyOn(CapyCommand.prototype as unknown as { syncProject: () => Promise<string> }, 'syncProject').mockResolvedValue('up-to-date');
    const alone = await run({ org: 'Other' });
    expect(alone.exitCode).toBe(1);
    expect(alone.json).toMatchObject({ ok: false, code: 'SETUP_PENDING_MISMATCH', differs: ['--org'], project: { id: 'proj-new', name: 'demo' } });
    const withName = await run({ org: 'Other', name: 'demo' });
    expect(withName.json).toMatchObject({ ok: false, code: 'SETUP_PENDING_MISMATCH', differs: ['--org'] });
    expect(sync).not.toHaveBeenCalled();
    expectStranded(calls);
    expectNoLeak(alone);
    expectNoLeak(withName);
  });

  test('the right --org alone is not a resume: the folder syncs as before, the flag is reported as not applied, the marker stays', async () => {
    await strandedSetup({ orgs: [ORG, OTHER_ORG] });
    const calls = fakeWorld({ orgs: [ORG, OTHER_ORG] });
    const sync = spyOn(CapyCommand.prototype as unknown as { syncProject: () => Promise<string> }, 'syncProject').mockResolvedValue('up-to-date');
    const out = await run({ org: 'Acme' });
    expect(out.exitCode).toBeUndefined();
    expect(sync).toHaveBeenCalledTimes(1);
    expect(out.json).toEqual({ ok: true, ignored_flags: ['--org'] });
    expectStranded(calls);
  });

  test('the same organization, by name or by id, is the resume', async () => {
    await strandedSetup({ orgs: [ORG, OTHER_ORG] });
    const byName = fakeWorld({ orgs: [ORG, OTHER_ORG] });
    const out = await run({ ...ALL_ANSWERS, org: 'acme' });
    expect(out.json).toMatchObject({ ok: true, resumed: true });
    expect(byName.initializeProject).not.toHaveBeenCalled();
    expect(readSyncStateFile().pending_setup).toBeUndefined();
    expectNoLeak(out);
  });

  test('a different --branch is refused', async () => {
    await strandedSetup();
    const calls = fakeWorld();
    const out = await run({ ...ALL_ANSWERS, branch: 'main' });
    expect(out.exitCode).toBe(1);
    expect(out.json).toMatchObject({ ok: false, code: 'SETUP_PENDING_MISMATCH', differs: ['--branch'], branch: { name: 'development', protected: false } });
    expectStranded(calls);
    expectNoLeak(out);
  });

  test('a different --protected is refused', async () => {
    await strandedSetup();
    const calls = fakeWorld();
    const out = await run({ ...ALL_ANSWERS, protectedAnswer: 'yes' });
    expect(out.exitCode).toBe(1);
    expect(out.json).toMatchObject({ ok: false, code: 'SETUP_PENDING_MISMATCH', differs: ['--protected'] });
    expectStranded(calls);
    expectNoLeak(out);
  });

  test('--no-encrypt-env on a setup that stopped after the project was made is refused, never pushed', async () => {
    await strandedSetup();
    const calls = fakeWorld();
    const out = await run({ ...ALL_ANSWERS, encryptAnswer: 'no' });
    expect(out.exitCode).toBe(1);
    expect(out.json).toMatchObject({ ok: false, code: 'SETUP_PENDING_MISMATCH', differs: ['--encrypt-env'] });
    expectStranded(calls);
    expectNoLeak(out);
  });

  test('several differences are all named, and an unknown --protected word is a difference too', async () => {
    await strandedSetup();
    const calls = fakeWorld();
    const out = await run({ ...ALL_ANSWERS, branch: 'main', protectedAnswer: 'maybe' });
    expect(out.json).toMatchObject({ code: 'SETUP_PENDING_MISMATCH', differs: ['--branch', '--protected'] });
    expectStranded(calls);
    expectNoLeak(out);
  });

  test('a different --name or --project is refused too', async () => {
    await strandedSetup();
    const calls = fakeWorld();
    const name = await run({ ...ALL_ANSWERS, name: 'other' });
    expect(name.json).toMatchObject({ code: 'SETUP_PENDING_MISMATCH', differs: ['--name'] });
    const project = await run({ ...ALL_ANSWERS, project: 'web' });
    expect(project.json).toMatchObject({ code: 'SETUP_PENDING_MISMATCH', differs: ['--project'] });
    expectStranded(calls);
    expectNoLeak(name);
    expectNoLeak(project);
  });

  test('the answers that agree finish the setup on the same project and clear the marker', async () => {
    await strandedSetup();
    const calls = fakeWorld();
    const out = await run({ ...ALL_ANSWERS, project: 'new' });
    expect(out.exitCode).toBeUndefined();
    expect(out.json).toMatchObject({ ok: true, created: false, resumed: true, project: { id: 'proj-new', name: 'demo' }, branch: { name: 'development', protected: false }, pushed: 1 });
    expect(calls.initializeProject).not.toHaveBeenCalled();
    expect(calls.createBranch).toHaveBeenCalledTimes(1);
    expect(calls.pushSecrets).toHaveBeenCalledTimes(1);
    expect(readSyncStateFile().pending_setup).toBeUndefined();
    expectNoLeak(out);
  });

  test('a marker with no setup flags at all is not a resume: the folder syncs as before and the marker stays', async () => {
    await strandedSetup();
    const calls = fakeWorld();
    const sync = spyOn(CapyCommand.prototype as unknown as { syncProject: () => Promise<string> }, 'syncProject').mockResolvedValue('up-to-date');
    const out = await run({});
    expect(sync).toHaveBeenCalledTimes(1);
    expect(calls.createBranch).not.toHaveBeenCalled();
    expect(calls.pushSecrets).not.toHaveBeenCalled();
    expect(out.stdout).toBe('');
    expect(readSyncStateFile().pending_setup).toEqual(MARKER);
  });
});

describe('agent mode: a failure the setup steps did not code still ends as coded JSON', () => {
  test('a plain error from a read is a coded refusal, not a stack or prose', async () => {
    await strandedSetup();
    fakeWorld();
    spyOn(FileManager.prototype, 'readEnvMeta').mockImplementation(() => {
      throw new Error('disk exploded');
    });
    const out = await run(ALL_ANSWERS);
    expect(out.exitCode).toBe(1);
    expect(out.json).toMatchObject({ ok: false, code: 'SERVICE_ERROR' });
    expect(typeof out.json!.error).toBe('string');
    expectNoLeak(out);
  });

  test('a CapyError keeps its own code', async () => {
    await strandedSetup();
    fakeWorld();
    spyOn(FileManager.prototype, 'readEnvMeta').mockImplementation(() => {
      throw new CapyError('Cannot read the file', ERROR_CODES.PERMISSION_DENIED);
    });
    const out = await run(ALL_ANSWERS);
    expect(out.exitCode).toBe(1);
    expect(out.json).toMatchObject({ ok: false, code: 'PERMISSION_DENIED' });
    expectNoLeak(out);
  });

  test('the same on a folder that is not a project yet (the organization key lookup)', async () => {
    fakeWorld();
    spyOn(ProjectManager.prototype, 'readSyncState').mockImplementationOnce(() => null).mockImplementationOnce(() => null).mockImplementation(() => {
      throw new Error('state unreadable');
    });
    const out = await run(ALL_ANSWERS);
    expect(out.exitCode).toBe(1);
    expect(out.json).toMatchObject({ ok: false, code: 'SERVICE_ERROR' });
  });
});

describe('agent mode: a keep.lock that cannot be read', () => {
  test('is a coded refusal on stdout with the error\'s own code, never an error screen', async () => {
    writeFileSync(folder('keep.lock'), '{not json', 'utf-8');
    fakeWorld();
    const out = await run(ALL_ANSWERS);
    expect(out.exitCode).toBe(1);
    expect(out.json).toMatchObject({ ok: false });
    expect(out.json!.code).toBe('INVALID_FORMAT');
    expect(out.stdout).not.toContain('\u001b[');
    expect(out.stdout.trim().startsWith('{')).toBe(true);
  });
});

describe('terminal mode (no setup flags)', () => {
  const runSetup = (command: CapyCommand): Promise<void> =>
    (command as unknown as { runInitialization: () => Promise<void> }).runInitialization();

  /** What the person "types" in the terminal, keyed by the prompt's `name`. */
  function fakeTerminal() {
    prompts.mockImplementation((questions: unknown) => {
      const name = (questions as Array<{ name: string }>)[0].name;
      if (name === 'orgId') return Promise.resolve({ orgId: 'org-1' });
      if (name === 'initialBranchChoice') return Promise.resolve({ initialBranchChoice: 'development' });
      if (name === 'confirmEncrypt') return Promise.resolve({ confirmEncrypt: true });
      return Promise.resolve({});
    });
    return spyOn(PromptEngine.prototype, 'promptForProjectName').mockResolvedValue('demo');
  }

  function fakeTerminalWorld() {
    spyOn(AuthService.prototype, 'authenticate').mockResolvedValue({
      success: true, user_id: 'user-1', user_email: 'dev@example.com', organization_id: 'org-1', organizations: [ORG, OTHER_ORG], _auth_method: 'oauth',
    } as never);
    spyOn(ServiceClient.prototype, 'listProjects').mockResolvedValue([]);
    spyOn(ServiceClient.prototype, 'initializeProject').mockResolvedValue({ org_id: 'org-1', project_id: 'proj-1', project_name: 'demo', created: true });
    return spyOn(ServiceClient.prototype, 'createBranch').mockResolvedValue({ id: 'b1', name: 'development', project_id: 'proj-1', is_protected: false } as never);
  }

  test('with no flags it asks the organization, the Set up step, the name and the branch; the encrypt confirm is not asked again', async () => {
    fakeTerminal();
    const setUp = spyOn(CapyCommand.prototype as any, 'resolveSetUpScreen').mockResolvedValue({ choice: 'new', discover: true, deployments: true });
    const name = spyOn(PromptEngine.prototype, 'promptForProjectName').mockResolvedValue('demo');
    const createBranch = fakeTerminalWorld();
    const log = spyOn(console, 'log').mockImplementation(() => {});
    await runSetup(new CapyCommand({}, false)).finally(() => log.mockRestore());
    const asked = prompts.mock.calls.map(([q]) => (q as Array<{ name: string }>)[0].name);
    expect(asked).toEqual(['orgId', 'initialBranchChoice']);
    expect(setUp).toHaveBeenCalledTimes(1);
    expect(name).toHaveBeenCalledTimes(1);
    expect(createBranch).toHaveBeenCalledWith('proj-1', 'development', false);
  });

  test('CAP-960: the Set up screen offers the scripts row, and a yes wraps them once setup is done and says how to run the app', async () => {
    fakeTerminal();
    writeFileSync(folder('package.json'), `${JSON.stringify({ scripts: { dev: 'next dev', build: 'next build' } }, null, 2)}\n`);
    const setUp = spyOn(CapyCommand.prototype as any, 'resolveSetUpScreen').mockResolvedValue({ choice: 'new', discover: true, deployments: true, runScripts: true });
    fakeTerminalWorld();
    const lines: string[] = [];
    const log = spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.join(' ')); });
    const init = (command: CapyCommand) => (command as unknown as { initializeProject: (share: boolean) => Promise<void> }).initializeProject(false);
    await init(new CapyCommand({}, false)).finally(() => log.mockRestore());
    expect(setUp).toHaveBeenCalledWith(expect.objectContaining({ scripts: ['dev'], bin: 'capy' }));
    expect(readJson(folder('package.json')).scripts).toEqual({ dev: 'capy run -- next dev', build: 'next build' });
    const text = lines.join('\n').replace(/\x1b\[[0-9;]*m/g, '');
    expect(text).toContain(SETUP_COPY.run.wrapped(['dev'], 'capy'));
    expect(text).toContain('npm run dev');
  });

  test('each flag answers its prompt and that prompt is skipped', async () => {
    fakeTerminal();
    const name = spyOn(PromptEngine.prototype, 'promptForProjectName').mockResolvedValue('never-asked');
    const createBranch = fakeTerminalWorld();
    const initializeProject = spyOn(ServiceClient.prototype, 'initializeProject').mockResolvedValue({ org_id: 'org-2', project_id: 'proj-1', project_name: 'typed', created: true });
    spyOn(AuthService.prototype, 'refreshWithCredentials').mockResolvedValue({ success: true } as never);
    const log = spyOn(console, 'log').mockImplementation(() => {});
    const setup: SetupOptions = { json: false, nonTty: false, agentMode: false, org: 'Other', name: 'typed', branch: 'main', protectedAnswer: 'yes', choice: 'new' };
    await runSetup(new CapyCommand({ setup }, false)).finally(() => log.mockRestore());
    expect(prompts).not.toHaveBeenCalled();
    expect(name).not.toHaveBeenCalled();
    expect(initializeProject).toHaveBeenCalledWith('typed', 'org-2');
    expect(createBranch).toHaveBeenCalledWith('proj-1', 'main', true);
  });
});

describe('which folder, and this folder only or shared through Git (spec 3l, CAP-909)', () => {
  /** The commits that touched keep.lock; none in a repository with no commit yet. */
  const gitCommits = (): string => {
    try {
      return execFileSync('git', ['log', '--oneline', '--', 'keep.lock'], { cwd: process.cwd(), encoding: 'utf-8', stdio: 'pipe' });
    } catch {
      return '';
    }
  };
  const configureGitUser = (): void => {
    execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: process.cwd() });
    execFileSync('git', ['config', 'user.name', 'Dev'], { cwd: process.cwd() });
    // The test's own repository: no hook from the machine's global Git config applies to its commits.
    execFileSync('git', ['config', 'core.hooksPath', '/dev/null'], { cwd: process.cwd() });
  };

  test('no --folder: the folder is asked first and alone, before sign-in, with this folder, every project subfolder, and Other', async () => {
    const calls = fakeWorld();
    mkdirSync(folder('api'));
    writeFileSync(folder('api', 'package.json'), '{}', 'utf-8');
    mkdirSync(folder('web'));
    writeFileSync(folder('web', '.env'), 'A=1\n', 'utf-8');
    mkdirSync(folder('zzz'));
    writeFileSync(folder('zzz', 'go.mod'), 'module x\n', 'utf-8');
    mkdirSync(folder('docs'));
    mkdirSync(folder('node_modules'));
    writeFileSync(folder('node_modules', 'package.json'), '{}', 'utf-8');

    const out = await run({ folder: undefined, shareAnswer: undefined, encryptAnswer: undefined });

    expect(out.exitCode).toBe(3);
    expect(out.json).toMatchObject({ code: 'INIT_INPUT_REQUIRED' });
    expect(fieldNames(out.json)).toEqual(['folder']);
    const [field] = out.json!.elicitation.fields;
    expect(field.question).toBe('Which folder contains your project?');
    expect(field.other).toBe(true);
    expect(field.options).toEqual([
      { value: '.', label: 'Use this folder', description: `The folder Capy is running in: ${process.cwd()}.` },
      // A folder with a .env comes first (run 17), and each says what it holds.
      { value: 'web', label: 'web/', description: 'Has a .env' },
      { value: 'api', label: 'api/', description: 'Has a package.json, no .env' },
      { value: 'zzz', label: 'zzz/', description: 'Has a go.mod, no .env' },
    ]);
    expect(new RegExp(field.pattern).test('apps/web')).toBe(true);
    expect(new RegExp(field.pattern).test('a b; rm -rf')).toBe(false);
    expect(out.json!.elicitation.answer.rerun).toBe('capy --folder <folder> --choice new --json');
    expect(calls.authenticateSilent).not.toHaveBeenCalled();
    expect(existsSync(folder('keep.lock'))).toBe(false);
  });

  test('in Git, with every other answer given and no --share-setup: only the sharing question is asked, with the terminal\'s choices and descriptions', async () => {
    const calls = fakeWorld();
    const out = await run({ ...ALL_ANSWERS, shareAnswer: undefined });
    expect(out.exitCode).toBe(3);
    expect(fieldNames(out.json)).toEqual(['share']);
    const [field] = out.json!.elicitation.fields;
    expect(field.question).toBe('How should Capy keep this project in sync across users and devices?');
    expect(field.default).toBeUndefined();
    expect(field.options).toEqual([
      { value: 'no', label: 'Sync through Capy', description: "Capy keeps this project's setup in sync. It isn't committed to Git, so a teammate setting up their own copy of the code picks this project in Capy." },
      { value: 'yes', label: 'Sync through Capy and Git', description: "Capy's setup is also committed to Git (and, on GitHub, opened as a pull request), so every copy of the code points to the same Capy project and secret versions without picking it." },
    ]);
    expect(out.json!.elicitation.answer.rerun).toBe('capy --folder . --name demo --branch development --protected no --share-setup <share> --encrypt-env yes --choice new --json');
    expect(calls.initializeProject).not.toHaveBeenCalled();
    expect(existsSync(folder('keep.lock'))).toBe(false);
  });

  test('in Git, with project questions left: sharing is asked last in the same form', async () => {
    fakeWorld();
    const out = await run({ shareAnswer: undefined });
    expect(fieldNames(out.json)).toEqual(['name', 'branch', 'share']);
    expect(out.json!.elicitation.answer.rerun).toBe('capy --folder . --name <name> --branch <branch> --share-setup <share> --encrypt-env yes --choice new --json');
  });

  test('outside Git: sharing is not asked, and keep.lock stays in this folder', async () => {
    rmSync(folder('.git'), { recursive: true, force: true });
    const calls = fakeWorld();
    const out = await run({ ...ALL_ANSWERS, shareAnswer: undefined });
    expect(out.exitCode).toBeUndefined();
    expect(out.json).toMatchObject({ ok: true, created: true, shared_through_git: false });
    expect(calls.initializeProject).toHaveBeenCalled();
    expect(readFileSync(folder('.gitignore'), 'utf-8')).toContain('/keep.lock');
  });

  test('CAP-954: --share-setup yes in agent mode commits nothing: the result hands the agent the git action', async () => {
    configureGitUser();
    fakeWorld();
    const out = await run({ ...ALL_ANSWERS, shareAnswer: 'yes' });
    expect(out.exitCode).toBeUndefined();
    expect(out.json).toMatchObject({ ok: true, created: true, shared_through_git: true });
    expect(readFileSync(folder('.gitignore'), 'utf-8').split('\n')).not.toContain('/keep.lock');
    expect(gitCommits()).toBe('');
    const action = out.json!.git as { folder: string; files: string[]; commit_message: string; branch: string; pull_request: unknown; instructions: string; commands: string[] };
    expect(action.folder).toBe(process.cwd());
    expect(action.files).toEqual(['keep.lock', '.gitignore']);
    expect(action.commit_message).toBe('Set up Capy for this project');
    expect(action.branch).toMatch(/^capy\/setup-/);
    expect(action.commands).toEqual(['git add -- keep.lock .gitignore', 'git commit --only -m "Set up Capy for this project" -- keep.lock .gitignore']);
    expect(existsSync(folder('.capy/pending-pr'))).toBe(false);
    expect(out.json).not.toHaveProperty('pull_request_pending');
  });

  test('CAP-954: with an origin the git action carries the pull request; --pr no leaves it out', async () => {
    configureGitUser();
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/web.git'], { cwd: process.cwd() });
    fakeWorld();
    const out = await run({ ...ALL_ANSWERS, shareAnswer: 'yes' });
    const action = out.json!.git as { pull_request: { title: string; body: string } | null; instructions: string };
    expect(action.pull_request).toEqual({ title: SETUP_COPY.github.prTitle, body: SETUP_COPY.github.prBody('keep.lock', '.gitignore') });
    expect(action.instructions).toBe(SETUP_COPY.github.agent.instructions);
    expect(gitCommits()).toBe('');
  });

  test('CAP-954: --pr no: the git action is a commit only, with no pull request', async () => {
    configureGitUser();
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/web.git'], { cwd: process.cwd() });
    fakeWorld();
    const out = await run({ ...ALL_ANSWERS, shareAnswer: 'yes', prAnswer: 'no' });
    expect(out.json).toMatchObject({ ok: true, shared_through_git: true, git: { pull_request: null, instructions: SETUP_COPY.github.agent.instructionsNoPr } });
    expect(gitCommits()).toBe('');
  });

  test('CAP-948: a .gitignore holding the user\'s own edits stays out of the git action, with a warning and a next step', async () => {
    configureGitUser();
    writeFileSync(folder('.gitignore'), 'node_modules\n');
    execFileSync('git', ['add', '.gitignore'], { cwd: process.cwd() });
    execFileSync('git', ['commit', '-q', '-m', 'ignore'], { cwd: process.cwd() });
    writeFileSync(folder('.gitignore'), 'node_modules\ndist\n');
    fakeWorld();
    const out = await run({ ...ALL_ANSWERS, shareAnswer: 'yes' });
    expect(out.json).toMatchObject({ ok: true, shared_through_git: true, git: { files: ['keep.lock'] } });
    expect(out.json!.warnings).toContainEqual(expect.objectContaining({ code: 'GITIGNORE_NOT_COMMITTED', next: expect.any(String) }));
    expect(gitCommits()).not.toContain('Set up Capy for this project');
  });

  test('CAP-960: package.json\'s local scripts start with capy run, and a shared setup hands package.json to the agent with keep.lock', async () => {
    configureGitUser();
    writeFileSync(folder('package.json'), `${JSON.stringify({ name: 'web', scripts: { dev: 'next dev', build: 'next build', e2e: 'a && b' } }, null, 2)}\n`);
    execFileSync('git', ['add', 'package.json'], { cwd: process.cwd() });
    execFileSync('git', ['commit', '-q', '-m', 'pkg'], { cwd: process.cwd() });
    fakeWorld();
    const out = await run({ ...ALL_ANSWERS, shareAnswer: 'yes', runScriptsAnswer: 'yes' });
    expect(readJson(folder('package.json')).scripts).toEqual({ dev: 'capy run -- next dev', build: 'next build', e2e: 'a && b' });
    expect(out.json).toMatchObject({
      ok: true,
      scope: { run_scripts: true },
      scripts: { file: 'package.json', wrapped: ['dev'], skipped: [{ name: 'e2e', reason: 'shell_chain' }] },
      run: { command: 'npm run dev', message: SETUP_COPY.run.wrapped(['dev'], 'capy') },
      git: { files: ['keep.lock', '.gitignore', 'package.json'] },
    });
    expect(gitCommits()).not.toContain('Set up Capy for this project');
  });

  test('CAP-960: without --run-scripts yes package.json is never changed (no silent default)', async () => {
    const text = `${JSON.stringify({ scripts: { dev: 'next dev' } }, null, 2)}\n`;
    writeFileSync(folder('package.json'), text);
    fakeWorld();
    const out = await run({ ...ALL_ANSWERS, shareAnswer: 'no' });
    expect(readFileSync(folder('package.json'), 'utf-8')).toBe(text);
    expect(out.json).toMatchObject({ ok: true, scope: { run_scripts: false }, scripts: { wrapped: [] } });
  });

  test('CAP-960: --run-scripts no leaves package.json as it is and says to start the app with capy run', async () => {
    const text = `${JSON.stringify({ scripts: { dev: 'next dev' } }, null, 2)}\n`;
    writeFileSync(folder('package.json'), text);
    fakeWorld();
    const out = await run({ ...ALL_ANSWERS, shareAnswer: 'no', runScriptsAnswer: 'no' });
    expect(readFileSync(folder('package.json'), 'utf-8')).toBe(text);
    expect(out.json).toMatchObject({ ok: true, scripts: { wrapped: [] }, run: { command: 'capy run -- npm run dev' } });
  });

  test('"Skip for now" sends the values to Capy and writes keep.lock, but the .env keeps them in plain text with only its header added', async () => {
    writeFileSync(folder('package.json'), `${JSON.stringify({ scripts: { dev: 'next dev' } }, null, 2)}\n`);
    writeFileSync(folder('.env'), `# mine\nAPI_KEY=${SENTINEL}\nDB_URL="two words"\n`, 'utf-8');
    const calls = fakeWorld();
    const out = await run({ ...ALL_ANSWERS, manageAnswer: 'yes', shareAnswer: 'no', runScriptsAnswer: 'no' });
    expect(calls.events()).toContain('pushSecrets');
    expect(out.json).toMatchObject({ scope: { encrypt: false } });
    expect(existsSync(folder('keep.lock'))).toBe(true);
    expect(readFileSync(folder('.env'), 'utf-8')).toBe(`# capy:org_id=${ORG.id}\n# capy:project_id=proj-new\n# capy:branch=development\n\n# mine\nAPI_KEY=${SENTINEL}\nDB_URL="two words"\n`);
    expect(out.json).toMatchObject({ ok: true, pushed: 2, env_encrypted: false, keep_lock_written: true, run: { command: null, message: SETUP_COPY.run.plain } });
    expect(readdirSync(process.cwd()).some((name) => name.startsWith('.env.') && name !== '.env.example')).toBe(false);
  });

  test('--no-run-scripts outside Keep only leaves package.json alone: the .env is still encrypted', async () => {
    writeFileSync(folder('package.json'), `${JSON.stringify({ scripts: { dev: 'next dev' } }, null, 2)}\n`);
    writeFileSync(folder('.env'), `API_KEY=${SENTINEL}\n`, 'utf-8');
    fakeWorld();
    const out = await run({ ...ALL_ANSWERS, shareAnswer: 'no', runScriptsAnswer: 'no' });
    expect(readFileSync(folder('.env'), 'utf-8')).not.toContain(SENTINEL);
    expect(out.json).toMatchObject({ ok: true, env_encrypted: true, scope: { encrypt: true } });
  });

  test('"Yes, update my app" encrypts the .env as before', async () => {
    writeFileSync(folder('package.json'), `${JSON.stringify({ scripts: { dev: 'next dev' } }, null, 2)}\n`);
    writeFileSync(folder('.env'), `API_KEY=${SENTINEL}\n`, 'utf-8');
    fakeWorld();
    const out = await run({ ...ALL_ANSWERS, shareAnswer: 'no', runScriptsAnswer: 'yes' });
    expect(readFileSync(folder('.env'), 'utf-8')).not.toContain(SENTINEL);
    expect(out.json).toMatchObject({ ok: true, env_encrypted: true });
  });

  test('CAP-960: the Set up step asks run_scripts only when package.json has scripts to wrap, naming them in details', async () => {
    writeFileSync(folder('package.json'), JSON.stringify({ scripts: { dev: 'next dev', test: 'vitest', build: 'next build' } }));
    fakeWorld();
    const out = await run({ choice: undefined, shareAnswer: 'no' });
    const field = (out.json!.elicitation.fields as { name: string; description: string; default: string }[]).find((f) => f.name === 'run_scripts');
    expect(field).toMatchObject({ default: 'yes' });
    expect(out.json!.elicitation.details.scripts).toEqual(['dev', 'test']);
    expect(out.json!.elicitation.answer.rerun).toContain('--run-scripts <run_scripts>');
  });

  test('--share-setup no: this folder only; keep.lock is ignored by Git and nothing is committed', async () => {
    configureGitUser();
    fakeWorld();
    const out = await run({ ...ALL_ANSWERS, shareAnswer: 'no' });
    expect(out.json).toMatchObject({ ok: true, shared_through_git: false });
    expect(readFileSync(folder('.gitignore'), 'utf-8').split('\n')).toContain('/keep.lock');
    expect(gitCommits()).toBe('');
  });

  test('--share-setup yes linking an existing project: shared too, with the git action', async () => {
    configureGitUser();
    fakeWorld({ projects: [{ id: 'proj-web', name: 'web', organization_id: ORG.id }], branches: [{ name: 'prod', is_protected: false }] });
    spyOn(ServiceClient.prototype, 'getDecryptData').mockRejectedValue(new CapyError('No secrets', ERROR_CODES.NO_SECRETS, { status: 404 }) as never);
    const out = await run({ project: 'web', branch: 'prod', shareAnswer: 'yes' });
    expect(out.json).toMatchObject({ ok: true, created: false, shared_through_git: true, git: { files: expect.arrayContaining(['keep.lock']) } });
    expect(gitCommits()).toBe('');
  });

  test('a --share-setup that is neither yes nor no is SHARE_SETUP_INVALID, before anything is read', async () => {
    const calls = fakeWorld();
    const out = await run({ ...ALL_ANSWERS, shareAnswer: 'maybe' });
    expect(out.exitCode).toBe(1);
    expect(out.json).toMatchObject({ ok: false, code: 'SHARE_SETUP_INVALID', options: ['yes', 'no'] });
    expect(calls.authenticateSilent).not.toHaveBeenCalled();
  });

  test('--dry-run with --share-setup yes commits nothing', async () => {
    configureGitUser();
    fakeWorld();
    const out = await run({ ...ALL_ANSWERS, shareAnswer: 'yes' }, { dryRun: true });
    expect(out.json).toMatchObject({ ok: true, dry_run: true, shared_through_git: true });
    expect(existsSync(folder('keep.lock'))).toBe(false);
    expect(gitCommits()).toBe('');
  });
});

describe('the encrypt confirm is folded into the Set up step (CAP-936; was spec 3l, CAP-909)', () => {
  test('a .env with variables and the Set up step answered: the separate encrypt confirm is not asked again, and the .env is pushed', async () => {
    const calls = fakeWorld();
    writeFileSync(folder('.env'), `API_KEY=${SENTINEL}\nDB_URL=two\n`, 'utf-8');
    const out = await run({ ...ALL_ANSWERS, encryptAnswer: undefined, choice: 'existing' });
    expect(out.exitCode).toBeUndefined();
    expect(out.json).toMatchObject({ ok: true, created: true, pushed: 2, setup_choice: 'existing' });
    expect(calls.initializeProject).toHaveBeenCalled();
    expect(out.stdout).not.toContain(SENTINEL);
  });

  test('with the sharing question still open, only sharing is asked: encrypting was answered in the Set up step', async () => {
    fakeWorld();
    writeFileSync(folder('.env'), 'A=1\n', 'utf-8');
    const out = await run({ ...ALL_ANSWERS, shareAnswer: undefined, encryptAnswer: undefined, choice: 'existing' });
    expect(fieldNames(out.json)).toEqual(['share']);
  });

  test('--encrypt-env no: as in the terminal, nothing is created and the .env is left as it is', async () => {
    const calls = fakeWorld();
    writeFileSync(folder('.env'), `API_KEY=${SENTINEL}\n`, 'utf-8');
    const out = await run({ ...ALL_ANSWERS, encryptAnswer: 'no' });
    expect(out.exitCode).toBeUndefined();
    expect(out.json).toMatchObject({ ok: true, created: false, skipped: true, message: 'Skipped. Nothing was created and your .env was not modified.' });
    expect(calls.initializeProject).not.toHaveBeenCalled();
    expect(existsSync(folder('keep.lock'))).toBe(false);
    expect(readFileSync(folder('.env'), 'utf-8')).toBe(`API_KEY=${SENTINEL}\n`);
  });

  test('no .env: the confirm is not asked, as in the terminal', async () => {
    const calls = fakeWorld();
    const out = await run({ ...ALL_ANSWERS, encryptAnswer: undefined });
    expect(out.json).toMatchObject({ ok: true, created: true });
    expect(calls.initializeProject).toHaveBeenCalled();
  });

  test('linking an existing project asks no encrypt confirm, as in the terminal', async () => {
    fakeWorld({ projects: [{ id: 'proj-web', name: 'web', organization_id: ORG.id }], branches: [{ name: 'prod', is_protected: false }] });
    writeFileSync(folder('.env'), 'A=1\n', 'utf-8');
    spyOn(ServiceClient.prototype, 'getDecryptData').mockRejectedValue(new CapyError('No secrets', ERROR_CODES.NO_SECRETS, { status: 404 }) as never);
    const out = await run({ project: 'web', branch: 'prod', encryptAnswer: undefined });
    expect(out.json).toMatchObject({ ok: true, created: false });
  });

  test('an --encrypt-env that is neither yes nor no is ENCRYPT_ENV_INVALID, before anything is read', async () => {
    const calls = fakeWorld();
    const out = await run({ ...ALL_ANSWERS, encryptAnswer: 'sure' });
    expect(out.exitCode).toBe(1);
    expect(out.json).toMatchObject({ code: 'ENCRYPT_ENV_INVALID' });
    expect(calls.authenticateSilent).not.toHaveBeenCalled();
  });
});

describe('.gitignore after setup', () => {
  test('one "# Capy" block holds the keep.lock rule and the other Capy rules (onboarding run 14)', async () => {
    fakeWorld();
    const out = await run({ ...ALL_ANSWERS, shareAnswer: 'no' });
    expect(out.json).toMatchObject({ ok: true, created: true });
    const ignore = readFileSync(folder('.gitignore'), 'utf-8');
    expect(ignore.split('\n').filter((l) => l === '# Capy')).toHaveLength(1);
    expect(ignore).toContain('/keep.lock');
    expect(ignore).toContain('.env.pre-capy.old');
  });
});

describe('a .env that Git already tracks (run 18)', () => {
  const trackEnv = () => execFileSync('git', ['add', '.env'], { cwd: process.cwd() });

  test('the Set up step has no summary box, tracked .env or not (Vincent, 2026-11-30)', async () => {
    fakeWorld();
    writeFileSync(folder('.env'), `API_KEY=${SENTINEL}\n`, 'utf-8');
    trackEnv();
    const out = await run({ choice: undefined });
    expect(out.json!.elicitation.display).toBe('');
  });

  test('once pushed, the result carries ENV_IN_GIT_HISTORY with the next step, and no value', async () => {
    fakeWorld();
    writeFileSync(folder('.env'), `API_KEY=${SENTINEL}\n`, 'utf-8');
    trackEnv();
    const out = await run({ ...ALL_ANSWERS, encryptAnswer: undefined, choice: 'existing' });
    expect(out.json).toMatchObject({ ok: true, created: true, pushed: 1, warnings: [{ code: 'ENV_IN_GIT_HISTORY' }] });
    expect(out.json!.warnings[0].next).toContain('Rotate these secrets');
    expect(out.stdout).not.toContain(SENTINEL);
  });

  test('a stopped setup resumed and pushed carries the warning too', async () => {
    writeFileSync(folder('.env'), `API_KEY=${SENTINEL}\n`, 'utf-8');
    trackEnv();
    fakeWorld({ branchFails: true });
    await run(ALL_ANSWERS);
    mock.restore();
    fakeWorld();
    const finished = await run(ALL_ANSWERS);
    expect(finished.json).toMatchObject({ ok: true, resumed: true, pushed: 1, warnings: [{ code: 'ENV_IN_GIT_HISTORY' }] });
  });

  test('--env-path into another repository is checked against that repository', async () => {
    fakeWorld();
    const other = mkdtempSync(join(tmpdir(), 'capy-other-repo-'));
    dirs(other);
    execFileSync('git', ['init', '-q'], { cwd: other });
    writeFileSync(join(other, '.env'), `API_KEY=${SENTINEL}\n`, 'utf-8');
    execFileSync('git', ['add', '.env'], { cwd: other });
    const out = await run({ ...ALL_ANSWERS, encryptAnswer: undefined, choice: 'existing' }, { envPath: join(other, '.env') });
    expect(out.json).toMatchObject({ ok: true, warnings: [{ code: 'ENV_IN_GIT_HISTORY' }] });
  });

  test('untracked: no warning', async () => {
    fakeWorld();
    writeFileSync(folder('.env'), `API_KEY=${SENTINEL}\n`, 'utf-8');
    const out = await run({ ...ALL_ANSWERS, encryptAnswer: undefined, choice: 'existing' });
    expect(out.json!.warnings).toBeUndefined();
  });
});

describe('the Set up step (CAP-936, spec 3k §2 and §3): choice, scope and the fixed encrypt line, asked alone', () => {
  const WEB = { id: 'proj-web', name: 'web', organization_id: ORG.id };

  test('no --choice, a .env and a project in the org: asked alone, with only the choices that fit, the scope, and the encrypt line; nothing created', async () => {
    const calls = fakeWorld({ projects: [WEB] });
    writeFileSync(folder('.env'), `API_KEY=${SENTINEL}\nDB_URL=two\n`, 'utf-8');
    const out = await run({ choice: undefined });
    expect(out.exitCode).toBe(3);
    expect(out.json).toMatchObject({ code: 'INIT_INPUT_REQUIRED' });
    const form = out.json!.elicitation;
    expect(form.question).toBe('What would you like Capy to set up?');
    // CAP-941: a new project's name and first branch are asked in the same form, for one round trip after the code.
    expect(fieldNames(out.json)).toEqual(['choice', 'discover', 'deployments', 'name', 'branch']);
    expect(form.fields[0].options.map((o: { value: string; label: string }) => [o.value, o.label])).toEqual([
      ['existing', 'Create project from folder'],
      ['import', 'Use existing Capy project'],
      ['skip', 'Skip for now'],
    ]);
    expect(form.fields[1]).toMatchObject({ question: 'Discover application services?', default: 'yes' });
    expect(form.fields[2]).toMatchObject({ question: 'Manage where your secrets go?', default: 'yes' });
    expect(form.display).toBe('');
    expect(form.details).toMatchObject({ step: 'set_up', choices: ['existing', 'import', 'skip'], always: { encrypt_line: 'Encrypt these 2 secrets' }, variables: 2, new_project_fields: ['name', 'branch'] });
    expect(form.fields[3]).toMatchObject({ name: 'name', question: 'What should the project be called?' });
    expect(typeof form.fields[3].default).toBe('string');
    expect(form.fields[4]).toMatchObject({ name: 'branch', default: 'development' });
    expect(form.answer.rerun).toBe('capy --folder . --name <name> --branch <branch> --share-setup no --encrypt-env yes --choice <choice> --discover <discover> --deployments <deployments> --json');
    expect(out.stdout).not.toContain(SENTINEL);
    expect(calls.initializeProject).not.toHaveBeenCalled();
    expect(existsSync(folder('keep.lock'))).toBe(false);
  });

  test('only one choice fits (no .env, no projects): the choice is a decided field, shown but never asked (CAP-978); the rerun names that choice', async () => {
    fakeWorld();
    const out = await run({ choice: undefined });
    expect(fieldNames(out.json)).toEqual(['choice', 'discover', 'deployments', 'name', 'branch']);
    const choiceField = out.json!.elicitation.fields[0];
    expect(choiceField).toMatchObject({ default: 'new', options: [{ value: 'new' }] });
    expect(choiceField.other).toBeUndefined();
    expect(out.json!.elicitation.display).toBe('');
    expect(out.json!.elicitation.answer.rerun).toContain('--choice new --discover <discover> --deployments <deployments>');
  });

  test('CAP-977: only one choice fits and the step is answered without it (a Keep conversation): that choice is taken, never the same form again', async () => {
    const calls = fakeWorld();
    writeFileSync(folder('.env'), `API_KEY=${SENTINEL}\n`, 'utf-8');
    // What Keep sends back for the one-choice form: its fields only, so no `choice`.
    const out = await run({ choice: undefined, name: 'demo', branch: 'development', discoverAnswer: 'yes', deploymentsAnswer: 'yes' });
    expect(out.json?.code).not.toBe('INIT_INPUT_REQUIRED');
    expect(out.json).toMatchObject({ ok: true, created: true, setup_choice: 'existing', scope: { discover: true, deployments: true } });
    expect(calls.initializeProject).toHaveBeenCalled();
  });

  test('CAP-977: with several choices that fit, a step answered without the choice is still asked: the choice is never picked', async () => {
    const calls = fakeWorld({ projects: [WEB] });
    writeFileSync(folder('.env'), `API_KEY=${SENTINEL}\n`, 'utf-8');
    const out = await run({ choice: undefined, name: 'demo', branch: 'development', discoverAnswer: 'yes', deploymentsAnswer: 'yes' });
    expect(out.json).toMatchObject({ code: 'INIT_INPUT_REQUIRED' });
    expect(fieldNames(out.json)).toContain('choice');
    expect(calls.initializeProject).not.toHaveBeenCalled();
  });

  test('CAP-941: the one form\'s answers create the project on the next run, with no further question', async () => {
    const calls = fakeWorld();
    writeFileSync(folder('.env'), 'A=1\n', 'utf-8');
    const out = await run({ name: 'demo', branch: 'development', choice: 'existing', discoverAnswer: 'yes', deploymentsAnswer: 'yes' });
    expect(out.json).toMatchObject({ ok: true, created: true, setup_choice: 'existing' });
    expect(calls.initializeProject).toHaveBeenCalled();
  });

  test('CAP-941: "Use existing Capy project" ignores the one form\'s name and branch, and asks the project to link', async () => {
    const calls = fakeWorld({ projects: [WEB] });
    writeFileSync(folder('.env'), 'A=1\n', 'utf-8');
    const out = await run({ name: 'demo', branch: 'development', choice: 'import', discoverAnswer: 'yes', deploymentsAnswer: 'yes' });
    expect(out.json).toMatchObject({ code: 'INIT_INPUT_REQUIRED' });
    expect(fieldNames(out.json)).toEqual(['project']);
    expect(out.json!.elicitation.answer.rerun).not.toContain('--name');
    expect(out.json!.elicitation.answer.rerun).not.toContain('--branch development');
    expect(calls.initializeProject).not.toHaveBeenCalled();
  });

  test('CAP-941: with "Use existing Capy project", the form\'s default branch never picks the linked project\'s branch', async () => {
    fakeWorld({ projects: [WEB], branches: [{ name: 'development', is_protected: false }] });
    writeFileSync(folder('.env'), 'A=1\n', 'utf-8');
    const first = await run({ branch: 'development', choice: 'import', discoverAnswer: 'yes', deploymentsAnswer: 'yes' });
    expect(fieldNames(first.json)).toEqual(['project']);
    expect(first.json!.elicitation.answer.rerun).not.toContain('--branch development');
    // A conversation re-applies every answer, the form's name included: once the project is answered, the branch the
    // human then gives stands, so the branch question is not asked again.
    const linked = await run({ name: 'demo', project: 'web', branch: 'development', choice: 'import', discoverAnswer: 'yes', deploymentsAnswer: 'yes' });
    expect(linked.json?.code).not.toBe('INIT_INPUT_REQUIRED');
  });

  test('skip: nothing is created, the .env is left as it is, and the result says so', async () => {
    const calls = fakeWorld({ projects: [WEB] });
    writeFileSync(folder('.env'), `API_KEY=${SENTINEL}\n`, 'utf-8');
    const out = await run({ choice: 'skip' });
    expect(out.exitCode).toBeUndefined();
    expect(out.json).toMatchObject({ ok: true, created: false, skipped: true, setup_choice: 'skip' });
    expect(out.json!.message).toContain('Nothing was created');
    expect(calls.initializeProject).not.toHaveBeenCalled();
    expect(existsSync(folder('keep.lock'))).toBe(false);
    expect(readFileSync(folder('.env'), 'utf-8')).toBe(`API_KEY=${SENTINEL}\n`);
  });

  test('a typed choice that does not fit is refused with the choices that do, and nothing is created', async () => {
    const calls = fakeWorld();
    writeFileSync(folder('.env'), 'A=1\n', 'utf-8');
    const fresh = await run({ ...ALL_ANSWERS, choice: 'new' });
    expect(fresh.json).toMatchObject({ code: 'SETUP_CHOICE_UNAVAILABLE', choices: ['existing', 'skip'] });
    const link = await run({ choice: 'import' });
    expect(link.json).toMatchObject({ code: 'SETUP_CHOICE_UNAVAILABLE' });
    expect(calls.initializeProject).not.toHaveBeenCalled();
  });

  test('existing with --project naming an existing project is refused: linking is --choice import', async () => {
    fakeWorld({ projects: [WEB], branches: [{ name: 'development', is_protected: false }] });
    writeFileSync(folder('.env'), 'A=1\n', 'utf-8');
    const out = await run({ choice: 'existing', project: 'web', branch: 'development' });
    expect(out.json).toMatchObject({ code: 'SETUP_CHOICE_UNAVAILABLE' });
    expect(out.json!.error).toContain('--choice import');
  });

  test('a --choice, --discover or --deployments that is not one of its values is refused before anything is read', async () => {
    const calls = fakeWorld();
    expect((await run({ choice: 'maybe' })).json).toMatchObject({ code: 'SETUP_CHOICE_INVALID' });
    expect((await run({ discoverAnswer: 'maybe' })).json).toMatchObject({ code: 'SETUP_SCOPE_INVALID' });
    expect((await run({ deploymentsAnswer: 'sure' })).json).toMatchObject({ code: 'SETUP_SCOPE_INVALID' });
    expect(calls.authenticateSilent).not.toHaveBeenCalled();
  });

  test('the scope is in the result: --discover no and --deployments no are reported, and encrypting is always on', async () => {
    fakeWorld();
    const out = await run({ ...ALL_ANSWERS, discoverAnswer: 'no', deploymentsAnswer: 'no' });
    expect(out.json).toMatchObject({ ok: true, created: true, setup_choice: 'new', scope: { encrypt: true, discover: false, deployments: false } });
  });
});
