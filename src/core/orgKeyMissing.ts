import { binName } from '../commands/binName';

/**
 * What a run says when the person is signed in to an organization but this device holds none of its keys. Shared by
 * the terminal and agent paths. CAP-1039: this is not a sign-in problem, so its code is ORG_KEYS_MISSING and its next
 * step is `capy pair`, which brings the organization's keys here (redeeming an invite does too).
 */
export function orgKeyMissingMessage(orgName: string | undefined, devMode: boolean = false): string {
  const bin = binName(devMode);
  const head = orgName === undefined ? 'This device has no encryption key for this project\'s organization.' : `You have access to "${orgName}" but no encryption key on this device.`;
  return `${head}\n\n` + // COPY-FLAG
    '  Bring the organization\'s key to this device with:\n\n' +
    `    ${bin} pair\n\n` +
    '  Someone in the organization approves it in Keep. If you were sent an invite code, run ' +
    `${bin} redeem <code> instead.`;
}

/** The next command of an ORG_KEYS_MISSING refusal: what an agent runs to bring the keys here. */
export function orgKeyMissingNextCommand(devMode: boolean = false): string {
  return `${binName(devMode)} pair --json`;
}
