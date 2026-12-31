import { expect, spyOn, test } from 'bun:test';
import inquirer from 'inquirer';
import { findManagedConnector, listManagedKeys, SAVED_KEY_SOURCE } from '../../src/commands/connectors/shared';
import { sealedOrigins } from '../../src/config/installation';
import { codeOf } from '../../src/flow/codeOf';
import { readCommand } from '../../src/flow/commands';
import { nextStep } from '../../src/flow/nextStep';
import { OrganizationKey } from '../../src/flow/record';
import { PlanIssue, readPlan } from '../../src/flow/plan';
import { KeyEnvironment, parseSignInConnector, readConnector } from '../../src/flow/connector';
import { checkKeyAllowed, fromCatalog, targetsInCatalog } from '../../src/flow/findConnector';
import { readSavedKey } from '../../src/flow/savedKey';
import { keyPicker, savedKeys } from '../../src/flow/savedKeys';
import { assertValidConnectorName } from '../../src/system/systemStore';
import type { KeepFile } from '../../src/types/index';

const sandbox = { service: 'examplemail', label: 'Mail sandbox', environment: KeyEnvironment.Sandbox };
const live = { ...sandbox, label: 'Mail live', environment: KeyEnvironment.Live };
const code = (work: () => unknown) => { try { work(); return 'accepted'; } catch (e) { return codeOf(e); } };
const refused = (work: Promise<unknown>) => work.then(() => 'accepted', codeOf);

/** The organization store, with the names it really accepts. */
const store = (start: Readonly<Record<string, string>> = {}) => {
  const entries = new Map(Object.entries(start));
  return { entries, open: async () => ({ userId: 'user-1',
    listNames: () => [...entries.keys()].map(name => ({ name })),
    get: (name: string) => { assertValidConnectorName(name); return entries.get(name) ?? null; },
    set: async (name: string, value: string) => { assertValidConnectorName(name); entries.set(name, value); },
  }) };
};

test('a key is saved once, listed without its value, and copied exactly', async () => {
  const { open } = store({ _CONNECTOR_EXAMPLEMAIL_API_KEY: 'from capy connect', _CONNECTOR_OTHER_JSON: '{"savedKey":2}' });
  const keys = savedKeys(open);
  await keys.save(sandbox, 'sandbox-value', 'add');
  await keys.save(live, 'live-value', 'add');
  expect(await keys.list()).toEqual([sandbox, live]);
  expect(JSON.stringify(await keys.list())).not.toContain('value');
  expect(await keys.read('examplemail', 'Mail sandbox')).toMatchObject({ key: sandbox, value: 'sandbox-value' });
  expect(await refused(keys.read('examplemail', 'Mail'))).toBe('SAVED_KEY_NOT_FOUND');
});

test('the only key is used and named where the target is chosen, and left to the person where it is not', async () => {
  const { open } = store({ _CONNECTOR_EXAMPLEMAIL_API_KEY: 'from capy connect' });
  const keys = savedKeys(open);
  const from = await open();
  const chosen = { canAsk: false, always: false };
  expect(keyPicker(from, 'examplemail', chosen)).toBeNull();
  await keys.save(sandbox, 'sandbox-value', 'add');
  await keys.save({ service: 'example', label: 'Other', environment: null }, 'other-value', 'add');
  const said = spyOn(console, 'error').mockImplementation(() => {});
  expect(await keyPicker(from, 'examplemail', chosen)!()).toBe('sandbox-value');
  expect(said.mock.calls.flat()).toEqual(['  Using the examplemail key Mail sandbox (sandbox)']);
  said.mockRestore();
  await expect(keyPicker(from, 'examplemail', { canAsk: false, always: true })!()).rejects.toMatchObject({ code: 'SAVED_KEY_CHOICE_REQUIRED', details: { labels: ['Mail sandbox'] } });
  const asked = spyOn(inquirer, 'prompt').mockImplementation((async () => ({ answer: 0 })) as never);
  expect(await keyPicker(from, 'examplemail', { canAsk: true, always: true })!()).toBe('sandbox-value');
  expect(JSON.stringify(asked.mock.calls)).toContain('Mail sandbox (sandbox)');
  expect(JSON.stringify(asked.mock.calls)).not.toContain('sandbox-value');
  asked.mockRestore();
  await keys.save(live, 'live-value', 'add');
  const stopped = await keyPicker(from, 'examplemail', chosen)!().catch((e: unknown) => e);
  expect(stopped).toMatchObject({ code: 'SAVED_KEY_CHOICE_REQUIRED', details: { labels: ['Mail sandbox', 'Mail live'] } });
  expect(String(stopped)).toContain('Mail sandbox (sandbox), Mail live (live)');
  expect(JSON.stringify(stopped) + String(stopped)).not.toContain('-value');
  expect(await keyPicker(from, 'examplemail', { ...chosen, always: true, label: 'Mail live' })!()).toBe('live-value');
  for (const service of ['examplemail', 'nokeys']) {
    const wrong = await keyPicker(from, service, { ...chosen, label: 'sk-pasted' })!().catch((e: unknown) => e);
    expect(wrong).toMatchObject({ code: 'SAVED_KEY_NOT_FOUND' });
    expect(JSON.stringify(wrong) + String(wrong)).not.toMatch(/sk-pasted|-value/);
  }
});

test('a key keeps who saved it and when, and one from before that says nobody', async () => {
  const { open, entries } = store();
  const keys = savedKeys(open);
  expect(await keys.check(sandbox, 'add')).toBeNull();
  const saved = await keys.save(sandbox, 'one', 'add');
  expect(saved.by).toBe('user-1');
  expect(Math.abs(Date.parse(saved.at) - Date.now())).toBeLessThan(5_000);
  expect((await keys.read('examplemail', 'Mail sandbox')).saved).toEqual(saved);
  expect(await keys.check(sandbox, 'edit')).toEqual(saved);
  for (const old of [undefined, null, { by: 'user-1' }, { by: '', at: saved.at }, { by: 'user 1', at: saved.at }, { by: 'user-1', at: 'yesterday' }]) {
    entries.set('_CONNECTOR_EXAMPLEMAIL_KEY_MAIL_SANDBOX', JSON.stringify({ savedKey: 1, key: sandbox, value: 'one', saved: old }));
    expect((await keys.read('examplemail', 'Mail sandbox')).saved).toBeNull();
  }
});

test('adding never replaces a key, and replacing needs the same key in the same environment', async () => {
  const keys = savedKeys(store().open);
  expect(await refused(keys.check(sandbox, 'edit'))).toBe('SAVED_KEY_NOT_FOUND');
  await keys.save(sandbox, 'one', 'add');
  for (const label of ['Mail sandbox', 'MAIL SANDBOX']) expect(await refused(keys.save({ ...sandbox, label }, 'two', 'add'))).toBe('SAVED_KEY_EXISTS');
  expect(await refused(keys.save({ ...sandbox, environment: KeyEnvironment.Live }, 'two', 'edit'))).toBe('SAVED_KEY_NOT_FOUND');
  expect((await keys.read('examplemail', 'Mail sandbox')).value).toBe('one');
  // The same entry under another spelling is not the key that was named.
  expect(await refused(keys.read('examplemail', 'MAIL SANDBOX'))).toBe('SAVED_KEY_NOT_FOUND');
  expect(await refused(keys.save({ ...sandbox, label: 'MAIL SANDBOX' }, 'two', 'edit'))).toBe('SAVED_KEY_NOT_FOUND');
  await keys.save(sandbox, 'two', 'edit');
  expect((await keys.read('examplemail', 'Mail sandbox')).value).toBe('two');
});

test('two services whose ids look alike never share a key', async () => {
  const keys = savedKeys(store().open);
  await keys.save({ ...sandbox, service: 'example-mail' }, 'one', 'add');
  expect(await refused(keys.read('examplemail', 'Mail sandbox'))).toBe('SAVED_KEY_NOT_FOUND');
  expect(await refused(keys.save(sandbox, 'two', 'add'))).toBe('SAVED_KEY_EXISTS');
});

test('the environment is one of a closed set, and is never read from the label', () => {
  expect(readSavedKey({ ...live, label: 'Mail sandbox' })).toEqual({ ...live, label: 'Mail sandbox' });
  expect(readSavedKey({ ...sandbox, environment: null })).toEqual({ ...sandbox, environment: null });
  for (const bad of [{ environment: 'test' }, { environment: undefined }, { label: 'a_b' }, { label: 'a  b' }, { label: '' }, { label: 'x'.repeat(61) }, { service: 'Mail' }, { extra: 1 }])
    expect(readSavedKey({ ...sandbox, ...bad })).toBeNull();
});

test('a plan that saves a key has no connector, and one value unless it names the one for the project', () => {
  const plan = { version: 2, action: 'add', connector: null, savedKey: sandbox, save: [{ name: 'MAIL_KEY', from: 'API key' }], steps: [{ id: 'paste', title: 'Paste the key' }] };
  expect(readPlan(plan)).toEqual(plan as never);
  for (const bad of [{ connector: { id: 'examplemail', version: 1 } }, { save: [...plan.save, { name: 'OTHER', from: null }] }, { savedKey: null }, { savedKey: { ...sandbox, value: 'x' } }])
    expect(code(() => readPlan({ ...plan, ...bad }))).toBe(PlanIssue.SavedKey);
  const both = { ...plan, keyVariable: 'MAIL_KEY', save: [{ name: 'MAIL_FROM', from: null }, ...plan.save] };
  expect(readPlan(both)).toEqual(both as never);
  for (const bad of [{ keyVariable: 'OTHER' }, { keyVariable: null }, { savedKey: undefined }, { connector: { id: 'examplemail', version: 1 } }])
    expect(code(() => readPlan({ ...both, ...bad }))).toBe(PlanIssue.SavedKey);
  expect(readCommand({ do: 'copy', step: 'a', variable: 'MAIL_KEY', service: 'examplemail', label: 'Mail sandbox' })).toMatchObject({ do: 'copy' });
  expect(code(() => readCommand({ do: 'copy', step: 'a', variable: 'MAIL_KEY' }))).toBe('INVALID_FLOW_COMMAND');
  for (const c of [PlanIssue.SavedKey, 'KEY_NOT_ALLOWED', 'KEY_NOT_FOR_PROJECTS', 'SAVED_KEY_EXISTS', 'SAVED_KEY_NOT_FOUND', 'SAVED_KEY_NOT_ALLOWED', 'SAVED_KEY_FAILED', 'SYSTEM_STORE_ADMIN_ONLY', 'ORG_KEYS_MISSING', 'CONNECTOR_KEY_ONLY']) expect(nextStep(c)).not.toBe(nextStep('unknown'));
  const failed = (organizationKey: OrganizationKey, reason: string) => nextStep('SAVED_KEY_FAILED', true, { organizationKey, reason });
  expect(failed(OrganizationKey.NotSaved, 'NETWORK_ERROR')).toContain('the same savedKey');
  expect(failed(OrganizationKey.NotReplaced, 'NETWORK_ERROR')).toContain('didn’t get the new key');
  // The same flow would be refused again.
  for (const reason of ['SAVED_KEY_EXISTS', 'SAVED_KEY_NOT_FOUND', 'SYSTEM_STORE_ADMIN_ONLY']) expect(failed(OrganizationKey.NotSaved, reason)).not.toContain('the same savedKey');
});

test('capy rotate leaves a copied key alone', () => {
  const connector = { provider: 'examplemail', source: SAVED_KEY_SOURCE, created_at: 1, fingerprint: 'hidden' };
  const keep = (source: string) => ({ version: '3.0', org_id: 'o', project_id: 'p', project_name: 'q',
    variables: { MAIL_KEY: [{ resource_id: 'r', branch: 'main', value_hash: 'h', connector: { ...connector, source } }] } }) as KeepFile;
  expect(listManagedKeys(keep(SAVED_KEY_SOURCE), 'main')).toEqual([]);
  expect(findManagedConnector(keep(SAVED_KEY_SOURCE), 'MAIL_KEY', 'main')).toBeUndefined();
  expect(listManagedKeys(keep('cli'), 'main')).toHaveLength(1);
});

const keyConnector = { connector: 3, id: 'examplemail', service: 'examplemail', label: 'Example Mail', version: 1, auth: 'org_key', key: { from: 'Restricted key', environments: ['live', 'sandbox'] } };

test('a connector for a key says where the key comes from, and never comes with a sign-in', () => {
  expect(readConnector(keyConnector)).toEqual(keyConnector as never);
  expect(() => parseSignInConnector(JSON.stringify(keyConnector))).toThrow('CONNECTOR_AUTH_MISMATCH');
  for (const bad of [{ key: { ...keyConnector.key, kind: 'shared-app-key' } }, { key: { environments: [] } }, { key: { ...keyConnector.key, environments: ['test'] } },
    { key: { ...keyConnector.key, environments: ['live', 'live'] } }]) expect(() => readConnector({ ...keyConnector, ...bad })).toThrow('INVALID_CONNECTOR');
});

test('only the catalog can allow a key, for the environments it lists', async () => {
  const auth = { getValidToken: async () => ({ access_token: 't' }) } as never;
  const web = { connector: 3, id: 'boards', service: 'boards', label: 'Boards', version: 1, auth: 'oauth', addresses: ['https://boards.example'], signOut: [], show: [], headers: { A: '{key}' },
    signIn: [{ do: 'open', url: 'https://boards.example/a', query: { state: '{oauth.state}' }, expect: { state: '{oauth.state}' }, hold: { code: 'code' } },
      { do: 'send', method: 'POST', url: 'https://boards.example/t', form: { code: '{code}' }, hold: { key: 'key' } }] };
  const single = { ...keyConnector, id: 'single', service: 'single', key: { ...keyConnector.key, environments: [] } };
  const copied = { ...keyConnector, id: 'copied', service: 'copied', key: { ...keyConnector.key, projectCopy: true } };
  const served: readonly { id: string }[] = [keyConnector, web, single, copied, { ...keyConnector, id: 'newer', service: 'newer', auth: 'not_yet_known' } as { id: string }];
  const real = globalThis.fetch;
  const before = { CAPY_API_URL: process.env.CAPY_API_URL, CAPY_KEEP_ORIGIN: process.env.CAPY_KEEP_ORIGIN };
  const listed: string[] = [];
  const labels = ['Boats', 'Boats\u001b[2J'];
  const answer = (async (url: string) => {
    if (String(url).endsWith('/connector-releases')) return Response.json({ targets: [{ id: 'boats', label: labels[listed.push(url) - 1] }] });
    const connector = served.find(c => String(url).endsWith('/connector-releases/' + c.id));
    return connector ? new Response(JSON.stringify(connector)) : new Response('', { status: 404 });
  }) as never;
  const check = (service: string, environment: KeyEnvironment | null, inProject = false) => refused(checkKeyAllowed(auth, { service, label: 'A', environment }, inProject));
  try {
    Object.assign(process.env, { CAPY_API_URL: sealedOrigins.api, CAPY_KEEP_ORIGIN: sealedOrigins.keep });
    globalThis.fetch = answer;
    expect((await fromCatalog(auth, 'examplemail'))?.connector.key).toEqual(keyConnector.key as never);
    expect(await check('examplemail', 'sandbox')).toBe('accepted');
    expect(await check('single', null)).toBe('accepted');
    expect(await check('newer', 'live')).toBe('CLI_UPDATE_REQUIRED');
    // A project gets the key only when the connector says so.
    expect(await check('examplemail', 'live', true)).toBe('KEY_NOT_FOR_PROJECTS');
    expect(await check('copied', 'live', true)).toBe('accepted');
    // Its names are printed as they are, so one that could steer a terminal is refused.
    expect(await targetsInCatalog(auth)).toEqual([{ id: 'boats', label: 'Boats' }]);
    expect(await refused(targetsInCatalog(auth))).toBe('CONNECTORS_UNAVAILABLE');
    for (const [service, environment] of [['examplemail', null], ['single', 'live'], ['boards', null], ['unknown', 'live']] as const)
      expect(await check(service, environment)).toBe('KEY_NOT_ALLOWED');
  } finally {
    globalThis.fetch = real;
    Object.entries(before).forEach(([name, value]) => value === undefined ? Reflect.deleteProperty(process.env, name) : Object.assign(process.env, { [name]: value }));
  }
});
