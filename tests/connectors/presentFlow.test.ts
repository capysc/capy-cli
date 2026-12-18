import { expect, mock, spyOn, test } from 'bun:test';
import { presentFlow } from '../../src/connectors/presentFlow';
import { conversationApi } from '../../src/conversation/api';

test('the agent gets the direct Keep handoff on stderr before the final JSON result', async () => {
  const url = 'https://staging-keep.capy.sc/flow/conversation?f=example#k=pin';
  const emit = spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const stop = await presentFlow(url, { json: true });
    expect(emit).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(emit.mock.calls[0]?.[0]))).toEqual({ code: 'CONVERSATION_OPEN', elicitation: { kind: 'link', url } });
    await stop();
  } finally {
    emit.mockRestore();
  }
});

test('conversation creation carries the local Transport even for a session-only login', async () => {
  const call = mock(async () => ({ status: 200, data: { id: 'flow', open_by: 'a', ends_at: 'b' } }));
  await conversationApi(call).create({ cliPub: 'public', purpose: 'setup', projectId: 'project', transportId: 'existing' });
  expect(call.mock.calls[0]?.slice(0,3)).toEqual(['POST', '/flows/conversation', {
    cli_pub: 'public', purpose: 'setup', project_id: 'project', transport_id: 'existing',
  }]);
});
