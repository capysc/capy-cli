/**
 * CAP-979: discovery's stage of deploy.json, kept apart from the setup summary (CAP-981: code that writes deploy.json
 * never imports it). The kinds come from the validated findings; the repo comes from the folder's origin remote.
 */
import { addMinimalTargets } from './config';
import { originRemoteUrl } from './git';
import { parseRemote } from './githubApi';

export function recordMinimalTargets(cwd: string, kinds: readonly string[], branch: string): void {
  const url = originRemoteUrl(cwd);
  const remote = url === null ? null : parseRemote(url);
  addMinimalTargets(cwd, kinds, branch, remote === null ? undefined : `${remote.owner}/${remote.name}`);
}
