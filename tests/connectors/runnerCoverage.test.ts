import { oldOAuth } from './fixtures/transportProfiles';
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

test('OAuth accepts server text from an authenticated read without enabling public, secret or mint operations', () => {
  const coverage = (type: string, exposure: string, mint = false) => {
    const release = example('ambient', ['discover', 'inspect', 'read', ...(mint ? ['mint'] : [])]);
    const spec = {
      ...release.spec, hosts: ['api.example.test'],
      operations: release.spec.operations.map(op => ({ ...op, scopes: ['read'] })),
      access: [{ ...release.spec.access[0], auth: 'tool_login', tool: 'oauth-pkce' }],
      tools: [{ name: 'oauth-pkce', exact: '1.0.0' }],
      fields: [{ ...release.spec.fields[0], type, exposure }],
    };
    return runnerCoverage({ ...release, spec }, [{ ...oldOAuth,
      legacy: { service: 'demo' }, resource: 'site' }]);
  };
  expect(coverage('text', 'server').completeRoutes).toEqual(['management']);
  expect(coverage('email', 'server').completeRoutes).toEqual(['management']);
  expect(coverage('text', 'server').executionAuthorized).toBe(false);
  expect(coverage('text', 'public').completeRoutes).toEqual([]);
  expect(coverage('secret', 'server').completeRoutes).toEqual([]);
  expect(coverage('text', 'server', true).completeRoutes).toEqual([]);
});
