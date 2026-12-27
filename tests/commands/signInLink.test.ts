/** CAP-1250: signed out, which one link each command hands back, from the real CLI. */
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildRedeemCode, generateInviteToken } from '../../src/crypto/inviteCrypto';

const root = join(import.meta.dir, '../..');
const invite = buildRedeemCode(generateInviteToken(), Buffer.alloc(120, 3).toString('base64'), 'org_1', Date.now() + 3_600_000);

function linkPath(args: readonly string[], withKeys: boolean): string {
  const home = mkdtempSync(join(tmpdir(), 'capy-sign-in-link-'));
  try {
    if (withKeys) {
      const keys = join(home, '.capy/orgs/org_1/users/user_1');
      mkdirSync(keys, { recursive: true });
      writeFileSync(join(keys, 'local.key'), Buffer.alloc(32, 7).toString('base64'));
      writeFileSync(join(keys, 'key.enc'), JSON.stringify({ encrypted_master_key: 'x' }));
    }
    const ran = spawnSync(process.execPath, ['--preload', join(root, 'tests/fixtures/noNetworkKeep.ts'), join(root, 'src/index.ts'), ...args], {
      cwd: home, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000,
      env: { ...process.env, HOME: home, CAPY_GLOBAL_DIR_NAME: '.capy', CAPY_TEST_NO_AGENT_SIGN_IN: '', CAPY_AGENT_SIGN_IN_CHILD: '' },
    });
    expect(ran.status).toBe(3);
    return new URL(/https:[^\s"]+[?]code=[^\s"]+/.exec(ran.stdout + ran.stderr)![0]).pathname;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test.each([
  ['capy --remote', ['--remote', '--json'], '/transport/pair', '/pair'],
  ['a command that needs a sign-in', ['info', '--json'], '/transport/pair', '/pair'],
  ['capy redeem, whose invite brings the keys', ['redeem', invite], '/pair', '/pair'],
  ['capy recover, whose phrase brings the keys', ['recover'], '/pair', '/pair'],
] as const)('%s', (_, args, withoutKeys, withKeys) => {
  expect(linkPath(args, false)).toBe(withoutKeys);
  expect(linkPath(args, true)).toBe(withKeys);
});
