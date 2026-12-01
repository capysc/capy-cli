import { describe, test, expect } from 'bun:test';
import { applyDiscoveredServices, findManagedConnector, listManagedKeys } from '../../src/commands/connectors/shared';
import type { KeepFile } from '../../src/types/index';

const keep = (variables: KeepFile['variables']): KeepFile => ({ version: '3.0', org_id: 'o', project_id: 'p', project_name: 'n', variables });
const entry = (branch: string, extra: Record<string, unknown> = {}) => ({ resource_id: 'r', branch, value_hash: 'h', ...extra });
const STRIPE_CONNECTED = { provider: 'stripe', source: 'stripe-cli', created_at: 1, fingerprint: 'sk_…abc', mode: 'test' };

describe('CAP-981: services discovery records go through connect\'s writer', () => {
  test('each found variable gets a discovery connector on the branch; other branches are untouched', () => {
    const before = keep({ REDIS_URL: [entry('main'), entry('prod')] });
    const after = applyDiscoveredServices(before, 'main', new Map([['REDIS_URL', { id: 'redis', label: 'Redis', logo: 'redis' }]]), 100);
    expect(after.variables.REDIS_URL![0]!.connector).toEqual({ provider: 'redis', source: 'discovery', created_at: 100, fingerprint: '', label: 'Redis', logo: 'redis' });
    expect(after.variables.REDIS_URL![1]!.connector).toBeUndefined();
  });

  test('a real connector is never replaced, and nothing changes returns the same file', () => {
    const before = keep({ STRIPE_SECRET_KEY: [entry('main', { connector: STRIPE_CONNECTED })] });
    expect(applyDiscoveredServices(before, 'main', new Map([['STRIPE_SECRET_KEY', { id: 'stripe', label: 'Stripe' }]]), 100)).toBe(before);
  });

  test('a discovery connector whose variable is no longer found is removed; an unchanged one keeps its time', () => {
    const found = new Map([['A', { id: 'redis', label: 'Redis' }]]);
    const once = applyDiscoveredServices(keep({ A: [entry('main')], B: [entry('main')] }), 'main', new Map([...found, ['B', { id: 'redis', label: 'Redis' }]]), 100);
    const again = applyDiscoveredServices(once, 'main', found, 200);
    expect(again.variables.A![0]!.connector?.created_at).toBe(100);
    expect(again.variables.B![0]!.connector).toBeUndefined();
  });

  test('rotate and connect never treat a discovery connector as a managed credential', () => {
    const k = applyDiscoveredServices(keep({ REDIS_URL: [entry('main')], STRIPE_SECRET_KEY: [entry('main', { connector: STRIPE_CONNECTED })] }), 'main', new Map([['REDIS_URL', { id: 'redis', label: 'Redis' }]]), 1);
    expect(listManagedKeys(k, 'main').map((m) => m.varName)).toEqual(['STRIPE_SECRET_KEY']);
    expect(findManagedConnector(k, 'REDIS_URL', 'main')).toBeUndefined();
    expect(findManagedConnector(k, 'STRIPE_SECRET_KEY', 'main')?.provider).toBe('stripe');
  });
});
