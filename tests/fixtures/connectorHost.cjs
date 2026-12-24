// Isolated child-process fake. No system files or CLI files are modified.
const { mock } = require('node:test');
const fs = require('node:fs');
const { join, basename } = require('node:path');
const { lstatSync, openSync, fstatSync } = fs;
const etc = process.platform === 'darwin' ? '/private/etc' : '/etc';
const parents = process.platform === 'darwin' ? ['/', '/private', etc] : ['/', etc];
const directory = etc + '/capy/connectors';
const file = path => [directory + '/release.json', directory + '/release.sha256'].includes(path);
const fault = join(__dirname, 'external/fault');
const variant = fs.existsSync(fault) ? fs.readFileSync(fault, 'utf8') : '';
const fixture = path => join(__dirname, 'external', basename(path));
const stat = data => ({
  ...data, uid: 0, mode: data.mode & ~0o022,
  isFile: () => data.isFile(), isDirectory: () => data.isDirectory(),
});
mock.method(fs, 'lstatSync', (path, ...args) => {
  if (path === etc + '/capy' && variant === 'symlink') return { ...stat(lstatSync(__dirname)), isDirectory: () => false };
  if (path === etc && variant === 'writable') return { ...stat(lstatSync(__dirname)), mode: 0o777 };
  if (file(path)) {
    const info = stat(lstatSync(fixture(path)));
    if (variant === 'owner') return { ...info, uid: 101 };
    if (variant === 'group') return { ...info, mode: 0o664 };
    if (variant === 'inode') return { ...info, ino: 0 };
    return info;
  }
  if ([...parents, etc + '/capy', directory].includes(path)) return stat(lstatSync(__dirname));
  return lstatSync(path, ...args);
});
mock.method(fs, 'openSync', (path, flags, ...args) => {
  if (!file(path)) return openSync(path, flags, ...args);
  if (!(flags & fs.constants.O_NOFOLLOW)) throw Error('must refuse links');
  return openSync(fixture(path), flags);
});
const external = ['release.json', 'release.sha256'].map(name => lstatSync(fixture(name), { throwIfNoEntry: false }));
mock.method(fs, 'fstatSync', (fd, ...args) => {
  const current = fstatSync(fd, ...args);
  return external.some(info => info?.dev === current.dev && info?.ino === current.ino) ? stat(current) : current;
});
