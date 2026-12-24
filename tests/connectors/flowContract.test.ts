import { profiles } from './fixtures/transportProfiles';
import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { encodeBody } from '../../src/conversation/protocol';
import { parsePlanText, validateAddPlan, validateChecklist } from '../../src/portable/flowContract';
import { ask } from '../../src/connectors/dashboardInput';
import { beginFlow } from '../../src/portable/flowProgress';
import { bindPlan } from '../../src/portable/planSession';
import { examples, fixtureRelease } from './fixtures/flowPlans';
import { studio } from './fixtures/transportExamples';

const [guided, scoped, preview] = examples;
const check = (x: ReturnType<typeof validateAddPlan>) => {
  if (!x.ok) throw Error(x.code);
  return x.plan;
};
for (const { plan, release, map, validate } of examples) {
  const steps = plan.steps;
  test(plan.connector + ' accepts independent mappings and preserves every title through completion', () => {
    const accepted = check(validate(plan));
    const run = () => steps.reduce((cursor, step, i) => {
      expect(cursor.turn.goal.id).toBe(step.id);
      expect(cursor.turn.goals.map(g => g.name)).toEqual(steps.map(s => s.title));
      expect(cursor.turn.goals.filter(g => g.status === 'started')).toHaveLength(1);
      expect(cursor.turn.goals[i].status).toBe('started');
      return cursor.advance('succeeded');
    }, beginFlow(accepted));
    const done = run();
    expect(done.turn).toEqual(run().turn);
    expect(done.accepts('mapping.confirm')).toBeFalse();
    expect(() => done.advance('succeeded')).toThrow();
    expect(Object.isFrozen(accepted.steps[0])).toBeTrue();
  });
  test(plan.connector + ' refuses every single step deletion, repetition and reversed dependency', () => {
    for (const [i, step] of steps.entries()) {
      expect(validate({ ...plan, steps: steps.filter((_, j) => i !== j) }).ok).toBeFalse();
      expect(validate({ ...plan, steps: [...steps, step] }).ok).toBeFalse();
      for (const [j, other] of steps.entries()) {
        if (i >= j) continue;
        const swapped = steps.map((s, n) => n === i ? other : n === j ? step : s);
        expect(validate({ ...plan, steps: swapped }).ok).toBeFalse();
      }
    }
  });
  test(plan.connector + ' refuses dropped or duplicated interactions and ineligible answers on every step', () => {
    for (const [i, step] of steps.entries()) {
      const patch = (change: object) => validate({ ...plan, steps: steps.map((s, j) => j === i ? { ...s, ...change } : s) });
      for (const name of ['account','source','environment','secret_key','approve','consent','conflict','access_token']) {
        expect(patch({ inputs: [name] }).ok).toBeFalse();
      }
      for (const p of step.panels ?? []) {
        expect(patch({ panels: step.panels?.filter(x => x !== p) }).ok).toBeFalse();
        expect(patch({ panels: [...(step.panels ?? []), p] }).ok).toBeFalse();
      }
      for (const change of [{ id: 'sync' }, { title: ' ' }, { title: 'a'.repeat(201) }, { title: 'a\nb' },
        { title: 'a\u202eb' }, { title: 'https://example.test' }, { panels: ['unknown'] }, { when: 'always' },
        { execute: 'run' }, { inputs: null }, { approved: true }]) expect(patch(change).ok).toBeFalse();
    }
  });
  test(plan.connector + ' rejects malformed envelopes, mismatched pins and changed request scope', () => {
    for (const raw of [null, [], 1, {}, { ...plan, version: 2 }, { ...plan, connector: 'other@1' },
      { ...plan, providerKey: 'SYNTHETIC' }, { ...plan, steps: [] }, { ...plan, steps: Array.from({ length: 33 }, () => null) },
      { ...plan, bind: {} }, { ...plan, bind: { ...plan.bind, unknown: 'EXTRA' } }, { ...plan, answers: {} },
      { ...plan, state: 'approved' }, { ...plan, destination: 'elsewhere' },
      ...['edit', 'rotate', 'revoke', 'create'].map(action => ({ ...plan, action }))]) {
      const result = validate(raw);
      expect(result.ok).toBeFalse();
      expect(JSON.stringify(result)).not.toContain('SYNTHETIC');
    }
    expect(validateAddPlan(plan, release, '0'.repeat(64), map).ok).toBeFalse();
    for (const request of [[], [...map, map[0]], ['malformed'], ['wrong=VARIABLE'], ['invalid=bad-name']])
      expect(validateAddPlan(plan, release, release.hash, request).ok).toBeFalse();
  });
}
test('a guided variable follows definition review and never configures the connector with that value', () => {
  const { plan, validate } = guided;
  const [source, find, key, review, save] = plan.steps;
  const account = { id: 'discover', title: 'Save the connector', panels: ['configuration.confirm'] };
  for (const steps of [[source, key, find, review, save], [source, find, key, account, review, save]])
    expect(validate({ ...plan, steps }).ok).toBeFalse();
});

test('source selection, required value, review and save cannot be skipped', () => {
  const start = beginFlow(check(guided.validate(guided.plan)));
  const input = start.advance('succeeded').advance('skipped');
  const review = input.advance('succeeded');
  for (const cursor of [start, input, review, review.advance('succeeded')])
    expect(() => cursor.advance('skipped')).toThrow();
});
const keep = process.env.KEEP_APP;
test.skipIf(!keep)('one authenticated Keep conversation preserves the plan through a real resource question', async () => {
  const { pair, keepConversationView } = await import(resolve(import.meta.dir, 'fixtures/pairedConversation.mjs'));
  const { plan: original, release, map } = preview;
  const plan = check(validateChecklist(original.steps.map(({ id, title }) => ({ id, title })),
    release, release.hash, map, 'add', profiles));
  const { flow, page, posted } = await pair();
  const session = bindPlan(flow, check(validateAddPlan(plan, release, release.hash, map, profiles)), () => undefined, async () => undefined);
  await session.start();
  const deadline = Date.now() + 8000;
  const choices = [{ value: 'one', label: 'First' }, { value: 'two', label: 'Second' }];
  const inspect = async (id: string) => {
    await page.poll(0);
    const { turns, answered, cliVerified } = page.state;
    expect(cliVerified).toBeTrue();
    const view = keepConversationView({ title: 'Add', turns, answered, draft: {}, sending: false, purpose: 'add' });
    expect(view.flowPlan).toEqual(plan);
    expect(turns.findLast((t: { kind: string }) => t.kind === 'goal').goal.id).toBe(id);
    expect(view.goals.map((g: { label: string }) => g.label)).toEqual(plan.steps.map(s => s.title));
  };
  await inspect('find');
  await expect(session.start()).rejects.toThrow();
  await session.panel('access.tool-login');
  await session.panel('select');
  await inspect('discover');
  await expect(session.panel('access.tool-login')).rejects.toThrow();
  const waiting = ask(session.flow, deadline, 'discover', 'Choose a project', 'source', '^[a-z]+$', choices);
  await Promise.race([posted, waiting.then(() => { throw Error('question never posted'); })]);
  await inspect('discover');
  const question = page.state.turns.at(-1);
  expect(question).toMatchObject({ kind: 'question', goal: 'discover' });
  await expect(session.panel('mapping.confirm')).rejects.toThrow();
  await page.answer(question.id, { source: 'two' });
  expect(await waiting).toBe('two');
  await session.panel('mapping.confirm');
  await inspect('refine');
  await expect(session.panel('select')).rejects.toThrow();
  expect(await session.flow.end('cancelled')).toBeTrue();
}, 12000);
test.skipIf(!keep)('Keep decodes each CLI progress record without reconstructing the plan', async () => {
  const root = resolve(keep ?? '', 'src/lib/conversation/c1');
  const { decodeBoundTurn } = await import(resolve(root, 'boundReview.ts'));
  const { keepConversationView } = await import(resolve(root, 'view.ts'));
  const { planFiles } = await import(resolve(root, 'planYaml.ts'));
  const { plan: original, release, map } = preview;
  const rows = original.steps.map(({ id, title }) => ({ id, title }));
  const paired = (action: 'add' | 'edit') => check(validateChecklist(rows, release, release.hash,
    action === 'add' ? map : ['embed=PUBLIC_SKETCH_EMBED'], action, profiles));
  const plans = [...examples.map(({ plan, validate }) => check(validate(plan))),
    paired('add'), paired('edit')];
  for (const plan of plans) {
    const ctx = { orgId: 'organization', projectId: 'project', purpose: plan.action ?? 'add' };
    const first = beginFlow(plan);
    const replay = async (cursor: typeof first, turns: readonly unknown[]): Promise<void> => {
      const turn = await decodeBoundTurn(encodeBody({ v: 1, turn: cursor.turn }), ctx, turns,
        undefined, undefined, undefined, async () => profiles);
      const history = [...turns, turn];
      const view = keepConversationView({ ...ctx, turns: history, title: 'Add', answered: {}, draft: {}, sending: false });
      expect(view.flowContract).toBe(1);
      const [yaml, json] = planFiles(view.flowPlan);
      expect([yaml.path, json.path]).toStrictEqual(['flow.yaml', 'flow.json']);
      expect(Bun.YAML.parse(yaml.source)).toStrictEqual(plan);
      expect(JSON.parse(json.source)).toStrictEqual(plan);
      expect(json.source).toBe(JSON.stringify(plan, null, 2));
      expect(cursor.turn).not.toHaveProperty('flowSource');
      expect(Boolean(turn.flowPlan)).toBe(turns.length === 0);
      expect(view.goals.map((g: Readonly<{id: string; label: string}>) => [g.id, g.label]))
        .toEqual(plan.steps.map(s => [s.id, s.title]));
      if (cursor.turn.goal.status === 'started')
        await replay(cursor.advance(cursor.accepts('issue.confirm') ? 'skipped' : 'succeeded'), history);
    };
    await replay(first, []);
  }
});
test('Guided entry can only open the app on the connector branch, and cannot answer through another branch', () => {
  const plan = guided.plan;
  const access = plan.steps[2];
  const change = (branch: unknown) => guided.validate({ ...plan, steps: plan.steps.map(s =>
    s === access ? { ...s, bySource: branch } : s) });
  for (const branch of [null, {}, { ...access.bySource, connector: 'secret.manual' },
    { ...access.bySource, manual: 'access.guided' }, { ...access.bySource, fallback: 'secret.manual' }])
    expect(change(branch).ok).toBeFalse();
  const cursor = beginFlow(check(guided.validate(plan))).advance('succeeded').advance('skipped');
  expect(cursor.turn.goals[1].status).toBe('skipped');
  expect(cursor.accepts('access.guided', 'connector')).toBeTrue();
  expect(cursor.accepts('secret.manual', 'connector')).toBeFalse();
  expect(cursor.accepts('secret.manual', 'manual')).toBeTrue();
  expect(cursor.accepts('secret.existing', 'existing')).toBeTrue();
  expect(cursor.accepts('access.guided')).toBeFalse();
});
test('no secret on public output or undeclared price in the key-only release', () => {
  for (const bind of [{ secret_key: 'PUBLIC_KEY' }, { price_id: 'EXAMPLE_PRICE_ID' }]) {
    const map = Object.entries(bind).map(([k, v]) => k + '=' + v);
    expect(validateAddPlan({ ...guided.plan, bind }, guided.release, guided.release.hash, map))
      .toMatchObject({ ok: false, code: 'UNSUPPORTED_OUTPUT' });
  }
});
test('a read-only subset omits issuance and retains the independent review', () => {
  const { plan, release } = scoped;
  const fields = release.spec.operations.find(op => op.verb === 'read')!.fields;
  const map = scoped.map.filter(binding => fields.includes(binding.split('=')[0]));
  const bind = Object.fromEntries(map.map(binding => binding.split('=')));
  const steps = plan.steps.filter(step => !('panels' in step && step.panels.includes('issue.confirm')))
    .map(({ inputs, ...step }) => ({ ...step, title: 'Review ' + step.title }));
  expect(validateAddPlan({ ...plan, steps, bind }, release, release.hash, map, profiles).ok).toBeTrue();
  expect(validateAddPlan({ ...plan, steps }, release, release.hash, scoped.map, profiles).ok).toBeFalse();
});
test('an expanded plan must resolve to exactly one matching execution route', () => {
  const route = studio.access.find(a => a.method === 'cli')!;
  const release = fixtureRelease({ ...studio, access: [...studio.access, { ...route, id: 'other' }],
    operations: studio.operations.map(op => ({ ...op, access: op.access.flatMap(id => id === route.id ? [id, 'other'] : [id]) })) });
  expect(validateAddPlan(preview.plan, release, release.hash, preview.map, profiles))
    .toMatchObject({ ok: false, code: 'AMBIGUOUS_ROUTE', path: 'bind' });
});
test('one executable access route must cover every binding', () => {
  const release = fixtureRelease({ ...studio, operations: studio.operations.flatMap(op =>
    op.verb === 'read' ? [{ ...op, fields: ['origin'] }, { ...op, id: 'other', fields: ['embed'], access: ['browser'] }] : [op]) });
  expect(validateAddPlan(preview.plan, release, release.hash, preview.map, profiles)).toMatchObject({ ok: false, code: 'UNSUPPORTED_ROUTE' });
});
test('development command refuses unsafe public plans with a nonzero exit and a safe diagnostic', () => {
  const tmp = mkdtempSync(resolve(tmpdir(), 'capy-plan-test-'));
  const source = resolve(tmp, 'inert');
  const file = resolve(tmp, 'plan.json');
  const { release, plan, map } = guided;
  const invoke = (raw: string) => {
    writeFileSync(file, raw);
    const result = spawnSync(process.execPath, [resolve(import.meta.dir, '../../src/index-dev.ts'),
      'connector', 'validate-plan', source, '--plan', file, '--hash', release.hash, '--map', map[0], '--json'],
      { encoding: 'utf8', timeout: 8000 });
    expect(result.stderr).not.toContain('SYNTHETIC');
    expect(result.stdout).not.toContain('SYNTHETIC');
    const output = JSON.parse(result.stdout);
    expect(output).toMatchObject({ offline: true, executionAuthorized: false });
    return { status: result.status, output };
  };
  try {
    writeFileSync(source, release.artifact);
    expect(invoke(JSON.stringify(plan))).toMatchObject({ status: 0, output: {
      ok: true, connectorUnavailable: 'GUIDED_POLICY_UNAVAILABLE', availableSources: ['manual', 'existing'],
    } });
    const cases = [
      [JSON.stringify({ ...plan, action: 'rotate', input: 'SYNTHETIC' }), 'INVALID_PLAN', 'plan'],
      [JSON.stringify({ ...plan, steps: plan.steps.filter(s => s.id !== 'refine') }), 'MISSING_INTERACTION', 'steps'],
      [JSON.stringify({ ...plan, bind: { secret_key: 'SYNTHETIC' } }), 'BINDING_MISMATCH', 'bind'],
      ['{"version":2,' + JSON.stringify(plan).slice(1), 'INVALID_PLAN', 'plan'],
    ] as const;
    for (const [raw, code, path] of cases)
      expect(invoke(raw)).toMatchObject({ status: 1, output: { ok: false, code, path } });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}, 30000);
test('duplicate JSON names cannot override plan data, including escaped aliases and nested keys', () => {
  for (const text of ['{"version":2,"version":1}', '{"bind":{"key":1,"k\\u0065y":2}}', '{', '[]{}'])
    expect(() => parsePlanText(text)).toThrow();
  expect(parsePlanText(JSON.stringify({ a: ['":', 'a:"'], nested: { a: 'key' } }))).toHaveProperty('nested.a');
});

test.skipIf(!keep)('only a confirmed discovery failure reaches the public receipt', async () => {
  const { pair } = await import(resolve(import.meta.dir, 'fixtures/pairedConversation.mjs'));
  const { plan: original, release, map } = preview;
  const plan = check(validateChecklist(original.steps.map(({ id, title }) => ({ id, title })),
    release, release.hash, map, 'add', profiles));
  for (const code of ['SOURCE_UNAVAILABLE', 'unrecognized']) {
    const { flow } = await pair();
    const receipt = Promise.withResolvers<unknown>();
    const session = bindPlan(flow, plan, event => {
      if (event.event === 'receipt') receipt.resolve(event);
    }, async () => undefined);
    await session.start();
    await session.panel('access.tool-login');
    await session.panel('select');
    expect(await session.flow.end('failed', undefined, code)).toBeTrue();
    const event = await receipt.promise;
    expect(event).toMatchObject({ status: 'failed', step: 'discover' });
    if (code === 'SOURCE_UNAVAILABLE') expect(event).toHaveProperty('code', code);
    else expect(event).not.toHaveProperty('code');
  }
}, 12000);
