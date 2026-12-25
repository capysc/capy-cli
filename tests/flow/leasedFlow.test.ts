import { expect, mock, test } from 'bun:test';
import { conversationApi } from '../../src/conversation/api';
import { waitForAnswer } from '../../src/flow/leasedFlow';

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

test('conversation creation carries the local Transport even for a session-only login', async () => {
  const call = mock(async () => ({ status: 200, data: { id: 'flow', open_by: 'a', ends_at: 'b' } }));
  await conversationApi(call).create({ cliPub: 'public', purpose: 'setup', projectId: 'project', transportId: 'existing' });
  expect(call.mock.calls[0]?.slice(0,3)).toEqual(['POST', '/flows/conversation', {
    cli_pub: 'public', purpose: 'setup', project_id: 'project', transport_id: 'existing',
  }]);
});
