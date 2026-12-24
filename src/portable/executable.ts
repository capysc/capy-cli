import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { refuse, type Terminal } from './transportPolicy';

// The OS reopens the canonical path at spawn. Check from the root down so
// another account cannot replace a directory or file after verification.
function trustedDirectory(path: string): boolean {
  const parent = dirname(path);
  if (path !== parent && !trustedDirectory(parent)) return false;
  const dir = lstatSync(path);
  return dir.isDirectory() && (dir.uid === 0 || dir.uid === process.getuid?.()) &&
    ((dir.mode & 0o022) === 0 || (dir.uid === 0 && (dir.mode & 0o1000) !== 0));
}

// PATH is only a locator. A name, version string or user-supplied checksum
// never authorizes a process. Hash the open file without invoking the tool.
function verified(path: string, expected: string) {
  if (!trustedDirectory(dirname(path))) return false;
  const before = lstatSync(path);
  if (!before.isFile() || (before.uid !== 0 && before.uid !== process.getuid?.()) ||
      (before.mode & 0o022) || !(before.mode & 0o111) || !constants.O_NOFOLLOW) return false;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    return stat.dev === before.dev && stat.ino === before.ino && stat.mode === before.mode &&
      stat.uid === before.uid && createHash('sha256').update(readFileSync(fd)).digest('hex') === expected;
  } finally { closeSync(fd); }
}

export function pinnedExecutable(profile: Pick<Terminal, 'tool' | 'cli'>, searchPath = process.env.PATH ?? '') {
  const expected = profile.cli.executables[process.platform + '-' + process.arch];
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(profile.tool) || !expected || !/^[a-f0-9]{64}$/.test(expected))
    return refuse();
  for (const dir of searchPath.split(delimiter).filter(isAbsolute)) {
    const path = join(dir, profile.tool);
    try {
      const file = realpathSync(path);
      const check = () => {
        if (realpathSync(path) !== file || !verified(file, expected)) return refuse();
      };
      check();
      return { file, check };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return refuse();
    }
  }
  return refuse();
}
