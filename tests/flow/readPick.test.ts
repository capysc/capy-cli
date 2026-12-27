import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { hashValue } from '../../src/commands/statusCommand';
import { readPick } from '../../src/flow/readPick';
import type { SecretIndexRow } from '../../src/service/serviceClient';

const value = createHash('sha256').update('shared').digest('hex');
const pick = { project_id: 'a', branch: 'main', name: 'SHARED_KEY', value_hash: hashValue(value) };
const at = (project_id: string, branch: string) => ({ project_id, project_name: project_id, branch, protected: false, service: null });
const rows: readonly SecretIndexRow[] = [
  { name: 'SHARED_KEY', value_hash: pick.value_hash, users: [], locations: [at('a', 'main'), at('b', 'main')] },
  { name: 'SHARED_KEY', value_hash: 'f'.repeat(16), users: [], locations: [at('c', 'main')] },
];
const readable = (projects: Readonly<Record<string, string>>) => async ({ project_id }: { readonly project_id: string }) =>
  projects[project_id] === undefined ? { ok: false as const, code: 'FORBIDDEN' } : { ok: true as const, plaintext: projects[project_id] };

test('a value the person can read somewhere else is read there', async () => {
  expect(await readPick(pick, readable({ b: value }), async () => rows)).toBe(value);
});
test('the index is not needed when the picked place can be read', async () => {
  expect(await readPick(pick, readable({ a: value }), async () => { throw new Error('unused'); })).toBe(value);
});
test('a value of another secret with the same name is never used, and the refusal says what went wrong', async () => {
  await expect(readPick(pick, readable({ c: 'other' }), async () => rows)).rejects.toMatchObject({ code: 'VALUE_UNAVAILABLE' });
  // The old value still in project b is not used once the picked place has a newer one.
  await expect(readPick(pick, readable({ a: 'changed', b: value }), async () => rows)).rejects.toMatchObject({ code: 'SECRET_VALUE_MOVED' });
  await expect(readPick(pick, readable({}), async () => { throw new Error('offline'); })).rejects.toMatchObject({ code: 'VALUE_UNAVAILABLE' });
});
