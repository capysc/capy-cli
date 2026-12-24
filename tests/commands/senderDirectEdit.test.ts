import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SyncEngine } from '../../src/sync/syncEngine';
import { withHarness, DEV_CLI, BRANCH, type Harness } from '../helpers/pipedHarness';

// Reproduce a previous connector save in the throwaway checkout and mock service.
function linkSender(h: Harness) {
  const path = join(h.root, 'store.json');
  const store = JSON.parse(readFileSync(path, 'utf8'));
  const prior = store.keep;
  const blob = store.blobs[SyncEngine.computeKeepHash(prior, BRANCH)];
  const connector = {
    provider: 'postcards', label: 'Postcards', source: 'contact', account_id: randomUUID(), mode: 'api',
    definition_id: randomUUID(), definition_version: 2, definition_hash: 'a'.repeat(64),
    created_at: 1700000000, fingerprint: 'hidden',
  } as const;
  const sender = { ...prior.variables.PROOF_REVIEWER[0], connector };
  const keep = { ...prior, variables: { ...prior.variables, PROOF_REVIEWER: [sender] } };
  const blobs = { ...store.blobs, [SyncEngine.computeKeepHash(keep, BRANCH)]: blob };
  writeFileSync(path, JSON.stringify({keep, blobs}));
  writeFileSync(join(h.project, 'keep.lock'), JSON.stringify(keep));
}

for (const linked of [false, true]) {
  test('direct contact edit preserves the print permit without provider access, linked=' + linked, async () => {
    await withHarness(async h => {
      const edit = (name: string, value: string) =>
        h.run(['edit', name, '--json'], value, DEV_CLI, { CAPY_API_URL: h.apiUrl, CAPY_GLOBAL_DIR_NAME: '.capy', CAPY_BIN_NAME: 'capy' });
      const key = randomUUID();
      expect((await edit('PRINT_PERMIT', key)).code).toBe(0);
      expect((await edit('PROOF_REVIEWER', 'first@print.example.test')).code).toBe(0);
      if (linked) linkSender(h);
      const before = h.requests().length;
      const result = await edit('PROOF_REVIEWER', 'second@print.example.test');
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, name: 'PROOF_REVIEWER', action: 'updated' });
      expect(result.stderr).toBe('');
      expect(h.envValue('PROOF_REVIEWER')).toBe('second@print.example.test');
      expect(h.envValue('PRINT_PERMIT') === key).toBeTrue();
      const paths = h.requests().slice(before).map(r => r.path);
      expect(paths.some(path => /connector|conversation|oauth|\/kb\//.test(path))).toBeFalse();
    });
  }, 20000);
}
