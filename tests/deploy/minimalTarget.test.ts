import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdirSync, rmSync, existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  addMinimalTargets,
  getMinimalTarget,
  getTarget,
  listMinimalTargets,
  listTargets,
  readDeployConfig,
  upsertTarget,
} from '../../src/deploy/config';
import { isCompleteTarget, isMinimalTarget, minimalTargetsToAdd, platformOf, withoutMinimalFor } from '../../src/deploy/minimalTarget';
import { mergeDeployJson } from '../../src/commands/deployDiscover/apply';
import { parseTargets } from '../../src/deploy/configuredTargets';
import type { TargetConfig } from '../../src/deploy/adapter';

const ROOT = join(tmpdir(), `capy-minimal-target-test-${process.pid}`);

beforeEach(() => {
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(ROOT, { recursive: true });
});

afterEach(() => {
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
});

const DOKPLOY: TargetConfig = {
  name: 'dokploy-api',
  kind: 'dokploy',
  branch: 'main',
  vars: ['DATABASE_URL'],
  options: { composeId: 'c1' },
};

describe('CAP-979: minimal deploy targets from discovery', () => {
  test('a minimal target has a kind and no vars; a complete one has vars', () => {
    expect(isMinimalTarget({ name: 'dokploy', kind: 'dokploy', branch: 'main' })).toBe(true);
    expect(isCompleteTarget({ name: 'dokploy', kind: 'dokploy', branch: 'main' })).toBe(false);
    expect(isCompleteTarget(DOKPLOY)).toBe(true);
    expect(isMinimalTarget(DOKPLOY)).toBe(false);
  });

  test('Cloudflare Worker and Pages are one platform', () => {
    expect(platformOf('cf-worker')).toBe('cloudflare');
    expect(platformOf('cf-pages')).toBe('cloudflare');
    expect(platformOf('cloudflare')).toBe('cloudflare');
    expect(platformOf('vercel')).toBe('vercel');
  });

  test('adds one minimal target per platform with none yet, never touching existing ones', () => {
    const existing = { 'worker-prod': { name: 'worker-prod', kind: 'cf-worker', branch: 'main', vars: [], options: {} } };
    const added = minimalTargetsToAdd(existing, ['cloudflare', 'dokploy', 'dokploy', 'vercel'], 'main', 'acme/app');
    expect(added).toEqual([
      { name: 'dokploy', kind: 'dokploy', repo: 'acme/app', branch: 'main' },
      { name: 'vercel', kind: 'vercel', repo: 'acme/app', branch: 'main' },
    ]);
  });

  test('a taken name gets a suffix; no repo leaves the field out', () => {
    const existing = { dokploy: { name: 'dokploy', kind: 'vercel', branch: 'main', vars: [], options: {} } };
    expect(minimalTargetsToAdd(existing, ['dokploy'], 'main', undefined)).toEqual([{ name: 'dokploy-2', kind: 'dokploy', branch: 'main' }]);
  });

  test('addMinimalTargets writes the file; deploys only see complete targets', () => {
    expect(addMinimalTargets(ROOT, ['dokploy', 'aws-ssm'], 'main', 'acme/app')).toEqual(['dokploy', 'aws-ssm']);
    expect(addMinimalTargets(ROOT, ['dokploy'], 'main', 'acme/app')).toEqual([]);
    expect(readDeployConfig(ROOT)?.version).toBe('1');
    expect(listTargets(ROOT)).toEqual([]);
    expect(getTarget(ROOT, 'dokploy')).toBeNull();
    expect(getMinimalTarget(ROOT, 'dokploy')).toEqual({ name: 'dokploy', kind: 'dokploy', repo: 'acme/app', branch: 'main' });
    expect(listMinimalTargets(ROOT).map((t) => t.name)).toEqual(['dokploy', 'aws-ssm']);
    // The stale-target placeholders read complete targets only.
    expect(parseTargets(readFileSync(join(ROOT, '.capy', 'deploy.json'), 'utf8'))).toEqual([]);
  });

  test('a complete target replaces its platform\'s minimal one, and only that one', () => {
    addMinimalTargets(ROOT, ['dokploy', 'vercel'], 'main', 'acme/app');
    upsertTarget(ROOT, DOKPLOY);
    expect(Object.keys(readDeployConfig(ROOT)!.targets).sort()).toEqual(['dokploy-api', 'vercel']);
    expect(listTargets(ROOT)).toEqual([DOKPLOY]);
  });

  test('a cf-pages target replaces the minimal cloudflare one', () => {
    const left = withoutMinimalFor({ cloudflare: { name: 'cloudflare', kind: 'cloudflare', branch: 'main' } }, ['cf-pages']);
    expect(left).toEqual({});
  });

  test('--discover --confirm replaces the minimal target of the platform it writes', () => {
    const text = mergeDeployJson(
      { ok: true, targets: [], raw: { version: '1', targets: { dokploy: { name: 'dokploy', kind: 'dokploy', branch: 'main' }, vercel: { name: 'vercel', kind: 'vercel', branch: 'main' } } } },
      [DOKPLOY],
    );
    expect(Object.keys(JSON.parse(text).targets).sort()).toEqual(['dokploy-api', 'vercel']);
  });
});
