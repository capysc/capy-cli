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

test('Resend Add and explicitly granted Edit require sending-key approval and recover a completed issuance', async () => {
  const { mock } = await import('bun:test');
  const key = {field:'sending', variable:'RESEND_API_KEY'};
  const domain = {field:'domain_id', variable:'RESEND_VERIFIED_DOMAIN_ID'};
  const mintRequest = {method:'POST',url:'https://fixture.test/api-keys',body:{permission:'sending_access',domain_id:source.id}} as const;
  const read = {...op,fields:[domain.field],scopes:['domains:read']};
  const mint = {...op,id:'issue',verb:'mint',fields:[key.field],scopes:['api-keys:create:sending_access']};
  const spec = {...release.spec,service:'resend',fields:[
    {...release.spec.fields[0],field:domain.field}, {...release.spec.fields[1],field:key.field},
  ],operations:[read,inspect,mint]};
  const pkg = {...release,spec,implementations:[...release.implementations,
    {operation:'issue',access:'api',handler:{kind:'script',path:'issue'}}],
    scripts:{...release.scripts,issue:'export default () => '+JSON.stringify(mintRequest).replace(/^(.+)$/, '($1)')}};
  const issue = mock(async ()=>'synthetic');
  const grant: ApiHost = {...host,issue,expected:op=>op==='issue'?mintRequest:request,
    saved:async()=>null, request:async()=>({domain_id:source.id})};
  const add = await (await apiTool(pkg,grant,[domain,key])).prepare(source,'add',{});
  expect(add.approval?.request).toEqual(mintRequest);
  await expect(add.collect()).rejects.toThrow();
  expect(issue).not.toHaveBeenCalled();
  expect(await add.collect(add.approval)).toEqual([{...domain,value:source.id},{...key,value:'synthetic'}]);
  const original = '1'.repeat(16);
  const edit = (runner: ApiHost, hash=original) => apiTool(pkg,runner,[key]).then(api=>api.prepare(source,'edit',{},hash));
  await expect(edit(grant)).rejects.toThrow();
  const auth = {...grant,replaceHash:original};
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
