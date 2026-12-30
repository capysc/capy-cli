/**
 * Dokploy API client + env-block primitives, shared by the `dokploy` deploy
 * adapter and (later) a `capy connect dokploy` import flow.
 *
 * Kept separate from the adapter so a second consumer never has to import
 * deploy-flow types (`DeployAdapter`, `DeployContext`, …) just to talk to
 * Dokploy or read its env blob. `ERROR_CODES` (below) is the one exception —
 * a plain string-constant map, not a deploy-flow type — so a resolution
 * refusal can be compared by its stable code rather than a hand-typed
 * literal.
 */
import { parse as parseDotenv } from 'dotenv';
import { hashValue } from '../sync/compareSecrets';
import type { KeyAddress } from '../system/systemStore';
import { ERROR_CODES } from '../types/index';
import {
  MANAGED_BEGIN,
  MANAGED_END,
  dominantEol,
  mergeValueLines,
  outsideLines,
  quoteDotenvValue,
  splitManagedBlock,
  type EnvMergeProblem,
  type EnvSplit,
  type ManagedMergeOptions,
} from './envBlock';

export {
  CAPY_OFF_MARKER,
  MANAGED_BEGIN,
  MANAGED_END,
  hasCommentedLines,
  isBareSafeValue,
  liveConflicts as dokployTargetConflicts,
  mismatchedDeliveredValues,
  outsideLines,
  planTargetDelivery,
  removeManagedValuesBlock,
  splitManagedBlock,
  syncCommentedLines,
  targetConflictsOf,
} from './envBlock';
export type {
  EnvMergeProblem,
  EnvMergeProblemCode,
  EnvSplit,
  LiveConflict,
  ManagedMergeOptions,
  TargetCheck,
  TargetPlan,
} from './envBlock';

/**
 * Sort a copy, never the input. `Array.prototype.toSorted` would do this in
 * one call but is Node 20+ only — this package's `engines.node` is
 * `>=18.0.0`, and `dist/` ships to whatever Node the installer has.
 */
export function sortedCopy<T>(xs: readonly T[], cmp?: (a: T, b: T) => number): T[] {
  return Array.from(xs).sort(cmp);
}

// ── Dokploy API shapes (only the fields we read) ───────────────────────────

export interface DokployApplication {
  applicationId: string;
  name?: string;
  appName?: string;
  env: string | null;
  buildArgs: string | null;
  buildSecrets: string | null;
  createEnvFile: boolean;
  /**
   * Git-source detail fields (CAP-657 discovery follow-up) — ASSUMED to
   * mirror `DokployCompose`'s (unverified live for Applications; Compose's
   * shape was checked live — see that interface's doc). Absent/undefined
   * for a non-git source (e.g. `sourceType: 'raw'` or a Docker-image app);
   * discovery reports those as unmatched rather than guessing.
   */
  sourceType?: string;
  repository?: string;
  owner?: string;
  branch?: string;
  /**
   * The build directory within the repo (e.g. `/` or `backend`). Read by
   * `capy deploy dokploy --discover` (CAP-703) to match an Application to a
   * Capy project folder. UNVERIFIED live: assumed to be `application.one`'s
   * `buildPath`, a string where `/` (or empty) means the repo root.
   */
  buildPath?: string;
  /** Which Dokploy environment this Application belongs to, within its project. */
  environmentId?: string;
  /**
   * CAP-682 CI preflight fields. `autoDeploy` must be `true` for a merge to
   * Dokploy's tracked branch to trigger anything; `customGitBranch` is the
   * tracked-branch field for a `sourceType: 'git'` (custom) source — see
   * `trackedGitBranch`'s own doc for why both are read. `watchPaths`, when
   * non-null and non-empty, is the set of path globs that gate auto-deploy —
   * see `watchPathsExcludeKeep`.
   */
  autoDeploy?: boolean | null;
  customGitBranch?: string | null;
  watchPaths?: readonly string[] | null;
}

/**
 * A Dokploy Compose service (`compose.one`) — every one of a `compose.one`
 * org's Dokploy services is one of these, never an Application (CAP-657
 * follow-up). Same `env` shape as `DokployApplication`; no `buildArgs` /
 * `buildSecrets` — Dokploy's compose services don't have them.
 */
export interface DokployCompose {
  composeId: string;
  name?: string;
  appName?: string;
  env: string | null;
  createEnvFile: boolean;
  /** Git-source detail fields, as returned by a live `compose.one` (CAP-657 original spike). */
  sourceType?: string;
  repository?: string;
  owner?: string;
  branch?: string;
  /** The compose file's path within the repo, e.g. `backend/deployment/production/docker-compose.yml`. */
  composePath?: string;
  /** Which Dokploy environment this Compose service belongs to, within its project. */
  environmentId?: string;
  /**
   * 'docker-compose' | 'stack' (Docker Swarm). CAP-679: `stack` on a Dokploy
   * version below v0.30.3 ships `env_file` values to containers with literal
   * quotes (upstream fix d1830182) — the deploy adapter warns, never refuses,
   * on that combination.
   */
  composeType?: string;
  /** CAP-682 CI preflight fields — see `DokployApplication`'s identical fields. */
  autoDeploy?: boolean | null;
  customGitBranch?: string | null;
  watchPaths?: readonly string[] | null;
}

// ── Discovery (CAP-657 follow-up): `project.all` ────────────────────────────

/**
 * One service entry inside a `project.all` environment's summary — just
 * enough to fetch the FULL detail (`application.one` / `compose.one`) for
 * matching: discovery reads `project.all` first for the id/kind/environment
 * tree, then the per-service detail call for the git-source fields
 * (`owner`/`repository`/`sourceType`/…) actually used to match a repo.
 *
 * CONFIRMED LIVE (2026-09-26): each environment carries its applications and
 * compose services as separate arrays, keyed `applications` / `compose` — a
 * read-only inventory ran against exactly this shape and found 49 compose
 * services. (`application.one`'s own git-source detail fields are the one
 * part of this still unverified — see `DokployApplication`'s doc.)
 */
export interface DokployProjectServiceRef {
  id: string;
  kind: 'application' | 'compose';
  name?: string;
  appName?: string;
}

export interface DokployProjectEnvironment {
  environmentId: string;
  /** e.g. 'production', 'staging' — becomes the Capy branch name. */
  name: string;
  applications: readonly DokployProjectServiceRef[];
  composes: readonly DokployProjectServiceRef[];
}

export interface DokployProjectSummary {
  projectId: string;
  name: string;
  environments: readonly DokployProjectEnvironment[];
}

/**
 * Which Dokploy object a `capy connect dokploy` import is reading from.
 * Exported so callers branch on `.kind`, never on a provider name string
 * (Rule 4) — `import()`'s settings resolution, the request it fires, and the
 * keep.lock field it writes (`application_id` vs `compose_id`) all key off
 * this.
 */
export type DokployImportSource =
  | { kind: 'application'; id: string }
  | { kind: 'compose'; id: string };

export type DokployDeploymentStatus = 'running' | 'done' | 'error' | 'cancelled';

export interface DokployDeployment {
  deploymentId: string;
  status: DokployDeploymentStatus | null;
  createdAt: string;
  errorMessage?: string | null;
}

// ── HTTP client ────────────────────────────────────────────────────────────

/** Why a Dokploy call failed, as a code the caller branches on. */
export type DokployErrorCode =
  | 'unreachable'
  | 'unauthorized'
  | 'not_found'
  | 'bad_request'
  | 'server_error'
  | 'bad_response';

export class DokployApiError extends Error {
  constructor(
    public readonly code: DokployErrorCode,
    public readonly status: number | null,
    message: string,
  ) {
    super(message);
    this.name = 'DokployApiError';
  }
}

function codeForStatus(status: number): DokployErrorCode {
  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 404) return 'not_found';
  if (status >= 400 && status < 500) return 'bad_request';
  return 'server_error';
}

export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    /**
     * Validator finding (key exposure, CAP-657 URL input follow-up):
     * `call()` below always passes `'error'` — a redirect response makes
     * `fetch` itself reject rather than silently re-sending the `x-api-key`
     * header (which carries the resolved Dokploy token) to whatever host a
     * 30x's `Location` names, which could be cross-origin. Optional so every
     * existing scripted `FetchLike` fake in tests, which ignores unknown
     * init fields, keeps working unchanged.
     */
    redirect?: 'error' | 'manual' | 'follow';
  },
) => Promise<{ status: number; ok: boolean; text(): Promise<string> }>;

export interface DokployClient {
  getApplication(applicationId: string): Promise<DokployApplication>;
  saveEnvironment(app: Omit<DokployApplication, 'name' | 'appName'>): Promise<void>;
  deploy(applicationId: string, title: string): Promise<void>;
  listDeployments(applicationId: string): Promise<readonly DokployDeployment[]>;
  readLogs(deploymentId: string): Promise<string>;
  /**
   * `GET compose.one` — read-only, mirrors `getApplication`. No write
   * counterpart exists on this client: the Compose side of `capy connect
   * dokploy` never writes to Dokploy (there is no compose deploy adapter yet).
   */
  getCompose(composeId: string): Promise<DokployCompose>;
  /**
   * `GET project.all` — read-only. The whole project/environment/service
   * tree, at summary depth (CAP-657 discovery follow-up): enough to walk
   * every service's id/kind/environment, not enough to match a repo (that
   * needs `getApplication`/`getCompose`'s detail fields per candidate).
   */
  listProjects(): Promise<readonly DokployProjectSummary[]>;
  /**
   * `POST compose.saveEnvironment` (CAP-679) — the Compose write counterpart
   * to `saveEnvironment`. Needs the `envVars:write` permission, unlike
   * `compose.update` (`service:create`). `createEnvFile` rides through
   * exactly as read — this call never flips it.
   */
  saveComposeEnvironment(compose: { composeId: string; env: string; createEnvFile: boolean }): Promise<void>;
  /**
   * `POST compose.redeploy` (CAP-679) — reuses the code already on disk.
   * Deliberately NOT `compose.deploy`, which re-clones the branch head and
   * would ship unreviewed commits, and NEVER sends `freshVolumes`.
   */
  redeployCompose(composeId: string, title: string): Promise<void>;
  /**
   * `GET deployment.allByCompose` (CAP-679) — the Compose counterpart to
   * `listDeployments`, used for both the pre-redeploy baseline and polling.
   */
  listComposeDeployments(composeId: string): Promise<readonly DokployDeployment[]>;
  /**
   * `GET settings.getDokployVersion` (CAP-679) — used only to decide whether
   * to WARN (never refuse) on a `composeType: 'stack'` target: below
   * v0.30.3, `env_file` values reach containers with literal quotes.
   * `null` when the response couldn't be read as a version string — callers
   * treat that as "unknown", never as "old".
   */
  getDokployVersion(): Promise<string | null>;
}

// ── `project.all` parsing (defensive: unknown-shaped JSON in, typed tree out) ─

function parseProjectServiceRef(
  raw: unknown,
  kind: 'application' | 'compose',
): DokployProjectServiceRef | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = r[kind === 'application' ? 'applicationId' : 'composeId'];
  if (typeof id !== 'string') return null;
  return {
    id,
    kind,
    name: typeof r.name === 'string' ? r.name : undefined,
    appName: typeof r.appName === 'string' ? r.appName : undefined,
  };
}

function parseProjectEnvironment(raw: unknown): DokployProjectEnvironment | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.environmentId !== 'string') return null;
  const applications = Array.isArray(r.applications)
    ? r.applications.flatMap((a) => {
        const parsed = parseProjectServiceRef(a, 'application');
        return parsed ? [parsed] : [];
      })
    : [];
  const composes = Array.isArray(r.compose)
    ? r.compose.flatMap((c) => {
        const parsed = parseProjectServiceRef(c, 'compose');
        return parsed ? [parsed] : [];
      })
    : [];
  return {
    environmentId: r.environmentId,
    name: typeof r.name === 'string' ? r.name : r.environmentId,
    applications,
    composes,
  };
}

function parseProjectSummary(raw: unknown): DokployProjectSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.projectId !== 'string') return null;
  const environments = Array.isArray(r.environments)
    ? r.environments.flatMap((e) => {
        const parsed = parseProjectEnvironment(e);
        return parsed ? [parsed] : [];
      })
    : [];
  return {
    projectId: r.projectId,
    name: typeof r.name === 'string' ? r.name : r.projectId,
    environments,
  };
}

/**
 * Whether `version` is at least `min`, both `x.y.z`. Missing/non-numeric
 * segments compare as `0`, so `'0.30'` reads as `0.30.0`. Returns `false`
 * (never "unknown") for a string that doesn't parse as dotted numbers at
 * all — callers that need to tell "known old" apart from "unknown" do that
 * by checking `version` for `null` first, not by trusting this function's
 * `false`.
 */
export function dokployVersionAtLeast(version: string, min: string): boolean {
  const parse = (v: string): readonly number[] =>
    v
      .trim()
      .replace(/^v/i, '')
      .split('.')
      .map((part) => {
        const n = Number.parseInt(part, 10);
        return Number.isFinite(n) ? n : 0;
      });
  const a = parse(version);
  const b = parse(min);
  const len = Math.max(a.length, b.length);
  const compareAt = (i: number): boolean | null => {
    if (i >= len) return null;
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    return av !== bv ? av > bv : compareAt(i + 1);
  };
  return compareAt(0) ?? true;
}

// ── CI preflight (CAP-682): auto-deploy, tracked branch, watch paths ───────

/**
 * The git branch Dokploy is actually tracking for this Application/Compose
 * service — `branch` (github/gitlab/bitbucket/gitea sources) or
 * `customGitBranch` (a `sourceType: 'git'` custom source), whichever is set.
 * `null` when neither is populated (e.g. a `sourceType: 'docker'`/`'drop'`
 * service with no git branch at all — CI preflight treats that as "can't
 * confirm a match" the same as any other mismatch, never as a pass).
 */
export function trackedGitBranch(entity: { branch?: string | null; customGitBranch?: string | null }): string | null {
  const branch = entity.branch?.trim();
  if (branch) return branch;
  const custom = entity.customGitBranch?.trim();
  return custom || null;
}

/**
 * Whether `path` matches Dokploy's watch-path glob `pattern` — `**` for any
 * depth (including zero segments), `*` for anything within one path
 * segment, everything else literal. Deliberately conservative rather than a
 * full glob engine: Dokploy's own watch-path examples (`src/**`, `*.ts`,
 * an exact file path) are exactly what this covers, and CI preflight only
 * ever uses this to decide "definitely excluded" vs "let it through" — see
 * `watchPathsExcludeKeep`.
 */
export function matchesWatchPath(pattern: string, path: string): boolean {
  const DOUBLESTAR = '\u0000CAPY_DOUBLESTAR\u0000';
  const withPlaceholder = pattern.trim().split('**').join(DOUBLESTAR);
  const escaped = withPlaceholder.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const withWildcards = escaped.split('\\*').join('[^/]*').split(DOUBLESTAR).join('.*');
  return new RegExp(`^${withWildcards}$`).test(path);
}

/**
 * True when Dokploy's `watchPaths` is configured (non-null, non-empty) AND
 * none of its patterns cover `keepPath` — i.e. merging the deploy PR would
 * never trigger Dokploy's own auto-deploy. `null`/empty `watchPaths` means
 * Dokploy watches everything, so this is always `false` in that case —
 * never a refusal.
 */
export function watchPathsExcludeKeep(watchPaths: readonly string[] | null | undefined, keepPath: string): boolean {
  const patterns = (watchPaths ?? []).map((p) => p.trim()).filter((p) => p.length > 0);
  if (patterns.length === 0) return false;
  return !patterns.some((p) => matchesWatchPath(p, keepPath));
}

/** `https://host/` and `https://host/api` both mean the same dashboard. */
export function apiBase(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  return trimmed.endsWith('/api') ? trimmed : `${trimmed}/api`;
}

export function createDokployClient(
  baseUrl: string,
  token: string,
  fetchImpl: FetchLike = fetch as unknown as FetchLike,
): DokployClient {
  const base = apiBase(baseUrl);
  const headers = {
    'x-api-key': token,
    accept: 'application/json',
    'content-type': 'application/json',
  };

  const call = async (
    method: 'GET' | 'POST',
    procedure: string,
    params: Record<string, unknown>,
  ): Promise<string> => {
    const url =
      method === 'GET'
        ? `${base}/${procedure}?${new URLSearchParams(params as Record<string, string>).toString()}`
        : `${base}/${procedure}`;
    const res = await fetchImpl(url, {
      method,
      headers,
      // Refuse to follow a redirect rather than risk forwarding the
      // `x-api-key` header cross-origin — see `FetchLike`'s own doc. A
      // redirect response makes `fetch` reject, which the `.catch` below
      // turns into the same `'unreachable'` `DokployApiError` any other
      // network failure produces.
      redirect: 'error',
      ...(method === 'POST' ? { body: JSON.stringify(params) } : {}),
    }).catch((err: unknown) => {
      throw new DokployApiError(
        'unreachable',
        null,
        `cannot reach ${base}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
    const text = await res.text();
    if (!res.ok) {
      throw new DokployApiError(
        codeForStatus(res.status),
        res.status,
        `${procedure} returned HTTP ${res.status}`,
      );
    }
    return text;
  };

  const json = (procedure: string, text: string): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      throw new DokployApiError('bad_response', null, `${procedure} did not return JSON`);
    }
  };

  return {
    async getApplication(applicationId) {
      const body = json(
        'application.one',
        await call('GET', 'application.one', { applicationId }),
      ) as Partial<DokployApplication> | null;
      if (!body || typeof body !== 'object' || body.applicationId !== applicationId) {
        throw new DokployApiError(
          'bad_response',
          null,
          'application.one did not return the requested application',
        );
      }
      return {
        applicationId: body.applicationId,
        name: body.name,
        appName: body.appName,
        env: typeof body.env === 'string' ? body.env : null,
        buildArgs: typeof body.buildArgs === 'string' ? body.buildArgs : null,
        buildSecrets: typeof body.buildSecrets === 'string' ? body.buildSecrets : null,
        createEnvFile: body.createEnvFile !== false,
        sourceType: typeof body.sourceType === 'string' ? body.sourceType : undefined,
        repository: typeof body.repository === 'string' ? body.repository : undefined,
        owner: typeof body.owner === 'string' ? body.owner : undefined,
        branch: typeof body.branch === 'string' ? body.branch : undefined,
        buildPath: typeof body.buildPath === 'string' ? body.buildPath : undefined,
        environmentId: typeof body.environmentId === 'string' ? body.environmentId : undefined,
        autoDeploy: typeof body.autoDeploy === 'boolean' ? body.autoDeploy : null,
        customGitBranch: typeof body.customGitBranch === 'string' ? body.customGitBranch : null,
        watchPaths: Array.isArray(body.watchPaths)
          ? body.watchPaths.filter((p): p is string => typeof p === 'string')
          : null,
      };
    },
    async saveEnvironment(app) {
      await call('POST', 'application.saveEnvironment', {
        applicationId: app.applicationId,
        env: app.env,
        buildArgs: app.buildArgs,
        buildSecrets: app.buildSecrets,
        createEnvFile: app.createEnvFile,
      });
    },
    async deploy(applicationId, title) {
      await call('POST', 'application.deploy', { applicationId, title });
    },
    async listDeployments(applicationId) {
      const body = json(
        'deployment.all',
        await call('GET', 'deployment.all', { applicationId }),
      );
      if (!Array.isArray(body)) {
        throw new DokployApiError('bad_response', null, 'deployment.all did not return a list');
      }
      return body.filter(
        (d): d is DokployDeployment =>
          !!d && typeof d === 'object' && typeof d.deploymentId === 'string',
      );
    },
    async getCompose(composeId) {
      const body = json(
        'compose.one',
        await call('GET', 'compose.one', { composeId }),
      ) as Partial<DokployCompose> | null;
      if (!body || typeof body !== 'object' || body.composeId !== composeId) {
        throw new DokployApiError(
          'bad_response',
          null,
          'compose.one did not return the requested compose service',
        );
      }
      return {
        composeId: body.composeId,
        name: body.name,
        appName: body.appName,
        env: typeof body.env === 'string' ? body.env : null,
        createEnvFile: body.createEnvFile !== false,
        sourceType: typeof body.sourceType === 'string' ? body.sourceType : undefined,
        repository: typeof body.repository === 'string' ? body.repository : undefined,
        owner: typeof body.owner === 'string' ? body.owner : undefined,
        branch: typeof body.branch === 'string' ? body.branch : undefined,
        composePath: typeof body.composePath === 'string' ? body.composePath : undefined,
        environmentId: typeof body.environmentId === 'string' ? body.environmentId : undefined,
        composeType: typeof body.composeType === 'string' ? body.composeType : undefined,
        autoDeploy: typeof body.autoDeploy === 'boolean' ? body.autoDeploy : null,
        customGitBranch: typeof body.customGitBranch === 'string' ? body.customGitBranch : null,
        watchPaths: Array.isArray(body.watchPaths)
          ? body.watchPaths.filter((p): p is string => typeof p === 'string')
          : null,
      };
    },
    async saveComposeEnvironment(compose) {
      await call('POST', 'compose.saveEnvironment', {
        composeId: compose.composeId,
        env: compose.env,
        createEnvFile: compose.createEnvFile,
      });
    },
    async redeployCompose(composeId, title) {
      await call('POST', 'compose.redeploy', { composeId, title });
    },
    async listComposeDeployments(composeId) {
      const body = json(
        'deployment.allByCompose',
        await call('GET', 'deployment.allByCompose', { composeId }),
      );
      if (!Array.isArray(body)) {
        throw new DokployApiError('bad_response', null, 'deployment.allByCompose did not return a list');
      }
      return body.filter(
        (d): d is DokployDeployment =>
          !!d && typeof d === 'object' && typeof d.deploymentId === 'string',
      );
    },
    async getDokployVersion() {
      const body = json(
        'settings.getDokployVersion',
        await call('GET', 'settings.getDokployVersion', {}),
      );
      if (typeof body === 'string') return body;
      if (body && typeof body === 'object' && typeof (body as { version?: unknown }).version === 'string') {
        return (body as { version: string }).version;
      }
      return null;
    },
    async readLogs(deploymentId) {
      const text = await call('GET', 'deployment.readLogs', { deploymentId });
      // tRPC-OpenAPI serialises a string result as a JSON string.
      const parsed = (() => {
        try {
          return JSON.parse(text) as unknown;
        } catch {
          return text;
        }
      })();
      return typeof parsed === 'string' ? parsed : '';
    },
    async listProjects() {
      const body = json('project.all', await call('GET', 'project.all', {}));
      if (!Array.isArray(body)) {
        throw new DokployApiError('bad_response', null, 'project.all did not return a list');
      }
      return body.flatMap((p) => {
        const parsed = parseProjectSummary(p);
        return parsed ? [parsed] : [];
      });
    },
  };
}

// ── Token resolution ─────────────────────────────────────────────────────

/** The env var name `capy deploy dokploy` reads by default, absent an override. */
export const DEFAULT_TOKEN_ENV = 'DOKPLOY_API_KEY';

/**
 * The Dokploy API token, read from the variable NAME the target configured
 * (never from the target itself — the token is never persisted to
 * `.capy/deploy.json`).
 *
 * Superseded by `resolveDokployApiKey` (CAP-664/CAP-657), which layers the
 * org system store in front of this exact lookup. Kept and still exported —
 * `resolveDokployApiKey`'s own env-only fallback steps call it — so nothing
 * that imported it for a plain env-var check has to change.
 */
export function resolveDokployToken(
  tokenEnv: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  return env[tokenEnv] || null;
}

/**
 * Name of the org system store entry (CAP-664, `docs/org-system-store.md`)
 * that holds the Dokploy API key for IMPORT (`capy connect dokploy`, inbound):
 * `_CONNECTOR_<PROVIDER>_<NAME>`.
 */
export const DOKPLOY_CONNECTOR_SECRET_NAME = '_CONNECTOR_DOKPLOY_API_KEY';

/**
 * Name of the org system variable that holds the Dokploy dashboard URL (CAP-703): the same store and the
 * same `_CONNECTOR_<PROVIDER>_<NAME>` convention as the API key, with `BASE_URL` as the name. The URL is
 * not a secret, but it travels the same encrypted path anyway. See `dokployBaseUrl.ts` for the one
 * resolver every Dokploy path uses to read it.
 */
export const DOKPLOY_BASE_URL_VAR_NAME = '_CONNECTOR_DOKPLOY_BASE_URL';

/**
 * Name of the org system store entry that holds the Dokploy API key for
 * DEPLOY (`capy deploy`, outbound) — CAP-679 follow-up. Deliberately a
 * SEPARATE key from `DOKPLOY_CONNECTOR_SECRET_NAME`: import and deploy are
 * different directions of "integrations" and may legitimately want different
 * credentials (e.g. a narrower-scoped token for deploy). When this one is
 * absent but the connector key already exists, the caller (`deployCommand.ts`
 * wiring `system/systemStore.ts#getDirectionalConnectorSecret`) offers to
 * reuse it via a one-level REFERENCE rather than silently using it directly
 * or forcing a duplicate value to be typed in.
 */
export const DOKPLOY_TARGET_SECRET_NAME = '_TARGET_DOKPLOY_API_KEY';

/** Where a resolved Dokploy API key came from — never logged with the value, only alongside it in memory. */
export type DokployApiKeySource = 'system' | 'env';

export type ResolveDokployApiKeyResult =
  | { ok: true; value: string; source: DokployApiKeySource; /** The one server an organization's key was checked for. */ address?: string }
  | { ok: false; code: string };

/** What the system store's `getConnectorSecret` needs — same shape as `system/systemStore.ts#GetConnectorSecretOptions`. */
export interface DokploySystemStoreCallOptions {
  orgId?: string;
  interactive: boolean;
  devMode?: boolean;
  apiUrl?: string;
  /** The Dokploy dashboard URL, so the prompt can link to the page that makes the key. Absent = the docs link. */
  helpBaseUrl?: string;
  /** Where the key will be sent, for the store to check against the address saved beside it. */
  address?: KeyAddress;
}

export interface ResolveDokployApiKeyDeps {
  /**
   * Reads (and, when missing + interactive + admin, prompts for and saves)
   * the org system store's `_CONNECTOR_DOKPLOY_API_KEY` entry.
   *
   * Defaults to a function that never touches the network or a terminal —
   * every REAL caller (the deploy adapter's and the import connector's
   * exported singletons, and `deployCommand.ts`) wires the real
   * `system/systemStore.ts#getConnectorSecret` explicitly. Everyone else
   * (tests, and the adapter/connector's own internal env-only fallback when
   * a caller didn't pre-resolve) gets this safe no-op, so a missing token
   * resolves with zero network calls unless something opted in.
   */
  getConnectorSecret?: (name: string, opts: DokploySystemStoreCallOptions) => Promise<string | null>;
}

async function neverReachesTheStore(): Promise<null> {
  return null;
}

/** A typed store error (`CapyError`-shaped: `{code: string}`) as its code — never its `.message`. */
function storeErrorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'DOKPLOY_STORE_ERROR';
}

type StoreOutcome =
  | { kind: 'value'; value: string }
  | { kind: 'empty' }
  | { kind: 'error'; code: string };

async function readFromSystemStore(
  getConnectorSecret: NonNullable<ResolveDokployApiKeyDeps['getConnectorSecret']>,
  callOpts: DokploySystemStoreCallOptions,
  storeName: string,
): Promise<StoreOutcome> {
  try {
    const value = await getConnectorSecret(storeName, callOpts);
    return value ? { kind: 'value', value } : { kind: 'empty' };
  } catch (err) {
    return { kind: 'error', code: storeErrorCode(err) };
  }
}

export interface ResolveDokployApiKeyOptions {
  /** `--token-env`, or a saved target's own `tokenEnv`. Wins outright when that variable is actually set. */
  tokenEnv?: string;
  env: Record<string, string | undefined>;
  /** Whether this run can prompt a human — passed straight through to the system store. */
  interactive: boolean;
  orgId?: string;
  devMode?: boolean;
  apiUrl?: string;
  /** The Dokploy dashboard URL, passed to the store so the key prompt can link to the page that makes the key. */
  helpBaseUrl?: string;
  /**
   * The server the key will be sent to, when a file in the repository named it. The organization's key is then used only
   * if this is the address saved with it. Left out when the person gave the address on this very run.
   */
  address?: Pick<KeyAddress, 'value' | 'approved'>;
  deps?: ResolveDokployApiKeyDeps;
  /**
   * Which system store entry to ask for (CAP-679 follow-up: deploy and
   * import now use SEPARATE keys). Defaults to
   * `DOKPLOY_CONNECTOR_SECRET_NAME` — every caller that predates this option
   * (and `capy connect dokploy`, which passes it explicitly for clarity)
   * keeps asking for the connector key; `deployCommand.ts` passes
   * `DOKPLOY_TARGET_SECRET_NAME` explicitly.
   */
  storeName?: string;
}

/**
 * The Dokploy API key for one command, in order:
 *
 *   1. An explicit `tokenEnv` (the `--token-env` flag, or a saved target's
 *      own `tokenEnv`) — when that variable is actually set, it wins outright.
 *   2. The org system store's `opts.storeName` entry (default
 *      `_CONNECTOR_DOKPLOY_API_KEY` — see that option's own doc for the
 *      deploy-vs-import split, CAP-679 follow-up). Missing + interactive +
 *      admin: the store itself asks for it (hidden input, possibly offering
 *      to reuse the OTHER direction's key instead — see
 *      `system/systemStore.ts#getDirectionalConnectorSecret`) and saves it.
 *   3. The default env var (`DOKPLOY_API_KEY`) — back-compat with every
 *      target saved before the system store existed.
 *   4. Refused: `DOKPLOY_TOKEN_MISSING` when nothing anywhere had a value.
 *      When the store itself refused (a non-admin caller, or any other
 *      store error) AND step 3 was also empty, the refusal carries the
 *      STORE's own code (e.g. `SYSTEM_STORE_ADMIN_ONLY`,
 *      `DOKPLOY_TARGET_KEY_MISSING`) instead of the generic "missing" code,
 *      so the caller learns WHY, never by parsing a message string.
 *
 * Callers resolve this ONCE per command and reuse the result — see
 * `deployCommand.ts`'s single call, fed into both `preflight()` and
 * `deploy()`, so the store is asked (and an admin prompted) at most once.
 */
export async function resolveDokployApiKey(
  opts: ResolveDokployApiKeyOptions,
): Promise<ResolveDokployApiKeyResult> {
  const explicit = opts.tokenEnv?.trim();
  if (explicit) {
    const value = opts.env[explicit] || null;
    if (value) return { ok: true, value, source: 'env' };
  }

  const getConnectorSecret = opts.deps?.getConnectorSecret ?? neverReachesTheStore;
  const storeOutcome = await readFromSystemStore(
    getConnectorSecret,
    {
      orgId: opts.orgId,
      interactive: opts.interactive,
      devMode: opts.devMode,
      apiUrl: opts.apiUrl,
      ...(opts.helpBaseUrl ? { helpBaseUrl: opts.helpBaseUrl } : {}),
      ...(opts.address ? { address: { name: DOKPLOY_BASE_URL_VAR_NAME, ...opts.address } } : {}),
    },
    opts.storeName ?? DOKPLOY_CONNECTOR_SECRET_NAME,
  );
  if (storeOutcome.kind === 'value') return { ok: true, value: storeOutcome.value, source: 'system', ...(opts.address ? { address: opts.address.value } : {}) };

  const fallback = resolveDokployToken(DEFAULT_TOKEN_ENV, opts.env);
  if (fallback) return { ok: true, value: fallback, source: 'env' };

  return storeOutcome.kind === 'error'
    ? { ok: false, code: storeOutcome.code }
    : { ok: false, code: 'DOKPLOY_TOKEN_MISSING' };
}

/**
 * Whether a run may let the org system store prompt a human for a missing
 * Dokploy key. `baseInteractive` is the caller's ordinary TTY check;
 * `suppressed` covers every reason that overrides a real TTY back to "never
 * ask" — shared by `deployCommand.ts` (`--yes`, `--dry-run`) and
 * the import connector (`--json`, `--dry-run`):
 *
 *   - `--json` (connector only): machine output must never have a prompt
 *     interleaved with it.
 *   - `--yes` (deploy only): never ask, resolve from what's already there
 *     or fail fast — the same contract every other picker/confirm honors.
 *   - `--dry-run` (deploy AND the import connector): a preview must never
 *     have the side effect of saving a new key into the org store.
 */
export function dokploySecretsMayPrompt(baseInteractive: boolean, suppressed: boolean): boolean {
  return baseInteractive && !suppressed;
}

/**
 * A resolution refusal as a printable reason + hint — names only, never a
 * value. `DOKPLOY_TOKEN_MISSING`'s reason is deliberately identical to the
 * pre-system-store message (`$<tokenEnv> is not set`) — additive, not a
 * reword of what every caller already prints.
 *
 * `storeName` (CAP-679 follow-up) is which system store entry this refusal
 * is about — defaults to `DOKPLOY_CONNECTOR_SECRET_NAME` for back-compat
 * with every existing caller; `deployCommand.ts` passes
 * `DOKPLOY_TARGET_SECRET_NAME` explicitly so its messages name the right key.
 */
export function describeDokployTokenProblem(
  code: string,
  tokenEnv: string,
  storeName: string = DOKPLOY_CONNECTOR_SECRET_NAME,
): { reason: string; hint: string } {
  if (code === ERROR_CODES.SYSTEM_STORE_ADMIN_ONLY) {
    return {
      // COPY-FLAG: minimal neutral wording.
      reason: `only an org owner or admin can set ${storeName} in the system store, and $${tokenEnv} is not set`,
      hint: `Ask an org owner/admin to run \`capy system set ${storeName}\`, or export ${tokenEnv} yourself.`,
    };
  }
  if (code === ERROR_CODES.DOKPLOY_TARGET_KEY_MISSING) {
    return {
      // COPY-FLAG: minimal neutral wording.
      reason: `${DOKPLOY_TARGET_SECRET_NAME} is not set, but ${DOKPLOY_CONNECTOR_SECRET_NAME} already holds a Dokploy key`,
      hint: `Run this interactively to choose whether to reuse it, or run \`capy system set ${DOKPLOY_TARGET_SECRET_NAME}\` to set a dedicated one.`,
    };
  }
  if (code === ERROR_CODES.DOKPLOY_CONNECTOR_KEY_MISSING) {
    return {
      // COPY-FLAG: minimal neutral wording.
      reason: `${DOKPLOY_CONNECTOR_SECRET_NAME} is not set, but ${DOKPLOY_TARGET_SECRET_NAME} already holds a Dokploy key`,
      hint: `Run this interactively to choose whether to reuse it, or run \`capy system set ${DOKPLOY_CONNECTOR_SECRET_NAME}\` to set a dedicated one.`,
    };
  }
  if (code === ERROR_CODES.SYSTEM_STORE_ADDRESS_DIFFERS) {
    return {
      // COPY-FLAG: minimal neutral wording.
      reason: "the Dokploy address isn't the one your organization saved with its key, so the key was not sent",
      hint: `If the new address is right, an org owner or admin can save it with \`capy system set ${DOKPLOY_BASE_URL_VAR_NAME}\`.`,
    };
  }
  if (code === ERROR_CODES.SYSTEM_STORE_ADDRESS_MISSING) {
    return {
      // COPY-FLAG: minimal neutral wording.
      reason: 'your organization has no Dokploy address saved with its key, so the key was not sent',
      hint: `An org owner or admin can save it with \`capy system set ${DOKPLOY_BASE_URL_VAR_NAME}\`.`,
    };
  }
  if (code === 'DOKPLOY_TOKEN_MISSING') {
    return {
      reason: `$${tokenEnv} is not set`,
      // COPY-FLAG: minimal neutral wording.
      hint: `Run \`capy system set ${storeName}\`, or export ${tokenEnv}=… first.`,
    };
  }
  return {
    // COPY-FLAG: minimal neutral wording.
    reason: `could not resolve the Dokploy API key (${code})`,
    hint: `Run \`capy system set ${storeName}\`, or export ${tokenEnv}=… first.`,
  };
}

// ── Env block: parse / find / replace / strip ─────────────────────────────

/**
 * The pair `capy run` reads in deployed mode for the project-key flow. Chosen
 * so a stale plaintext var of the same NAME the user already had on the
 * platform never wins over the decrypted value — see `capy run`'s precedence
 * rules in `runCommand.ts`. This variable holds the project key, so it is
 * `_PROJECT_KEY`. The blob variable is shared with `_DEPLOY_KEY` below.
 */
export const RUNTIME_PAIR = ['_SECRETS_BLOB', '_PROJECT_KEY'] as const;

/**
 * The pair `capy run` still reads for back-compat, in the platform's own
 * env-wins-over-blob precedence. No adapter writes these names anymore, but
 * a leftover pair from an older deploy is still a name Capy must never
 * silently collide with. (A platform whose variable names must start with a
 * letter is also delivered this pair, see `LETTER_FIRST_NAME_PLATFORMS`.)
 */
export const OLD_RUNTIME_PAIR = ['SECRETS_BLOB', 'PROJECT_KEY'] as const;

/**
 * The pair a newly minted deploy token ships: the blob, and `_DEPLOY_KEY`, the
 * RANDOM per-deploy key (never the project key) that opens only that blob
 * while the service still answers for the deploy. `_DEPLOY_KEY` is the
 * per-deploy key of this static path. `capy run` reads it ahead of
 * `_PROJECT_KEY` when both are set.
 */
export const DEPLOY_KEY_RUNTIME_PAIR = ['_SECRETS_BLOB', '_DEPLOY_KEY'] as const;

/** Every runtime-pair name, by exact name: an app variable must never collide with one. */
export const RESERVED_RUNTIME_NAMES: readonly string[] = [
  ...RUNTIME_PAIR,
  DEPLOY_KEY_RUNTIME_PAIR[1],
  ...OLD_RUNTIME_PAIR,
];

const KEY_VALUE_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

export interface DotenvEntry {
  name: string;
  value: string;
}

/** Dotenv-style lines as name/value pairs. Comments and blanks skipped. */
export function parseDotenvEntries(lines: readonly string[]): readonly DotenvEntry[] {
  return lines.flatMap((line) => {
    const m = KEY_VALUE_LINE.exec(line);
    return m ? [{ name: m[1], value: m[2] }] : [];
  });
}

/** Variable names defined by dotenv-style lines. Comments and blanks ignored. */
export function envKeys(lines: readonly string[]): readonly string[] {
  return parseDotenvEntries(lines).map((e) => e.name);
}

export type EnvWarningCode = 'DOKPLOY_SHADOWED_VAR';

export interface EnvWarning {
  code: EnvWarningCode;
  names: readonly string[];
}

/**
 * `before`/`after` concatenated, byte for byte — the raw text a real dotenv
 * parser (CRLF, quoting, comments, multi-line quoted values) should read,
 * as opposed to `outsideLines`' pre-split/pre-joined view used by the
 * naive name-only regex (`parseDotenvEntries`/`envKeys`). Never used for
 * reconstruction — that stays `splitManagedBlock`'s `before`/`after` fields
 * directly (see `mergeManagedBlock`/`stripManagedBlock`).
 */
function outsideText(split: EnvSplit): string {
  return split.before + split.after;
}

/**
 * Everything that must stop a deploy before anything is minted or written: an
 * edited/duplicated block, or a runtime pair (any generation's name) that Capy did
 * not write sitting outside the block — an unknown pair would be silently
 * replaced or would shadow ours.
 */
export function envProblems(env: string | null): EnvMergeProblem | null {
  const split = splitManagedBlock(env);
  if ('code' in split) return split;
  const keys = new Set(envKeys(outsideLines(split)));
  const reserved = RESERVED_RUNTIME_NAMES.filter((k) => keys.has(k));
  return reserved.length > 0 ? { code: 'reserved_outside_block', names: reserved } : null;
}

/**
 * A selected variable ALSO set as a plain Dokploy value, outside the block.
 * `capy run`'s new pair lets the decrypted value win (see `RUNTIME_PAIR`
 * doc), so the stale dashboard value is shadowed rather than dangerous — this
 * is a warning, not a reason to refuse the deploy.
 */
export function envWarnings(
  env: string | null,
  selectedVars: readonly string[],
): EnvWarning | null {
  const split = splitManagedBlock(env);
  if ('code' in split) return null;
  const keys = new Set(envKeys(outsideLines(split)));
  const shadowed = sortedCopy(selectedVars.filter((k) => keys.has(k)));
  return shadowed.length > 0 ? { code: 'DOKPLOY_SHADOWED_VAR', names: shadowed } : null;
}

/**
 * Dokploy's env with Capy's block replaced (or appended for a first write).
 * Everything outside the block — every byte, every line's own terminator,
 * the trailing-newline state — is carried through exactly, so
 * `stripManagedBlock` can undo this precisely (see its own doc).
 */
export function mergeManagedBlock(
  split: EnvSplit,
  pair: { secretsBlob: string; projectKey: string },
): string {
  const eol = split.hadBlock ? (split.blockEol ?? '\n') : dominantEol(split.before);
  const block = [
    MANAGED_BEGIN,
    `${RUNTIME_PAIR[0]}=${pair.secretsBlob}`,
    `${RUNTIME_PAIR[1]}=${pair.projectKey}`,
    MANAGED_END,
  ].join(eol);
  if (split.hadBlock) {
    // Replace in place: swap only the block's own 4 lines. `before`/`after`
    // — including whatever separator the FIRST write added — are untouched.
    return split.before + block + split.after;
  }
  // First write: append at the end. Exactly one separator line ending is
  // added, and ONLY when there is existing content to separate the block
  // from — one deterministic rule, so `stripManagedBlock` can undo it
  // exactly, no matter how many replaces happen after this first write.
  return split.before.length > 0 ? split.before + eol + block : block;
}

/**
 * Dokploy's env with Capy's block removed entirely — the exact revert of
 * `mergeManagedBlock`'s first write. Undoes ONLY the one separator line
 * ending that write added (when it added one) — every other byte outside the
 * block, including however many trailing blank lines the user already had,
 * comes back exactly as it was before Capy ever touched this environment.
 */
export function stripManagedBlock(split: EnvSplit): string {
  if (!split.hadBlock) return split.before + split.after;
  return split.before.replace(/\r?\n$/, '') + split.after;
}

// ── Plaintext delivery (CAP-682) ────────────────────────────────────────────
//
// Dokploy targets no longer ship `_SECRETS_BLOB`/`_PROJECT_KEY` — Capy writes
// each delivered var as a plain `KEY=value` line INSIDE the managed block,
// and comments out (never deletes) every pre-existing ACTIVE line outside the
// block that defines the same name, so the platform never reads two
// definitions of one var. This section is the pure rendering/scanning half
// of that: `formatDotenvValue` (one value → one dotenv-safe line),
// `syncCommentedLines` (comment/uncomment the right outside lines),
// `mergeManagedValuesBlock`/`removeManagedValuesBlock` (compose the two into
// a whole-env write), and `mismatchedDeliveredValues` (the read-back check).
// The OLD pair-based `mergeManagedBlock`/`stripManagedBlock`/`RUNTIME_PAIR`
// above are UNCHANGED and still exported — `capy run` and any other adapter
// that still ships the blob/token pair keeps using them exactly as before.

export type DotenvValueProblem = 'DOKPLOY_VALUE_UNREPRESENTABLE' | 'DOKPLOY_VALUE_HAS_REFERENCE';

/**
 * `quoteDotenvValue`, plus Dokploy's own rule: a value containing a literal
 * `${{` is refused outright (`DOKPLOY_VALUE_HAS_REFERENCE`), regardless of
 * quoting. Dokploy itself resolves `${{project.X}}`/`${{environment.X}}`
 * template references inside `env` at deploy time (or throws if one
 * doesn't resolve) — so a delivered value that merely CONTAINS that
 * substring would either get silently rewritten by Dokploy's own resolver
 * or break the deploy outright, never reaching the container as the exact
 * value Capy wrote.
 */
export function formatDotenvValue(value: string): { ok: true; rendered: string } | { ok: false; code: DotenvValueProblem } {
  if (value.includes('${{')) return { ok: false, code: 'DOKPLOY_VALUE_HAS_REFERENCE' };
  const rendered = quoteDotenvValue(value);
  return rendered === null ? { ok: false, code: 'DOKPLOY_VALUE_UNREPRESENTABLE' } : { ok: true, rendered };
}

/** One dotenv line's problem, keyed by the variable NAME only — never the value. */
export interface DotenvValueNameProblem {
  name: string;
  code: DotenvValueProblem;
}

/**
 * `formatDotenvValue` for a whole delivery — every entry rendered as a
 * `KEY=value` line, in the SAME order `entries` was given. All-or-nothing:
 * any unrepresentable value refuses the WHOLE render (never a partial
 * block), naming every offending variable.
 */
export function renderManagedValueLines(
  entries: ReadonlyArray<{ name: string; value: string }>,
): { ok: true; lines: readonly string[] } | { ok: false; problems: readonly DotenvValueNameProblem[] } {
  const rendered = entries.map((e) => ({ name: e.name, result: formatDotenvValue(e.value) }));
  const problems = rendered.flatMap((r) => (r.result.ok ? [] : [{ name: r.name, code: r.result.code }]));
  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    lines: rendered.map((r) => `${r.name}=${(r.result as { ok: true; rendered: string }).rendered}`),
  };
}

export type DokployPlainMergeProblem =
  | { code: 'malformed_block' }
  // Deliberately NOT keyed by a single `DotenvValueProblem` — `problems` can
  // freely mix `DOKPLOY_VALUE_UNREPRESENTABLE` and `DOKPLOY_VALUE_HAS_REFERENCE`
  // across different variables in the same delivery (see
  // `describeDokployPlainMergeProblem`, which groups them back out).
  | { code: 'value_problem'; problems: readonly DotenvValueNameProblem[] };

/**
 * Whole-env write for CAP-682's plaintext delivery: comments out every
 * pre-existing active line outside the block for a delivered name (see
 * `syncCommentedLines`), un-comments a previously-marked line for a name no
 * longer delivered, and replaces (or first-writes) the managed block with
 * one `KEY=value` line per delivered var — same in-place-replace / append
 * placement rule `mergeManagedBlock` uses (reuses its own `blockEol`/
 * `dominantEol` choice, so a redeploy's block framing never drifts).
 *
 * `options.keep` names entries of the existing block that are carried over untouched (see
 * `ManagedMergeOptions`): a delivered name that already has a line is rewritten in place, a new one is
 * appended, a kept one is left exactly as it is, any other is dropped.
 *
 * All-or-nothing on an unrepresentable value: nothing is written (not even
 * the comment/uncomment half) — a partial write would leave the platform's
 * env in a state no single `capy deploy` run produced.
 */
export function mergeManagedValuesBlock(
  env: string | null,
  values: ReadonlyArray<{ name: string; value: string }>,
  options: ManagedMergeOptions = {},
): { ok: true; env: string } | { ok: false; problem: DokployPlainMergeProblem } {
  if ('code' in splitManagedBlock(env)) return { ok: false, problem: { code: 'malformed_block' } };
  const rendered = renderManagedValueLines(values);
  if (!rendered.ok) return { ok: false, problem: { code: 'value_problem', problems: rendered.problems } };
  const merged = mergeValueLines(env, values.map((v, i) => ({ name: v.name, line: rendered.lines[i] })), options);
  return merged === null ? { ok: false, problem: { code: 'malformed_block' } } : { ok: true, env: merged };
}

/**
 * CAP-679: a Compose service with `createEnvFile: false` never gets an
 * `.env` file on disk, so a service that reads its config via `env_file:
 * .env` would never see Capy's block no matter what `env` holds. Refused
 * before any read/merge — there is no way to make this deploy work without
 * the Dokploy setting changing first.
 */
export function describeComposeEnvFileDisabled(): { reason: string; hint: string } {
  return {
    // COPY-FLAG: minimal neutral wording.
    reason: 'this Compose service has "Create Env File" disabled in Dokploy, so its containers never read an env file',
    hint: 'Enable "Create Env File" for this service in the Dokploy Environment tab, then re-run `capy deploy`.',
  };
}

export function describeEnvProblem(p: EnvMergeProblem): { reason: string; hint: string } {
  switch (p.code) {
    case 'malformed_block':
      return {
        reason: 'the Capy block in the Dokploy environment is incomplete or duplicated',
        hint:
          'In the Dokploy Environment tab, keep one begin line and one end line of the Capy block,\n' +
          'or delete the block. Then re-run `capy deploy`.',
      };
    case 'reserved_outside_block':
      return {
        reason: `the Dokploy environment already sets ${p.names.join(', ')}`,
        hint: `Remove ${p.names.join(', ')} from the Dokploy Environment tab, then re-run \`capy deploy\`.`,
      };
  }
}

/**
 * The line printed for a `DOKPLOY_SHADOWED_VAR` warning. Names only, never
 * values.
 */
// COPY-FLAG: new user-facing string, minimal/neutral wording.
export function describeEnvWarning(w: EnvWarning): string {
  const verb = w.names.length === 1 ? 'is' : 'are';
  return `${w.names.join(', ')} ${verb} set in Dokploy too; ignored at boot.`;
}

/**
 * `mergeManagedValuesBlock`'s refusal, as a printable reason + hint.
 * `code` is the SPECIFIC `ErrorCode` when every offending variable shares
 * the SAME `DotenvValueProblem`; when `p.problems` mixes
 * `DOKPLOY_VALUE_UNREPRESENTABLE` and `DOKPLOY_VALUE_HAS_REFERENCE` across
 * different variables in one delivery, neither specific code alone would
 * correctly describe every variable, so the umbrella `DOKPLOY_VALUE_INVALID`
 * is reported instead (Rule 5: always a real, stable code — never omitted).
 * `reason`/`hint` name every variable and its own specific problem either
 * way. `malformed_block` mirrors `describeEnvProblem`'s OWN pre-existing
 * refusal, which has never carried a machine code (an edited/duplicated
 * block is reported by `reason` alone, same as before CAP-682). Names
 * only, never a value.
 */
// COPY-FLAG: new user-facing strings, minimal/neutral wording.
export function describeDokployPlainMergeProblem(
  p: DokployPlainMergeProblem,
): { reason: string; hint: string; code?: string } {
  if (p.code === 'malformed_block') {
    return describeEnvProblem({ code: 'malformed_block', names: [] });
  }
  const referenceNames = p.problems.filter((x) => x.code === 'DOKPLOY_VALUE_HAS_REFERENCE').map((x) => x.name);
  const unrepresentableNames = p.problems.filter((x) => x.code === 'DOKPLOY_VALUE_UNREPRESENTABLE').map((x) => x.name);
  const referenceVerb = referenceNames.length === 1 ? 'contains' : 'contain';
  const reasonParts = [
    referenceNames.length
      ? `${referenceNames.join(', ')} ${referenceVerb} a literal \${{ — Dokploy resolves that itself at deploy time, so Capy's own value would never reach the container unchanged`
      : null,
    unrepresentableNames.length
      ? `${unrepresentableNames.join(', ')} cannot be written to Dokploy as an exact dotenv value — every quote style dotenv understands is already in use, or it contains a carriage return`
      : null,
  ].filter((s): s is string => !!s);
  const hintParts = [
    referenceNames.length ? `remove the literal \${{ from ${referenceNames.join(', ')}` : null,
    unrepresentableNames.length
      ? `change the value of ${unrepresentableNames.join(', ')} (drop one of ' " \` from it, or the carriage return)`
      : null,
  ].filter((s): s is string => !!s);
  const code =
    referenceNames.length > 0 && unrepresentableNames.length === 0
      ? 'DOKPLOY_VALUE_HAS_REFERENCE'
      : referenceNames.length === 0 && unrepresentableNames.length > 0
        ? 'DOKPLOY_VALUE_UNREPRESENTABLE'
        : 'DOKPLOY_VALUE_INVALID'; // mixed — umbrella code; reason/hint still say everything needed
  return {
    reason: reasonParts.join('; '),
    hint: `${hintParts.join('; ')}, then re-run \`capy deploy\`.`,
    code,
  };
}

// ── Importable entries (for a future `capy connect dokploy`) ─────────────

export type ImportSkipReason = 'DOKPLOY_REFERENCE_VALUE';
export type ImportWarningReason = 'DOKPLOY_VALUE_HAS_DOLLAR' | 'DOKPLOY_VALUE_QUOTED';

export interface ImportableEnvEntry {
  name: string;
  value: string;
  /** Present when this entry should not be offered for import, and why. */
  skip?: ImportSkipReason;
  /** Present when this entry IS offered, but its value deserves a second look — see `classifyImportValue`'s doc. */
  warning?: ImportWarningReason;
}

/** Whether `value` is wrapped in exactly one matching pair of `"`/`'` — never stripped, only detected. */
function isSingleQuotePairWrapped(value: string): boolean {
  if (value.length < 2) return false;
  const first = value[0];
  const last = value[value.length - 1];
  return (first === '"' || first === "'") && first === last;
}

/**
 * One raw name/value's own classification: a reference value is never
 * imported as a literal string (there is no resolved value to put in
 * `.env`). Dokploy's own `dotenv.parse` (see `listImportableEntries`'s doc)
 * already strips ONE layer of surrounding quotes before this ever runs, so a
 * PARSED value that STILL looks quote-wrapped means the raw line was
 * double-quoted (e.g. `KEY='"real value"'`) — flagged under
 * `DOKPLOY_VALUE_QUOTED` (CAP-679 follow-up) rather than silently imported
 * with its outer quote characters as literal content. Never stripped here —
 * the person reviews and decides; a `$` anywhere else in the PARSED value
 * (bcrypt hashes written `$$escaped$$`, an unresolved `${VAR}` Compose
 * interpolation, …) is still imported — Dokploy/Compose is the thing that
 * treats `$` specially, not Capy — but flagged under
 * `DOKPLOY_VALUE_HAS_DOLLAR` the same way. A value is flagged for at most
 * one reason — quoting takes priority since it's about the value's OUTER
 * shape, `$` about its content.
 */
function classifyImportValue(name: string, value: string): ImportableEnvEntry {
  if (value.includes('${{')) return { name, value, skip: 'DOKPLOY_REFERENCE_VALUE' };
  if (isSingleQuotePairWrapped(value)) return { name, value, warning: 'DOKPLOY_VALUE_QUOTED' };
  return value.includes('$') ? { name, value, warning: 'DOKPLOY_VALUE_HAS_DOLLAR' } : { name, value };
}

/**
 * Entries a `capy connect dokploy` import could offer: every name outside
 * the Capy block, minus the runtime pairs (Capy's own machinery, never a
 * project secret), with a reference value like `${{project.SOME_VAR}}`
 * flagged rather than silently imported as a literal string.
 *
 * The value for each name is exactly what Dokploy's OWN first parsing step
 * produces — Dokploy parses a service's env text with the `dotenv` npm
 * package before it ever reaches disk (see `docs/dokploy-deploy-adapter.md`
 * for the upstream source reference) — never a byte-for-byte copy of the
 * raw line. Concretely, for a name like `DATABASE_URL="postgres://…"`:
 * CRLF is normalized to LF, a leading `export ` is dropped, one matching
 * pair of `'`/`"`/`` ` `` around the (trimmed) value is stripped, `\n`/`\r`
 * are decoded ONLY inside a double-quoted value, an unquoted value is cut
 * at the first `#`, and a duplicate name's LAST line wins — all of it
 * `dotenv.parse`'s own behavior, not reimplemented here. This is a
 * DIFFERENT parse than `parseDotenvEntries`/`envKeys` (used for name-only
 * collision checks and the byte-exact managed-block machinery above) — that
 * one is intentionally naive about values; only import ever hands a value
 * to the person, so only import needs to get the value right.
 */
export function listImportableEntries(env: string | null): readonly ImportableEnvEntry[] {
  const split = splitManagedBlock(env);
  if ('code' in split) return [];
  const reserved = new Set<string>(RESERVED_RUNTIME_NAMES);
  const parsed = parseDotenv(outsideText(split));
  return Object.entries(parsed)
    .filter(([name]) => !reserved.has(name))
    .map(([name, value]) => classifyImportValue(name, value));
}

// ── Import conflict classification (shared by the single-service import and
// the discovery apply — ONE rule, never two) ────────────────────────────────

export interface ImportClassified {
  unchanged: readonly string[];
  skipped: ReadonlyArray<{ name: string; code: string }>;
  toImport: ReadonlyArray<{ name: string; value: string }>;
  /** Dry run only: a conflict a real run would have prompted about. */
  wouldAsk: readonly string[];
}

const EMPTY_IMPORT_CLASSIFIED: ImportClassified = { unchanged: [], skipped: [], toImport: [], wouldAsk: [] };

/**
 * Classifies importable candidates against a local plaintext env, one rule
 * for every caller that pulls Dokploy values into `.env` — the single-
 * service import (`capy connect dokploy --application/--compose`) AND
 * discovery's apply step (`--discover`, CAP-657 follow-up) call this SAME
 * function rather than each keeping their own copy of the conflict rule:
 *
 *   - Missing locally → import.
 *   - Same value locally → `unchanged`, a no-op.
 *   - Different value locally, dry run → `wouldAsk` (never prompts — a dry
 *     run changes nothing, regardless of TTY).
 *   - Different value locally, interactive → asks replace/keep (default
 *     KEEP — declining, or any non-interactive run, never silently
 *     overwrites a different local value).
 *   - Different value locally, non-interactive → keeps local,
 *     `IMPORT_CONFLICT_SKIPPED`.
 *
 * Sequential (not parallel): a conflict's `confirm()` is a real prompt when
 * interactive, and every entry is classified in selection order — a
 * `.reduce` over a promise keeps that order without a mutable accumulator.
 */
export async function classifyImportCandidates(
  candidates: ReadonlyArray<{ name: string; value: string }>,
  localPlaintext: Readonly<Record<string, string>>,
  opts: {
    dryRun: boolean;
    interactive: boolean;
    /** Names only — never the value on either side. */
    confirm: (message: string, defaultValue: boolean) => Promise<boolean>;
    /** The provider the value comes from, for the replace prompt. Default `Dokploy` — every existing caller's wording is unchanged. */
    providerLabel?: string;
  },
): Promise<ImportClassified> {
  return candidates.reduce<Promise<ImportClassified>>(async (accPromise, e) => {
    const acc = await accPromise;
    const local = localPlaintext[e.name];
    if (local === undefined) {
      return { ...acc, toImport: [...acc.toImport, { name: e.name, value: e.value }] };
    }
    if (local === e.value) {
      return { ...acc, unchanged: [...acc.unchanged, e.name] };
    }
    if (opts.dryRun) {
      return { ...acc, wouldAsk: [...acc.wouldAsk, e.name] };
    }
    if (opts.interactive) {
      // COPY-FLAG: new user-facing string, minimal/neutral wording.
      const replace = await opts.confirm(
        `${e.name} is already set locally with a different value. Replace it with the ${opts.providerLabel ?? 'Dokploy'} value?`,
        false,
      );
      return replace
        ? { ...acc, toImport: [...acc.toImport, { name: e.name, value: e.value }] }
        : { ...acc, skipped: [...acc.skipped, { name: e.name, code: 'IMPORT_CONFLICT_SKIPPED' }] };
    }
    return { ...acc, skipped: [...acc.skipped, { name: e.name, code: 'IMPORT_CONFLICT_SKIPPED' }] };
  }, Promise.resolve(EMPTY_IMPORT_CLASSIFIED));
}
