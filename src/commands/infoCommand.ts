import { agentsBlockOutdated, resolveRepoRoot } from './agentsCommand';
import { binName } from './binName';
import { AuthService } from '../auth/authService';
import { startAgentSignInInstead } from '../auth/agentSignIn';
import { ProjectManager } from '../core/projectManager';
import { ServiceClient } from '../service/serviceClient';
import { isProjectDeletedError, projectDeletedInstructions } from '../errors/projectDeleted';
import { ERROR_CODES, type AuthResult } from '../types/index';
import { isInteractive } from '../ui/interactive';

const DIM = '\x1b[90m';
const RESET = '\x1b[0m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const B = (s: string) => `\x1b[1m${s}\x1b[0m`;

const ROLE_LABELS: Record<string, string> = {
  owner: 'Owner',
  admin: 'Admin',
  'project-admin': 'Project Admin',
  member: 'Member',
};

/** Whether the folder's project is live, deleted (the service answers PROJECT_DELETED), or could not be checked. */
export type ProjectStateLabel = 'live' | 'deleted' | 'unknown';

interface ProjectStateClient {
  listBranches(projectId: string): Promise<unknown>;
}

/** Asks the service about the project: a branch list answers live, the PROJECT_DELETED code answers deleted. */
export async function projectStateFor(client: ProjectStateClient, projectId: string): Promise<ProjectStateLabel> {
  try {
    await client.listBranches(projectId);
    return 'live';
  } catch (err) {
    return isProjectDeletedError(err) ? 'deleted' : 'unknown';
  }
}

/**
 * Silent sign-in for the folder's org, then any org. Only a folder with a keep.lock, on a machine with a
 * terminal, may fall back to a browser sign-in: without a terminal nobody can finish it, so the silent
 * failure is returned as it is.
 */
export async function authenticateForInfo(
  authService: Pick<AuthService, 'authenticate' | 'authenticateSilent'>,
  organizationId: string | undefined,
  hasKeep: boolean,
  hasTerminal: boolean,
): Promise<AuthResult> {
  const scoped = await authService.authenticateSilent(organizationId);
  if (scoped.success) return scoped;
  const any = await authService.authenticateSilent();
  if (any.success || !hasKeep || !hasTerminal) return any;
  return authService.authenticate(organizationId!);
}

/** The coded refusal that info prints with --json, on stdout, when nobody is signed in and nobody can be asked to sign in. */
export function notSignedInRefusal(failed: AuthResult, bin: string): Record<string, unknown> {
  return {
    ok: false,
    code: ERROR_CODES.AUTH_FAILED,
    error: 'Not signed in.',
    reason: failed.error_code ?? 'no_session',
    next_command: `${bin} --remote --json`,
  };
}

/** The user's role in the org, best effort: `{ slug: null, label: '—' }` when it cannot be read. */
async function roleIn(
  serviceClient: ServiceClient,
  orgId: string | undefined,
  userId: string | undefined,
  hasToken: boolean,
): Promise<{ readonly slug: string | null; readonly label: string }> {
  const none = { slug: null, label: '—' } as const;
  if (!orgId || !hasToken || !userId) return none;
  try {
    const { members } = await serviceClient.listMembers(orgId);
    const slug: unknown = members.find((m: any) => m.userId === userId)?.role?.slug;
    return typeof slug === 'string' && slug !== '' ? { slug, label: ROLE_LABELS[slug] || slug } : none;
  } catch {
    return none;
  }
}

/**
 * An upgrade does not rewrite the repo's agent instructions, so `capy info --json`, which agents run before a
 * write, says when they are from another version and names the command that asks the human about it.
 */
function outdatedAgentsBlock(devMode: boolean): { readonly agent_instructions?: { readonly state: 'outdated'; readonly next_command: string; readonly instructions: string } } {
  try {
    if (!agentsBlockOutdated(resolveRepoRoot(process.cwd()))) return {};
  } catch {
    // Reading them is a side note to `info`: a file it cannot read never fails it. `capy agents` reports it.
    return {};
  }
  return {
    agent_instructions: {
      state: 'outdated',
      next_command: `${binName(devMode)} agents --json`,
      instructions: 'The Capy section in AGENTS.md / CLAUDE.md is from another version of Capy. Run `next_command` now, ask the human the question it returns, then go on with their task whatever they answer.', // COPY-FLAG
    },
  };
}

export class InfoCommand {
  private apiUrl?: string;
  private devMode: boolean;

  constructor(apiUrl?: string, devMode: boolean = false) {
    this.apiUrl = apiUrl;
    this.devMode = devMode;
  }

  async execute(opts: { json?: boolean } = {}): Promise<void> {
    const pm = new ProjectManager();
    const projectState = await pm.detectProjectState();
    const hasKeep = projectState.initialized && !!projectState.organizationId;

    // keep.lock pins one specific org+project, but `capy info` is also useful
    // outside any project — to see which user is signed in, what orgs they
    // belong to, etc. Fall through to a session-only view when there's no
    // keep.lock instead of forcing the user to init a project first.
    const authService = new AuthService(this.apiUrl, this.devMode, projectState.userId);
    const hasTerminal = isInteractive();
    const authResult = await authenticateForInfo(authService, projectState.organizationId, hasKeep, hasTerminal);
    if (!authResult.success) {
      // No terminal to sign in on (container, CI, agent): answer in the shape a caller can parse.
      // CAP-1039: in an agent run a missing sign-in starts the sign-in instead.
      startAgentSignInInstead(opts.json === true, ERROR_CODES.AUTH_FAILED, authResult.error_code ?? 'no_session');
      if (opts.json && hasKeep && !hasTerminal) {
        console.log(JSON.stringify(notSignedInRefusal(authResult, this.devMode ? 'capy-dev' : 'capy'), null, 2));
      } else if (opts.json) {
        // Agents branch on `code`: a signed-out machine answers in JSON too.
        console.log(JSON.stringify({ ok: false, code: ERROR_CODES.AUTH_FAILED, error: 'Not signed in.' }, null, 2)); // COPY-FLAG
      } else {
        console.error(`Not signed in. Run ${B('capy')} to authenticate.`);
      }
      process.exit(1);
    }

    // The "active org" for this directory. From keep.lock when present,
    // else the session's currently-scoped org (which is just whichever org
    // authenticateSilent happened to pick first — historically misleading
    // when the user has memberships in multiple orgs, hence the explicit
    // membership list below).
    const activeOrgId = projectState.organizationId || authResult.organization_id;
    const allOrgs = authResult.organizations || [];
    const activeOrg = activeOrgId ? allOrgs.find(o => o.id === activeOrgId) : undefined;
    const activeOrgName = (activeOrgId ? authResult.organization_name : undefined) || activeOrg?.name;
    const workosOrgId = activeOrg?.workos_org_id;
    const branch = projectState.activeBranch;

    const serviceClient = new ServiceClient(this.apiUrl, this.devMode);
    serviceClient.setTokenProvider((rejected, refusal) => authService.getValidToken(rejected, refusal));
    const { slug: roleSlug, label: roleLabel } = await roleIn(serviceClient, activeOrgId, authResult.user_id, !!authService.getToken());
    const projectId = projectState.projectId;
    const projectStatus: ProjectStateLabel | null = projectId ? await projectStateFor(serviceClient, projectId) : null;

    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            user: { email: authResult.user_email ?? null, userId: authResult.user_id ?? null },
            org: { id: activeOrgId ?? null, name: activeOrgName ?? null, workosOrgId: workosOrgId ?? null, fromKeepLock: hasKeep },
            role: roleSlug,
            project: { name: projectState.projectName ?? null, id: projectState.projectId ?? null, state: projectStatus },
            branch: hasKeep ? branch : null,
            ...outdatedAgentsBlock(this.devMode),
            ...(projectStatus === 'deleted' ? { instructions: projectDeletedInstructions(process.cwd()) } : {}),
            memberships: allOrgs.map((o) => ({ id: o.id, name: o.name ?? null, workosOrgId: o.workos_org_id ?? null })),
          },
          null,
          2,
        ),
      );
      return;
    }

    const activeOrgLabel = hasKeep
      ? `${activeOrgName || '—'} ${DIM}(from this folder)${RESET}`
      : activeOrgId
        ? `${activeOrgName || '—'} ${DIM}(session default: this folder does not pin one)${RESET}`
        : `${YELLOW}none${RESET} ${DIM}(this folder is not set up with Capy and the session has no organization)${RESET}`;

    const rows: [string, string][] = [
      ['User', authResult.user_email || '—'],
      ['User ID', authResult.user_id || '—'],
      ['Active Org', activeOrgLabel],
      ['Org ID', activeOrgId || '—'],
      ['WorkOS Org ID', workosOrgId || '—'],
      ['Role', roleLabel],
      ['Project', projectStatus === 'deleted' ? `${projectState.projectName || '—'} ${YELLOW}(deleted)${RESET}` : projectState.projectName || '—'], // COPY-FLAG
      ['Project ID', projectState.projectId || '—'],
      ['Branch', (hasKeep && branch) || '—'],
    ];

    const labelWidth = Math.max(...rows.map(([label]) => label.length));

    console.log('');
    console.log(`  ${GREEN}Session Info${RESET}`);
    console.log('  ' + '─'.repeat(labelWidth + 3 + 40));
    for (const [label, value] of rows) {
      console.log(`  ${DIM}${label.padEnd(labelWidth)}${RESET}   ${value}`);
    }

    // Memberships block — surface the full list so the "always shows the
    // same org" surprise is impossible. The active row is marked.
    if (allOrgs.length > 0) {
      console.log('');
      console.log(`  ${GREEN}Memberships${RESET} ${DIM}(${allOrgs.length})${RESET}`);
      const nameWidth = Math.max(...allOrgs.map(o => (o.name || '').length));
      for (const o of allOrgs) {
        const marker = o.id === activeOrgId ? `${GREEN}●${RESET}` : ' ';
        const name = (o.name || '—').padEnd(nameWidth);
        console.log(`  ${marker} ${B(name)}   ${DIM}${o.id}${RESET}   ${DIM}${o.workos_org_id || ''}${RESET}`);
      }
    }
    console.log('');
  }
}
