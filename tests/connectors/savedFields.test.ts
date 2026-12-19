import { expect, test } from 'bun:test';
import { apiTool, type ApiHost } from '../../src/portable/apiTool';
import { savedFields } from '../../src/portable/savedFields';
import type { Portable } from '../../src/portable/exercise';

const route = { id: 'api', method: 'api', auth: 'ambient' } as const;
const price = { field: 'plan', variable: 'PLAN' };
const token = { field: 'key', variable: 'PRIVATE_TOKEN' };
const source = { id: 'resource', label: 'Fixture', account_id: 'account' };
const request = { method: 'GET', url: 'https://fixture.test/catalog' } as const;
const op = {
  id: 'read', verb: 'read', resource: 'item', access: ['api'],
  fields: ['plan', 'key'], scopes: ['catalog:read', 'runner:saved:key'],
};
const inspect = { ...op, id: 'inspect', verb: 'inspect', fields: [], scopes: ['catalog:read'] };
const release: Portable = {
  hash: 'digest', specHash: '', artifact: '',
  spec: {
    id: 'fixture', service: 'fixture', version: 1, label: 'Fixture', hosts: ['fixture.test'], tools: [],
    access: [route], resources: [{ id: 'item', label: 'Item' }], operations: [op, inspect],
    fields: [
      { field: 'plan', type: 'text', exposure: 'server', label: 'Plan' },
      { field: 'key', type: 'secret', exposure: 'server', label: 'Application credential' },
    ],
  },
  implementations: [op, inspect].map(o => ({
    operation: o.id, access: 'api', handler: { kind: 'script', path: o.id },
  })),
  scripts: {
    inspect: 'export default input => input.phase==="request" ? '+JSON.stringify(request)+' : {ready:true,records:[]}',
    read: 'export default input => input.phase==="request" ? '+JSON.stringify(request)+' : input.response',
  },
};
const host: ApiHost = {
  access: 'api', account: 'account', hash: release.hash, parameters: {}, savedFields: ['key'],
  check: () => undefined, login: async () => true,
  expected: () => request, request: async () => ({ plan: 'annual' }),
  saved: async (resource, field) => resource === source && field === 'key' ? 'synthetic' : null,
  seal: async () => { throw Error('Unexpected issuance'); },
};
const prepare = async (grant: ApiHost) =>
  (await apiTool(release, grant, [price, token])).prepare(source, 'add', {});

test('only the local grant can supply a sealed application field', async () => {
  const ready = await prepare(host);
  expect(ready.approval).toBeUndefined();
  expect(await ready.collect()).toEqual([{ ...price, value: 'annual' }, { ...token, value: 'synthetic' }]);
  await expect(prepare({ ...host, savedFields: [] })).rejects.toThrow('SCOPE_CHANGED');
  const missing = await prepare({ ...host, saved: async () => null });
  await expect(missing.collect()).rejects.toThrow('SCOPE_CHANGED');
  const injected = await prepare({ ...host, request: async () => ({ plan: 'annual', key: 'forged' }) });
  await expect(injected.collect()).rejects.toThrow('EXERCISE_FAILED');
});

test('unmapped fields stay sealed on Edit and changed accounts fail', async () => {
  const runner = await apiTool(release, { ...host, savedFields: [], saved: async () => { throw Error(); } }, [price]);
  const step = await runner.prepare(source, 'edit', {});
  expect(await step.collect()).toEqual([{ ...price, value: 'annual' }]);
  const other = await runner.prepare({ ...source, account_id: 'other' }, 'edit', {});
  await expect(other.collect()).rejects.toThrow('SCOPE_CHANGED');
});

test('saved fields must be distinct, declared server secrets on an ambient API read', () => {
  for (const scopes of [['runner:saved:plan'], ['runner:saved:other'], [...op.scopes, 'runner:saved:key']]) {
    expect(() => savedFields(release.spec, { ...op, scopes })).toThrow('INVALID_SAVED_FIELD');
  }
  expect(() => savedFields(release.spec, { ...op, verb: 'mint' })).toThrow('INVALID_SAVED_FIELD');
});
