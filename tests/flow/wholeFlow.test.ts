import { afterAll, beforeAll, describe, expect, mock, spyOn, test } from 'bun:test';
import { constants, createHash, createPublicKey, publicEncrypt, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { getGlobalCapyDir, getLocalRootPath } from '../../src/config/globalConfig';
import { ConversationApiError } from '../../src/conversation/api';
import { FlowRuntimeError } from '../../src/errors/flowRuntimeError';
import { CapyError, ERROR_CODES } from '../../src/types/index';
import { conduct, type Saved, type Session } from '../../src/flow/conduct';
import { parseConnector } from '../../src/flow/connector';
import { heldValue } from '../../src/flow/heldValue';
import { readPlan } from '../../src/flow/plan';
import { KeyEnvironment } from '../../src/flow/connector';
import type { KeyCard, KeySaved } from '../../src/flow/savedKey';
import { savedKeys } from '../../src/flow/savedKeys';
import { createFlowFolder, FlowStatus, heldFolder, type FlowRecord } from '../../src/flow/record';
import { settle, syncAround, type Choose, type Now } from '../../src/flow/settle';
import { hashValue } from '../../src/sync/compareSecrets';
import type { Snapshot } from '../../src/sync/commit';
import type { FolderSync, GateOptions } from '../../src/sync/gate';

// The real CLI engine and the real Keep page, joined by an in-memory relay. The provider is made up.
// KEEP_APP=/path/to/keep-app bun test tests/flow
const keep = process.env.KEEP_APP;
const base = 'https://api.example.com';
const project = '34dbfba0-685c-4bd3-9c31-96e40f1a77f5';
const instance = '6808e562-c962-4753-90d5-68983d09def9';
const webText = JSON.stringify({
  connector: 3, id: 'examplemail', service: 'examplemail', label: 'Example Mail', version: 1, auth: 'oauth', addresses: [base],
  signIn: [
    { do: 'open', url: base + '/authorize', query: { redirect_uri: '{redirect}', state: '{oauth.state}', code_challenge: '{oauth.challenge}' },
      expect: { state: '{oauth.state}' }, hold: { code: 'code' } },
    { do: 'send', method: 'POST', url: base + '/token', form: { code: '{code}', code_verifier: '{oauth.verifier}' }, hold: { access: 'access_token' } },
  ],
  signOut: [{ do: 'send', method: 'POST', url: base + '/revoke', form: { token: '{access}' } }],
  headers: { Authorization: 'Bearer {access}' }, show: [{ method: 'GET', url: base + '/domains' }],
});
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const plan = readPlan({ version: 2, action: 'add', connector: { id: 'examplemail', version: 1 }, save: [{ name: 'MAIL_KEY', from: 'Sending key' }, { name: 'MAIL_FROM', from: null }],
  steps: [{ id: 'connect', title: 'Connect to Example Mail' }, { id: 'sender', title: 'Choose the sender' },
    { id: 'key', title: 'Create a key' }, { id: 'finish', title: 'Save to Quill' }] });
const signInToken = 'signin-' + randomBytes(12).toString('hex');
const pickedValue = 'picked-' + randomBytes(12).toString('hex');
const newKey = 'newkey-' + randomBytes(12).toString('hex');
const until = async (check: () => boolean | Promise<boolean>, left = 400): Promise<void> => {
  if (await check()) return;
  if (!left) throw Error('Nothing happened in time');
  await Bun.sleep(10);
  return until(check, left - 1);
};

const realFetch = globalThis.fetch;
const owner = 'user-' + randomUUID();
const organization = 'org-' + randomUUID();
const localKey = getLocalRootPath(organization, owner);
const folder = mkdtempSync(realpathSync('/tmp') + '/flow-');
/** Ends every flow id made here, so the folders can be found and removed. */
const thisRun = randomBytes(6).toString('hex');
beforeAll(() => {
  mkdirSync(dirname(localKey), { recursive: true, mode: 0o700 });
  writeFileSync(localKey, randomBytes(32).toString('base64'), { mode: 0o600 });
});
afterAll(() => {
  globalThis.fetch = realFetch;
  const flows = join(getGlobalCapyDir(), 'flows');
  const made = readdirSync(flows).filter(id => id.endsWith(thisRun)).map(id => join(flows, id));
  [localKey, folder, join(getGlobalCapyDir(), 'tools', sha256(archive)), ...made].forEach(path => rmSync(path, { recursive: true, force: true }));
});
const flowFolder = () => {
  const id = randomUUID().slice(0, -12) + thisRun;
  createFlowFolder(id);
  return id;
};

// The same provider reached through a program of its own. It exits after a wrong code.
writeFileSync(join(folder, 'board'), `#!/bin/sh
token="$HOME/token"
case "$1" in
  enter) echo "Open https://api.example.com/cli?s=1 now"; read -r code; [ "$code" = "good/1" ] || exit 1; echo ${signInToken} > "$token"; exit 0;;
esac
[ -f "$token" ] || exit 1
case "$1" in
  domains) echo '{"data":[{"id":"d1","name":"quill.example"}]}';;
  keys) echo '{"keys":[{"name":"old","value":"old-value"},{"name":"other","value":"other-value"}]}';;
  create) [ "$2" = "quill" ] || exit 2; echo '{"token":"${newKey}"}';;
esac
`, { mode: 0o755 });
execFileSync('/usr/bin/tar', ['-czf', join(folder, 'board.tgz'), '-C', folder, 'board']);
const archive = readFileSync(join(folder, 'board.tgz'));
const download = 'https://files.example.net/board.tgz';
const toolText = JSON.stringify({ connector: 3, id: 'examplemail', service: 'examplemail', label: 'Example Mail', version: 1, auth: 'provider_cli',
  tool: { name: 'board', version: '1.0.0', about: 'https://example.net/board/1.0.0', environment: {}, signIn: { run: ['enter'], page: base + '/cli', paste: true }, signOut: [],
    downloads: { [process.platform + '-' + process.arch]: { url: download, sha256: sha256(archive), file: 'board' } },
    run: [{ command: ['domains'], options: ['--all'], words: false, creates: false }, { command: ['keys'], options: [], words: false, creates: false },
      { command: ['create'], options: [], words: true, creates: true }] },
  show: [['domains'], ['create', 'quill']] });

async function open(branch: string, approved: boolean, { signsOut = true, saves = true, plan: chosen = plan, provider = true, text = webText, settles, card, savesKey, readKey = async () => { throw Error('No saved keys'); }, keyApproved = true,
  keyConnectors = async keys => keys.map(({ key, card: { hash } }) => ({ id: instance, version: 1, hash, approval: { id: instance, revision: 1, key } })) }: Partial<Readonly<{ keyApproved: boolean; keyConnectors: Session['keyConnectors']; readKey: Session['readKey']; card: KeyCard; savesKey: (value: string) => Promise<KeySaved>; signsOut: boolean; saves: boolean; plan: typeof plan; provider: boolean; text: string;
  settles: (values: readonly Saved[], choose: Choose) => Promise<readonly string[]> }>> = {}) {
  const hash = sha256(text);
  const { connect, keepConversationView } = await import(resolve(import.meta.dir, 'fixtures/pairedConversation.mjs'));
  const { approvedSignIn } = await import(resolve(keep ?? '', 'src/lib/keepApp/approvedReview.ts'));
  const { oauthOrigin, callbackPath } = await import(resolve(keep ?? '', 'src/lib/conversation/c1/oauth.ts'));
  const { conversation, api, page, organization: org } = await connect(project);
  const requested = mock((_: string) => {});
  const approvals = mock((_: unknown) => {});
  const confirmKey = mock(async (_: unknown) => {});
  const save = mock(async (values: readonly Saved[], choose: Choose) => {
    if (!saves) throw new FlowRuntimeError('SYNC_FAILED');
    if (savesKey) return { names: values.map(({ name }) => name), ...await savesKey(values.find(({ name }) => name === (chosen.keyVariable ?? name))!.value) };
    return { names: settles ? await settles(values, choose) : values.map(({ name }) => name) };
  });
  const record = mock((_: Partial<FlowRecord>) => {});
  const last = () => record.mock.lastCall?.[0];
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  globalThis.fetch = (async (input: RequestInfo | URL, options?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === download) return new Response(new Uint8Array(archive));
    if (url.endsWith('/definition')) {
      const sent = JSON.parse(String(options?.body));
      approvals(sent);
      return answer({ id: sent.id, hash: sent.hash, version: 1 });
    }
    if (url.endsWith('/review')) return answer(await approvedSignIn({ organization: org, project, id: instance, version: 1 },
      { org_id: org, id: instance, service_id: 'examplemail', bindings: [{ project_id: project }] },
      { org_id: org, id: instance, version: 1, hash, artifact: text, specText: '' }));
    requested((options?.method ?? 'GET') + ' ' + new URL(url).pathname);
    if (url === base + '/revoke' && !signsOut) return answer({}, 500);
    if (url === base + '/token' || url === base + '/revoke') return answer({ access_token: signInToken });
    expect(new Headers(options?.headers).get('Authorization')).toBe('Bearer ' + signInToken);
    if (url === base + '/forbidden') return answer({ error: signInToken }, 403);
    if (url === base + '/domains') return answer({ data: [{ id: 'd1', name: 'quill.example' }] });
    return url === base + '/keys' ? answer({ id: 'k1', token: newKey }, 201) : answer({ error: signInToken }, 422);
  }) as typeof fetch;
  const socket = join(folder, randomUUID().slice(0, 8));
  const release = { text, hash, connector: parseConnector(text), ...(approved ? { instance } : {}) };
  const proposal = { id: instance, revision: 1, bindings: [{ project_id: project }], hash, artifact: text, specText: '' as const };
  const id = flowFolder();
  const readPick = mock(async (_: unknown) => pickedValue);
  const done = conduct({ id, plan: chosen, ...(provider ? { release } : {}), ...(card ? { card } : {}), readPick, readKey, branch, projectName: 'Quill', redirect: oauthOrigin + callbackPath, conversation,
    openBy: Date.now() + 60_000, deadline: Date.now() + 60_000, socket, toolFolder: socket + '-tool',
    held: chosen.save.map(({ name }) => ({ name, ...heldValue({ owner, organization }, id, name) })),
    propose: async () => proposal, isApproved: async () => true, keyConnectors, isKeyApproved: async () => keyApproved, confirmKey,
    save, record });
  const question = async (goal: string) => {
    await until(async () => { await page.poll(0); return page.openQuestion()?.goal === goal; });
    return page.openQuestion();
  };
  const signIn = async (typed = 'code1') => {
    const { id, signIn } = await question('sign-in');
    const { session, modulus } = signIn.reply ?? signIn;
    const key = createPublicKey({ format: 'jwk', key: { kty: 'RSA', e: 'AQAB', n: modulus } });
    await page.answer(id, { sealed: publicEncrypt({ key, oaepHash: 'sha256', padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepLabel: Buffer.from(session + '/' + id + '/sealed') }, Buffer.from(typed)).toString('base64url') });
    return id;
  };
  const ready = () => until(() => last()?.status === FlowStatus.Ready);
  const send = (command: unknown) => new Promise<any>((yes, no) => {
    const client = createConnection(socket, () => client.write(JSON.stringify(command) + '\n'));
    client.toArray().then(parts => yes(JSON.parse(Buffer.concat(parts).toString()))).catch(no);
  });
  const view = async () => {
    await page.poll(0);
    const { turns, answered, edits, ended } = page.state;
    return keepConversationView({ title: 'Add', turns, answered, edits, draft: {}, sending: false, purpose: 'add',
      connectorBinding: { project, name: 'Quill' }, outcome: ended?.outcome, summary: ended?.summary });
  };
  return { page, api, done, last, readPick, socket, approvals: () => approvals.mock.calls.map(([sent]) => sent), confirmed: () => confirmKey.mock.calls.length,
    requests: () => requested.mock.calls.map(([r]) => r), saved: () => save.mock.calls.map(([v]) => v), records: () => record.mock.calls.map(([r]) => r),
    question, signIn, ready, send, view, holds: () => existsSync(join(heldFolder(id), 'MAIL_KEY')) };
}
const create = { do: 'fetch', step: 'key', url: base + '/keys', method: 'POST', body: '{"name":"quill"}', save: { token: 'MAIL_KEY' }, made: 'quill' };
const finish = { do: 'save', step: 'finish', values: { MAIL_FROM: 'hello@quill.example' }, endings: { MAIL_FROM: '@quill.example' }, code: 'capy flow fetch ' + newKey };

test.skipIf(!keep)('a person approves the connector, signs in and saves once, and no secret reaches the agent', async () => {
  const f = await open('whole', false);
  const review = await f.question('definition');
  await f.page.answer(review.id, true);
  await f.signIn();
  await f.ready();
  const replies = [
    await f.send({ do: 'fetch', step: 'sender', url: base + '/domains', method: 'GET', save: {} }),
    await f.send({ do: 'fetch', step: 'sender', url: 'https://elsewhere.example/domains', method: 'GET', save: {} }),
    await f.send({ do: 'fetch', step: 'connect', url: base + '/domains', method: 'GET', save: {} }),
  ];
  expect(replies[0]).toEqual({ ok: true, status: 200, body: { data: [{ id: 'd1', name: 'quill.example' }] } });
  expect(replies[1].code).toBe('ADDRESS_NOT_ALLOWED');
  expect(replies[2].code).toBe('STEP_ALREADY_PASSED');
  const asking = f.send({ do: 'ask', step: 'sender', question: 'Which domain?', options: [{ value: 'd1', label: 'quill.example' }] });
  await f.page.answer((await f.question('choose')).id, { choice: 'd1' });
  expect(await asking).toEqual({ ok: true, answer: 'd1' });
  const refused = await f.send({ ...create, url: base + '/nothing' });
  expect(refused).toEqual({ ok: false, status: 422, code: 'PROVIDER_REFUSED', hidden: true });
  const made = await f.send(create);
  expect(made).toEqual({ ok: true, status: 201, held: ['MAIL_KEY'], hidden: true });
  expect(f.records().filter(r => r.unconfirmed).at(-1)).toMatchObject({ status: FlowStatus.Working, held: [], unconfirmed: [{ name: 'MAIL_KEY', made: 'quill' }] });
  const note = (step: string, result: unknown) => f.send({ do: 'result', step, result });
  expect(await note('sender', { Domain: 'quill.example' })).toEqual({ ok: true });
  expect((await f.view()).goals.map((g: { value?: unknown }) => g.value)).toEqual([undefined, { name: 'Domain', text: 'quill.example' }, undefined, undefined]);
  expect(await note('sender', { Key: newKey })).toEqual({ ok: false, code: 'SECRET_IN_VALUE' });
  expect(await note('finish', { Domain: 'x' })).toEqual({ ok: false, code: 'STEP_NOT_DONE' });
  for (const bad of [{}, { a: 'x', b: 'y' }, { a: 'two\nlines' }, { a: 1 }, { a: 'x'.repeat(201) }])
    expect(await note('sender', bad)).toEqual({ ok: false, code: 'INVALID_FLOW_COMMAND' });
  expect(await f.send({ ...finish, values: {}, endings: {} })).toEqual({ ok: false, code: 'VALUES_INCOMPLETE' });
  expect(await f.send({ ...finish, code: 'x'.repeat(24_000) })).toEqual({ ok: false, code: 'CODE_TOO_LONG' });
  const saving = f.send(finish);
  const approval = await f.question('save');
  expect(f.saved()).toEqual([]);
  for (const bad of [{ MAIL_KEY: 'x' }, { MAIL_FROM: 'team@elsewhere.example' }, { MAIL_FROM: '@quill.example' }, { MAIL_FROM: '' }])
    await expect(f.page.answer(approval.id, true, bad)).rejects.toThrow();
  await f.page.answer(approval.id, true, { MAIL_FROM: 'team@quill.example' });
  const result = await saving;
  await f.done;
  expect(result).toEqual({ ok: true, saved: ['MAIL_KEY', 'MAIL_FROM'], changed: ['MAIL_FROM'] });
  expect(f.saved()[0].map(v => [v.name, v.value])).toEqual([['MAIL_KEY', newKey], ['MAIL_FROM', 'team@quill.example']]);
  expect(f.requests().filter(r => r === 'POST /keys')).toHaveLength(1);
  expect(f.requests().at(-1)).toBe('POST /revoke');
  expect((await f.view()).connectorDetails.variables).toEqual([{ name: 'MAIL_KEY', field: 'Sending key', status: 'Saved' },
    { name: 'MAIL_FROM', entered: 'typed', status: 'Saved' }]);
  expect((await f.view()).goals.map((g: { state: string }) => g.state)).toEqual(['ok', 'ok', 'ok', 'ok']);
  expect(f.last()).toMatchObject({ status: FlowStatus.Saved, terminal: true, held: [] });
  expect(f.holds()).toBe(false);
  const seen = JSON.stringify([replies, refused, made, result, f.records(), f.page.state.turns, f.page.state.output]);
  expect(seen).not.toContain(newKey);
  expect(seen).not.toContain(signInToken);
  // The code is in the approval's own entry, so the terminal view keeps showing the steps and questions.
  expect(f.page.state.output ?? []).toEqual([]);
  expect(approval.saving.code).toContain('capy flow fetch');
}, 20_000);

test.skipIf(!keep)('a key goes with the flow that made it, a new flow makes its own, and no saves nothing', async () => {
  const first = await open('again', true);
  await first.signIn();
  await first.ready();
  expect((await first.send(create)).status).toBe(201);
  expect(first.last()).toMatchObject({ held: ['MAIL_KEY'] });
  // The agent was interrupted and asks the same open flow again.
  expect(await first.send(create)).toEqual({ ok: true, reused: true, held: ['MAIL_KEY'] });
  // A brief service error refuses one command. It does not end the flow or lose the key.
  spyOn(first.api, 'lease').mockRejectedValueOnce(new ConversationApiError('CONVERSATION_UNAVAILABLE', 503));
  expect(await first.send(create)).toEqual({ ok: false, code: 'CONVERSATION_UNAVAILABLE' });
  expect(await first.send(create)).toEqual({ ok: true, reused: true, held: ['MAIL_KEY'] });
  expect(first.holds()).toBe(true);
  await first.page.cancel();
  const before = first.requests().length;
  const leftover = [{ name: 'MAIL_KEY', made: 'quill' }];
  // The page is closed, so the next request ends the flow and never reaches the provider. Only the sign-out does.
  expect(await first.send({ do: 'fetch', step: 'key', url: base + '/domains', method: 'GET', save: {} })).toEqual({ ok: false, code: 'FLOW_ENDED', leftover });
  await first.done;
  expect(first.requests().slice(before)).toEqual(['POST /revoke']);
  expect(first.saved()).toEqual([]);
  expect(first.last()).toMatchObject({ terminal: true, held: [], leftover });
  expect(first.holds()).toBe(false);

  const second = await open('again', true);
  await second.signIn();
  await second.ready();
  expect(await second.send(create)).toEqual({ ok: true, status: 201, held: ['MAIL_KEY'], hidden: true });
  const saving = second.send(finish);
  const { id } = await second.question('save');
  // The agent asks again while the person decides. When the flow ends that command is hung up on, not left waiting.
  const again = second.send(finish).catch(() => 'hung up');
  await second.page.answer(id, false);
  expect(await saving).toEqual({ ok: false, code: 'DECLINED', saved: [], leftover: [{ name: 'MAIL_KEY', made: 'quill' }] });
  expect(await again).toBe('hung up');
  await second.done;
  expect(second.saved()).toEqual([]);
  expect(second.last()).toMatchObject({ status: FlowStatus.Declined, held: [], leftover: [{ name: 'MAIL_KEY', made: 'quill' }] });
  expect((await second.view()).connectorDetails.variables).toEqual([{ name: 'MAIL_KEY', field: 'Sending key', status: 'Not saved' },
    { name: 'MAIL_FROM', entered: 'typed', status: 'Not saved' }]);
}, 20_000);

test.skipIf(!keep)('only the person can clear a key that may exist, and a held key is never dropped', async () => {
  const f = await open('doubt', true, { signsOut: false });
  await f.signIn();
  await f.ready();
  const made = () => f.requests().filter(r => r === 'POST /keys').length;
  expect(await f.send({ ...create, save: { key: 'MAIL_KEY' } }))
    .toEqual({ ok: false, status: 201, code: 'SAVED_FIELD_MISSING', fields: ['id', 'token'] });
  expect(f.last()?.unconfirmed).toEqual([{ name: 'MAIL_KEY', made: 'quill' }]);
  expect((await f.send(create)).code).toBe('CREDENTIAL_UNCONFIRMED');
  expect((await f.send({ ...create, again: true, step: 'nope' })).code).toBe('UNKNOWN_STEP');
  const refused = f.send({ ...create, again: true });
  const asked = await f.question('choose');
  expect(JSON.stringify(asked)).toContain('quill');
  await f.page.answer(asked.id, { choice: 'kept' });
  expect((await refused).code).toBe('CREDENTIAL_UNCONFIRMED');
  expect(made()).toBe(1);
  const again = f.send({ ...create, again: true });
  await until(async () => { await f.page.poll(0); return ![undefined, asked.id].includes(f.page.openQuestion()?.id); });
  await f.page.answer(f.page.openQuestion().id, { choice: 'removed' });
  expect(await again).toEqual({ ok: true, status: 201, held: ['MAIL_KEY'], hidden: true });
  expect(await f.send({ ...create, again: true })).toEqual({ ok: true, reused: true, held: ['MAIL_KEY'] });
  expect(made()).toBe(2);
  const saving = f.send(finish);
  await f.page.answer((await f.question('save')).id, false);
  expect(await saving).toMatchObject({ code: 'DECLINED', signedOut: false });
  await f.done;
  expect(f.last()).toMatchObject({ terminal: true, signedOut: false });
}, 20_000);

test.skipIf(!keep)('a step whose last request failed is not ticked, and a failed save names the key that is left', async () => {
  const f = await open('failed', true, { saves: false });
  await f.signIn();
  await f.ready();
  const states = async () => (await f.view()).goals.map((g: { state: string }) => g.state);
  expect((await f.send({ do: 'fetch', step: 'sender', url: base + '/nothing', method: 'GET', save: {} })).ok).toBe(false);
  expect((await f.send(create)).ok).toBe(true);
  expect(await states()).toEqual(['ok', 'fail', 'working', 'pending']);
  const saving = f.send(finish);
  await f.page.answer((await f.question('save')).id, true);
  expect(await saving).toEqual({ ok: false, code: 'SYNC_FAILED', leftover: [{ name: 'MAIL_KEY', made: 'quill' }] });
  await f.done;
  expect(await states()).toEqual(['ok', 'fail', 'ok', 'fail']);
  expect(f.holds()).toBe(false);
}, 20_000);

test.skipIf(!keep)('a brief failure while the person decides on the save keeps the key and saves once', async () => {
  const f = await open('brief', true);
  await f.signIn();
  await f.ready();
  expect((await f.send(create)).status).toBe(201);
  const busy = () => new ConversationApiError('HTTP_503', 503);
  const offline = () => new CapyError('offline', ERROR_CODES.NETWORK_ERROR);
  // The update that shows the save step fails, and then its lease has lapsed.
  const post = spyOn(f.api, 'post').mockRejectedValueOnce(busy()).mockRejectedValueOnce(offline())
    .mockRejectedValueOnce(new ConversationApiError('CONVERSATION_LEASE_INVALID', 409));
  const saving = f.send(finish);
  const { id } = await f.question('save');
  expect(post.mock.calls.length).toBeGreaterThan(3);
  const read = spyOn(f.api, 'read').mockRejectedValueOnce(busy()).mockRejectedValueOnce(offline());
  const before = read.mock.calls.length;
  await until(() => read.mock.calls.length > before + 2);
  expect(f.holds()).toBe(true);
  await f.page.answer(id, true);
  expect(await saving).toEqual({ ok: true, saved: ['MAIL_KEY', 'MAIL_FROM'] });
  await f.done;
  expect(f.saved()).toHaveLength(1);
  expect(f.requests().filter(r => r === 'POST /keys')).toHaveLength(1);
  expect(f.last()).toMatchObject({ status: FlowStatus.Saved, terminal: true });
}, 20_000);

test.skipIf(!keep)('removing the flow in Keep ends it at the next command and names the key that is left', async () => {
  const f = await open('removed', true);
  await f.signIn();
  await f.ready();
  expect((await f.send(create)).ok).toBe(true);
  const before = f.requests().length;
  spyOn(f.api, 'lease').mockRejectedValue(new ConversationApiError('CONVERSATION_REMOVED', 410));
  expect(await f.send(create)).toEqual({ ok: false, code: 'CONVERSATION_REMOVED', leftover: [{ name: 'MAIL_KEY', made: 'quill' }] });
  await f.done;
  expect(f.requests().slice(before)).toEqual(['POST /revoke']);
  expect(f.last()).toMatchObject({ terminal: true, held: [] });
  expect(f.holds()).toBe(false);
}, 20_000);

test.skipIf(!keep)('refusing the sign-in ends the flow without contacting the provider', async () => {
  const f = await open('denied', true);
  await f.signIn('!denied');
  await f.done;
  expect(f.requests()).toEqual([]);
  expect(f.last()).toMatchObject({ terminal: true, code: 'SIGN_IN_NOT_COMPLETED' });
}, 20_000);

test.skipIf(!keep)('through the provider’s own program, the agent runs only listed commands and never sees a key or the sign-in', async () => {
  const signedIn = async (f: Awaited<ReturnType<typeof open>>) => {
    const wrong = await f.signIn('bad-1');
    await until(async () => { await f.page.poll(0); return ![undefined, wrong].includes(f.page.openQuestion()?.id); });
    expect((await f.view()).messages.find((m: { kind: string }) => m.kind === 'provider-auth')).toMatchObject({
      authorizationUrl: base + '/cli?s=1', tool: { again: true } });
    await f.signIn('good/1');
    await f.ready();
  };
  const exec = (step: string, args: readonly string[], more = {}) => ({ do: 'exec', step, tool: 'board', args, save: {}, ...more });
  const made = { save: { token: 'MAIL_KEY' }, made: 'quill' };

  const first = await open('tool', false, { text: toolText });
  await first.page.answer((await first.question('definition')).id, true);
  await signedIn(first);
  expect(await first.send(exec('sender', ['domains']))).toEqual({ ok: true, exit: 0, body: { data: [{ id: 'd1', name: 'quill.example' }] } });
  expect(await first.send(exec('sender', ['domains', '--all']))).toEqual({ ok: true, exit: 0, hidden: true });
  // The connector lists this command as safe to show, but its reply holds a new key.
  expect(await first.send(exec('sender', ['create', 'quill']))).toEqual({ ok: true, exit: 0, hidden: true });
  for (const [command, code] of [[exec('sender', ['enter']), 'COMMAND_NOT_ALLOWED'], [exec('sender', ['domains', 'delete']), 'COMMAND_NOT_ALLOWED'], [exec('sender', ['domains', '--to=x']), 'COMMAND_NOT_ALLOWED'],
    [{ ...exec('sender', ['domains']), tool: 'sh' }, 'TOOL_NOT_ALLOWED'], [{ ...create, step: 'sender' }, 'USE_FLOW_EXEC']] as const)
    expect((await first.send(command)).code).toBe(code);
  expect((await first.send(exec('key', ['create', 'quill'], { save: made.save }))).code).toBe('CREDENTIAL_NAME_REQUIRED');
  expect((await first.send(exec('key', ['keys'], { save: { 'keys.name:old.value': 'MAIL_KEY' }, made: 'old' }))).code).toBe('CREDENTIAL_NOT_NEW');
  // A key that already existed is read again when the agent asks for another one.
  const read = (name: string) => first.send(exec('key', ['keys'], { save: { ['keys.name:' + name + '.value']: 'MAIL_KEY' } }));
  expect(await read('old')).toEqual({ ok: true, exit: 0, hidden: true, held: ['MAIL_KEY'] });
  expect(await read('none')).toMatchObject({ ok: false, code: 'SAVED_FIELD_MISSING' });
  expect(await read('other')).toEqual({ ok: true, exit: 0, hidden: true, held: ['MAIL_KEY'] });
  // If the flow stopped here, its record must not name this key as one the flow made.
  expect(first.last()).toMatchObject({ terminal: false, held: [] });
  expect((await first.send({ ...finish, values: { ...finish.values, MAIL_KEY: 'mine' } })).code).toBe('SECRET_HAS_VALUE');
  const saving = first.send({ ...finish, code: 'capy flow exec other-value' });
  const asked = await first.question('save');
  expect((await first.view()).connectorDetails.variables[0]).toMatchObject({ name: 'MAIL_KEY', field: 'Sending key' });
  await first.page.answer(asked.id, true);
  // The program could not end the sign-in at the provider, so the agent has to say so.
  expect(await saving).toEqual({ ok: true, saved: ['MAIL_KEY', 'MAIL_FROM'], signedOut: false });
  await first.done;
  expect(first.saved()[0].map(v => [v.name, v.value])).toEqual([['MAIL_KEY', 'other-value'], ['MAIL_FROM', 'hello@quill.example']]);

  // A key that was only read is not left over, and the next flow starts without it.
  const second = await open('tool', true, { text: toolText });
  await signedIn(second);
  expect((await second.send(exec('key', ['keys'], { save: { 'keys.name:old.value': 'MAIL_KEY' } }))).ok).toBe(true);
  // Saying no must not list a key that already existed as one to delete.
  const refusing = second.send({ ...finish, code: 'capy flow exec old-value' });
  await second.page.answer((await second.question('save')).id, false);
  expect(await refusing).toMatchObject({ code: 'DECLINED', saved: [], leftover: [] });
  await second.done;
  expect(second.last()).toMatchObject({ terminal: true, held: [] });
  expect(second.last()).not.toHaveProperty('leftover');
  const third = await open('tool', true, { text: toolText });
  await signedIn(third);
  expect((await third.send(finish)).code).toBe('VALUES_INCOMPLETE');
  expect(await third.send(exec('key', ['create', 'wrong'], made))).toEqual({ ok: false, exit: 2, code: 'PROVIDER_REFUSED', hidden: true });
  const again = third.send(exec('key', ['create', 'quill'], { ...made, again: true }));
  await third.page.answer((await third.question('choose')).id, { choice: 'removed' });
  expect(await again).toEqual({ ok: true, exit: 0, hidden: true, held: ['MAIL_KEY'] });
  expect(await third.send(exec('key', ['keys'], { save: { 'keys.name:old.value': 'MAIL_KEY' } }))).toEqual({ ok: true, reused: true, held: ['MAIL_KEY'] });
  const declining = third.send(finish);
  await third.page.answer((await third.question('save')).id, false);
  expect(await declining).toMatchObject({ code: 'DECLINED', saved: [], leftover: [{ name: 'MAIL_KEY', made: 'quill' }] });
  await third.done;

  const seen = JSON.stringify([first, second, third].map(f => [f.records(), f.page.state.turns, f.page.state.output]));
  for (const secret of [signInToken, newKey, 'old-value', 'other-value', 'good/1']) expect(seen).not.toContain(secret);
  for (const f of [first, second, third]) for (const left of ['home', 'work']) expect(existsSync(join(f.socket + '-tool', left))).toBe(false);
}, 60_000);

test.skipIf(!keep)('with a program’s sign-in, Capy sends only the listed requests and the key it makes stays hidden', async () => {
  const text = JSON.stringify({ ...JSON.parse(toolText), api: { token: { file: 'token' }, headers: { Authorization: 'Bearer {token}' },
    requests: [{ method: 'POST', url: base + '/keys', creates: false }, { method: 'POST', url: base + '/keys', creates: true }, { method: 'POST', url: base + '/revoke', creates: false }] } });
  const f = await open('tool-api', false, { text });
  const review = await f.question('definition');
  expect((await f.view()).messages.find((m: { definition?: unknown }) => m.definition).definition.facts)
    .toContainEqual({ label: 'Agent can send', value: 'POST ' + base + '/keys, POST ' + base + '/keys, POST ' + base + '/revoke' });
  await f.page.answer(review.id, true);
  await f.signIn('good/1');
  await f.ready();
  expect(await f.send({ do: 'exec', step: 'sender', tool: 'board', args: ['domains'], save: {} })).toMatchObject({ ok: true, body: { data: [{ id: 'd1' }] } });
  for (const [change, code] of [[{ url: base + '/domains' }, 'REQUEST_NOT_ALLOWED'], [{ method: 'DELETE' }, 'REQUEST_NOT_ALLOWED'], [{ url: base + '/keys?x=1' }, 'REQUEST_NOT_ALLOWED'],
    [{ url: 'https://elsewhere.example/keys' }, 'ADDRESS_NOT_ALLOWED'], [{ made: undefined }, 'CREDENTIAL_NAME_REQUIRED'],
    [{ made: undefined, save: {} }, 'CREDENTIAL_NAME_REQUIRED'], [{ url: base + '/revoke' }, 'CREDENTIAL_NOT_NEW']] as const)
    expect((await f.send({ ...create, ...change })).code).toBe(code);
  expect(f.requests()).toEqual([]);
  expect(await f.send(create)).toEqual({ ok: true, status: 201, hidden: true, held: ['MAIL_KEY'] });
  expect(await f.send(create)).toEqual({ ok: true, reused: true, held: ['MAIL_KEY'] });
  expect(f.requests()).toEqual(['POST /keys']);
  const declining = f.send(finish);
  await f.page.answer((await f.question('save')).id, false);
  expect(await declining).toMatchObject({ code: 'DECLINED', saved: [], leftover: [{ name: 'MAIL_KEY', made: 'quill' }] });
  await f.done;
  const seen = JSON.stringify([f.records(), f.page.state.turns, f.page.state.output]);
  for (const secret of [signInToken, newKey, 'good/1']) expect(seen).not.toContain(secret);
}, 30_000);

test.skipIf(!keep)('a refusal shows on its step until something works, and the person can switch account in the same flow', async () => {
  const f = await open('account', true);
  await f.signIn();
  await f.ready();
  const step = async () => (await f.view()).goals[1];
  const look = (path: string) => f.send({ do: 'fetch', step: 'sender', url: base + path, method: 'GET', save: {} });
  // A refusal that is not about the account asks nothing, and goes away once a request works.
  expect(await look('/nothing')).toEqual({ ok: false, status: 422, code: 'PROVIDER_REFUSED', hidden: true });
  const refused = await step();
  expect(refused.state).toBe('working');
  expect((await look('/elsewhere')).code).toBe('PROVIDER_REFUSED');
  expect((await look('/domains')).ok).toBe(true);
  expect((await step()).detail).not.toBe(refused.detail);

  // Not allowed: Capy asks, and the person signs in again without starting over.
  const asking = look('/forbidden');
  const asked = await f.question('choose');
  expect(asked.elicitation.fields[0].options.map((o: { value: string }) => o.value)).toEqual(['change', 'keep']);
  const before = f.last()?.revision ?? 0;
  await f.page.answer(asked.id, { choice: 'change' });
  await f.signIn('code2');
  expect(await asking).toEqual({ ok: false, code: 'ACCOUNT_CHANGED' });
  expect(f.last()?.revision).toBeGreaterThan(before);
  // An agent that stopped waiting for its reply learns of it here.
  expect(f.last()).toMatchObject({ switched: 1, status: FlowStatus.Ready });
  expect(f.requests().slice(-3)).toEqual(['GET /forbidden', 'POST /token', 'POST /revoke']);
  expect((await step()).detail).not.toBe(refused.detail);

  // Staying is asked once. The refusal then only shows on the step.
  const staying = look('/forbidden');
  await until(async () => { await f.page.poll(0); return ![undefined, asked.id].includes(f.page.openQuestion()?.id); });
  await f.page.answer(f.page.openQuestion().id, { choice: 'keep' });
  expect(await staying).toEqual({ ok: false, status: 403, code: 'PROVIDER_REFUSED', hidden: true });
  expect((await look('/forbidden')).code).toBe('PROVIDER_REFUSED');
  expect((await step()).detail).toBe(refused.detail);
  // The agent can still ask when it finds the account lacks what the app uses.
  const again = f.send({ do: 'sign-in', step: 'sender' });
  await until(async () => { await f.page.poll(0); return f.page.openQuestion()?.goal === 'choose'; });
  await f.page.answer(f.page.openQuestion().id, { choice: 'keep' });
  expect(await again).toEqual({ ok: true, changed: false });

  // The key belongs to this account, so from here on nobody is asked to leave it.
  expect((await f.send(create)).ok).toBe(true);
  expect(await f.send({ do: 'sign-in', step: 'key' })).toEqual({ ok: false, code: 'ACCOUNT_IN_USE' });
  const saving = f.send(finish);
  await f.page.answer((await f.question('save')).id, true);
  expect(await saving).toEqual({ ok: true, saved: ['MAIL_KEY', 'MAIL_FROM'] });
  await f.done;
  expect(JSON.stringify([f.records(), f.page.state.turns])).not.toContain(signInToken);
}, 30_000);

test.skipIf(!keep)('switching account through the provider’s program drops what was read from the first one, and a failed switch keeps it', async () => {
  const f = await open('account-tool', true, { text: toolText });
  await f.signIn('good/1');
  await f.ready();
  const read = () => f.send({ do: 'exec', step: 'key', tool: 'board', args: ['keys'], save: { 'keys.name:old.value': 'MAIL_KEY' } });
  expect((await read()).held).toEqual(['MAIL_KEY']);
  const change = async (codes: readonly string[]) => {
    const switching = f.send({ do: 'sign-in', step: 'key' });
    await f.page.answer((await f.question('choose')).id, { choice: 'change' });
    for (const code of codes) {
      const id = await f.signIn(code);
      await until(async () => { await f.page.poll(0); return f.page.openQuestion()?.id !== id; });
    }
    return switching;
  };
  expect(await change(['bad-1', 'bad-2', 'bad-3'])).toEqual({ ok: false, code: 'ACCOUNT_NOT_CHANGED' });
  expect((await f.send({ ...finish, values: { ...finish.values, MAIL_KEY: 'mine' } })).code).toBe('SECRET_HAS_VALUE');
  expect(await change(['good/1'])).toEqual({ ok: true, changed: true });
  expect((await f.send({ ...finish, step: 'key' })).code).toBe('VALUES_INCOMPLETE');
  expect((await read()).ok).toBe(true);
  const saving = f.send(finish);
  await f.page.answer((await f.question('save')).id, true);
  // This program can only forget its sign-in, so both accounts still list it.
  expect(await saving).toMatchObject({ ok: true, signedOut: false });
  await f.done;
  for (const left of ['home', 'work']) expect(existsSync(join(f.socket + '-tool', left))).toBe(false);
}, 60_000);

test.skipIf(!keep)('a key already made keeps the flow on its account, even when a later request is not allowed', async () => {
  const f = await open('account-made', true);
  await f.signIn();
  await f.ready();
  expect((await f.send(create)).ok).toBe(true);
  expect(await f.send({ do: 'fetch', step: 'key', url: base + '/forbidden', method: 'GET', save: {} })).toEqual({ ok: false, status: 403, code: 'PROVIDER_REFUSED', hidden: true });
  await f.page.cancel();
  expect(await f.send(create)).toMatchObject({ code: 'FLOW_ENDED', leftover: [{ name: 'MAIL_KEY', made: 'quill' }] });
  await f.done;
}, 20_000);

test.skipIf(!keep)('a key in doubt is settled before the account changes, and the new sign-in is the one used', async () => {
  const f = await open('account-doubt', true, { text: toolText });
  await f.signIn('good/1');
  await f.ready();
  const make = (name: string) => f.send({ do: 'exec', step: 'key', tool: 'board', args: ['create', name], save: { token: 'MAIL_KEY' }, made: 'quill' });
  expect((await make('wrong')).code).toBe('PROVIDER_REFUSED');
  const change = async (settled: string) => {
    const switching = f.send({ do: 'sign-in', step: 'key' });
    const { id } = await f.question('choose');
    await f.page.answer(id, { choice: 'change' });
    await until(async () => { await f.page.poll(0); return ![undefined, id].includes(f.page.openQuestion()?.id); });
    const doubt = f.page.openQuestion();
    expect(JSON.stringify(doubt)).toContain('quill');
    await f.page.answer(doubt.id, { choice: settled });
    if (settled === 'removed') await f.signIn('good/1');
    return switching;
  };
  expect(await change('kept')).toEqual({ ok: false, code: 'CREDENTIAL_UNCONFIRMED' });
  expect(f.last()?.unconfirmed).toEqual([{ name: 'MAIL_KEY', made: 'quill' }]);
  expect(await change('removed')).toEqual({ ok: true, changed: true });
  expect(f.last()).not.toHaveProperty('unconfirmed');
  expect(await make('quill')).toEqual({ ok: true, exit: 0, hidden: true, held: ['MAIL_KEY'] });
  await f.page.cancel();
  await f.send(finish);
  await f.done;
}, 60_000);

test('a request that may have worked is never repeated by itself', () => {
  const held = heldValue({ owner, organization }, flowFolder(), 'MAIL_KEY');
  expect(held.read()).toBeNull();
  expect(held.unconfirmed()).toBeNull();
  held.request('quill');
  expect(held.unconfirmed()).toBe('quill');
  expect(() => held.read()).toThrow('CREDENTIAL_UNCONFIRMED');
  expect(() => held.request('quill')).toThrow();
  held.hold({ value: newKey, created: true, made: 'quill', source: 'token' });
  expect(held.unconfirmed()).toBeNull();
  expect(held.read()).toEqual({ value: newKey, created: true, made: 'quill', source: 'token' });
  held.forget();
  expect(held.read()).toBeNull();
});

const onePlan = (connector: unknown) => readPlan({ version: 2, action: 'add', connector, save: [{ name: 'MAIL_KEY', from: null }],
  steps: [{ id: 'connect', title: 'Connect to Example Mail' }, { id: 'finish', title: 'Save to Quill' }] });
const typed = 'typed-' + randomBytes(12).toString('hex');
const place = { project_id: project, branch: 'development', name: 'OTHER_KEY', value_hash: 'a'.repeat(64) };
const finishOne = { ...finish, values: {}, endings: {} };

const site = 'https://example.com/keys';
const byHand = readPlan({ ...plan, find: { MAIL_KEY: { page: site, line: 'Open API keys' } } });

test.skipIf(!keep)('a person can set everything manually before approving the connector, and nothing reaches the provider or the agent', async () => {
  const f = await open('manual-first', false, { plan: byHand });
  const review = await f.question('definition');
  expect(review.manual).toBe(true);
  expect(JSON.stringify(f.page.state.turns)).not.toContain(site);
  await f.page.setManually(review.id);
  const form = await f.question('enter');
  expect(form.elicitation.fields).toMatchObject([{ name: 'MAIL_KEY', find: { url: site, line: 'Open API keys' } }]);
  expect(form.manual).toBeUndefined();
  f.readPick.mockRejectedValueOnce(new FlowRuntimeError('SECRET_VALUE_MOVED'));
  await f.page.answerSecret(form.id, {}, { MAIL_KEY: place }, {}, { MAIL_KEY: { how: 'existing' } });
  const again = await nextRow(f, form.id);
  expect(again).toMatchObject({ pickProblem: 'SECRET_VALUE_MOVED' });
  await f.page.answerSecret(again.id, {}, { MAIL_KEY: place }, {}, { MAIL_KEY: { how: 'existing' } });
  const sender = await nextRow(f, again.id);
  expect(sender.elicitation.fields).toMatchObject([{ name: 'MAIL_FROM' }]);
  await f.page.answerSecret(sender.id, { MAIL_FROM: typed }, {}, {}, { MAIL_FROM: { how: 'typed' } });
  await f.ready();
  expect(f.last()).toMatchObject({ manual: true, entered: ['MAIL_KEY', 'MAIL_FROM'], held: [] });
  expect((await f.send({ ...create, step: 'finish' })).code).toBe('NO_PROVIDER_SIGN_IN');
  expect((await f.send(finish)).code).toBe('SECRET_HAS_VALUE');
  const reply = f.send({ ...finish, values: {}, endings: {} });
  await f.page.answer((await f.question('save')).id, true);
  expect(await reply).toEqual({ ok: true, saved: ['MAIL_KEY', 'MAIL_FROM'] });
  await f.done;
  expect(f.saved()).toMatchObject([[{ value: pickedValue, credential: { entered: 'existing' } }, { value: typed, credential: { entered: 'typed' } }]]);
  expect(f.last()?.steps?.map(s => s.status)).toEqual(['skipped', 'skipped', 'skipped', 'succeeded']);
  expect(f.requests()).toEqual([]);
  [pickedValue, typed].forEach(value => expect(JSON.stringify([f.records(), f.page.state.turns])).not.toContain(value));
}, 20_000);

test.skipIf(!keep)('setting manually at the sign-in works, and closing the page there ends the flow', async () => {
  const f = await open('manual-sign-in', true, { plan: onePlan({ id: 'examplemail', version: 1 }) });
  await f.page.setManually((await f.question('sign-in')).id);
  await f.question('enter');
  await f.page.cancel();
  await f.done;
  expect(f.last()).toMatchObject({ status: FlowStatus.Declined, terminal: true, code: 'FLOW_ENDED' });
  expect(f.requests()).toEqual([]);
}, 20_000);

test.skipIf(!keep)('setting manually at a tool’s sign-in stops the tool, takes its files away and goes on to the save', async () => {
  const f = await open('manual-tool', true, { plan: onePlan({ id: 'examplemail', version: 1 }), text: toolText });
  const asked = await f.question('sign-in');
  expect(asked.manual).toBe(true);
  await f.page.setManually(asked.id);
  await f.page.answerSecret((await f.question('enter')).id, { MAIL_KEY: typed }, {}, {}, { MAIL_KEY: { how: 'typed' } });
  await f.ready();
  for (const left of ['home', 'work']) expect(existsSync(join(f.socket + '-tool', left))).toBe(false);
  expect((await f.send({ do: 'exec', step: 'finish', tool: 'board', args: ['domains'], save: {} })).code).toBe('NO_PROVIDER_SIGN_IN');
  const reply = f.send(finishOne);
  await f.page.answer((await f.question('save')).id, true);
  expect(await reply).toEqual({ ok: true, saved: ['MAIL_KEY'] });
  await f.done;
}, 20_000);

test.skipIf(!keep)('setting manually at a question keeps the key already made, asks only for the rest, and gives a repeated question the same reply', async () => {
  const f = await open('manual-later', true);
  await f.signIn();
  await f.ready();
  expect((await f.send({ ...create, step: 'sender' })).ok).toBe(true);
  const question = { do: 'ask', step: 'sender', question: 'Which domain?', options: [{ value: 'd1', label: 'quill.example' }] };
  const asking = f.send(question);
  await f.page.setManually((await f.question('choose')).id);
  const form = await f.question('enter');
  expect(form.elicitation.fields).toMatchObject([{ name: 'MAIL_FROM' }]);
  await f.page.answerSecret(form.id, { MAIL_FROM: typed }, {}, {}, { MAIL_FROM: { how: 'typed' } });
  const reply = { ok: true, manual: true, entered: ['MAIL_FROM'] };
  expect(await asking).toEqual(reply);
  expect(await f.send(question)).toEqual(reply);
  expect((await f.send(create)).code).toBe('STEP_ALREADY_PASSED');
  const saving = f.send({ ...finish, values: {}, endings: {} });
  await f.page.answer((await f.question('save')).id, true);
  expect(await saving).toEqual({ ok: true, saved: ['MAIL_KEY', 'MAIL_FROM'] });
  await f.done;
  expect(f.saved()[0].map(v => v.value)).toEqual([newKey, typed]);
  expect(f.last()?.steps?.map(s => s.status)).toEqual(['succeeded', 'skipped', 'skipped', 'succeeded']);
  expect(f.requests().at(-1)).toBe('POST /revoke');
}, 20_000);

test.skipIf(!keep)('Enter Values Manually is not offered while a key may exist that Capy never received', async () => {
  const f = await open('manual-doubt', true);
  await f.signIn();
  await f.ready();
  expect((await f.send({ ...create, step: 'sender', save: { key: 'MAIL_KEY' } })).code).toBe('SAVED_FIELD_MISSING');
  const asking = f.send({ do: 'ask', step: 'sender', question: 'Which domain?', options: [{ value: 'd1', label: 'quill.example' }] });
  const asked = await f.question('choose');
  expect(asked.manual).toBeUndefined();
  await expect(f.page.setManually(asked.id)).rejects.toThrow();
  await f.page.answer(asked.id, { choice: 'd1' });
  expect(await asking).toEqual({ ok: true, answer: 'd1' });
  await f.page.cancel();
  expect((await f.send(create)).code).toBe('FLOW_ENDED');
  await f.done;
}, 20_000);

test.skipIf(!keep)('a flow without a provider asks for the value when the agent says so, and no leaves nothing behind', async () => {
  const f = await open('no-provider', false, { plan: onePlan(null), provider: false });
  await f.ready();
  const enter = { do: 'enter', step: 'connect', variable: 'MAIL_KEY', service: 'examplemail', page: 'https://example.com/keys', line: 'Open API keys' };
  expect((await f.send({ ...enter, variable: 'OTHER' })).code).toBe('VARIABLE_NOT_IN_PLAN');
  expect((await f.send({ ...enter, page: 'http://example.com' })).code).toBe('INVALID_FLOW_COMMAND');
  const entered = f.send(enter);
  const form = await f.question('enter');
  expect(form.elicitation.fields).toMatchObject([{ service: 'examplemail', find: { url: enter.page, line: enter.line } }]);
  f.readPick.mockRejectedValueOnce(new FlowRuntimeError('VALUE_UNAVAILABLE'));
  await f.page.answerSecret(form.id, {}, { MAIL_KEY: place }, {}, { MAIL_KEY: { how: 'existing' } });
  const again = await f.question('enter');
  expect(again).toMatchObject({ pickProblem: 'VALUE_UNAVAILABLE' });
  // An agent in the person's own browser fills the form in the same way.
  await f.page.answerSecret(again.id, { MAIL_KEY: typed }, {}, {}, { MAIL_KEY: { how: 'agent' } });
  expect(await entered).toEqual({ ok: true, entered: ['MAIL_KEY'] });
  expect(await f.send(enter)).toEqual({ ok: true, entered: ['MAIL_KEY'] });
  const reply = f.send(finishOne);
  const { id } = await f.question('save');
  expect((await f.view()).connectorDetails.service).toBeUndefined();
  await f.page.answer(id, false);
  const answer = await reply;
  expect(answer).toMatchObject({ ok: false, code: 'DECLINED' });
  await f.done;
  expect(answer.leftover ?? []).toEqual([]);
  expect(f.saved()).toEqual([]);
  expect(f.holds()).toBe(false);
  expect(JSON.stringify([f.records(), answer])).not.toContain(typed);
});

test.skipIf(!keep)('without a provider, a first step nobody acted on is not ticked', async () => {
  const steps = [{ id: 'look', title: 'Look' }, { id: 'enter', title: 'Enter' }, { id: 'finish', title: 'Save' }];
  const f = await open('not-ticked', true, { plan: readPlan({ version: 2, action: 'add', connector: null, save: [{ name: 'MAIL_KEY', from: null }], steps }), provider: false });
  await f.ready();
  const entered = f.send({ do: 'enter', step: 'enter', variable: 'MAIL_KEY' });
  await f.page.answerSecret((await f.question('enter')).id, { MAIL_KEY: typed }, {}, {}, { MAIL_KEY: { how: 'typed' } });
  expect(await entered).toMatchObject({ ok: true });
  expect(f.last()?.steps?.map(s => s.status)).toEqual(['skipped', 'started', 'pending']);
  const reply = f.send(finishOne);
  await f.page.answer((await f.question('save')).id, true);
  expect(await reply).toMatchObject({ ok: true });
  await f.done;
});

test.skipIf(!keep)('running out of time is a failure, not the person saying no, and names the key that still exists', async () => {
  const f = await open('late', true);
  await f.signIn();
  await f.ready();
  expect((await f.send(create)).status).toBe(201);
  const read = f.api.read.bind(f.api);
  spyOn(f.api, 'read').mockImplementation(async (...args: Parameters<typeof read>) => ({ ...(await read(...args)), records: [], state: 'expired' }));
  expect(await f.send(create)).toMatchObject({ ok: false, code: 'FLOW_EXPIRED', leftover: [{ name: 'MAIL_KEY', made: 'quill' }] });
  await f.done;
  expect(f.last()).toMatchObject({ status: FlowStatus.Failed, code: 'FLOW_EXPIRED', terminal: true });
}, 30_000);

// What Capy holds each time the save looks, from made-up values. The upload is refused when the next look differs.
const held = (values: Readonly<Record<string, string>>): Snapshot => ({ keep: undefined,
  entries: Object.fromEntries(Object.entries(values).map(([name, value]) => [name, { line: '', plaintext: value, hash: hashValue(value) }])) });
const stale = () => new CapyError('stale', ERROR_CODES.SECRETS_STALE_BASE);
const hashes = (values: Readonly<Record<string, string>>) => Object.fromEntries(Object.entries(values).map(([name, value]) => [name, hashValue(value)]));
const capy = (looks: readonly Readonly<Record<string, string>>[], began: Readonly<Record<string, string>> = {}, action: 'add' | 'edit' = 'add', folder = began) => {
  const read = mock(async (): Promise<Now> => ({ seen: held(looks[Math.min(read.mock.calls.length, looks.length) - 1]), folder: hashes(folder) }));
  const write = mock(async (_: readonly Readonly<{ name: string; value: string }>[], __: Now) => {
    if (read.mock.calls.length < looks.length) throw stale();
  });
  return { read, write, written: () => write.mock.calls.at(-1)?.[0].map(({ name, value }) => [name, value]) ?? [],
    settles: (values: readonly Saved[], choose: Choose) => settle({ action, values, read, write, choose,
      began: hashes(began) }) };
};
const toTheConflict = async (name: string, server: ReturnType<typeof capy>) => {
  const f = await open(name, true, { settles: server.settles });
  await f.signIn();
  await f.ready();
  expect((await f.send(create)).ok).toBe(true);
  const saving = f.send(finish);
  await f.page.answer((await f.question('save')).id, true);
  return { f, saving, first: await f.question('sync') };
};
const nextRow = async (f: Awaited<ReturnType<typeof open>>, last: string) => {
  await until(async () => { await f.page.poll(0); return ![undefined, last].includes(f.page.openQuestion()?.id); });
  return f.page.openQuestion();
};

test.skipIf(!keep)('a value someone else saved is only replaced when the person says so, and a key they pass over is named', async () => {
  const server = capy([{ MAIL_KEY: 'their-key', MAIL_FROM: 'their@quill.example', OTHER: 'x' }]);
  const { f, saving, first } = await toTheConflict('conflict', server);
  expect(server.write).not.toHaveBeenCalled();
  expect(first.conflict).toMatchObject({ index: 0, projectName: 'Quill', branch: 'conflict', rows: [
    { variable: 'MAIL_KEY', pinned: null, choices: ['local', 'remote'] }, { variable: 'MAIL_FROM', pinned: null, choices: ['local', 'remote'] }] });
  const shown = (await f.view()).messages.at(-1);
  expect(shown.control).toMatchObject({ kind: 'sync-conflict-resolver', cancellable: true });
  await f.page.answer(first.id, { resolution: 'remote' });
  await f.page.answer((await nextRow(f, first.id)).id, { resolution: 'local' });
  const reply = await saving;
  await f.done;
  expect(reply).toEqual({ ok: true, saved: ['MAIL_FROM'], leftover: [{ name: 'MAIL_KEY', made: 'quill' }] });
  expect(server.written()).toEqual([['MAIL_FROM', 'hello@quill.example']]);
  expect(f.last()).toMatchObject({ status: FlowStatus.Saved, saved: ['MAIL_FROM'], leftover: [{ name: 'MAIL_KEY', made: 'quill' }] });
  expect((await f.view()).connectorDetails.variables.map((v: { status: string }) => v.status)).toEqual(['Unchanged', 'Saved']);
  expect(f.holds()).toBe(false);
  // Keep and the agent only ever get four characters of a hash.
  const seen = JSON.stringify([f.page.state.turns, f.records(), reply]);
  [newKey, 'their-key', 'their@quill.example', hashValue(newKey), hashValue('their-key')].forEach(value => expect(seen).not.toContain(value));
}, 20_000);

test.skipIf(!keep)('going back from a conflict returns to the save card with every value, and saving asks again', async () => {
  const server = capy([{ MAIL_KEY: 'their-key' }]);
  const f = await open('conflict-back', true, { settles: server.settles });
  await f.signIn();
  await f.ready();
  expect((await f.send(create)).ok).toBe(true);
  const saving = f.send(finish);
  const one = await f.question('save');
  await f.page.answer(one.id, true, { MAIL_FROM: 'team@quill.example' });
  const conflict = await f.question('sync');
  await expect(f.page.answer(conflict.id, { resolution: 'cancel' })).rejects.toThrow();
  await f.page.answer(conflict.id, { resolution: 'back' });
  const two = await f.question('save');
  expect(two.id).not.toBe(one.id);
  // What the person typed the first time is still there.
  expect(two.saving.values).toMatchObject([{ name: 'MAIL_KEY', type: 'secret' }, { name: 'MAIL_FROM', value: 'team@quill.example' }]);
  expect(server.write).not.toHaveBeenCalled();
  expect(f.holds()).toBe(true);
  expect(f.last()).toMatchObject({ terminal: false, held: ['MAIL_KEY'] });
  await f.page.answer(two.id, true);
  await f.page.answer((await f.question('sync')).id, { resolution: 'local' });
  expect(await saving).toEqual({ ok: true, saved: ['MAIL_KEY', 'MAIL_FROM'], changed: ['MAIL_FROM'] });
  await f.done;
  expect(server.written()).toEqual([['MAIL_KEY', newKey], ['MAIL_FROM', 'team@quill.example']]);
  expect(f.requests().filter(r => r === 'POST /keys')).toHaveLength(1);
}, 20_000);

test.skipIf(!keep)('a value changed back to the suggestion after a conflict is not reported as changed', async () => {
  const server = capy([{ MAIL_FROM: 'their@quill.example' }]);
  const f = await open('conflict-undo', true, { settles: server.settles });
  await f.signIn();
  await f.ready();
  expect((await f.send(create)).ok).toBe(true);
  const saving = f.send(finish);
  await f.page.answer((await f.question('save')).id, true, { MAIL_FROM: 'team@quill.example' });
  await f.page.answer((await f.question('sync')).id, { resolution: 'back' });
  await f.page.answer((await f.question('save')).id, true, { MAIL_FROM: 'hello@quill.example' });
  await f.page.answer((await f.question('sync')).id, { resolution: 'local' });
  expect(await saving).toEqual({ ok: true, saved: ['MAIL_KEY', 'MAIL_FROM'] });
  await f.done;
  expect(server.written()).toContainEqual(['MAIL_FROM', 'hello@quill.example']);
}, 20_000);

test.skipIf(!keep)('Cancel on the save card after going back ends the flow, saves nothing and names the key that is left', async () => {
  const server = capy([{ MAIL_KEY: 'their-key' }]);
  const { f, saving, first } = await toTheConflict('conflict-cancel', server);
  await f.page.answer(first.id, { resolution: 'back' });
  await f.page.answer((await f.question('save')).id, false);
  expect(await saving).toEqual({ ok: false, code: 'DECLINED', saved: [], leftover: [{ name: 'MAIL_KEY', made: 'quill' }] });
  await f.done;
  expect(server.write).not.toHaveBeenCalled();
  expect(f.last()).toMatchObject({ status: FlowStatus.Declined, terminal: true, held: [] });
  expect(f.holds()).toBe(false);
}, 20_000);

describe('the save compares with what Capy holds', () => {
  const values = [{ name: 'A', value: 'new' }, { name: 'B', value: 'b' }];
  const run = (server: ReturnType<typeof capy>, choose: Choose = async () => { throw Error('asked'); }) => server.settles(values, choose);
  const pick = (version: string) => mock<Choose>(async rows => Object.fromEntries(rows.map(({ name }) => [name, version as never])));
  const code = (work: Promise<unknown>) => work.then(() => 'saved', (error: { code: string }) => error.code);

  test('nobody is asked when nothing they could lose is there', async () => {
    expect(await run(capy([{}]))).toEqual(['A', 'B']);
    expect(await run(capy([{ A: 'new', B: 'b' }]))).toEqual(['A', 'B']);
    expect(await run(capy([{ A: 'old', B: 'b' }], { A: 'old', B: 'b' }, 'edit'))).toEqual(['A', 'B']);
  });
  test('an edit asks about what changed since the flow began, and never brings back what was deleted', async () => {
    const theirs = pick('remote');
    const server = capy([{ A: 'theirs', B: 'b' }], { A: 'old', B: 'b' }, 'edit');
    expect(await run(server, theirs)).toEqual(['B']);
    expect(theirs.mock.calls[0][0]).toEqual([{ name: 'A', pinned: hashValue('old'), local: hashValue('new'), remote: hashValue('theirs') }]);
    const gone = capy([{ B: 'b' }], { A: 'old', B: 'b' }, 'edit');
    expect(await code(run(gone))).toBe('VARIABLE_MISSING');
    expect(gone.write).not.toHaveBeenCalled();
  });
  test('an edit made in the folder is never replaced: the save stops before it asks or writes', async () => {
    const was = { A: 'old', B: 'b' };
    for (const [server, folder] of [[was, { A: 'hand', B: 'b' }], [{ A: 'theirs', B: 'b' }, { A: 'hand', B: 'b' }], [was, { B: 'b' }]] as const) {
      const edit = capy([server], was, 'edit', folder);
      expect(await code(run(edit))).toBe('SECRETS_CONFLICT');
      expect(edit.write).not.toHaveBeenCalled();
    }
    expect(await code(run(capy([{}], {}, 'add', { A: 'hand' })))).toBe('SECRETS_CONFLICT');
    // The folder already holds what is saved, or what Capy has.
    expect(await run(capy([was], was, 'edit', { A: 'new', B: 'b' }))).toEqual(['A', 'B']);
    expect(await run(capy([{ A: 'theirs', B: 'b' }], was, 'edit', { A: 'theirs', B: 'b' }), pick('remote'))).toEqual(['B']);
  });
  test('a change while saving is looked at again, and asks again only about a version the person has not seen', async () => {
    const unrelated = capy([{}, { OTHER: 'x' }]);
    expect(await run(unrelated)).toEqual(['A', 'B']);
    expect(unrelated.write).toHaveBeenCalledTimes(2);
    const ours = pick('local');
    expect(await run(capy([{ A: 'theirs' }, { A: 'theirs', OTHER: 'x' }]), ours)).toEqual(['A', 'B']);
    expect(ours).toHaveBeenCalledTimes(1);
    const again = pick('local');
    expect(await run(capy([{ A: 'theirs' }, { A: 'newer' }]), again)).toEqual(['A', 'B']);
    expect(again.mock.calls.map(([rows]) => rows[0].remote)).toEqual([hashValue('theirs'), hashValue('newer')]);
  });
  test('it stops when Capy keeps changing, and never repeats a save that may have worked', async () => {
    expect(await code(run(capy([{}, { X: '1' }, { X: '2' }])))).toBe('SECRETS_STALE_BASE');
    const server = capy([{}]);
    server.write.mockRejectedValue(new CapyError('lost', ERROR_CODES.NETWORK_ERROR));
    expect(await code(run(server))).toBe('NETWORK_ERROR');
    expect(server.write).toHaveBeenCalledTimes(1);
  });
  test('the folder gives way only for the variables of this flow', async () => {
    const row = { name: 'A', project: 'Quill', branch: 'development', type: 'changed' as const, pinned: 'a', local: 'a', remote: 'b' };
    const refusal = (more: object): FolderSync => ({ ok: false, code: 'SECRETS_CONFLICT', message: '', conflict: { conflicts: [{ ...row, ...more }], conflict_id: 'c_1' } as never });
    const sync = mock(async (more?: GateOptions): Promise<FolderSync> => more ? { ok: true } : refusal({}));
    await syncAround(['A'], sync);
    expect(sync.mock.calls.at(-1)?.[0]).toEqual({ conflictFlags: { resolve: ['A=remote'], conflict: 'c_1' } });
    for (const other of [{ name: 'OTHER' }, { local: null }, { remote: null }, { local: 'hand' }, { pinned: null }, { pinned: undefined }]) {
      const refused = mock(async (_?: GateOptions) => refusal(other));
      expect(await code(syncAround(['A'], refused))).toBe('SECRETS_CONFLICT');
      expect(refused).toHaveBeenCalledTimes(1);
    }
  });
});

const mailKey = { service: 'examplemail', label: 'Mail sandbox', environment: KeyEnvironment.Sandbox };
const keyText = JSON.stringify({ connector: 3, id: 'examplemail', service: 'examplemail', label: 'Example Mail', version: 1, auth: 'org_key', key: { from: 'Restricted key', environments: ['live', 'sandbox'], projectCopy: true } });
/** As runFlow reads one: with the connector that allows it. */
const reading = (keys: ReturnType<typeof keyStore>): Session['readKey'] => async (service, label) => {
  const { saved, ...found } = await keys.read(service, label);
  return { ...found, card: { artifact: keyText, hash: sha256(keyText), saved } };
};
const keyStore = () => {
  const entries = new Map<string, string>();
  return savedKeys(async () => ({ userId: owner, listNames: () => [...entries.keys()].map(name => ({ name })), get: name => entries.get(name) ?? null,
    set: async (name, value) => { entries.set(name, value); } }));
};

test.skipIf(!keep)('a key pasted once is copied into a project by a later flow, and no reply, record or page holds it', async () => {
  const keys = keyStore();
  const setup = await open('key-setup', false, { plan: { ...onePlan(null), savedKey: mailKey }, provider: false,
    card: { artifact: keyText, hash: sha256(keyText), saved: null }, savesKey: async value => ({ keySaved: await keys.save(mailKey, value, 'add') }) });
  await setup.ready();
  expect((await setup.send({ do: 'copy', step: 'connect', variable: 'MAIL_KEY', service: 'examplemail', label: 'Mail sandbox' })).code).toBe('SAVED_KEY_NOT_ALLOWED');
  expect((await setup.send({ ...finishOne, values: { MAIL_KEY: 'from the agent' } })).code).toBe('SAVED_KEY_NOT_ALLOWED');
  const pasting = { do: 'enter', step: 'connect', variable: 'MAIL_KEY', service: 'examplemail', page: 'https://example.com/keys' };
  expect((await setup.send(pasting)).code).toBe('PAGE_NAME_REQUIRED');
  expect((await setup.view()).connectorDetails).toMatchObject({ service: 'examplemail', keyCard: { key: mailKey, held: false, saved: null } });
  const entering = setup.send({ ...pasting, pageName: 'Mail keys page' });
  await setup.page.answerSecret((await setup.question('enter')).id, { MAIL_KEY: typed }, {}, {}, { MAIL_KEY: { how: 'typed' } });
  expect(await entering).toEqual({ ok: true, entered: ['MAIL_KEY'] });
  const keeping = setup.send(finishOne);
  await setup.page.answer((await setup.question('save')).id, true);
  expect(await keeping).toEqual({ ok: true, saved: ['MAIL_KEY'], organizationKey: 'saved' });
  await setup.done;
  expect((await setup.view()).connectorDetails).toMatchObject({ service: 'examplemail', keyCard: { key: mailKey, held: true, saved: { by: owner } } });
  expect((await setup.view()).messages.some((m: { id: string }) => m.id === 'summary')).toBe(false);

  const ended = setup.page.state.ended as { summary: { keySaved: KeySaved } };
  expect(ended.summary.keySaved.by).toBe(owner);

  const add = await open('key-copy', false, { plan: onePlan(null), provider: false, readKey: reading(keys) });
  await add.ready();
  const copy = { do: 'copy', step: 'connect', variable: 'MAIL_KEY', service: 'examplemail', label: 'Mail sandbox' };
  expect((await add.send({ ...copy, label: 'Mail live' })).code).toBe('SAVED_KEY_NOT_FOUND');
  expect((await add.send({ ...copy, variable: 'OTHER' })).code).toBe('VARIABLE_NOT_IN_PLAN');
  const copied = await add.send(copy);
  expect(copied).toEqual({ ok: true, copied: ['MAIL_KEY'] });
  expect(await add.send(copy)).toEqual(copied);
  expect((await add.send({ ...copy, label: 'Mail live' })).code).toBe('CREDENTIAL_ALREADY_HELD');
  const saving = add.send(finishOne);
  await add.page.answer((await add.question('save')).id, true);
  expect(await saving).toEqual({ ok: true, saved: ['MAIL_KEY'] });
  await add.done;
  expect(add.saved()[0]).toMatchObject([{ name: 'MAIL_KEY', value: typed, credential: { savedKey: mailKey, created: false } }]);
  expect((await add.view()).connectorDetails.variables).toMatchObject([{ name: 'MAIL_KEY', keyCard: { key: mailKey, held: true, saved: { by: owner } }, status: 'Saved' }]);
  expect(JSON.stringify([copied, setup.records(), add.records(), setup.page.state.turns, add.page.state.turns])).not.toContain(typed);
}, 20_000);

test.skipIf(!keep)('one flow takes a pasted key to the organization and the project, with a value the agent gives', async () => {
  const both = { ...plan, connector: null, savedKey: mailKey, keyVariable: 'MAIL_KEY' };
  const card = { artifact: keyText, hash: sha256(keyText), saved: null };
  const paste = async (f: Awaited<ReturnType<typeof open>>, question = 'Save this key for your organization, and add it to this project?') => {
    await f.ready();
    expect((await f.view()).connectorDetails).toMatchObject({ auth: 'org_key', keyCard: { key: mailKey, held: false } });
    const entering = f.send({ do: 'enter', step: 'connect', variable: 'MAIL_KEY', service: 'examplemail', page: 'https://example.com/keys', pageName: 'Mail keys page' });
    await f.page.answerSecret((await f.question('enter')).id, { MAIL_KEY: typed }, {}, {}, { MAIL_KEY: { how: 'typed' } });
    expect(await entering).toEqual({ ok: true, entered: ['MAIL_KEY'] });
    expect((await f.send({ ...finishOne, values: { MAIL_KEY: 'from the agent', MAIL_FROM: 'a@quill.example' } })).code).toBe('SAVED_KEY_NOT_ALLOWED');
    const saving = f.send({ ...finishOne, values: { MAIL_FROM: 'a@quill.example' } });
    const asked = await f.question('save');
    expect(asked.elicitation.question).toBe(question);
    expect((await f.view()).connectorDetails).toMatchObject({ destination: { project: { id: project } }, variables: [{ name: 'MAIL_KEY', keyCard: { key: mailKey, held: false } }] });
    await f.page.answer(asked.id, true);
    const reply = await saving;
    await f.done;
    expect(JSON.stringify([reply, f.records(), f.page.state.turns])).not.toContain(typed);
    return reply;
  };
  const keys = keyStore();
  const done = await open('key-both', false, { plan: both, provider: false, card, savesKey: async value => ({ keySaved: await keys.save(mailKey, value, 'add') }) });
  expect(await paste(done)).toEqual({ ok: true, saved: ['MAIL_KEY', 'MAIL_FROM'], organizationKey: 'saved' });
  expect((await keys.read('examplemail', 'Mail sandbox')).value).toBe(typed);
  expect((await done.view()).connectorDetails.variables).toMatchObject([{ name: 'MAIL_KEY', keyCard: { held: true, saved: { by: owner } }, status: 'Saved' }, { name: 'MAIL_FROM', status: 'Saved' }]);

  const half = await open('key-half', false, { plan: both, provider: false, card, savesKey: async () => ({ keyFailed: 'NETWORK_ERROR' }) });
  expect(await paste(half)).toEqual({ ok: false, code: 'SAVED_KEY_FAILED', reason: 'NETWORK_ERROR', saved: ['MAIL_KEY', 'MAIL_FROM'], organizationKey: 'not_saved' });
  expect(half.records().at(-1)).toMatchObject({ code: 'SAVED_KEY_FAILED', reason: 'NETWORK_ERROR', organizationKey: 'not_saved' });
  expect((await half.view()).connectorDetails.variables).toMatchObject([{ name: 'MAIL_KEY', keyCard: { held: false }, status: 'Saved' }, { name: 'MAIL_FROM', status: 'Saved' }]);

  // The project keeps someone else's value for the key. The organization still gets the pasted one, and both the agent and the person are told.
  const kept = await open('key-kept', false, { plan: both, provider: false, card, savesKey: async () => ({ names: ['MAIL_FROM'], keySaved: { by: owner, at: '2026-12-28T00:00:00.000Z' } }) });
  expect(await paste(kept)).toEqual({ ok: true, saved: ['MAIL_FROM'], kept: ['MAIL_KEY'], organizationKey: 'saved' });
  expect((await kept.view()).connectorDetails.variables).toMatchObject([{ name: 'MAIL_KEY', keyCard: { held: true }, status: 'Unchanged' }, { name: 'MAIL_FROM', status: 'Saved' }]);
  expect((kept.page.state.ended as { summary: object }).summary).toMatchObject({ saved: ['MAIL_FROM'], kept: ['MAIL_KEY'], organizationKey: 'saved' });
}, 20_000);

test.skipIf(!keep)('declining a copied key saves nothing and leaves nothing to clean up at the provider', async () => {
  const keys = keyStore();
  await keys.save(mailKey, typed, 'add');
  const f = await open('key-no', false, { plan: onePlan(null), provider: false, readKey: reading(keys) });
  await f.ready();
  await f.send({ do: 'copy', step: 'connect', variable: 'MAIL_KEY', service: 'examplemail', label: 'Mail sandbox' });
  const saving = f.send(finishOne);
  await f.page.answer((await f.question('save')).id, false);
  expect(await saving).toEqual({ ok: false, code: 'DECLINED', saved: [], leftover: [] });
  await f.done;
  expect(f.saved()).toEqual([]);
  expect(f.holds()).toBe(false);
}, 20_000);

test.skipIf(!keep)('the one approval that saves or copies a key also approves its connector, and nothing else asks', async () => {
  const approval = { id: instance, revision: 1, bindings: [{ project_id: project }], hash: sha256(keyText), artifact: keyText, specText: '', saved_key: { label: 'Mail sandbox', environment: 'sandbox' } };
  const card = { artifact: keyText, hash: sha256(keyText), saved: null };
  const both = { ...plan, connector: null, savedKey: mailKey, keyVariable: 'MAIL_KEY' };
  const save = { ...finishOne, values: { MAIL_FROM: 'a@quill.example' } };
  const paste = async (more: Parameters<typeof open>[2] = {}) => {
    const f = await open('key-connector', false, { plan: both, provider: false, card, savesKey: async () => ({ keySaved: { by: owner, at: '2026-12-28T00:00:00.000Z' } }), ...more });
    await f.ready();
    const entering = f.send({ do: 'enter', step: 'connect', variable: 'MAIL_KEY', service: 'examplemail', page: 'https://example.com/keys', pageName: 'Mail keys page' });
    await f.page.answerSecret((await f.question('enter')).id, { MAIL_KEY: typed }, {}, {}, { MAIL_KEY: { how: 'typed' } });
    await entering;
    return f;
  };
  /** Sends the save, answers the one question, and waits for the flow to end. */
  const answer = async (f: Awaited<ReturnType<typeof open>>, yes: boolean, command: object = save) => {
    const saving = f.send(command);
    const asked = await f.question('save');
    expect(f.approvals()).toEqual([]);
    await f.page.answer(asked.id, yes);
    const reply = await saving;
    await f.done;
    return reply;
  };
  const approvedBefore: Session['keyConnectors'] = async keys => keys.map(({ card: { hash } }) => ({ id: instance, version: 1, hash, approval: null }));

  const saved = await paste();
  expect(await answer(saved, true)).toMatchObject({ ok: true, organizationKey: 'saved' });
  expect([saved.approvals(), saved.confirmed()]).toEqual([[approval], 1]);
  expect(JSON.stringify(saved.approvals())).not.toContain(typed);

  // Saying no saves neither the key nor its connector.
  const declined = await paste();
  expect(await answer(declined, false)).toMatchObject({ code: 'DECLINED' });
  expect([declined.approvals(), declined.confirmed(), declined.saved()]).toEqual([[], 0, []]);

  // The project has this connector already: there is nothing to approve again, and its key is confirmed.
  const again = await paste({ keyConnectors: approvedBefore });
  expect(await answer(again, true)).toMatchObject({ ok: true });
  expect([again.approvals(), again.confirmed()]).toEqual([[], 1]);

  // The service has the last word, and a key the organization didn't get is never confirmed.
  const refused = await paste({ keyApproved: false });
  expect(await answer(refused, true)).toMatchObject({ code: 'CONNECTOR_NOT_APPROVED' });
  expect([refused.saved(), refused.confirmed()]).toEqual([[], 0]);
  const half = await paste({ savesKey: async () => ({ keyFailed: 'NETWORK_ERROR' }) });
  expect(await answer(half, true)).toMatchObject({ code: 'SAVED_KEY_FAILED' });
  expect(half.confirmed()).toBe(0);

  // Capy can't be reached before the person is asked: the pasted key is still held, and the agent saves again.
  const lookups = mock(() => {});
  const flaky = await paste({ keyConnectors: async (keys, flow) => {
    lookups();
    return lookups.mock.calls.length === 1 ? Promise.reject(new FlowRuntimeError('CONNECTORS_UNAVAILABLE')) : approvedBefore(keys, flow);
  } });
  expect(await flaky.send(save)).toEqual({ ok: false, code: 'CONNECTORS_UNAVAILABLE' });
  expect(await answer(flaky, true)).toMatchObject({ ok: true });

  // Copying the key into a project saves its connector there too.
  const copy = await open('key-connector', false, { plan: onePlan(null), provider: false, readKey: async () => ({ key: mailKey, value: typed, card }) });
  await copy.ready();
  await copy.send({ do: 'copy', step: 'connect', variable: 'MAIL_KEY', service: 'examplemail', label: 'Mail sandbox' });
  expect(await answer(copy, true, finishOne)).toEqual({ ok: true, saved: ['MAIL_KEY'] });
  expect([copy.approvals(), copy.confirmed()]).toEqual([[approval], 1]);
}, 40_000);
