/** CAP-1250: signed out, `capy flow guide <provider>` hands back the link this machine needs, never a dead end. */
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dir, '../..');

function guide(withKeys: boolean) {
  const home = mkdtempSync(join(tmpdir(), 'capy-guide-'));
  try {
    if (withKeys) {
      const keys = join(home, '.capy-guide/orgs/org_1/users/user_1');
      mkdirSync(keys, { recursive: true });
      writeFileSync(join(keys, 'local.key'), Buffer.alloc(32, 7).toString('base64'));
      writeFileSync(join(keys, 'key.enc'), JSON.stringify({ encrypted_master_key: 'x' }));
    }
    const ran = spawnSync(process.execPath, ['--preload', join(root, 'tests/flow/fixtures/fakeKeep.ts'), join(root, 'src/index-dev.ts'), 'flow', 'guide', 'example', '--json'], {
      cwd: home, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000,
      env: { ...process.env, HOME: home, CAPY_GLOBAL_DIR_NAME: '.capy-guide', CAPY_TEST_NO_AGENT_SIGN_IN: '', CAPY_AGENT_SIGN_IN_CHILD: '',
        CAPY_API_URL: 'https://staging-api.capy.sc', CAPY_KEEP_ORIGIN: 'https://staging-keep.capy.sc' },
    });
    return { status: ran.status, body: JSON.parse(ran.stdout) };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test.each([['no keys', false, '/transport/pair'], ['keys', true, '/pair']] as const)('with %s here, one link and the command to run again', (_, withKeys, path) => {
  const { status, body } = guide(withKeys);
  expect(status).toBe(3);
  expect(body.code).toBe('PAIR_APPROVAL_PENDING');
  expect(new URL(body.elicitation.url).pathname).toBe(path);
  expect(body.rerun).toContain('flow guide example --json');
});
