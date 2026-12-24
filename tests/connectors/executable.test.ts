import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pinnedExecutable } from '../../src/portable/executable';
import { terminal } from './fixtures/transportProfiles';

const contents = 'inert tool fixture';
const hash = createHash('sha256').update(contents).digest('hex');
const platform = process.platform + '-' + process.arch;
const profile = {
  ...terminal,
  cli: { ...terminal.cli, executables: { [platform]: hash } },
};

test('external tools require the reviewed bytes for this platform on every use', () => {
  const root = mkdtempSync(join(tmpdir(), 'tool-policy-'));
  const path = join(root, profile.tool);
  try {
    writeFileSync(path, contents, { mode: 0o700 });
    const tool = pinnedExecutable(profile, root);
    tool.check();
    expect(() => pinnedExecutable(profile, '.')).toThrow();
    expect(() => pinnedExecutable({ ...profile, tool: '../tool' }, root)).toThrow();
    expect(() => pinnedExecutable({ ...profile, cli: { ...profile.cli, executables: {} } }, root)).toThrow();
    chmodSync(path, 0o777);
    expect(tool.check).toThrow();
    chmodSync(path, 0o700);
    writeFileSync(path, contents + ' changed');
    expect(tool.check).toThrow();
    expect(() => pinnedExecutable(profile, root)).toThrow();
  } finally { rmSync(root, { recursive: true }); }
});

test('an untrusted first candidate cannot fall through to another tool or retarget a running flow', () => {
  const root = mkdtempSync(join(tmpdir(), 'tool-policy-'));
  try {
    const dir = mkdtempSync(join(root, 'other-'));
    const link = join(dir, profile.tool);
    const good = join(root, profile.tool);
    writeFileSync(good, contents, { mode: 0o700 });
    writeFileSync(link, 'changed', { mode: 0o700 });
    expect(() => pinnedExecutable(profile, [dir, root].join(delimiter))).toThrow();
    rmSync(link);
    symlinkSync(good, link);
    const tool = pinnedExecutable(profile, dir);
    rmSync(link);
    writeFileSync(link, contents, { mode: 0o700 });
    expect(tool.check).toThrow();
  } finally { rmSync(root, { recursive: true }); }
});

test('a writable ancestor disqualifies even a matching binary before each launch', () => {
  const root = mkdtempSync(join(tmpdir(), 'tool-policy-'));
  try {
    const bin = mkdtempSync(join(root, 'bin-'));
    writeFileSync(join(bin, profile.tool), contents, { mode: 0o700 });
    const tool = pinnedExecutable(profile, bin);
    for (const mode of [0o770, 0o707]) {
      chmodSync(root, mode);
      expect(tool.check).toThrow();
      expect(() => pinnedExecutable(profile, bin)).toThrow();
    }
  } finally { rmSync(root, { recursive: true }); }
});
