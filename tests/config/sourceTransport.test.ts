import { afterEach, beforeEach, expect, test } from 'bun:test';
import { randomUUID } from 'crypto';
import { rmSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

const previous = process.env.CAPY_GLOBAL_DIR_NAME;
let dir: string;
beforeEach(() => { dir = `.capy-test-${randomUUID()}`; process.env.CAPY_GLOBAL_DIR_NAME = dir; });
afterEach(() => {
  rmSync(join(homedir(), dir), { recursive: true, force: true });
  if (previous === undefined) delete process.env.CAPY_GLOBAL_DIR_NAME; else process.env.CAPY_GLOBAL_DIR_NAME = previous;
});

test('the Transport the keys came from is kept per org and user, and cleared by a pairing that names none', async () => {
  const { clearSourceTransport, getSourceTransportPath, readSourceTransport, saveSourceTransport } = await import('../../src/config/globalConfig');
  const id = '11111111-1111-4111-8111-111111111111';
  expect(getSourceTransportPath('org_a', 'user_a')).toBe(join(homedir(), dir, 'orgs', 'org_a', 'users', 'user_a', 'transport.json'));
  expect(readSourceTransport('org_a', 'user_a')).toBeNull();
  saveSourceTransport('org_a', 'user_a', id);
  expect(readSourceTransport('org_a', 'user_a')).toBe(id);
  expect(readSourceTransport('org_b', 'user_a')).toBeNull();
  saveSourceTransport('org_a', 'user_a', 'not-a-uuid');
  expect(readSourceTransport('org_a', 'user_a')).toBe(id);
  clearSourceTransport('org_a', 'user_a');
  expect(readSourceTransport('org_a', 'user_a')).toBeNull();
});
