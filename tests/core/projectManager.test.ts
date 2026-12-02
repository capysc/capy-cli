import { mock, jest, describe, test, expect, beforeEach, afterAll } from 'bun:test';

const mockExistsSync = jest.fn();
const mockReadFileSync = jest.fn();
const mockWriteFileSync = jest.fn();
const mockUnlinkSync = jest.fn();
mock.module('fs', () => ({
  existsSync: mockExistsSync,
  readFileSync: mockReadFileSync,
  writeFileSync: mockWriteFileSync,
  mkdirSync: jest.fn(),
  unlinkSync: mockUnlinkSync,
}));

afterAll(() => { mock.restore(); });

import { join } from 'path';
import { ProjectManager } from '../../src/core/projectManager';
import { CapyError, ERROR_CODES, KeepFile } from '../../src/types/index';

describe('ProjectManager', () => {
  let projectManager: ProjectManager;
  const testRoot = '/test/project';

  beforeEach(() => {
    jest.clearAllMocks();
    projectManager = new ProjectManager(testRoot);
  });

  describe('detectProjectState', () => {
    test('should detect uninitialized project when no keep.lock file exists', async () => {
      mockExistsSync.mockImplementation((path) => {
        if (path === join(testRoot, 'keep.lock')) return false;
        if (path === join(testRoot, '.env')) return true;
        return false;
      });

      const state = await projectManager.detectProjectState();

      expect(state).toMatchObject({
        initialized: false,
        hasKeepFile: false,
        hasEnvFile: true,
        // No .env header, no .capy/branch, nothing synced — the branch is
        // unknown, never a fabricated 'development'.
        activeBranch: null,
      });
    });

    test('should detect initialized project with valid keep.lock file', async () => {
      const mockKeep: KeepFile = {
        version: '3.0',
        org_id: 'org_123',
        project_id: 'proj_456',
        project_name: 'test-project',
        variables: {}
      };

      mockExistsSync.mockImplementation((path) => {
        if (path === join(testRoot, 'keep.lock')) return true;
        if (path === join(testRoot, '.env')) return true;
        return false;
      });

      mockReadFileSync.mockReturnValue(JSON.stringify(mockKeep));

      const state = await projectManager.detectProjectState();

      expect(state).toMatchObject({
        initialized: true,
        hasKeepFile: true,
        hasEnvFile: true,
        projectName: 'test-project',
        organizationId: 'org_123',
        projectId: 'proj_456',
        activeBranch: null,
      });
    });

    test('should throw CapyError for invalid keep.lock file', async () => {
      mockExistsSync.mockImplementation((path) => {
        if (path === join(testRoot, 'keep.lock')) return true;
        return false;
      });

      mockReadFileSync.mockReturnValue('invalid json');

      await expect(projectManager.detectProjectState()).rejects.toThrow(CapyError);
      await expect(projectManager.detectProjectState()).rejects.toThrow("This folder's Capy project file could not be read.");
    });
  });

  describe('readKeepFile', () => {
    test('should return null when keep.lock file does not exist', () => {
      mockExistsSync.mockReturnValue(false);

      const result = projectManager.readKeepFile();

      expect(result).toBeNull();
    });

    test('should read and validate keep.lock file successfully (no .capy/ working copy)', () => {
      const mockKeep = {
        version: '3.0',
        org_id: 'org_123',
        project_id: 'proj_456',
        project_name: 'test-project',
        variables: {
          'API_KEY': {
            resource_id: 'res_789',
            local: 'abc12345',
          }
        }
      };

      // Only the tracked file exists — the common case for a project that
      // predates the .capy/keep.lock working copy, or a fresh git worktree.
      mockExistsSync.mockImplementation((path) => path === join(testRoot, 'keep.lock'));
      mockReadFileSync.mockReturnValue(JSON.stringify(mockKeep));

      const result = projectManager.readKeepFile();

      expect(result).toEqual(mockKeep);
      expect(mockReadFileSync).toHaveBeenCalledWith(join(testRoot, 'keep.lock'), 'utf-8');
    });

    test('prefers .capy/keep.lock over the tracked file when both exist', () => {
      const workingKeep = {
        version: '3.0',
        org_id: 'org_123',
        project_id: 'proj_456',
        project_name: 'test-project',
        variables: {},
      };

      mockExistsSync.mockReturnValue(true);
      mockReadFileSync.mockImplementation((path: string) =>
        path === join(testRoot, '.capy', 'keep.lock')
          ? JSON.stringify(workingKeep)
          : JSON.stringify({ ...workingKeep, project_name: 'stale-tracked-copy' }),
      );

      const result = projectManager.readKeepFile();

      expect(result).toEqual(workingKeep);
      expect(mockReadFileSync).toHaveBeenCalledWith(join(testRoot, '.capy', 'keep.lock'), 'utf-8');
    });

    test('falls back to the tracked file when .capy/keep.lock is absent', () => {
      const mockKeep = {
        version: '3.0',
        org_id: 'org_123',
        project_id: 'proj_456',
        project_name: 'test-project',
        variables: {},
      };

      mockExistsSync.mockImplementation((path) => path === join(testRoot, 'keep.lock'));
      mockReadFileSync.mockReturnValue(JSON.stringify(mockKeep));

      const result = projectManager.readKeepFile();

      expect(result).toEqual(mockKeep);
      expect(mockReadFileSync).toHaveBeenCalledWith(join(testRoot, 'keep.lock'), 'utf-8');
    });

    test('should throw CapyError for malformed JSON', () => {
      mockExistsSync.mockReturnValue(true);
      mockReadFileSync.mockReturnValue('invalid json');

      expect(() => projectManager.readKeepFile()).toThrow(CapyError);
      expect(() => projectManager.readKeepFile()).toThrow("This folder's Capy project file could not be read.");
    });

    test('should throw CapyError for missing required fields', () => {
      const invalidKeep = {
        version: '3.0',
        // Missing required fields
        project_name: 'test'
      };

      mockExistsSync.mockReturnValue(true);
      mockReadFileSync.mockReturnValue(JSON.stringify(invalidKeep));

      expect(() => projectManager.readKeepFile()).toThrow(CapyError);
    });

    test('should throw CapyError for invalid variables structure', () => {
      const invalidKeep = {
        version: '3.0',
        org_id: 'org_123',
        project_id: 'proj_456',
        project_name: 'test-project',
        variables: 'invalid' // Should be object
      };

      mockExistsSync.mockReturnValue(true);
      mockReadFileSync.mockReturnValue(JSON.stringify(invalidKeep));

      expect(() => projectManager.readKeepFile()).toThrow('Invalid variables structure');
    });
  });

  describe('getDefaultProjectName', () => {
    test('should generate clean project name from directory', () => {
      const manager = new ProjectManager('/path/to/My-Project_123');
      const name = manager.getDefaultProjectName();
      expect(name).toBe('my-project-123');
    });

    test('should handle special characters', () => {
      const manager = new ProjectManager('/path/to/My@Project#$%');
      const name = manager.getDefaultProjectName();
      expect(name).toBe('my-project');
    });

    test('should collapse multiple dashes', () => {
      const manager = new ProjectManager('/path/to/my---project');
      const name = manager.getDefaultProjectName();
      expect(name).toBe('my-project');
    });

    test('should remove leading and trailing dashes', () => {
      const manager = new ProjectManager('/path/to/-my-project-');
      const name = manager.getDefaultProjectName();
      expect(name).toBe('my-project');
    });

    test('should return fallback for invalid directory names', () => {
      const manager = new ProjectManager('/path/to/@#$%');
      const name = manager.getDefaultProjectName();
      expect(name).toBe('my-project');
    });

    test('should handle single character directories', () => {
      const manager = new ProjectManager('/path/to/a');
      const name = manager.getDefaultProjectName();
      expect(name).toBe('a');
    });
  });

  describe('validateKeepFile', () => {
    test('should validate required fields', () => {
      const validKeep = {
        version: '3.0',
        org_id: 'org_123',
        project_id: 'proj_456',
        project_name: 'test-project',
        variables: {}
      };

      expect(() => (projectManager as any).validateKeepFile(validKeep)).not.toThrow();
    });

    test('should throw for missing version', () => {
      const invalidKeep = {
        org_id: 'org_123',
        project_id: 'proj_456',
        project_name: 'test-project',
        variables: {}
      };

      expect(() => (projectManager as any).validateKeepFile(invalidKeep)).toThrow('Missing required field: version');
    });

    test('should throw for missing org_id', () => {
      const invalidKeep = {
        version: '3.0',
        project_id: 'proj_456',
        project_name: 'test-project',
        variables: {}
      };

      expect(() => (projectManager as any).validateKeepFile(invalidKeep)).toThrow('Missing required field: org_id');
    });

    test('should throw for invalid variables type', () => {
      const invalidKeep = {
        version: '3.0',
        org_id: 'org_123',
        project_id: 'proj_456',
        project_name: 'test-project',
        variables: 'not an object'
      };

      expect(() => (projectManager as any).validateKeepFile(invalidKeep)).toThrow('Invalid variables structure');
    });
  });

  describe('parseKeepFile', () => {
    test('should pass through v3 keep files', () => {
      const v3Keep = {
        version: '3.0',
        org_id: 'org_123',
        project_id: 'proj_456',
        project_name: 'test-project',
        variables: {
          API_KEY: [{ resource_id: 'res_abc', value_hash: 'hash123' }],
        }
      };

      const result = (projectManager as any).parseKeepFile(v3Keep);
      expect(result.version).toBe('3.0');
      expect(result.variables.API_KEY[0].resource_id).toBe('res_abc');
      expect(result.variables.API_KEY[0].value_hash).toBe('hash123');
    });
  });

  describe('file path utilities', () => {
    test('should return correct keep path', () => {
      const path = (projectManager as any).getKeepPath();
      expect(path).toBe(join(testRoot, 'keep.lock'));
    });

    test('should return correct env path', () => {
      const path = (projectManager as any).getEnvPath();
      expect(path).toBe(join(testRoot, '.env'));
    });
  });

  describe('readActiveBranch / writeActiveBranch', () => {
    const branchPath = join(testRoot, '.capy', 'branch');

    test('returns null when .capy/branch is missing — never invents a branch', () => {
      mockExistsSync.mockReturnValue(false);
      expect(projectManager.readActiveBranch()).toBeNull();
    });

    test('returns null when .capy/branch is empty', () => {
      mockExistsSync.mockImplementation((path) => path === branchPath);
      mockReadFileSync.mockReturnValue('   \n');
      expect(projectManager.readActiveBranch()).toBeNull();
    });

    test('returns the recorded branch, trimmed', () => {
      mockExistsSync.mockImplementation((path) => path === branchPath);
      mockReadFileSync.mockReturnValue('production\n');
      expect(projectManager.readActiveBranch()).toBe('production');
    });

    test('writes the branch name', () => {
      mockExistsSync.mockReturnValue(true);
      projectManager.writeActiveBranch('staging');
      expect(mockWriteFileSync).toHaveBeenCalledWith(
        branchPath, 'staging', { encoding: 'utf-8', mode: 0o600 },
      );
    });

    test('empty write clears the cache file instead of fabricating a name', () => {
      mockExistsSync.mockImplementation((path) => path === branchPath);
      projectManager.writeActiveBranch('  ');
      expect(mockWriteFileSync).not.toHaveBeenCalled();
      expect(mockUnlinkSync).toHaveBeenCalledWith(branchPath);
    });
  });

  describe('deriveActiveBranch', () => {
    const envPath = join(testRoot, '.env');
    const branchPath = join(testRoot, '.capy', 'branch');
    const syncStatePath = join(testRoot, '.capy', 'sync-state');
    const keepPath = join(testRoot, 'keep.lock');

    const setupFiles = (files: Record<string, string>) => {
      mockExistsSync.mockImplementation((path) => path in files);
      mockReadFileSync.mockImplementation((path) => {
        if (path in files) return files[path];
        throw new Error(`ENOENT: ${path}`);
      });
    };

    test('.env header wins — the secrets on disk define the branch (matrix row 3/4)', () => {
      setupFiles({
        [envPath]: '# capy:org_id=org_123\n# capy:project_id=proj_456\n# capy:branch=production\nAPI_KEY=capy:res:abc\n',
        [branchPath]: 'staging',
      });
      expect(projectManager.deriveActiveBranch()).toBe('production');
    });

    test('falls back to .capy/branch when .env has no header (matrix row 5/6)', () => {
      setupFiles({
        [branchPath]: 'staging',
      });
      expect(projectManager.deriveActiveBranch()).toBe('staging');
    });

    test('falls back to the sole synced branch in sync-state (matrix row 7)', () => {
      setupFiles({
        [syncStatePath]: JSON.stringify({
          last_sync: '2026-01-01T00:00:00Z',
          synced_variables: [],
          keep_hash: { production: 'h1' },
        }),
      });
      expect(projectManager.deriveActiveBranch()).toBe('production');
    });

    test('multiple synced branches are ambiguous → null', () => {
      setupFiles({
        [syncStatePath]: JSON.stringify({
          last_sync: '2026-01-01T00:00:00Z',
          synced_variables: [],
          keep_hash: { production: 'h1', staging: 'h2' },
        }),
      });
      expect(projectManager.deriveActiveBranch()).toBeNull();
    });

    test('falls back to the sole branch in keep.lock (matrix row 8, single-branch project)', () => {
      setupFiles({
        [keepPath]: JSON.stringify({
          version: '3.0',
          org_id: 'org_123',
          project_id: 'proj_456',
          project_name: 'test-project',
          variables: {
            API_KEY: [{ resource_id: 'r1', branch: 'production', value_hash: 'h1' }],
          },
        }),
      });
      expect(projectManager.deriveActiveBranch()).toBe('production');
    });

    test('nothing known → null, never a fabricated development branch', () => {
      setupFiles({});
      expect(projectManager.deriveActiveBranch()).toBeNull();
    });
  });

  describe('clearSyncStateUserId', () => {
    const syncStatePath = join(testRoot, '.capy/sync-state');

    test('drops user_id but preserves other fields', () => {
      mockExistsSync.mockImplementation((path) => path === syncStatePath);
      mockReadFileSync.mockReturnValue(JSON.stringify({
        last_sync: '2026-01-01T00:00:00Z',
        synced_variables: ['FOO'],
        user_id: 'user_abc',
        org_id: 'org_xyz',
        keep_hash: { development: 'h1' },
      }));

      const changed = projectManager.clearSyncStateUserId();
      expect(changed).toBe(true);

      expect(mockWriteFileSync).toHaveBeenCalledTimes(1);
      const [path, contents] = mockWriteFileSync.mock.calls[0];
      expect(path).toBe(syncStatePath);
      const parsed = JSON.parse(contents as string);
      expect(parsed.user_id).toBeUndefined();
      expect(parsed.org_id).toBe('org_xyz');
      expect(parsed.last_sync).toBe('2026-01-01T00:00:00Z');
      expect(parsed.synced_variables).toEqual(['FOO']);
      expect(parsed.keep_hash).toEqual({ development: 'h1' });
    });

    test('returns false when sync-state has no user_id (no rewrite)', () => {
      mockExistsSync.mockImplementation((path) => path === syncStatePath);
      mockReadFileSync.mockReturnValue(JSON.stringify({
        last_sync: '',
        synced_variables: [],
        org_id: 'org_xyz',
      }));

      const changed = projectManager.clearSyncStateUserId();
      expect(changed).toBe(false);
      expect(mockWriteFileSync).not.toHaveBeenCalled();
    });

    test('returns false when sync-state file is missing (no rewrite)', () => {
      mockExistsSync.mockReturnValue(false);

      const changed = projectManager.clearSyncStateUserId();
      expect(changed).toBe(false);
      expect(mockWriteFileSync).not.toHaveBeenCalled();
    });
  });
});