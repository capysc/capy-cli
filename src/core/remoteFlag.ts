/**
 * `capy --remote` (CAP-1039, spec 3t): sign this machine in from another device, through the device grant with the
 * paste-back code. With no keys here it asks for them too, in the same approval (CAP-1250). A person at a terminal can request sign-in explicitly. An agent never
 * needs to, because every `--json` run that stops for a missing sign-in starts the same grant by itself.
 */
import { Option } from 'commander';
import { refuseDryRunUnsupported, refusePiped } from '../commands/pipedValue';
import { ERROR_CODES } from '../types/index';
import { binName } from '../commands/binName';
import { isDevBuild } from '../config/prodPins';

/** Help text of the root `--remote` option. */
export const REMOTE_OPTION_DESCRIPTION = 'for a person at a terminal: sign in from another device by approving in Keep, then entering the one-time code Keep shows. If this device has no keys, the same approval sends them. Agents: do not sign in first; run the command you need with --json and it returns the right link'; // COPY-FLAG

/** The flags that answer a pending sign-in. Only bare `capy` has them, so a subcommand keeps its own. */
export function bareSignInOptions(): readonly Option[] {
  return [
    new Option('--wait', 'agent mode, with --remote: wait for the pending sign-in to be approved (returns only when something changes, up to 9 minutes: exits 3 with PAIR_CODE_REQUIRED once approved, PAIR_LINK_RENEWED with a new link when the old one expired, PAIR_STILL_WAITING at the 9-minute cap, or PAIR_EXPIRED with a question to start again; give it a tool timeout of at least 10 minutes; when it returns a link, show it and end your turn)'), // COPY-FLAG
    new Option('--code <code>', 'agent mode, with --remote --wait: the one-time code Keep shows the person who approved; ask them for it'), // COPY-FLAG
    new Option('--cancel', 'agent mode, with --remote: drop the pending sign-in'), // COPY-FLAG
    new Option('--title <text>', 'with --remote: short summary of why you are signing in, shown as the Keep heading (max 120 chars)'), // COPY-FLAG
    new Option('--description <text>', 'with --remote: what you will do once signed in, shown under it in Keep (max 600 chars)'), // COPY-FLAG
  ];
}

/**
 * `--remote` is a root option, so Commander also accepts it in front of a subcommand (`capy --remote status`), where it
 * would do nothing. It is refused there, and under `--dry-run` (a sign-in cannot be previewed), before any handler runs.
 * `commandPath` is the action command's path from the root: empty for bare `capy`.
 */
export function refuseMisplacedRemoteFlag(commandPath: string, opts: { readonly json?: unknown; readonly dryRun?: unknown }): void {
  const json = opts.json === true;
  if (commandPath !== '') {
    refusePiped(json, ERROR_CODES.REMOTE_FLAG_BARE_ONLY, `--remote works only on its own: ${binName(isDevBuild())} --remote. Nothing was run.`); // COPY-FLAG
  }
  if (opts.dryRun === true) {
    refuseDryRunUnsupported(json, `--dry-run isn't available for ${binName(isDevBuild())} --remote: it can't preview a sign-in. Nothing was changed.`); // COPY-FLAG
  }
}

/** The sign-in flags without `--remote`: they answer a sign-in, so they are refused on their own. */
export function refuseSignInFlagsWithoutRemote(opts: { readonly json?: unknown; readonly wait?: unknown; readonly code?: unknown; readonly cancel?: unknown; readonly title?: unknown; readonly description?: unknown }): void {
  const given = [opts.wait === true && '--wait', opts.code !== undefined && '--code', opts.cancel === true && '--cancel', opts.title !== undefined && '--title', opts.description !== undefined && '--description'].filter(Boolean);
  if (given.length === 0) return;
  refusePiped(opts.json === true, ERROR_CODES.REMOTE_FLAG_BARE_ONLY, `${given.join(', ')} works only with --remote: ${binName(isDevBuild())} --remote ${given[0]}. Nothing was run.`); // COPY-FLAG
}
