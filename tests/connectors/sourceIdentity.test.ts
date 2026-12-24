import { validPublicInput } from '../../src/portable/publicInputs';
import { expect, test } from 'bun:test';
import { terminalSource } from '../../src/portable/terminalCapability';
import { terminal } from './fixtures/transportProfiles';
const projectDisplay = terminalSource.bind(null, terminal.cli.source);
import { sourceIdentity } from '../../src/portable/sourceIdentity';
import { conversationApi } from '../../src/conversation/api';
const source = { id:'doc-123', account_id:'org123', label:'doc-123' };
const config = { configuration:1, organization_id:'org', connector_id:'connector', resource:'project',
  definition:{ id:'project', version:1, hash:'hash' }, revision:2, account_id:'org123', resource_id:source.id } as const;
import { testData } from '../connectorTestData';
const { project } = testData<Readonly<{ project: Readonly<Record<string,string>> }>>('terminal.json');
test('provider identity uses the matching account and resource only', () => {
  const row = projectDisplay(source,[project]);
  expect(sourceIdentity(config,row,false)).toEqual({configuration:config,used:false,account:'Example',resource:project.title});
  expect(sourceIdentity(config,{...row,account_id:'other'},true)).toBeUndefined();
  expect(sourceIdentity(config,{...row,id:'other'},true)).toBeUndefined();
  expect(() => projectDisplay(source,[{...project,owner:'other'}])).toThrow();
  expect(() => projectDisplay(source,[project,project])).toThrow();
  expect(sourceIdentity(config,source,true)).toEqual({configuration:config,used:true});
});
test('no label falls back to a raw id, URL or credential', () => {
  for (const label of [source.account_id,source.id,crypto.randomUUID(),'xy_secret', 'Customer ZZ_access','https://host','bad\nfield']) {
    expect(sourceIdentity(config,{...source,label},false,label)).toEqual({configuration:config,used:false});
  }
});
test('new short token prefixes stay off both suggestion channels', () => {
  for (const prefix of ['xy_', 'ZZ_', 'eyJ']) {
    expect(validPublicInput('email', prefix + 'demo@my.test')).toBeFalse();
    expect(validPublicInput('reference', prefix + 'opaque')).toBeFalse();
  }
  expect(validPublicInput('reference', 'doc_745')).toBeTrue();
});
test('only scoped presentation metadata leaves discovery', async () => {
  const request = conversationApi(async (method,path,body) => {
    expect([method,path]).toEqual(['POST','/flows/flow/conversation/identity']);
    expect(body).toEqual({configuration:config,resource:'mail.example',account:'Example',used:true});
    return {status:204,data:{}};
  });
  const result = {...source,label:'mail.example',credentials:'never send'};
  await request.reportIdentity!('flow',sourceIdentity(config,result,true,'Example')!);
});
