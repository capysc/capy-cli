import { expect, test } from 'bun:test';
import { oauthFor, pairingFor } from '../../src/commands/connectors/portable';
import { flowContract, validateChecklist, validatePlan } from '../../src/portable/flowContract';
import { examples, fixtureRelease } from './fixtures/flowPlans';
import mail from './fixtures/plan-resend-spec.json';
import project from './fixtures/plan-supabase-spec.json';

const [, resend, supabase] = examples;
const rows = supabase.plan.steps.map(({id,title}) => ({id,title}));

test('old plans retain the pairing alias, compact plans use the access capability', () => {
  const { release, map, validate, plan } = supabase;
  const current = validateChecklist(rows, release, release.hash, map, 'add');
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
  expect(pairingFor('unknown', 'supabase')).toBeUndefined();
  expect(pairingFor('supabase', 'unknown')).toBeUndefined();
  expect(oauthFor('unknown','https://api.resend.com')).toBeUndefined();
  expect(oauthFor('resend','https://api.resend.com.other.test')).toBeUndefined();
  for (const spec of [
    {...project,service:'unknown'},
    {...project, tools:[{name:'other',exact:'3.6.0'}], access:project.access.map(a => a.method === 'cli' ? {...a,tool:'other'} : a)},
  ]) {
    const release = fixtureRelease(spec);
    expect(validateChecklist(rows, release, release.hash, supabase.map, 'add').ok).toBeFalse();
    expect(validatePlan(supabase.plan, release, release.hash, supabase.map, 'add').ok).toBeFalse();
  }
});

const scopes = ['api-keys:create:sending_access'];
const replacement = {...mail, hosts:['api.resend.com'],
  operations:mail.operations.map(op => op.verb === 'mint' ? {...op,scopes} : op)};
const bind = {sending:'SENDING_KEY'};
const steps = resend.plan.steps.filter(step => step.id !== 'sender');
const map = ['sending=SENDING_KEY'];
const valid = (spec: typeof replacement, action: 'rotate' | 'edit' = 'rotate') => {
  const release = fixtureRelease(spec);
  return validatePlan({...resend.plan, action, bind, steps}, release, release.hash, map, action).ok;
};

test('only the exact rotation request can reach the grant check', () => {
  expect(valid(replacement)).toBeTrue();
  expect(valid(replacement,'edit')).toBeFalse();
  expect(valid({...replacement,service:'other'})).toBeFalse();
  expect(valid({...replacement,hosts:['api.example.test']})).toBeFalse();
  expect(valid({...replacement,operations:mail.operations})).toBeFalse();
});

test('a supported plan cannot change the grant endpoint, resource binding, field or scope', () => {
  const plugin = oauthFor('resend','https://api.resend.com')!;
  const {spec} = fixtureRelease(replacement);
  const body = {name:'Scoped',permission:'sending_access',domain_id:'{resource}'};
  const policy = {field:'sending',operation:'issue',scopes,body,url:'https://api.resend.com/api-keys'};
  expect(plugin.permitsReplacement(spec,'oauth',['sending'],policy)).toBeTrue();
  expect(plugin.permitsReplacement(spec,'oauth',['sending','sender'],policy)).toBeFalse();
  for (const patch of [{url:policy.url + '/other'}, {url:'https://example.test/api-keys'},
    {body:{...body,permission:'full_access'}}, {body:{...body,domain_id:'foreign'}}, {body:{...body,other:true}},
    {operation:'read'}, {field:'other'}, {scopes:[...scopes,'extra']}])
    expect(plugin.permitsReplacement(spec,'oauth',['sending'],{...policy,...patch})).toBeFalse();
});

test('a different OAuth package can name an email field without inheriting replacement authority', () => {
  const rename = (field: string) => field === 'sender' ? 'reply' : field;
  const spec = {...mail, id:'maildemo', service:'maildemo', fields:mail.fields.map(f => ({...f,field:rename(f.field)})),
    operations:mail.operations.map(op => ({...op,fields:op.fields.map(rename)}))};
  const release = fixtureRelease(spec);
  const request = resend.plan.steps.filter(s => s.id !== 'issue').map(s => ({id:rename(s.id),title:s.title}));
  const validated = validateChecklist(request,release,release.hash,['reply=REPLY_ADDRESS'],'edit');
  if (!validated.ok) throw Error(validated.code);
  expect(validated.plan.steps.find(s => s.id === 'reply')).toEqual({
    id:'reply',title:'Enter the sender address',panels:['text'],inputs:['reply'],
  });
  expect(validated.plan.steps.some(s => s.id === 'issue')).toBeFalse();
  expect(oauthFor(spec.service,'https://api.example.test')).toBeUndefined();
});

test('unclassified discovery IDs stay out of the agent channel', () => {
  const spec = {...project, resources:[{id:'private',label:'Private'}],
    operations:project.operations.map(op => ({...op,resource:'private'}))};
  const release = fixtureRelease(spec);
  const result = validateChecklist(rows,release,release.hash,supabase.map,'add');
  if (!result.ok) throw Error(result.code);
  expect(result.plan.steps[2]).not.toHaveProperty('inputs');
  expect(flowContract.publicResources).not.toContain('private');
  const steps = result.plan.steps.map(s => s.id === 'discover' ? {...s, inputs:['private']} : s);
  expect(validatePlan({...result.plan,steps}, release,release.hash,supabase.map,'add').ok).toBeFalse();
});
