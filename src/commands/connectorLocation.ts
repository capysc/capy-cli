import { startAgentSignInInstead } from '../auth/agentSignIn';
import { ERROR_CODES } from '../types/index';
import { AuthService } from '../auth/authService';
import { ProjectManager } from '../core/projectManager';
import { FlowRuntimeError } from '../errors/flowRuntimeError';

// Match the active user and working project again at every privilege boundary.
export async function location(apiUrl: string, dev: boolean, offerSignIn = false) {
  const pm = new ProjectManager();
  const state = await pm.detectProjectState();
  const keep = pm.readKeepFile();
  const { organizationId: organization, projectId: project, activeBranch: branch } = state;
  if (
    !organization ||
    !project ||
    !branch ||
    pm.readActiveBranch() !== branch ||
    keep?.org_id !== organization ||
    keep.project_id !== project
  ) {
    throw new FlowRuntimeError('PROJECT_REQUIRED');
  }
  const auth = new AuthService(apiUrl, dev, state.userId);
  const user = await auth.authenticateSilent(organization);
  // Never trigger a new sign-in during a transfer or change the account on a scope mismatch.
  if (!user.success && offerSignIn) startAgentSignInInstead(true, ERROR_CODES.AUTH_FAILED, user.error_code);
  if (
    !user.success ||
    !user.user_id ||
    user.organization_id !== organization ||
    (state.userId && user.user_id !== state.userId)
  ) {
    throw new FlowRuntimeError('NOT_SIGNED_IN');
  }
  return { binding: { owner: user.user_id, organization, project, branch }, auth };
}
