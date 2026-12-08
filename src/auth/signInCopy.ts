import { binName } from '../commands/binName';

/** CAP-1035 (spec 3t): the command that signs in. Sign-in is the device grant with the paste-back code. */
export function signInCommand(devMode: boolean = false): string {
  return `${binName(devMode)} login`;
}

/** CAP-1035: every sign-in remedy, naming the binary this run was started as. COPY-FLAG */
export function signInRemedy(devMode: boolean = false): string {
  const login = signInCommand(devMode);
  return `Run \`${login}\` to sign in (agents: \`${login} --json\`).`;
}

/** CAP-1035: what a sign-in with nobody at a terminal says. No browser sign-in is started. COPY-FLAG */
export function signInWithLogin(devMode: boolean = false): string {
  return `Not signed in, and nobody is at a terminal to use the browser. ${signInRemedy(devMode)}`;
}
