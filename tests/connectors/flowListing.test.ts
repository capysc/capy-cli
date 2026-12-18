import { randomBytes, randomUUID } from 'node:crypto';
import { expect, mock, test } from 'bun:test';
import { approvalFlow, retrievalFlowDetails, sourceFlow } from '../../src/connectors/flowListing';
import { conversationApi } from '../../src/conversation/api';
import { openConversation, type OpenInput } from '../../src/conversation/engine';
import { memoryRecoveryStore } from '../../src/conversation/recovery';

const input = {
  userId: 'person', orgId: 'org', projectId: 'project', transportId: randomUUID(),
  folder: '/private/workspace', answers: { private: 'sealed-only' },
};
async function create(details: Pick<OpenInput, 'purpose' | 'about' | 'listing'>) {
  const now = Date.now();
  const call = mock(async (_method: string, _url: string, _body?: unknown) => ({
    status: 201, data: { id: randomUUID(), open_by: new Date(now + 60000), ends_at: new Date(now + 120000) },
  }));
  const state = await openConversation({
    api: conversationApi(call), store: memoryRecoveryStore(), localRoot: () => randomBytes(32),
  }, { ...input, ...details });
  expect(call.mock.calls[0]?.slice(0, 2)).toEqual(['POST', '/flows/conversation']);
  expect(state.about).toEqual(details.about);
  return call.mock.calls[0]![2];
}

test('the Flows list gets the same titles and descriptions as the sealed connector handoff', async () => {
  const names = ['SUPABASE_URL', 'SUPABASE_PUBLISHABLE_KEY'];
  for (const [purpose, details, title, variables] of [
    ['setup', sourceFlow('development'), 'Connect Supabase', []],
    ['setup', approvalFlow('development', names[1]), 'Approve the Supabase connector', names.slice(1)],
    ['add', retrievalFlowDetails('add', 'Supabase', 'development', names, false), 'Add Supabase settings', names],
    ['edit', retrievalFlowDetails('edit', 'Supabase', 'development', names.slice(1), false), 'Replace Supabase settings', names.slice(1)],
    ['add', retrievalFlowDetails('add', 'Resend', 'development', ['RESEND_API_KEY'], true), 'Create a Resend sending key', ['RESEND_API_KEY']],
    ['edit', retrievalFlowDetails('edit', 'Resend', 'development', ['EMAIL_FROM_ADDRESS'], false), 'Replace Resend settings', ['EMAIL_FROM_ADDRESS']],
  ] as const) {
    const request = await create({ purpose, ...details });
    expect(details.about.title).toBe(title);
    expect(details.about.description.length).toBeGreaterThan(10);
    expect(request).toEqual({
      cli_pub: expect.any(String), project_id: input.projectId, transport_id: input.transportId,
      purpose, branch: 'development', title, description: details.about.description,
      ...(variables.length ? { names: variables } : {}),
    });
  }
});

test('a private setup note does not become public listing metadata', async () => {
  const request = await create({ purpose: 'setup', about: { title: 'Private note', description: 'sealed-only' } });
  expect(request).toEqual({
    cli_pub: expect.any(String), project_id: input.projectId, transport_id: input.transportId, purpose: 'setup',
  });
});

test('long name lists keep the description within the service limit', async () => {
  const names = Array.from({ length: 12 }, (_, index) => 'A'.repeat(100) + index + '_SUPABASE_URL');
  const details = retrievalFlowDetails('add', 'Supabase', 'development', names, false);
  expect(details.about.description).toContain('12 variables');
  expect(details.about.description.length).toBeLessThanOrEqual(600);
  expect(await create({ purpose: 'add', ...details })).toMatchObject({ names });
});
