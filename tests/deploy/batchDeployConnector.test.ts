/** Batch deploy through a connector, with a provider that doesn't exist, beside a Dokploy target on the built-in adapter. */
import { expect, mock, test } from 'bun:test';
import { batchConnectors } from '../../src/deploy/adapters/batch';
import { MANAGED_BEGIN, MANAGED_END } from '../../src/deploy/envBlock';
import { SKIP_CODES, deployLocationsOf, planBatchDeploy, runBatchDeploy } from '../../src/deploy/batchDeploy';
import { parseConnector, type KeyConnector, type Out } from '../../src/flow/connector';
import type { TargetConfig } from '../../src/deploy/adapter';
import { CapyError, ERROR_CODES } from '../../src/types/index';
import { LINKS, NAME, VALUES, dokployTarget, fakeAdapter, fakeGithub, fakeService, indexRows, makeEnv, standardRepos } from '../helpers/batchDeployWorld';

const place = { options: { harbor: 'required', boatId: 'required' }, ref: { boatId: '{option.boatId}' }, checks: [],
  text: { read: { method: 'GET', path: '/boats/{option.boatId}' }, field: 'cargo', reserved: [], write: { method: 'PUT', path: '/boats/{option.boatId}', json: { cargo: '{text}' } } } };
const connector = parseConnector(JSON.stringify({
  connector: 3, id: 'boats', service: 'boats', label: 'Boats', version: 1, auth: 'org_key', key: { from: 'Harbor key', environments: [] },
  out: { asks: { harbor: 'Harbor address', boatId: 'Boat ID' }, address: { option: 'harbor', saved: '_CONNECTOR_BOATS_URL', path: '/v2' },
    key: { saved: '_TARGET_BOATS_KEY', shared: '_CONNECTOR_BOATS_KEY', variable: 'BOATS_KEY', page: '/keys' }, headers: { 'x-harbor': 'Key {key}' }, places: [place] },
})) as KeyConnector & Readonly<{ out: Out }>;
const boat = (name: string, options: Record<string, string> = {}, more: Partial<TargetConfig> = {}): TargetConfig =>
  dokployTarget(name, { kind: 'boats', options: { harbor: 'https://a.example', boatId: name, ...options }, ...more });
const request = { names: [NAME], locations: deployLocationsOf(indexRows()[0]).filter(l => l.project_id === 'pA').map(l => ({ ...l, known: [] })) };

function world(targets: readonly TargetConfig[], held = (_boat: string) => 'OLD=1\n') {
  const puts = mock((_boat: string, _text: string) => {});
  const keysAsked = mock((_address: string) => {});
  const headers = mock((_host: string, _key: string) => {});
  const published = mock(async (kind: string) => kind === 'boats' ? connector : null);
  const fetch = async (at: string, init: RequestInit): Promise<Response> => {
    const url = new URL(at);
    const id = url.pathname.split('/').at(-1)!;
    headers(url.host, new Headers(init.headers).get('x-harbor')!);
    if (init.method === 'PUT') puts(id, JSON.parse(String(init.body)).cargo);
    return Response.json({ cargo: puts.mock.calls.findLast(([boat]) => boat === id)?.[1] ?? held(id) });
  };
  const savedKey = async (_saved: string, _shared: string, { address }: { address?: { value: string } }) => { keysAsked(address!.value); return `key-for-${new URL(address!.value).host}`; };
  const github = fakeGithub(standardRepos({ monoTargets: targets }));
  const service = fakeService();
  const builtIn = fakeAdapter();
  const { env } = makeEnv(service, github, builtIn, { connectorsFor: all => batchConnectors(all, false, published, { fetch: fetch as never, savedKey: savedKey as never, env: {}, sleep: async () => {} }) });
  return { env, github, service, builtIn, puts, keysAsked, headers, published, plan: () => planBatchDeploy(github, request, LINKS, undefined, env.connectorsFor) };
}

test('a connector target is delivered beside a Dokploy one, only what was picked, and recorded under its own provider', async () => {
  const at = world([boat('sloop'), dokployTarget('api')], () => `OLD=1\n${MANAGED_BEGIN}\nDB_URL=kept\n${MANAGED_END}\n`);
  const result = await runBatchDeploy(await at.plan(), at.env);
  expect(result.targets.map(t => t.kind)).toEqual(['delivered', 'delivered']);
  expect(at.puts.mock.calls).toEqual([['sloop', `OLD=1\n${MANAGED_BEGIN}\nDB_URL=kept\nAPI_KEY=${VALUES.API_KEY}\n${MANAGED_END}\n`]]);
  expect(at.builtIn.deploy.mock.calls.map(([config]) => config.name)).toEqual(['api']);
  const recorded = at.service.pushSecrets.mock.calls.flatMap(([, keep]) => JSON.parse(keep).variables.API_KEY[0].targets ?? []);
  expect(recorded.map((t: any) => [t.provider, t.target, t.boatId ?? t.ref?.boatId])).toContainEqual(['boats', 'sloop', 'sloop']);
  expect(JSON.stringify(result)).not.toContain(VALUES.API_KEY);
});

test('each kind is looked up once, each server gets its own key, and one key is asked for once', async () => {
  const at = world([boat('one'), boat('two'), boat('far', { harbor: 'https://b.example' })]);
  const plan = await at.plan();
  expect(at.published.mock.calls.map(([kind]) => kind)).toEqual(['boats']);
  await runBatchDeploy(plan, at.env);
  expect(at.keysAsked.mock.calls.map(([address]) => address).toSorted()).toEqual(['https://a.example', 'https://b.example']);
  expect(at.headers.mock.calls.every(([host, key]) => key === `Key key-for-${host}`)).toBe(true);
});

test('a target the connector can not deliver is skipped, and never reaches the built-in adapter', async () => {
  const at = world([boat('nowhere', { boatId: '' }), boat('direct', {}, { mode: 'direct' }), { ...boat('other'), kind: 'elsewhere' }]);
  const plan = await at.plan();
  expect([plan.targets, plan.skipped.filter(s => s.target).map(s => [s.target, s.code])]).toEqual([[], [
    ['nowhere', SKIP_CODES.NOT_DOKPLOY], ['direct', SKIP_CODES.NOT_CI_MODE], ['other', SKIP_CODES.NOT_DOKPLOY]]]);
  // The connector went away between the plan and the run.
  const before = await world([boat('sloop')]).plan();
  const gone = await runBatchDeploy(before, { ...at.env, connectorsFor: async () => () => null });
  expect(gone.targets[0]).toMatchObject({ kind: 'failed', code: ERROR_CODES.DEPLOY_PREFLIGHT_FAILED, values_pushed: false });
  expect([at.builtIn.preflight, at.builtIn.deploy].map(m => m.mock.calls.length)).toEqual([0, 0]);
});

test('a value changed outside Capy is found before anything is written', async () => {
  const at = world([boat('sloop')], () => `${MANAGED_BEGIN}\nAPI_KEY=changed-by-hand\n${MANAGED_END}\n`);
  const decide = mock((_scopes: readonly unknown[]): never => { throw new CapyError('stop', ERROR_CODES.SECRETS_CONFLICT); });
  await expect(runBatchDeploy(await at.plan(), at.env, { decide })).rejects.toMatchObject({ code: ERROR_CODES.SECRETS_CONFLICT });
  expect(decide.mock.calls[0][0]).toHaveLength(1);
  expect(at.puts).not.toHaveBeenCalled();
});

test('when Capy can not be asked, the plan stops instead of skipping targets', async () => {
  const at = world([boat('sloop')]);
  await expect(planBatchDeploy(at.github, request, LINKS, undefined, async () => { throw new CapyError('down', ERROR_CODES.SERVICE_ERROR); })).rejects.toMatchObject({ code: ERROR_CODES.SERVICE_ERROR });
});
