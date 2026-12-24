import { expect, test, mock } from 'bun:test';
import { join } from 'node:path';
import { chooseAddSource } from '../../src/commands/directAdd';
import { decodeDashboardAnswer, decodeSavedPick, encodeBody } from '../../src/conversation/protocol';

const name = 'APP_SECRET_KEY';
const turn = 'existing-7';
const pick = { name: 'OTHER_NAME', project_id: '00000000-0000-4000-8000-000000000123', branch: 'development', value_hash: 'a'.repeat(16) };
const answer = { v: 1, turn, values: {}, from: { [name]: pick }, entered: { [name]: 'existing' } };
test('reuse accepts exactly one selected source and cannot replace guided entry', () => {
  expect(decodeSavedPick(encodeBody(answer), turn, name)).toEqual({ v: 1, turn, values: {}, pick });
  expect(() => decodeDashboardAnswer(encodeBody(answer), turn, name, () => true)).toThrow();
  for (const patch of [{ values: { [name]: 'injected' } }, { entered: { [name]: 'typed' } },
    { turn: 'existing-8' }, { from: { OTHER: pick } }, { recipes: {} }, ...[{ branch: '../other' },
      { value_hash: '' }, { project_id: 'bad' }, { name: '__bad/name' }, { extra: 'bad' }].map(fields => ({
        from: { [name]: { ...pick, ...fields } },
      }))]) expect(() => decodeSavedPick(encodeBody({ ...answer, ...patch }), turn, name)).toThrow();
});
for (const count of [0, 1, 2]) test('Add chooses only an offered route for ' + count + ' eligible connectors', async () => {
  const choose = async (value: string) => {
    const send = mock(async () => undefined);
    const id = 'value_source-3';
    const flow = { nextNumber: 3, send, next: async () => ({ kind: 'answer', question: { fingerprint: id },
      answer: { turn: id, values: { value_source: value } } }), update: () => undefined };
    const choice = await chooseAddSource(flow as never, Date.now() + 5000, name, count);
    expect(send).toHaveBeenCalledTimes(2);
    return choice;
  };
  expect(await choose('connector-' + count)).toBe('connector');
  expect(await choose('existing')).toBe('existing');
  expect(await choose('manual')).toBe('manual');
  await expect(choose('connector-9')).rejects.toThrow();
});
test('direct Add rechecks saved values, stops on cancellation and retries a stale snapshot without rewinding', () => {
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, 'fixtures/directAdd.ts')]);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
});

test('a browser companion hands off the same protected value without retaining its recipe or allowing a pick', () => {
  for (const turn of ['manual-3', 'guided-5']) {
    const values = { [name]: 'synthetic-only' };
    const input = { v: 1, turn, values, entered: { [name]: 'agent' }, recipes: { [name]: { steps: ['example'] } } };
    const decode = (body: unknown) => decodeDashboardAnswer(encodeBody(body), turn, name,
      (id, variable, value) => id === turn && variable === name && value === values[name]);
    expect(decode(input)).toEqual({ v: 1, turn, values });
    expect(() => decode({ ...input, values: { [name]: 'other' } })).toThrow();
    expect(() => decode({ ...input, from: answer.from })).toThrow();
    expect(() => decode({ ...input, recipes: { OTHER: {} } })).toThrow();
  }
});

for (const scenario of ['again', 'drift', 'lost', 'unplanned']) test('source restart before any effect — ' + scenario, () => {
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, 'fixtures/sourceRestart.ts'), scenario]);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
});
