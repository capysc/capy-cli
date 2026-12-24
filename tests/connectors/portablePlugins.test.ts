import { testData } from '../connectorTestData';
import { expect, test } from 'bun:test';
import { oauthProfile, oauthProof } from '../../src/portable/oauthCapability';
import { terminalProfile } from '../../src/portable/terminalCapability';
import { oauth, profiles } from './fixtures/transportProfiles';
import { flowContract, validateChecklist, validatePlan, type FlowPlan } from '../../src/portable/flowContract';
import { examples, fixtureRelease } from './fixtures/flowPlans';
import type { Spec } from '../../src/portable/definition';
import { studio as project } from './fixtures/transportExamples';

const [, , preview] = examples;
const rows = preview.plan.steps.map(({id,title}) => ({id,title}));

test('old plans retain the pairing alias, compact plans use the access capability', () => {
  const { release, map, validate, plan } = preview;
  const current = validateChecklist(rows, release, release.hash, map, 'add', profiles);
  expect(current).toMatchObject({ok:true});
  if (!current.ok) throw Error(current.code);
  expect(current.plan.steps[1]).toMatchObject({panels:['access.tool-login']});
  expect(validate(plan)).toMatchObject({ok:true,plan});
  const alias = profiles.find(profile => profile.legacy?.service === release.spec.service)?.legacy?.panel;
  expect(alias).toBeDefined();
  for (const panels of [['access.tool-login', alias], ['access.oauth-pkce']]) {
    const steps = plan.steps.map(s => s.id === 'connector' ? {...s, panels} : s);
    expect(validate({...plan, steps}).ok).toBeFalse();
  }
});

test('no fallback to a different service, tool or auth method', () => {
  expect(terminalProfile(preview.release.spec, 'cli', [])).toBeUndefined();
  expect(oauthProfile(replacement, grant.access, [])).toBeUndefined();
  for (const spec of [
    {...project,service:'unknown'},
    {...project, tools:[{name:'other',exact:project.tools[0].exact}], access:project.access.map(a => a.method === 'cli' ? {...a,tool:'other'} : a)},
  ]) {
    const release = fixtureRelease(spec);
    expect(validateChecklist(rows, release, release.hash, preview.map, 'add', profiles).ok).toBeFalse();
    expect(validatePlan(preview.plan, release, release.hash, preview.map, 'add', profiles).ok).toBeFalse();
  }
});

const { spec: current } = testData<Readonly<{ spec: Spec }>>('oauth.json');
const { policy, grant, requests, plan } = testData<Readonly<{
  policy: Readonly<{ url: string; field: string; body: Readonly<Record<string, string>> }>;
  grant: Parameters<typeof oauthProof>[2];
  requests: Readonly<Record<string, unknown>>;
  plan: FlowPlan;
}>>('rotation.json');
const replacement = { ...current, operations: current.operations.map(op => ({
  ...op, scopes: op.scopes.filter(scope => scope !== 'runner:oauth-pkce'),
})) };
const approved = [{ ...oauth, legacy: { service: replacement.service } }];
const map = Object.entries(plan.bind).map(([field, variable]) => field + '=' + variable);
const valid = (spec: Spec, action: 'rotate' | 'edit' = 'rotate') => {
  const release = fixtureRelease(spec);
  return validatePlan({ ...plan, action }, release, release.hash, map, action, approved).ok;
};

test('only the exact rotation request can reach the grant check', () => {
  expect(valid(replacement)).toBeTrue();
  expect(valid(replacement,'edit')).toBeFalse();
  expect(valid({...replacement,service:'other'})).toBeFalse();
  expect(valid({...replacement,hosts:['other.example.test']})).toBeFalse();
  expect(valid({...replacement,operations:replacement.operations.map(op => ({...op, scopes:['other']}))})).toBeFalse();
});

test('a supported plan cannot change the grant endpoint, resource binding, field or scope', () => {
  const {spec,hash} = fixtureRelease(replacement);
  const { body } = policy;
  const bound = Object.entries(oauth.cli.issuance!.body).filter(([, value]) => value !== '{label}');
  const altered = bound.map(([key]) => ({body:{...body, [key]:'foreign'}}));
  expect(altered.length).toBeGreaterThan(0);
  const check = (fields: readonly string[], issuance: unknown) => oauthProof(spec, {
    mode: 'edit', id: 'instance', hash, version: spec.version, fields: fields.map(field => ({ field, variable: field.toUpperCase() })),
    binding: { owner: 'user', organization: 'org', project: 'app', branch: 'demo' },
  }, grant, { requests, issuance }, approved);
  expect(check([policy.field], policy).wire).toBeUndefined();
  expect(() => check([policy.field, 'extra'], policy)).toThrow();
  for (const patch of [{url:policy.url + '/other'}, {url:'https://example.test/unrelated'}, {replaceHash:'bad'},
    ...altered, {body:{...body,other:true}},
    {operation:'read'}, {field:'other'}, {scopes:['read','extra']}])
    expect(() => check([policy.field], {...policy,...patch})).toThrow();
});

test('unclassified discovery IDs stay out of the agent channel', () => {
  const spec = {...project, resources:[{id:'private',label:'Private'}],
    operations:project.operations.map(op => ({...op,resource:'private'}))};
  const release = fixtureRelease(spec);
  const privateProfiles = profiles.map(p => ({ ...p, resource: 'private' }));
  const result = validateChecklist(rows,release,release.hash,preview.map,'add',privateProfiles);
  if (!result.ok) throw Error(result.code);
  expect(result.plan.steps[2]).not.toHaveProperty('inputs');
  expect(flowContract.publicResources).not.toContain('private');
  const steps = result.plan.steps.map(s => s.id === 'discover' ? {...s, inputs:['private']} : s);
  expect(validatePlan({...result.plan,steps}, release,release.hash,preview.map,'add',privateProfiles).ok).toBeFalse();
});
