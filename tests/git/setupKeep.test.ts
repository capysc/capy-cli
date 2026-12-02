import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FileManager } from '../../src/files/fileManager';
import { ProjectManager } from '../../src/core/projectManager';
import { keepLockTracking, tracksKeepLock } from '../../src/git/keepTracking';
import { isCapyLine, commitInitialKeep, configureSetupTracking, gitignoreChanges } from '../../src/git/setupKeep';
import { git, makeRepo, makeRoot } from '../helpers/keepLockGit';

const root = makeRoot('capy-setup-tracking-');
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('effective tracking for a folder', () => {
  test('a plain folder can be initialized before Git exists', () => {
    const plain = join(root, 'plain');
    mkdirSync(plain);
    expect(keepLockTracking(plain)).toBe('unknown');
    configureSetupTracking(plain, false);
    expect(keepLockTracking(plain)).toBe('local');
    expect(tracksKeepLock(plain)).toBe(false);
    expect(readFileSync(join(plain, '.gitignore'), 'utf8').split('\n')).toContain('/keep.lock');
    git(plain, ['init', '-q']);
    expect(tracksKeepLock(plain)).toBe(false);
  });

  test('ignored root pins stay current when the working copy disappears', () => {
    const repo = makeRepo(root, 'pins');
    configureSetupTracking(repo, false);
    const fm = new FileManager(repo);
    const project = new ProjectManager(repo);
    const original = { version: '3.0', org_id: 'o', project_id: 'p', project_name: 'app', variables: {} };
    const updated = { ...original, variables: { API_KEY: [{ resource_id: 'r', value_hash: 'current' }] } };
    fm.writeKeepFile(original);
    fm.writeKeepFile(updated);
    expect(readFileSync(project.getKeepPath(), 'utf8')).toBe(readFileSync(project.getWorkingKeepPath(), 'utf8'));
    rmSync(project.getWorkingKeepPath());
    expect(project.readKeepFile()).toMatchObject(updated);
    expect(git(repo, ['ls-files', '--', 'keep.lock']).stdout.trim()).toBe('');
  });

  test('turning tracking off affects only that project in a monorepo; an indexed path wins', () => {
    const repo = makeRepo(root, 'nested');
    const nested = join(repo, 'backend');
    mkdirSync(nested);
    expect(tracksKeepLock(repo, 'backend/keep.lock')).toBe(true);
    configureSetupTracking(nested, false);
    expect(tracksKeepLock(repo, 'backend/keep.lock')).toBe(false);
    expect(tracksKeepLock(repo)).toBe(true);
    writeFileSync(join(nested, 'keep.lock'), '{}\n');
    git(repo, ['add', '--force', 'backend/keep.lock']);
    expect(tracksKeepLock(repo, 'backend/keep.lock')).toBe(true);
    expect(() => configureSetupTracking(nested, false)).toThrow("already has Capy's project file tracked in Git");
  });

  test('the first shared commit captures pins updated while linking an existing project', () => {
    const repo = makeRepo(root, 'linked');
    git(repo, ['config', 'user.email', 'fixture@example.invalid']);
    git(repo, ['config', 'user.name', 'Fixture']);
    const manager = new FileManager(repo);
    const original = { version: '3.0', org_id: 'o', project_id: 'p', project_name: 'app', variables: {} };
    const updated = { ...original, variables: { API_KEY: [{ resource_id: 'r', value_hash: 'resolved' }] } };
    configureSetupTracking(repo, true);
    manager.writeKeepFile(original);
    manager.writeKeepFile(updated);
    commitInitialKeep(repo);
    expect(JSON.parse(git(repo, ['show', 'HEAD:keep.lock']).stdout)).toMatchObject(updated);
  });

  test('explicit sharing can override an inherited ignore for the file', () => {
    const repo = makeRepo(root, 'share');
    writeFileSync(join(repo, '.gitignore'), '*.lock\n');
    expect(tracksKeepLock(repo)).toBe(false);
    configureSetupTracking(repo, true);
    expect(tracksKeepLock(repo)).toBe(true);
  });
});

describe('CAP-948: the shared setup commit carries Capy\'s ignore rules', () => {
  const shared = (name: string, before?: (repo: string) => void) => {
    const repo = makeRepo(root, name);
    git(repo, ['config', 'user.email', 'fixture@example.invalid']);
    git(repo, ['config', 'user.name', 'Fixture']);
    before?.(repo);
    configureSetupTracking(repo, true);
    const fm = new FileManager(repo);
    fm.writeKeepFile({ version: '3.0', org_id: 'o', project_id: 'p', project_name: 'app', variables: {} });
    fm.updateGitignore(['.env.pre-capy.old']);
    return repo;
  };
  const committedFiles = (repo: string) => git(repo, ['show', '--name-only', '--format=', 'HEAD']).stdout.trim().split('\n').sort();

  test('a .gitignore Capy alone changed goes into the same commit', () => {
    const repo = shared('ignore-capy-only');
    expect(gitignoreChanges(repo)).toBe('changed-by-capy');
    expect(commitInitialKeep(repo)).toEqual({ gitignore: 'committed' });
    expect(committedFiles(repo)).toEqual(['.gitignore', 'keep.lock']);
    expect(git(repo, ['show', 'HEAD:.gitignore']).stdout).toContain('.env.pre-capy.old');
    expect(git(repo, ['status', '--porcelain', '--', '.gitignore']).stdout).toBe('');
  });

  test('Capy\'s lines added to a committed .gitignore are committed; the rest of the file is untouched', () => {
    const repo = shared('ignore-tracked', (r) => {
      writeFileSync(join(r, '.gitignore'), 'node_modules\n');
      git(r, ['config', 'user.email', 'fixture@example.invalid']); git(r, ['config', 'user.name', 'Fixture']);
      git(r, ['add', '.gitignore']); git(r, ['commit', '-q', '-m', 'ignore']);
    });
    expect(commitInitialKeep(repo)).toEqual({ gitignore: 'committed' });
    expect(git(repo, ['show', 'HEAD:.gitignore']).stdout.startsWith('node_modules\n')).toBe(true);
  });

  test('a .gitignore with the user\'s own uncommitted edits is left out, and says so', () => {
    const repo = shared('ignore-user-edits', (r) => {
      writeFileSync(join(r, '.gitignore'), 'node_modules\n');
      git(r, ['config', 'user.email', 'fixture@example.invalid']); git(r, ['config', 'user.name', 'Fixture']);
      git(r, ['add', '.gitignore']); git(r, ['commit', '-q', '-m', 'ignore']);
      writeFileSync(join(r, '.gitignore'), 'node_modules\ndist\n');
    });
    expect(gitignoreChanges(repo)).toBe('changed-by-others');
    expect(commitInitialKeep(repo)).toEqual({ gitignore: 'left' });
    expect(committedFiles(repo)).toEqual(['keep.lock']);
    expect(git(repo, ['status', '--porcelain', '--', '.gitignore']).stdout.trim()).toBe('M .gitignore');
  });

  test('a removed line is never Capy\'s', () => {
    const repo = shared('ignore-removed', (r) => {
      writeFileSync(join(r, '.gitignore'), 'node_modules\ndist\n');
      git(r, ['config', 'user.email', 'fixture@example.invalid']); git(r, ['config', 'user.name', 'Fixture']);
      git(r, ['add', '.gitignore']); git(r, ['commit', '-q', '-m', 'ignore']);
      writeFileSync(join(r, '.gitignore'), 'node_modules\n');
    });
    expect(gitignoreChanges(repo)).toBe('changed-by-others');
  });

  test('a line of the user\'s under a Capy heading is still the user\'s', () => {
    const repo = shared('ignore-under-heading', (r) => {
      writeFileSync(join(r, '.gitignore'), '# Capy\n!/keep.lock\n');
      git(r, ['config', 'user.email', 'fixture@example.invalid']); git(r, ['config', 'user.name', 'Fixture']);
      git(r, ['add', '.gitignore']); git(r, ['commit', '-q', '-m', 'ignore']);
      writeFileSync(join(r, '.gitignore'), '# Capy\n!/keep.lock\nsecrets.txt\n');
    });
    expect(gitignoreChanges(repo)).toBe('changed-by-others');
    expect(commitInitialKeep(repo)).toEqual({ gitignore: 'left' });
  });

  test('a removed line starting with dashes is still a removal', () => {
    const repo = shared('ignore-dashes', (r) => {
      writeFileSync(join(r, '.gitignore'), '--x\n');
      git(r, ['config', 'user.email', 'fixture@example.invalid']); git(r, ['config', 'user.name', 'Fixture']);
      git(r, ['add', '.gitignore']); git(r, ['commit', '-q', '-m', 'ignore']);
      writeFileSync(join(r, '.gitignore'), '');
    });
    expect(gitignoreChanges(repo)).toBe('changed-by-others');
  });

  test('a staged edit of the user\'s is never overwritten', () => {
    const repo = shared('ignore-staged', (r) => {
      writeFileSync(join(r, '.gitignore'), 'node_modules\n');
      git(r, ['config', 'user.email', 'fixture@example.invalid']); git(r, ['config', 'user.name', 'Fixture']);
      git(r, ['add', '.gitignore']); git(r, ['commit', '-q', '-m', 'ignore']);
      writeFileSync(join(r, '.gitignore'), 'node_modules\nmine\n');
      git(r, ['add', '.gitignore']);
      writeFileSync(join(r, '.gitignore'), 'node_modules\n');
    });
    expect(gitignoreChanges(repo)).toBe('changed-by-others');
    commitInitialKeep(repo);
    expect(git(repo, ['show', ':.gitignore']).stdout).toContain('mine');
  });

  test('an ignored .gitignore: keep.lock is still committed alone', () => {
    const repo = shared('ignore-excluded', (r) => { writeFileSync(join(r, '.git', 'info', 'exclude'), '.gitignore\n'); });
    expect(commitInitialKeep(repo)).toEqual({ gitignore: 'left' });
    expect(committedFiles(repo)).toEqual(['keep.lock']);
  });

  test('isCapyLine knows only Capy\'s own lines', () => {
    expect(['# Capy', '/keep.lock', '!/keep.lock', '.env.pre-capy.old', '', '.env.pre-capy.old\r'].every(isCapyLine)).toBe(true);
    expect(['secrets.txt', '# mine', 'dist'].some(isCapyLine)).toBe(false);
  });
});
