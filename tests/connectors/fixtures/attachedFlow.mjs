// KEEP_APP=/path/to/keep bun tests/connectors/fixtures/attachedFlow.mjs --attached
// Use synthetic references only. Without --attached this exercises Keep fallback.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { pair, keepConversationView } from './pairedConversation.mjs';
import { ask } from '../../../src/connectors/dashboardInput';
import { attachedAnswer, openDecision } from './attachedDecision';

// A single public field following a previously chosen source. No provider access.
const plan = [{ id: 'price', name: 'Choose a price' }, { id: 'review', name: 'Review the variable' }];
const options = [{ value: 'price_year', label: 'Annual' }, { value: 'price_month', label: 'Monthly' }];
const input = { step: plan[0].id, field: 'price_id', options };
const { flow, page, posted } = await pair();
const progress = async index => {
  const goals = plan.map((step, i) => ({ ...step, status: i < index ? 'succeeded' : i === index ? 'started' : 'pending' }));
  await flow.send('turn', { v: 1, turn: { kind: 'goal', goal: goals[index], goals } });
};
const check = async expected => {
  await page.poll(0);
  const { turns, answered, cliVerified } = page.state;
  assert.ok(cliVerified);
  const { goals } = keepConversationView({ title: 'Local test', turns, answered, draft: {}, sending: false, purpose: 'add' });
  assert.deepEqual(goals.map(g => [g.id, g.label]), plan.map(s => [s.id, s.name]));
  assert.deepEqual(goals.map(g => g.state), expected);
};
await progress(0);
await check(['working', 'pending']);
const decision = openDecision(flow, input, Date.now() + (process.argv.includes('--timeout') ? 250 : 120_000));
const frame = (values, turn = decision.status.turn) => JSON.stringify({ turn, values });
const reply = frame({ price_id: 'price_month' });
for (const invalid of ['bad', frame({ price_id: 'unknown' }), frame({ source: 'other' }),
  frame({ price_id: 'price_year', approve: true }), frame({ price_id: 'price_month' }, randomUUID())]) {
  assert.equal(decision.parse(invalid), null);
}
assert.equal(openDecision(flow, input, Date.now() - 1).current(), false);
const candidate = process.argv.includes('--attached') ? await attachedAnswer(decision) : null;
if (process.argv.includes('--timeout')) assert.ok(Date.now() >= decision.status.deadline);
async function fallback() {
  const pending = ask(flow, Date.now() + 5000, input.step, 'Choose a price', input.field, '^price_[a-z]+$', options);
  await Promise.race([posted, pending.then(() => assert.fail('Missing Keep prompt'))]);
  await check(['waiting', 'pending']);
  const question = page.state.turns.at(-1);
  assert.throws(() => openDecision(flow, input, Date.now() + 1000));
  assert.equal(question.kind, 'question');
  assert.equal(decision.parse(reply), null);
  await page.answer(question.id, { price_id: 'price_year' });
  const selected = await pending;
  assert.equal(selected, 'price_year');
  assert.equal(decision.parse(reply), null);
  return selected;
}
const selected = candidate ?? await fallback();
assert.ok(options.some(o => o.value === selected));
assert.equal(Object.keys(page.state.answered).length, candidate ? 0 : 1);
await progress(1);
await check(['ok', 'working']);
assert.equal(decision.parse(reply), null);
assert.equal(flow.state.id, decision.status.flow);
assert.equal(await flow.end('cancelled'), true);
console.log(JSON.stringify({ flow: decision.status.flow, via: candidate ? 'agent' : 'Keep fixture',
  step: 'review', stableGoals: true, lateAnswerRejected: true, stoppedBeforeWrite: true }));
