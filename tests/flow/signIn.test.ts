import { expect, test } from 'bun:test';
import { parseConnector, readConnector } from '../../src/flow/connector';
import { signIn, SignInRefusal } from '../../src/flow/signIn';

// Two made-up providers with different fields, encodings and headers. Nothing in src/flow names either of them.
const base = 'https://api.example.com';
const mail = {
  connector: 3, id: 'examplemail', service: 'examplemail', label: 'Example Mail', version: 1, addresses: [base],
  signIn: [
    { do: 'send', method: 'POST', url: base + '/register', json: { name: 'Capy', back: ['{redirect}'] }, hold: { client: 'client_id' } },
    { do: 'open', url: base + '/authorize', query: { client_id: '{client}', state: '{oauth.state}', code_challenge: '{oauth.challenge}' },
      expect: { state: '{oauth.state}' }, hold: { code: 'code' } },
    { do: 'send', method: 'POST', url: base + '/token', form: { code: '{code}', code_verifier: '{oauth.verifier}' }, hold: { access: 'access_token' } },
  ],
  signOut: [{ do: 'send', method: 'POST', url: base + '/revoke', form: { token: '{access}' } }],
  headers: { Authorization: 'Bearer {access}' }, show: [{ method: 'GET', url: base + '/domains' }],
} as const;
const boards = {
  connector: 3, id: 'boards', service: 'boards', label: 'Boards', version: 2, addresses: ['https://boards.example.net', 'https://id.example.net'],
  signIn: [
    { do: 'open', url: 'https://id.example.net/consent', query: { app: 'public', s: '{oauth.state}', c: '{oauth.challenge}', to: '{redirect}' },
      expect: { state: '{oauth.state}' }, hold: { grant: 'code' } },
    { do: 'send', method: 'PUT', url: 'https://id.example.net/session', json: { grant: '{grant}', proof: '{oauth.verifier}' }, hold: { key: 'session.key' } },
  ],
  signOut: [], headers: { 'X-Board-Key': '{key}' }, show: [],
} as const;

const person = (answer: Readonly<Record<string, string>>) => async (link: string) => {
  const query = new URL(link).searchParams;
  return { state: query.get('state') ?? query.get('s') ?? '', ...answer };
};
const provider = (replies: Readonly<Record<string, unknown>>) => async (url: string, options: RequestInit) => {
  expect(options.redirect).toBe('error');
  const reply = replies[new URL(url).pathname];
  return new Response(JSON.stringify(reply ?? {}), { status: reply ? 200 : 400 });
};

test('two differently shaped providers sign in from their lists alone', async () => {
  const first = await signIn(readConnector(mail), 'https://keep.test/return', person({ code: 'c1' }),
    provider({ '/register': { client_id: 'app' }, '/token': { access_token: 'mail-token' }, '/revoke': {} }));
  expect(first.access.headers).toEqual({ Authorization: 'Bearer mail-token' });
  expect(await first.signOut()).toBe(true);
  const second = await signIn(readConnector(boards), 'https://keep.test/return', person({ code: 't1' }),
    provider({ '/session': { session: { key: 'board-key' } } }));
  expect(second.access.headers).toEqual({ 'X-Board-Key': 'board-key' });
});
test('an answer to another request, a refusal and a bad reply all stop the sign-in', async () => {
  const run = (answer: Readonly<Record<string, string>>, replies: Readonly<Record<string, unknown>>) =>
    signIn(readConnector(mail), 'https://keep.test/return', person(answer), provider(replies));
  const good = { '/register': { client_id: 'app' }, '/token': { access_token: 't' } };
  await expect(run({ code: 'c', state: 'other' }, good)).rejects.toMatchObject({ code: SignInRefusal.Return });
  await expect(run({ error: 'access_denied' }, good)).rejects.toMatchObject({ code: SignInRefusal.Return });
  await expect(run({ code: 'c' }, { ...good, '/token': { other: 1 } })).rejects.toMatchObject({ code: SignInRefusal.Provider });
  await expect(run({ code: 'c' }, {})).rejects.toMatchObject({ code: SignInRefusal.Provider });
});
test('a sign-out the provider did not confirm is reported', async () => {
  const session = await signIn(readConnector(mail), 'https://keep.test/return', person({ code: 'c' }),
    provider({ '/register': { client_id: 'app' }, '/token': { access_token: 't' } }));
  expect(await session.signOut()).toBe(false);
});
test('a connector that could send a sign-in elsewhere is refused', () => {
  const [register, authorize, token] = mail.signIn;
  const bad: readonly unknown[] = [
    { ...mail, connector: 2 },
    { ...mail, script: 'x' },
    { ...mail, addresses: ['http://api.example.com'] },
    { ...mail, addresses: ['https://api.example.com/path'] },
    { ...mail, signIn: [{ ...register, url: 'https://evil.test/register' }, authorize, token] },
    { ...mail, signIn: [{ ...register, url: base + '/{oauth.verifier}' }, authorize, token] },
    { ...mail, signIn: [authorize, register, token] },
    // Keep's return page could not bring these back, so a person is never asked to approve them.
    { ...mail, signIn: [register, { ...authorize, hold: { code: 'ticket' } }, token] },
    { ...mail, signIn: [register, { ...authorize, expect: { ...authorize.expect, realm: 'main' } }, token] },
    { ...mail, signIn: [register, token] },
    { ...mail, signIn: [register, { ...authorize, expect: {} }, token] },
    { ...mail, headers: { Authorization: 'Bearer {missing}' } },
    { ...mail, show: [{ method: 'GET', url: 'https://evil.test/domains' }] },
  ];
  expect(readConnector(mail).id).toBe('examplemail');
  bad.forEach(value => expect(() => readConnector(value)).toThrow('INVALID_CONNECTOR'));
  expect(() => parseConnector('{')).toThrow('INVALID_CONNECTOR');
  expect(parseConnector(JSON.stringify(mail))).toEqual(readConnector(mail));
});
