import { refuseDryRunUnsupported, refusePiped } from '../commands/pipedValue';
import { ERROR_CODES } from '../types/index';

/** Help text of the root `--remote` option. */
export const REMOTE_OPTION_DESCRIPTION = 'sign in from another device with a link and a code, for a machine with no browser'; // COPY-FLAG

/**
 * `--remote` is a root option, so Commander also accepts it in front of a subcommand (`capy --remote status`), where it
 * would do nothing. It is refused there, and under `--dry-run` (a sign-in cannot be previewed), before any handler runs.
 * `commandPath` is the action command's path from the root: empty for bare `capy`.
 */
export function refuseMisplacedRemoteFlag(commandPath: string, opts: { readonly json?: unknown; readonly dryRun?: unknown }): void {
  const json = opts.json === true;
  if (commandPath !== '') {
    refusePiped(json, ERROR_CODES.REMOTE_FLAG_BARE_ONLY, '--remote works only on its own: capy --remote. Nothing was run.'); // COPY-FLAG
  }
  if (opts.dryRun === true) {
    refuseDryRunUnsupported(json, "--dry-run isn't available for capy --remote: it can't preview a sign-in. Nothing was changed."); // COPY-FLAG
  }
}
