import { describe, expect, test } from 'bun:test';
import { parsePlanText, PlanIssue, readPlan } from '../../src/flow/plan';
import { codeOf } from '../../src/flow/codeOf';
import { readCommand } from '../../src/flow/commands';
import { nextStep } from '../../src/flow/nextStep';
import { close, enter, found, pending, StepRefusal } from '../../src/flow/progress';
import { checkRequest, RequestRefusal, sendRequest, type Access, type FlowRequest } from '../../src/flow/request';

const plan = {
  version: 2, action: 'add', connector: { id: 'examplemail', version: 3 }, save: [{ name: 'MAIL_API_KEY', from: 'API key' }, { name: 'MAIL_FROM', from: null }],
  steps: [{ id: 'choose-domain', title: 'Choose the domain Quill sends from' }, { id: 'create-key', title: 'Create a sending key' },
    { id: 'save', title: 'Save both to Quill' }],
} as const;
const names = plan.save.map(v => v.name);
const code = (work: () => unknown) => { try { work(); return 'accepted'; } catch (e) { return codeOf(e); } };
const statuses = (goals: ReturnType<typeof pending>) => goals.map(g => g.status);

describe('the plan belongs to the agent', () => {
  test('any step ids and titles are kept as written', () => {
    expect(readPlan(plan)).toEqual(plan);
    const renamed = { ...plan, steps: [{ id: 'connector', title: 'Pick' }, { id: 'refine', title: 'Finish' }] };
    expect(readPlan({ ...plan, connector: null }).connector).toBeNull();
    expect(readPlan(renamed).steps).toEqual(renamed.steps);
  });
  test('a page for a value is kept, and one Keep would not link to is refused', () => {
    const find = { MAIL_API_KEY: { page: 'https://example.com/keys', line: 'Open API keys' }, MAIL_FROM: { page: 'https://example.com' } };
    expect(readPlan({ ...plan, find }).find).toEqual({ MAIL_API_KEY: { url: 'https://example.com/keys', line: 'Open API keys' }, MAIL_FROM: { url: 'https://example.com' } });
    for (const bad of [null, [], { OTHER: { page: 'https://example.com' } }, { MAIL_FROM: {} }, { MAIL_FROM: { page: 'http://example.com' } },
      { MAIL_FROM: { page: 'https://example.com:8443' } }, { MAIL_FROM: { page: 'https://example.com', more: 1 } }])
      expect(code(() => readPlan({ ...plan, find: bad }))).toBe(PlanIssue.Find);
  });
  test('a plan that is not plain and complete is refused with a code', () => {
    expect(code(() => readPlan({ ...plan, version: 1 }))).toBe(PlanIssue.Version);
    expect(code(() => readPlan({ ...plan, connector: 'examplemail' }))).toBe(PlanIssue.Connector);
    expect(code(() => readPlan({ ...plan, save: [] }))).toBe(PlanIssue.Variables);
    for (const save of [['MAIL_KEY'], [{ name: 'MAIL_KEY' }], ...['', 'MAIL_KEY', 'See https://evil.test', 'two\nlines', 'x'.repeat(81), 1].map(from => [{ name: 'MAIL_KEY', from }])])
      expect(code(() => readPlan({ ...plan, save }))).toBe(PlanIssue.From);
    for (const save of [[{ name: 'mail', from: null }], [{ name: 'MAIL_KEY', from: null, value: 'x' }], [plan.save[0], plan.save[0]]])
      expect(code(() => readPlan({ ...plan, save }))).toBe(PlanIssue.Variables);
    expect(nextStep(PlanIssue.From)).toContain('"from"');
    expect(code(() => readPlan({ ...plan, extra: 1 }))).toBe(PlanIssue.Shape);
    expect(code(() => readPlan({ ...plan, steps: [plan.steps[0], plan.steps[0]] }))).toBe(PlanIssue.Steps);
    expect(code(() => readPlan({ ...plan, steps: [{ id: 'a', title: 'See https://evil.test' }] }))).toBe(PlanIssue.Steps);
    expect(code(() => readPlan({ ...plan, steps: [{ id: 'a', title: 'A', panels: [] }] }))).toBe(PlanIssue.Steps);
    expect(code(() => parsePlanText('{"version":2,"version":1}'))).toBe(PlanIssue.DuplicateMember);
  });
});

describe('a tick means Capy did it', () => {
  const start = pending(plan.steps);
  test('steps move forward and an untouched step is skipped, not ticked', () => {
    expect(statuses(enter(start, 'choose-domain'))).toEqual(['started', 'pending', 'pending']);
    expect(statuses(enter(enter(start, 'choose-domain'), 'create-key'))).toEqual(['succeeded', 'started', 'pending']);
    expect(statuses(enter(start, 'save'))).toEqual(['skipped', 'skipped', 'started']);
    expect(statuses(close(enter(start, 'save'), 'cancelled'))).toEqual(['skipped', 'skipped', 'cancelled']);
  });
  test('a step whose last request failed is not ticked', () => {
    expect(statuses(enter(enter(start, 'choose-domain'), 'create-key', 'failed'))).toEqual(['failed', 'started', 'pending']);
    expect(statuses(enter(enter(start, 'choose-domain'), 'choose-domain', 'failed'))).toEqual(['started', 'pending', 'pending']);
  });
  test('a result stays with its step, moves nothing, and needs a step Capy acted on', () => {
    const second = enter(enter(start, 'choose-domain'), 'create-key');
    const noted = found(second, 'choose-domain', { Domain: 'quill.example' });
    expect(statuses(noted)).toEqual(statuses(second));
    expect(enter(noted, 'save')[0]).toEqual({ ...second[0], result: { Domain: 'quill.example' } });
    expect(code(() => found(second, 'save', { Domain: 'x' }))).toBe(StepRefusal.NotDone);
    expect(code(() => found(second, 'new-step', { Domain: 'x' }))).toBe(StepRefusal.Unknown);
  });
  test('adding a step or going back is refused', () => {
    expect(code(() => enter(start, 'new-step'))).toBe(StepRefusal.Unknown);
    expect(code(() => enter(enter(start, 'save'), 'create-key'))).toBe(StepRefusal.Passed);
  });
});

describe('capy flow fetch', () => {
  test('a key that is only read is never given the name of a new one', () => {
    const read = { do: 'fetch', step: 'key', url: 'https://api.example.com/keys', method: 'GET', save: { token: 'MAIL_API_KEY' } };
    expect(readCommand(read)).not.toHaveProperty('made');
    expect(code(() => readCommand({ ...read, made: 'quill' }))).toBe('CREDENTIAL_NOT_NEW');
    expect(code(() => readCommand({ ...read, method: 'POST' }))).toBe('CREDENTIAL_NAME_REQUIRED');
  });
  const access: Access = { addresses: ['https://api.example.com'], headers: { Authorization: 'Bearer sign-in' },
    show: [{ method: 'GET', url: 'https://api.example.com/domains' }] };
  const get = (url: string): FlowRequest => ({ url, method: 'GET', save: {} });
  const make: FlowRequest = { url: 'https://api.example.com/keys', method: 'POST', body: '{"name":"Quill"}', save: { token: 'MAIL_API_KEY' } };
  const reply = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });

  test('only listed addresses are contacted', () => {
    for (const url of ['http://api.example.com/x', 'https://api.example.com.evil.test/x', 'https://api.example.com@evil.test/x',
      'https://api.example.com:8443/x', 'https://user@api.example.com/x', 'nonsense'])
      expect(code(() => checkRequest(get(url), access, names))).toBe(RequestRefusal.Address);
  });
  test('only variables the person was shown can be saved', () => {
    expect(code(() => checkRequest({ ...make, save: { token: 'OTHER' } }, access, names))).toBe(RequestRefusal.Variable);
    expect(code(() => checkRequest({ ...make, save: { token: 'MAIL_FROM', id: 'MAIL_FROM' } }, access, names))).toBe(RequestRefusal.Variable);
  });
  test('a reply is shown only for a lookup the connector marks as safe', async () => {
    expect(await sendRequest(get('https://api.example.com/domains'), access, names, reply({ data: [1] })))
      .toEqual({ status: 200, hidden: false, held: {}, body: { data: [1] } });
    expect(await sendRequest(get('https://api.example.com/domains?expand=keys'), access, names, reply({ secret: 's' })))
      .toEqual({ status: 200, hidden: true, held: {} });
    expect(await sendRequest(get('https://api.example.com/domains/1'), access, names, reply({ secret: 's' })))
      .toEqual({ status: 200, hidden: true, held: {} });
    expect(await sendRequest(get('https://api.example.com/domains'), access, names, reply({ secret: 's' }, 422)))
      .toEqual({ status: 422, hidden: true, held: {} });
  });
  test('a saved value is held and its reply stays hidden even for a safe lookup', async () => {
    const lookup = { ...access, show: [...access.show, { method: 'POST', url: make.url }] };
    // Without --save the new key is still hidden, even when the connector lists the request.
    expect(await sendRequest({ ...make, save: {} }, lookup, names, reply({ id: '1', token: 'new-key' }))).toEqual({ status: 200, hidden: true, held: {} });
    expect(await sendRequest(make, lookup, names, reply({ id: '1', token: 'new-key' })))
      .toEqual({ status: 200, hidden: true, held: { MAIL_API_KEY: 'new-key' } });
    expect(await sendRequest(make, access, names, reply({ id: '1', key: { value: 'new-key' }, n: 2 })))
      .toEqual({ status: 200, hidden: true, held: {}, missing: ['id', 'key.value'] });
  });
  test('redirects are refused and a failure never quotes the sign-in', async () => {
    const failure = await sendRequest(get('https://api.example.com/domains'), access, names, async (_url, options) => {
      expect(options.redirect).toBe('error');
      throw new Error('failed with Bearer sign-in');
    }).catch((e: unknown) => e);
    expect(failure).toMatchObject({ code: RequestRefusal.Unconfirmed });
    expect(String(failure)).not.toContain('sign-in');
  });
});

test('a code comes only from an error that carries one, and every code has a next step', () => {
  expect(codeOf(Object.assign(new Error('x'), { code: 'HTTP_503' }))).toBe('HTTP_503');
  expect(codeOf(new Error('NOT_SIGNED_IN'))).toBe('FLOW_FAILED');
  expect(codeOf(Object.assign(new Error('x'), { code: 'the provider said no' }))).toBe('FLOW_FAILED');
  ['HTTP_503', 'constructor', 'DECLINED'].forEach(code => expect(nextStep(code)).toMatch(/\.$/));
  expect(nextStep('NETWORK_ERROR')).toContain('run the same command again');
  expect(nextStep('NETWORK_ERROR', true)).not.toContain('again');
  expect(nextStep('CONNECTOR_NOT_APPROVED', true)).toContain('approve');
});

test('the name of a page needs its page, and is short and plain', () => {
  const asked = { do: 'enter', step: 'key', variable: 'MAIL_KEY', page: 'https://mail.example/keys' };
  expect(readCommand({ ...asked, pageName: 'x'.repeat(60) })).toMatchObject({ find: { name: 'x'.repeat(60) } });
  for (const bad of [{ pageName: 'x'.repeat(61) }, { pageName: '' }, { pageName: 'a\nb' }, { page: undefined, pageName: 'Keys page' }])
    expect(() => readCommand({ ...asked, ...bad })).toThrow();
});
