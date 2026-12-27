/**
 * `capy connect dokploy --discover` (CAP-657 follow-up, 2026-09-26 REWRITE).
 *
 * Covers: git remote parsing (SSH + HTTPS), the child-repo scan when `cwd`
 * isn't a repo itself, grouping + the deepest-common-folder computation
 * (the backend-stack example from the spec, exactly), env-name → Capy
 * branch naming, collision handling (interactive asks once per collision;
 * non-TTY refuses `DOKPLOY_MAPPING_COLLISION` with zero writes), an
 * unmatched raw service, the dry-run plan (zero writes anywhere, never
 * prompts, names only), the SEQUENCE runner (`runDiscoverySequence` —
 * init/checkout/import per folder, in order, aborting THAT folder alone on
 * any coded failure), that a real apply never calls `autoCommitKeep`, and
 * that every existing single-service path (`--application`/`--compose`, no
 * `--discover`) is unaffected.
 *
 * REWRITE NOTE: this file previously covered a discovery-owned multi-branch
 * "apply plan" (`applyDiscoveryPlan`/`hasDokployEntry`/inheritance chains).
 * That subsystem was scrapped (three real defects — see `dokployDiscovery.
 * ts`'s own file doc) rather than patched a fourth time. Discovery is now a
 * PLANNER + SEQUENCER that runs the checkout/import primitives directly —
 * it never computes a clear/replace/import plan itself (that is now
 * `--overwrite`'s own job, on the single-service import — see
 * `connectDokploy.test.ts`'s `--overwrite` tests). Every test below that
 * exercised the removed apply engine directly is gone; where the SAME
 * property still needs proving under the new design, it is re-proven here
 * against `runDiscoverySequence`/`connector.discover()` instead.
 *
 * Every network-touching test injects its own `fetch` — no `mock.module()`,
 * so this file runs in `run-tests.sh`'s normal batch, not its isolated list.
 */
import { describe, test, expect, spyOn, mock } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir, homedir } from 'node:os';
import { basename, join } from 'node:path';
import { wrapAndSaveMasterKey, resolveProjectKey } from '../../src/crypto/keyResolver';
import { Encryptor } from '../../src/crypto/encryptor';
import { FileManager } from '../../src/files/fileManager';
import { hashValue } from '../../src/commands/statusCommand';
import {
  parseGitRemoteUrl,
  findCandidateRepoDirs,
  findCandidateRepos,
  findCandidateReposResult,
  deepestCommonDir,
  serviceFolder,
  buildDiscoveryPlan,
  resolveCollisions,
  applyCollisionResolutions,
  orderEnvironments,
  runDiscoverySequence,
  runDiscoverySequences,
  defaultDiscoveryProjectName,
  type DiscoveryDokployClient,
  type DiscoverySequenceDeps,
  type DiscoveryPlanEnv,
  type DiscoveryPlanFolder,
} from '../../src/commands/connectors/dokployDiscovery';
import { createDokployConnector as createRealDokployConnector } from '../../src/commands/connectors/dokploy';
import { computeOverwritePlan, DISCOVERY_NEW_PROJECT } from '../../src/commands/connectors/discoverySteps';
import type { DokployConnectorDeps } from '../../src/commands/connectors/dokploy';

// These tests drive discovery over throwaway folders with a fake service and no session; bare `capy` in each folder
// (sync/gate.ts) is the real thing unless a test supplies its own `syncFolder`. The default here reports every folder in sync;
// that bare capy runs first in each folder is tested at the end of this file.
const createDokployConnector = (deps: DokployConnectorDeps = {}) => createRealDokployConnector({ syncFolder: async () => ({ ok: true }), ...deps });
import { commitDiscoveryChanges, snapshotPathStatus, defaultDiscoveryCommitBranchName, isValidDiscoveryCommitBranchName } from '../../src/git/discoveryCommit';
import { ConnectCommand, discoveryExitCode } from '../../src/commands/connectCommand';
import type { DiscoveryContext } from '../../src/commands/connectors/dokployDiscovery';
import type { ImportOutcome } from '../../src/commands/connectors/registry';
import type { FetchLike } from '../../src/deploy/dokployApi';
import type { ConnectOpts } from '../../src/commands/connectors/registry';
import type { KeepFile } from '../../src/types/index';
import { withEnv, withTty } from '../helpers/processState';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf-8' });
}

function initRepo(dir: string, remoteUrl?: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  if (remoteUrl) git(dir, ['remote', 'add', 'origin', remoteUrl]);
  writeFileSync(join(dir, 'README.md'), 'x');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'init']);
}

// ── Git remote parsing ───────────────────────────────────────────────────────

describe('parseGitRemoteUrl', () => {
  test('HTTPS form', () => {
    expect(parseGitRemoteUrl('https://github.com/capysc/capy-cli.git')).toEqual({
      host: 'github.com',
      owner: 'capysc',
      repo: 'capy-cli',
    });
  });

  test('HTTPS form without .git', () => {
    expect(parseGitRemoteUrl('https://github.com/capysc/capy-cli')).toEqual({
      host: 'github.com',
      owner: 'capysc',
      repo: 'capy-cli',
    });
  });

  test('SSH shorthand form', () => {
    expect(parseGitRemoteUrl('git@github.com:slidespeak/backend-stack.git')).toEqual({
      host: 'github.com',
      owner: 'slidespeak',
      repo: 'backend-stack',
    });
  });

  test('ssh:// form', () => {
    expect(parseGitRemoteUrl('ssh://git@gitlab.example.com/capysc/capy-cli.git')).toEqual({
      host: 'gitlab.example.com',
      owner: 'capysc',
      repo: 'capy-cli',
    });
  });

  test('is case-insensitive', () => {
    expect(parseGitRemoteUrl('git@GitHub.com:CapySC/Capy-CLI.git')).toEqual({
      host: 'github.com',
      owner: 'capysc',
      repo: 'capy-cli',
    });
  });

  test('unparseable input returns null', () => {
    expect(parseGitRemoteUrl('/local/path/to/repo')).toBeNull();
    expect(parseGitRemoteUrl('')).toBeNull();
  });
});

// ── Repo scanning ────────────────────────────────────────────────────────────

describe('findCandidateRepoDirs / findCandidateRepos', () => {
  test('cwd itself, when it is a repo', () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-selfrepo-')));
    try {
      initRepo(ROOT, 'git@github.com:acme/widgets.git');
      expect(findCandidateRepoDirs(ROOT)).toEqual([ROOT]);
      const found = findCandidateRepos(ROOT);
      expect(found.length).toBe(1);
      expect(found[0]).toEqual({ repoDir: ROOT, remote: { host: 'github.com', owner: 'acme', repo: 'widgets' } });
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  test('immediate child repos, when cwd itself is not a repo', () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-children-')));
    try {
      const repoA = join(ROOT, 'repo-a');
      const repoB = join(ROOT, 'repo-b');
      const notARepo = join(ROOT, 'just-a-folder');
      initRepo(repoA, 'git@github.com:acme/repo-a.git');
      initRepo(repoB, 'https://github.com/acme/repo-b.git');
      mkdirSync(notARepo, { recursive: true });

      expect(findCandidateRepoDirs(ROOT).sort()).toEqual([repoA, repoB].sort());
      const found = findCandidateRepos(ROOT);
      expect(found.map((f) => f.remote.repo).sort()).toEqual(['repo-a', 'repo-b']);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  test('a child repo with no parseable remote is silently excluded from findCandidateRepos', () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-noremote-')));
    try {
      const repoNoRemote = join(ROOT, 'repo-no-remote');
      initRepo(repoNoRemote); // no `origin` added
      expect(findCandidateRepoDirs(ROOT)).toEqual([repoNoRemote]);
      expect(findCandidateRepos(ROOT)).toEqual([]);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });
});

// ── deepestCommonDir / serviceFolder ────────────────────────────────────────

describe('deepestCommonDir + serviceFolder — the backend-stack example', () => {
  test('two compose paths under different sub-environments share the deepest common folder', () => {
    const production = serviceFolder({
      serviceKind: 'compose',
      composePath: 'backend/deployment/production/docker-compose.yml',
    });
    const staging = serviceFolder({
      serviceKind: 'compose',
      composePath: 'backend/deployment/develop/docker-compose.yml',
    });
    expect(production).toBe('backend/deployment/production');
    expect(staging).toBe('backend/deployment/develop');
    expect(deepestCommonDir([production, staging])).toBe('backend/deployment');
  });

  test("a single-environment compose service folders at its own compose file's folder", () => {
    const only = serviceFolder({ serviceKind: 'compose', composePath: 'infra/one-env/docker-compose.yml' });
    expect(deepestCommonDir([only])).toBe('infra/one-env');
  });

  test('an Application (no composePath) folders at the repo root', () => {
    expect(serviceFolder({ serviceKind: 'application' })).toBe('');
    expect(deepestCommonDir([''])).toBe('');
  });

  test('a leading "./" is stripped', () => {
    expect(serviceFolder({ serviceKind: 'compose', composePath: './deploy/docker-compose.yml' })).toBe('deploy');
  });
});

// ── defaultDiscoveryProjectName (Vince, 2026-09-26, decisions #1-#2) ───────
//
// Default = `<repoName>/<folder path from git root>`, joined with `/`, each
// segment normalized INDEPENDENTLY so the dashing never eats a `/`
// separator. `repoName` comes from (a) the parsed `origin` remote's repo,
// when passed; (b) otherwise the MAIN repo root's basename (handles a
// linked worktree); (c) otherwise `basename(process.cwd())` as a last
// resort — see `resolveDiscoveryRepoName`'s own doc.

describe('defaultDiscoveryProjectName', () => {
  test('origin present: <repoName>/<folder segments>, e.g. slidespeak-monorepo/backend/deployment', () => {
    const remote = { host: 'github.com', owner: 'slidespeak', repo: 'slidespeak-monorepo' };
    expect(defaultDiscoveryProjectName('/repos/whatever-this-was-cloned-into', 'backend/deployment', remote)).toBe(
      'slidespeak-monorepo/backend/deployment',
    );
  });

  test('repo root (no folder): just the repo name, normalized', () => {
    const remote = { host: 'github.com', owner: 'acme', repo: 'widgets' };
    expect(defaultDiscoveryProjectName('/repos/widgets', '', remote)).toBe('widgets');
  });

  test('segment normalization: spaces/underscores inside a segment become dashes, the / separator survives', () => {
    const remote = { host: 'github.com', owner: 'acme', repo: 'Some Repo' };
    expect(defaultDiscoveryProjectName('/repos/x', 'My Folder/sub_dir', remote)).toBe('some-repo/my-folder/sub-dir');
  });

  test('a raw name of the reserved word falls back to my-project', () => {
    const remote = { host: 'github.com', owner: 'acme', repo: '_system' };
    expect(defaultDiscoveryProjectName('/repos/_system', '', remote)).toBe('my-project');
  });

  test('a folder renamed on disk but the SAME origin still yields the origin repo name, never the disk folder name', () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-renamed-')));
    try {
      initRepo(ROOT, 'git@github.com:slidespeak/backend-stack.git');
      const [repo] = findCandidateRepos(ROOT);
      expect(defaultDiscoveryProjectName(ROOT, 'backend/deployment', repo.remote)).toBe(
        'backend-stack/backend/deployment',
      );
      // Proof the disk folder name was never consulted: ROOT's own basename
      // is a random tmpdir name, nothing like "backend-stack".
      expect(basename(ROOT)).not.toContain('backend-stack');
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  test('no origin: falls back to the MAIN repo root basename', () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-noorigin-')));
    try {
      initRepo(ROOT); // no origin remote
      expect(defaultDiscoveryProjectName(ROOT, '')).toBe(basename(ROOT).toLowerCase());
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  test('a linked worktree with no origin resolves to the MAIN root, never the worktree folder name', () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-worktree-')));
    try {
      const mainRepo = join(ROOT, 'main-repo');
      const worktreeDir = join(ROOT, 'a-totally-different-worktree-name');
      initRepo(mainRepo); // no origin remote
      git(mainRepo, ['worktree', 'add', worktreeDir, '-b', 'wt-branch']);
      expect(defaultDiscoveryProjectName(worktreeDir, '')).toBe(basename(mainRepo).toLowerCase());
      expect(defaultDiscoveryProjectName(worktreeDir, '')).not.toBe(basename(worktreeDir).toLowerCase());
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });
});

// ── buildDiscoveryPlan: grouping, variable counts, and unmatched services ──

/** A fixture `DokployProjectSummary` tree + matching detail lookups, as a `DiscoveryDokployClient`. */
function fakeDokployClient(fixture: {
  projects: readonly {
    projectId: string;
    name: string;
    environments: readonly {
      environmentId: string;
      name: string;
      applications?: readonly { id: string; name?: string }[];
      composes?: readonly { id: string; name?: string }[];
    }[];
  }[];
  applicationDetails: Record<string, { owner?: string; repository?: string; sourceType?: string; branch?: string; env: string | null }>;
  composeDetails: Record<string, { owner?: string; repository?: string; sourceType?: string; branch?: string; composePath?: string; env: string | null }>;
}): DiscoveryDokployClient & { calls: Array<{ method: string; kind: string; id?: string }> } {
  const calls: Array<{ method: string; kind: string; id?: string }> = [];
  return {
    calls,
    async listProjects() {
      calls.push({ method: 'GET', kind: 'project.all' });
      return fixture.projects.map((p) => ({
        projectId: p.projectId,
        name: p.name,
        environments: p.environments.map((e) => ({
          environmentId: e.environmentId,
          name: e.name,
          applications: (e.applications ?? []).map((a) => ({ id: a.id, kind: 'application' as const, name: a.name })),
          composes: (e.composes ?? []).map((c) => ({ id: c.id, kind: 'compose' as const, name: c.name })),
        })),
      }));
    },
    async getApplication(applicationId: string) {
      calls.push({ method: 'GET', kind: 'application.one', id: applicationId });
      const d = fixture.applicationDetails[applicationId] ?? { env: null };
      return {
        applicationId,
        env: d.env,
        buildArgs: null,
        buildSecrets: null,
        createEnvFile: true,
        owner: d.owner,
        repository: d.repository,
        sourceType: d.sourceType,
        branch: d.branch,
      };
    },
    async getCompose(composeId: string) {
      calls.push({ method: 'GET', kind: 'compose.one', id: composeId });
      const d = fixture.composeDetails[composeId] ?? { env: null };
      return {
        composeId,
        env: d.env,
        createEnvFile: true,
        owner: d.owner,
        repository: d.repository,
        sourceType: d.sourceType,
        branch: d.branch,
        composePath: d.composePath,
      };
    },
  };
}

const noLocalKeep = () => null;
const noServerBranches = async (): Promise<ReadonlyArray<{ name: string }>> => [];
/** No local keep.lock at all — every folder previews `initialized: false`. */
const notInitializedPeek = { peekLocalKeep: noLocalKeep, listServerBranches: noServerBranches };

/** A keep.lock for an ALREADY-initialized folder — enough to preview `initialized: true` and drive `listServerBranches`. */
function fakeKeep(projectId: string): KeepFile {
  return { version: '3.0', org_id: 'o', project_id: projectId, project_name: 'demo', variables: {} };
}

describe('buildDiscoveryPlan', () => {
  const REPO = { repoDir: '/repos/backend-stack', remote: { host: 'github.com', owner: 'slidespeak', repo: 'backend-stack' } };

  test("groups a compose service's two environments into one folder, with variable + skipped counts", async () => {
    const client = fakeDokployClient({
      projects: [
        {
          projectId: 'proj_1',
          name: 'slidespeak',
          environments: [
            { environmentId: 'env_prod', name: 'production', composes: [{ id: 'compose_prod', name: 'backend-stack' }] },
            { environmentId: 'env_staging', name: 'staging', composes: [{ id: 'compose_staging', name: 'backend-stack' }] },
          ],
        },
      ],
      applicationDetails: {},
      composeDetails: {
        compose_prod: {
          owner: 'slidespeak',
          repository: 'backend-stack',
          sourceType: 'github',
          branch: 'main',
          composePath: 'backend/deployment/production/docker-compose.yml',
          env: 'A=1\nREF=${{project.OTHER}}',
        },
        compose_staging: {
          owner: 'slidespeak',
          repository: 'backend-stack',
          sourceType: 'github',
          branch: 'develop',
          composePath: 'backend/deployment/develop/docker-compose.yml',
          env: 'B=2',
        },
      },
    });

    const plan = await buildDiscoveryPlan(client, [REPO], notInitializedPeek);
    expect(plan.folders.length).toBe(1);
    const folder = plan.folders[0];
    expect(folder.repoDir).toBe(REPO.repoDir);
    expect(folder.folder).toBe('backend/deployment');
    expect(folder.projectName).toBe('slidespeak');
    expect(folder.serviceName).toBe('backend-stack');
    expect(folder.initialized).toBe(false);
    expect(folder.environments.map((e) => e.environmentName).sort()).toEqual(['production', 'staging']);
    const prod = folder.environments.find((e) => e.environmentName === 'production')!;
    expect(prod.variableCount).toBe(1); // A=1
    expect(prod.skippedCount).toBe(1); // REF=${{...}}
    expect(prod.gitBranch).toBe('main');
    expect(prod.branchExists).toBeUndefined(); // unknowable — no project exists yet
    const staging = folder.environments.find((e) => e.environmentName === 'staging')!;
    expect(staging.variableCount).toBe(1);
    expect(staging.gitBranch).toBe('develop');
    expect(plan.collisions).toEqual([]);

    // Only GET, only the expected procedures (no applications in this fixture).
    for (const c of client.calls) expect(c.method).toBe('GET');
    expect(client.calls.map((c) => c.kind).sort()).toEqual(['compose.one', 'compose.one', 'project.all'].sort());
  });

  // CAP-657 live bug, 2026-09-27: a duplicate name in the raw env text (last
  // value wins, per dotenv) must be counted ONCE, not once per LINE — the
  // live service had 149 lines but 148 unique names.
  test('variableCount counts unique parsed names, not raw lines — a duplicate name counts once', async () => {
    const client = fakeDokployClient({
      projects: [
        {
          projectId: 'proj_1',
          name: 'slidespeak',
          environments: [{ environmentId: 'env_prod', name: 'production', composes: [{ id: 'compose_prod', name: 'backend-stack' }] }],
        },
      ],
      applicationDetails: {},
      composeDetails: {
        compose_prod: {
          owner: 'slidespeak',
          repository: 'backend-stack',
          sourceType: 'github',
          branch: 'main',
          composePath: 'backend/deployment/production/docker-compose.yml',
          // 3 lines, 2 unique names (DUP's last value wins) — variableCount must read 2.
          env: 'A=1\nDUP=first\nDUP=second',
        },
      },
    });
    const plan = await buildDiscoveryPlan(client, [REPO], notInitializedPeek);
    const prod = plan.folders[0].environments.find((e) => e.environmentName === 'production')!;
    expect(prod.variableCount).toBe(2);
    expect(prod.skippedCount).toBe(0);
  });

  test('an already-initialized folder previews branchExists per environment from listServerBranches', async () => {
    const client = fakeDokployClient({
      projects: [
        {
          projectId: 'proj_1',
          name: 'acme',
          environments: [
            { environmentId: 'env_1', name: 'production', composes: [{ id: 'compose_1', name: 'widgets' }] },
            { environmentId: 'env_2', name: 'staging', composes: [{ id: 'compose_1', name: 'widgets' }] },
          ],
        },
      ],
      applicationDetails: {},
      composeDetails: {
        compose_1: { owner: 'acme', repository: 'widgets', sourceType: 'github', composePath: 'docker-compose.yml', env: 'A=1' },
      },
    });
    const repo = { repoDir: '/repos/widgets', remote: { host: 'github.com', owner: 'acme', repo: 'widgets' } };
    const branchCalls: string[] = [];
    const peek = {
      peekLocalKeep: () => fakeKeep('proj_existing'),
      listServerBranches: async (projectId: string) => {
        branchCalls.push(projectId);
        return [{ name: 'production' }]; // staging does not exist yet on the server
      },
    };
    const plan = await buildDiscoveryPlan(client, [repo], peek);
    expect(branchCalls).toEqual(['proj_existing']); // called once per FOLDER, not per environment
    expect(plan.folders[0].initialized).toBe(true);
    const prod = plan.folders[0].environments.find((e) => e.environmentName === 'production')!;
    const staging = plan.folders[0].environments.find((e) => e.environmentName === 'staging')!;
    expect(prod.branchExists).toBe(true);
    expect(staging.branchExists).toBe(false);
  });

  test('an Application folders at the repo root', async () => {
    const client = fakeDokployClient({
      projects: [
        {
          projectId: 'proj_1',
          name: 'acme',
          environments: [{ environmentId: 'env_1', name: 'production', applications: [{ id: 'app_1', name: 'widgets' }] }],
        },
      ],
      applicationDetails: {
        app_1: { owner: 'acme', repository: 'widgets', sourceType: 'github', branch: 'main', env: 'X=1' },
      },
      composeDetails: {},
    });
    const repo = { repoDir: '/repos/widgets', remote: { host: 'github.com', owner: 'acme', repo: 'widgets' } };
    const plan = await buildDiscoveryPlan(client, [repo], notInitializedPeek);
    expect(plan.folders.length).toBe(1);
    expect(plan.folders[0].folder).toBe('');
  });

  test('a raw-source service (no git source) is reported unmatched, never guessed at', async () => {
    const client = fakeDokployClient({
      projects: [
        {
          projectId: 'proj_1',
          name: 'acme',
          environments: [{ environmentId: 'env_1', name: 'production', composes: [{ id: 'compose_raw', name: 'raw-svc' }] }],
        },
      ],
      applicationDetails: {},
      composeDetails: { compose_raw: { sourceType: 'raw', env: 'X=1' } },
    });
    const plan = await buildDiscoveryPlan(client, [REPO], notInitializedPeek);
    expect(plan.folders).toEqual([]);
    expect(plan.unmatched).toEqual([
      { projectName: 'acme', serviceName: 'raw-svc', serviceKind: 'compose', serviceId: 'compose_raw', reason: 'no_git_source' },
    ]);
  });

  test('a git-source service with no matching local repo is reported unmatched (no_remote_match)', async () => {
    const client = fakeDokployClient({
      projects: [
        {
          projectId: 'proj_1',
          name: 'acme',
          environments: [{ environmentId: 'env_1', name: 'production', composes: [{ id: 'compose_x', name: 'other-svc' }] }],
        },
      ],
      applicationDetails: {},
      composeDetails: {
        compose_x: { owner: 'someone-else', repository: 'unrelated-repo', sourceType: 'github', env: 'X=1' },
      },
    });
    const plan = await buildDiscoveryPlan(client, [REPO], notInitializedPeek);
    expect(plan.folders).toEqual([]);
    expect(plan.unmatched).toEqual([
      { projectName: 'acme', serviceName: 'other-svc', serviceKind: 'compose', serviceId: 'compose_x', reason: 'no_remote_match' },
    ]);
  });

  test('two distinct services landing on the same folder + environment is flagged as a collision', async () => {
    const client = fakeDokployClient({
      projects: [
        {
          projectId: 'proj_1',
          name: 'slidespeak',
          environments: [
            {
              environmentId: 'env_prod',
              name: 'production',
              composes: [
                { id: 'compose_backend', name: 'backend' },
                { id: 'compose_backend_stack', name: 'backend-stack' },
              ],
            },
          ],
        },
      ],
      applicationDetails: {},
      composeDetails: {
        compose_backend: {
          owner: 'slidespeak', repository: 'backend-stack', sourceType: 'github',
          composePath: 'backend/deployment/docker-compose.yml', env: 'A=1',
        },
        compose_backend_stack: {
          owner: 'slidespeak', repository: 'backend-stack', sourceType: 'github',
          composePath: 'backend/deployment/docker-compose.prod.yml', env: 'B=2',
        },
      },
    });
    const plan = await buildDiscoveryPlan(client, [REPO], notInitializedPeek);
    expect(plan.folders.length).toBe(2);
    expect(plan.collisions.length).toBe(1);
    const collision = plan.collisions[0];
    expect(collision.folder).toBe('backend/deployment');
    expect(collision.environmentName).toBe('production');
    expect(collision.candidates.map((c) => c.serviceName).sort()).toEqual(['backend', 'backend-stack']);
  });
});

// ── Collision resolution ─────────────────────────────────────────────────────

describe('resolveCollisions + applyCollisionResolutions', () => {
  const COLLISION = {
    repoDir: '/repos/backend-stack',
    folder: 'backend/deployment',
    environmentName: 'production',
    candidates: [
      { projectName: 'slidespeak', serviceName: 'backend', serviceId: 'compose_a', serviceKind: 'compose' as const },
      { projectName: 'slidespeak', serviceName: 'backend-stack', serviceId: 'compose_b', serviceKind: 'compose' as const },
    ],
  };

  test('a preferred service id (from --application/--compose) wins outright, no ask', async () => {
    const askWinner = async () => {
      throw new Error('should not be asked — a preferred id resolved it');
    };
    const r = await resolveCollisions([COLLISION], { preferredServiceId: 'compose_b', interactive: true, askWinner });
    expect(r).toEqual({ ok: true, resolutions: [{ repoDir: COLLISION.repoDir, folder: COLLISION.folder, environmentName: COLLISION.environmentName, winnerServiceId: 'compose_b' }] });
  });

  test('interactive with no preferred id: asks once per collision', async () => {
    const calls: true[] = [];
    const askWinner = async () => {
      calls.push(true);
      return 'compose_a';
    };
    const r = await resolveCollisions([COLLISION], { interactive: true, askWinner });
    expect(calls.length).toBe(1);
    expect(r).toEqual({ ok: true, resolutions: [{ repoDir: COLLISION.repoDir, folder: COLLISION.folder, environmentName: COLLISION.environmentName, winnerServiceId: 'compose_a' }] });
  });

  test('non-interactive with no preferred id: refuses (ok:false), never asks', async () => {
    const askWinner = async () => {
      throw new Error('must not be called when non-interactive');
    };
    const r = await resolveCollisions([COLLISION], { interactive: false, askWinner });
    expect(r).toEqual({ ok: false });
  });

  test('collisions are asked in STEP order (staging, then others alphabetically, then production) — not whatever order they were built in', async () => {
    const collisionFor = (environmentName: string) => ({ ...COLLISION, environmentName });
    // Deliberately built in a scrambled, non-step order — production first,
    // then an "others" pair already out of alphabetical order, then staging
    // last — mirroring however `detectCollisions` happened to walk its cells.
    const scrambled = [collisionFor('production'), collisionFor('zeta'), collisionFor('alpha'), collisionFor('staging')];
    const askedOrder: string[] = [];
    const askWinner = async (c: (typeof scrambled)[number]) => {
      askedOrder.push(c.environmentName);
      return c.candidates[0].serviceId;
    };
    // `dokploy.ts`'s own call site orders with `orderEnvironments` before
    // ever calling `resolveCollisions` — reproduced here directly, since
    // `resolveCollisions` itself asks strictly in the order it's given.
    const r = await resolveCollisions(orderEnvironments(scrambled), { interactive: true, askWinner });
    expect(r.ok).toBe(true);
    expect(askedOrder).toEqual(['staging', 'alpha', 'zeta', 'production']);
  });

  test("applyCollisionResolutions keeps the winner's environment and drops the loser's — for THIS cell only", async () => {
    const folders: readonly DiscoveryPlanFolder[] = [
      {
        repoDir: COLLISION.repoDir,
        folder: COLLISION.folder,
        projectName: 'slidespeak',
        serviceName: 'backend',
        initialized: false,
        environments: [
          { environmentName: 'production', serviceId: 'compose_a', serviceKind: 'compose', variableCount: 1, skippedCount: 0, rawEnv: 'A=1' },
        ],
      },
      {
        repoDir: COLLISION.repoDir,
        folder: COLLISION.folder,
        projectName: 'slidespeak',
        serviceName: 'backend-stack',
        initialized: false,
        environments: [
          { environmentName: 'production', serviceId: 'compose_b', serviceKind: 'compose', variableCount: 1, skippedCount: 0, rawEnv: 'B=2' },
          // A non-colliding environment on the LOSING group must survive.
          { environmentName: 'staging', serviceId: 'compose_b', serviceKind: 'compose', variableCount: 1, skippedCount: 0, rawEnv: 'B=2' },
        ],
      },
    ];
    const resolved = applyCollisionResolutions(folders, [
      { repoDir: COLLISION.repoDir, folder: COLLISION.folder, environmentName: 'production', winnerServiceId: 'compose_a' },
    ]);
    const winnerFolder = resolved.find((f) => f.serviceName === 'backend');
    expect(winnerFolder?.environments.map((e) => e.environmentName)).toEqual(['production']);
    const loserFolder = resolved.find((f) => f.serviceName === 'backend-stack');
    expect(loserFolder?.environments.map((e) => e.environmentName)).toEqual(['staging']);
  });
});

// ── orderEnvironments: production first, then alphabetical ─────────────────

describe('orderEnvironments', () => {
  test('staging always first, production always last, everything else alphabetical in between, regardless of input order', () => {
    const names = ['zeta', 'production', 'staging', 'alpha'].map((environmentName) => ({ environmentName }));
    expect(orderEnvironments(names).map((e) => e.environmentName)).toEqual(['staging', 'alpha', 'zeta', 'production']);
  });

  test('no staging or production present: everything alphabetical', () => {
    const names = ['zeta', 'alpha'].map((environmentName) => ({ environmentName }));
    expect(orderEnvironments(names).map((e) => e.environmentName)).toEqual(['alpha', 'zeta']);
  });

  test('production-only: a single step', () => {
    const names = ['production'].map((environmentName) => ({ environmentName }));
    expect(orderEnvironments(names).map((e) => e.environmentName)).toEqual(['production']);
  });

  test('staging + production only, no others: staging then production', () => {
    const names = ['production', 'staging'].map((environmentName) => ({ environmentName }));
    expect(orderEnvironments(names).map((e) => e.environmentName)).toEqual(['staging', 'production']);
  });
});

// ── computeOverwritePlan (pure) ──────────────────────────────────────────────

describe('computeOverwritePlan', () => {
  test('categorizes clear / replace / import / unchanged correctly', () => {
    const plan = computeOverwritePlan(
      [
        { name: 'SAME', value: '1' },
        { name: 'CHANGED', value: 'dokploy-value' },
        { name: 'NEW', value: 'v' },
      ],
      [],
      { SAME: '1', CHANGED: 'local-value', LOCAL_ONLY: 'x' },
    );
    expect(plan.unchanged).toEqual(['SAME']);
    expect(plan.toReplace).toEqual([{ name: 'CHANGED', value: 'dokploy-value' }]);
    expect(plan.toImport).toEqual([{ name: 'NEW', value: 'v' }]);
    expect(plan.toClear).toEqual(['LOCAL_ONLY']);
  });

  test('a reference-valued name is never cleared, even though it is absent from the candidate set', () => {
    const plan = computeOverwritePlan([{ name: 'PLAIN', value: '1' }], ['REF_VAR'], { PLAIN: '1', REF_VAR: 'old-value', GONE: 'x' });
    expect(plan.toClear).toEqual(['GONE']);
    expect(plan.toClear).not.toContain('REF_VAR');
  });
});

// ── runDiscoverySequence: init → checkout → import, per folder ─────────────

function samplePlanEnv(overrides: Partial<DiscoveryPlanEnv> = {}): DiscoveryPlanEnv {
  return {
    environmentName: 'production',
    serviceId: 'compose_1',
    serviceKind: 'compose',
    variableCount: 1,
    skippedCount: 0,
    rawEnv: 'A=1',
    ...overrides,
  };
}

function samplePlanFolder(overrides: Partial<DiscoveryPlanFolder> = {}): DiscoveryPlanFolder {
  return {
    repoDir: '/repos/widgets',
    folder: '',
    projectName: 'acme',
    serviceName: 'widgets',
    initialized: true,
    environments: [samplePlanEnv()],
    ...overrides,
  };
}

const okImport = (names: readonly string[]): Extract<ImportOutcome, { ok: true }> => ({
  ok: true,
  imported: names.map((n) => ({ varName: n, value: 'v', entry: { provider: 'dokploy', source: 'import', created_at: 1, fingerprint: 'x' } })),
  unchanged: [],
  skipped: [],
  warnings: [],
});

describe('runDiscoverySequence', () => {
  test('ensureProject runs ONCE, then checkout + import run per environment, staging first then alphabetical then production last', async () => {
    const calls: string[] = [];
    const folder = samplePlanFolder({
      environments: [
        samplePlanEnv({ environmentName: 'zeta' }),
        samplePlanEnv({ environmentName: 'production' }),
        samplePlanEnv({ environmentName: 'staging' }),
        samplePlanEnv({ environmentName: 'alpha' }),
      ],
    });
    const deps: DiscoverySequenceDeps = {
      syncFolder: async () => ({ ok: true }),
      ensureProject: async () => {
        calls.push('ensureProject');
        return { ok: true, projectId: 'proj_1', created: false };
      },
      checkFolderDirty: async () => {
        calls.push('checkFolderDirty');
        return { ok: true };
      },
      checkoutBranch: async (_r, _f, _p, branchName) => {
        calls.push(`checkout:${branchName}`);
        return { ok: true, created: false };
      },
      importIntoBranch: async (_r, _f, env) => {
        calls.push(`import:${env.environmentName}`);
        return okImport(['A']);
      },
    };
    const result = await runDiscoverySequence(folder, { overwrite: false }, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(calls).toEqual([
      'ensureProject',
      'checkFolderDirty',
      'checkout:staging',
      'import:staging',
      'checkout:alpha',
      'import:alpha',
      'checkout:zeta',
      'import:zeta',
      'checkout:production',
      'import:production',
    ]);
    expect(result.activeBranch).toBe('production'); // the last step actually run — always production, since it's ordered last
    expect(result.environments.map((e) => e.environmentName)).toEqual(['staging', 'alpha', 'zeta', 'production']);
  });

  test('CAP-673: importIntoBranch is called with this folder\'s Dokploy project name', async () => {
    const seen: Array<{ projectName: string; environmentName: string }> = [];
    const deps: DiscoverySequenceDeps = {
      syncFolder: async () => ({ ok: true }),
      ensureProject: async () => ({ ok: true, projectId: 'proj_1', created: false }),
      checkFolderDirty: async () => ({ ok: true }),
      checkoutBranch: async () => ({ ok: true, created: false }),
      importIntoBranch: async (_r, _f, env, _overwrite, projectName) => {
        seen.push({ projectName, environmentName: env.environmentName });
        return okImport(['A']);
      },
    };
    const folder = samplePlanFolder({ projectName: 'slidespeak' });
    const result = await runDiscoverySequence(folder, { overwrite: false }, deps);
    expect(result.ok).toBe(true);
    expect(seen).toEqual([{ projectName: 'slidespeak', environmentName: 'production' }]);
  });

  test('ensureProject refusing aborts the folder before any checkout/import runs', async () => {
    const calls: string[] = [];
    const deps: DiscoverySequenceDeps = {
      syncFolder: async () => ({ ok: true }),
      ensureProject: async () => ({ ok: false, code: 'DOKPLOY_FOLDER_NOT_INITIALIZED', message: 'no keep.lock' }),
      checkFolderDirty: async () => {
        calls.push('checkFolderDirty');
        return { ok: true };
      },
      checkoutBranch: async () => {
        calls.push('checkout');
        return { ok: true, created: false };
      },
      importIntoBranch: async () => {
        calls.push('import');
        return okImport([]);
      },
    };
    const result = await runDiscoverySequence(samplePlanFolder(), { overwrite: false }, deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('DOKPLOY_FOLDER_NOT_INITIALIZED');
    expect(result.environments).toEqual([]);
    expect(calls).toEqual([]);
  });

  test('a checkout failure on environment 2 aborts the REST of the folder — environment 1 still reports', async () => {
    const importCalls: string[] = [];
    // staging first, production last (the new order) — environment 1 is
    // staging (completes), environment 2 is production (fails checkout).
    const folder = samplePlanFolder({
      environments: [samplePlanEnv({ environmentName: 'production' }), samplePlanEnv({ environmentName: 'staging' })],
    });
    const deps: DiscoverySequenceDeps = {
      syncFolder: async () => ({ ok: true }),
      ensureProject: async () => ({ ok: true, projectId: 'proj_1', created: false }),
      checkFolderDirty: async () => ({ ok: true }),
      checkoutBranch: async (_r, _f, _p, branchName) => {
        if (branchName === 'production') return { ok: false, code: 'DOKPLOY_CHECKOUT_FAILED', message: 'boom' };
        return { ok: true, created: false };
      },
      importIntoBranch: async (_r, _f, env) => {
        importCalls.push(env.environmentName);
        return okImport(['A']);
      },
    };
    const result = await runDiscoverySequence(folder, { overwrite: false }, deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('DOKPLOY_CHECKOUT_FAILED');
    expect(result.environments.map((e) => e.environmentName)).toEqual(['staging']); // only the completed one
    expect(importCalls).toEqual(['staging']); // production's import never ran
  });

  test('a service-read error from importIntoBranch aborts the folder with no push attempted for that step', async () => {
    const folder = samplePlanFolder({
      environments: [samplePlanEnv({ environmentName: 'production' })],
    });
    const deps: DiscoverySequenceDeps = {
      syncFolder: async () => ({ ok: true }),
      ensureProject: async () => ({ ok: true, projectId: 'proj_1', created: false }),
      checkFolderDirty: async () => ({ ok: true }),
      checkoutBranch: async () => ({ ok: true, created: false }),
      importIntoBranch: async () => ({ ok: false, code: 'DOKPLOY_APP_NOT_FOUND', message: 'no such compose service' }),
    };
    const result = await runDiscoverySequence(folder, { overwrite: false }, deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('DOKPLOY_APP_NOT_FOUND');
    expect(result.environments).toEqual([]);
  });

  test('a dirty folder (checkFolderDirty refuses) aborts with zero checkout/import calls (defect fix)', async () => {
    const calls: string[] = [];
    const deps: DiscoverySequenceDeps = {
      syncFolder: async () => ({ ok: true }),
      ensureProject: async () => ({ ok: true, projectId: 'proj_1', created: false }),
      checkFolderDirty: async () => ({ ok: false, code: 'DOKPLOY_FOLDER_DIRTY', message: 'unpushed changes' }),
      checkoutBranch: async () => {
        calls.push('checkout');
        return { ok: true, created: false };
      },
      importIntoBranch: async () => {
        calls.push('import');
        return okImport([]);
      },
    };
    const result = await runDiscoverySequence(samplePlanFolder(), { overwrite: false }, deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('DOKPLOY_FOLDER_DIRTY');
    expect(result.environments).toEqual([]);
    expect(calls).toEqual([]); // no checkout, no import
  });

  test('checkFolderDirty is never called for a folder whose project was just created this run', async () => {
    const dirtyCalls: true[] = [];
    const deps: DiscoverySequenceDeps = {
      syncFolder: async () => ({ ok: true }),
      ensureProject: async () => ({ ok: true, projectId: 'proj_new', created: true }),
      checkFolderDirty: async () => {
        dirtyCalls.push(true);
        throw new Error('should not be called — a brand-new project has nothing to be dirty about');
      },
      checkoutBranch: async () => ({ ok: true, created: true }),
      importIntoBranch: async () => okImport(['A']),
    };
    const result = await runDiscoverySequence(samplePlanFolder(), { overwrite: false }, deps);
    expect(result.ok).toBe(true);
    expect(dirtyCalls.length).toBe(0);
  });

  test('--overwrite is threaded through to every importIntoBranch call unchanged', async () => {
    const overwriteFlags: boolean[] = [];
    const folder = samplePlanFolder({
      environments: [samplePlanEnv({ environmentName: 'production' }), samplePlanEnv({ environmentName: 'staging' })],
    });
    const deps: DiscoverySequenceDeps = {
      syncFolder: async () => ({ ok: true }),
      ensureProject: async () => ({ ok: true, projectId: 'proj_1', created: false }),
      checkFolderDirty: async () => ({ ok: true }),
      checkoutBranch: async () => ({ ok: true, created: false }),
      importIntoBranch: async (_r, _f, _env, overwrite) => {
        overwriteFlags.push(overwrite);
        return okImport(['A']);
      },
    };
    await runDiscoverySequence(folder, { overwrite: true }, deps);
    expect(overwriteFlags).toEqual([true, true]);
  });
});

describe('runDiscoverySequence: bare capy first, in each folder, before anything is written into it', () => {
  test('syncFolder runs FIRST (before ensureProject), for this folder\'s repoDir and folder', async () => {
    const calls: string[] = [];
    const deps: DiscoverySequenceDeps = {
      syncFolder: async (repoDir, folder) => {
        calls.push(`sync:${repoDir}:${folder}`);
        return { ok: true };
      },
      ensureProject: async () => {
        calls.push('ensureProject');
        return { ok: true, projectId: 'proj_1', created: false };
      },
      checkFolderDirty: async () => {
        calls.push('checkFolderDirty');
        return { ok: true };
      },
      checkoutBranch: async () => {
        calls.push('checkout');
        return { ok: true, created: false };
      },
      importIntoBranch: async () => {
        calls.push('import');
        return okImport(['A']);
      },
    };
    const result = await runDiscoverySequence(samplePlanFolder({ repoDir: '/repos/a', folder: 'svc' }), { overwrite: false }, deps);
    expect(result.ok).toBe(true);
    expect(calls).toEqual(['sync:/repos/a:svc', 'ensureProject', 'checkFolderDirty', 'checkout', 'import']);
  });

  test('a folder bare capy could not settle is skipped with its coded failure and the rows: nothing is initialised, checked out or imported into it', async () => {
    const calls: string[] = [];
    const conflict = { ok: false as const, code: 'SECRETS_CONFLICT' as const, conflict_id: 'c_9f2e41a07b3d', conflicts: [] };
    const deps: DiscoverySequenceDeps = {
      syncFolder: async () => ({ ok: false, code: 'SECRETS_CONFLICT', message: 'X differs', conflict }),
      ensureProject: async () => {
        calls.push('ensureProject');
        return { ok: true, projectId: 'proj_1', created: false };
      },
      checkFolderDirty: async () => {
        calls.push('checkFolderDirty');
        return { ok: true };
      },
      checkoutBranch: async () => {
        calls.push('checkout');
        return { ok: true, created: false };
      },
      importIntoBranch: async () => {
        calls.push('import');
        return okImport(['A']);
      },
    };
    const result = await runDiscoverySequence(samplePlanFolder(), { overwrite: false }, deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('SECRETS_CONFLICT');
    expect(result.conflict).toEqual(conflict);
    expect(result.environments).toEqual([]);
    expect(calls).toEqual([]);
  });

  test('one stopped folder does not stop the next: each folder is synced on its own', async () => {
    const synced: string[] = [];
    const deps: DiscoverySequenceDeps = {
      syncFolder: async (repoDir) => {
        synced.push(repoDir);
        return repoDir === '/repos/a' ? { ok: false, code: 'STOPPED', message: 'Stopped.' } : { ok: true };
      },
      ensureProject: async () => ({ ok: true, projectId: 'proj_b', created: false }),
      checkFolderDirty: async () => ({ ok: true }),
      checkoutBranch: async () => ({ ok: true, created: false }),
      importIntoBranch: async () => okImport(['A']),
    };
    const results = await runDiscoverySequences(
      [samplePlanFolder({ repoDir: '/repos/a', serviceName: 'a' }), samplePlanFolder({ repoDir: '/repos/b', serviceName: 'b' })],
      { overwrite: false },
      deps,
    );
    expect(synced).toEqual(['/repos/a', '/repos/b']);
    expect(results.map((r) => r.ok)).toEqual([false, true]);
  });
});

describe('runDiscoverySequences', () => {
  test('one folder failing does not stop the NEXT folder from running', async () => {
    const folderA = samplePlanFolder({ repoDir: '/repos/a', serviceName: 'a' });
    const folderB = samplePlanFolder({ repoDir: '/repos/b', serviceName: 'b' });
    const deps: DiscoverySequenceDeps = {
      syncFolder: async () => ({ ok: true }),
      ensureProject: async (repoDir) =>
        repoDir === '/repos/a' ? { ok: false, code: 'DOKPLOY_FOLDER_NOT_INITIALIZED', message: 'x' } : { ok: true, projectId: 'proj_b', created: false },
      checkFolderDirty: async () => ({ ok: true }),
      checkoutBranch: async () => ({ ok: true, created: false }),
      importIntoBranch: async () => okImport(['A']),
    };
    const results = await runDiscoverySequences([folderA, folderB], { overwrite: false }, deps);
    expect(results.length).toBe(2);
    expect(results[0].ok).toBe(false);
    expect(results[1].ok).toBe(true);
  });
});

// ── Connector-level: dry run (zero writes anywhere, never prompts, names only) ──

describe('connector.discover — dry run', () => {
  const SENTINEL = 'discover-sentinel-do-not-leak-4d2a';

  function fakeDiscoveryFetch(calls: Array<{ method: string; url: string }>): FetchLike {
    return (async (url: string, init: { method: string }) => {
      if (init.method !== 'GET') throw new Error(`fakeDiscoveryFetch: unexpected non-GET ${init.method} ${url}`);
      calls.push({ method: init.method, url });
      if (url.includes('project.all')) {
        return {
          status: 200,
          ok: true,
          text: async () =>
            JSON.stringify([
              {
                projectId: 'proj_1',
                name: 'acme',
                environments: [
                  { environmentId: 'env_1', name: 'production', compose: [{ composeId: 'compose_1', name: 'widgets' }] },
                ],
              },
            ]),
        };
      }
      if (url.includes('compose.one')) {
        return {
          status: 200,
          ok: true,
          text: async () =>
            JSON.stringify({
              composeId: 'compose_1',
              env: `SECRET=${SENTINEL}`,
              createEnvFile: true,
              owner: 'acme',
              repository: 'widgets',
              sourceType: 'github',
              branch: 'main',
              composePath: 'docker-compose.yml',
            }),
        };
      }
      throw new Error(`unexpected discovery request: ${url}`);
    }) as FetchLike;
  }

  function ctxWith(): DiscoveryContext {
    return { orgId: 'o', userId: 'u' } as unknown as DiscoveryContext;
  }

  test('resolves the key, reads Dokploy (GET only), and reports the plan — writes nothing, never prompts', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-dryrun-')));
    try {
      initRepo(ROOT, 'git@github.com:acme/widgets.git');
      const calls: Array<{ method: string; url: string }> = [];
      const confirmCalls: true[] = [];
      const pickWinnerCalls: true[] = [];
      const selectVarsCalls: true[] = [];
      const connector = createDokployConnector({
        fetch: fakeDiscoveryFetch(calls),
        env: { T: 'x' },
        cwd: ROOT,
        confirm: async () => {
          confirmCalls.push(true);
          return true;
        },
        pickCollisionWinner: async () => {
          pickWinnerCalls.push(true);
          return 'compose_1';
        },
        selectVars: async (c: readonly string[]) => {
          selectVarsCalls.push(true);
          return c;
        },
      });

      const outcome = await connector.discover!(ctxWith(), {
        nonTty: true,
        dryRun: true,
        baseUrl: 'https://dokploy.example.com',
        tokenEnv: 'T',
      } as ConnectOpts);

      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.dryRun).toBe(true);
      expect(outcome.applied).toBeUndefined();
      expect(outcome.plan.folders.length).toBe(1);
      expect(outcome.plan.folders[0].folder).toBe('');
      expect(outcome.plan.folders[0].initialized).toBe(false);
      expect(outcome.plan.folders[0].environments[0].variableCount).toBe(1);

      for (const c of calls) expect(c.method).toBe('GET');
      expect(calls.every((c) => c.url.includes('project.all') || c.url.includes('compose.one'))).toBe(true);

      expect(confirmCalls.length).toBe(0);
      expect(pickWinnerCalls.length).toBe(0);
      expect(selectVarsCalls.length).toBe(0);

      expect(existsSync(join(ROOT, 'keep.lock'))).toBe(false);
      expect(existsSync(join(ROOT, '.env'))).toBe(false);

      const chunks: string[] = [];
      const record = (...a: unknown[]) => void chunks.push(a.map(String).join(' '));
      const logSpy = spyOn(console, 'log').mockImplementation(record as never);
      const errSpy = spyOn(console, 'error').mockImplementation(record as never);
      const command = new ConnectCommand(false);
      try {
        await (command as unknown as { executeDiscovery: Function }).executeDiscovery(
          connector,
          'dokploy',
          ctxWith(),
          { nonTty: true, dryRun: true, baseUrl: 'https://dokploy.example.com', tokenEnv: 'T', json: true } as ConnectOpts,
        );
      } finally {
        logSpy.mockRestore();
        errSpy.mockRestore();
      }
      const printed = chunks.join('\n');
      expect(printed).not.toContain(SENTINEL);
      expect(JSON.parse(printed.trim())).toMatchObject({ ok: true, dryRun: true });
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  test('the plan prints the exact command sequence per folder — checkout -b for an uninitialized folder, --overwrite named when passed', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-sequence-print-')));
    try {
      initRepo(ROOT, 'git@github.com:acme/widgets.git');
      const calls: Array<{ method: string; url: string }> = [];
      const connector = createDokployConnector({ fetch: fakeDiscoveryFetch(calls), env: { T: 'x' }, cwd: ROOT });

      const textChunks: string[] = [];
      const logSpy = spyOn(console, 'log').mockImplementation(((...a: unknown[]) => void textChunks.push(a.map(String).join(' '))) as never);
      const errSpy = spyOn(console, 'error').mockImplementation((() => {}) as never);
      try {
        await (new ConnectCommand(false) as unknown as { executeDiscovery: Function }).executeDiscovery(
          connector,
          'dokploy',
          ctxWith(),
          { nonTty: true, dryRun: true, baseUrl: 'https://d', tokenEnv: 'T', overwrite: true } as ConnectOpts,
        );
      } finally {
        logSpy.mockRestore();
        errSpy.mockRestore();
      }
      const printed = textChunks.join('\n');
      expect(printed).toContain('capy (init)');
      expect(printed).toContain('checkout -b production');
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  test('runs from an uninitialized clone (a git repo with no keep.lock): does not exit, plan produced', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-dryrun-uninit-')));
    try {
      initRepo(ROOT, 'git@github.com:acme/widgets.git');
      expect(existsSync(join(ROOT, 'keep.lock'))).toBe(false);
      const calls: Array<{ method: string; url: string }> = [];
      const connector = createDokployConnector({ fetch: fakeDiscoveryFetch(calls), env: { T: 'x' }, cwd: ROOT });
      const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => {
        throw new Error(`process.exit(${code}) should not have been called — discovery needs no keep.lock`);
      }) as never);
      try {
        const outcome = await connector.discover!(ctxWith(), {
          nonTty: true,
          dryRun: true,
          baseUrl: 'https://dokploy.example.com',
          tokenEnv: 'T',
        } as ConnectOpts);
        expect(outcome.ok).toBe(true);
        if (!outcome.ok) return;
        expect(outcome.plan.folders.length).toBe(1);
      } finally {
        exitSpy.mockRestore();
      }
      expect(existsSync(join(ROOT, 'keep.lock'))).toBe(false);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  test('runs from a PARENT folder of several repos (cwd itself is not a repo, no keep.lock anywhere): does not exit, plan produced', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-dryrun-parent-')));
    try {
      const repoA = join(ROOT, 'widgets');
      const repoB = join(ROOT, 'gadgets');
      initRepo(repoA, 'git@github.com:acme/widgets.git');
      initRepo(repoB, 'git@github.com:acme/gadgets.git');
      expect(existsSync(join(ROOT, 'keep.lock'))).toBe(false);
      expect(existsSync(join(repoA, 'keep.lock'))).toBe(false);
      expect(existsSync(join(repoB, 'keep.lock'))).toBe(false);

      const calls: Array<{ method: string; url: string }> = [];
      const fetchImpl: FetchLike = (async (url: string, init: { method: string }) => {
        if (init.method !== 'GET') throw new Error(`unexpected non-GET ${init.method} ${url}`);
        calls.push({ method: init.method, url });
        if (url.includes('project.all')) {
          return {
            status: 200,
            ok: true,
            text: async () =>
              JSON.stringify([
                {
                  projectId: 'proj_1',
                  name: 'acme',
                  environments: [
                    {
                      environmentId: 'env_1',
                      name: 'production',
                      compose: [
                        { composeId: 'compose_widgets', name: 'widgets' },
                        { composeId: 'compose_gadgets', name: 'gadgets' },
                      ],
                    },
                  ],
                },
              ]),
          };
        }
        const isWidgets = url.includes('compose_widgets');
        return {
          status: 200,
          ok: true,
          text: async () =>
            JSON.stringify({
              composeId: isWidgets ? 'compose_widgets' : 'compose_gadgets',
              env: 'A=1',
              createEnvFile: true,
              owner: 'acme',
              repository: isWidgets ? 'widgets' : 'gadgets',
              sourceType: 'github',
              composePath: 'docker-compose.yml',
            }),
        };
      }) as FetchLike;

      const connector = createDokployConnector({ fetch: fetchImpl, env: { T: 'x' }, cwd: ROOT });
      const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => {
        throw new Error(`process.exit(${code}) should not have been called — discovery needs no keep.lock`);
      }) as never);
      try {
        const outcome = await connector.discover!(ctxWith(), {
          nonTty: true,
          dryRun: true,
          baseUrl: 'https://d',
          tokenEnv: 'T',
        } as ConnectOpts);
        expect(outcome.ok).toBe(true);
        if (!outcome.ok) return;
        expect(outcome.plan.folders.map((f) => f.serviceName).sort()).toEqual(['gadgets', 'widgets']);
        expect(outcome.plan.folders.map((f) => f.repoDir).sort()).toEqual([repoA, repoB].sort());
      } finally {
        exitSpy.mockRestore();
      }
      expect(existsSync(join(ROOT, 'keep.lock'))).toBe(false);
      expect(existsSync(join(repoA, 'keep.lock'))).toBe(false);
      expect(existsSync(join(repoB, 'keep.lock'))).toBe(false);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  test('never prompts for the key, even with a real TTY and a store that would otherwise ask', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-dryrun-nokey-')));
    try {
      initRepo(ROOT, 'git@github.com:acme/widgets.git');
      const promptCalls: boolean[] = [];
      const getConnectorSecret = async (_name: string, opts: { interactive: boolean }) => {
        if (opts.interactive) promptCalls.push(true);
        return null;
      };
      const connector = createDokployConnector({ fetch: async () => { throw new Error('must not fetch — token missing'); }, env: {}, cwd: ROOT, getConnectorSecret });
      const savedTTY = process.stdin.isTTY;
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
      try {
        const outcome = await connector.discover!(ctxWith(), {
          nonTty: false,
          dryRun: true,
          baseUrl: 'https://dokploy.example.com',
        } as ConnectOpts);
        expect(outcome.ok).toBe(false);
        expect((outcome as { code: string }).code).toBe('DOKPLOY_TOKEN_MISSING');
      } finally {
        Object.defineProperty(process.stdin, 'isTTY', { value: savedTTY, configurable: true });
      }
      expect(promptCalls.length).toBe(0);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });
});

// ── Connector-level: collisions ──────────────────────────────────────────────

describe('connector.discover — collisions', () => {
  function collidingFetch(calls: Array<{ method: string; url: string }>): FetchLike {
    return (async (url: string, init: { method: string }) => {
      if (init.method !== 'GET') throw new Error(`collidingFetch: unexpected non-GET ${init.method} ${url}`);
      calls.push({ method: init.method, url });
      if (url.includes('project.all')) {
        return {
          status: 200,
          ok: true,
          text: async () =>
            JSON.stringify([
              {
                projectId: 'proj_1',
                name: 'slidespeak',
                environments: [
                  {
                    environmentId: 'env_1',
                    name: 'production',
                    compose: [
                      { composeId: 'compose_a', name: 'backend' },
                      { composeId: 'compose_b', name: 'backend-stack' },
                    ],
                  },
                ],
              },
            ]),
        };
      }
      const id = url.includes('compose_a') ? 'compose_a' : 'compose_b';
      return {
        status: 200,
        ok: true,
        text: async () =>
          JSON.stringify({
            composeId: id,
            env: `V_${id}=1`,
            createEnvFile: true,
            owner: 'slidespeak',
            repository: 'backend-stack',
            sourceType: 'github',
            composePath: 'backend/deployment/docker-compose.yml',
          }),
      };
    }) as FetchLike;
  }

  function ctxWith(): DiscoveryContext {
    return { orgId: 'o', userId: 'u' } as unknown as DiscoveryContext;
  }

  test('non-interactive with an unresolved collision: DOKPLOY_MAPPING_COLLISION, zero writes', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-collision-nontty-')));
    try {
      initRepo(ROOT, 'git@github.com:slidespeak/backend-stack.git');
      const calls: Array<{ method: string; url: string }> = [];
      const connector = createDokployConnector({ fetch: collidingFetch(calls), env: { T: 'x' }, cwd: ROOT });
      const outcome = await connector.discover!(ctxWith(), {
        nonTty: true,
        baseUrl: 'https://d',
        tokenEnv: 'T',
      } as ConnectOpts);
      expect(outcome.ok).toBe(false);
      expect((outcome as { code: string }).code).toBe('DOKPLOY_MAPPING_COLLISION');
      expect(existsSync(join(ROOT, 'keep.lock'))).toBe(false);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  // Cosmetic defect fix: `plan.folders` legitimately has TWO entries for
  // this ONE (repoDir, folder) — the two colliding candidates, still shown
  // separately since a dry run never asks for a winner. The commit preview
  // must still report the UNIQUE paths a real apply would actually write
  // (keep.lock + .gitignore, 2 — never 4, one pair per candidate).
  test('dry run with a collision: the commit preview counts UNIQUE paths per repo, never one count per colliding candidate', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-collision-dryrun-')));
    try {
      initRepo(ROOT, 'git@github.com:slidespeak/backend-stack.git');
      const calls: Array<{ method: string; url: string }> = [];
      const connector = createDokployConnector({ fetch: collidingFetch(calls), env: { T: 'x' }, cwd: ROOT });
      const outcome = await connector.discover!(ctxWith(), {
        nonTty: true,
        dryRun: true,
        baseUrl: 'https://d',
        tokenEnv: 'T',
      } as ConnectOpts);
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      // The bug's precondition: two plan.folders entries sharing ONE
      // (repoDir, folder) — the two colliding candidates.
      expect(outcome.plan.folders.length).toBe(2);
      expect(outcome.plan.folders[0].repoDir).toBe(outcome.plan.folders[1].repoDir);
      expect(outcome.plan.folders[0].folder).toBe(outcome.plan.folders[1].folder);
      const folder = outcome.plan.folders[0].folder;

      expect(outcome.commits?.length).toBe(1);
      const commit = outcome.commits![0];
      expect(commit.ok).toBe(true);
      if (!commit.ok || !commit.dryRun) return;
      expect(commit.wouldCommitFiles.length).toBe(2);
      expect(commit.wouldCommitFiles).toEqual([`${folder}/keep.lock`, `${folder}/.gitignore`]);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });
});

// ── Confirmation gate for a real (non-dry-run) apply ────────────────────────
//
// A single, non-colliding service — collisions have their own gate (above),
// checked first. The plan-level gate is checked BEFORE any per-folder work
// starts, so `ctx.serviceClient.initializeProject` throwing a SENTINEL the
// moment it is actually called proves whether the gate held (never reached)
// or was passed (the folder's own `ensureProject` step ran far enough to
// attempt it — surfaced as a coded per-folder failure, never a rejected
// promise: `runDiscoverySequence` never lets a step's throw escape
// unconverted, see its own doc).

describe('connector.discover — confirmation required for a real apply', () => {
  const SENTINEL_APPLY_ATTEMPTED = '__apply_attempted_sentinel__';

  function singleServiceFetch(calls: Array<{ method: string; url: string }>): FetchLike {
    return (async (url: string, init: { method: string }) => {
      if (init.method !== 'GET') throw new Error(`singleServiceFetch: unexpected non-GET ${init.method} ${url}`);
      calls.push({ method: init.method, url });
      if (url.includes('project.all')) {
        return {
          status: 200,
          ok: true,
          text: async () =>
            JSON.stringify([
              {
                projectId: 'proj_1',
                name: 'acme',
                environments: [
                  { environmentId: 'env_1', name: 'production', compose: [{ composeId: 'compose_1', name: 'widgets' }] },
                ],
              },
            ]),
        };
      }
      return {
        status: 200,
        ok: true,
        text: async () =>
          JSON.stringify({
            composeId: 'compose_1',
            env: 'A=1',
            createEnvFile: true,
            owner: 'acme',
            repository: 'widgets',
            sourceType: 'github',
            composePath: 'docker-compose.yml',
          }),
      };
    }) as FetchLike;
  }

  /** Throws the moment a real apply's project-init step is attempted — never reached if the plan-level gate holds. */
  function ctxThatThrowsOnApply(): DiscoveryContext {
    return {
      orgId: 'o',
      userId: 'u',
      serviceClient: {
        // An empty (successful) listing — never `DOKPLOY_PROJECT_LOOKUP_FAILED`
        // — so the run reaches `initializeProject`, which is the sentinel.
        listProjects: async () => [],
        initializeProject: async () => {
          throw new Error(SENTINEL_APPLY_ATTEMPTED);
        },
      },
    } as unknown as DiscoveryContext;
  }

  test('non-interactive, no --yes: refuses DOKPLOY_CONFIRMATION_REQUIRED, zero writes, apply never attempted', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-confirm-required-')));
    try {
      initRepo(ROOT, 'git@github.com:acme/widgets.git');
      const calls: Array<{ method: string; url: string }> = [];
      const connector = createDokployConnector({ fetch: singleServiceFetch(calls), env: { T: 'x' }, cwd: ROOT });
      const outcome = await connector.discover!(ctxThatThrowsOnApply(), {
        nonTty: true,
        baseUrl: 'https://d',
        tokenEnv: 'T',
      } as ConnectOpts);
      expect(outcome.ok).toBe(false);
      expect((outcome as { code: string }).code).toBe('DOKPLOY_CONFIRMATION_REQUIRED');
      expect(existsSync(join(ROOT, 'keep.lock'))).toBe(false);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  // Vince, 2026-09-26 decision (REPLACES the old "org has ANY existing
  // project still refuses" rule): under `--yes`, an existing project whose
  // name does NOT match this folder's own default is now IRRELEVANT — the
  // real-world bug this fixes was a stray, unrelated, empty project named
  // `root` blocking every `--yes` auto-create. This seeds a REAL master key
  // (like the `--no-push` describe block below) so the full sequence — init,
  // checkout, import — runs for real, proving "creates, then checkout and
  // import run" end to end, not merely that `initializeProject` was reached.
  test('non-interactive --yes, org holds only an UNRELATED project ("root"): creates <repo>/<folder>, then checkout and import run', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-unrelated-root-')));
    const globalDirName = `.capy-test-unrelated-root-${process.pid}-${Date.now()}`;
    const savedDirName = process.env.CAPY_GLOBAL_DIR_NAME;
    process.env.CAPY_GLOBAL_DIR_NAME = globalDirName;
    try {
      initRepo(ROOT, 'git@github.com:acme/widgets.git');

      const orgId = 'org_unrelated_root_test';
      const userId = 'user_unrelated_root_test';
      const masterKey = randomBytes(32);
      await wrapAndSaveMasterKey(masterKey, orgId, userId, {
        coDecrypt: async (_oid: string, ct: string) => ct,
        wrapOuterLayer: async (_oid: string, pt: string) => pt,
      });

      const initializeProjectNames: string[] = [];
      const calls: Array<{ method: string; url: string }> = [];
      const ctx: DiscoveryContext = {
        orgId,
        userId,
        authService: {} as unknown as DiscoveryContext['authService'],
        serviceClient: {
          // The stray, unrelated, EMPTY project ("root") that used to block
          // every `--yes` auto-create — its name never matches this
          // folder's own default ("widgets"), so it must no longer refuse.
          listProjects: async () => [{ id: 'proj_root', name: 'root', organization_id: orgId }],
          initializeProject: async (name: string) => {
            initializeProjectNames.push(name);
            return { org_id: orgId, project_id: 'proj_new_widgets', project_name: name };
          },
          coDecrypt: async (_oid: string, ct: string) => ({ plaintext: ct }),
          wrapOuterLayer: async (_oid: string, pt: string) => ({ ciphertext: pt }),
          listBranches: async () => [],
          createBranch: async (projectId: string) => ({ id: 'b1', name: 'production', project_id: projectId, is_protected: false }),
          getDecryptData: async () => ({ env_content: '', keep_file: '', decrypt_key: '', expires_at: new Date().toISOString() }),
        } as unknown as DiscoveryContext['serviceClient'],
      };

      const connector = createDokployConnector({ fetch: singleServiceFetch(calls), env: { T: 'x' }, cwd: ROOT });
      const outcome = await connector.discover!(ctx, {
        nonTty: true,
        baseUrl: 'https://d',
        tokenEnv: 'T',
        yes: true,
        noPush: true,
      } as ConnectOpts);

      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.applied?.length).toBe(1);
      const folderResult = outcome.applied![0];
      expect(folderResult.ok).toBe(true);
      if (!folderResult.ok) return;
      expect(folderResult.projectCreated).toBe(true);
      // Checkout + import really ran, not merely "reached initializeProject".
      expect(folderResult.environments.length).toBeGreaterThan(0);
      expect(initializeProjectNames).toEqual([
        defaultDiscoveryProjectName(ROOT, '', { host: 'github.com', owner: 'acme', repo: 'widgets' }),
      ]);
      expect(existsSync(join(ROOT, 'keep.lock'))).toBe(true);
    } finally {
      if (savedDirName === undefined) delete process.env.CAPY_GLOBAL_DIR_NAME;
      else process.env.CAPY_GLOBAL_DIR_NAME = savedDirName;
      rmSync(join(homedir(), globalDirName), { recursive: true, force: true });
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  // Vince, 2026-09-26 decision: the ONLY existing-project case that still
  // refuses under `--yes` is a name that matches this folder's own default —
  // compared trimmed and case-insensitively (`normalizeProjectName`), so
  // `"  Widgets "` refuses exactly like an exact-string `"widgets"` would.
  test('non-interactive --yes, an EXISTING project with the SAME default name (case/whitespace-insensitive): refuses DOKPLOY_PROJECT_NAME_EXISTS, zero writes', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-name-exists-')));
    try {
      initRepo(ROOT, 'git@github.com:acme/widgets.git');
      const calls: Array<{ method: string; url: string }> = [];
      const initializeProjectCalls: true[] = [];
      const connector = createDokployConnector({ fetch: singleServiceFetch(calls), env: { T: 'x' }, cwd: ROOT });
      const ctx: DiscoveryContext = {
        orgId: 'o',
        userId: 'u',
        serviceClient: {
          listProjects: async () => [{ id: 'proj_existing', name: '  Widgets ', organization_id: 'o' }],
          initializeProject: async () => {
            initializeProjectCalls.push(true);
            throw new Error('must not be called — a same-name project refuses under --yes');
          },
        },
      } as unknown as DiscoveryContext;
      const outcome = await connector.discover!(ctx, {
        nonTty: true,
        baseUrl: 'https://d',
        tokenEnv: 'T',
        yes: true,
      } as ConnectOpts);
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.applied?.length).toBe(1);
      const folderResult = outcome.applied![0];
      expect(folderResult.ok).toBe(false);
      if (folderResult.ok) return;
      expect(folderResult.code).toBe('DOKPLOY_PROJECT_NAME_EXISTS');
      expect(folderResult.message).toContain('widgets');
      expect(initializeProjectCalls.length).toBe(0);
      expect(existsSync(join(ROOT, 'keep.lock'))).toBe(false);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });


  test('--json with a real TTY: the confirmation gate is still non-interactive (never a raw prompt interleaved with JSON)', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-confirm-json-')));
    try {
      initRepo(ROOT, 'git@github.com:acme/widgets.git');
      const calls: Array<{ method: string; url: string }> = [];
      const confirmCalls: true[] = [];
      const connector = createDokployConnector({
        fetch: singleServiceFetch(calls),
        env: { T: 'x' },
        cwd: ROOT,
        confirm: async () => {
          confirmCalls.push(true);
          return true;
        },
      });
      const savedTTY = process.stdin.isTTY;
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
      try {
        const outcome = await connector.discover!(ctxThatThrowsOnApply(), {
          nonTty: false,
          json: true,
          baseUrl: 'https://d',
          tokenEnv: 'T',
        } as ConnectOpts);
        expect(outcome.ok).toBe(false);
        expect((outcome as { code: string }).code).toBe('DOKPLOY_CONFIRMATION_REQUIRED');
      } finally {
        Object.defineProperty(process.stdin, 'isTTY', { value: savedTTY, configurable: true });
      }
      expect(confirmCalls.length).toBe(0);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  test('interactive: the confirm message states the command sequence, never a value', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-confirm-message-')));
    try {
      initRepo(ROOT, 'git@github.com:acme/widgets.git');
      const calls: Array<{ method: string; url: string }> = [];
      const messages: string[] = [];
      const connector = createDokployConnector({
        fetch: singleServiceFetch(calls),
        env: { T: 'x' },
        cwd: ROOT,
        confirm: async (message: string) => {
          messages.push(message);
          return false; // decline — proves the message was shown before any write, without needing real crypto.
        },
      });
      const savedTTY = process.stdin.isTTY;
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
      const outcome = await (async () => {
        try {
          return await connector.discover!(ctxThatThrowsOnApply(), {
            nonTty: false,
            baseUrl: 'https://d',
            tokenEnv: 'T',
          } as ConnectOpts);
        } finally {
          Object.defineProperty(process.stdin, 'isTTY', { value: savedTTY, configurable: true });
        }
      })();
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.cancelled).toBe(true);
      expect(outcome.applied).toEqual([]);
      expect(messages.length).toBe(1);
      expect(messages[0]).toContain('1 step(s)');
      expect(messages[0]).toContain('widgets');
      expect(messages[0]).toContain('checkout -b production');
      expect(existsSync(join(ROOT, 'keep.lock'))).toBe(false);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  test('TTY + --yes: skips the plan-level confirm entirely and proceeds into the folder sequence (defect fix)', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-confirm-yes-tty-')));
    try {
      initRepo(ROOT, 'git@github.com:acme/widgets.git');
      const calls: Array<{ method: string; url: string }> = [];
      const confirmCalls: true[] = [];
      const connector = createDokployConnector({
        fetch: singleServiceFetch(calls),
        env: { T: 'x' },
        cwd: ROOT,
        confirm: async () => {
          confirmCalls.push(true);
          return false;
        },
        // Interactive, so `ensureProject` asks — answering "new project"
        // lets the run reach `initializeProject`, which throws the sentinel,
        // proving the plan-level confirm really was skipped.
        askExistingOrNewProject: async () => DISCOVERY_NEW_PROJECT,
      });
      const savedTTY = process.stdin.isTTY;
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
      const outcome = await (async () => {
        try {
          return await connector.discover!(ctxThatThrowsOnApply(), {
            nonTty: false,
            baseUrl: 'https://d',
            tokenEnv: 'T',
            yes: true,
          } as ConnectOpts);
        } finally {
          Object.defineProperty(process.stdin, 'isTTY', { value: savedTTY, configurable: true });
        }
      })();
      // Never asked to confirm the PLAN — --yes means proceed, on a TTY or not.
      expect(confirmCalls.length).toBe(0);
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      const folderResult = outcome.applied![0];
      expect(folderResult.ok).toBe(false);
      if (folderResult.ok) return;
      // The sentinel surfaced INSIDE the coded failure — proving `initializeProject`
      // really was reached, i.e. the plan-level gate was passed.
      expect(folderResult.message).toContain(SENTINEL_APPLY_ATTEMPTED);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });
});

// ── ensureProjectSafe defect fixes: lookup failure, project naming ─────────
//
// Both reachable with the SAME sentinel-throwing `initializeProject`
// pattern the confirmation-gate tests above use — no real master key
// needed, since these two defects are both resolved BEFORE key resolution
// ever runs.

describe('connector.discover — ensureProjectSafe defect fixes', () => {
  function singleServiceFetch(calls: Array<{ method: string; url: string }>): FetchLike {
    return (async (url: string, init: { method: string }) => {
      if (init.method !== 'GET') throw new Error(`unexpected non-GET ${init.method} ${url}`);
      calls.push({ method: init.method, url });
      if (url.includes('project.all')) {
        return {
          status: 200,
          ok: true,
          text: async () =>
            JSON.stringify([
              {
                projectId: 'proj_1',
                name: 'acme',
                environments: [
                  { environmentId: 'env_1', name: 'production', compose: [{ composeId: 'compose_1', name: 'widgets' }] },
                ],
              },
            ]),
        };
      }
      return {
        status: 200,
        ok: true,
        text: async () =>
          JSON.stringify({
            composeId: 'compose_1',
            env: 'A=1',
            createEnvFile: true,
            owner: 'acme',
            repository: 'widgets',
            sourceType: 'github',
            composePath: 'docker-compose.yml',
          }),
      };
    }) as FetchLike;
  }

  test('a listProjects failure aborts the folder DOKPLOY_PROJECT_LOOKUP_FAILED — never silently offers "create new"', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-lookup-failed-')));
    try {
      initRepo(ROOT, 'git@github.com:acme/widgets.git');
      const calls: Array<{ method: string; url: string }> = [];
      const askExistingOrNewCalls: true[] = [];
      const initializeProjectCalls: true[] = [];
      const connector = createDokployConnector({
        fetch: singleServiceFetch(calls),
        env: { T: 'x' },
        cwd: ROOT,
        // Never asked — a lookup failure aborts BEFORE the existing-vs-new
        // choice, which is the whole point of the fix (offering "create
        // new" on a failed lookup risks a duplicate project).
        askExistingOrNewProject: async () => {
          askExistingOrNewCalls.push(true);
          return DISCOVERY_NEW_PROJECT;
        },
      });
      const ctx: DiscoveryContext = {
        orgId: 'o',
        userId: 'u',
        serviceClient: {
          listProjects: async () => {
            throw new Error('network down');
          },
          initializeProject: async () => {
            initializeProjectCalls.push(true);
            throw new Error('should not be called — the lookup failed first');
          },
        },
      } as unknown as DiscoveryContext;
      const savedTTY = process.stdin.isTTY;
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
      const outcome = await (async () => {
        try {
          return await connector.discover!(ctx, { nonTty: false, baseUrl: 'https://d', tokenEnv: 'T', yes: true } as ConnectOpts);
        } finally {
          Object.defineProperty(process.stdin, 'isTTY', { value: savedTTY, configurable: true });
        }
      })();
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      const folderResult = outcome.applied![0];
      expect(folderResult.ok).toBe(false);
      if (folderResult.ok) return;
      expect(folderResult.code).toBe('DOKPLOY_PROJECT_LOOKUP_FAILED');
      expect(askExistingOrNewCalls.length).toBe(0);
      expect(initializeProjectCalls.length).toBe(0);
      expect(existsSync(join(ROOT, 'keep.lock'))).toBe(false);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  // Vince, 2026-09-26, decision #4: a default project name over 255 chars is
  // refused (never truncated), before any write. Built with an oversized
  // FOLDER segment (rather than an oversized repo/origin name) so the
  // service still matches normally against `acme/widgets` — only the
  // resulting default's length is what's under test.
  test('a default project name over 255 chars refuses DOKPLOY_PROJECT_NAME_TOO_LONG under --yes, before any write', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-name-toolong-')));
    try {
      initRepo(ROOT, 'git@github.com:acme/widgets.git');
      const longFolder = 'a'.repeat(300);
      const calls: Array<{ method: string; url: string }> = [];
      const initNames: string[] = [];
      const fetchFn: FetchLike = (async (url: string, init: { method: string }) => {
        if (init.method !== 'GET') throw new Error(`unexpected non-GET ${init.method} ${url}`);
        calls.push({ method: init.method, url });
        if (url.includes('project.all')) {
          return {
            status: 200,
            ok: true,
            text: async () =>
              JSON.stringify([
                {
                  projectId: 'proj_1',
                  name: 'acme',
                  environments: [
                    { environmentId: 'env_1', name: 'production', compose: [{ composeId: 'compose_1', name: 'widgets' }] },
                  ],
                },
              ]),
          };
        }
        return {
          status: 200,
          ok: true,
          text: async () =>
            JSON.stringify({
              composeId: 'compose_1',
              env: 'A=1',
              createEnvFile: true,
              owner: 'acme',
              repository: 'widgets',
              sourceType: 'github',
              composePath: `${longFolder}/docker-compose.yml`,
            }),
        };
      }) as FetchLike;
      const connector = createDokployConnector({
        fetch: fetchFn,
        env: { T: 'x' },
        cwd: ROOT,
        askExistingOrNewProject: async () => DISCOVERY_NEW_PROJECT,
        askDiscoveryProjectName: async () => {
          throw new Error('must not be asked — --yes uses the default outright');
        },
      });
      const ctx: DiscoveryContext = {
        orgId: 'o',
        userId: 'u',
        serviceClient: {
          listProjects: async () => [],
          initializeProject: async (name: string) => {
            initNames.push(name);
            throw new Error('must never be called — an over-long name must refuse first');
          },
        },
      } as unknown as DiscoveryContext;
      const savedTTY = process.stdin.isTTY;
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
      const outcome = await (async () => {
        try {
          return await connector.discover!(ctx, { nonTty: false, baseUrl: 'https://d', tokenEnv: 'T', yes: true } as ConnectOpts);
        } finally {
          Object.defineProperty(process.stdin, 'isTTY', { value: savedTTY, configurable: true });
        }
      })();
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      const folderResult = outcome.applied![0];
      expect(folderResult.ok).toBe(false);
      if (folderResult.ok) return;
      expect(folderResult.code).toBe('DOKPLOY_PROJECT_NAME_TOO_LONG');
      expect(folderResult.message).toContain(longFolder); // the folder is named in the refusal
      expect(initNames.length).toBe(0);
      expect(existsSync(join(ROOT, longFolder, 'keep.lock'))).toBe(false);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  test('a new project asks for its name (default = the computed default), and initializes with the CHOSEN name', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-name-ask-')));
    try {
      initRepo(ROOT, 'git@github.com:acme/widgets.git');
      const calls: Array<{ method: string; url: string }> = [];
      const nameAskCalls: string[] = [];
      const initNames: string[] = [];
      const connector = createDokployConnector({
        fetch: singleServiceFetch(calls),
        env: { T: 'x' },
        cwd: ROOT,
        // Answers the PLAN-level "proceed?" gate directly (rather than
        // --yes) so that gate passes WITHOUT also skipping the (separate,
        // non-confirmation) new-project-name ask this test needs to fire.
        confirm: async () => true,
        askExistingOrNewProject: async () => DISCOVERY_NEW_PROJECT,
        askDiscoveryProjectName: async (defaultName: string) => {
          nameAskCalls.push(defaultName);
          return 'human-chosen-name';
        },
        // Never reached (the sentinel throw inside ensureProject happens
        // first), but interactive + no --yes still asks for it before that.
        askDiscoveryCommitBranchName: async (defaultName: string) => defaultName,
      });
      const ctx: DiscoveryContext = {
        orgId: 'o',
        userId: 'u',
        serviceClient: {
          listProjects: async () => [],
          initializeProject: async (name: string) => {
            initNames.push(name);
            throw new Error('stop here — naming is all this test needs to prove');
          },
        },
      } as unknown as DiscoveryContext;
      const savedTTY = process.stdin.isTTY;
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
      const outcome = await (async () => {
        try {
          // Interactive, NOT --yes: the name prompt must fire.
          return await connector.discover!(ctx, { nonTty: false, baseUrl: 'https://d', tokenEnv: 'T' } as ConnectOpts);
        } finally {
          Object.defineProperty(process.stdin, 'isTTY', { value: savedTTY, configurable: true });
        }
      })();
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(nameAskCalls.length).toBe(1);
      expect(nameAskCalls[0]).toBe(
        defaultDiscoveryProjectName(ROOT, '', { host: 'github.com', owner: 'acme', repo: 'widgets' }),
      );
      expect(initNames).toEqual(['human-chosen-name']);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  test('--yes skips the name prompt and initializes with the DEFAULT name, unasked', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-name-default-')));
    try {
      initRepo(ROOT, 'git@github.com:acme/widgets.git');
      const calls: Array<{ method: string; url: string }> = [];
      const initNames: string[] = [];
      const connector = createDokployConnector({
        fetch: singleServiceFetch(calls),
        env: { T: 'x' },
        cwd: ROOT,
        askExistingOrNewProject: async () => DISCOVERY_NEW_PROJECT,
        askDiscoveryProjectName: async () => {
          throw new Error('must not be asked — --yes uses the default outright');
        },
      });
      const ctx: DiscoveryContext = {
        orgId: 'o',
        userId: 'u',
        serviceClient: {
          listProjects: async () => [],
          initializeProject: async (name: string) => {
            initNames.push(name);
            throw new Error('stop here — naming is all this test needs to prove');
          },
        },
      } as unknown as DiscoveryContext;
      const savedTTY = process.stdin.isTTY;
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
      const outcome = await (async () => {
        try {
          return await connector.discover!(ctx, { nonTty: false, baseUrl: 'https://d', tokenEnv: 'T', yes: true } as ConnectOpts);
        } finally {
          Object.defineProperty(process.stdin, 'isTTY', { value: savedTTY, configurable: true });
        }
      })();
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(initNames).toEqual([
        defaultDiscoveryProjectName(ROOT, '', { host: 'github.com', owner: 'acme', repo: 'widgets' }),
      ]);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });
});

// ── Non-interactive `--yes` auto-create (Vince, 2026-09-26 decision) ───────
//
// Under `--yes`, a folder with no keep.lock now auto-creates a NEW project
// with the default name UNLESS a project with that EXACT name (trimmed,
// case-insensitive) already exists — either in the org (this run's ONE
// `existingProjectsSnapshot`, taken right before `runDiscoverySequences`
// starts and reused unchanged for every folder in THIS run) or among the
// OTHER folders THIS SAME run would also create (`sameRunNameCollisions`,
// a pure precomputation over every folder's own default name — see
// `computeSameRunNameCollisions`). An UNRELATED existing project blocks
// nothing any more (see the previous describe block's own tests). This
// describe block seeds a REAL master key the same way the `--no-push`
// describe block below does, so a full sequence (init → checkout → import,
// `--no-push`) can run for real.

describe('connector.discover — non-interactive --yes auto-create (Vince, 2026-09-26 decision)', () => {
  function singleServiceFetch(calls: Array<{ method: string; url: string }>): FetchLike {
    return (async (url: string, init: { method: string }) => {
      if (init.method !== 'GET') throw new Error(`unexpected non-GET ${init.method} ${url}`);
      calls.push({ method: init.method, url });
      if (url.includes('project.all')) {
        return {
          status: 200,
          ok: true,
          text: async () =>
            JSON.stringify([
              {
                projectId: 'proj_1',
                name: 'acme',
                environments: [
                  { environmentId: 'env_1', name: 'production', compose: [{ composeId: 'compose_1', name: 'widgets' }] },
                ],
              },
            ]),
        };
      }
      return {
        status: 200,
        ok: true,
        text: async () =>
          JSON.stringify({
            composeId: 'compose_1',
            env: 'A=1',
            createEnvFile: true,
            owner: 'acme',
            repository: 'widgets',
            sourceType: 'github',
            composePath: 'docker-compose.yml',
          }),
      };
    }) as FetchLike;
  }

  test('two folders, one --yes run, ZERO existing projects: BOTH get created — the org lookup happens exactly ONCE, not once per folder', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-autocreate-snapshot-')));
    const globalDirName = `.capy-test-autocreate-${process.pid}-${Date.now()}`;
    const savedDirName = process.env.CAPY_GLOBAL_DIR_NAME;
    process.env.CAPY_GLOBAL_DIR_NAME = globalDirName;
    try {
      const repoA = join(ROOT, 'widgets');
      const repoB = join(ROOT, 'gadgets');
      initRepo(repoA, 'git@github.com:acme/widgets.git');
      initRepo(repoB, 'git@github.com:acme/gadgets.git');
      expect(existsSync(join(repoA, 'keep.lock'))).toBe(false);
      expect(existsSync(join(repoB, 'keep.lock'))).toBe(false);

      const orgId = 'org_autocreate_test';
      const userId = 'user_autocreate_test';
      const masterKey = randomBytes(32);
      await wrapAndSaveMasterKey(masterKey, orgId, userId, {
        coDecrypt: async (_oid: string, ct: string) => ct,
        wrapOuterLayer: async (_oid: string, pt: string) => pt,
      });

      const listProjectsCallLog: true[] = [];
      const initializeProjectNames: string[] = [];
      const ctx: DiscoveryContext = {
        orgId,
        userId,
        authService: {} as unknown as DiscoveryContext['authService'],
        serviceClient: {
          // Empty every time it's asked — the assertion below is on HOW
          // MANY TIMES this was called (must be 1), not on what it returns
          // the second time, since a correct implementation never asks a
          // second time in the first place.
          listProjects: async () => {
            listProjectsCallLog.push(true);
            return [];
          },
          initializeProject: async (name: string) => {
            initializeProjectNames.push(name);
            return { org_id: orgId, project_id: `proj_new_${initializeProjectNames.length}`, project_name: name };
          },
          coDecrypt: async (_oid: string, ct: string) => ({ plaintext: ct }),
          wrapOuterLayer: async (_oid: string, pt: string) => ({ ciphertext: pt }),
          listBranches: async () => [],
          createBranch: async (projectId: string) => ({ id: 'b1', name: 'production', project_id: projectId, is_protected: false }),
          getDecryptData: async () => ({ env_content: '', keep_file: '', decrypt_key: '', expires_at: new Date().toISOString() }),
        } as unknown as DiscoveryContext['serviceClient'],
      };

      const calls: Array<{ method: string; url: string }> = [];
      const fetchImpl: FetchLike = (async (url: string, init: { method: string }) => {
        if (init.method !== 'GET') throw new Error(`unexpected non-GET ${init.method} ${url}`);
        calls.push({ method: init.method, url });
        if (url.includes('project.all')) {
          return {
            status: 200,
            ok: true,
            text: async () =>
              JSON.stringify([
                {
                  projectId: 'proj_1',
                  name: 'acme',
                  environments: [
                    {
                      environmentId: 'env_1',
                      name: 'production',
                      compose: [
                        { composeId: 'compose_widgets', name: 'widgets' },
                        { composeId: 'compose_gadgets', name: 'gadgets' },
                      ],
                    },
                  ],
                },
              ]),
          };
        }
        const isWidgets = url.includes('compose_widgets');
        return {
          status: 200,
          ok: true,
          text: async () =>
            JSON.stringify({
              composeId: isWidgets ? 'compose_widgets' : 'compose_gadgets',
              env: 'A=1',
              createEnvFile: true,
              owner: 'acme',
              repository: isWidgets ? 'widgets' : 'gadgets',
              sourceType: 'github',
              composePath: 'docker-compose.yml',
            }),
        };
      }) as FetchLike;

      const connector = createDokployConnector({ fetch: fetchImpl, env: { T: 'x' }, cwd: ROOT });
      const outcome = await connector.discover!(ctx, {
        nonTty: true,
        baseUrl: 'https://d',
        tokenEnv: 'T',
        yes: true,
        noPush: true,
      } as ConnectOpts);

      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.applied?.length).toBe(2);

      // The snapshot really was taken ONCE for the whole run, not re-fetched
      // per folder — proving folder B's "org has none" answer came from the
      // SAME pre-run snapshot as folder A's, unaffected by A's own create.
      expect(listProjectsCallLog.length).toBe(1);

      // BOTH folders created — neither one saw the other's brand-new
      // project and refused.
      expect(initializeProjectNames.length).toBe(2);
      for (const folderResult of outcome.applied!) {
        expect(folderResult.ok).toBe(true);
        if (!folderResult.ok) continue;
        expect(folderResult.projectCreated).toBe(true);
      }
      expect(initializeProjectNames).toEqual(
        expect.arrayContaining([
          defaultDiscoveryProjectName(repoA, '', { host: 'github.com', owner: 'acme', repo: 'widgets' }),
          defaultDiscoveryProjectName(repoB, '', { host: 'github.com', owner: 'acme', repo: 'gadgets' }),
        ]),
      );
      expect(existsSync(join(repoA, 'keep.lock'))).toBe(true);
      expect(existsSync(join(repoB, 'keep.lock'))).toBe(true);
    } finally {
      if (savedDirName === undefined) delete process.env.CAPY_GLOBAL_DIR_NAME;
      else process.env.CAPY_GLOBAL_DIR_NAME = savedDirName;
      rmSync(join(homedir(), globalDirName), { recursive: true, force: true });
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  // Two DIFFERENT repos whose remote repo name happens to be identical
  // (`defaultDiscoveryProjectName` reads only `remote.repo`, never the
  // owner — Vince, 2026-09-26, decision #1) default to the SAME project
  // name. Neither is "existing" in the org's own snapshot (it's empty), so
  // only `sameRunNameCollisions` can catch this — the first folder in run
  // order gets created, the second is refused.
  test('two folders defaulting to the SAME project name in one run: the first is created, the second refused DOKPLOY_PROJECT_NAME_EXISTS', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-samerun-collision-')));
    const globalDirName = `.capy-test-samerun-collision-${process.pid}-${Date.now()}`;
    const savedDirName = process.env.CAPY_GLOBAL_DIR_NAME;
    process.env.CAPY_GLOBAL_DIR_NAME = globalDirName;
    try {
      const repoA = join(ROOT, 'repo-a');
      const repoB = join(ROOT, 'repo-b');
      initRepo(repoA, 'git@github.com:acme/widgets.git');
      initRepo(repoB, 'git@github.com:other-org/widgets.git');
      expect(defaultDiscoveryProjectName(repoA, '', { host: 'github.com', owner: 'acme', repo: 'widgets' })).toBe(
        defaultDiscoveryProjectName(repoB, '', { host: 'github.com', owner: 'other-org', repo: 'widgets' }),
      );

      const orgId = 'org_samerun_collision_test';
      const userId = 'user_samerun_collision_test';
      const masterKey = randomBytes(32);
      await wrapAndSaveMasterKey(masterKey, orgId, userId, {
        coDecrypt: async (_oid: string, ct: string) => ct,
        wrapOuterLayer: async (_oid: string, pt: string) => pt,
      });

      const initializeProjectNames: string[] = [];
      const ctx: DiscoveryContext = {
        orgId,
        userId,
        authService: {} as unknown as DiscoveryContext['authService'],
        serviceClient: {
          listProjects: async () => [],
          initializeProject: async (name: string) => {
            initializeProjectNames.push(name);
            return { org_id: orgId, project_id: `proj_new_${initializeProjectNames.length}`, project_name: name };
          },
          coDecrypt: async (_oid: string, ct: string) => ({ plaintext: ct }),
          wrapOuterLayer: async (_oid: string, pt: string) => ({ ciphertext: pt }),
          listBranches: async () => [],
          createBranch: async (projectId: string) => ({ id: 'b1', name: 'production', project_id: projectId, is_protected: false }),
          getDecryptData: async () => ({ env_content: '', keep_file: '', decrypt_key: '', expires_at: new Date().toISOString() }),
        } as unknown as DiscoveryContext['serviceClient'],
      };

      const fetchImpl: FetchLike = (async (url: string, init: { method: string }) => {
        if (init.method !== 'GET') throw new Error(`unexpected non-GET ${init.method} ${url}`);
        if (url.includes('project.all')) {
          return {
            status: 200,
            ok: true,
            text: async () =>
              JSON.stringify([
                {
                  projectId: 'proj_1',
                  name: 'acme',
                  environments: [
                    {
                      environmentId: 'env_1',
                      name: 'production',
                      compose: [
                        { composeId: 'compose_a', name: 'widgets-a' },
                        { composeId: 'compose_b', name: 'widgets-b' },
                      ],
                    },
                  ],
                },
              ]),
          };
        }
        const isA = url.includes('compose_a');
        return {
          status: 200,
          ok: true,
          text: async () =>
            JSON.stringify({
              composeId: isA ? 'compose_a' : 'compose_b',
              env: 'A=1',
              createEnvFile: true,
              owner: isA ? 'acme' : 'other-org',
              repository: 'widgets',
              sourceType: 'github',
              composePath: 'docker-compose.yml',
            }),
        };
      }) as FetchLike;

      const connector = createDokployConnector({ fetch: fetchImpl, env: { T: 'x' }, cwd: ROOT });
      const outcome = await connector.discover!(ctx, {
        nonTty: true,
        baseUrl: 'https://d',
        tokenEnv: 'T',
        yes: true,
        noPush: true,
      } as ConnectOpts);

      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.applied?.length).toBe(2);

      const [first, second] = outcome.applied!;
      expect(first.ok).toBe(true);
      expect(second.ok).toBe(false);
      if (second.ok) return;
      expect(second.code).toBe('DOKPLOY_PROJECT_NAME_EXISTS');

      // Only the FIRST folder's create actually ran — the second was
      // refused before ever reaching `initializeProject`.
      expect(initializeProjectNames.length).toBe(1);
      expect(initializeProjectNames[0]).toBe('widgets');
    } finally {
      if (savedDirName === undefined) delete process.env.CAPY_GLOBAL_DIR_NAME;
      else process.env.CAPY_GLOBAL_DIR_NAME = savedDirName;
      rmSync(join(homedir(), globalDirName), { recursive: true, force: true });
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  // Lookup failure refuses `DOKPLOY_PROJECT_LOOKUP_FAILED` exactly as
  // before this decision — a failed snapshot must never be treated as "org
  // has no matching project" and offer "create new" blind.
  test('non-interactive --yes, org lookup fails: refuses DOKPLOY_PROJECT_LOOKUP_FAILED, zero writes (unchanged)', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-yes-lookup-failed-')));
    try {
      initRepo(ROOT, 'git@github.com:acme/widgets.git');
      const calls: Array<{ method: string; url: string }> = [];
      const initializeProjectCalls: true[] = [];
      const connector = createDokployConnector({ fetch: singleServiceFetch(calls), env: { T: 'x' }, cwd: ROOT });
      const ctx: DiscoveryContext = {
        orgId: 'o',
        userId: 'u',
        serviceClient: {
          listProjects: async () => {
            throw new Error('network down');
          },
          initializeProject: async () => {
            initializeProjectCalls.push(true);
            throw new Error('must not be called — the lookup failed first');
          },
        },
      } as unknown as DiscoveryContext;
      const outcome = await connector.discover!(ctx, {
        nonTty: true,
        baseUrl: 'https://d',
        tokenEnv: 'T',
        yes: true,
      } as ConnectOpts);
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      const folderResult = outcome.applied![0];
      expect(folderResult.ok).toBe(false);
      if (folderResult.ok) return;
      expect(folderResult.code).toBe('DOKPLOY_PROJECT_LOOKUP_FAILED');
      expect(initializeProjectCalls.length).toBe(0);
      expect(existsSync(join(ROOT, 'keep.lock'))).toBe(false);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });
});

// ── A real apply honors --no-push (defect fix) ──────────────────────────────
//
// Seeds a REAL master key for a throwaway org (identity co-decrypt/wrap —
// `wrapAndSaveMasterKey`'s local K_local inner wrap is real; the "server"
// side is a no-op) under an isolated `CAPY_GLOBAL_DIR_NAME`, so
// `resolveProjectKey` succeeds for real without touching this developer's
// actual `~/.capy` or any network. A keep.lock is pre-seeded (non-interactive
// discovery never initializes a folder itself — see the confirmation-gate
// tests above), so the sequence goes straight to checkout + import.

describe('connector.discover — a real apply honors --no-push', () => {
  test('--yes --no-push: writes locally, makes zero pushSecrets calls', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-nopush-')));
    const globalDirName = `.capy-test-nopush-${process.pid}-${Date.now()}`;
    const savedDirName = process.env.CAPY_GLOBAL_DIR_NAME;
    process.env.CAPY_GLOBAL_DIR_NAME = globalDirName;
    try {
      initRepo(ROOT, 'git@github.com:acme/widgets.git');

      const orgId = 'org_nopush_test';
      const userId = 'user_nopush_test';
      const masterKey = randomBytes(32);
      await wrapAndSaveMasterKey(masterKey, orgId, userId, {
        coDecrypt: async (_oid: string, ct: string) => ct,
        wrapOuterLayer: async (_oid: string, pt: string) => pt,
      });

      // Pre-seeded keep.lock: this folder is ALREADY initialized, matching
      // what a non-interactive discovery run requires (see the
      // confirmation-gate describe block above).
      const projectId = 'proj_nopush';
      writeFileSync(
        join(ROOT, 'keep.lock'),
        JSON.stringify({ version: '3.0', org_id: orgId, project_id: projectId, project_name: 'widgets', variables: {} }),
      );

      const pushCalls: true[] = [];
      const ctx: DiscoveryContext = {
        orgId,
        userId,
        authService: {} as unknown as DiscoveryContext['authService'],
        serviceClient: {
          coDecrypt: async (_oid: string, ct: string) => ({ plaintext: ct }),
          wrapOuterLayer: async (_oid: string, pt: string) => ({ ciphertext: pt }),
          listBranches: async () => [],
          createBranch: async () => ({ id: 'b1', name: 'production', project_id: projectId, is_protected: false }),
          getDecryptData: async () => ({ env_content: '', keep_file: '', decrypt_key: '', expires_at: new Date().toISOString() }),
          pushSecrets: async () => {
            pushCalls.push(true);
            throw new Error('must not be called — --no-push');
          },
        } as unknown as DiscoveryContext['serviceClient'],
      };

      const calls: Array<{ method: string; url: string }> = [];
      const fetchImpl: FetchLike = (async (url: string, init: { method: string }) => {
        if (init.method !== 'GET') throw new Error(`unexpected non-GET ${init.method} ${url}`);
        calls.push({ method: init.method, url });
        if (url.includes('project.all')) {
          return {
            status: 200,
            ok: true,
            text: async () =>
              JSON.stringify([
                {
                  projectId: 'proj_1',
                  name: 'acme',
                  environments: [
                    { environmentId: 'env_1', name: 'production', compose: [{ composeId: 'compose_1', name: 'widgets' }] },
                  ],
                },
              ]),
          };
        }
        return {
          status: 200,
          ok: true,
          text: async () =>
            JSON.stringify({
              composeId: 'compose_1',
              env: 'A=1',
              createEnvFile: true,
              owner: 'acme',
              repository: 'widgets',
              sourceType: 'github',
              composePath: 'docker-compose.yml',
            }),
        };
      }) as FetchLike;

      const connector = createDokployConnector({ fetch: fetchImpl, env: { T: 'x' }, cwd: ROOT });
      const outcome = await connector.discover!(ctx, {
        nonTty: true,
        baseUrl: 'https://d',
        tokenEnv: 'T',
        yes: true,
        noPush: true,
      } as ConnectOpts);

      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(pushCalls.length).toBe(0);
      const folderResult = outcome.applied?.[0];
      expect(folderResult?.ok).toBe(true);
      if (!folderResult?.ok) return;
      expect(folderResult.environments[0].outcome.imported.map((e) => e.varName)).toEqual(['A']);

      // The write DID happen — just locally, never pushed.
      expect(existsSync(join(ROOT, '.env'))).toBe(true);
      const envFile = readFileSync(join(ROOT, '.env'), 'utf-8');
      expect(envFile).toContain('A=capy:');
    } finally {
      if (savedDirName === undefined) delete process.env.CAPY_GLOBAL_DIR_NAME;
      else process.env.CAPY_GLOBAL_DIR_NAME = savedDirName;
      rmSync(join(homedir(), globalDirName), { recursive: true, force: true });
      rmSync(ROOT, { recursive: true, force: true });
    }
  });
});

describe('connector.discover - bare capy runs in each discovered folder before anything is written into it', () => {
  /** An initialised folder in a repo, a fake service that records pushes, and a Dokploy with one compose service. */
  async function world<T>(run: (w: { ROOT: string; ctx: DiscoveryContext; pushCalls: true[]; fetchImpl: FetchLike; keepBefore: string }) => Promise<T>): Promise<T> {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-sync-')));
    const globalDirName = `.capy-test-discsync-${process.pid}-${Date.now()}`;
    const savedDirName = process.env.CAPY_GLOBAL_DIR_NAME;
    process.env.CAPY_GLOBAL_DIR_NAME = globalDirName;
    try {
      initRepo(ROOT, 'git@github.com:acme/widgets.git');
      const orgId = 'org_discsync_test';
      const userId = 'user_discsync_test';
      await wrapAndSaveMasterKey(randomBytes(32), orgId, userId, {
        coDecrypt: async (_oid: string, ct: string) => ct,
        wrapOuterLayer: async (_oid: string, pt: string) => pt,
      });
      const projectId = 'proj_discsync';
      const keepBefore = JSON.stringify({ version: '3.0', org_id: orgId, project_id: projectId, project_name: 'widgets', variables: {} });
      writeFileSync(join(ROOT, 'keep.lock'), keepBefore);
      const pushCalls: true[] = [];
      const ctx: DiscoveryContext = {
        orgId,
        userId,
        authService: {} as unknown as DiscoveryContext['authService'],
        serviceClient: {
          coDecrypt: async (_oid: string, ct: string) => ({ plaintext: ct }),
          wrapOuterLayer: async (_oid: string, pt: string) => ({ ciphertext: pt }),
          listBranches: async () => [],
          createBranch: async () => ({ id: 'b1', name: 'production', project_id: projectId, is_protected: false }),
          getDecryptData: async () => ({ env_content: '', keep_file: '', decrypt_key: '', expires_at: new Date().toISOString() }),
          pushSecrets: async () => {
            pushCalls.push(true);
            return { keep_hash: 'h', keep_file: keepBefore };
          },
        } as unknown as DiscoveryContext['serviceClient'],
      };
      const fetchImpl: FetchLike = (async (url: string) => {
        if (url.includes('project.all')) {
          return {
            status: 200,
            ok: true,
            text: async () =>
              JSON.stringify([
                { projectId: 'proj_1', name: 'acme', environments: [{ environmentId: 'env_1', name: 'production', compose: [{ composeId: 'compose_1', name: 'widgets' }] }] },
              ]),
          };
        }
        return {
          status: 200,
          ok: true,
          text: async () => JSON.stringify({ composeId: 'compose_1', env: 'A=1', createEnvFile: true, owner: 'acme', repository: 'widgets', sourceType: 'github', composePath: 'docker-compose.yml' }),
        };
      }) as FetchLike;
      return await run({ ROOT, ctx, pushCalls, fetchImpl, keepBefore });
    } finally {
      if (savedDirName === undefined) delete process.env.CAPY_GLOBAL_DIR_NAME;
      else process.env.CAPY_GLOBAL_DIR_NAME = savedDirName;
      rmSync(join(homedir(), globalDirName), { recursive: true, force: true });
      rmSync(ROOT, { recursive: true, force: true });
    }
  }

  const OPTS = { nonTty: true, baseUrl: 'https://d', tokenEnv: 'T', yes: true } as ConnectOpts;

  test('the folder is synced first - asked for its own path, answered by protocol (never a prompt)', async () => {
    await world(async ({ ROOT, ctx, fetchImpl }) => {
      const asked: Array<{ dir: string; json: boolean | undefined; nonTty: boolean | undefined }> = [];
      const connector = createDokployConnector({
        fetch: fetchImpl,
        env: { T: 'x' },
        cwd: ROOT,
        syncFolder: async (dir, gate) => {
          asked.push({ dir, json: gate.json, nonTty: gate.nonTty });
          return { ok: true };
        },
      });
      const outcome = await connector.discover!(ctx, OPTS);
      expect(outcome.ok).toBe(true);
      expect(asked).toEqual([{ dir: ROOT, json: true, nonTty: true }]);
      if (!outcome.ok) return;
      expect(outcome.applied?.[0].ok).toBe(true);
    });
  });

  test('a folder that differs from Capy (nobody can answer) is skipped: coded failure and its rows reported, nothing written into it, exit code 3', async () => {
    await world(async ({ ROOT, ctx, pushCalls, fetchImpl, keepBefore }) => {
      const conflict = {
        ok: false as const,
        code: 'SECRETS_CONFLICT' as const,
        conflict_id: 'c_9f2e41a07b3d',
        conflicts: [{ name: 'X', project: 'widgets', branch: 'production', type: 'changed' as const, pinned: 'aa', local: 'aa', remote: 'bb' }],
      };
      const connector = createDokployConnector({
        fetch: fetchImpl,
        env: { T: 'x' },
        cwd: ROOT,
        syncFolder: async () => ({ ok: false, code: 'SECRETS_CONFLICT', message: 'X differs', conflict }),
      });
      const outcome = await connector.discover!(ctx, OPTS);
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      const folder = outcome.applied?.[0];
      expect(folder).toMatchObject({ ok: false, code: 'SECRETS_CONFLICT', conflict });
      expect(discoveryExitCode(outcome.applied)).toBe(3);
      // Nothing was written into the folder or sent to Capy.
      expect(existsSync(join(ROOT, '.env'))).toBe(false);
      expect(readFileSync(join(ROOT, 'keep.lock'), 'utf-8')).toBe(keepBefore);
      expect(pushCalls.length).toBe(0);
    });
  });

  test('discoveryExitCode: none failed is undefined, a plain failure is 1, a folder that needs a decision is 3 (even beside other failures)', () => {
    expect(discoveryExitCode(undefined)).toBeUndefined();
    expect(discoveryExitCode([{ ok: true }])).toBeUndefined();
    expect(discoveryExitCode([{ ok: true }, { ok: false }])).toBe(1);
    expect(discoveryExitCode([{ ok: false }, { ok: false, conflict: {} }])).toBe(3);
  });
});

// ── Auto-overwrite: a step whose checkout CREATED the branch overwrites ────

describe('connector.discover — auto-overwrite for branches created this run', () => {
  test('staging then production (both created): production auto-overwrites, and its pushed env decrypts to EXACTLY production\'s Dokploy set — no staging leftovers', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-autoverwrite-')));
    const globalDirName = `.capy-test-autoverwrite-${process.pid}-${Date.now()}`;
    const savedDirName = process.env.CAPY_GLOBAL_DIR_NAME;
    process.env.CAPY_GLOBAL_DIR_NAME = globalDirName;
    try {
      initRepo(ROOT, 'git@github.com:acme/widgets.git');

      const orgId = 'org_autoverwrite_test';
      const userId = 'user_autoverwrite_test';
      const projectId = 'proj_autoverwrite';
      const masterKey = randomBytes(32);
      const keyOps = {
        coDecrypt: async (_oid: string, ct: string) => ct,
        wrapOuterLayer: async (_oid: string, pt: string) => pt,
      };
      await wrapAndSaveMasterKey(masterKey, orgId, userId, keyOps);
      const projectKey = await (await import('../../src/crypto/keyResolver')).resolveProjectKey(orgId, projectId, userId, keyOps);

      // An EXISTING project (keep.lock already there) whose folder's
      // CURRENT `.env` has content that belongs to neither environment —
      // proof that it gets cleared away, not just inherited forever. Pinned
      // in keep.lock too (matching what a real prior `capy push` would have
      // left), so the dirty-tree guard sees a CLEAN folder, not a phantom
      // uncommitted change.
      const keep: KeepFile = {
        version: '3.0',
        org_id: orgId,
        project_id: projectId,
        project_name: 'widgets',
        variables: {
          SHARED: [{ resource_id: 'r1', branch: 'main', value_hash: hashValue('old-shared') }],
          OLD_ONLY: [{ resource_id: 'r2', branch: 'main', value_hash: hashValue('stale-leftover') }],
        },
      };
      writeFileSync(join(ROOT, 'keep.lock'), JSON.stringify(keep));
      const fm = new FileManager(ROOT);
      fm.writeEncryptedEnvFile({ SHARED: 'old-shared', OLD_ONLY: 'stale-leftover' }, projectKey, undefined, keep, 'main');

      const ctx: DiscoveryContext = {
        orgId,
        userId,
        authService: {} as unknown as DiscoveryContext['authService'],
        serviceClient: {
          coDecrypt: async (_oid: string, ct: string) => ({ plaintext: ct }),
          wrapOuterLayer: async (_oid: string, pt: string) => ({ ciphertext: pt }),
          // Neither branch exists yet — every checkout in this run CREATES
          // its branch, seeded from whatever the folder's CURRENT `.env`
          // held at that moment (the git-model copy).
          listBranches: async () => [],
          createBranch: async (pid: string, name: string) => ({ id: 'b', name, project_id: pid, is_protected: false }),
          getDecryptData: async (_pid: string, branch: string) => ({
            env_content: branch === 'main'
              ? [
                  `SHARED=capy:r1:${Encryptor.encrypt('old-shared', projectKey)}`,
                  `OLD_ONLY=capy:r2:${Encryptor.encrypt('stale-leftover', projectKey)}`,
                ].join('\n')
              : '',
            keep_file: JSON.stringify(keep),
            decrypt_key: '',
            expires_at: new Date().toISOString(),
          }),
          pushSecrets: async () => {
            throw new Error('must not be called — --no-push');
          },
        } as unknown as DiscoveryContext['serviceClient'],
      };

      const fetchImpl: FetchLike = (async (url: string, init: { method: string }) => {
        if (init.method !== 'GET') throw new Error(`unexpected non-GET ${init.method} ${url}`);
        if (url.includes('project.all')) {
          return {
            status: 200,
            ok: true,
            text: async () =>
              JSON.stringify([
                {
                  projectId: 'proj_1',
                  name: 'acme',
                  environments: [
                    { environmentId: 'env_staging', name: 'staging', compose: [{ composeId: 'compose_staging', name: 'widgets' }] },
                    { environmentId: 'env_prod', name: 'production', compose: [{ composeId: 'compose_prod', name: 'widgets' }] },
                  ],
                },
              ]),
          };
        }
        // Distinct compose ids per environment — the same shape a real
        // Dokploy org has (one compose SERVICE per environment, never one
        // shared across environments).
        const isStaging = url.includes('compose_staging');
        return {
          status: 200,
          ok: true,
          text: async () =>
            JSON.stringify({
              composeId: isStaging ? 'compose_staging' : 'compose_prod',
              env: isStaging ? 'SHARED=staging-shared\nSTAGING_ONLY=staging-only-value' : 'SHARED=prod-shared\nPROD_ONLY=prod-only-value',
              createEnvFile: true,
              owner: 'acme',
              repository: 'widgets',
              sourceType: 'github',
              composePath: 'docker-compose.yml',
            }),
        };
      }) as FetchLike;

      const connector = createDokployConnector({ fetch: fetchImpl, env: { T: 'x' }, cwd: ROOT });
      const outcome = await connector.discover!(ctx, {
        nonTty: true,
        baseUrl: 'https://d',
        tokenEnv: 'T',
        yes: true,
        noPush: true,
      } as ConnectOpts);

      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      const folderResult = outcome.applied?.[0];
      expect(folderResult?.ok).toBe(true);
      if (!folderResult?.ok) return;

      const stagingResult = folderResult.environments.find((e) => e.environmentName === 'staging')!;
      const prodResult = folderResult.environments.find((e) => e.environmentName === 'production')!;
      // Both were CREATED this run (no branch existed beforehand) — both
      // therefore auto-overwrite (this is NOT a brand-new project — the
      // exception is scoped to `ensureProject`'s own `created`, not to
      // "no branches yet").
      expect(stagingResult.branchCreated).toBe(true);
      expect(stagingResult.overwrote).toBe(true);
      expect(prodResult.branchCreated).toBe(true);
      expect(prodResult.overwrote).toBe(true);

      // The folder ends on production (ordered last) — decrypt-verify its
      // LOCAL `.env` is EXACTLY production's Dokploy set, nothing inherited
      // from staging (STAGING_ONLY) and nothing from the ORIGINAL pre-run
      // content (OLD_ONLY) survives.
      expect(folderResult.activeBranch).toBe('production');
      const finalLocal = fm.readEncryptedEnvFile(projectKey);
      expect(finalLocal).toEqual({ SHARED: 'prod-shared', PROD_ONLY: 'prod-only-value' });
      expect(finalLocal.STAGING_ONLY).toBeUndefined();
      expect(finalLocal.OLD_ONLY).toBeUndefined();
    } finally {
      if (savedDirName === undefined) delete process.env.CAPY_GLOBAL_DIR_NAME;
      else process.env.CAPY_GLOBAL_DIR_NAME = savedDirName;
      rmSync(join(homedir(), globalDirName), { recursive: true, force: true });
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  test('an EXISTING branch (not created this run), without --overwrite, is a plain import — the normal conflict rule applies, nothing auto-cleared', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-noauto-existing-')));
    const globalDirName = `.capy-test-noauto-${process.pid}-${Date.now()}`;
    const savedDirName = process.env.CAPY_GLOBAL_DIR_NAME;
    process.env.CAPY_GLOBAL_DIR_NAME = globalDirName;
    try {
      initRepo(ROOT, 'git@github.com:acme/widgets.git');

      const orgId = 'org_noauto_test';
      const userId = 'user_noauto_test';
      const projectId = 'proj_noauto';
      const masterKey = randomBytes(32);
      const keyOps = {
        coDecrypt: async (_oid: string, ct: string) => ct,
        wrapOuterLayer: async (_oid: string, pt: string) => pt,
      };
      await wrapAndSaveMasterKey(masterKey, orgId, userId, keyOps);

      const keep: KeepFile = { version: '3.0', org_id: orgId, project_id: projectId, project_name: 'widgets', variables: {} };
      writeFileSync(join(ROOT, 'keep.lock'), JSON.stringify(keep));

      const ctx: DiscoveryContext = {
        orgId,
        userId,
        authService: {} as unknown as DiscoveryContext['authService'],
        serviceClient: {
          coDecrypt: async (_oid: string, ct: string) => ({ plaintext: ct }),
          wrapOuterLayer: async (_oid: string, pt: string) => ({ ciphertext: pt }),
          // production ALREADY exists — its checkout is a pull, not a
          // git-model copy, so `checkout.created` is false.
          listBranches: async () => [{ name: 'production' }],
          createBranch: async () => {
            throw new Error('must not be called — production already exists');
          },
          getDecryptData: async () => ({ env_content: '', keep_file: '', decrypt_key: '', expires_at: new Date().toISOString() }),
          pushSecrets: async () => {
            throw new Error('must not be called — --no-push');
          },
        } as unknown as DiscoveryContext['serviceClient'],
      };

      const fetchImpl: FetchLike = (async (url: string, init: { method: string }) => {
        if (init.method !== 'GET') throw new Error(`unexpected non-GET ${init.method} ${url}`);
        if (url.includes('project.all')) {
          return {
            status: 200,
            ok: true,
            text: async () =>
              JSON.stringify([
                {
                  projectId: 'proj_1',
                  name: 'acme',
                  environments: [{ environmentId: 'env_prod', name: 'production', compose: [{ composeId: 'compose_1', name: 'widgets' }] }],
                },
              ]),
          };
        }
        return {
          status: 200,
          ok: true,
          text: async () => JSON.stringify({ composeId: 'compose_1', env: 'A=1', createEnvFile: true, owner: 'acme', repository: 'widgets', sourceType: 'github', composePath: 'docker-compose.yml' }),
        };
      }) as FetchLike;

      const connector = createDokployConnector({ fetch: fetchImpl, env: { T: 'x' }, cwd: ROOT });
      const outcome = await connector.discover!(ctx, { nonTty: true, baseUrl: 'https://d', tokenEnv: 'T', yes: true, noPush: true } as ConnectOpts);

      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      const folderResult = outcome.applied?.[0];
      expect(folderResult?.ok).toBe(true);
      if (!folderResult?.ok) return;
      const prodResult = folderResult.environments.find((e) => e.environmentName === 'production')!;
      expect(prodResult.branchCreated).toBe(false);
      expect(prodResult.overwrote).toBe(false);
      expect(prodResult.outcome.cleared).toBeUndefined(); // never even in --overwrite mode
      expect(prodResult.outcome.imported.map((e) => e.varName)).toEqual(['A']);
    } finally {
      if (savedDirName === undefined) delete process.env.CAPY_GLOBAL_DIR_NAME;
      else process.env.CAPY_GLOBAL_DIR_NAME = savedDirName;
      rmSync(join(homedir(), globalDirName), { recursive: true, force: true });
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  test('interactive, WITHOUT --yes: the by-name overwrite confirm fires on the auto-overwrite step (production, created after staging); declining it writes nothing for that step', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-autoverwrite-decline-')));
    const globalDirName = `.capy-test-autoverwrite-decline-${process.pid}-${Date.now()}`;
    const savedDirName = process.env.CAPY_GLOBAL_DIR_NAME;
    process.env.CAPY_GLOBAL_DIR_NAME = globalDirName;
    try {
      initRepo(ROOT, 'git@github.com:acme/widgets.git');

      const orgId = 'org_decline_test';
      const userId = 'user_decline_test';
      const projectId = 'proj_decline';
      const masterKey = randomBytes(32);
      const keyOps = {
        coDecrypt: async (_oid: string, ct: string) => ct,
        wrapOuterLayer: async (_oid: string, pt: string) => pt,
      };
      await wrapAndSaveMasterKey(masterKey, orgId, userId, keyOps);

      // An EXISTING project — staging ALREADY exists on the server too, so
      // ONLY production (created fresh this run) auto-overwrites.
      const keep: KeepFile = { version: '3.0', org_id: orgId, project_id: projectId, project_name: 'widgets', variables: {} };
      writeFileSync(join(ROOT, 'keep.lock'), JSON.stringify(keep));

      const planLevelConfirmCalls: string[] = [];
      const overwriteConfirmCalls: string[] = [];
      const connector = createDokployConnector({
        fetch: (async (url: string, init: { method: string }) => {
          if (init.method !== 'GET') throw new Error(`unexpected non-GET ${init.method} ${url}`);
          if (url.includes('project.all')) {
            return {
              status: 200,
              ok: true,
              text: async () =>
                JSON.stringify([
                  {
                    projectId: 'proj_1',
                    name: 'acme',
                    environments: [
                      { environmentId: 'env_staging', name: 'staging', compose: [{ composeId: 'compose_staging', name: 'widgets' }] },
                      { environmentId: 'env_prod', name: 'production', compose: [{ composeId: 'compose_prod', name: 'widgets' }] },
                    ],
                  },
                ]),
            };
          }
          const isStaging = url.includes('compose_staging');
          return {
            status: 200,
            ok: true,
            text: async () =>
              JSON.stringify({
                composeId: isStaging ? 'compose_staging' : 'compose_prod',
                env: isStaging ? 'A=staging-value' : 'B=prod-value\nC=prod-other-value',
                createEnvFile: true,
                owner: 'acme',
                repository: 'widgets',
                sourceType: 'github',
                composePath: 'docker-compose.yml',
              }),
          };
        }) as FetchLike,
        env: { T: 'x' },
        cwd: ROOT,
        confirm: async (message: string) => {
          if (message.startsWith('Run ')) {
            planLevelConfirmCalls.push(message);
            return true; // proceed past the plan-level gate
          }
          overwriteConfirmCalls.push(message);
          return false; // decline production's own auto-overwrite confirm
        },
        selectVars: async (candidates: readonly string[]) => candidates, // avoid a real inquirer checkbox prompt; keep all pre-checked, matching the non-interactive default
        askDiscoveryCommitBranchName: async (defaultName: string) => defaultName, // avoid a real inquirer prompt in this test
      });

      const ctx: DiscoveryContext = {
        orgId,
        userId,
        authService: {} as unknown as DiscoveryContext['authService'],
        serviceClient: {
          coDecrypt: async (_oid: string, ct: string) => ({ plaintext: ct }),
          wrapOuterLayer: async (_oid: string, pt: string) => ({ ciphertext: pt }),
          listBranches: async () => [{ name: 'staging' }], // staging exists; production does not
          createBranch: async (pid: string, name: string) => ({ id: 'b', name, project_id: pid, is_protected: false }),
          getDecryptData: async () => ({ env_content: '', keep_file: '', decrypt_key: '', expires_at: new Date().toISOString() }),
          pushSecrets: async () => {
            throw new Error('must not be called — --no-push');
          },
        } as unknown as DiscoveryContext['serviceClient'],
      };

      const savedTTY = process.stdin.isTTY;
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
      const runDiscover = async () => connector.discover!(ctx, { nonTty: false, baseUrl: 'https://d', tokenEnv: 'T', noPush: true } as ConnectOpts);
      const outcome = await runDiscover().finally(() => {
        Object.defineProperty(process.stdin, 'isTTY', { value: savedTTY, configurable: true });
      });

      expect(planLevelConfirmCalls.length).toBe(1);
      // Fires exactly once — staging is a PLAIN import (its branch already
      // existed, no auto-overwrite), only production auto-overwrites.
      expect(overwriteConfirmCalls.length).toBe(1);
      expect(overwriteConfirmCalls[0]).toContain('B');
      expect(overwriteConfirmCalls[0]).toContain('C');

      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      const folderResult = outcome.applied?.[0];
      expect(folderResult?.ok).toBe(true);
      if (!folderResult?.ok) return;

      const stagingResult = folderResult.environments.find((e) => e.environmentName === 'staging')!;
      const prodResult = folderResult.environments.find((e) => e.environmentName === 'production')!;
      expect(stagingResult.overwrote).toBe(false);
      expect(stagingResult.outcome.imported.map((e) => e.varName)).toEqual(['A']);

      // production's step DID auto-overwrite (the flag was passed) — but
      // the human declined its own by-name confirm, so nothing was
      // actually imported or cleared for THAT step.
      expect(prodResult.overwrote).toBe(true);
      expect(prodResult.outcome.imported).toEqual([]);
      expect(prodResult.outcome.cleared).toEqual([]);

      // The folder's final local `.env` (on production, ordered last) is
      // exactly what staging's checkout copied forward — nothing of
      // production's OWN set (B, C) ever landed, since the confirm was declined.
      const fm = new FileManager(ROOT);
      const projectKey = await (await import('../../src/crypto/keyResolver')).resolveProjectKey(orgId, projectId, userId, keyOps);
      const finalLocal = fm.readEncryptedEnvFile(projectKey);
      expect(finalLocal).toEqual({ A: 'staging-value' });
    } finally {
      if (savedDirName === undefined) delete process.env.CAPY_GLOBAL_DIR_NAME;
      else process.env.CAPY_GLOBAL_DIR_NAME = savedDirName;
      rmSync(join(homedir(), globalDirName), { recursive: true, force: true });
      rmSync(ROOT, { recursive: true, force: true });
    }
  });
});

// ── An unpushed local edit aborts the folder (defect fix) ───────────────────
//
// Drives the REAL `checkFolderDirtySafe` → `findLiveFolderDrift` wiring
// (not an injected `checkFolderDirty` dep — the sequence-level tests above
// already cover that contract) through `connector.discover()` end to end.

describe('connector.discover — an unpushed local edit aborts the folder DOKPLOY_FOLDER_DIRTY', () => {
  test('a local .env value that no longer matches the latest value in Keep: DOKPLOY_FOLDER_DIRTY, .env untouched, no checkout, no import', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-dirty-')));
    const globalDirName = `.capy-test-dirty-${process.pid}-${Date.now()}`;
    const savedDirName = process.env.CAPY_GLOBAL_DIR_NAME;
    process.env.CAPY_GLOBAL_DIR_NAME = globalDirName;
    try {
      initRepo(ROOT, 'git@github.com:acme/widgets.git');

      const orgId = 'org_dirty_test';
      const userId = 'user_dirty_test';
      const projectId = 'proj_dirty';
      const masterKey = randomBytes(32);
      const keyOps = {
        coDecrypt: async (_oid: string, ct: string) => ct,
        wrapOuterLayer: async (_oid: string, pt: string) => pt,
      };
      await wrapAndSaveMasterKey(masterKey, orgId, userId, keyOps);
      const encryptionKey = await resolveProjectKey(orgId, projectId, userId, keyOps);

      // keep.lock pins FOO="correct-value" on "production" — the branch
      // this folder's `.env` header will say it's on.
      const keep: KeepFile = {
        version: '3.0',
        org_id: orgId,
        project_id: projectId,
        project_name: 'widgets',
        variables: { FOO: [{ resource_id: 'r1', branch: 'production', value_hash: hashValue('correct-value') }] },
      };
      writeFileSync(join(ROOT, 'keep.lock'), JSON.stringify(keep));

      // The local .env has a DIFFERENT value for FOO — an uncommitted edit —
      // while still declaring itself to be on "production" (same branch
      // header keep.lock's pin above is for).
      const fm = new FileManager(ROOT);
      fm.writeEncryptedEnvFile({ FOO: 'edited-locally-not-yet-committed' }, encryptionKey, undefined, keep, 'production');
      const envBefore = readFileSync(join(ROOT, '.env'), 'utf-8');

      // `listBranches` is ALSO called during plan-building, for the plan's
      // own `branchExists` preview. Only the live source check may read secrets.
      const reads = mock(async () => ({
        env_content: `FOO=capy:r1:${Encryptor.encrypt('correct-value', encryptionKey)}`,
        keep_file: JSON.stringify(keep),
      }));
      const ctx: DiscoveryContext = {
        orgId,
        userId,
        authService: {} as unknown as DiscoveryContext['authService'],
        serviceClient: {
          coDecrypt: async (_oid: string, ct: string) => ({ plaintext: ct }),
          wrapOuterLayer: async (_oid: string, pt: string) => ({ ciphertext: pt }),
          listBranches: async () => [],
          createBranch: async () => { throw new Error('must not create a branch'); },
          getDecryptData: reads,
          pushSecrets: async () => {
            throw new Error('must not be called — the folder is dirty, nothing should be written');
          },
        } as unknown as DiscoveryContext['serviceClient'],
      };

      const fetchImpl: FetchLike = (async (url: string, init: { method: string }) => {
        if (init.method !== 'GET') throw new Error(`unexpected non-GET ${init.method} ${url}`);
        if (url.includes('project.all')) {
          return {
            status: 200,
            ok: true,
            text: async () =>
              JSON.stringify([
                {
                  projectId: 'proj_1',
                  name: 'acme',
                  environments: [
                    { environmentId: 'env_1', name: 'production', compose: [{ composeId: 'compose_1', name: 'widgets' }] },
                  ],
                },
              ]),
          };
        }
        return {
          status: 200,
          ok: true,
          text: async () =>
            JSON.stringify({
              composeId: 'compose_1',
              env: 'FOO=dokploy-value',
              createEnvFile: true,
              owner: 'acme',
              repository: 'widgets',
              sourceType: 'github',
              composePath: 'docker-compose.yml',
            }),
        };
      }) as FetchLike;

      const connector = createDokployConnector({ fetch: fetchImpl, env: { T: 'x' }, cwd: ROOT });
      const outcome = await connector.discover!(ctx, { nonTty: true, baseUrl: 'https://d', tokenEnv: 'T', yes: true } as ConnectOpts);

      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      const folderResult = outcome.applied?.[0];
      expect(folderResult?.ok).toBe(false);
      if (folderResult?.ok !== false) return;
      expect(folderResult.code).toBe('DOKPLOY_FOLDER_DIRTY');
      expect(folderResult.message).toContain('production');

      // Exactly one live read checked the source; there was no target read.
      expect(reads.mock.calls).toHaveLength(1);

      // .env is byte-for-byte untouched.
      expect(readFileSync(join(ROOT, '.env'), 'utf-8')).toBe(envBefore);
    } finally {
      if (savedDirName === undefined) delete process.env.CAPY_GLOBAL_DIR_NAME;
      else process.env.CAPY_GLOBAL_DIR_NAME = savedDirName;
      rmSync(join(homedir(), globalDirName), { recursive: true, force: true });
      rmSync(ROOT, { recursive: true, force: true });
    }
  });
});

// ── A protected branch (403) gets its own code (defect fix) ────────────────

describe('connector.discover — a protected branch (403) is DOKPLOY_BRANCH_PROTECTED', () => {
  test('checkout hitting a 403 aborts the folder DOKPLOY_BRANCH_PROTECTED — never the generic DOKPLOY_CHECKOUT_FAILED', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-protected-')));
    const globalDirName = `.capy-test-protected-${process.pid}-${Date.now()}`;
    const savedDirName = process.env.CAPY_GLOBAL_DIR_NAME;
    process.env.CAPY_GLOBAL_DIR_NAME = globalDirName;
    try {
      initRepo(ROOT, 'git@github.com:acme/widgets.git');

      const orgId = 'org_protected_test';
      const userId = 'user_protected_test';
      const masterKey = randomBytes(32);
      await wrapAndSaveMasterKey(masterKey, orgId, userId, {
        coDecrypt: async (_oid: string, ct: string) => ct,
        wrapOuterLayer: async (_oid: string, pt: string) => pt,
      });

      const projectId = 'proj_protected';
      writeFileSync(
        join(ROOT, 'keep.lock'),
        JSON.stringify({ version: '3.0', org_id: orgId, project_id: projectId, project_name: 'widgets', variables: {} }),
      );

      const pushCalls: true[] = [];
      const forbidden = Object.assign(new Error('forbidden'), { details: { status: 403 } });
      const ctx: DiscoveryContext = {
        orgId,
        userId,
        authService: {} as unknown as DiscoveryContext['authService'],
        serviceClient: {
          coDecrypt: async (_oid: string, ct: string) => ({ plaintext: ct }),
          wrapOuterLayer: async (_oid: string, pt: string) => ({ ciphertext: pt }),
          listBranches: async () => [],
          createBranch: async () => ({ id: 'b1', name: 'production', project_id: projectId, is_protected: false }),
          getDecryptData: async () => {
            throw forbidden;
          },
          pushSecrets: async () => {
            pushCalls.push(true);
          },
        } as unknown as DiscoveryContext['serviceClient'],
      };

      const calls: Array<{ method: string; url: string }> = [];
      const fetchImpl: FetchLike = (async (url: string, init: { method: string }) => {
        if (init.method !== 'GET') throw new Error(`unexpected non-GET ${init.method} ${url}`);
        calls.push({ method: init.method, url });
        if (url.includes('project.all')) {
          return {
            status: 200,
            ok: true,
            text: async () =>
              JSON.stringify([
                {
                  projectId: 'proj_1',
                  name: 'acme',
                  environments: [
                    { environmentId: 'env_1', name: 'production', compose: [{ composeId: 'compose_1', name: 'widgets' }] },
                  ],
                },
              ]),
          };
        }
        return {
          status: 200,
          ok: true,
          text: async () =>
            JSON.stringify({
              composeId: 'compose_1',
              env: 'A=1',
              createEnvFile: true,
              owner: 'acme',
              repository: 'widgets',
              sourceType: 'github',
              composePath: 'docker-compose.yml',
            }),
        };
      }) as FetchLike;

      const connector = createDokployConnector({ fetch: fetchImpl, env: { T: 'x' }, cwd: ROOT });
      const outcome = await connector.discover!(ctx, { nonTty: true, baseUrl: 'https://d', tokenEnv: 'T', yes: true } as ConnectOpts);

      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      const folderResult = outcome.applied?.[0];
      expect(folderResult?.ok).toBe(false);
      if (folderResult?.ok !== false) return;
      expect(folderResult.code).toBe('DOKPLOY_BRANCH_PROTECTED');
      expect(pushCalls.length).toBe(0);
      expect(existsSync(join(ROOT, '.env'))).toBe(false);
    } finally {
      if (savedDirName === undefined) delete process.env.CAPY_GLOBAL_DIR_NAME;
      else process.env.CAPY_GLOBAL_DIR_NAME = savedDirName;
      rmSync(join(homedir(), globalDirName), { recursive: true, force: true });
      rmSync(ROOT, { recursive: true, force: true });
    }
  });
});

// ── A push failure becomes THAT folder's coded failure (defect fix) ────────

describe('connector.discover — a push failure is DOKPLOY_PUSH_FAILED, and later folders still run', () => {
  test('folder A\'s pushSecrets throws → DOKPLOY_PUSH_FAILED for A; folder B still applies successfully', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-pushfail-')));
    const globalDirName = `.capy-test-pushfail-${process.pid}-${Date.now()}`;
    const savedDirName = process.env.CAPY_GLOBAL_DIR_NAME;
    process.env.CAPY_GLOBAL_DIR_NAME = globalDirName;
    try {
      const repoA = join(ROOT, 'widgets');
      const repoB = join(ROOT, 'gadgets');
      initRepo(repoA, 'git@github.com:acme/widgets.git');
      initRepo(repoB, 'git@github.com:acme/gadgets.git');

      const orgId = 'org_pushfail_test';
      const userId = 'user_pushfail_test';
      const masterKey = randomBytes(32);
      await wrapAndSaveMasterKey(masterKey, orgId, userId, {
        coDecrypt: async (_oid: string, ct: string) => ct,
        wrapOuterLayer: async (_oid: string, pt: string) => pt,
      });

      const projectIdA = 'proj_a_pushfail';
      const projectIdB = 'proj_b_pushfail';
      writeFileSync(join(repoA, 'keep.lock'), JSON.stringify({ version: '3.0', org_id: orgId, project_id: projectIdA, project_name: 'widgets', variables: {} }));
      writeFileSync(join(repoB, 'keep.lock'), JSON.stringify({ version: '3.0', org_id: orgId, project_id: projectIdB, project_name: 'gadgets', variables: {} }));

      const pushedProjectIds: string[] = [];
      const ctx: DiscoveryContext = {
        orgId,
        userId,
        authService: {} as unknown as DiscoveryContext['authService'],
        serviceClient: {
          coDecrypt: async (_oid: string, ct: string) => ({ plaintext: ct }),
          wrapOuterLayer: async (_oid: string, pt: string) => ({ ciphertext: pt }),
          listBranches: async () => [],
          createBranch: async () => ({ id: 'b1', name: 'production', project_id: 'x', is_protected: false }),
          getDecryptData: async () => ({ env_content: '', keep_file: '', decrypt_key: '', expires_at: new Date().toISOString() }),
          pushSecrets: async (projectId: string) => {
            pushedProjectIds.push(projectId);
            if (projectId === projectIdA) throw new Error('push failed for A');
            return { keep_hash: 'h'.repeat(16), keep_file: JSON.stringify({ version: '3.0', org_id: orgId, project_id: projectId, project_name: 'x', variables: {} }) };
          },
        } as unknown as DiscoveryContext['serviceClient'],
      };

      // Two matching Compose services — one per repo, both project ids
      // fixed so `pushSecrets` above can tell them apart.
      const fetchImpl: FetchLike = (async (url: string, init: { method: string }) => {
        if (init.method !== 'GET') throw new Error(`unexpected non-GET ${init.method} ${url}`);
        if (url.includes('project.all')) {
          return {
            status: 200,
            ok: true,
            text: async () =>
              JSON.stringify([
                {
                  projectId: 'proj_1',
                  name: 'acme',
                  environments: [
                    {
                      environmentId: 'env_1',
                      name: 'production',
                      compose: [
                        { composeId: 'compose_widgets', name: 'widgets' },
                        { composeId: 'compose_gadgets', name: 'gadgets' },
                      ],
                    },
                  ],
                },
              ]),
          };
        }
        const isWidgets = url.includes('compose_widgets');
        return {
          status: 200,
          ok: true,
          text: async () =>
            JSON.stringify({
              composeId: isWidgets ? 'compose_widgets' : 'compose_gadgets',
              env: 'A=1',
              createEnvFile: true,
              owner: 'acme',
              repository: isWidgets ? 'widgets' : 'gadgets',
              sourceType: 'github',
              composePath: 'docker-compose.yml',
            }),
        };
      }) as FetchLike;

      const connector = createDokployConnector({ fetch: fetchImpl, env: { T: 'x' }, cwd: ROOT });
      const outcome = await connector.discover!(ctx, { nonTty: true, baseUrl: 'https://d', tokenEnv: 'T', yes: true } as ConnectOpts);

      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.applied?.length).toBe(2);

      const resultFor = (repoDir: string) => outcome.applied!.find((f) => f.repoDir === repoDir)!;
      const resultA = resultFor(repoA);
      const resultB = resultFor(repoB);

      expect(resultA.ok).toBe(false);
      if (resultA.ok !== false) return;
      expect(resultA.code).toBe('DOKPLOY_PUSH_FAILED');

      expect(resultB.ok).toBe(true);
      if (!resultB.ok) return;
      expect(resultB.environments[0].outcome.imported.map((e) => e.varName)).toEqual(['A']);

      // Both were actually attempted — A's failure never stopped B.
      expect(pushedProjectIds.sort()).toEqual([projectIdA, projectIdB].sort());
    } finally {
      if (savedDirName === undefined) delete process.env.CAPY_GLOBAL_DIR_NAME;
      else process.env.CAPY_GLOBAL_DIR_NAME = savedDirName;
      rmSync(join(homedir(), globalDirName), { recursive: true, force: true });
      rmSync(ROOT, { recursive: true, force: true });
    }
  });
});

// ── Existing single-service paths: unchanged ────────────────────────────────

describe('single-service --application/--compose paths are unaffected by discovery', () => {
  test('createDokployConnector still exposes both import() and discover()', () => {
    const connector = createDokployConnector({ env: {} });
    expect(typeof connector.import).toBe('function');
    expect(typeof connector.discover).toBe('function');
    expect(connector.kind).toBe('import');
  });
});

// ── Unreadable repo (defect fix): a real git failure, never silently "no match" ──

describe('findCandidateReposResult — a repo git itself refuses to read (defect fix)', () => {
  test('a directory with a corrupt .git (git errors, but .git demonstrably exists on disk) is reported unreadable, not silently "not a repo"', () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-corrupt-')));
    try {
      // `.git` as a plain FILE with garbage content: `.git` exists on disk
      // (the fs-level signal `hasDotGit` uses), but git itself cannot parse
      // it as a repository — a real git-level error, the exact shape of the
      // live sandbox's "dubious ownership" refusal (a different uid than
      // the repo's owner), immune to `.git`'s mere fs presence.
      writeFileSync(join(ROOT, '.git'), 'not a real gitdir pointer\n');
      const result = findCandidateReposResult(ROOT);
      expect(result.repos).toEqual([]);
      expect(result.unreadable.length).toBe(1);
      expect(result.unreadable[0]).toMatchObject({ repoDir: ROOT, code: 'DOKPLOY_REMOTE_UNREADABLE' });
      expect(result.unreadable[0].message.length).toBeGreaterThan(0);
      // findCandidateRepos (the plain happy-path view) silently drops it —
      // still zero repos, never throws.
      expect(findCandidateRepos(ROOT)).toEqual([]);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  test('an unreadable CHILD repo is reported per-repo, alongside any readable siblings', () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-corrupt-child-')));
    try {
      const goodRepo = join(ROOT, 'widgets');
      const badRepo = join(ROOT, 'gadgets');
      initRepo(goodRepo, 'git@github.com:acme/widgets.git');
      mkdirSync(badRepo, { recursive: true });
      writeFileSync(join(badRepo, '.git'), 'garbage\n');

      const result = findCandidateReposResult(ROOT);
      expect(result.repos).toEqual([{ repoDir: goodRepo, remote: { host: 'github.com', owner: 'acme', repo: 'widgets' } }]);
      expect(result.unreadable.length).toBe(1);
      expect(result.unreadable[0].repoDir).toBe(badRepo);
      expect(result.unreadable[0].code).toBe('DOKPLOY_REMOTE_UNREADABLE');
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  test('an ordinary directory with no .git at all is NOT reported unreadable — that is genuinely "not a repo"', () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-plain-dir-')));
    try {
      const result = findCandidateReposResult(ROOT);
      expect(result.repos).toEqual([]);
      expect(result.unreadable).toEqual([]);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });
});

// ── repoDir is always the git top-level directory (defect fix) ─────────────

describe('findCandidateRepoDirs / findCandidateReposResult — repoDir is the repo ROOT, never a subfolder', () => {
  test('running from a subfolder resolves repoDir to the repo root, not the subfolder itself', () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-subfolder-')));
    try {
      initRepo(ROOT, 'git@github.com:acme/widgets.git');
      const subfolder = join(ROOT, 'backend', 'deployment');
      mkdirSync(subfolder, { recursive: true });

      expect(findCandidateRepoDirs(subfolder)).toEqual([ROOT]);
      const result = findCandidateReposResult(subfolder);
      expect(result.repos).toEqual([{ repoDir: ROOT, remote: { host: 'github.com', owner: 'acme', repo: 'widgets' } }]);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });
});

// ── Nested folders (decision #8): an inner service joins the outer's project ──

const notInitializedPeek2 = { peekLocalKeep: () => null, listServerBranches: async () => [] };

describe('buildDiscoveryPlan — nested folders (decision #8)', () => {
  test('backend-preview (preview, at backend/deployment/develop/…-preview.yml) joins backend-stack\'s backend/deployment/ as a `preview` branch, ordered staging → preview → production', async () => {
    const REPO = { repoDir: '/repos/backend-stack', remote: { host: 'github.com', owner: 'slidespeak', repo: 'backend-stack' } };
    const client = fakeDokployClient({
      projects: [
        {
          projectId: 'proj_1',
          name: 'slidespeak',
          environments: [
            { environmentId: 'env_prod', name: 'production', composes: [{ id: 'compose_prod', name: 'backend-stack' }] },
            { environmentId: 'env_staging', name: 'staging', composes: [{ id: 'compose_staging', name: 'backend-stack' }] },
            { environmentId: 'env_preview', name: 'preview', composes: [{ id: 'compose_preview', name: 'backend-preview' }] },
          ],
        },
      ],
      applicationDetails: {},
      composeDetails: {
        compose_prod: { owner: 'slidespeak', repository: 'backend-stack', sourceType: 'github', composePath: 'backend/deployment/production/docker-compose.yml', env: 'A=1' },
        compose_staging: { owner: 'slidespeak', repository: 'backend-stack', sourceType: 'github', composePath: 'backend/deployment/develop/docker-compose.yml', env: 'B=2' },
        compose_preview: { owner: 'slidespeak', repository: 'backend-stack', sourceType: 'github', composePath: 'backend/deployment/develop/docker-compose.pdf-preview.yml', env: 'C=3' },
      },
    });
    const plan = await buildDiscoveryPlan(client, [REPO], notInitializedPeek2);
    expect(plan.folders.length).toBe(1);
    const folder = plan.folders[0];
    expect(folder.folder).toBe('backend/deployment');
    expect(folder.projectName).toBe('slidespeak');
    expect(folder.serviceName).toBe('backend-stack');
    expect(folder.mergedServices).toEqual([{ projectName: 'slidespeak', serviceName: 'backend-preview', environmentNames: ['preview'] }]);
    const orderedNames = orderEnvironments(folder.environments).map((e) => e.environmentName);
    expect(orderedNames).toEqual(['staging', 'preview', 'production']);
    expect(plan.collisions).toEqual([]);
  });

  test('a joined branch that collides with a branch the outer group already has is a genuine collision', async () => {
    const REPO = { repoDir: '/repos/backend-stack', remote: { host: 'github.com', owner: 'slidespeak', repo: 'backend-stack' } };
    const client = fakeDokployClient({
      projects: [
        {
          projectId: 'proj_1',
          name: 'slidespeak',
          environments: [
            { environmentId: 'env_staging', name: 'staging', composes: [{ id: 'compose_staging', name: 'backend-stack' }] },
            // backend-preview ALSO has a "staging" environment — colliding
            // with backend-stack's own, once nested into the same folder.
            { environmentId: 'env_staging2', name: 'staging', composes: [{ id: 'compose_preview', name: 'backend-preview' }] },
          ],
        },
      ],
      applicationDetails: {},
      composeDetails: {
        compose_staging: { owner: 'slidespeak', repository: 'backend-stack', sourceType: 'github', composePath: 'backend/deployment/develop/docker-compose.yml', env: 'B=2' },
        compose_preview: { owner: 'slidespeak', repository: 'backend-stack', sourceType: 'github', composePath: 'backend/deployment/develop/nested/docker-compose.yml', env: 'C=3' },
      },
    });
    const plan = await buildDiscoveryPlan(client, [REPO], notInitializedPeek2);
    expect(plan.collisions.length).toBe(1);
    expect(plan.collisions[0]).toMatchObject({ folder: 'backend/deployment/develop', environmentName: 'staging' });
    expect(plan.collisions[0].candidates.map((c) => c.serviceName).sort()).toEqual(['backend-preview', 'backend-stack']);
  });

  test('two UNRELATED services that merely compute the same folder by coincidence are NOT nested — the pre-existing "same folder, different service" collision, untouched', async () => {
    const REPO = { repoDir: '/repos/backend-stack', remote: { host: 'github.com', owner: 'slidespeak', repo: 'backend-stack' } };
    const client = fakeDokployClient({
      projects: [
        {
          projectId: 'proj_1',
          name: 'slidespeak',
          environments: [
            {
              environmentId: 'env_1',
              name: 'production',
              composes: [
                { id: 'compose_backend', name: 'backend' },
                { id: 'compose_backend_stack', name: 'backend-stack' },
              ],
            },
          ],
        },
      ],
      applicationDetails: {},
      composeDetails: {
        compose_backend: { owner: 'slidespeak', repository: 'backend-stack', sourceType: 'github', composePath: 'backend/deployment/docker-compose.yml', env: 'A=1' },
        compose_backend_stack: { owner: 'slidespeak', repository: 'backend-stack', sourceType: 'github', composePath: 'backend/deployment/docker-compose.prod.yml', env: 'B=2' },
      },
    });
    const plan = await buildDiscoveryPlan(client, [REPO], notInitializedPeek2);
    // Two SEPARATE folders (never merged) — the coincidence produces the
    // existing collision, not a nested-folder merge.
    expect(plan.folders.length).toBe(2);
    expect(plan.folders.every((f) => !f.mergedServices)).toBe(true);
    expect(plan.collisions.length).toBe(1);
  });
});

// ── --environment filter ─────────────────────────────────────────────────────

describe('buildDiscoveryPlan — --environment filter', () => {
  function backendStackFixture() {
    return {
      projects: [
        {
          projectId: 'proj_1',
          name: 'slidespeak',
          environments: [
            { environmentId: 'env_prod', name: 'production', composes: [{ id: 'compose_prod', name: 'backend-stack' }] },
            { environmentId: 'env_staging', name: 'staging', composes: [{ id: 'compose_staging', name: 'backend-stack' }] },
            { environmentId: 'env_preview', name: 'preview', composes: [{ id: 'compose_preview', name: 'backend-preview' }] },
          ],
        },
      ],
      applicationDetails: {},
      composeDetails: {
        compose_prod: { owner: 'slidespeak', repository: 'backend-stack', sourceType: 'github', composePath: 'backend/deployment/production/docker-compose.yml', env: 'A=1' },
        compose_staging: { owner: 'slidespeak', repository: 'backend-stack', sourceType: 'github', composePath: 'backend/deployment/develop/docker-compose.yml', env: 'B=2' },
        compose_preview: { owner: 'slidespeak', repository: 'backend-stack', sourceType: 'github', composePath: 'backend/deployment/develop/docker-compose.pdf-preview.yml', env: 'C=3' },
      },
    };
  }

  test('--environment staging yields exactly one folder with one step (staging); production/preview-only content is absent', async () => {
    const REPO = { repoDir: '/repos/backend-stack', remote: { host: 'github.com', owner: 'slidespeak', repo: 'backend-stack' } };
    const client = fakeDokployClient(backendStackFixture());
    const plan = await buildDiscoveryPlan(client, [REPO], notInitializedPeek2, ['staging']);
    expect(plan.folders.length).toBe(1);
    const folder = plan.folders[0];
    expect(folder.folder).toBe('backend/deployment');
    expect(folder.environments.map((e) => e.environmentName)).toEqual(['staging']);
    // preview (backend-preview, nested) and production are both gone —
    // never listed as a merged service either, since it contributed nothing.
    expect(folder.mergedServices).toBeUndefined();
    expect(plan.environmentFilter).toEqual(['staging']);
    expect(plan.allEnvironmentNames.sort()).toEqual(['preview', 'production', 'staging']);
  });

  test('a colliding cell is only raised for the KEPT environment — the collision candidates reflect just that one cell', async () => {
    const REPO = { repoDir: '/repos/backend-stack', remote: { host: 'github.com', owner: 'slidespeak', repo: 'backend-stack' } };
    const client = fakeDokployClient({
      projects: [
        {
          projectId: 'proj_1',
          name: 'slidespeak',
          environments: [
            {
              environmentId: 'env_1',
              name: 'staging',
              composes: [
                { id: 'compose_backend', name: 'backend' },
                { id: 'compose_backend_stack', name: 'backend-stack' },
              ],
            },
            {
              environmentId: 'env_2',
              name: 'production',
              composes: [
                { id: 'compose_backend_prod', name: 'backend' },
                { id: 'compose_backend_stack_prod', name: 'backend-stack' },
              ],
            },
          ],
        },
      ],
      applicationDetails: {},
      composeDetails: {
        compose_backend: { owner: 'slidespeak', repository: 'backend-stack', sourceType: 'github', composePath: 'backend/deployment/docker-compose.yml', env: 'A=1' },
        compose_backend_stack: { owner: 'slidespeak', repository: 'backend-stack', sourceType: 'github', composePath: 'backend/deployment/docker-compose.prod.yml', env: 'B=2' },
        compose_backend_prod: { owner: 'slidespeak', repository: 'backend-stack', sourceType: 'github', composePath: 'backend/deployment/docker-compose.yml', env: 'A2=1' },
        compose_backend_stack_prod: { owner: 'slidespeak', repository: 'backend-stack', sourceType: 'github', composePath: 'backend/deployment/docker-compose.prod.yml', env: 'B2=2' },
      },
    });
    const plan = await buildDiscoveryPlan(client, [REPO], notInitializedPeek2, ['staging']);
    expect(plan.collisions.length).toBe(1);
    expect(plan.collisions[0].environmentName).toBe('staging');
  });

  test('an unknown environment name refuses at the connector.discover() level with DOKPLOY_ENVIRONMENT_NOT_FOUND, listing what exists', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-envfilter-unknown-')));
    try {
      initRepo(ROOT, 'git@github.com:slidespeak/backend-stack.git');
      const fixture = backendStackFixture();
      const fetchImpl: FetchLike = (async (url: string, init: { method: string }) => {
        if (init.method !== 'GET') throw new Error(`unexpected non-GET ${init.method} ${url}`);
        if (url.includes('project.all')) {
          return {
            status: 200,
            ok: true,
            text: async () =>
              JSON.stringify(
                fixture.projects.map((p) => ({
                  projectId: p.projectId,
                  name: p.name,
                  environments: p.environments.map((e) => ({
                    environmentId: e.environmentId,
                    name: e.name,
                    compose: e.composes.map((c) => ({ composeId: c.id, name: c.name })),
                  })),
                })),
              ),
          };
        }
        const idMatch = /composeId=([^&]+)/.exec(url) ?? /compose\/([^/?]+)/.exec(url);
        const id = Object.keys(fixture.composeDetails).find((k) => url.includes(k)) ?? 'compose_prod';
        const d = (fixture.composeDetails as Record<string, { owner?: string; repository?: string; sourceType?: string; composePath?: string; env: string | null }>)[id];
        return {
          status: 200,
          ok: true,
          text: async () => JSON.stringify({ composeId: id, env: d.env, createEnvFile: true, owner: d.owner, repository: d.repository, sourceType: d.sourceType, composePath: d.composePath }),
        };
      }) as FetchLike;
      const connector = createDokployConnector({ fetch: fetchImpl, env: { T: 'x' }, cwd: ROOT });
      const outcome = await connector.discover!({ orgId: 'o', userId: 'u' } as unknown as DiscoveryContext, {
        nonTty: true,
        dryRun: true,
        baseUrl: 'https://d',
        tokenEnv: 'T',
        environment: 'nope-not-real',
      } as ConnectOpts);
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.code).toBe('DOKPLOY_ENVIRONMENT_NOT_FOUND');
      expect(outcome.message).toContain('nope-not-real');
      expect(outcome.message).toContain('staging');
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });
});

describe('dokploy import — --environment is discovery-only', () => {
  test('--environment combined with --application, no --discover: DOKPLOY_ENVIRONMENT_NOT_APPLICABLE, zero requests', async () => {
    const connector = createDokployConnector({
      fetch: async () => {
        throw new Error('must not fetch — refused before any request');
      },
      env: { T: 'x' },
    });
    const outcome = await connector.import!({ keep: { version: '3.0', org_id: 'o', project_id: 'p', project_name: 'demo', variables: {} }, branch: 'development', localPlaintext: {} } as any, {
      nonTty: true,
      application: 'app_1',
      tokenEnv: 'T',
      baseUrl: 'https://d',
      environment: 'staging',
    } as ConnectOpts);
    expect(outcome.ok).toBe(false);
    expect((outcome as { code: string }).code).toBe('DOKPLOY_ENVIRONMENT_NOT_APPLICABLE');
  });
});

// ── Commit branch (decision #9) ─────────────────────────────────────────────

describe('commitDiscoveryChanges', () => {
  function initCommitRepo(): string {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-commit-')));
    initRepo(ROOT);
    return ROOT;
  }

  test('commits exactly the given paths onto a NEW branch created from the current HEAD; original branch HEAD unchanged apart from the checkout', () => {
    const ROOT = initCommitRepo();
    try {
      const originalBranch = git(ROOT, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
      const originalSha = git(ROOT, ['rev-parse', 'HEAD']).trim();
      writeFileSync(join(ROOT, 'keep.lock'), '{"version":"3.0"}');
      writeFileSync(join(ROOT, '.gitignore'), '.env\n');

      const outcome = commitDiscoveryChanges(ROOT, ['keep.lock', '.gitignore'], new Set(), {
        branchName: 'capy/dokploy-import-test',
        dryRun: false,
        summaryLines: ['- .: production'],
      });
      expect(outcome.ok).toBe(true);
      if (!outcome.ok || outcome.dryRun) return;
      expect(outcome.branch).toBe('capy/dokploy-import-test');
      expect(outcome.committedFiles.sort()).toEqual(['.gitignore', 'keep.lock']);
      expect(outcome.sha.length).toBeGreaterThan(0);

      // Now on the new branch, with exactly those two files committed.
      expect(git(ROOT, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('capy/dokploy-import-test');
      expect(git(ROOT, ['status', '--porcelain']).trim()).toBe('');
      const committedPaths = git(ROOT, ['show', '--stat', '--format=', 'HEAD']).trim();
      expect(committedPaths).toContain('keep.lock');
      expect(committedPaths).toContain('.gitignore');

      // The ORIGINAL branch's own HEAD commit is unchanged — only the
      // working tree moved (the checkout), never that branch's own ref.
      expect(git(ROOT, ['rev-parse', originalBranch]).trim()).toBe(originalSha);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  test('--dry-run: shows the branch + files, runs no git-mutating command, stays on the original branch', () => {
    const ROOT = initCommitRepo();
    try {
      const originalBranch = git(ROOT, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
      writeFileSync(join(ROOT, 'keep.lock'), '{}');

      const outcome = commitDiscoveryChanges(ROOT, ['keep.lock'], new Set(), {
        branchName: 'capy/dokploy-import-preview',
        dryRun: true,
        summaryLines: [],
      });
      expect(outcome.ok).toBe(true);
      if (!outcome.ok || !outcome.dryRun) return;
      expect(outcome.branch).toBe('capy/dokploy-import-preview');
      expect(outcome.wouldCommitFiles).toEqual(['keep.lock']);

      // Never left the original branch, never created the new one.
      expect(git(ROOT, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe(originalBranch);
      const branchExists = tryGitRevParse(ROOT, 'refs/heads/capy/dokploy-import-preview');
      expect(branchExists).toBe(false);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  test('an empty paths list is always a no-op preview, dry-run or not', () => {
    const ROOT = initCommitRepo();
    try {
      const outcome = commitDiscoveryChanges(ROOT, [], new Set(), { branchName: 'capy/unused', dryRun: false, summaryLines: [] });
      expect(outcome).toEqual({ ok: true, dryRun: true, branch: 'capy/unused', wouldCommitFiles: [] });
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  test('DOKPLOY_COMMIT_WOULD_MIX: a candidate path already dirty BEFORE this run refuses, with zero git changes', () => {
    const ROOT = initCommitRepo();
    try {
      const originalBranch = git(ROOT, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
      // A pre-existing, unrelated uncommitted edit to keep.lock — captured
      // in `beforeStatus` exactly as `snapshotPathStatus` would.
      writeFileSync(join(ROOT, 'keep.lock'), '{"pre-existing":"edit"}');
      const beforeStatus = snapshotPathStatus(ROOT, ['keep.lock']);
      expect(beforeStatus.has('keep.lock')).toBe(true);

      // Discovery's own run then writes MORE to the same file.
      writeFileSync(join(ROOT, 'keep.lock'), '{"pre-existing":"edit","discovery":"wrote-this-too"}');

      const outcome = commitDiscoveryChanges(ROOT, ['keep.lock'], beforeStatus, { branchName: 'capy/would-mix', dryRun: false, summaryLines: [] });
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.code).toBe('DOKPLOY_COMMIT_WOULD_MIX');
      expect(outcome.message).toContain('keep.lock');

      // Zero git changes: still on the original branch, nothing staged/committed.
      expect(git(ROOT, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe(originalBranch);
      expect(tryGitRevParse(ROOT, 'refs/heads/capy/would-mix')).toBe(false);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  test('DOKPLOY_COMMIT_BRANCH_EXISTS: refuses when the branch name is already taken, zero git changes', () => {
    const ROOT = initCommitRepo();
    try {
      git(ROOT, ['branch', 'capy/already-here']);
      writeFileSync(join(ROOT, 'keep.lock'), '{}');
      const originalBranch = git(ROOT, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();

      const outcome = commitDiscoveryChanges(ROOT, ['keep.lock'], new Set(), { branchName: 'capy/already-here', dryRun: false, summaryLines: [] });
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.code).toBe('DOKPLOY_COMMIT_BRANCH_EXISTS');
      expect(git(ROOT, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe(originalBranch);
      expect(git(ROOT, ['status', '--porcelain']).trim()).toContain('keep.lock'); // never committed
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  test('DOKPLOY_GIT_IDENTITY_MISSING: refuses when the repo has no configured git identity, zero git changes', () => {
    const ROOT = initCommitRepo();
    const savedHome = process.env.HOME;
    const savedGlobal = process.env.GIT_CONFIG_GLOBAL;
    const savedSystem = process.env.GIT_CONFIG_SYSTEM;
    const isolatedHome = mkdtempSync(join(tmpdir(), 'capy-discover-noidentity-home-'));
    try {
      git(ROOT, ['config', '--local', '--unset', 'user.email']);
      git(ROOT, ['config', '--local', '--unset', 'user.name']);
      // Isolate from whatever global/system identity this machine has —
      // otherwise this test would only pass by accident of environment.
      process.env.HOME = isolatedHome;
      process.env.GIT_CONFIG_GLOBAL = '/dev/null';
      process.env.GIT_CONFIG_SYSTEM = '/dev/null';

      const originalBranch = git(ROOT, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
      writeFileSync(join(ROOT, 'keep.lock'), '{}');

      const outcome = commitDiscoveryChanges(ROOT, ['keep.lock'], new Set(), { branchName: 'capy/no-identity', dryRun: false, summaryLines: [] });
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.code).toBe('DOKPLOY_GIT_IDENTITY_MISSING');
      expect(git(ROOT, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe(originalBranch);
      expect(tryGitRevParse(ROOT, 'refs/heads/capy/no-identity')).toBe(false);
    } finally {
      process.env.HOME = savedHome;
      process.env.GIT_CONFIG_GLOBAL = savedGlobal;
      process.env.GIT_CONFIG_SYSTEM = savedSystem;
      rmSync(isolatedHome, { recursive: true, force: true });
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  test('defaultDiscoveryCommitBranchName: capy/dokploy-import-<YYYYMMDD-HHMM>', () => {
    const name = defaultDiscoveryCommitBranchName(new Date(2026, 8, 26, 14, 5)); // month is 0-indexed → September
    expect(name).toBe('capy/dokploy-import-20260926-1405');
  });

  test('isValidDiscoveryCommitBranchName: spaces, "a..b", a leading "-", and empty are all invalid; an ordinary name is valid', () => {
    expect(isValidDiscoveryCommitBranchName('capy/dokploy-import-20260926-1405')).toBe(true);
    expect(isValidDiscoveryCommitBranchName('has spaces')).toBe(false);
    expect(isValidDiscoveryCommitBranchName('a..b')).toBe(false);
    expect(isValidDiscoveryCommitBranchName('-foo')).toBe(false);
    expect(isValidDiscoveryCommitBranchName('')).toBe(false);
  });

  test('DOKPLOY_COMMIT_BRANCH_INVALID: an invalid branch name refuses with zero git mutations', () => {
    const ROOT = initCommitRepo();
    try {
      const originalBranch = git(ROOT, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
      writeFileSync(join(ROOT, 'keep.lock'), '{}');
      for (const invalid of ['has spaces', 'a..b', '-foo', '']) {
        const outcome = commitDiscoveryChanges(ROOT, ['keep.lock'], new Set(), { branchName: invalid, dryRun: false, summaryLines: [] });
        expect(outcome.ok).toBe(false);
        if (outcome.ok) continue;
        expect(outcome.code).toBe('DOKPLOY_COMMIT_BRANCH_INVALID');
      }
      // Zero git mutations for ANY of the invalid names above.
      expect(git(ROOT, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe(originalBranch);
      expect(git(ROOT, ['status', '--porcelain']).trim()).toContain('keep.lock'); // still just the plain untracked file
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  test('a failing pre-commit hook rolls back fully: HEAD back on the original branch, new branch deleted, index clean, working-tree files still present', () => {
    const ROOT = initCommitRepo();
    try {
      const originalBranch = git(ROOT, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
      const originalSha = git(ROOT, ['rev-parse', 'HEAD']).trim();

      // A pre-commit hook that always refuses — reproduces "commit fails
      // after the branch was created and the paths were staged".
      const hooksDir = join(ROOT, '.git', 'hooks');
      mkdirSync(hooksDir, { recursive: true });
      writeFileSync(join(hooksDir, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

      writeFileSync(join(ROOT, 'keep.lock'), '{}');
      writeFileSync(join(ROOT, '.gitignore'), '.env\n');

      const outcome = commitDiscoveryChanges(ROOT, ['keep.lock', '.gitignore'], new Set(), {
        branchName: 'capy/hook-fails',
        dryRun: false,
        summaryLines: [],
      });
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.code).toBe('DOKPLOY_COMMIT_FAILED');

      // HEAD is back on the original branch, at its ORIGINAL commit.
      expect(git(ROOT, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe(originalBranch);
      expect(git(ROOT, ['rev-parse', 'HEAD']).trim()).toBe(originalSha);
      // The new branch was deleted.
      expect(tryGitRevParse(ROOT, 'refs/heads/capy/hook-fails')).toBe(false);
      // The index is clean — nothing left staged from the failed attempt.
      expect(git(ROOT, ['diff', '--cached', '--name-only']).trim()).toBe('');
      // The working-tree FILES themselves are untouched — still present,
      // still untracked (the rollback only touched the index/branch, never
      // the files discovery itself wrote).
      expect(existsSync(join(ROOT, 'keep.lock'))).toBe(true);
      expect(existsSync(join(ROOT, '.gitignore'))).toBe(true);
      const status = git(ROOT, ['status', '--porcelain']).trim();
      expect(status).toContain('keep.lock');
      expect(status).toContain('.gitignore');
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });
});

// ── commitDiscoveryChanges syncs the tracked keep.lock from the working
//    copy ─────────────────────────────────────────────────────────────────
//
// Discovery, like every other capy flow, only ever writes fresh pins into
// the untracked working copy (`<folder>/.capy/keep.lock` —
// `FileManager.writeKeepFile` only touches the TRACKED file the first time
// it's ever created). Before this fix, `commitDiscoveryChanges` committed
// the tracked file exactly as it sat on disk — frozen at whatever it was
// when first created, never the fresh pins. These tests drive a real
// `FileManager` (never a stub) to reproduce both the fresh-folder and the
// existing-folder shape of that bug, plus the failure-path rollback.
describe('commitDiscoveryChanges syncs the tracked keep.lock from .capy/keep.lock first', () => {
  test('(a) fresh folder: the committed keep.lock contains the imported variables, not {} ', () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-commit-fresh-')));
    initRepo(ROOT);
    try {
      const fm = new FileManager(ROOT);

      // No keep.lock anywhere yet — `beforeStatus` is what `snapshotPathStatus`
      // would see BEFORE discovery's own init/import writes run.
      const beforeStatus = snapshotPathStatus(ROOT, ['keep.lock']);
      expect(beforeStatus.size).toBe(0);

      // Discovery's own init step (folder had no local keep.lock at all):
      // `writeKeepFile` creates the tracked file since it doesn't exist yet,
      // with no variables — exactly `FileManager.writeKeepFile`'s real
      // behavior, not a stub.
      fm.writeKeepFile({ version: '3.0', org_id: 'org-1', project_id: 'proj-1', project_name: 'demo', variables: {} });
      expect(JSON.parse(readFileSync(join(ROOT, 'keep.lock'), 'utf-8')).variables).toEqual({});

      // Discovery's own import step then writes the REAL imported
      // variables — since the tracked file now exists on disk, this only
      // ever updates the working copy (`.capy/keep.lock`), same as every
      // other write capy makes after the first.
      const withVars: KeepFile = {
        version: '3.0',
        org_id: 'org-1',
        project_id: 'proj-1',
        project_name: 'demo',
        variables: { API_KEY: [{ resource_id: 'r-api-key', branch: 'development', value_hash: hashValue('secret-value') }] },
      };
      fm.writeKeepFile(withVars);
      expect(JSON.parse(readFileSync(join(ROOT, 'keep.lock'), 'utf-8')).variables).toEqual({}); // tracked still frozen

      const outcome = commitDiscoveryChanges(ROOT, ['keep.lock'], beforeStatus, {
        branchName: 'capy/dokploy-fresh-folder',
        dryRun: false,
        summaryLines: [],
      });
      expect(outcome.ok).toBe(true);
      if (!outcome.ok || outcome.dryRun) return;

      const committed = JSON.parse(git(ROOT, ['show', 'HEAD:keep.lock']));
      expect(committed.variables).toEqual(withVars.variables);

      // The working copy is exactly what it was — this only ever reads from
      // it, never writes to it.
      expect(JSON.parse(readFileSync(join(ROOT, '.capy', 'keep.lock'), 'utf-8')).variables).toEqual(withVars.variables);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  test('(b) existing committed keep.lock: the committed file carries the new pins, and nothing else about it changed', () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-commit-existing-')));
    initRepo(ROOT);
    try {
      const fm = new FileManager(ROOT);

      // A PRIOR run already initialized + committed this folder's tracked
      // keep.lock, with its own (now stale) variables.
      const oldKeep: KeepFile = {
        version: '3.0',
        org_id: 'org-1',
        project_id: 'proj-1',
        project_name: 'demo',
        variables: { OLD_VAR: [{ resource_id: 'r-old', branch: 'development', value_hash: hashValue('old-value') }] },
      };
      fm.writeKeepFile(oldKeep);
      git(ROOT, ['add', 'keep.lock']);
      git(ROOT, ['commit', '-q', '-m', 'prior discovery run']);

      // Snapshot taken BEFORE this run's own writes — the file is clean
      // (fully committed), so nothing pre-existing is dirty.
      const beforeStatus = snapshotPathStatus(ROOT, ['keep.lock']);
      expect(beforeStatus.size).toBe(0);

      // This run's import writes fresh pins — tracked already exists on
      // disk, so only the working copy is updated.
      const newKeep: KeepFile = {
        version: '3.0',
        org_id: 'org-1',
        project_id: 'proj-1',
        project_name: 'demo',
        variables: { NEW_VAR: [{ resource_id: 'r-new', branch: 'development', value_hash: hashValue('new-value') }] },
      };
      fm.writeKeepFile(newKeep);
      expect(JSON.parse(readFileSync(join(ROOT, 'keep.lock'), 'utf-8')).variables).toEqual(oldKeep.variables); // tracked still stale

      const outcome = commitDiscoveryChanges(ROOT, ['keep.lock'], beforeStatus, {
        branchName: 'capy/dokploy-existing-folder',
        dryRun: false,
        summaryLines: [],
      });
      expect(outcome.ok).toBe(true);
      if (!outcome.ok || outcome.dryRun) return;

      const committed = JSON.parse(git(ROOT, ['show', 'HEAD:keep.lock']));
      // The new pins, and ONLY the new pins — the stale variable is gone.
      expect(committed.variables).toEqual(newKeep.variables);
      expect(committed.variables).not.toHaveProperty('OLD_VAR');
      // Everything else about the file (identity) is unchanged.
      expect(committed.org_id).toBe(oldKeep.org_id);
      expect(committed.project_id).toBe(oldKeep.project_id);
      expect(committed.project_name).toBe(oldKeep.project_name);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  test('(c) a forced commit failure restores the tracked keep.lock to HEAD — no keep.lock diff left behind', () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-commit-failure-')));
    initRepo(ROOT);
    try {
      const fm = new FileManager(ROOT);

      const oldKeep: KeepFile = {
        version: '3.0',
        org_id: 'org-1',
        project_id: 'proj-1',
        project_name: 'demo',
        variables: { OLD_VAR: [{ resource_id: 'r-old', branch: 'development', value_hash: hashValue('old-value') }] },
      };
      fm.writeKeepFile(oldKeep);
      git(ROOT, ['add', 'keep.lock']);
      git(ROOT, ['commit', '-q', '-m', 'prior discovery run']);
      const headSha = git(ROOT, ['rev-parse', 'HEAD']).trim();
      const headContent = git(ROOT, ['show', 'HEAD:keep.lock']);

      const beforeStatus = snapshotPathStatus(ROOT, ['keep.lock']);

      const newKeep: KeepFile = {
        version: '3.0',
        org_id: 'org-1',
        project_id: 'proj-1',
        project_name: 'demo',
        variables: { NEW_VAR: [{ resource_id: 'r-new', branch: 'development', value_hash: hashValue('new-value') }] },
      };
      fm.writeKeepFile(newKeep);

      // A pre-commit hook that always refuses — forces the commit step
      // (which runs right after the sync) to fail.
      const hooksDir = join(ROOT, '.git', 'hooks');
      mkdirSync(hooksDir, { recursive: true });
      writeFileSync(join(hooksDir, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

      const originalBranch = git(ROOT, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();

      const outcome = commitDiscoveryChanges(ROOT, ['keep.lock'], beforeStatus, {
        branchName: 'capy/dokploy-forced-failure',
        dryRun: false,
        summaryLines: [],
      });
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.code).toBe('DOKPLOY_COMMIT_FAILED');

      // HEAD is back on the original branch, unmoved.
      expect(git(ROOT, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe(originalBranch);
      expect(git(ROOT, ['rev-parse', 'HEAD']).trim()).toBe(headSha);
      expect(tryGitRevParse(ROOT, 'refs/heads/capy/dokploy-forced-failure')).toBe(false);

      // The tracked keep.lock is restored to exactly HEAD's version — the
      // sync's write is fully undone, not left modified-and-uncommitted.
      expect(readFileSync(join(ROOT, 'keep.lock'), 'utf-8')).toBe(headContent);
      const status = git(ROOT, ['status', '--porcelain']).trim();
      expect(status).not.toContain('keep.lock');

      // The working copy (what the sync reads FROM) is untouched — still
      // has the new pins, ready for a retry.
      expect(JSON.parse(readFileSync(join(ROOT, '.capy', 'keep.lock'), 'utf-8')).variables).toEqual(newKeep.variables);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });
});

function tryGitRevParse(repoRoot: string, ref: string): boolean {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', ref], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] });
    return true;
  } catch {
    return false;
  }
}

// ── CAP-703: connect --discover never creates, offers or writes a deploy target ──

describe('connector.discover — never creates, offers or writes a deploy target (CAP-703)', () => {
  test('an APPLICATION service, a real TTY, --yes: the import runs, nothing asks about a target, no .capy/deploy.json appears', async () => {
    const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'capy-discover-notarget-')));
    const globalDirName = `.capy-test-notarget-${process.pid}-${Date.now()}`;
    try {
      initRepo(ROOT, 'git@github.com:acme/widgets.git');
      const orgId = 'org_notarget_test';
      const userId = 'user_notarget_test';
      await withEnv({ CAPY_GLOBAL_DIR_NAME: globalDirName }, async () => {
        await wrapAndSaveMasterKey(randomBytes(32), orgId, userId, {
          coDecrypt: async (_oid: string, ct: string) => ct,
          wrapOuterLayer: async (_oid: string, pt: string) => pt,
        });
        const projectId = 'proj_notarget';
        writeFileSync(
          join(ROOT, 'keep.lock'),
          JSON.stringify({ version: '3.0', org_id: orgId, project_id: projectId, project_name: 'widgets', variables: {} }),
        );
        const ctx: DiscoveryContext = {
          orgId,
          userId,
          authService: {} as unknown as DiscoveryContext['authService'],
          serviceClient: {
            coDecrypt: async (_oid: string, ct: string) => ({ plaintext: ct }),
            wrapOuterLayer: async (_oid: string, pt: string) => ({ ciphertext: pt }),
            listBranches: async () => [],
            createBranch: async () => ({ id: 'b1', name: 'production', project_id: projectId, is_protected: false }),
            getDecryptData: async () => ({ env_content: '', keep_file: '', decrypt_key: '', expires_at: new Date().toISOString() }),
            pushSecrets: async () => {
              throw new Error('must not be called — --no-push');
            },
          } as unknown as DiscoveryContext['serviceClient'],
        };
        const fetchImpl: FetchLike = (async (url: string) => {
          if (url.includes('project.all')) {
            return {
              status: 200,
              ok: true,
              text: async () =>
                JSON.stringify([
                  {
                    projectId: 'proj_1',
                    name: 'acme',
                    environments: [{ environmentId: 'env_1', name: 'production', applications: [{ applicationId: 'app_1', name: 'widgets' }] }],
                  },
                ]),
            };
          }
          return {
            status: 200,
            ok: true,
            text: async () =>
              JSON.stringify({ applicationId: 'app_1', env: 'A=1', createEnvFile: true, owner: 'acme', repository: 'widgets', sourceType: 'github', branch: 'main' }),
          };
        }) as FetchLike;

        // Would say yes to ANY question, including a deploy-target offer if one still existed.
        const confirm = mock(async (_message: string, _defaultValue: boolean) => true);
        const connector = createDokployConnector({
          fetch: fetchImpl,
          env: { T: 'x' },
          cwd: ROOT,
          confirm,
          selectVars: async (c: readonly string[]) => c,
        });
        const outcome = await withTty({ stdin: true }, () =>
          connector.discover!(ctx, { nonTty: false, json: true, baseUrl: 'https://d', tokenEnv: 'T', yes: true, noPush: true } as ConnectOpts),
        );

        expect(outcome.ok).toBe(true);
        if (!outcome.ok) return;
        const folder = outcome.applied?.[0];
        expect(folder?.ok).toBe(true);
        if (!folder?.ok) return;
        expect(folder.environments[0].outcome.imported.map((e) => e.varName)).toEqual(['A']);
        expect(folder.environments[0].outcome).not.toHaveProperty('deployTargetSaved');
        expect(confirm.mock.calls.filter(([message]) => message.toLowerCase().includes('deploy target'))).toEqual([]);
        expect(existsSync(join(ROOT, '.capy', 'deploy.json'))).toBe(false);
      });
    } finally {
      rmSync(join(homedir(), globalDirName), { recursive: true, force: true });
      rmSync(ROOT, { recursive: true, force: true });
    }
  });
});
