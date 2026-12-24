import { expect, test } from 'bun:test';
import { apiTool, type ApiHost } from '../../src/portable/apiTool';
import { savedFields } from '../../src/portable/savedFields';
import type { Portable } from '../../src/portable/exercise';
import type { Mapping } from '../../src/connectors/connectorManifest';
import type { Source } from '../../src/portable/configuration';
import { testData } from '../connectorTestData';

type Request = ReturnType<ApiHost['expected']>;
type Response = Readonly<Record<string, string>>;
type Sample = Readonly<{
  source: Source;
  request: Request;
  release: Portable;
  price: Mapping;
  token: Mapping;
  response: Response;
  access: string;
  account: string;
  savedFields: readonly string[];
  issuance: Readonly<{
    mappings: readonly [Mapping, Mapping];
    mintRequest: Request;
    pkg: Portable;
    operation: string;
    response: Response;
  }>;
}>;
const sample = testData<Sample>('saved-fields.json');
const { release, source, request, price, token, response, access, account } = sample;
const op = release.spec.operations.find(op => op.verb === 'read')!;
const host: ApiHost = {
  access, account, hash: release.hash, parameters: {}, savedFields: sample.savedFields,
  check: () => undefined, login: async () => true,
  expected: () => request, request: async () => response,
  saved: async (resource, field) => resource === source && field === token.field ? 'synthetic' : null,
  seal: async () => { throw Error('Unexpected issuance'); },
};
const prepare = async (provider: ApiHost) =>
  (await apiTool(release, provider, [price, token])).prepare(source, 'add', {});

test('only the authenticated host can supply a sealed application field', async () => {
  const ready = await prepare(host);
  expect(ready.approval).toBeUndefined();
  expect(await ready.collect()).toEqual([{ ...price, value: response[price.field] }, { ...token, value: 'synthetic' }]);
  await expect(prepare({ ...host, savedFields: [] })).rejects.toThrow('SCOPE_CHANGED');
  const missing = await prepare({ ...host, saved: async () => null });
  await expect(missing.collect()).rejects.toThrow('SCOPE_CHANGED');
  const injected = await prepare({ ...host, request: async () => ({ ...response, [token.field]: 'forged' }) });
  await expect(injected.collect()).rejects.toThrow('EXERCISE_FAILED');
});

test('unmapped fields stay sealed on Edit and changed accounts fail', async () => {
  const runner = await apiTool(release, { ...host, savedFields: [], saved: async () => { throw Error(); } }, [price]);
  const step = await runner.prepare(source, 'edit', {});
  expect(await step.collect()).toEqual([{ ...price, value: response[price.field] }]);
  const other = await runner.prepare({ ...source, account_id: 'other' }, 'edit', {});
  await expect(other.collect()).rejects.toThrow('SCOPE_CHANGED');
});

test('saved fields must be distinct, declared server secrets on an ambient API read', () => {
  for (const scopes of [['runner:saved:' + price.field], ['runner:saved:other'], [...op.scopes, 'runner:saved:' + token.field]]) {
    expect(() => savedFields(release.spec, { ...op, scopes })).toThrow('INVALID_SAVED_FIELD');
  }
  expect(() => savedFields(release.spec, { ...op, verb: 'mint' })).toThrow('INVALID_SAVED_FIELD');
});

test('Add and separately authorized replacement require issuance approval and recover a completed issuance', async () => {
  const { mock } = await import('bun:test');
  const { mappings, mintRequest, pkg, operation, response } = sample.issuance;
  const [reference, key] = mappings;
  const issue = mock(async () => 'synthetic');
  const provider: ApiHost = {
    ...host, issue, expected: id => id === operation ? mintRequest : request,
    saved: async () => null, request: async () => response,
  };
  const add = await (await apiTool(pkg,provider,mappings)).prepare(source,'add',{});
  expect(add.approval?.request).toEqual(mintRequest);
  await expect(add.collect()).rejects.toThrow();
  expect(issue).not.toHaveBeenCalled();
  expect(await add.collect(add.approval)).toEqual([{...reference,value:source.id},{...key,value:'synthetic'}]);
  const original = '1'.repeat(16);
  const edit = (runner: ApiHost, hash=original) => apiTool(pkg,runner,[key]).then(api=>api.prepare(source,'edit',{},hash));
  await expect(edit(provider)).rejects.toThrow();
  const auth = {...provider,replaceHash:original};
  await expect(edit(auth,'2'.repeat(16))).rejects.toThrow();
  const plan = await edit(auth);
  await expect(plan.collect()).rejects.toThrow();
  expect(issue).toHaveBeenCalledTimes(1);
  expect(await plan.collect(plan.approval)).toEqual([{...key,value:'synthetic'}]);
  const recovered = await edit({...auth,saved:async()=>'synthetic'});
  expect(recovered.sealed).toBe(true);
  expect(recovered.approval).toBeUndefined();
  expect(await recovered.collect()).toEqual([{...key,value:'synthetic'}]);
  expect(issue).toHaveBeenCalledTimes(2);
});

test('permission and the active flow must survive provider reads before a credential can be issued', async () => {
  const { mock } = await import('bun:test');
  const { mappings, mintRequest, pkg, operation, response } = sample.issuance;
  const issue = mock(async () => 'synthetic');
  const read = mock(async () => response);
  const preflight = mock(async () => {
    expect(read).toHaveBeenCalled();
    expect(issue).not.toHaveBeenCalled();
    throw Error('DENIED');
  });
  const provider: ApiHost = {
    ...host, issue, expected: id => id === operation ? mintRequest : request,
    saved: async () => null, request: read,
  };
  const denied = await (await apiTool(pkg, provider, mappings)).prepare(source, 'add', {});
  const afterInspection = mock(async () => { throw Error('STOPPED'); });
  await expect(denied.collect(denied.approval, preflight, afterInspection)).rejects.toThrow('STOPPED');
  expect(afterInspection).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(1);
  expect(preflight).not.toHaveBeenCalled();
  expect(issue).not.toHaveBeenCalled();
  await expect(denied.collect(denied.approval, preflight)).rejects.toThrow('DENIED');
  expect(preflight).toHaveBeenCalledTimes(1);
  expect(issue).not.toHaveBeenCalled();
  const allowed = mock(async () => undefined);
  const expired = { ...provider, check: () => { if (allowed.mock.calls.length) throw Error('EXPIRED'); } };
  const stale = await (await apiTool(pkg, expired, mappings)).prepare(source, 'add', {});
  await expect(stale.collect(stale.approval, allowed)).rejects.toThrow('EXPIRED');
  expect(allowed).toHaveBeenCalledTimes(1);
  expect(issue).not.toHaveBeenCalled();
});
