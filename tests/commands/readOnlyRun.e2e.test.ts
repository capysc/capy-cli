import { mock, spyOn, describe, test, expect, afterAll } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// ---------------------------------------------------------------------------
// CAP-303 regression — Daniel's incident, from Machine B's side, against the
// REAL filesystem stack (ProjectManager, FileManager, SyncEngine, real
// keep.lock bytes on disk). Only the network boundary (auth, service, key
// resolution) is mocked.
//
// The incident: `capy` on development fetched latest; the server's keep_file
// was main-flavored (last pusher never had dev entries); the client
// "self-heal" overwrote keep.lock with it before any user action — even a
// plain run + quit rewrote the file and nuked the dev pins.
// ---------------------------------------------------------------------------

const recordPrompt = mock((_questions: unknown) => undefined);

mock.module('../../src/auth/authService', () => ({
  AuthService: mock(() => ({
    setSessionUserId: mock(() => undefined),
    authenticateSilent: mock(() => Promise.resolve({
      success: true,
      organization_id: 'org-1',
      organization_name: 'Test Org',
      user_id: 'user-b',
      user_email: 'b@example.com',
      _auth_method: 'cached',
    })),
    authenticate: mock(() => Promise.resolve({ success: true, organization_id: 'org-1', user_id: 'user-b' })),
    getToken: mock(() => ({
      access_token: 't',
      refresh_token: 'r',
      expires_at: Date.now() + 3600000,
      organization_id: 'org-1',
      user_id: 'user-b',
    })),
  })),
}));

// The server's latest keep is main-flavored: the last pusher's keep.lock
// never had development entries.

mock.module('../../src/service/serviceClient', () => ({
  ServiceClient: mock(() => ({
    setTokenProvider: mock(() => undefined),
    getDecryptData: mock(() => Promise.resolve({
      env_content: '',
      decrypt_key: '',
      expires_at: new Date(Date.now() + 3600000).toISOString(),
      keep_hash: 'a'.repeat(64),
      latest_keep_hash: 'a'.repeat(64),
      keep_file: JSON.stringify(MAIN_FLAVORED_SERVER_KEEP),
    })),
    getSecrets: mock(() => Promise.resolve(null)),
    coDecrypt: mock(() => Promise.resolve({ plaintext: '' })),
    wrapOuterLayer: mock(() => Promise.resolve({ ciphertext: '' })),
    listBranches: mock(() => Promise.resolve([])),
  })),
}));

mock.module('../../src/crypto/keyResolver', () => {
  const actual = require('../../src/crypto/keyResolver');
  return {
    ...actual,
    resolveProjectKey: mock(async () => 'test-project-key'),
  };
});

mock.module('../../src/config/globalConfig', () => {
  const actual = require('../../src/config/globalConfig');
  return {
    ...actual,
    writeKeepCache: mock(() => undefined),
    fetchSecretsWithCache: mock(async () => null),
    readSecretsLocal: mock(() => null),
  };
});

mock.module('../../src/config/profileConfig', () => {
  const actual = require('../../src/config/profileConfig');
  return { ...actual, isLocalOnly: () => false };
});

mock.module('inquirer', () => ({
  default: {
    prompt: mock((questions: unknown) => {
      recordPrompt(questions);
      return Promise.resolve({ action: 'skip' });
    }),
    Separator: class Separator { constructor() {} },
  },
}));

mock.module('../../src/ui/spinner', () => ({
  default: (_text: string) => ({
    start: () => ({
      fail: mock(() => undefined),
      succeed: mock(() => undefined),
      stop: mock(() => undefined),
      text: '',
    }),
  }),
}));

afterAll(() => { mock.restore(); });

import { CapyCommand } from '../../src/commands/capyCommand';
import { FileManager, serializeKeep } from '../../src/files/fileManager';
import { ProjectManager } from '../../src/core/projectManager';
import { hashValue } from '../../src/sync/compareSecrets';
import type { KeepFile } from '../../src/types/index';

const LOCAL_VALUES = { API_KEY: 'dev-api', DB_URL: 'dev-db' };
const LOCAL_KEEP: KeepFile = {
  version: '3.0',
  org_id: 'org-1',
  project_id: 'proj-1',
  project_name: 'demo',
  variables: {
    API_KEY: [{ resource_id: 'r-dev-api', branch: 'development', value_hash: hashValue(LOCAL_VALUES.API_KEY) }],
    DB_URL: [{ resource_id: 'r-dev-db', branch: 'development', value_hash: hashValue(LOCAL_VALUES.DB_URL) }],
  },
};

const MAIN_FLAVORED_SERVER_KEEP = {
  version: '3.0',
  org_id: 'org-1',
  project_id: 'proj-1',
  project_name: 'demo',
  variables: {
    API_KEY: [{ resource_id: 'r-main-api', branch: 'main', value_hash: 'h-main-api' }],
  },
};

const projectState = {
  initialized: true,
  hasKeepFile: true,
  hasEnvFile: false,
  projectName: 'demo',
  organizationId: 'org-1',
  projectId: 'proj-1',
  activeBranch: 'development',
  userId: 'user-b',
};

async function withFolder(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'capy-readonly-'));
  const originalDirectory = process.cwd();
  const log = spyOn(console, 'log').mockImplementation(() => {});
  recordPrompt.mockClear();
  process.chdir(dir);
  try {
    await run(dir);
  } finally {
    process.chdir(originalDirectory);
    log.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('CAP-303: read-only run cannot rewrite keep.lock (e2e, real FS)', () => {
  test('declining a real difference keeps both development baselines when the server keep is main-flavored', () =>
    withFolder(async (dir) => {
      execFileSync('git', ['init', '--quiet', dir]);
      const files = new FileManager(dir);
      files.writeKeepFile(LOCAL_KEEP);
      execFileSync('git', ['-C', dir, 'add', '--', 'keep.lock']);
      files.writeEncryptedEnvFile(LOCAL_VALUES, 'test-project-key', undefined, LOCAL_KEEP, 'development');
      const project = new ProjectManager(dir);
      project.writeActiveBranch('development');
      const locations = ['keep.lock', '.capy/keep.lock', '.env'];
      const before = locations.map((file) => readFileSync(join(dir, file), 'utf8'));

      const cmd = new CapyCommand();
      await (cmd as any).syncProject({ ...projectState, hasEnvFile: true });

      expect(recordPrompt.mock.calls).toHaveLength(1);
      expect(locations.map((file) => readFileSync(join(dir, file), 'utf8'))).toEqual(before);
      expect(project.readKeepFile()?.variables).toEqual(LOCAL_KEEP.variables);
    }),
  );

  test('bootstrap: a MISSING keep.lock is reconstructed from the server keep', () =>
    withFolder(async (dir) => {
      new ProjectManager(dir).writeActiveBranch('development');
      expect(existsSync(join(dir, 'keep.lock'))).toBe(false);

      const cmd = new CapyCommand();
      await (cmd as any).syncProject({ ...projectState, hasKeepFile: false });

      expect(readFileSync(join(dir, 'keep.lock'), 'utf-8')).toBe(serializeKeep(MAIN_FLAVORED_SERVER_KEEP));
    }),
  );
});
