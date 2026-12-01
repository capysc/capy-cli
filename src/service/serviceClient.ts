import { join } from 'path';
import {
  DecryptResponse,
  ProjectInitResult,
  PushResult,
  ServiceToken,
  EnvVariable,
  KeepFile,
  Branch,
  CapyError,
  ERROR_CODES,
} from '../types/index';
import { createHash } from 'crypto';
import { Encryptor } from '../crypto/encryptor';
import { deriveResourceId } from '../crypto/resourceId';
import { debug } from '../ui/debug';
import type { RateInfo } from '../utils/pool';
import { readOrgKeyFileRaw } from '../config/globalConfig';
import { storedTransportId } from '../auth/pairing/filesystemCustodyFile';

const B = (s: string) => `\x1b[1m${s}\x1b[0m`;

/**
 * The codes this client is willing to mint from a response body's `code`.
 *
 * An allowlist rather than a passthrough: a server free to name any code it
 * likes could steer the CLI down a branch the CLI never reasoned about, and
 * `MEMBERSHIP_REVOKED` in particular gates a destructive local wipe. Anything
 * unrecognised falls through to SERVICE_ERROR, which is the safe default.
 */
const SERVER_CODES = new Set<string>([
  ERROR_CODES.PROJECT_NOT_FOUND,
  ERROR_CODES.BRANCH_NOT_FOUND,
  ERROR_CODES.SNAPSHOT_NOT_FOUND,
  ERROR_CODES.NO_SECRETS,
  ERROR_CODES.ORG_NOT_FOUND,
  ERROR_CODES.DEPLOY_TOKEN_NOT_FOUND,
  // `POST /orgs/:orgId/deploy` and `GET /deploy/instructions/:platform` with a `credential_generation` that is neither value: HTTP 400.
  ERROR_CODES.INVALID_CREDENTIAL_GENERATION,
  // CAP-684 basic pairing — device-pairings pickup refusals. INVALID_FORMAT
  // is real here too: pickup's own `sendError` 400 for a missing/empty
  // `device_code` (service/src/routes/devicePairings.ts) — without it in
  // this allowlist, that 400 would misclassify as the generic SERVICE_ERROR.
  ERROR_CODES.PAIRING_NOT_FOUND,
  ERROR_CODES.PAIRING_WRONG_USER,
  ERROR_CODES.PAIRING_NOT_READY,
  ERROR_CODES.INVALID_FORMAT,
  // CAP-692 follow-up — `GET /transports/:id` (poll for redemption): 404
  // once activated (the row is deleted on pickup, same lifecycle `/transports`
  // POST already has) and 410 once expired.
  ERROR_CODES.TRANSPORT_NOT_FOUND,
  ERROR_CODES.TRANSPORT_EXPIRED,
  // CAP-712 — `POST /secrets/:projectId` with a `base_keep_hash` that is no
  // longer the server's latest: HTTP 409. The commit path (sync/commit.ts)
  // re-reads and re-plans on exactly this code.
  ERROR_CODES.SECRETS_STALE_BASE,
  // CAP-729 — project soft delete. 410 on any route reached with a deleted
  // project's id; 409s on delete (live deploy tokens) and restore (not deleted).
  // The two 403 codes (owner only, system store) cannot be minted here: a 403 is
  // thrown as PERMISSION_DENIED above, with the server's code in `details.code`.
  ERROR_CODES.PROJECT_DELETED,
  ERROR_CODES.PROJECT_HAS_LIVE_DEPLOY_TOKENS,
  ERROR_CODES.PROJECT_NOT_DELETED,
  // A save that kept conflicting with other writes to the same project's keep: HTTP 409. Nothing was saved.
  ERROR_CODES.KEEP_WRITE_CONFLICT,
]);

/**
 * WHICH ERROR THIS IS — decided ONCE, here, where the status and the body are
 * both in hand, and never again downstream.
 *
 * The alternative is what this replaces, and it was live in three files: the
 * error screen picked its layout with `serverMsg.includes('Project not
 * found')`, `getDecryptData` decided whether to swallow a 404 with
 * `msg.includes('not found') && !msg.includes('No secrets')`, and
 * `statusCommand` turned `err.message` into an `access_denied` badge with
 * `reason.includes('do not have access')`. Three copies of one decision, each
 * keyed on prose that no contract obliges the service to keep. Reword "Project
 * not found" to "No such project" and the error screen silently drops to the
 * generic layout — taking the recovery instructions with it — with nothing
 * failing anywhere.
 *
 * PRECEDENCE.
 *   1. The server's own `code` field, when it is one we recognise. This is the
 *      contract, and it is what new code should rely on.
 *   2. Otherwise, for 404s only, the historical message shapes — because a CLI
 *      talks to whatever version of the service is deployed, and the older one
 *      sends prose and nothing else. This is the ONLY place that match is
 *      allowed to live, and it is here rather than downstream so it is one
 *      bridge to delete rather than three to find. Delete it once every
 *      supported service emits `code`.
 *   3. SERVICE_ERROR.
 *
 * `MEMBERSHIP_REVOKED` is deliberately not minted here: it stays a
 * `details.code` on a PERMISSION_DENIED, because `isMembershipRevokedError`
 * is the single gate for a destructive wipe and its contract is pinned by
 * tests. One vocabulary, two shapes, both machine-readable.
 */
export function classifyResponse(
  status: number,
  data: Record<string, any>,
  message: string,
): string {
  if (typeof data.code === 'string' && SERVER_CODES.has(data.code)) return data.code;

  if (status === 404) {
    // Legacy bridge — prose, quarantined. Each predicate is the one that used
    // to live at the call site named above, moved verbatim so behaviour is
    // identical and only its LOCATION has changed.
    if (message.includes('Snapshot not found')) return ERROR_CODES.SNAPSHOT_NOT_FOUND;
    if (message.includes('No secrets')) return ERROR_CODES.NO_SECRETS;
    if (message.includes('Project not found')) return ERROR_CODES.PROJECT_NOT_FOUND;
    if (message.includes('Branch')) return ERROR_CODES.BRANCH_NOT_FOUND;
  }

  return ERROR_CODES.SERVICE_ERROR;
}

/**
 * `getTransportStatus`'s typed result (CAP-692 follow-up) — a closed set
 * of outcomes rather than a raw status code, so every caller is forced to
 * handle `'unknown'` explicitly instead of assuming a 404 always means
 * redeemed.
 */
export type TransportStatusResult =
  | { readonly kind: 'pending'; readonly expiresAt: string }
  | { readonly kind: 'redeemed' }
  | { readonly kind: 'expired' }
  | { readonly kind: 'unknown' };

/**
 * What a deploy target holds: `deploy_key` is a random per-deploy key, `project_key` is the project key
 * itself (every token minted before per-deploy keys existed). A service that does not report it means `project_key`.
 */
export type CredentialGeneration = 'deploy_key' | 'project_key';

/** One row of `GET /orgs/:orgId/projects/:projectId/deploy-tokens`. `credential_generation` is absent from an older service. */
export interface DeployTokenInfo {
  deploy_id: string;
  label: string | null;
  created_by: string;
  created_at: string;
  revoked_at: string | null;
  credential_generation?: CredentialGeneration;
}

/** CAP-729: an unrevoked deploy token, as the project delete lists it. Never carries a secret. */
export interface LiveDeployTokenInfo {
  deploy_id: string;
  label: string | null;
  created_at: string;
}

/** `PATCH /orgs/:orgId/projects/:projectId` answered 200. `previous_name` is absent when nothing changed. */
export interface RenameProjectResponse {
  ok: true;
  changed: boolean;
  project: { id: string; name: string };
  previous_name?: string;
}

/** CAP-729: `DELETE /orgs/:orgId/projects/:projectId` answered 200. */
export interface DeleteProjectResponse {
  ok: true;
  project: { id: string; name: string; deleted_at: string };
  live_deploy_tokens: LiveDeployTokenInfo[];
}

export interface MemberProjectBranch {
  id: string;
  name: string;
  isProtected: boolean;
  hasAccess: boolean;
}

export interface MemberProject {
  id: string;
  name: string;
  role?: 'project-admin' | 'member';
  branches: MemberProjectBranch[];
}

export interface MemberDetail {
  membershipId: string;
  userId: string;
  email: string;
  role: string;
  status: string;
  createdAt: string;
  projects: MemberProject[];
}

// ── `capy secrets` (CAP-673): GET /orgs/:orgId/secrets ──────────────────────
//
// Read-only, org-wide secret NAME index — never a value. One row per
// (name, value_hash) pair; `capy secrets` (secretsCommand.ts) renders this
// as a table and is the only consumer.

/** A location's Dokploy connector info, when the value there was imported from Dokploy (CAP-673's `service_name`/`dokploy_project`/`environment`/`compose_id`). `null` when this location's value has no connector, or a non-dokploy one. */
export interface SecretIndexService {
  provider: string;
  name?: string;
  dokploy_project?: string;
  environment?: string;
  compose_id?: string;
}

/**
 * CAP-676: the connector that brought this location's value IN. Distinct
 * from (and additive alongside) the older `service` shape — `service` is
 * Dokploy-specific and carries a name/project/compose_id; `connector` is
 * provider-only and provider-agnostic. Optional because it may be absent on
 * a server that predates CAP-676 — callers fall back to `service?.provider`.
 */
export interface SecretIndexConnector {
  provider: string;
}

/**
 * CAP-676: one deploy target this location's value was pushed OUT to.
 * `stale` marks a target whose last push (`deployed_at`) predates the
 * value's current `changed_at` — i.e. what's deployed there may not be
 * what's set now. Optional/absent on a server that predates CAP-676.
 */
export interface SecretIndexTarget {
  provider: string;
  target: string;
  deployed_at?: string;
  stale: boolean;
  /**
   * CAP-679 follow-up: this target's config was written by `capy deploy
   * --no-deploy` and has never actually been shipped — the platform deploy
   * itself hasn't run yet. Absent (or `false`) means deployed, same
   * additive-only convention as `TargetDelivery.deployed` in
   * `types/index.ts`. The server currently drops unknown target fields, so
   * this is only ever populated once the server passes it through — the CLI
   * side is ready ahead of that.
   */
  pending?: boolean;
}

/** One (project, branch) this (name, value_hash) pair lives on. */
export interface SecretIndexLocation {
  project_id: string;
  project_name: string;
  branch: string;
  protected: boolean;
  changed_at?: string;
  service: SecretIndexService | null;
  /** CAP-676, additive: the inbound connector, when the server sends one (see `SecretIndexConnector`'s doc for the `service` fallback). */
  connector?: SecretIndexConnector;
  /** CAP-676, additive: every outbound deploy target for this location's value, or absent/`[]` on a server or location with none. */
  targets?: SecretIndexTarget[];
}

export interface SecretIndexUser {
  user_id: string;
  email: string;
}

/** One row: a (name, value_hash) pair, every location that holds it, and every user who can read it. Two rows can share a `name` with a DIFFERENT `value_hash` — that's a real divergence, not a bug. */
export interface SecretIndexRow {
  name: string;
  value_hash: string;
  locations: SecretIndexLocation[];
  users: SecretIndexUser[];
}

/** A project the index could not read (e.g. a permission gap) — named and coded, never silently dropped. */
export interface SecretIndexSkipped {
  project_id: string;
  project_name: string;
  code: string;
}

export interface SecretIndexResponse {
  org_id: string;
  rows: SecretIndexRow[];
  skipped: SecretIndexSkipped[];
}

// ── Project → repo links (CAP-697) ──────────────────────────────────────────

/** What the CLI reports for a project's keep.lock: the `origin` remote's identity and the folder, never a URL. */
export interface ProjectRepoReport {
  readonly keep_lock_commit?: string;
  host: string;
  owner: string;
  name: string;
  /** Folder of the keep.lock relative to the repo root; `.` for the root. */
  path: string;
  github_repo_id?: number;
}

export interface KnownRepo {
  host: string;
  owner: string;
  name: string;
  path: string;
}

/** `known_repos` excludes the row just written. */
export interface ProjectRepoReportResponse {
  ok: true;
  link: KnownRepo & { project_id: string; github_repo_id: number | null; first_seen_at: string; last_seen_at: string };
  known_repos: KnownRepo[];
}

/** One branch of a project as `GET /projects` lists it. */
export interface ListedBranch {
  id: string;
  name: string;
  is_protected: boolean;
}

/** One repo link of a project as `GET /projects` lists it (the fields of `OrgRepoLink` without the project columns). */
export interface ListedRepo {
  host: string;
  owner: string;
  name: string;
  path: string;
  github_repo_id: number | null;
}

/**
 * One project in `GET /projects`. The fields after `created_at` are sent by a
 * newer service and are absent from an older one:
 * - `branches`: the project's branches (none for a deleted project).
 * - `repos`: its linked repos; absent when the caller may not read them.
 * - `variable_count`, `variables_updated_at`, `index_status`: a summary of the
 *   project's variables; `null` when unknown or when the caller may not see it.
 */
export interface ListedProject {
  id: string;
  name: string;
  organization_id: string;
  deleted_at?: string | null;
  created_at?: string | null;
  branches?: ListedBranch[];
  repos?: ListedRepo[];
  variable_count?: number | null;
  variables_updated_at?: string | null;
  index_status?: string | null;
}

export interface OrgRepoLink {
  project_id: string;
  project_name: string;
  host: string;
  owner: string;
  name: string;
  path: string;
  github_repo_id: number | null;
  last_seen_at: string;
}

export interface OrgReposResponse {
  org_id: string;
  repos: OrgRepoLink[];
}

/**
 * Async callback that returns the current valid token, refreshing it if
 * needed. ServiceClient calls this before every request — no local token
 * cache — so token rotation (org switch, create-org, redeem, expiry) is
 * invisible to ServiceClient and callers.
 *
 * Called with no argument it returns the current token. Called with the
 * access token the service just rejected (a 401), it must return a token that
 * is NOT that one (another process already refreshed, or a refresh made now),
 * or null when it cannot.
 *
 * `refusalCode` is the `code` the service sent with that 401, when it sent one. `SESSION_NOT_RECOGNIZED` means
 * the service never handed the session out: the provider forgets the saved session and returns null.
 */
export type TokenProvider = (rejectedAccessToken?: string, refusalCode?: string) => Promise<ServiceToken | null>;

/**
 * A 404 from the repo-links route means the service predates the route (decided
 * by the HTTP status the typed error carries, never by its text). A 404 the
 * server itself attributes to the org (`ORG_NOT_FOUND`) stays that.
 */
export function repoLinksUnsupportedOr(err: unknown): unknown {
  if (!(err instanceof CapyError) || err.details?.status !== 404 || err.code === ERROR_CODES.ORG_NOT_FOUND) return err;
  return new CapyError('Repo links are not supported by this service.', ERROR_CODES.REPO_LINKS_UNSUPPORTED, err.details); // COPY-FLAG
}

/** The wait a 429 asked for, in ms (undefined when it did not say). Headers only. */
function retryAfterMsOf(res: Response): number | undefined {
  const header = (name: string): number | undefined => {
    const raw = res.headers?.get?.(name);
    const n = raw === null || raw === undefined ? NaN : Number(raw);
    return Number.isFinite(n) && n >= 0 ? n * 1000 : undefined;
  };
  return header('retry-after') ?? header('ratelimit-reset');
}

/**
 * What the service said is left in the rate-limit window (standard `RateLimit-Remaining` and
 * `RateLimit-Reset` headers, the reset in seconds), as structured fields. Headers only.
 */
export function rateInfoOf(res: Response, now: number = Date.now()): RateInfo | undefined {
  const header = (name: string): number | undefined => {
    const raw = res.headers?.get?.(name);
    const n = raw === null || raw === undefined || raw === '' ? NaN : Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  };
  const remaining = header('ratelimit-remaining');
  const resetSeconds = header('ratelimit-reset');
  return remaining === undefined || resetSeconds === undefined ? undefined : { remaining, resetAt: now + resetSeconds * 1000 };
}

/** A conversation read holds a few padded records: anything past this is not an answer the CLI will use. */
const CONVERSATION_MAX_RESPONSE_BYTES = 1024 * 1024;

/** The body as JSON, refused past `maxBytes` or `timeoutMs`, without reading the rest. */
async function readJsonCapped(res: Response, timeoutMs: number, maxBytes: number): Promise<unknown> {
  if (!res.body) return {};
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const timer = setTimeout(() => { void reader.cancel().catch(() => undefined); }, timeoutMs);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new CapyError('Response too large', ERROR_CODES.SERVICE_ERROR);
      }
      chunks.push(value);
    }
  } finally {
    clearTimeout(timer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

/**
 * The response body, read within `timeoutMs`. The request's own timer covers the
 * connection and the headers; this covers a server that answers and then stalls
 * mid-body, which would otherwise wait forever.
 */
function readJsonWithin(res: Response, timeoutMs: number): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new CapyError(`Failed to connect to ${B('Capy')} service. Please check your internet connection.`, ERROR_CODES.NETWORK_ERROR, { code: 'ETIMEDOUT' })),
      timeoutMs,
    );
    res.json().then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export class ServiceClient {
  private apiUrl: string;
  private tokenProvider: TokenProvider | null = null;

  constructor(apiUrl?: string, devMode: boolean = false) {
    // Explicit apiUrl wins (call-site override / tests). Otherwise resolve
    // through the profile chain: CAPY_API_URL → CAPY_PROFILE → config.default
    // → built-in default. See src/config/profileConfig.ts for the precedence
    // contract.
    if (apiUrl) {
      this.apiUrl = apiUrl;
    } else {
      // Lazy require so config/profileConfig doesn't get pulled into the
      // dist when this module is tree-shaken in isolation (matches the rest
      // of the codebase's lazy-import pattern for dev-only paths).
      const { resolveActiveUrl } = require('../config/profileConfig') as typeof import('../config/profileConfig');
      this.apiUrl = resolveActiveUrl(devMode);
    }
    // Install profile TLS trust (idempotent) so subsequent fetch() calls
    // accept self-signed BYOC certs configured via `capy byoc`. No-op when
    // there's no active profile or the profile has no caBundle.
    const { installProfileTlsTrust } = require('../config/tlsBootstrap') as typeof import('../config/tlsBootstrap');
    installProfileTlsTrust();
    if (devMode) {
      // Suppress the dev diagnostic in local-only mode — the server URL is
      // never used there, and the log is misleading (looks like server use).
      const { isLocalOnly } = require('../config/profileConfig') as typeof import('../config/profileConfig');
      if (!isLocalOnly()) debug(`[dev] ServiceClient → ${this.apiUrl}`);
    }
  }

  /**
   * Wire the token provider. Call exactly once after construction — ServiceClient
   * then pulls a token on every request. Replaces the old `setToken()` +
   * `setTokenRefresher()` pair (removed to eliminate a whole class of
   * stale-cached-token bugs).
   */
  setTokenProvider(provider: TokenProvider): void {
    this.tokenProvider = provider;
  }

  /**
   * The actual network round trip, isolated so `request()` never needs a
   * `let`-then-try/catch-assignment binding for the response — this returns
   * it (or throws the same `NETWORK_ERROR` it always did) instead of a
   * caller having to declare `res` before the try block.
   */
  private async fetchOnce(method: string, path: string, headers: Record<string, string>, body: unknown, timeoutMs: number): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(`${this.apiUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch (err: any) {
      if (err.name === 'AbortError') {
        throw new CapyError(
          `Failed to connect to ${B('Capy')} service. Please check your internet connection.`,
          ERROR_CODES.NETWORK_ERROR,
          { code: 'ETIMEDOUT' }
        );
      }
      throw new CapyError(
        `Failed to connect to ${B('Capy')} service. Please check your internet connection.`,
        ERROR_CODES.NETWORK_ERROR,
        { code: err.code || err.cause?.code }
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  /** The token for a request: the one the retry already holds, else the provider's current one, else none. */
  private async tokenFor(held: ServiceToken | undefined): Promise<ServiceToken | null> {
    if (held) return held;
    return this.tokenProvider ? this.tokenProvider() : null;
  }

  private async request<T>(method: string, path: string, body?: unknown, options?: { timeout?: number; _retried?: boolean; _token?: ServiceToken; onRateLimit?: (rate: RateInfo) => void }): Promise<T> {
    const token = await this.tokenFor(options?._token);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token.access_token}` } : {}),
    };

    const timeoutMs = options?.timeout ?? 30000;
    const res = await this.fetchOnce(method, path, headers, body, timeoutMs);
    const rate = options?.onRateLimit === undefined ? undefined : rateInfoOf(res);
    if (rate !== undefined) options?.onRateLimit?.(rate);

    if (!res.ok) {
      const data = await readJsonWithin(res, timeoutMs).catch(() => ({})) as Record<string, any>;

      if (res.status === 401) {
        // A 401 is decided by its STATUS alone. The token we sent was rejected, so re-sending
        // it cannot help: ask the provider for a token other than that one (another process
        // already refreshed it, or the provider refreshes now) and retry once with it. No
        // different token, or a 401 on the retry: the failure below.
        // The server's `code` rides along so a caller can tell "sign in again" from any other 401 without
        // reading the sentence.
        const serverCode = typeof data.code === 'string' ? data.code : undefined;
        const detail = data.error || 'Unknown auth error';
        if (serverCode === 'SESSION_NOT_RECOGNIZED') {
          // The service never handed this session out, so a refresh cannot help. The provider forgets the saved
          // session (or hands back the one another process has stored since, which is worth one retry).
          const replacement = this.tokenProvider ? await this.tokenProvider(token?.access_token, serverCode) : null;
          if (replacement && !options?._retried && replacement.access_token !== token?.access_token) {
            return this.request<T>(method, path, body, { ...options, _retried: true, _token: replacement });
          }
          throw new CapyError(
            'Capy no longer recognizes this session. Run `capy` to sign in again.',
            ERROR_CODES.AUTH_FAILED,
            { status: 401, detail, code: serverCode, next_command: 'capy pair' }
          );
        }
        const retryToken = !options?._retried && this.tokenProvider ? await this.tokenProvider(token?.access_token) : null;
        if (retryToken && retryToken.access_token !== token?.access_token) {
          return this.request<T>(method, path, body, { ...options, _retried: true, _token: retryToken });
        }
        throw new CapyError(
          `Authentication failed: ${detail}`,
          ERROR_CODES.AUTH_FAILED,
          { status: 401, detail, ...(serverCode ? { code: serverCode } : {}) }
        );
      }

      if (res.status === 429) {
        // Too many requests. Decided by the STATUS; the wait the server asked for (`Retry-After`, else
        // `RateLimit-Reset`, both in seconds) rides along for the caller's bounded retry.
        throw new CapyError(
          data.error || 'Too many requests.',
          ERROR_CODES.RATE_LIMITED,
          { status: 429, retry_after_ms: retryAfterMsOf(res) },
        );
      }

      if (res.status === 403) {
        const detail = data.error || 'You do not have permission to perform this action.';
        // Surface the server's `code` field if present (e.g., MEMBERSHIP_REVOKED).
        // Callers MUST gate destructive local cleanup on this code, never on the
        // bare 403 status — see capyCommand.ts cleanupOrgData.
        const serverCode = typeof data.code === 'string' ? data.code : undefined;
        throw new CapyError(
          detail,
          ERROR_CODES.PERMISSION_DENIED,
          { status: 403, detail, code: serverCode }
        );
      }

      if (res.status === 402 && data.code === 'QUOTA_EXCEEDED') {
        throw new CapyError(
          data.error || 'Account quota exceeded',
          ERROR_CODES.QUOTA_EXCEEDED,
          { status: 402, kind: data.kind, limit: data.limit, upgrade_url: data.upgrade_url }
        );
      }

      const serverMessage = data.error || data.message || 'Service request failed';
      throw new CapyError(
        serverMessage,
        classifyResponse(res.status, data, serverMessage),
        { status: res.status, data }
      );
    }

    if (res.status === 204) {
      return undefined as T;
    }

    return readJsonWithin(res, timeoutMs) as Promise<T>;
  }

  /**
   * CAP-921: one Keep conversation call. The status and body come back as they are, so the caller branches on the
   * service's `code`; only a rejected token is retried, once, with a different one. A network failure still throws.
   */
  async conversationRequest(method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}, timeoutMs = 30_000): Promise<{ readonly status: number; readonly data: Readonly<Record<string, unknown>> }> {
    const attempt = async (token: ServiceToken | null): Promise<Response> => this.fetchOnce(method, path, {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token.access_token}` } : {}),
      ...extraHeaders,
    }, body, timeoutMs);
    const token = await this.tokenFor(undefined);
    let res = await attempt(token);
    if (res.status === 401 && this.tokenProvider) {
      const retry = await this.tokenProvider(token?.access_token);
      if (retry && retry.access_token !== token?.access_token) res = await attempt(retry);
    }
    if (res.status === 204) return { status: 204, data: {} };
    const data = await readJsonCapped(res, timeoutMs, CONVERSATION_MAX_RESPONSE_BYTES).catch(() => ({})) as unknown;
    return { status: res.status, data: data !== null && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : {} };
  }

  async initializeProject(projectName: string, organizationId: string): Promise<ProjectInitResult> {
    try {
      const data = await this.request<{ id: string; name: string; organization_id: string; s3_prefix: string }>(
        'POST', '/projects',
        { name: projectName, organization_id: organizationId },
      );

      return {
        org_id: data.organization_id,
        project_id: data.id,
        project_name: data.name,
        created: true
      };
    } catch (error: any) {
      if (error instanceof CapyError) {
        throw error;
      }
      throw new CapyError(
        'Failed to initialize project',
        ERROR_CODES.SERVICE_ERROR,
        { error: error.message }
      );
    }
  }

  async getDecryptData(
    projectId: string,
    branch?: string,
    keepHash?: string,
    includeLatestHash?: boolean,
    onRateLimit?: (rate: RateInfo) => void,
    /** Give up on the read after this long (default: the client's usual timeout). For callers that must never hang, such as a git hook. */
    timeoutMs?: number,
  ): Promise<DecryptResponse> {
    try {
      const params = [
        ...(branch ? [`branch=${encodeURIComponent(branch)}`] : []),
        ...(keepHash ? [`keep_hash=${encodeURIComponent(keepHash)}`] : []),
        ...(includeLatestHash ? ['include_latest_hash=true'] : []),
      ];
      const query = params.length ? `?${params.join('&')}` : '';
      const data = await this.request<{
        env_file?: string;
        permissions: string[];
        keep_hash?: string;
        latest_keep_hash?: string;
        keep_file?: string;
      }>(
        'GET', `/secrets/${projectId}${query}`, undefined, { onRateLimit, ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }) },
      );

      return {
        env_content: data.env_file || '',
        decrypt_key: '', // Key is managed client-side via keyResolver
        expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        keep_hash: data.keep_hash,
        latest_keep_hash: data.latest_keep_hash,
        keep_file: data.keep_file,
      };
    } catch (error: any) {
      // A 404 here is two different facts wearing one status. "This project /
      // branch / pinned snapshot does not exist" is the caller's problem and
      // has to propagate; "this branch has no secrets yet" is an ordinary
      // empty state on a first run and must not be. `classifyResponse` already
      // told them apart on the way in, so this reads the verdict rather than
      // re-deriving it from the sentence.
      if (error instanceof CapyError && error.details?.status === 404) {
        if (error.code !== ERROR_CODES.NO_SECRETS) throw error;
        return {
          env_content: '',
          decrypt_key: '', // Key is managed client-side via keyResolver
          expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
        };
      }
      if (error instanceof CapyError) {
        throw error;
      }
      throw new CapyError(
        error.message || 'Failed to retrieve decryption data',
        ERROR_CODES.SERVICE_ERROR,
        { error: error.message }
      );
    }
  }

  async pushVariables(
    projectId: string,
    variables: Record<string, string>,
    keep: KeepFile | null = null,
    branch?: string,
    encryptionKey?: string
  ): Promise<PushResult> {
    try {
      const activeBranch = branch || '';
      const encryptedVars: Record<string, string> = {};
      const resultVariables: Record<string, any> = {};

      if (!encryptionKey) {
        throw new CapyError(
          'Encryption key is required for pushing variables',
          ERROR_CODES.PERMISSION_DENIED
        );
      }

      for (const [key, value] of Object.entries(variables)) {
        if (value === 'capy:deleted') {
          encryptedVars[key] = 'capy:deleted';
          resultVariables[key] = {
            resource_id: deriveResourceId(activeBranch, key),
            value_hash: createHash('sha256').update(value).digest('hex').slice(0, 16),
          };
        } else if (value.startsWith('capy:')) {
          // Already encrypted — pass through as-is, no hash (keep existing)
          const existingResourceId = value.split(':')[1] || deriveResourceId(activeBranch, key);
          encryptedVars[key] = value;
          resultVariables[key] = {
            resource_id: existingResourceId,
          };
        } else {
          const resourceId = deriveResourceId(activeBranch, key);
          const encrypted = Encryptor.encrypt(value, encryptionKey);
          const snippetValue = this.createSnippetWithEncryption(value, encrypted);
          encryptedVars[key] = `capy:${resourceId}:${snippetValue}`;
          resultVariables[key] = {
            resource_id: resourceId,
            value_hash: createHash('sha256').update(value).digest('hex').slice(0, 16),
          };
        }
      }

      const envFileContent = Object.entries(encryptedVars)
        .map(([key, value]) => `${key}=${value}`)
        .join('\n');

      // Build keep_file content from keep data
      const keepFileContent = keep ? JSON.stringify(keep) : JSON.stringify({ variables: {} });

      const data = await this.request<{ success: boolean }>(
        'POST', `/secrets/${projectId}`,
        { env_file: envFileContent, keep_file: keepFileContent, ...(branch ? { branch } : {}) },
      );

      return {
        success: data.success,
        variables: resultVariables
      };
    } catch (error: any) {
      if (error instanceof CapyError) {
        throw error;
      }
      throw new CapyError(
        error.message || 'Failed to push variables',
        ERROR_CODES.SERVICE_ERROR,
        { error: error.message }
      );
    }
  }

  /**
   * v3: Fetch an encrypted env blob by keep_hash (no environment param).
   */
  async getSecrets(
    projectId: string,
    keepHash: string,
  ): Promise<{ env_file: string } | null> {
    try {
      const data = await this.request<{ env_file: string }>(
        'GET',
        `/secrets/${projectId}?keep_hash=${encodeURIComponent(keepHash)}`,
      );
      return data;
    } catch (error: any) {
      if (error instanceof CapyError && error.details?.status === 404) {
        return null;
      }
      throw error;
    }
  }

  /**
   * v3, "latest" mode: `GET /secrets/:projectId?branch=` with NO `keep_hash`
   * — see `service/src/routes/secrets.ts`'s own doc on that route. Resolves
   * server-side to the branch's current snapshot and returns it in one read:
   * the env blob, the hash it's stored under, and the server's own
   * `keep_file` (always present when the response succeeds in this mode —
   * the route 404s instead of omitting it).
   *
   * Used by `deployCommand.ts#pushKeepTransform` for keep-only writes
   * (recording/stripping deploy targets, revocation) that must re-send a
   * branch's secrets UNCHANGED: reading this instead of a locally-built blob
   * is what stops an unpushed local edit — or a variable that was never
   * synced at all — from leaking into the server's stored blob under an
   * unchanged `keep_hash` (CAP-687).
   */
  async getLatestSecrets(
    projectId: string,
    branch: string,
  ): Promise<{ env_file: string; keep_hash: string; keep_file?: string } | null> {
    try {
      const data = await this.request<{ env_file: string; keep_hash: string; keep_file?: string }>(
        'GET',
        `/secrets/${projectId}?branch=${encodeURIComponent(branch)}`,
      );
      return data;
    } catch (error: any) {
      if (error instanceof CapyError && error.details?.status === 404) {
        return null;
      }
      throw error;
    }
  }

  /**
   * v3: Push a single env blob to content-addressed storage.
   * The response's keep_file (when the server sends one) is the pushed
   * keep.lock with server-assigned changed_at timestamps — callers should
   * adopt it as the local keep.lock (SyncEngine.adoptServerKeep).
   *
   * `baseKeepHash` (CAP-712): `SyncEngine.computeKeepHash` of the latest keep the push
   * was built from. Pass it for every push that was built from a read.
   */
  async pushSecrets(
    projectId: string,
    keepFile: string,
    envBlob: string,
    branch: string,
    onRateLimit?: (rate: RateInfo) => void,
    baseKeepHash?: string,
    /**
     * CAP-976: the folder's `.capy/deploy.json`, verbatim, or null when it has none. Only a push from that folder
     * sends it; undefined (every other caller) leaves the service's stored copy alone.
     */
    deployConfig?: string | null,
  ): Promise<{ keep_hash: string; keep_file?: string }> {
    return this.request('POST', `/secrets/${projectId}`, {
      keep_file: keepFile,
      env_blob: envBlob,
      branch,
      ...(deployConfig === undefined ? {} : { deploy_config: deployConfig }),
      // The branch hash of the latest keep the caller built this push from. A server
      // that knows the field refuses (409 SECRETS_STALE_BASE) when it is no longer the
      // latest; one that does not ignores it.
      ...(baseKeepHash === undefined ? {} : { base_keep_hash: baseKeepHash }),
    }, { onRateLimit });
  }

  /**
   * List all projects in the caller's organization. Used by the client to
   * bootstrap when running in a directory with no local keep.lock.
   *
   * A newer service also puts each project's branches, repo links and a
   * variable summary in this one response (see `ListedProject`); an older one
   * sends none of them.
   */
  async listProjects(options?: { includeDeleted?: boolean }): Promise<ListedProject[]> {
    // CAP-729: only an org owner's or admin's `include_deleted=1` is honoured; for anyone else the service ignores it.
    // `created_at` is absent from services that predate it; callers treat it as unknown.
    const query = options?.includeDeleted === true ? '?include_deleted=1' : '';
    const data = await this.request<{ projects: ListedProject[] }>('GET', `/projects${query}`);
    return data.projects;
  }

  /** CAP-729: soft-delete a project (org owner only). Refused with 409 PROJECT_HAS_LIVE_DEPLOY_TOKENS unless `force`. */
  async deleteProject(orgId: string, projectId: string, force: boolean): Promise<DeleteProjectResponse> {
    return this.request('DELETE', `/orgs/${orgId}/projects/${encodeURIComponent(projectId)}`, force ? { force: true } : undefined);
  }

  /** CAP-729: bring a soft-deleted project back (org owner only). */
  async restoreProject(orgId: string, projectId: string): Promise<{ ok: true; project: { id: string; name: string } }> {
    return this.request('POST', `/orgs/${orgId}/projects/${encodeURIComponent(projectId)}/restore`, {});
  }

  /** Rename a project (org owner only). `changed` is false when the project already had that name. */
  async renameProject(orgId: string, projectId: string, name: string): Promise<RenameProjectResponse> {
    return this.request('PATCH', `/orgs/${orgId}/projects/${encodeURIComponent(projectId)}`, { name });
  }

  async createBranch(projectId: string, name: string, isProtected: boolean = false): Promise<Branch> {
    return this.request<Branch>(
      'POST', `/projects/${projectId}/branches`,
      { name, is_protected: isProtected },
    );
  }

  async deleteBranch(projectId: string, branchId: string): Promise<void> {
    await this.request<{ success: boolean }>(
      'DELETE', `/projects/${projectId}/branches/${branchId}`,
    );
  }

  /** `PATCH /projects/:projectId/branches/:branchId {is_protected}`: protect or unprotect a branch (project admins; never `development`). */
  async setBranchProtected(projectId: string, branchId: string, isProtected: boolean): Promise<void> {
    await this.request('PATCH', `/projects/${projectId}/branches/${branchId}`, { is_protected: isProtected });
  }

  async listBranches(projectId: string): Promise<Branch[]> {
    const data = await this.request<{ branches: Branch[] }>(
      'GET', `/projects/${projectId}/branches`,
    );
    return data.branches;
  }

  async healthCheck(): Promise<boolean> {
    try {
      const res = await fetch(`${this.apiUrl}/health`, {
        signal: AbortSignal.timeout(5000),
      });
      return res.status === 200;
    } catch {
      return false;
    }
  }

  /**
   * Creates a snippet-enhanced encrypted value for better usability (same logic as FileManager)
   */
  private createSnippetWithEncryption(originalValue: string, encryptedValue: string): string {
    const valueLength = originalValue.length;

    if (valueLength <= 8) {
      const snippet = originalValue.slice(-1);
      return `${encryptedValue}...${snippet}`;
    } else if (valueLength <= 16) {
      const snippet = originalValue.slice(-3);
      return `${encryptedValue}...${snippet}`;
    } else {
      const firstSnippet = originalValue.slice(0, 4);
      const lastSnippet = originalValue.slice(-4);
      return `${firstSnippet}...${encryptedValue}...${lastSnippet}`;
    }
  }

  async createInvite(orgId: string, email: string, role?: string, projectId?: string): Promise<{ invite_id: string; org_id: string; email: string; role: string; user_id: string; project_id: string | null; email_sent?: boolean }> {
    return this.request('POST', `/orgs/${orgId}/invite`, { email, role, project_id: projectId });
  }

  async inviteToProject(orgId: string, projectId: string, email: string, role: 'project-admin' | 'member'): Promise<{ user_id: string; email: string; project_id: string; role: string }> {
    return this.request('POST', `/orgs/${orgId}/projects/${projectId}/members`, { email, role });
  }

  async kickFromProject(orgId: string, projectId: string, userId: string): Promise<void> {
    await this.request('DELETE', `/orgs/${orgId}/projects/${projectId}/members/${encodeURIComponent(userId)}`);
  }

  async grantProtectedBranch(orgId: string, projectId: string, branchId: string, userId: string): Promise<void> {
    await this.request('POST', `/orgs/${orgId}/projects/${projectId}/branches/${branchId}/grants`, { user_id: userId });
  }

  async revokeProtectedBranch(orgId: string, projectId: string, branchId: string, userId: string): Promise<void> {
    await this.request('DELETE', `/orgs/${orgId}/projects/${projectId}/branches/${branchId}/grants/${encodeURIComponent(userId)}`);
  }

  async changeRole(orgId: string, userId: string, role: string, projectId?: string): Promise<{ user_id: string; role: string; project_id: string | null }> {
    return this.request('PATCH', `/orgs/${orgId}/members/${encodeURIComponent(userId)}/role`, { role, project_id: projectId });
  }

  async getOrgMe(orgId: string): Promise<{ user_id: string; role: string; admin_projects: Array<{ id: string; name: string }> }> {
    return this.request('GET', `/orgs/${orgId}/me`);
  }

  /**
   * `notAfter` is for invite-issued blobs only — when present, the server
   * binds it into the KMS EncryptionContext so a client tampering with the
   * value in the redeem code fails the AEAD unwrap. The user's long-lived
   * master key blob is wrapped without it (no expiry on personal storage).
   */
  async wrapOuterLayer(orgId: string, plaintext: string, notAfter?: number): Promise<{ ciphertext: string }> {
    return this.request('POST', `/orgs/${orgId}/wrap`, { plaintext, ...(notAfter !== undefined ? { not_after: notAfter } : {}) });
  }

  async coDecrypt(orgId: string, ciphertext: string, notAfter?: number, transportId?: string): Promise<{ plaintext: string }> {
    const context = await (async (): Promise<string | undefined> => {
      if (transportId !== undefined || notAfter !== undefined || !this.tokenProvider) return transportId;
      const identity = await this.tokenProvider();
      if (!identity || identity.organization_id !== orgId) return undefined;
      if (!/^[A-Za-z0-9_-]{1,255}$/.test(orgId) || !/^[A-Za-z0-9_-]{1,255}$/.test(identity.user_id)) throw new CapyError('The stored custody identity is invalid.', ERROR_CODES.INVALID_FORMAT);
      return storedTransportId(readOrgKeyFileRaw(orgId, identity.user_id), orgId, ciphertext);
    })();
    return this.request('POST', `/orgs/${orgId}/co-decrypt`, { ciphertext, ...(notAfter !== undefined ? { not_after: notAfter } : {}), ...(context === undefined ? {} : { transport_id: context }) });
  }

  // --- Basic pairing (CAP-684, docs/basic-pair.md) ---

  /**
   * `capy transport` "v2": `ciphertext` here is `base64url(S)` — the
   * one-time 32-byte transport key itself, NOT the encrypted payload (that
   * lives only in the printed link's fragment, which this call never sees).
   * The service is unchanged and unaware of the swap: it still just stores
   * whatever string it's given and hands it back unmodified from
   * `activate`. The row is deleted on first activate or after 15 minutes,
   * whichever comes first.
   */
  async createTransport(ciphertext: string): Promise<{ id: string; expires_at: string }> {
    return this.request('POST', '/transports', { ciphertext });
  }

  /**
   * `capy transport`'s redemption poll (CAP-692 follow-up): is this
   * transport row still waiting to be activated? `GET /transports/:id`
   * returns `{state: 'pending', expires_at}` while unused, 404
   * `TRANSPORT_NOT_FOUND` once activated (the row is deleted on pickup —
   * same lifecycle `POST /transports` already documents), and 410
   * `TRANSPORT_EXPIRED` once expired. Decided only on status + the
   * server's `code` field (never message text, per cardinal Rule 5) —
   * `classifyResponse`/`SERVER_CODES` already do that translation for
   * every other call on this client; this reads the verdict rather than
   * re-deriving it. Anything else — a network error, a 5xx, a 401, or a
   * 404 WITHOUT that code (e.g. an older service with no route yet) —
   * is `'unknown'`: never mistaken for `'redeemed'`.
   */
  async getTransportStatus(id: string): Promise<TransportStatusResult> {
    try {
      const data = await this.request<{ state: string; expires_at: string }>(
        'GET',
        `/transports/${encodeURIComponent(id)}`,
      );
      return data.state === 'pending' ? { kind: 'pending', expiresAt: data.expires_at } : { kind: 'unknown' };
    } catch (error: unknown) {
      if (error instanceof CapyError && error.code === ERROR_CODES.TRANSPORT_NOT_FOUND) return { kind: 'redeemed' };
      if (error instanceof CapyError && error.code === ERROR_CODES.TRANSPORT_EXPIRED) return { kind: 'expired' };
      return { kind: 'unknown' };
    }
  }

  /**
   * `capy pair`'s last step: exchanges the now-authenticated device code for
   * whatever Keep sealed to the CLI's public key. The server returns this
   * only once — the row is deleted on pickup, same lifecycle as `/transports`.
   *
   * `sealed` is a JSON STRING (the `JSON.stringify` of the pair envelope
   * `{v:1, epk, iv, ct}`) — the caller must `JSON.parse` and validate it
   * before opening (see `crypto/pairCrypto.ts#parsePairEnvelope`).
   */
  async pickupDevicePairing(deviceCode: string): Promise<{ sealed: string }> {
    return this.request('POST', '/device-pairings/pickup', { device_code: deviceCode });
  }


  async listMembers(orgId: string): Promise<{ members: any[] }> {
    return this.request('GET', `/orgs/${orgId}/members`);
  }

  async listMemberDetails(orgId: string): Promise<{ members: MemberDetail[] }> {
    return this.request('GET', `/orgs/${orgId}/members/details`);
  }

  async kickMember(orgId: string, membershipId: string): Promise<void> {
    await this.request('DELETE', `/orgs/${orgId}/members/${encodeURIComponent(membershipId)}`);
  }

  /**
   * Registers a deploy token. `credentialGeneration` says what the target
   * will hold: `deploy_key` (a random per-deploy key) or `project_key` (the
   * project key itself, what every token minted before this was).
   */
  async createDeployToken(
    orgId: string,
    deployId: string,
    projectId: string,
    innerBlob: string,
    credentialGeneration: CredentialGeneration,
  ): Promise<{ outer_blob: string }> {
    return this.request('POST', `/orgs/${orgId}/deploy`, {
      deploy_id: deployId,
      project_id: projectId,
      inner_blob: innerBlob,
      credential_generation: credentialGeneration,
    });
  }

  /**
   * Decrypt a deploy token (unauthenticated, for CI runtime).
   * Makes a raw fetch without the auth header.
   */
  async deployDecrypt(deployId: string, ciphertext: string): Promise<{ plaintext: string }> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);

    let res: Response;
    try {
      res = await fetch(`${this.apiUrl}/deploy/${encodeURIComponent(deployId)}/decrypt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ciphertext }),
        signal: controller.signal,
      });
    } catch (err: any) {
      clearTimeout(timeout);
      throw new CapyError(
        `Cannot reach ${B('Capy')} service. Check your internet connection.`,
        ERROR_CODES.NETWORK_ERROR,
        { code: err.code || err.cause?.code },
      );
    }
    clearTimeout(timeout);

    if (!res.ok) {
      const data = await res.json().catch(() => ({})) as Record<string, any>;
      const msg = data.error || 'Deploy decrypt failed';
      if (res.status === 403) {
        throw new CapyError(msg, ERROR_CODES.PERMISSION_DENIED, { status: 403 });
      }
      if (res.status === 404) {
        throw new CapyError(msg, ERROR_CODES.SERVICE_ERROR, { status: 404 });
      }
      throw new CapyError(msg, ERROR_CODES.SERVICE_ERROR, { status: res.status, data });
    }

    return res.json() as Promise<{ plaintext: string }>;
  }

  /**
   * Fetch platform-specific deploy instructions (unauthenticated).
   */
  async fetchDeployInstructions(
    platform: string,
    credentialGeneration?: CredentialGeneration,
  ): Promise<{ platform: string; markdown: string }> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    const query = credentialGeneration === undefined ? '' : `?credential_generation=${encodeURIComponent(credentialGeneration)}`;
    const names = credentialGeneration === 'deploy_key' ? '_SECRETS_BLOB and _DEPLOY_KEY' : 'SECRETS_BLOB and PROJECT_KEY';
    const fallback = { platform, markdown: `Set ${names} as environment variables in your deployment platform.` };

    const res = await fetch(`${this.apiUrl}/deploy/instructions/${encodeURIComponent(platform)}${query}`, {
      signal: controller.signal,
    }).catch(() => null);
    clearTimeout(timeout);

    if (res === null || !res.ok) {
      return fallback;
    }

    return res.json() as Promise<{ platform: string; markdown: string }>;
  }

  async revokeDeployToken(deployId: string): Promise<void> {
    await this.request('DELETE', `/deploy/${encodeURIComponent(deployId)}`);
  }

  async listDeployTokens(orgId: string, projectId: string): Promise<{ tokens: DeployTokenInfo[] }> {
    return this.request('GET', `/orgs/${orgId}/projects/${encodeURIComponent(projectId)}/deploy-tokens`);
  }

  /**
   * Create-or-get the org's system store (CAP-664): a hidden `system`-kind
   * project, owner/admin only, idempotent. Every other read/write against it
   * goes through the normal `/secrets/:projectId` routes — this is the only
   * system-store-specific endpoint the client calls.
   */
  async getOrCreateSystemStore(orgId: string): Promise<{ project_id: string; branch: string }> {
    return this.request('POST', `/orgs/${orgId}/system-store`, {});
  }

  /**
   * `capy secrets` (CAP-673): every secret NAME across the org, grouped by
   * (name, value_hash), with every location and every user who can read it.
   * Read-only, never returns a value — see `SecretIndexResponse`'s own doc.
   */
  async getSecretIndex(orgId: string, options?: { projectId?: string }): Promise<SecretIndexResponse> {
    // The argument is only passed to ask for one project's rows, so a plain call sends exactly the request it always did.
    // A service that predates the parameter ignores it and answers the whole index.
    const query = options?.projectId === undefined ? '' : `?project_id=${encodeURIComponent(options.projectId)}`;
    return this.request('GET', `/orgs/${orgId}/secrets${query}`);
  }

  /**
   * CAP-697: records which repo (and folder) holds this project's keep.lock.
   * Fire-and-forget by design — the caller passes a short `timeoutMs` and
   * drops any failure. Carries host/owner/name/path and a numeric repo id,
   * never a URL (so never userinfo).
   */
  async putProjectRepo(
    orgId: string,
    projectId: string,
    link: ProjectRepoReport,
    timeoutMs?: number,
  ): Promise<ProjectRepoReportResponse> {
    return this.request('PUT', `/orgs/${orgId}/projects/${projectId}/repos`, link, { timeout: timeoutMs });
  }

  /**
   * Removes one repo link row from a project: that repo at that folder. Org owners/admins and the project's
   * admins only. The project's only row is refused (a coded 409). `repos`: the project's links now.
   */
  async deleteProjectRepoRow(
    orgId: string,
    projectId: string,
    row: { readonly host: string; readonly owner: string; readonly name: string; readonly path: string },
  ): Promise<{ ok: boolean; removed: number; repos: KnownRepo[] }> {
    const part = (value: string): string => encodeURIComponent(value);
    return this.request('DELETE', `/orgs/${orgId}/projects/${projectId}/repos/${part(row.host)}/${part(row.owner)}/${part(row.name)}?path=${part(row.path)}`);
  }

  /** CAP-697: every project → repo link the caller can see (owners, admins and project admins only; a plain member gets a 403). */
  async getOrgRepos(orgId: string): Promise<OrgReposResponse> {
    try {
      return await this.request<OrgReposResponse>('GET', `/orgs/${orgId}/repos`);
    } catch (err) {
      throw repoLinksUnsupportedOr(err);
    }
  }
}
