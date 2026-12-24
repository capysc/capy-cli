import { currentRelease } from '../config/connectorRelease';
import { parsePinnedRelease } from './definition';
import { pinnedExecutable } from './executable';
import { guidedEntry } from './guidedEntry';
import { oauthTool } from './oauthTool';
import { oauthProfile } from './oauthCapability';
import { terminalProfile } from './terminalCapability';
import { refuse } from './transportPolicy';
import { localTool, type Scope } from './localTool';
import type { Portable } from './exercise';

// The owner checks the authenticated conversation and its immutable request.
// No caller can supply commands, executable paths or endpoint policies here.
export type Execution = Readonly<{ access: string; expires: number; check: () => void }>;

export async function runnerFor(approved: Portable, scope: Scope, flow: Execution) {
  const { access, expires } = flow;
  const check = () => {
    flow.check();
    if (!Number.isSafeInteger(expires) || Date.now() >= expires || !currentRelease()) return refuse();
  };
  check();
  const release = parsePinnedRelease(approved.artifact, scope.hash);
  const { spec } = release;
  if (scope.hash !== approved.hash || scope.version !== spec.version ||
      (scope.mode === 'configure') !== (scope.fields.length === 0)) return refuse();
  const route = spec.access.find(item => item.id === access);
  const execution = { access, expires, check };
  if (route?.method === 'browser' && route.auth === 'client_sealed')
    return guidedEntry(release, scope, execution);
  if (route?.auth !== 'tool_login') return refuse();
  if (route.method === 'api' && oauthProfile(spec, access)) return oauthTool(release, scope, execution);
  const profile = route.method === 'cli' && terminalProfile(spec, access);
  if (!profile) return refuse();
  const tool = pinnedExecutable(profile);
  return localTool(release, scope, { ...execution, check: () => { check(); tool.check(); } }, tool.file);
}
