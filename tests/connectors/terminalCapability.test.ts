import { expect, test } from 'bun:test';
import { validateChecklist, validatePlan } from '../../src/portable/flowContract';
import { runnerCoverage } from '../../src/portable/coverage';
import { terminalSource, publicRead, terminalProof, terminalRoute } from '../../src/portable/terminalCapability';
import { validPairingChallenge, validPairingReply } from '../../src/conversation/terminalPairing';
import { approvedArgs } from '../../src/portable/localTool';
import { challengeIn } from '../../src/portable/toolLogin';
import { readProfiles } from '../../src/portable/transportPolicy';
import { examples, fixtureRelease } from './fixtures/flowPlans';
import { profiles, terminal } from './fixtures/transportProfiles';

const [, , { plan, map }] = examples;
const rows = plan.steps.map(({ id, title }) => ({ id, title }));
import { testData } from '../connectorTestData';
import type { Spec } from '../../src/portable/definition';

type Sample = Readonly<{
  spec: Spec;
  alternateTemplate: string;
  foreignLogin: string;
  invalidParameter: string;
  challengeSample: Readonly<{ session: string; publicKey: string; reply: string }>;
  id: string;
  source: Readonly<{ id: string; account_id: string; label: string }>;
  row: Readonly<Record<string, string>>;
  key: Readonly<Record<string, string>>;
  other: Readonly<Record<string, string>>;
  url: string;
}>;
const { spec, alternateTemplate, foreignLogin, invalidParameter, id, source, row, key, other, url, challengeSample } = testData<Sample>('terminal.json');
const release = fixtureRelease(spec);
const access = spec.access[0].id;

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
  expect(terminalProof(release.spec, access, release.hash, profiles).wire).toEqual({
    protocol: 'terminal-pairing', hash: release.hash, tool: terminal.tool, endpoint: terminal.endpoint,
    sessionParam: terminal.sessionParam, publicKeyParam: terminal.publicKeyParam,
  });
  expect(terminalRoute(examples[2].release.spec, 'cli', profiles)).toBe('legacy');
});

test('missing, malformed and ambiguous authorities confer no privilege', () => {
  for (const policy of [[], [...profiles,{ ...terminal, id: 'ambiguous' }],
    ...[{ endpoint: terminal.endpoint.replace('https:', 'http:') }, { cli: {} }, { params: { [terminal.sessionParam]: 'wrong' } }]
      .map(change => readProfiles({ version: 1, profiles: [{ ...terminal, ...change }] }))]) {
    expect(runnerCoverage(release, policy).completeRoutes).toEqual([]);
    expect(() => terminalProof(release.spec, access, release.hash, policy)).toThrow();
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
    expect(() => terminalProof(changed.spec, access, changed.hash, profiles)).toThrow();
  }
  expect(() => terminalProof(spec, 'other', release.hash, profiles)).toThrow();
});

test('only exact command arguments from the reviewed profile can reach the executable', () => {
  const { profile } = terminalProof(spec, access, release.hash, profiles);
  const { cli, tool } = profile;
  for (const template of [cli.login, cli.discover, cli.read]) {
    const args = template.map(arg => arg.replaceAll('{resource}', id));
    expect(approvedArgs(template, { tool, args }, tool, id)).toEqual(args);
    expect(() => approvedArgs(template, { tool: 'other', args }, tool, id)).toThrow();
    expect(() => approvedArgs(template, { tool, args: [...args, '--linked'] }, tool, id)).toThrow();
  }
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

test('the reviewed transport supplies the challenge format, exact parameters and reply format', () => {
  const { session, publicKey, reply } = challengeSample;
  const params = new URLSearchParams({ ...terminal.params, [terminal.sessionParam]: session,
    [terminal.publicKeyParam]: publicKey });
  const href = terminal.endpoint + '?' + params;
  const { challenge } = terminalProof(spec, access, release.hash, profiles);
  const parse = (value: string) => challengeIn(value, challenge, terminal.pairing, terminal.params);
  expect(parse(foreignLogin + '?' + params)).toBeUndefined();
  expect(parse(href)).toEqual({ session, publicKey });
  expect(parse('Sign in\n  ' + href)).toEqual({ session, publicKey });
  const relaxed = { ...terminal.pairing, sessionPattern: '^[a-z]+$' };
  expect(validPairingChallenge('a'.repeat(55), publicKey, relaxed)).toBeTrue();
  expect(validPairingChallenge('a'.repeat(56), publicKey, relaxed)).toBeFalse();
  expect(parse(href.replace(session, session + '1'))).toBeUndefined();
  expect(parse(href.replace(publicKey, publicKey.slice(1)))).toBeUndefined();
  expect(parse(href + '&extra=1')).toBeUndefined();
  expect(parse(href + ' ' + href)).toBeUndefined();
  expect(parse('https://other.test/?next=' + href)).toBeUndefined();
  expect(validPairingReply(reply, terminal.pairing)).toBeTrue();
  expect(validPairingReply(reply.slice(1), terminal.pairing)).toBeFalse();
  for (const change of [
    { pairing: undefined }, { pairing: { ...terminal.pairing, sessionPattern: '.*' } },
    { pairing: { ...terminal.pairing, sessionPattern: '^.*$' } },
    { sessionParam: invalidParameter },
    { cli: { ...terminal.cli, env: { PATH: '{home}' } } },
    { cli: { ...terminal.cli, env: { CUSTOM: '{home}/../another' } } },
    { cli: { ...terminal.cli, outputList: undefined } },
  ]) expect(readProfiles({ version: 1, profiles: [{ ...terminal, ...change }] })).toEqual([]);
});

test('changing the signed list projections changes both reads without accepting an undeclared layout', () => {
  const projection = { ...terminal.cli, source: { ...terminal.cli.source, list: 'inventory.items' },
    outputList: 'payload.rows' };
  const display = terminalSource.bind(null, projection.source, source);
  expect(display({ inventory: { items: [row] } })).toEqual({ ...source, label: row.title });
  expect(() => display([row])).toThrow();
  const read = publicRead.bind(null, projection, id);
  expect(read({ payload: { rows: [key, other] } }).response).toEqual([key]);
  expect(() => read([key, other])).toThrow();
});

test('a missing reviewed read command disables the route', () => {
  const profiles = readProfiles({ version: 1, profiles: [{ ...terminal, cli: { ...terminal.cli, read: [] } }] });
  expect(() => terminalProof(spec, access, release.hash, profiles)).toThrow();
});

test('multiple fields of one type require explicit, independent projections', () => {
  const [first, second] = spec.fields;
  const fields = [first, { ...second, type: first.type }];
  const changed = { ...spec, fields };
  expect(terminalRoute(changed, access, profiles)).toBe('unsupported');
  const alternate = alternateTemplate;
  const rules = { [first.field]: terminal.cli.outputs[first.type], [second.field]: { template: alternate } };
  const transport = { ...terminal, types: [first.type], cli: { ...terminal.cli, outputs: {
    [first.type]: { fields: rules },
  } } };
  const authorities = readProfiles({ version: 1, profiles: [transport] });
  expect(terminalRoute(changed, access, authorities)).toBe('terminal-pairing');
  const [approved] = authorities;
  if (approved.protocol !== 'terminal-pairing') throw Error('Expected pairing');
  const projection = publicRead(approved.cli, id, []);
  projection.check(first.type, url, first.field);
  projection.check(first.type, alternate.replace('{resource}', id), second.field);
  expect(() => projection.check(first.type, url, second.field)).toThrow();
  expect(() => projection.check(first.type, url)).toThrow();
});
