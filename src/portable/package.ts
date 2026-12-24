import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parsePortable, parsePinnedRelease } from './definition';

const invalid = (): never => {
  throw new Error('INVALID_DEFINITION');
};
function read(path: string, limit = 30000) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) return invalid();
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(fd));
  } finally {
    closeSync(fd);
  }
}

// The runner reads source as inert data. It never imports submitted files to validate them.
export function packDirectory(dir: string) {
  if (!lstatSync(dir).isDirectory()) return invalid();
  const names = readdirSync(dir);
  if (names.some((n) => !['connector.json', 'bundle.json', 'ops'].includes(n))) return invalid();
  const specText = read(join(dir, 'connector.json'));
  const bundle: unknown = JSON.parse(read(join(dir, 'bundle.json')));
  const ops = join(dir, 'ops');
  const files = names.includes('ops') ? (lstatSync(ops).isDirectory() ? readdirSync(ops) : invalid()) : [];
  if (files.length > 64 || files.some((name) => !/^[a-z][a-z0-9_-]{0,62}\.mjs$/.test(name))) return invalid();
  const scripts = Object.fromEntries(files.toSorted().map((file) => ['ops/' + file, read(join(ops, file))]));
  return parsePortable(JSON.stringify({ bundle, scripts }), specText);
}

export function readPlanText(file: string) {
  return read(file, 65536);
}

export function readFixtures(file: string): unknown {
  return JSON.parse(read(file, 256 * 1024));
}

export function exerciseSource(path: string, hash: string) {
  return lstatSync(path).isDirectory() ? packDirectory(path) : parsePinnedRelease(read(path), hash);
}
