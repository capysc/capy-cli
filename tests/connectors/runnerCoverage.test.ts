import { oldOAuth } from './fixtures/transportProfiles';
import { expect, test } from 'bun:test';
import { runnerCoverage } from '../../src/portable/coverage';
import type { Portable } from '../../src/portable/exercise';
import { testData } from '../connectorTestData';

const { ambient, oauth, policy } = testData<Readonly<{
  ambient: Portable['spec'];
  oauth: Portable['spec'];
  policy: Readonly<{ legacy: Readonly<{ service: string }>; resource: string }>;
}>>('coverage.json');

function release(spec: Portable['spec']): Portable {
  return {
    hash: '', specHash: '', scripts: {}, artifact: '', spec,
    implementations: spec.operations.map(op => ({
      operation: op.id, access: op.access[0], handler: { kind: 'script', path: 'ops/' + op.id + '.mjs' },
    })),
  };
}

test('an ambient route cannot supply its own execution authority', () => {
  const sample = release(ambient);
  const { access, operations } = ambient;
  expect(runnerCoverage(sample).completeRoutes).toEqual([]);
  expect(runnerCoverage(sample).routes[0].problems).toContain('AUTH_UNSUPPORTED');
  expect(runnerCoverage(sample).executionAuthorized).toBe(false);
  for (const invalid of [
    release({ ...ambient, access: [{ ...access[0], auth: 'client_sealed' }] }),
    release({ ...ambient, operations: operations.filter(op => op.verb !== 'inspect') }),
    release({ ...ambient, operations: [...operations, operations.find(op => op.verb === 'read')!] }),
    { ...sample, implementations: sample.implementations.slice(1) },
    release({ ...ambient, fields: [...ambient.fields, {
      field: 'key', label: 'Key', type: 'secret', exposure: 'server',
    }] }),
  ]) expect(runnerCoverage(invalid).completeRoutes).toEqual([]);
});

test('OAuth accepts server text from an authenticated read without enabling public, secret or mint operations', () => {
  const coverage = (type: string, exposure: string, mint = false) => {
    const operations = mint ? [...oauth.operations, {
      ...oauth.operations[0], id: 'mint', verb: 'mint', fields: [],
    }] : oauth.operations;
    const spec = { ...oauth, operations, fields: [{ ...oauth.fields[0], type, exposure }] };
    return runnerCoverage(release(spec), [{ ...oldOAuth, ...policy }]);
  };
  expect(coverage('text', 'server').completeRoutes).toEqual(['management']);
  expect(coverage('email', 'server').completeRoutes).toEqual(['management']);
  expect(coverage('text', 'server').executionAuthorized).toBe(false);
  expect(coverage('text', 'public').completeRoutes).toEqual([]);
  expect(coverage('secret', 'server').completeRoutes).toEqual([]);
  expect(coverage('text', 'server', true).completeRoutes).toEqual([]);
});
