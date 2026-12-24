import { expect, mock, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import {
  approvalHash,
  bundleHash,
  parseBindings,
  parseBundle,
  parseDraft,
  runBinding,
  type Host,
} from '../../src/connectors/connectorBundle';
import { readFileSync } from 'node:fs';
import { exerciseBundle, verifyFixture } from '../../src/connectors/exerciseBundle';
import { examplesRoot, testData } from '../connectorTestData';

const examples = testData<readonly Readonly<{ service: string; invalid: string; location: string }>[]>('examples.json');
const primary = examples[0].service;
const readJson = (file: string, service = primary) =>
  JSON.parse(readFileSync(join(examplesRoot, service, file), 'utf8'));
const implementation = readJson('bundle.json');
const selected = readJson('draft.json');
const privateData = readJson('bindings.json');
const bundle = parseBundle(implementation);
const draft = parseDraft(selected);
const bindings = parseBindings(privateData, bundle, draft);

test('one generated implementation serves distinct browser and worker requirements', async () => {
  expect(bundleHash(bundle)).toBe(bindings.bundle_hash);
  expect(await exerciseBundle(bundle, draft, bindings)).toMatchObject({
    wrongBranchRejected: true,
    revocationEnforced: true,
    staleApprovalRejected: true,
    malformedOutputRejected: true,
    browserSecretRejected: true,
    targets: [
      { runtime: 'browser', fields: ['endpoint', 'publishable'] },
      { runtime: 'server', fields: ['endpoint', 'secret'] },
    ],
  });
  expect(() =>
    parseBindings({ ...bindings, projects: bindings.projects.slice(0, 1) }, bundle, draft),
  ).toThrow();
  expect(() => parseBindings(bindings, bundle, { ...draft, intent_revision: 2 })).toThrow();
  expect(() => parseBindings(bindings, bundle, { ...draft, service_id: 'other' })).toThrow();
  const update = { ...bundle, manifest: { ...bundle.manifest, label: 'New edition' } };
  expect(() => parseBindings(bindings, update, draft)).toThrow();
});

test('an untrusted bundle cannot supply a command, substitute a discovery key, or select more data', () => {
  for (const invalid of [
    { ...bundle, exec: 'run' },
    { ...bundle, script: 'file' },
    { ...bundle, discover: { ...bundle.discover, id: 'constructor' } },
    { ...bundle, read: bundle.read.map((r) => ({ ...r, key: 'nested.key' })) },
    { ...bundle, read: bundle.read.map((r) => ({ ...r, from: 'source' })) },
    { ...bundle, read: bundle.read.slice(1) },
    { ...bundle, read: bundle.read.map((r) => ({ ...r, from: 'shell' })) },
  ])
    expect(() => parseBundle(invalid)).toThrow('INVALID_MANIFEST');
});

test('authorization is rechecked after discovery and read, with no extra requested output', async () => {
  const sample = testData<Readonly<{
    discovery: Readonly<Record<string, string>>;
    response: Readonly<Record<string, string>>;
    extra: Readonly<Record<string, string>>;
    rules: Parameters<Host['read']>[0];
  }>>('bundle-case.json');
  const scope = {
    org_id: bindings.org_id,
    owner: 'alice',
    account: 'first-provider-account',
    source: bindings.source,
    intent_revision: 1,
    ...bindings.projects[0],
  };
  const approval = {
    owner: scope.owner,
    hash: approvalHash(scope, bindings),
    status: 'approved',
  } as const;
  const seal = mock(async () => {});
  const read = mock(async (_rules: unknown, _selected: unknown) => ({
    input: {},
    response: sample.response,
  }));
  const host: Host = {
    current: async () => scope,
    grant: async () => approval,
    seal,
    read,
    discover: async () => [sample.discovery],
  };
  const discover = mock(host.discover);
  for (const wrong of [
    { ...scope, ...bindings.projects[1] },
    { ...scope, account: 'other' },
    { ...scope, account: '' },
  ]) {
    await expect(
      runBinding(bundle, draft, bindings, { ...host, discover, current: async () => wrong }),
    ).rejects.toThrow('SCOPE_CHANGED');
  }
  expect(discover).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  const grant = mock(async (): ReturnType<Host['grant']> => ({ ...approval, status: 'revoked' }))
    .mockResolvedValueOnce(approval)
    .mockResolvedValueOnce(approval);
  await expect(runBinding(bundle, draft, bindings, { ...host, grant })).rejects.toThrow('SCOPE_CHANGED');
  expect(read.mock.calls[0][1]).toEqual({ account: scope.account, source: scope.source });
  expect(read.mock.calls[0][0]).toEqual(sample.rules);
  expect(seal).not.toHaveBeenCalled();
  await expect(
    runBinding(bundle, draft, bindings, {
      ...host,
      discover: async () => [{ id: 'other', name: 'Example' }],
    }),
  ).rejects.toThrow('SOURCE_UNAVAILABLE');
  expect(read).toHaveBeenCalledTimes(1);
  const switched = mock(async () => ({ ...scope, account: 'different' }))
    .mockResolvedValueOnce(scope)
    .mockResolvedValueOnce(scope)
    .mockResolvedValueOnce(scope);
  await expect(runBinding(bundle, draft, bindings, { ...host, current: switched })).rejects.toThrow(
    'SCOPE_CHANGED',
  );
  expect(read).toHaveBeenCalledTimes(2);
  expect(seal).not.toHaveBeenCalled();
  const extra = async () => ({
    response: sample.extra,
    input: {},
  });
  await expect(runBinding(bundle, draft, bindings, { ...host, read: extra })).rejects.toThrow(
    'INVALID_PROVIDER_OUTPUT',
  );
  expect(seal).not.toHaveBeenCalled();
  const unknown = mock(async () => {
    throw new Error('TIMEOUT');
  });
  await expect(runBinding(bundle, draft, bindings, { ...host, seal: unknown })).rejects.toThrow('TIMEOUT');
  expect(unknown).toHaveBeenCalledTimes(1);
});

test('agent gets the right file, pointer and remedy for bad dependencies, project and browser secrets', () => {
  const run = (file: string, extra: readonly string[] = []) => {
    const result = spawnSync(
      'node',
      [join(__dirname, '../../bin/capy-staging'), 'connector', 'test', file, ...extra, '--json'],
      {
        cwd: join(examplesRoot, primary),
        env: { PATH: process.env.PATH, CAPY_API_URL: 'http://127.0.0.1:1' },
        encoding: 'utf8',
      },
    );
    expect(result.stderr).toBe('');
    expect(result.status).toBe(1);
    return JSON.parse(result.stdout);
  };
  expect(run('bad-dependency.json')).toMatchObject({
    code: 'INVALID_MANIFEST',
    file: 'bad-dependency.json',
    location: '/manifest/dependencies/0',
  });
  for (const file of ['browser-secret.json', 'browser-direct-secret.json', 'wrong-project.json']) {
    const error = run('bundle.json', ['--draft', 'draft.json', '--bindings', file]);
    expect(error).toMatchObject({
      file,
      code: 'INVALID_MANIFEST',
      location: file.startsWith('wrong') ? '/projects/1/project_id' : '/projects/0/variables',
    });
    expect(error.remedy.length).toBeGreaterThan(5);
  }
}, 20000);

test('the independent contract catches typos, wrong classification and swapped columns', async () => {
  const fixture = readJson('fixture.json');
  expect(() => verifyFixture(bundle, fixture)).not.toThrow();
  for (const key of ['publishible_key', 'differentKey']) {
    const wrong = parseBundle({
      ...bundle,
      read: bundle.read.map((r) => (r.field === 'publishable' ? { ...r, key } : r)),
    });
    expect(() => verifyFixture(wrong, fixture)).toThrow('INVALID_MANIFEST');
  }
  for (const key of ['service_role', 'secretKey', 'PRIVATE_KEY', 'api-token']) {
    expect(() =>
      parseBundle({
        ...bundle,
        read: bundle.read.map((r) => (r.field === 'publishable' ? { ...r, key } : r)),
      }),
    ).toThrow('INVALID_MANIFEST');
  }
  const switched = parseBundle({
    ...bundle,
    manifest: {
      ...bundle.manifest,
      outputs: bundle.manifest.outputs.map((o) => (o.field === 'publishable' ? { ...o, type: 'secret' } : o)),
    },
  });
  expect(() => verifyFixture(switched, fixture)).toThrow('INVALID_MANIFEST');
  const unused = bindings.projects.slice(0, 1);
  const result = await exerciseBundle(
    bundle,
    { ...draft, bindings: draft.bindings.slice(0, 1) },
    { ...bindings, projects: unused },
  );
  expect(result.checked).toEqual(['endpoint', 'publishable']);
});

test('one staging CLI accepts all three synthetic bundles and rejects incorrect scope and authority', () => {
  expect(examples.length).toBeGreaterThanOrEqual(3);
  for (const { service, invalid, location } of examples) {
    const cwd = join(examplesRoot, service);
    const run = (file: string, extra: readonly string[], status: number) => {
      const result = spawnSync(
        'node',
        [join(__dirname, '../../bin/capy-staging'), 'connector', 'test', file, ...extra, '--json'],
        {
          cwd,
          env: { PATH: process.env.PATH, CAPY_API_URL: 'http://127.0.0.1:1' },
          encoding: 'utf8',
          timeout: 10000,
        },
      );
      expect(result.stderr).toBe('');
      expect(result.status).toBe(status);
      expect(result.stdout).not.toContain('synthetic-');
      return JSON.parse(result.stdout);
    };
    const args = ['--draft', 'draft.json', '--fixture', 'fixture.json', '--bindings'];
    const report = run('bundle.json', [...args, 'bindings.json'], 0);
    expect(report).toMatchObject({
      service,
      offline: true,
      builtin: false,
      fixtureVerified: true,
      hash: readJson('bindings.json', service).bundle_hash,
      results: {
        malformedOutputRejected: true,
        revocationEnforced: true,
        wrongBranchRejected: true,
        staleApprovalRejected: true,
        browserSecretRejected: true,
      },
    });
    expect(run('bundle.json', [...args, 'wrong-project.json'], 1)).toMatchObject({
      file: 'wrong-project.json',
      code: 'INVALID_MANIFEST',
    });
    expect(run(invalid, [], 1)).toMatchObject({ location });
  }
  const other = parseDraft(readJson('draft.json', examples.at(-1)!.service));
  expect(() =>
    parseBindings(privateData, bundle, { ...draft, service_id: null, service_name: other.service_name }),
  ).toThrow('INVALID_MANIFEST');
}, 40000);
