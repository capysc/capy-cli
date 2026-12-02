import { describe, test, expect, afterAll } from 'bun:test';
import { spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { FileManager } from '../../src/files/fileManager';

// CAP-979: deploy.json follows the folder's Git sharing choice. Real git in temp folders.

const ROOT = mkdtempSync(join(tmpdir(), 'capy-deploy-json-ignore-'));
afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

let n = 0;
function repo(gitignore: string): string {
  const dir = join(ROOT, `r${n++}`);
  mkdirSync(join(dir, '.capy'), { recursive: true });
  spawnSync('git', ['init', '-q', dir]);
  writeFileSync(join(dir, '.gitignore'), gitignore);
  writeFileSync(join(dir, '.capy', 'deploy.json'), '{}\n');
  return dir;
}

const ignored = (dir: string, path: string): boolean =>
  spawnSync('git', ['check-ignore', '--quiet', '--', path], { cwd: dir }).status === 0;

describe('CAP-979: deploy.json follows the Git sharing choice', () => {
  test('shared through Git: deploy.json is tracked with keep.lock', () => {
    const dir = repo('# Capy\n!/keep.lock\n');
    new FileManager(dir).ensureCapyGitignore();
    expect(ignored(dir, '.capy/deploy.json')).toBe(false);
    expect(ignored(dir, 'keep.lock')).toBe(false);
  });

  test('synced through Capy only: deploy.json is ignored with keep.lock', () => {
    const dir = repo('# Capy\n/keep.lock\n');
    new FileManager(dir).ensureCapyGitignore();
    expect(ignored(dir, '.capy/deploy.json')).toBe(true);
    expect(ignored(dir, 'keep.lock')).toBe(true);
  });

  test('synced through Capy only: the unignore line an earlier run wrote is removed, the user\'s lines stay', () => {
    const dir = repo('node_modules\n# Capy\n/keep.lock\n.env\n!/.capy/\n/.capy/*\n!/.capy/deploy.json\n.env.pre-capy.old\n.env.*.decrypted\n');
    new FileManager(dir).ensureCapyGitignore();
    const text = readFileSync(join(dir, '.gitignore'), 'utf8');
    expect(text).not.toContain('!/.capy/deploy.json');
    expect(text).toContain('node_modules\n');
    expect(ignored(dir, '.capy/deploy.json')).toBe(true);
  });

  test('no choice yet: treated as synced through Capy only', () => {
    const dir = repo('node_modules\n');
    new FileManager(dir).ensureCapyGitignore();
    expect(ignored(dir, '.capy/deploy.json')).toBe(true);
  });

  test('keep.lock already committed (an older shared folder): deploy.json stays tracked', () => {
    const dir = repo('node_modules\n');
    writeFileSync(join(dir, 'keep.lock'), '{}\n');
    spawnSync('git', ['add', 'keep.lock'], { cwd: dir });
    new FileManager(dir).ensureCapyGitignore();
    expect(ignored(dir, '.capy/deploy.json')).toBe(false);
  });
});
