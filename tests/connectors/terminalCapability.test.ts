import { expect, test } from 'bun:test';
import { validateChecklist, validatePlan } from '../../src/portable/flowContract';
import { runnerCoverage } from '../../src/portable/coverage';
import { terminalSource, publicRead, terminalProof, terminalRoute } from '../../src/portable/terminalCapability';
import { readProfiles } from '../../src/portable/transportPolicy';
import { examples, fixtureRelease } from './fixtures/flowPlans';
import { profiles, terminal } from './fixtures/transportProfiles';
import { studio as project } from './fixtures/transportExamples';

const [, , { plan, map }] = examples;
const rows = plan.steps.map(({ id, title }) => ({ id, title }));
const spec = {
  ...project, id: 'activity', service: 'activity', tools: [{ name: 'paperctl', exact: '7.8.9' }],
  access: [{ id: 'cli', method: 'cli', auth: 'tool_login', tool: 'paperctl' }],
  operations: project.operations.map(op => ({ ...op, access: ['cli'],
    scopes: op.verb === 'discover' ? ['desk:list', 'runner:terminal-pairing'] : ['desk:embed'] })),
};
const release = fixtureRelease(spec);
const grant = {
  access: 'cli', tool: 'paperctl', version: '7.8.9',
  challenge: { base: 'https://api.example.test/pair', session: 'ticket', publicKey: 'key' },
  login: ['authorize','--offline'], discover: ['desk','list'], read: ['embed','--desk={resource}'],
};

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
    protocol: 'terminal-pairing', hash: release.hash, tool: 'paperctl', endpoint: grant.challenge.base,
    sessionParam: 'ticket', publicKeyParam: 'key',
  });
  expect(terminalRoute(examples[2].release.spec, 'cli', profiles)).toBe('legacy');
});

test('missing, malformed and ambiguous authorities confer no privilege', () => {
  for (const policy of [[], [...profiles,{ ...terminal, id: 'ambiguous' }],
    ...[{ endpoint: 'http://api.example.test/pair' }, { cli: {} }, { params: { ticket: 'wrong' } }]
      .map(change => readProfiles({ version: 1, profiles: [{ ...terminal, ...change }] }))]) {
    expect(runnerCoverage(release, policy).completeRoutes).toEqual([]);
    expect(() => terminalProof(release.spec, grant, release.hash, policy)).toThrow();
  }
});

test('reject incomplete pairing, new scopes, dangerous fields, altered version or destination', () => {
  for (const patch of [
    { hosts: ['other.example.test'] }, { tools: [{ name: 'paperctl', exact: '9.0.0' }] },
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
    { read: ['embed', '--linked'] },
    ...[{ base: 'https://other.test/login' }, { session: 'other' }, { publicKey: 'other' }]
      .map(change => ({ challenge: { ...grant.challenge, ...change } })),
  ]) expect(() => terminalProof(release.spec, { ...grant, ...patch }, release.hash, profiles)).toThrow();
});

test('authorize only actual account membership and the selected public outputs', () => {
  const id = 'doc-123';
  const source = { id, account_id: 'org1', label: 'package claim' };
  const row = { desk: id, owner: 'org1', title: 'Kitchen' };
  const display = terminalSource.bind(null, terminal.cli.source);
  expect(display(source, [row])).toEqual({ ...source, label: row.title });
  expect(() => display({ ...source, account_id: 'other' }, [row])).toThrow();
  expect(() => display(source, [row, row])).toThrow();
  const key = { category: 'browser', value: 'open_' + 'x'.repeat(12) };
  const other = { category: 'secret', value: 'not-for-export' };
  const read = publicRead.bind(null, terminal.cli, id);
  const output = read([{ ...key, secret: 'hidden' }, other]);
  expect(output.response).toEqual([key]);
  output.check('url', 'https://desk.example.test/' + id);
  output.check('publishable', key.value);
  expect(() => output.check('publishable', other.value)).toThrow();
  expect(() => output.check('url', 'https://desk.example.test/other')).toThrow();
  expect(() => read([other])).toThrow();
  expect(() => read([key, key])).toThrow();
});
