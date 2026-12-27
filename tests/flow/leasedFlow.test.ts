import { renewalOutage } from '../../src/commands/setupConversation';
import { expect, mock, test } from 'bun:test';
import { ConversationApiError, conversationApi, type ConversationApi } from '../../src/conversation/api';
import { waitForAnswer, waitForPage } from '../../src/flow/leasedFlow';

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

test('waiting for the page outlasts a failed read, and reports a real refusal', async () => {
  const page = { state: 'active', pagePub: null, records: [{ direction: 'p2c', n: 1, ack: 0, kind: 'hello', name: '', record: 'x' }] } as const;
  const waiting = (read: ConversationApi['read']) =>
    waitForPage({ api: { ...conversationApi(async () => ({ status: 500, data: {} })), read }, sleep: async () => {} }, 'flow', Date.now() + 60_000);
  const read = mock(async () => page).mockRejectedValueOnce(new ConversationApiError('HTTP_503', 503));
  expect(await waiting(read)).toBe(true);
  expect(read).toHaveBeenCalledTimes(2);
  await expect(waiting(async () => { throw new ConversationApiError('CONVERSATION_NOT_FOUND', 404); })).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });
});

test('a sign-in that could not be renewed is an outage only when the service was out of reach', () => {
  expect([{ reason: 'network' }, { reason: 'server_error', status: 503 }, { reason: 'session_ended' }, { reason: 'org_not_found' }, null]
    .map(failure => renewalOutage(failure as Parameters<typeof renewalOutage>[0]))).toEqual([true, true, false, false, false]);
});
