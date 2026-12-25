import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { FlowRuntimeError } from '../errors/flowRuntimeError';

// Plain Node loads the JSON modules in dist/config directly. The bundle
// contains only empty defaults. Resolve the same installation files beside
// build/ or bin/ without consulting the current project or environment.
declare const __CAPY_BUNDLED__: boolean;
type File = 'installation.json';

export function installedData(name: File, local: unknown): unknown {
  if (typeof __CAPY_BUNDLED__ === 'undefined') return local;
  const directory = 'pkg' in process ? dirname(process.execPath) : __dirname;
  try {
    return JSON.parse(readFileSync(join(directory, '..', 'dist', 'config', name), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return local;
    throw new FlowRuntimeError('INVALID_INSTALLATION');
  }
}
