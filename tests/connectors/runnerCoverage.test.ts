import { expect, test } from 'bun:test';
import { runnerCoverage } from '../../src/portable/coverage';
import type { Portable } from '../../src/portable/exercise';

function example(auth: 'ambient' | 'client_sealed', verbs: readonly string[]): Portable {
  const route = { id: 'management', method: 'api', auth } as const;
  const operations = verbs.map(verb => ({
    id: verb, verb, resource: 'site', access: [route.id], scopes: [],
    fields: verb === 'read' ? ['site_url'] : [],
  }));
  return {
    hash: '', specHash: '', scripts: {}, artifact: '',
    spec: {
      id: 'demo', label: 'Demo', service: 'demo', version: 1, hosts: [], tools: [],
      access: [route], resources: [{ id: 'site', label: 'Site' }], operations,
      fields: [{ field: 'site_url', exposure: 'server', label: 'Site URL', type: 'url' }],
    },
    implementations: operations.map(op => ({
      operation: op.id, access: route.id, handler: { kind: 'script', path: 'ops/' + op.id + '.mjs' },
    })),
  };
}

test('a static route needs every operation on the same supported path', () => {
  const verbs = ['discover', 'inspect', 'read'];
  const release = example('ambient', verbs);
  expect(runnerCoverage(release).completeRoutes).toEqual(['management']);
  expect(runnerCoverage(release).executionAuthorized).toBe(false);
  expect(runnerCoverage(example('client_sealed', verbs)).completeRoutes).toEqual([]);
  expect(runnerCoverage(example('ambient', ['discover', 'read'])).completeRoutes).toEqual([]);
  expect(runnerCoverage(example('ambient', [...verbs, 'read'])).completeRoutes).toEqual([]);
  expect(runnerCoverage({ ...release, implementations: release.implementations.slice(1) }).completeRoutes).toEqual([]);
  const spec = { ...release.spec, fields: [...release.spec.fields, {
    field: 'key', label: 'Key', type: 'secret', exposure: 'server',
  }] };
  expect(runnerCoverage({ ...release, spec }).completeRoutes).toEqual([]);
});
