import { expect, test } from 'bun:test';
import { digest, parsePinnedRelease, parsePortable } from '../../src/portable/definition';
import { exercise } from '../../src/portable/exercise';

const spec = {
  connector: 2,
  id: 'fixture',
  service: 'fixture',
  label: 'Fixture',
  version: 1,
  hosts: ['api.example.test'],
  tools: [],
  access: [{ id: 'api', method: 'api', auth: 'ambient' }],
  resources: [{ id: 'project', label: 'Project' }],
  fields: [{ field: 'url', label: 'URL', exposure: 'public', type: 'url' }],
  operations: [
    { id: 'read', verb: 'read', resource: 'project', access: ['api'], fields: ['url'], scopes: ['read'] },
  ],
};
const text = JSON.stringify(spec);
const bundle = {
  spec,
  generated: { by: 'agent', spec_sha256: digest(text) },
  implementations: [{ operation: 'read', access: 'api', handler: { kind: 'script', path: 'ops/read.mjs' } }],
};
const release = (source: string) =>
  parsePortable(JSON.stringify({ bundle, scripts: { 'ops/read.mjs': source } }), text);
const code = `export default ({phase, response}) => {
  if (typeof process !== 'undefined' || typeof fetch !== 'undefined' || typeof require !== 'undefined') throw Error()
  if (phase === 'request') return {method:'GET',url:'https://api.example.test'}
  if (!response?.url) throw Error('hidden-error')
  return response
}`;
const good = release(code);
const pair = { operation: 'read', access: 'api' };
const expected = { url: 'https://api.example.test' };
const cases = [
  { ...pair, input: { phase: 'request' }, expected: { method: 'GET', ...expected } },
  { ...pair, input: { phase: 'response', response: expected }, expected },
  { ...pair, input: { phase: 'response' }, reject: true },
];

test('offline handlers produce the same report from reviewed bytes without source files', async () => {
  const fetched = parsePinnedRelease(good.artifact, good.hash);
  expect(await exercise(fetched, good.hash, cases)).toEqual(await exercise(good, good.hash, cases));
  expect(() => parsePinnedRelease(good.artifact + ' ', good.hash)).toThrow();
  expect(() => parsePortable(good.artifact, text + ' ')).toThrow();
  await expect(exercise(good, '0'.repeat(64), cases)).rejects.toThrow();
  await expect(exercise(good, good.hash, cases.slice(0, 2))).rejects.toThrow();
});
test('host imports, endless loops, runtime errors and undeclared fields fail closed', async () => {
  const extra = { ...expected, hidden: 'hidden-error' };
  const invalid = [...cases, { ...pair, input: { phase: 'response', response: extra }, expected: extra }];
  await expect(exercise(good, good.hash, invalid)).rejects.toThrow('EXERCISE_FAILED');
  for (const body of [
    "import 'node:fs';" + code,
    'export default () => {for(;;){}}',
    "throw Error('hidden-error');" + code,
  ]) {
    const sample = release(body);
    await expect(exercise(sample, sample.hash, cases)).rejects.toThrow('EXERCISE_FAILED');
  }
});

test('a synthetic expectation cannot authorize a different host', async () => {
  const wrong = release(code.replace('api.example.test', 'elsewhere.invalid'));
  const swapped = [
    { ...cases[0], expected: { method: 'GET', url: 'https://elsewhere.invalid' } },
    ...cases.slice(1),
  ];
  await expect(exercise(wrong, wrong.hash, swapped)).rejects.toThrow('EXERCISE_FAILED');
});

test('mint describes an inert API request and refuses arbitrary request options or methods', async () => {
  const { operationRunner } = await import('../../src/portable/exercise');
  const definition = { ...spec, operations: [{ ...spec.operations[0], verb: 'mint' }] };
  const content = JSON.stringify(definition);
  const parsed = parsePortable(JSON.stringify({
    bundle: { ...bundle, spec: definition, generated: { by: 'agent', spec_sha256: digest(content) } },
    scripts: { 'ops/read.mjs': 'export default ({proposal}) => proposal' },
  }), content);
  const run = await operationRunner(parsed);
  const request = (proposal: unknown) => run('mint', 'api', { phase: 'request', proposal });
  const ok = { method: 'POST', url: 'https://api.example.test/keys', body: { scope: 'selected' } };
  expect(request(ok)).toEqual(ok);
  for (const change of [
    { method: 'GET' }, { url: 'https://untrusted.invalid' }, { headers: {} }, { body: {} },
    { body: { scope: ['all'] } }, { body: { scope: 'bad\nvalue' } },
  ]) expect(() => request({ ...ok, ...change })).toThrow();
});

test('remote tool discovery must demonstrate its login exchange alongside discovery', async () => {
  const definition = {
    ...spec,
    tools: [{ name: 'demo', exact: '1.2.3' }],
    access: [{ id: 'cli', method: 'cli', auth: 'tool_login', tool: 'demo' }],
    operations: [{ ...spec.operations[0], id: 'discover', verb: 'discover', fields: [], access: ['cli'] }],
  };
  const sourceText = JSON.stringify(definition);
  const route = { operation: 'discover', access: 'cli' };
  const parsed = parsePortable(JSON.stringify({
    bundle: { spec: definition, generated: { by: 'agent', spec_sha256: digest(sourceText) },
      implementations: [{ ...route, handler: { kind: 'script', path: 'ops/discover.mjs' } }] },
    scripts: { 'ops/discover.mjs': 'export default ({result}) => { if (!result) throw Error(); return result }' },
  }), sourceText);
  const fixture = (phase: string, result: unknown) => ({ ...route, input: { phase, result }, expected: result });
  const examples = [
    fixture('request', { tool: 'demo', args: ['list'] }),
    fixture('response', [{ id: 'one', label: 'One', account_id: 'org' }]),
    { ...route, input: { phase: 'response' }, reject: true },
  ];
  await expect(exercise(parsed, parsed.hash, examples)).rejects.toThrow('LOGIN_CASE_REQUIRED');
  const login = { tool: 'demo', args: ['login'], challenge: 'https://api.example.test/login', reply: 'sealed_verification_code' };
  for (const challenge of [{ host: 'api.example.test' }, login.challenge + '?x=1', 'https://wrong.invalid/login']) {
    await expect(exercise(parsed, parsed.hash, [...examples, fixture('login', { ...login, challenge })])).rejects.toThrow();
  }
  expect((await exercise(parsed, parsed.hash, [...examples, fixture('login', login)])).cases).toBe(4);
});
