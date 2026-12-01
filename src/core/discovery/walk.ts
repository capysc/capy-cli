/**
 * The files discovery looks at (CAP-927): a bounded walk of the folder that skips Git, dependencies, build output and
 * lockfiles and `.env*` files, and never follows a link. A file's text is read only when the scan asks for it, and is not kept.
 */
import { lstatSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import type { ScanFile } from './scan';

const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'bower_components', 'vendor', '.venv', 'venv', '__pycache__', '.mypy_cache', '.pytest_cache',
  'dist', 'build', 'out', 'target', 'coverage', '.next', '.nuxt', '.svelte-kit', '.turbo', '.cache', '.parcel-cache',
  '.output', '.terraform', '.serverless', '.wrangler', '.idea', '.vscode', '.capy',
]);

const SKIP_FILES = new Set(['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', 'Gemfile.lock', 'poetry.lock', 'go.sum', 'Cargo.lock', 'composer.lock']);

export const MAX_FILES = 5000;
export const MAX_BYTES = 512 * 1024;

export interface Walk {
  readonly files: readonly ScanFile[];
  readonly truncated: boolean;
}

/** `.vercel/output` is build output; `.vercel/project.json` is the signal discovery wants. */
function skipDir(relative: string, name: string): boolean {
  return SKIP_DIRS.has(name) || relative === '.vercel/output' || relative.endsWith('/.vercel/output');
}

/** Reads the file each time it is asked, and keeps nothing: a big folder never sits in memory at once. */
function lazyText(absolute: string): () => string | undefined {
  return () => {
    try {
      const content = readFileSync(absolute);
      // A NUL byte in the first few KB means a binary file: nothing to scan.
      return content.subarray(0, 8192).includes(0) ? undefined : content.toString('utf-8');
    } catch {
      return undefined;
    }
  };
}

export function walkFolder(root: string, maxFiles: number = MAX_FILES): Walk {
  const files: ScanFile[] = [];
  const queue: string[] = [''];
  while (queue.length > 0) {
    const relativeDir = queue.shift() as string;
    let entries: string[];
    try {
      entries = readdirSync(join(root, relativeDir)).sort();
    } catch (err) {
      // CAP-980: an unreadable folder below is skipped, but an unreadable root is no scan at all, and is said.
      if (relativeDir === '') throw err;
      continue;
    }
    for (const name of entries) {
      const relative = relativeDir === '' ? name : `${relativeDir}/${name}`;
      const absolute = join(root, relative);
      let stat;
      try {
        stat = lstatSync(absolute);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        if (!skipDir(relative, name)) queue.push(relative);
        continue;
      }
      // `.env*` files are never handed to the scan, so no rule can ever read a value from one.
      if (!stat.isFile() || stat.size > MAX_BYTES || SKIP_FILES.has(name) || name.startsWith('.env')) continue;
      if (files.length >= maxFiles) return { files, truncated: true };
      files.push({ path: relative, text: lazyText(absolute) });
    }
  }
  return { files, truncated: false };
}
