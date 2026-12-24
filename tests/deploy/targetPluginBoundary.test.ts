import { describe, expect, test } from 'bun:test';
import { targetRefFor } from '../../src/deploy/deliveryRecord';
import { ALL_ADAPTERS, getAdapter } from '../../src/deploy/registry';
import { discoveryProviders } from '../../src/commands/deployDiscover/providers';
import { targetFor } from '../../src/core/discovery/scan';
import { batchProvider } from '../../src/deploy/adapters/batch';
import { fillCommandFor, platformOf } from '../../src/deploy/minimalTarget';

const target = (kind: string) => ({
  name: 'sample', kind, branch: 'preview', vars: [],
  options: { composeId: 'compose', applicationId: 'app', vercelEnv: 'preview' },
});

describe('legacy provider boundaries', () => {
  test('a delivery record only uses references belonging to its own adapter', () => {
    expect(targetRefFor(target('dokploy'))).toEqual({ composeId: 'compose' });
    expect(targetRefFor({ ...target('dokploy'), options: { applicationId: 'app' } })).toEqual({ applicationId: 'app' });
    for (const kind of ['vercel', 'aws-ssm', 'cf-worker', 'cf-pages', 'unknown', 'constructor']) {
      expect(targetRefFor(target(kind))).toBeUndefined();
    }
  });

  test('discovery and batch execution have separate closed capability sets', () => {
    expect(discoveryProviders.map(p => [p.id, p.acceptsBaseUrl])).toEqual([['dokploy', true], ['vercel', false]]);
    expect(batchProvider.id).toBe('dokploy');
    expect(batchProvider.create().id).toBe(batchProvider.id);
    expect(ALL_ADAPTERS.filter(a => a.requiresPinsForCi).map(a => a.id).toSorted()).toEqual(['cf-pages', 'cf-worker']);
    expect(ALL_ADAPTERS.filter(a => a.resolveAccess).map(a => a.id).toSorted()).toEqual(['dokploy', 'vercel']);
    expect(getAdapter('vercel')?.describeDelivery?.(target('vercel'))).toContain('preview · branch=preview');
    expect(getAdapter('dokploy')?.describeDelivery).toBeUndefined();
  });

  test('scan metadata, platform aliases and manual setup commands stay consistent', () => {
    const scan = { envIsSet: () => false, bin: 'capy' };
    expect(targetFor('cloudflare', scan).adapters).toEqual(['cf-worker']);
    expect(platformOf('cf-pages')).toBe('cloudflare');
    expect(targetFor('vercel', scan).token?.state).toBe('unknown');
    expect(targetFor('aws-ssm', scan).token).toBeUndefined();
    expect(fillCommandFor(target('dokploy'))).toBe('capy deploy dokploy --discover');
    expect(fillCommandFor(target('other'))).toBe('capy deploy --target other');
  });
});
