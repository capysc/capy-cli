/**
 * `hasAnyUsableOrgKeys` answers "does this machine already hold a usable local organization key?" from the key files
 * on disk alone, under the layout `globalConfig.ts` owns: `orgs/<orgId>/` (single-user layout) and
 * `orgs/<orgId>/users/<userId>/`. A key needs BOTH `local.key` (32 bytes) and `key.enc` (JSON with a non-empty
 * `encrypted_master_key`) — the same pair `capy transport` reads.
 */
import { mock, describe, test, expect, beforeEach, afterAll } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';

const tempHome = mkdtempSync(join(require('os').tmpdir(), 'capy-any-keys-'));
mock.module('os', () => {
  const actual = require('os');
  return { ...actual, homedir: () => tempHome };
});

afterAll(() => {
  mock.restore();
  rmSync(tempHome, { recursive: true, force: true });
});

const { hasAnyUsableOrgKeys, hasUsableOrgKeys, getGlobalCapyDir, getLocalRootPath, getOrgKeyPath, saveLocalRoot, writeOrgKeyFileRaw } = await import('../../src/config/globalConfig');

const KEY_ENC = JSON.stringify({ version: '2.0', encrypted_master_key: 'blob', wrapping_method: 'local_root' });

describe('hasAnyUsableOrgKeys', () => {
  beforeEach(() => {
    rmSync(getGlobalCapyDir(), { recursive: true, force: true });
  });

  test('false when the capy home does not exist at all', () => {
    expect(hasAnyUsableOrgKeys()).toBe(false);
  });

  test('false when orgs/ exists but is empty', () => {
    mkdirSync(join(getGlobalCapyDir(), 'orgs'), { recursive: true });
    expect(hasAnyUsableOrgKeys()).toBe(false);
  });

  test('true for a per-user key pair', () => {
    saveLocalRoot('org-1', Buffer.alloc(32, 1), 'user-1');
    writeOrgKeyFileRaw('org-1', KEY_ENC, 'user-1');
    expect(hasAnyUsableOrgKeys()).toBe(true);
  });

  test('true for the legacy layout with no users/ directory', () => {
    saveLocalRoot('org-1', Buffer.alloc(32, 1));
    writeOrgKeyFileRaw('org-1', KEY_ENC);
    expect(hasAnyUsableOrgKeys()).toBe(true);
  });

  test('true when only one of several organizations and users has a complete pair', () => {
    saveLocalRoot('org-1', Buffer.alloc(32, 1), 'user-1');
    saveLocalRoot('org-2', Buffer.alloc(32, 2), 'user-1');
    writeOrgKeyFileRaw('org-2', KEY_ENC, 'user-1');
    expect(hasAnyUsableOrgKeys()).toBe(true);
  });

  test('false with local.key alone', () => {
    saveLocalRoot('org-1', Buffer.alloc(32, 1), 'user-1');
    expect(hasAnyUsableOrgKeys()).toBe(false);
  });

  test('false with key.enc alone', () => {
    writeOrgKeyFileRaw('org-1', KEY_ENC, 'user-1');
    expect(hasAnyUsableOrgKeys()).toBe(false);
  });

  test('false when local.key is not 32 bytes', () => {
    saveLocalRoot('org-1', Buffer.alloc(8, 1), 'user-1');
    writeOrgKeyFileRaw('org-1', KEY_ENC, 'user-1');
    expect(hasAnyUsableOrgKeys()).toBe(false);
  });

  test('false when key.enc is not JSON, has no blob, or an empty blob', () => {
    saveLocalRoot('org-1', Buffer.alloc(32, 1), 'user-1');
    writeOrgKeyFileRaw('org-1', 'not json', 'user-1');
    expect(hasAnyUsableOrgKeys()).toBe(false);
    writeOrgKeyFileRaw('org-1', '{}', 'user-1');
    expect(hasAnyUsableOrgKeys()).toBe(false);
    writeOrgKeyFileRaw('org-1', JSON.stringify({ encrypted_master_key: '' }), 'user-1');
    expect(hasAnyUsableOrgKeys()).toBe(false);
    writeOrgKeyFileRaw('org-1', 'null', 'user-1');
    expect(hasAnyUsableOrgKeys()).toBe(false);
  });

  test('stray files in orgs/ and users/ are not organizations or users', () => {
    mkdirSync(join(getGlobalCapyDir(), 'orgs', 'org-1', 'users'), { recursive: true });
    writeFileSync(join(getGlobalCapyDir(), 'orgs', 'stray.txt'), 'x');
    writeFileSync(join(getGlobalCapyDir(), 'orgs', 'org-1', 'users', 'stray.txt'), 'x');
    expect(hasAnyUsableOrgKeys()).toBe(false);
  });

  test('agrees with the paths the module owns', () => {
    saveLocalRoot('org-1', Buffer.alloc(32, 1), 'user-1');
    writeOrgKeyFileRaw('org-1', KEY_ENC, 'user-1');
    expect(getLocalRootPath('org-1', 'user-1').startsWith(join(getGlobalCapyDir(), 'orgs', 'org-1', 'users', 'user-1'))).toBe(true);
    expect(getOrgKeyPath('org-1', 'user-1').startsWith(join(getGlobalCapyDir(), 'orgs', 'org-1', 'users', 'user-1'))).toBe(true);
    expect(hasUsableOrgKeys('org-1', 'user-1')).toBe(true);
    expect(hasUsableOrgKeys('org-1', 'someone-else')).toBe(false);
  });
});
