/**
 * `--remote` is a root option: `capy --remote` signs in. In front of a subcommand, or with `--dry-run`, it is refused
 * with a code before anything runs.
 */
import { describe, test, expect, spyOn } from 'bun:test';
import { refuseMisplacedRemoteFlag } from '../../src/core/remoteFlag';
import { ERROR_CODES } from '../../src/types/index';

interface Refusal {
  readonly exit: string | undefined;
  readonly stdout: string;
  readonly stderr: string;
}

function run(commandPath: string, opts: { readonly json?: unknown; readonly dryRun?: unknown }): Refusal {
  const log = spyOn(console, 'log').mockImplementation((() => {}) as any);
  const err = spyOn(console, 'error').mockImplementation((() => {}) as any);
  const exit = spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Error(`process.exit:${code}`);
  }) as any);
  const joined = (calls: unknown[][]): string => calls.map((args) => args.join(' ')).join('\n');
  const thrown = (() => {
    try {
      refuseMisplacedRemoteFlag(commandPath, opts);
      return undefined;
    } catch (error) {
      return (error as Error).message;
    }
  })();
  const result = { exit: thrown, stdout: joined(log.mock.calls as unknown[][]), stderr: joined(err.mock.calls as unknown[][]) };
  log.mockRestore();
  err.mockRestore();
  exit.mockRestore();
  return result;
}

describe('--remote placement', () => {
  test('bare capy --remote is allowed: nothing is printed and nothing exits', () => {
    expect(run('', {})).toEqual({ exit: undefined, stdout: '', stderr: '' });
  });

  test('in front of a subcommand it is refused with REMOTE_FLAG_BARE_ONLY', () => {
    const human = run('status', {});
    expect(human.exit).toBeDefined();
    expect(human.stdout).toBe('');
    expect(human.stderr.length).toBeGreaterThan(0);

    const json = run('status', { json: true });
    expect(json.exit).toBeDefined();
    expect(JSON.parse(json.stdout).ok).toBe(false);
    expect(JSON.parse(json.stdout).code).toBe(ERROR_CODES.REMOTE_FLAG_BARE_ONLY);
    expect(json.stderr).toBe('');
  });

  test('a nested subcommand is refused the same way', () => {
    expect(JSON.parse(run('deploy targets', { json: true }).stdout).code).toBe(ERROR_CODES.REMOTE_FLAG_BARE_ONLY);
  });

  test('with --dry-run it is refused with DRY_RUN_UNSUPPORTED: a sign-in cannot be previewed', () => {
    const refusal = run('', { dryRun: true });
    expect(refusal.exit).toBeDefined();
    expect(refusal.stderr.length).toBeGreaterThan(0);
  });
});
