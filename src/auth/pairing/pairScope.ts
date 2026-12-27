/**
 * What a `capy pair` run asks for, sent with `/auth/device/authorize`.
 *
 * The org is never this CLI's to decide: it is unauthenticated. Whoever
 * approves in Keep pairs the machine into the org their Keep session is signed
 * in to, checked against their live WorkOS membership, and the service returns
 * that org with the session (`paired_org_id`). The org/project sent from here
 * (`--org`, else this checkout's keep.lock) are only hints that pick between
 * the orgs a multi-org user belongs to: Keep asks the approver to switch org
 * when the hint names another of theirs, and nobody else sees the request.
 *
 *  - Sign-in (`capy --remote` or automatic renewal, only with usable keys here, CAP-1035 / CAP-1250 / spec 3t):
 *    approval goes through Keep `/pair`, then the paste-back code. No keys move.
 *  - `capy pair` is only a key handover (CAP-1035): Keep `/transport/pair` seals the session org's keys to this run,
 *    then the paste-back code. When the approving account's keys turn out to be here already, nothing is picked up
 *    and the pairing only signs in (`already_present`, decided after approval, when the account is known).
 *    An existing user approves the handover of their org's keys; a new user with no org is sent through signup, which
 *    creates the org, and comes back to approve.
 *  - Fresh project (`capy pair --signup`): nothing exists yet; the approver creates the org in Keep and this machine
 *    receives its first keys.
 *  - `capy setup` decides for itself: sign-in when the keys are here, a key handover when they are not.
 */
import { resolveKeepOrigin } from '../../config/keepOrigin';
import { readKeep } from '../../commands/deployCommand';
import { ProjectManager } from '../../core/projectManager';
import { hasAnyUsableOrgKeys, hasUsableOrgKeys } from '../../config/globalConfig';
import { CapyError, ERROR_CODES } from '../../types/index';

export type PairMode = 'session' | 'transport';

export interface PairScope {
  readonly mode: PairMode;
  readonly orgId: string | null;
  readonly projectId: string | null;
  readonly signup: boolean;
  /**
   * A setup pairing (CAP-935, user flow Step 5): `capy setup` in a folder with no keep.lock, so setup continues after
   * the code. Every other pairing (a folder with keep.lock, keepless included, `capy pair`, a sign-in renewal) is not
   * one. Only the link says so (`setup=1`), and only what Keep says after the code depends on it.
   */
  readonly setup?: boolean;
}

export interface PairScopeOptions {
  /** `capy --remote` (CAP-1035, CAP-1039): sign this machine in. With no keys here it is a key handover instead (CAP-1250). */
  readonly signIn?: boolean;
  readonly signup?: boolean;
  /** A sign-in a command starts by itself. The keys on this machine decide, the same way. */
  readonly automatic?: boolean;
  readonly missingKeys?: boolean;
  /** `capy redeem` and `capy recover` only (CAP-1250): the invite or the phrase supplies the keys, so it only signs in. */
  readonly bringsKeys?: boolean;
  readonly userId?: string;
  /** An org hint for a multi-org account, when this folder does not give one. */
  readonly org?: string;
  /** Set by `capy setup` only: the pairing is a setup pairing when this folder has no keep.lock. */
  readonly setup?: boolean;
}

function scopeRequired(message: string): CapyError {
  return new CapyError(message, ERROR_CODES.PAIR_SCOPE_REQUIRED);
}

const safeId = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
export const organizationHint = (value?: string): string | undefined =>
  value && /^(?:org_[A-Za-z0-9_-]+|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.test(value) ? value : undefined;

/** Decides what is asked for before anything is sent. Throws `PAIR_SCOPE_REQUIRED` only for `--signup` inside a project. */
export function resolvePairScope(options: PairScopeOptions, cwd: string = process.cwd(), deps: {
  readonly readProject?: typeof readKeep;
  /** Whether this machine holds usable keys for the org (any org when null). */
  readonly hasKeys?: (orgId: string | null, userId?: string) => boolean;
} = {}): PairScope {
  const project = (deps.readProject ?? readKeep)(cwd);
  // keep.lock decides (Step 5): with one here, keepless included, there is nothing to set up after the code.
  const setup = options.setup === true && !project ? { setup: true } : {};
  if (options.signup === true) {
    if (project) throw scopeRequired('This folder already belongs to a Capy project. Run capy pair here instead of --signup.'); // COPY-FLAG
    return { mode: 'transport', orgId: null, projectId: null, signup: true, ...setup };
  }
  const org = options.org?.trim() || project?.orgId || null;
  if (options.bringsKeys === true) return { mode: 'session', orgId: org, projectId: null, signup: false, ...setup };
  const projectId = project && project.orgId === org ? project.projectId : null;
  if (!options.missingKeys && (options.setup || options.automatic || options.signIn)) {
    const user = options.userId ?? (projectId ? new ProjectManager(cwd).readSyncState()?.user_id : undefined);
    if ((org !== null && !safeId(org)) || (user != null && !safeId(user))) {
      throw scopeRequired('Check the organization and account in this folder before pairing.');
    }
    const keys = deps.hasKeys ? deps.hasKeys(org, user)
      : org && user ? hasUsableOrgKeys(org, user) : hasAnyUsableOrgKeys(org);
    if (keys) return { mode: 'session', orgId: org, projectId: null, signup: false, ...setup };
  }
  return { mode: 'transport', orgId: org, projectId, signup: false, ...setup };
}

/** Whether this folder belongs to a Capy project (has a readable keep.lock). `--signup` is offered only outside one. */
export function folderHasProject(cwd: string = process.cwd(), deps: { readonly readProject?: typeof readKeep } = {}): boolean {
  return Boolean((deps.readProject ?? readKeep)(cwd));
}

/**
 * The Keep page that approves this pairing. A setup pairing's link says so with `setup=1` (CAP-935), so Keep's code
 * screen can say that setup continues where the request came from. It is not a secret.
 */
export function pairApprovalLink(scope: PairScope, userCode: string): string {
  const path = scope.mode === 'session' ? '/pair' : '/transport/pair';
  return `${resolveKeepOrigin()}${path}?code=${encodeURIComponent(userCode)}${scope.setup === true ? '&setup=1' : ''}`;
}
