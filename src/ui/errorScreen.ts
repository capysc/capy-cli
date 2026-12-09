import { CapyError, ERROR_CODES } from '../types/index';
import { startAgentSignInForError } from '../auth/agentSignIn';
import { noTerminalTyped } from '../core/requestedOrg';
import { scrub } from '../utils/scrub';
import { isMembershipRevokedError } from '../errors/membershipRevoked';
import { keepLockProject } from '../errors/projectDeleted';
import { isDevBuild } from '../config/prodPins';

const grey = (s: string) => `\x1b[90m${s}\x1b[0m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;

interface ErrorContext {
  projectName?: string;
  projectId?: string;
  branch?: string;
}

/**
 * Render a user-friendly error screen for a CapyError.
 * Returns the formatted string to print (does not print itself).
 */
export function renderError(
  error: any,
  context: ErrorContext = {},
  env: NodeJS.ProcessEnv = process.env,
): string {
  // Handle Ctrl+C
  if (error?.name === 'ExitPromptError') {
    return '';
  }

  // Handle CapyError with specific layouts
  if (error instanceof CapyError) {
    switch (error.code) {
      case ERROR_CODES.AUTH_FAILED:
        return renderAuthFailed(error);
      case ERROR_CODES.PERMISSION_DENIED:
        // Being kicked and being denied are different sentences to read, and
        // the first was UNREACHABLE: its check lived in `renderServiceError`
        // behind `status === 403`, but a 403 is thrown as PERMISSION_DENIED
        // and never arrives there. Nobody has seen the "Access revoked" page.
        return isMembershipRevokedError(error)
          ? renderMembershipRevoked()
          : renderPermissionDenied(error, context);
      case ERROR_CODES.NETWORK_ERROR:
        return renderNetworkError(error, env);
      case ERROR_CODES.SERVICE_ERROR:
        return renderServiceError(error, context);
      // Each of these used to be a sentence this file matched against inside
      // `renderServiceError`. `classifyResponse` decides them at the boundary
      // now, so they are ordinary cases in the same switch as everything else.
      case ERROR_CODES.PROJECT_NOT_FOUND:
        return renderProjectNotFound(context);
      // CAP-729: a deleted project is not a missing one. It has its own screen so the "recreate" advice above can never reach it.
      case ERROR_CODES.PROJECT_DELETED:
        return renderProjectDeleted(context);
      case ERROR_CODES.BRANCH_NOT_FOUND:
        return renderBranchNotFound(error);
      case ERROR_CODES.INVALID_FORMAT:
        return renderInvalidFormat(error);
      case ERROR_CODES.NO_KEEP_FILE:
        return renderNoKeepFile();
      case ERROR_CODES.QUOTA_EXCEEDED:
        return renderQuotaExceeded(error);
      // The local-state refusals, one switch on one code.
      case ERROR_CODES.NO_ACTIVE_BRANCH:
        return renderNoActiveBranch();
      case ERROR_CODES.NO_MANAGED_KEYS:
        return renderNoManagedKeys();
      case ERROR_CODES.NO_VARIABLES:
        return renderNoVariables();
      case ERROR_CODES.VARIABLE_NOT_FOUND:
        return renderVariableNotFound(error);
      case ERROR_CODES.NO_CONNECTORS:
        return renderNoConnectors();
      case ERROR_CODES.DEV_LIVE_FIREWALL:
        return renderDevLiveFirewall(error);
      default:
        return renderGeneric(error);
    }
  }

  // Unknown error
  const msg = error?.message || 'An unexpected error occurred';
  return `\n  ${msg}\n`;
}

/**
 * End the run on the failure: print it, then exit 1.
 *
 * Async because every call site awaits it; the exit code is the contract.
 */
export async function displayErrorAndExit(
  error: any,
  context: ErrorContext = {},
): Promise<never> {
  if (error?.name === 'ExitPromptError') {
    process.exit(0);
  }
  // CAP-1039: an agent run that ends on a missing sign-in starts the sign-in instead.
  startAgentSignInForError(noTerminalTyped(), error);

  // CAP-980: no plaintext in an error. The message may be one Capy did not write (an API, a platform CLI, JSON.parse).
  const output = renderError(error, context);
  if (output) console.log(scrub(output));

  process.exit(1);
}

function renderAuthFailed(error: CapyError): string {
  const detail = error.details?.detail || error.message;
  const lines = [
    '',
    `  ${bold('Authentication failed')}`,
    `  ${grey(detail)}`,
    '',
    `  Try:`,
    `    1. Run ${bold('capy')} again to re-authenticate`,
    `    2. Check your internet connection`,
    `    3. Verify your account at ${grey('https://capy.sc')}`,
    `    4. If you're the org owner, run ${bold('capy decrypt')} to decrypt offline with your seed phrase`,
    '',
  ];
  return lines.join('\n');
}

function renderPermissionDenied(error: CapyError, ctx: ErrorContext): string {
  const variable = error.details?.variable;

  // Wrong decryption key — branch on the typed code, never message text (Rule 4).
  if (error.code === ERROR_CODES.DECRYPT_KEY_MISMATCH || error.details?.cause?.code === ERROR_CODES.DECRYPT_KEY_MISMATCH) {
    const lines = [
      '',
      `  ${bold('Cannot decrypt secrets')}`,
      variable ? `  ${grey(`Variable: ${variable}`)}` : '',
      '',
      `  These secrets were encrypted with a different project's key.`,
      `  This usually happens when:`,
      `    - The project was re-initialized to a different org`,
      `    - This folder's Capy setup was reset without clearing .env`,
      '',
      `  To fix:`,
      `    1. Delete ${bold('.env')} and run ${bold('capy')} to pull fresh secrets`,
      `    2. Or restore .env from your ${bold('.env.pre-capy.old')} backup`,
      '',
    ];
    return lines.filter(l => l !== '').join('\n') + '\n';
  }

  const lines = [
    '',
    `  ${bold('Permission denied')}`,
    `  You do not have access to ${ctx.branch ? `this branch (${ctx.branch})` : 'these secrets'}.`,
    '',
    `  Contact your project admin to get access.`,
    '',
    `  If you are trying to log into another computer, run ${bold('capy transport')}`,
    `  where you have an initialized account and copy the redeem code to this`,
    `  computer. If you don't have access to that computer, you can alternately`,
    `  get a team member to send you an invite.`,
    '',
  ];
  return lines.join('\n');
}

function renderNetworkError(error: CapyError, env: NodeJS.ProcessEnv): string {
  // The localhost hint belongs to the dev build only; the prod build has no local service.
  const devHint = isDevBuild(env) ? ` ${grey('(capy-dev: http://localhost:3000)')}` : '';
  const lines = [
    '',
    `  ${bold('Connection failed')}`,
    `  ${grey(`Could not reach the ${bold('Capy')} service.`)}`,
    '',
    `  Check:`,
    `    1. Your internet connection`,
    `    2. The service is running${devHint}`,
    `    3. A firewall, antivirus or proxy is not blocking the connection`, // COPY-FLAG
    '',
    `  If you're the org owner, run ${bold('capy decrypt')} to decrypt secrets offline with your seed phrase.`,
    '',
  ];
  return lines.join('\n');
}

function renderServiceError(error: CapyError, ctx: ErrorContext): string {
  const status = error.details?.status;
  const serverMsg = error.details?.data?.error || error.message;

  // Generic service error — everything specific is now its own code, handled
  // in the switch above.
  const lines = [
    '',
    `  ${bold('Service error')}${status ? grey(` (${status})`) : ''}`,
    `  ${serverMsg}`,
    '',
  ];
  return lines.join('\n');
}

function renderMembershipRevoked(): string {
  const lines = [
    '',
    `  ${bold('Access revoked')}`,
    `  ${grey('You are no longer a member of this organization.')}`,
    '',
    `  To regain access, ask an org admin to re-invite you.`,
    '',
  ];
  return lines.join('\n') + '\n';
}

function renderProjectNotFound(ctx: ErrorContext): string {
  const lines = [
    '',
    `  ${bold('Project not found')}`,
    ctx.projectName ? `  ${grey(`Project "${ctx.projectName}" does not exist on the server.`)}` : '',
    ctx.projectId ? `  ${grey(`ID: ${ctx.projectId}`)}` : '',
    '',
    `  This can happen when:`,
    `    - The database was reset`,
    `    - The project was deleted`,
    `    - This folder's Capy setup is from a different environment`,
    '',
    `  To fix:`,
    `    Run ${bold('capy')}: it offers to recreate the project.`,
    '',
  ];
  return lines.filter(l => l !== '').join('\n') + '\n';
}

/**
 * CAP-729: the folder's project was deleted (HTTP 410, code `PROJECT_DELETED`).
 *
 * Tells the person how to get it back and nothing else: it never offers to
 * create a new project in its place and never touches keep.lock. The project is
 * named from the caller's context, else from keep.lock (read only).
 *
 * COPY-FLAG: every string here is a minimal-neutral placeholder.
 */
function renderProjectDeleted(ctx: ErrorContext): string {
  const fromLock = ctx.projectName !== undefined && ctx.projectId !== undefined ? undefined : keepLockProject(process.cwd());
  const name = ctx.projectName ?? fromLock?.name;
  const id = ctx.projectId ?? fromLock?.id;
  const target = id ?? name ?? '<project>';
  const lines = [
    '',
    `  ${bold('Project deleted')}`, // COPY-FLAG
    name ? `  ${grey(`Project "${name}" was deleted.`)}` : '', // COPY-FLAG
    id ? `  ${grey(`ID: ${id}`)}` : '', // COPY-FLAG
    '',
    `  To restore it, an organization owner or admin runs:`, // COPY-FLAG
    `    ${bold(`capy project restore ${target}`)}`,
    '',
    `  ${grey('Only an owner or admin can restore a project.')}`, // COPY-FLAG
    '',
  ];
  return lines.filter(l => l !== '').join('\n') + '\n';
}

function renderBranchNotFound(error: CapyError): string {
  const lines = [
    '',
    `  ${bold('Branch not found')}`,
    // Display only: the server's sentence names the branch, and showing it is
    // the whole value. Nothing here reads it.
    `  ${grey(error.details?.data?.error || error.message)}`,
    '',
    `  Run ${bold('capy branch')} to see available branches.`,
    '',
  ];
  return lines.join('\n');
}

function renderInvalidFormat(error: CapyError): string {
  const lines = [
    '',
    `  ${bold('Invalid file format')}`,
    `  ${grey(error.message)}`,
    '',
    `  Restore the file from Git if you can, then run ${bold('capy')} to re-sync.`,
    '',
  ];
  return lines.join('\n');
}

function renderNoKeepFile(): string {
  const lines = [
    '',
    `  ${bold('This folder is not set up with Capy yet')}`,
    '',
    `  Run ${bold('capy')} here to set it up.`,
    '',
  ];
  return lines.join('\n');
}

function renderNoActiveBranch(): string {
  const lines = [
    '',
    `  ${bold('No active branch')}`,
    `  ${grey('Nothing here records which branch this directory is on.')}`,
    '',
    `  Run ${bold('capy')} to select a branch.`,
    '',
  ];
  return lines.join('\n');
}

function renderNoManagedKeys(): string {
  const lines = [
    '',
    `  ${bold('No managed keys to rotate on this branch')}`,
    `  ${grey('Rotation goes through the provider, so a variable has to be linked to one first.')}`,
    '',
    `  Connect one with ${bold('capy connect <provider>')}, or run ${bold('capy rotate')} to set up an existing var.`,
    '',
  ];
  return lines.join('\n');
}

function renderNoVariables(): string {
  const lines = [
    '',
    `  ${bold('No variables on this branch yet')}`,
    '',
    `  Add one to ${bold('.env')} and run ${bold('capy')}, or run ${bold('capy connect <provider>')}.`,
    '',
  ];
  return lines.join('\n');
}

function renderVariableNotFound(error: CapyError): string {
  const variable = error.details?.variable;
  const branch = error.details?.branch;
  // Display only — the caller already decided this case on the code.
  const available: string[] = error.details?.available ?? [];
  const lines = [
    '',
    `  ${bold('Variable not found')}`,
    `  ${bold(String(variable))} is not in your environment on branch ${String(branch)}.`,
    ...(available.length > 0 ? [`  ${grey(`Available: ${available.join(', ')}`)}`] : []),
    '',
    available.length > 0
      ? `  Add it to ${bold('.env')} and run ${bold('capy')}, or pick one of the names above.`
      : `  Add it to ${bold('.env')} and run ${bold('capy')}.`,
    '',
  ];
  return lines.join('\n');
}

function renderNoConnectors(): string {
  const lines = [
    '',
    `  ${bold('No connectors are registered')}`,
    `  ${grey('This build has no third-party integration to promote a variable to.')}`,
    '',
  ];
  return lines.join('\n');
}

function renderDevLiveFirewall(error: CapyError): string {
  // Two facts, told apart on a structured flag rather than on the sentence:
  // one live key stopped a single rotation, or every managed key was live and
  // the run has nothing left to do.
  const nothingLeft = error.details?.nothingLeft === true;
  const variables: string[] = error.details?.variables ?? [];
  const lines = nothingLeft
    ? [
        '',
        `  ${bold('Nothing to rotate')}`,
        `  ${grey('All managed keys on this branch are live-mode.')}`,
        '',
        `  ${bold('capy-dev')} never touches a live credential. Use the production ${bold('capy')} binary.`,
        '',
      ]
    : [
        '',
        `  ${bold('Live mode is not allowed in capy-dev')}`,
        `  ${grey(`${String(variables[0])} is configured for live mode.`)}`,
        '',
        `  Rotate cannot run via ${bold('capy-dev')}. Use the production ${bold('capy')} binary.`,
        '',
      ];
  return lines.join('\n');
}

/**
 * Headline + call to action per quota kind. Extracted as early returns rather
 * than reassigned bindings so each kind reads as one complete answer.
 */
function quotaCopyFor(kind: unknown, limit: unknown): { headline: string; cta: string } {
  const suffix = limit ? grey(` (${limit}/org)`) : '';
  if (kind === 'organization') {
    return {
      headline: 'Upgrade required',
      cta: 'Upgrade to add organizations',
    };
  }
  if (kind === 'project') {
    return {
      headline: `Project limit reached${suffix}`,
      cta: 'Upgrade your plan for more projects',
    };
  }
  return {
    headline: `Member limit reached${suffix}`,
    cta: 'Upgrade your plan to invite more members',
  };
}

function renderQuotaExceeded(error: CapyError): string {
  const kind = error.details?.kind;
  const limit = error.details?.limit;
  const upgradeUrl = error.details?.upgrade_url || 'https://admin.capy.sc/billing';

  // Creating an org is a PAYWALL now, not a hard rule (CAP-550/CAP-592 — it
  // is gated on the Team tier). This branch used to return early WITHOUT the
  // upgrade URL, so the paid gate reached the user with no way to pay.
  // Vince, 2026-08-30: it should prompt them to pay. Falls through to the
  // shared paywall render below.
  //
  // COPY-FLAG: headlines and CTAs here are minimal-neutral placeholders.
  // "Capy Business" was the single paid tier and is retired under the
  // Free/Solo/Team model. Vince approved the SERVICE strings on 2026-08-30
  // and the behaviour, not this wording.
  const { headline, cta } = quotaCopyFor(kind, limit);
  const lines = [
    '',
    `  ${bold(headline)}`,
    `  ${grey(error.message)}`,
    '',
    `  ${cta}:`,
    `    ${upgradeUrl}`,
    '',
  ];
  return lines.join('\n');
}

function renderGeneric(error: CapyError): string {
  const lines = [
    '',
    `  ${error.message}`,
    '',
  ];
  return lines.join('\n');
}
