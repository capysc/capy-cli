import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import { hashValue } from '../../../src/commands/statusCommand';
const binding = { project: 'dest', organization: 'org', owner: 'owner', branch: 'development' };
const variable = 'APP_SECRET_KEY';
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
const resolveFlowConflicts = async (_flow: unknown, _until: number, _branch: string, valid: () => Promise<boolean>) => {
  assert(await valid());
  return false;
};
mock.module('../../../src/connectors/resolveFlowConflicts', () => ({ ...conflicts, resolveFlowConflicts }));
const retrieve = await import('../../../src/commands/retrieveCommand');
const checkedSnapshot = mock(async () => ({ revision: 9 }));
mock.module('../../../src/commands/retrieveCommand', () => ({ ...retrieve, checkedSnapshot }));
mock.module('../../../src/commands/secretsValueDecryptor', () => ({ createLocationDecryptor: () => read }));
const { directAdd } = await import('../../../src/commands/directAdd');
type Pending = { id: string; kind: string; fingerprint: string };
const state = { ...ctx, purpose: 'add' };
async function scenario(method: 'manual' | 'existing', approve = true, drift = false, scoped?: 'stop' | 'stale') {
  const opening = scoped ? { ...state, pagePub: 'verified', unlock: 'remembered', protection: 'passphrase',
    writeRequest: { ...binding, action: 'add', instances: [scope.id], hash: scope.hash, service: 'example', fields: scope.fields } } : state;
  const send = mock(async (_kind: string, _body: unknown, _update?: (s: typeof state) => { pending: Pending }) => undefined);
  const end = mock(async () => true);
  const flow = { state: opening, send, end, update: () => undefined, get nextNumber() { return send.mock.calls.length + 1; },
    next: async () => {
      const question = send.mock.calls.at(-1)?.[2]?.(opening).pending;
      assert(question);
      const secret = question.kind === 'secret';
      const input = method === 'existing' ? { pick, values: {} } : { values: { [variable]: value } };
      return { kind: 'answer', question, secret, answer: { turn: question.id, ...(secret ? input : scoped ? { effect: 'save' } : { yes: approve }) } };
    } };
  const save = mock(async () => undefined);
  const panel = mock(async () => assert.equal(save.mock.calls.length, 0, 'rewound after save'));
  const writeCheck = mock(async () => {
    if (save.mock.calls.length && scoped === 'stop') throw Error('CONVERSATION_ENDED');
  });
  const contract = scoped ? { panel, save, finish: async () => undefined } : undefined;
  if (scoped === 'stale') checkedSnapshot.mockRejectedValueOnce(new retrieve.SnapshotChanged());
  const session = { flow, contract, writeCheck, leased: async (save: (writer: typeof flow) => Promise<void>) => save(flow) };
  const result = await directAdd(session as never, scope, 'example', method, Date.now() + 10000,
    async () => ({ ...ctx, branch: drift ? 'other' : ctx.branch }) as never);
  assert(!JSON.stringify([send.mock.calls, end.mock.calls, result]).includes(value));
  if (scoped) {
    assert.equal(save.mock.calls.length, 1);
    assert.equal(writeCheck.mock.calls.length, 3);
    assert.equal(send.mock.calls.length, 2);
  } else assert.equal(writeCheck.mock.calls.length, 0);
  assert.equal(result.ended, true);
  assert.deepEqual(result.saved, [variable]);
}
for (const method of ['existing', 'manual'] as const) {
  const before = write.mock.calls.length;
  const reads = read.mock.calls.length;
  await assert.rejects(scenario(method, false));
  await assert.rejects(scenario(method, true, true));
  assert.equal(write.mock.calls.length, before);
  await scenario(method);
  assert.deepEqual(write.mock.calls.slice(before), [[ctx, variable, value, { push: true, seen: { revision: 9 } }]]);
  assert.equal(read.mock.calls.length - reads, method === 'existing' ? 3 : 0);
}
const beforeMoved = write.mock.calls.length;
read.mockResolvedValueOnce({ ok: true, plaintext: value }).mockResolvedValueOnce({ ok: true, plaintext: 'changed' });
await assert.rejects(scenario('existing'), /SECRET_VALUE_MOVED/);
assert.equal(write.mock.calls.length, beforeMoved);

for (const method of ['manual', 'existing'] as const) {
  const before = write.mock.calls.length;
  await assert.rejects(scenario(method, true, false, 'stop'), /CONVERSATION_ENDED/);
  assert.equal(write.mock.calls.length, before);
  await scenario(method, true, false, 'stale');
  assert.equal(write.mock.calls.length, before + 1);
}
