import { expect, test } from 'bun:test';
import { oauthProfile, oauthProof } from '../../src/portable/oauthCapability';
import { terminalProfile } from '../../src/portable/terminalCapability';
import { oldOAuth, profiles } from './fixtures/transportProfiles';
import { flowContract, validateChecklist, validatePlan } from '../../src/portable/flowContract';
import { examples, fixtureRelease } from './fixtures/flowPlans';
import mail from './fixtures/plan-resend-spec.json';
import project from './fixtures/plan-supabase-spec.json';

const [, resend, supabase] = examples;
const rows = supabase.plan.steps.map(({id,title}) => ({id,title}));

test('old plans retain the pairing alias, compact plans use the access capability', () => {
  const { release, map, validate, plan } = supabase;
  const current = validateChecklist(rows, release, release.hash, map, 'add', profiles);
  expect(current).toMatchObject({ok:true});
  if (!current.ok) throw Error(current.code);
  expect(current.plan.steps[1]).toMatchObject({panels:['access.tool-login']});
  expect(validate(plan)).toMatchObject({ok:true,plan});
  for (const panels of [['access.tool-login', 'access.supabase'], ['access.oauth-pkce']]) {
    const steps = plan.steps.map(s => s.id === 'connector' ? {...s, panels} : s);
    expect(validate({...plan, steps}).ok).toBeFalse();
  }
});

test('no fallback to a different service, tool or auth method', () => {
  expect(terminalProfile(supabase.release.spec, 'cli', [])).toBeUndefined();
  expect(oauthProfile(resend.release.spec, 'oauth', [])).toBeUndefined();
  for (const spec of [
    {...project,service:'unknown'},
    {...project, tools:[{name:'other',exact:'3.6.0'}], access:project.access.map(a => a.method === 'cli' ? {...a,tool:'other'} : a)},
  ]) {
    const release = fixtureRelease(spec);
    expect(validateChecklist(rows, release, release.hash, supabase.map, 'add', profiles).ok).toBeFalse();
    expect(validatePlan(supabase.plan, release, release.hash, supabase.map, 'add', profiles).ok).toBeFalse();
  }
});

const replacement = mail;
const bind = {sending:'SENDING_KEY'};
const steps = resend.plan.steps.filter(step => step.id !== 'sender');
const map = ['sending=SENDING_KEY'];
const valid = (spec: typeof replacement, action: 'rotate' | 'edit' = 'rotate') => {
  const release = fixtureRelease(spec);
  return validatePlan({...resend.plan, action, bind, steps}, release, release.hash, map, action, profiles).ok;
};

test('only the exact rotation request can reach the grant check', () => {
  expect(valid(replacement)).toBeTrue();
  expect(valid(replacement,'edit')).toBeFalse();
  expect(valid({...replacement,service:'other'})).toBeFalse();
  expect(valid({...replacement,hosts:['other.example.test']})).toBeFalse();
  expect(valid({...replacement,operations:mail.operations.map(op => ({...op, scopes:['other']}))})).toBeFalse();
});

test('a supported plan cannot change the grant endpoint, resource binding, field or scope', () => {
  const {spec,hash} = fixtureRelease(replacement);
  const body = { title: 'Scoped', action: 'send', zone: '{resource}' };
  const policy = { field: 'sending', operation: 'issue', scopes: ['read'], body, url: oldOAuth.cli.issuance.url,
    replaceHash: 'a'.repeat(16) };
  const grant = { tool: oldOAuth.tool, version: oldOAuth.exact, login: oldOAuth.cli.login, access: 'oauth',
    challenge: { base: oldOAuth.endpoint } };
  const requests = Object.fromEntries(Object.entries(oldOAuth.cli.requests).map(([id,url]) => [id, { method: 'GET', url }]));
  const check = (fields: readonly string[], issuance: unknown) => oauthProof(spec, {
    mode: 'edit', id: 'instance', hash, version: spec.version, fields: fields.map(field => ({ field, variable: field.toUpperCase() })),
    binding: { owner: 'user', organization: 'org', project: 'app', branch: 'demo' },
  }, grant, { requests, issuance }, profiles);
  expect(check(['sending'], policy).wire).toBeUndefined();
  expect(() => check(['sending','sender'], policy)).toThrow();
  for (const patch of [{url:policy.url + '/other'}, {url:'https://example.test/permit'}, {replaceHash:'bad'},
    {body:{...body,action:'admin'}}, {body:{...body,zone:'foreign'}}, {body:{...body,other:true}},
    {operation:'read'}, {field:'other'}, {scopes:['read','extra']}])
    expect(() => check(['sending'], {...policy,...patch})).toThrow();
});

test('a different OAuth package can name an email field without inheriting replacement authority', () => {
  const rename = (field: string) => field === 'sender' ? 'reply' : field;
  const spec = {...mail, id:'maildemo', service:'maildemo', fields:mail.fields.map(f => ({...f,field:rename(f.field)})),
    operations:mail.operations.map(op => ({...op,fields:op.fields.map(rename)}))};
  const release = fixtureRelease(spec);
  const request = resend.plan.steps.filter(s => s.id !== 'issue').map(s => ({id:rename(s.id),title:s.title}));
  const independent = [{ ...oldOAuth, legacy: { service: spec.service }, cli: { ...oldOAuth.cli,
    issuance: { ...oldOAuth.cli.issuance, replacement: undefined } } }];
  const validated = validateChecklist(request,release,release.hash,['reply=REPLY_ADDRESS'],'edit', independent);
  if (!validated.ok) throw Error(validated.code);
  expect(validated.plan.steps.find(s => s.id === 'reply')).toEqual({
    id:'reply',title:'Enter the sender address',panels:['text'],inputs:['reply'],
  });
  expect(validated.plan.steps.some(s => s.id === 'issue')).toBeFalse();
  expect(oauthProfile(release.spec, 'oauth', profiles)).toBeUndefined();
});

test('unclassified discovery IDs stay out of the agent channel', () => {
  const spec = {...project, resources:[{id:'private',label:'Private'}],
    operations:project.operations.map(op => ({...op,resource:'private'}))};
  const release = fixtureRelease(spec);
  const privateProfiles = profiles.map(p => ({ ...p, resource: 'private' }));
  const result = validateChecklist(rows,release,release.hash,supabase.map,'add',privateProfiles);
  if (!result.ok) throw Error(result.code);
  expect(result.plan.steps[2]).not.toHaveProperty('inputs');
  expect(flowContract.publicResources).not.toContain('private');
  const steps = result.plan.steps.map(s => s.id === 'discover' ? {...s, inputs:['private']} : s);
  expect(validatePlan({...result.plan,steps}, release,release.hash,supabase.map,'add',privateProfiles).ok).toBeFalse();
});
