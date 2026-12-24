import { expect, test } from 'bun:test';
import { validateChecklist, validatePlan } from '../../src/portable/flowContract';
import { runnerCoverage } from '../../src/portable/coverage';
import { projectSource, publicProjectRead, terminalProof, terminalRoute } from '../../src/portable/terminalCapability';
import { examples, fixtureRelease } from './fixtures/flowPlans';
import project from './fixtures/plan-supabase-spec.json';

const [, , { plan, map }] = examples;
const rows = plan.steps.map(({ id, title }) => ({ id, title }));
const spec = {
  ...project, id: 'activity', service: 'activity', hosts: ['supabase.com'],
  access: project.access.filter(a => a.method === 'cli'),
  operations: project.operations.map(op => ({ ...op, access: ['cli'],
    scopes: op.verb === 'discover' ? ['projects:read', 'runner:terminal-pairing'] : ['secrets:read'] })),
};
const release = fixtureRelease(spec);
const grant = {
  access: 'cli', tool: 'supabase', version: '3.6.0',
  challenge: { base: 'https://supabase.com/dashboard/cli/login', session: 'session_id', publicKey: 'public_key' },
  login: ['login', '--name', 'Capy', '--no-browser'],
  discover: ['projects', 'list', '--output', 'json'],
  read: ['projects', 'api-keys', '--remote={resource}', '--output', 'json'],
};

test('a new service can request the existing terminal transport without inheriting the historic alias', () => {
  const coverage = runnerCoverage(release);
  expect(coverage.executionAuthorized).toBeFalse();
  expect(coverage.completeRoutes).toEqual(['cli']);
  for (const action of ['add', 'edit'] as const) {
    const mappings = action === 'add' ? map : map.slice(1);
    const result = validateChecklist(rows, release, release.hash, mappings, action);
    if (!result.ok) throw Error(result.code);
    expect(result.plan.steps[1]).toMatchObject({ panels: ['access.tool-login'] });
    const old = { ...result.plan, steps: plan.steps };
    expect(validatePlan(old, release, release.hash, mappings, action).ok).toBeFalse();
  }
  expect(terminalProof(release.spec, grant, release.hash)).toEqual({
    protocol: 'terminal-pairing', hash: release.hash, tool: 'supabase', endpoint: grant.challenge.base,
    sessionParam: 'session_id', publicKeyParam: 'public_key',
  });
  expect(terminalRoute(examples[2].release.spec, 'cli')).toBe('legacy');
});

test('reject incomplete pairing, new scopes, dangerous fields, altered version or destination', () => {
  for (const patch of [
    { hosts: ['other.example.test'] }, { tools: [{ name: 'supabase', exact: '9.0.0' }] },
    { fields: spec.fields.map(f => ({ ...f, type: 'text' })) },
    { operations: spec.operations.map(op => ({ ...op, scopes: [...op.scopes, 'write'] })) },
    { operations: spec.operations.map(op => op.verb === 'discover' ? { ...op, scopes: ['runner:terminal-pairing'] } : op) },
  ]) {
    const changed = fixtureRelease({ ...spec, ...patch });
    expect(validateChecklist(rows, changed, changed.hash, map, 'add').ok).toBeFalse();
    expect(() => terminalProof(changed.spec, grant, changed.hash)).toThrow();
  }
  for (const patch of [
    { tool: 'other' }, { version: '4.0.0' }, { login: ['other'] }, { discover: ['other'] },
    { read: ['projects', 'api-keys', '--linked'] },
    ...[{ base: 'https://other.test/login' }, { session: 'other' }, { publicKey: 'other' }]
      .map(change => ({ challenge: { ...grant.challenge, ...change } })),
  ]) expect(() => terminalProof(release.spec, { ...grant, ...patch }, release.hash)).toThrow();
});

test('authorize only actual account membership and the selected project public outputs', () => {
  const id = 'abcdefghijklmnopqrst';
  const source = { id, account_id: 'org1', label: 'package claim' };
  const row = { ref: id, organization_id: 'org1', name: 'Kitchen' };
  expect(projectSource(source, [row])).toEqual({ ...source, label: row.name });
  expect(() => projectSource({ ...source, account_id: 'other' }, [row])).toThrow();
  expect(() => projectSource(source, [row, row])).toThrow();
  const key = { type: 'publishable', api_key: 'sb_publishable_' + 'x'.repeat(32) };
  const other = { type: 'secret', api_key: 'not-for-export' };
  const output = publicProjectRead(id, [key, other]);
  expect(output.response).toEqual([key]);
  output.check('url', 'https://' + id + '.supabase.co');
  output.check('publishable', key.api_key);
  expect(() => output.check('publishable', other.api_key)).toThrow();
  expect(() => output.check('url', 'https://other.supabase.co')).toThrow();
  expect(() => publicProjectRead(id, [other])).toThrow();
  expect(() => publicProjectRead(id, [key, key])).toThrow();
});
