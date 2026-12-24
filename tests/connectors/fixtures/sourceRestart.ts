import assert from 'node:assert/strict';
import { mock } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { memoryRecoveryStore, type ConversationState } from '../../../src/conversation/recovery';

const binding = { owner: 'owner', project: 'project', organization: 'org', branch: 'development' };
const id = randomUUID();
const hash = 'a'.repeat(64);
const selection = { revision: 1, configuration: { connector_id: id, organization_id: 'org', revision: 1,
  definition: { version: 1, hash }, resource: 'account', account_id: 'team', resource_id: 'account' } };
const createNew = mock(async () => assert.fail('no draft'));
const sync = mock(async () => assert.fail('no sync'));
const root = randomBytes(32);
const endsAt = new Date(Date.now() + 60000).toISOString();
const create = mock(async (_input: unknown) => ({ id: randomUUID(), openBy: endsAt, endsAt }));
const cancel = mock(async (_id: string) => undefined);
const api = { create, cancel, pageAuth: async () => undefined,
  read: async () => ({ state: 'active', records: [{}] }) };
const store = memoryRecoveryStore();
const setup = await import('../../../src/commands/setupConversation');
mock.module('../../../src/commands/setupConversation', () => ({ ...setup, realConversationDeps: async () => ({
  keepOrigin: 'https://staging-keep.capy.sc', engine: { api, store, localRoot: () => root }, folder: '/fixture',
  identity: async () => ({ userId: 'owner', orgId: 'org', transportId: randomUUID() }),
}) }));
const conflicts = await import('../../../src/connectors/resolveFlowConflicts');
mock.module('../../../src/connectors/resolveFlowConflicts', () => ({ ...conflicts, resolveFlowConflicts: sync }));
const location = await import('../../../src/commands/connectorLocation');
mock.module('../../../src/commands/connectorLocation', () => ({ ...location, location: async () => ({
  binding: process.argv.includes('drift') ? { ...binding, branch: 'other' } : binding,
}) }));
const present = mock(async () => undefined);
mock.module('../../../src/connectors/presentFlow', () => ({ presentFlow: present }));
const sessions = mock((state: ConversationState) => {
  const index = create.mock.calls.length;
  const route = ['existing', 'manual', process.argv.includes('unplanned') ? 'connector-1' : 'existing'][index - 1];
  const send = mock(async (_kind: string, _body: { turn: { id: string; goal: string; restartable?: true } }) => 1);
  const end = mock(async (_outcome: string, _summary?: unknown, _code?: string) => {
    store.erase(state.userId, state.id);
    return !process.argv.includes('lost');
  });
  return { flow: { state, send, end, update: () => undefined, get nextNumber() { return send.mock.calls.length + 2; },
    next: async () => {
      const turn = send.mock.calls.at(-1)?.[1].turn;
      if (!turn) return { kind: 'hello' };
      const first = turn.goal === 'value-source';
      assert.equal(turn.restartable, first ? undefined : true);
      if (!route) return { kind: 'ended', outcome: 'cancelled' };
      const values = first ? { value_source: route } : { action: 'restart' };
      return { kind: 'answer', question: { id: turn.id, fingerprint: turn.id }, answer: { turn: turn.id, values } };
    } } };
});
mock.module('../../../src/portable/leasedFlow', () => ({ leasedFlow: (_deps: unknown, state: ConversationState) => sessions(state) }));
const { retrievePortable } = await import('../../../src/commands/portableRetrieval');
const result = await retrievePortable({ id, binding, mode: 'add', map: ['secret=APP_KEY'], selection, verify: async () => selection,
  createNew, release: { hash, spec: { service: 'example', label: 'Example', version: 1,
    fields: [{ field: 'secret', type: 'secret', exposure: 'server' }], resources: [{ id: 'account', label: 'Account' }], operations: [{ verb: 'discover', resource: 'account' }] } } } as never);
assert.equal(result.code, process.argv.includes('drift') ? 'SCOPE_CHANGED' :
  process.argv.includes('lost') ? 'CONVERSATION_ENDED' : process.argv.includes('unplanned') ? 'PLAN_REQUIRED' : 'FLOW_ENDED');
assert.equal(sync.mock.calls.length, 0);
assert.equal(createNew.mock.calls.length, 0);
assert.equal(present.mock.calls.length, 1);
const failed = process.argv.includes('lost') || process.argv.includes('drift');
const total = failed ? 1 : process.argv.includes('unplanned') ? 3 : 4;
assert.equal(create.mock.calls.length, process.argv.includes('lost') ? 2 : total);
assert.equal(sessions.mock.calls.length, total);
assert.equal(cancel.mock.calls.length, process.argv.includes('lost') ? 1 : 0);
const runs = sessions.mock.results.map(result => result.value.flow);
assert.equal(new Set(runs.map(run => run.state.id)).size, runs.length);
for (const [i, run] of runs.entries()) {
  assert(run.end.mock.calls.length <= 1);
  assert.equal(run.state.projectId, binding.project);
  assert.equal(run.state.purpose, 'add');
  assert.deepEqual(run.state.answers, {});
  if (i + 1 < runs.length) {
    assert.deepEqual(run.end.mock.calls, [['cancelled', { nextFlow: runs[i+1].state.id }, 'SOURCE_RESTARTED']]);
    assert.notEqual(run.state.cliPub, runs[i+1].state.cliPub);
  }
}
