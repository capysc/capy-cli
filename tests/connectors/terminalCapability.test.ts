import { expect, test } from 'bun:test';
import { validateChecklist, validatePlan } from '../../src/portable/flowContract';
import { runnerCoverage } from '../../src/portable/coverage';
import { terminalSource, publicRead, terminalProof, terminalRoute } from '../../src/portable/terminalCapability';
import { readProfiles } from '../../src/portable/transportPolicy';
import { examples, fixtureRelease } from './fixtures/flowPlans';
import { profiles, terminal } from './fixtures/transportProfiles';

const [, , { plan, map }] = examples;
const rows = plan.steps.map(({ id, title }) => ({ id, title }));
import { testData } from '../connectorTestData';
import type { Spec } from '../../src/portable/definition';

type Sample = Readonly<{
  spec: Spec;
  grant: Parameters<typeof terminalProof>[1];
  id: string;
  source: Readonly<{ id: string; account_id: string; label: string }>;
  row: Readonly<Record<string, string>>;
  key: Readonly<Record<string, string>>;
  other: Readonly<Record<string, string>>;
  url: string;
}>;
const { spec, grant, id, source, row, key, other, url } = testData<Sample>('terminal.json');
const release = fixtureRelease(spec);

test('a new service can request reviewed pairing without inheriting a historic alias', () => {
  const coverage = runnerCoverage(release, profiles);
  expect(coverage.executionAuthorized).toBeFalse();
  expect(coverage.completeRoutes).toEqual(['cli']);
  for (const action of ['add', 'edit'] as const) {
    const mappings = action === 'add' ? map : map.slice(1);
    const result = validateChecklist(rows, release, release.hash, mappings, action, profiles);
    if (!result.ok) throw Error(result.code);
    expect(result.plan.steps[1]).toMatchObject({ panels: ['access.tool-login'] });
    const old = { ...result.plan, steps: plan.steps };
    expect(validatePlan(old, release, release.hash, mappings, action, profiles).ok).toBeFalse();
  }
  expect(terminalProof(release.spec, grant, release.hash, profiles).wire).toEqual({
    protocol: 'terminal-pairing', hash: release.hash, tool: terminal.tool, endpoint: grant.challenge.base,
    sessionParam: terminal.sessionParam, publicKeyParam: terminal.publicKeyParam,
  });
  expect(terminalRoute(examples[2].release.spec, 'cli', profiles)).toBe('legacy');
});

test('missing, malformed and ambiguous authorities confer no privilege', () => {
  for (const policy of [[], [...profiles,{ ...terminal, id: 'ambiguous' }],
    ...[{ endpoint: terminal.endpoint.replace('https:', 'http:') }, { cli: {} }, { params: { [terminal.sessionParam]: 'wrong' } }]
      .map(change => readProfiles({ version: 1, profiles: [{ ...terminal, ...change }] }))]) {
    expect(runnerCoverage(release, policy).completeRoutes).toEqual([]);
    expect(() => terminalProof(release.spec, grant, release.hash, policy)).toThrow();
  }
});

test('reject incomplete pairing, new scopes, dangerous fields, altered version or destination', () => {
  for (const patch of [
    { hosts: ['other.example.test'] }, { tools: [{ name: terminal.tool, exact: '9.0.0' }] },
    { fields: spec.fields.map(f => ({ ...f, type: 'text' })) },
    { operations: spec.operations.map(op => ({ ...op, scopes: [...op.scopes, 'write'] })) },
    { operations: spec.operations.map(op => op.verb === 'discover' ? { ...op, scopes: ['runner:terminal-pairing'] } : op) },
  ]) {
    const changed = fixtureRelease({ ...spec, ...patch });
    expect(validateChecklist(rows, changed, changed.hash, map, 'add', profiles).ok).toBeFalse();
    expect(() => terminalProof(changed.spec, grant, changed.hash, profiles)).toThrow();
  }
  for (const patch of [
    { tool: 'other' }, { version: '4.0.0' }, { login: ['other'] }, { discover: ['other'] },
    { read: [...terminal.cli.read, '--linked'] },
    ...[{ base: 'https://other.test/login' }, { session: 'other' }, { publicKey: 'other' }]
      .map(change => ({ challenge: { ...grant.challenge, ...change } })),
  ]) expect(() => terminalProof(release.spec, { ...grant, ...patch }, release.hash, profiles)).toThrow();
});

test('authorize only actual account membership and the selected public outputs', () => {
  const display = terminalSource.bind(null, terminal.cli.source);
  expect(display(source, [row])).toEqual({ ...source, label: row.title });
  expect(() => display({ ...source, account_id: 'other' }, [row])).toThrow();
  expect(() => display(source, [row, row])).toThrow();
  const read = publicRead.bind(null, terminal.cli, id);
  const output = read([{ ...key, secret: 'hidden' }, other]);
  expect(output.response).toEqual([key]);
  output.check('url', url);
  output.check('publishable', key.value);
  expect(() => output.check('publishable', other.value)).toThrow();
  expect(() => output.check('url', url + '/other')).toThrow();
  expect(() => read([other])).toThrow();
  expect(() => read([key, key])).toThrow();
});
