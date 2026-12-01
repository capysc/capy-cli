/**
 * `.capy/deploy.json` — per-project deploy targets.
 *
 * The CLI explicitly leaves this file visible to Git while ignoring every
 * other project-local `.capy` entry. It contains no secrets: only adapter ids,
 * worker names, branch coupling, and variable names. Safe to commit.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { FileManager } from '../files/fileManager';
import { TargetConfig } from './adapter';
import { MinimalTarget, StoredTarget, minimalTargetsToAdd, isCompleteTarget, isMinimalTarget, withoutMinimalFor } from './minimalTarget';

export interface DeployConfigFile {
  version: '1';
  /** Complete targets, and (CAP-979) minimal ones written by discovery: see `discoveredTarget.ts`. */
  targets: Record<string, StoredTarget>;
}

const FILE_VERSION = '1';

export function deployConfigPath(cwd: string): string {
  return join(cwd, '.capy', 'deploy.json');
}

/**
 * "This file is from a newer CLI" — a typed class, so the catch below can
 * recognise it without reading its sentence.
 *
 * The version check and the catch that has to let it through are eight lines
 * apart in the same function, and they used to be joined by
 * `err.message?.startsWith('Unsupported deploy.json')`. Rewording that
 * sentence — including just moving the version number to the front — would
 * have turned "update the CLI" into "deploy.json is malformed", which sends
 * someone to edit a file that is perfectly well-formed.
 */
export class UnsupportedDeployConfigVersion extends Error {
  constructor(public readonly version: unknown) {
    super(`Unsupported deploy.json version: ${version}. Update the CLI.`);
    this.name = 'UnsupportedDeployConfigVersion';
  }
}

export function readDeployConfig(cwd: string): DeployConfigFile | null {
  const p = deployConfigPath(cwd);
  if (!existsSync(p)) return null;
  // Existing projects used to ignore `.capy` wholesale. Repair that managed
  // ignore block on first access so a saved deploy spec becomes visible to
  // Git without requiring the user to recreate or edit the target.
  new FileManager(cwd).ensureCapyGitignore();
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8'));
    if (!raw || typeof raw !== 'object') return null;
    if (raw.version !== FILE_VERSION) {
      throw new UnsupportedDeployConfigVersion(raw.version);
    }
    if (!raw.targets || typeof raw.targets !== 'object') {
      return { version: FILE_VERSION, targets: {} };
    }
    return raw as DeployConfigFile;
  } catch (err: any) {
    if (err instanceof UnsupportedDeployConfigVersion) throw err;
    throw new Error(`deploy.json is malformed: ${err.message}`);
  }
}

/**
 * CAP-976: the folder's deploy.json exactly as it is on disk, for a push to carry to the service (which indexes only
 * its target kinds for Keep's home card). `null` when the folder has none; `undefined` when it can't be read, so the
 * push sends nothing and the service keeps the copy it has. Nothing here parses or repairs the file.
 */
export function folderDeployConfig(cwd: string): string | null | undefined {
  const p = deployConfigPath(cwd);
  try {
    return existsSync(p) ? readFileSync(p, 'utf-8') : null;
  } catch {
    return undefined;
  }
}

export function writeDeployConfig(cwd: string, cfg: DeployConfigFile): void {
  const p = deployConfigPath(cwd);
  new FileManager(cwd).ensureCapyGitignore();
  mkdirSync(join(cwd, '.capy'), { recursive: true });
  writeFileSync(p, JSON.stringify(cfg, null, 2) + '\n', 'utf-8');
}

export function upsertTarget(
  cwd: string,
  target: TargetConfig,
): DeployConfigFile {
  const previous: DeployConfigFile =
    readDeployConfig(cwd) ?? { version: FILE_VERSION, targets: {} };
  // CAP-979: a complete target takes the place of its platform's minimal (discovered) target.
  const cfg: DeployConfigFile = {
    ...previous,
    targets: { ...withoutMinimalFor(previous.targets, [target.kind]), [target.name]: target },
  };
  writeDeployConfig(cwd, cfg);
  return cfg;
}

export function removeTarget(cwd: string, name: string): boolean {
  const cfg = readDeployConfig(cwd);
  if (!cfg || !(name in cfg.targets)) return false;
  const targets = Object.fromEntries(
    Object.entries(cfg.targets).filter(([targetName]) => targetName !== name),
  );
  writeDeployConfig(cwd, { ...cfg, targets });
  return true;
}

/** A complete target by name; `null` when there is none (or it is still minimal: see `getMinimalTarget`). */
export function getTarget(cwd: string, name: string): TargetConfig | null {
  const target = readDeployConfig(cwd)?.targets[name];
  return isCompleteTarget(target) ? target : null;
}

/** The complete targets: the ones a deploy can use. */
export function listTargets(cwd: string): TargetConfig[] {
  const cfg = readDeployConfig(cwd);
  if (!cfg) return [];
  return Object.values(cfg.targets).filter(isCompleteTarget);
}

/** CAP-979: a minimal target discovery wrote, by name; `null` when there is none. */
export function getMinimalTarget(cwd: string, name: string): MinimalTarget | null {
  const target = readDeployConfig(cwd)?.targets[name];
  return isMinimalTarget(target) ? target : null;
}

/** CAP-979: the minimal targets discovery wrote, waiting to be filled. */
export function listMinimalTargets(cwd: string): MinimalTarget[] {
  const cfg = readDeployConfig(cwd);
  if (!cfg) return [];
  return Object.values(cfg.targets).filter(isMinimalTarget);
}

/**
 * CAP-979: discovery's write. Adds a minimal target for each deployment kind found that has no target yet (complete or
 * minimal), and never touches one that is there. Returns the names added; writes nothing when there are none.
 */
export function addMinimalTargets(cwd: string, kinds: readonly string[], branch: string, repo: string | undefined): string[] {
  const previous: DeployConfigFile = readDeployConfig(cwd) ?? { version: FILE_VERSION, targets: {} };
  const added = minimalTargetsToAdd(previous.targets, kinds, branch, repo);
  if (added.length === 0) return [];
  writeDeployConfig(cwd, { ...previous, targets: { ...previous.targets, ...Object.fromEntries(added.map((t) => [t.name, t])) } });
  return added.map((t) => t.name);
}
