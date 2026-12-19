import { test, expect } from 'bun:test';
import { mappings, selectSource } from '../../src/commands/portableRetrieval';
import { approvedArgs } from '../../src/portable/localTool';
import { challengeIn } from '../../src/portable/toolLogin';

test('a read is restricted to the granted tool and exact selected resource arguments', () => {
  const template = ['read', '--id={resource}'];
  const request = { tool: 'demo', args: ['read', '--id=alpha'] };
  expect(approvedArgs(template, request, 'demo', 'alpha')).toEqual(request.args);
  expect(() => approvedArgs(template, request, 'other', 'alpha')).toThrow();
  expect(() => approvedArgs(template, request, 'demo', 'beta')).toThrow();
  expect(() =>
    approvedArgs(template, { ...request, args: [...request.args, '--write'] }, 'demo', 'alpha'),
  ).toThrow();
  expect(() => approvedArgs(template, request, 'demo', '--help')).toThrow();
});
test('mapping cannot duplicate a destination, append flags or edit multiple names', () => {
  expect(mappings('add', ['url=APP_URL', 'key=APP_KEY'])).toHaveLength(2);
  expect(() => mappings('edit', ['url=APP_URL', 'key=APP_KEY'])).toThrow();
  expect(() => mappings('add', ['url=APP_URL', 'key=APP_URL'])).toThrow();
  expect(() => mappings('add', ['url=APP_URL=OTHER'])).toThrow();
});
test('only a complete challenge on the pinned origin produces a Keep handoff', () => {
  const route = { base: 'https://example.test/login', session: 's', publicKey: 'k' };
  const session = '11111111-1111-1111-1111-111111111111';
  const publicKey = '04' + 'a'.repeat(128);
  const url = route.base + '?s=' + session + '&k=' + publicKey;
  expect(challengeIn(url, route)).toEqual({ session, publicKey });
  expect(challengeIn(url.slice(0, -1), route)).toBeUndefined();
  expect(challengeIn(url.replace('example.test', 'other.test'), route)).toBeUndefined();
  expect(challengeIn(url + '&s=' + session, route)).toBeUndefined();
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
