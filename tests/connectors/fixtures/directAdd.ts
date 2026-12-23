import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import { hashValue } from '../../../src/commands/statusCommand';
const binding = { project: 'dest', organization: 'org', owner: 'owner', branch: 'development' };
const variable = 'STRIPE_SECRET_KEY';
const scope = { binding, mode: 'add', fields: [{ variable, field: 'secret_key' }], id: 'connector', version: 2, hash: 'a'.repeat(64) } as const;
const ctx = { projectId: 'dest', userId: 'owner', orgId: 'org', branch: 'development', localPlaintext: {},
  keep: { project_name: 'Northwind', variables: {} } };
const value = 'synthetic-only';
const pick = { project_id: 'source', branch: 'qa', name: 'OTHER_NAME', value_hash: hashValue(value) };
const write = mock(async (..._args: readonly unknown[]) => undefined);
const read = mock(async () => ({ ok: true, plaintext: value }));
const location = await import('../../../src/commands/connectorLocation');
mock.module('../../../src/commands/connectorLocation', () => ({ ...location, location: async () => ({ binding }) }));
const shared = await import('../../../src/commands/connectors/shared');
mock.module('../../../src/commands/connectors/shared', () => ({ ...shared, writeAndSync: write }));
const conflicts = await import('../../../src/connectors/resolveFlowConflicts');
mock.module('../../../src/connectors/resolveFlowConflicts', () => ({ ...conflicts, resolveFlowConflicts: async () => false }));
const retrieve = await import('../../../src/commands/retrieveCommand');
mock.module('../../../src/commands/retrieveCommand', () => ({ ...retrieve, checkedSnapshot: async () => ({ revision: 9 }) }));
mock.module('../../../src/commands/secretsValueDecryptor', () => ({ createLocationDecryptor: () => read }));
const { directAdd } = await import('../../../src/commands/directAdd');
type Pending = { id: string; kind: string; fingerprint: string };
const state = { ...ctx, purpose: 'add' };
async function scenario(method: 'manual' | 'existing', approve = true, drift = false) {
  const send = mock(async (_kind: string, _body: unknown, _update?: (s: typeof state) => { pending: Pending }) => undefined);
  const end = mock(async () => true);
  const flow = { state, send, end, update: () => undefined, get nextNumber() { return send.mock.calls.length + 1; },
    next: async () => {
      const question = send.mock.calls.at(-1)?.[2]?.(state).pending;
      assert(question);
      const secret = question.kind === 'secret';
      const input = method === 'existing' ? { pick, values: {} } : { values: { [variable]: value } };
      return { kind: 'answer', question, secret, answer: { turn: question.id, ...(secret ? input : { yes: approve }) } };
    } };
  const session = { flow, leased: async (save: (writer: typeof flow) => Promise<void>) => save(flow) };
  const result = await directAdd(session as never, scope, 'stripe', method, Date.now() + 10000,
    async () => ({ ...ctx, branch: drift ? 'other' : ctx.branch }) as never);
  assert(!JSON.stringify([send.mock.calls, end.mock.calls, result]).includes(value));
  assert.equal(result.ended, true);
  assert.deepEqual(result.saved, [variable]);
}
for (const method of ['existing', 'manual'] as const) {
  await assert.rejects(scenario(method, false));
  await assert.rejects(scenario(method, true, true));
  assert.equal(write.mock.calls.length, 0);
  await scenario(method);
  assert.deepEqual(write.mock.calls, [[ctx, variable, value, { push: true, seen: { revision: 9 } }]]);
  assert.equal(read.mock.calls.length, method === 'existing' ? 3 : 0);
  write.mockClear();
  read.mockClear();
}
read.mockResolvedValueOnce({ ok: true, plaintext: value }).mockResolvedValueOnce({ ok: true, plaintext: 'changed' });
await assert.rejects(scenario('existing'), /SECRET_VALUE_MOVED/);
assert.equal(write.mock.calls.length, 0);
