import { binName } from '../commands/binName';

/** CAP-1035/CAP-1039 (spec 3t): the command that signs in from another device, through the device grant with the paste-back code. */
export function signInCommand(devMode: boolean = false): string {
  return `${binName(devMode)} --remote`;
}

/** CAP-1039: every sign-in remedy, naming the binary this run was started as. COPY-FLAG */
export function signInRemedy(devMode: boolean = false): string {
  return `Run \`${signInCommand(devMode)}\` to sign in from another device.`;
}

/** CAP-1035: what a sign-in with nobody at a terminal says. No browser sign-in is started. COPY-FLAG */
export function signInWithLogin(devMode: boolean = false): string {
  return `Not signed in, and nobody is at a terminal to use the browser. ${signInRemedy(devMode)}`;
}

/** CAP-1063: the command that pairs this device again after it was revoked in Keep. */
export function pairCommandName(devMode: boolean = false): string {
  return `${binName(devMode)} pair`;
}
