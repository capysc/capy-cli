import { validPairingReply, type PairingRules } from '../../src/conversation/terminalPairing';
import { test, expect } from 'bun:test';
import { mappings, selectSource, matchingConnectors } from '../../src/commands/portableRetrieval';
import { approvedArgs } from '../../src/portable/localTool';
import { testData } from '../connectorTestData';
import { challengeIn, type Challenge } from '../../src/portable/toolLogin';

const sample = testData<Readonly<{
  template: readonly string[];
  request: Readonly<{ tool: string; args: readonly string[] }>;
  tool: string;
  resource: string;
  route: Challenge;
  pairing: PairingRules;
  validReply: string;
  invalidReplies: readonly string[];
  session: string;
  publicKey: string;
  url: string;
}>>('retrieval.json');

test('a read is restricted to the granted tool and exact selected resource arguments', () => {
  const { template, request, tool, resource } = sample;
  expect(approvedArgs(template, request, tool, resource)).toEqual(request.args);
  expect(() => approvedArgs(template, request, 'other', resource)).toThrow();
  expect(() => approvedArgs(template, request, tool, 'beta')).toThrow();
  expect(() =>
    approvedArgs(template, { ...request, args: [...request.args, '--write'] }, tool, resource),
  ).toThrow();
  expect(() => approvedArgs(template, request, tool, '--help')).toThrow();
});
test('mapping cannot duplicate a destination, append flags or edit multiple names', () => {
  expect(mappings('add', ['url=APP_URL', 'key=APP_KEY'])).toHaveLength(2);
  expect(() => mappings('edit', ['url=APP_URL', 'key=APP_KEY'])).toThrow();
  expect(() => mappings('add', ['url=APP_URL', 'key=APP_URL'])).toThrow();
  expect(() => mappings('add', ['url=APP_URL=OTHER'])).toThrow();
});
test('sealed terminal replies apply the reviewed constraints within independent protocol bounds', () => {
  const { validReply, invalidReplies, pairing } = sample;
  expect(validPairingReply(validReply, pairing)).toBeTrue();
  for (const bad of invalidReplies) expect(validPairingReply(bad, pairing)).toBeFalse();
  const permissive = { ...pairing, replyPattern: '^.*$' };
  for (const unsafe of ['', 'token secret', 'next\rkey', 'a'.repeat(181)])
    expect(validPairingReply(unsafe, permissive)).toBeFalse();
});

test('only a complete challenge on the pinned origin produces a Keep handoff', () => {
  const { route, session, publicKey, url, pairing } = sample;
  const parse = (value: string) => challengeIn(value, route, pairing, {});
  expect(parse(url)).toEqual({ session, publicKey });
  expect(parse(url.slice(0, -1))).toBeUndefined();
  expect(parse(url.replace(new URL(route.base).hostname, 'other.test'))).toBeUndefined();
  expect(parse(url + '&' + route.session + '=' + session)).toBeUndefined();
  expect(parse(url + '&extra=true')).toBeUndefined();
});

import { waitForAnswer } from '../../src/portable/leasedFlow';
test('waiting through a lease boundary preserves the real deadline and accepts the next event', async () => {
  const times = [0, 240000, 240000][Symbol.iterator]();
  const event = await waitForAnswer(
    550000,
    () => times.next().value ?? 550000,
    async (until) =>
      until === 240000
        ? { kind: 'timeout' }
        : until === 480000
          ? { kind: 'hello' }
          : Promise.reject(new Error('unexpected wait')),
  );
  expect(event.kind).toBe('hello');
});
test('never renew a finished flow or wait beyond its deadline', async () => {
  expect(
    await waitForAnswer(
      12000,
      () => 12000,
      async () => {
        throw Error();
      },
    ),
  ).toEqual({ kind: 'timeout' });
  expect(
    await waitForAnswer(
      42000,
      () => 100,
      async (until) => {
        expect(until).toBe(42000);
        return { kind: 'ended', outcome: 'cancelled' };
      },
    ),
  ).toEqual({ kind: 'ended', outcome: 'cancelled' });
});

test('only one eligible source advances automatically, multiple wait for a valid answer', async () => {
  const single = { value: 'a', label: 'First' };
  const other = { value: 'b', label: 'Second' };
  const neverAsk = async (): Promise<never> => {
    throw Error('unexpected question');
  };
  expect(await selectSource([single], neverAsk)).toEqual(single);
  expect(await selectSource([single, other], async () => 'b')).toEqual(other);
  await expect(selectSource([single, other], async () => null)).rejects.toThrow();
  await expect(selectSource([single, other], async () => 'unlisted')).rejects.toThrow();
  await expect(selectSource([], neverAsk)).rejects.toThrow('DISCOVERY_FAILED');
});

import { checkedRequest } from '../../src/commands/fromConnector';

test('connector Add and Edit pin each destination and reject incompatible write flags', () => {
  const opts = { from: 'binding', hash: 'f'.repeat(64), definitionVersion: '1', map: ['url=APP_URL'] };
  for (const mode of ['add','edit'] as const) {
    expect(checkedRequest(mode, ['APP_URL'], opts).id).toEqual(opts.from);
    expect(() => checkedRequest(mode, ['OTHER'], opts)).toThrow();
    for (const flag of [{ hash: 'x' }, { definitionVersion: '0' }, { dryRun: true },
      { force: true }, { push: false }, { resolve: ['APP_URL=remote'] }, { pr: false }])
      expect(() => checkedRequest(mode, ['APP_URL'], { ...opts, ...flag })).toThrow();
  }
  const both = { ...opts, map: [...opts.map, 'key=APP_KEY'] };
  expect(checkedRequest('add', ['APP_URL', 'APP_KEY'], both).map).toEqual(both.map);
  expect(() => checkedRequest('edit', ['APP_URL', 'APP_KEY'], both)).toThrow();
});

test('an alternate connector must independently verify the same tenant, resource, project organization and definition', async () => {
  const configuration = {
    configuration: 1, connector_id: 'primary', organization_id: 'org', revision: 1,
    definition: { id: 'service', version: 1, hash: 'a'.repeat(64) },
    account_id: 'tenant', resource: 'project', resource_id: 'app',
  } as const;
  const current = { revision: 1, configuration };
  const choices = {
    valid: {}, tenant: { account_id: 'wrong' }, org: { organization_id: 'wrong' },
    resource: { resource: 'other' }, project: { resource_id: 'other' },
    revision: { definition: { ...configuration.definition, version: 2 } },
    substitution: { connector_id: 'primary' },
  } as const;
  const load = async (id: string) => {
    if (id === 'denied') throw Error('DENIED');
    if (id === 'empty') return { revision: 0, configuration: null };
    return { revision: 1, configuration: {
      ...configuration, connector_id: id, ...choices[id as keyof typeof choices],
    } };
  };
  const ids = [...Object.keys(choices), 'primary', 'denied', 'empty'];
  expect((await matchingConnectors(current, ids, load)).map(c => c.id)).toEqual(['valid']);
  expect(await matchingConnectors({ revision: 0, configuration: null }, ids, load)).toEqual([]);
});
