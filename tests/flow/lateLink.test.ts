/**
 * A flow's link lasts an hour and a sign-in lasts minutes, so the page is often opened after the sign-in the flow
 * started with has run out. The real AuthService, catalog and draft code run over a real session file in a temp
 * directory. Only `fetch` (the service) is replaced, and it takes each refresh token once, like the real one.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { AuthService } from '../../src/auth/authService';
import { codeOf } from '../../src/flow/codeOf';
import { connectors } from '../../src/flow/findConnector';

const API = 'https://staging-api.capy.sc';
const START = Date.parse('2026-12-28T12:00:00Z');
const MINUTE = 60_000;
const project = { owner: 'user-1', organization: 'org-1', project: 'web' };
const root = mkdtempSync(join(tmpdir(), 'capy-late-link-'));
const sessionFile = join(root, '.capy', 'auth', 'sessions', 'user-1.json');
const env = { CAPY_GLOBAL_DIR_NAME: relative(homedir(), join(root, '.capy')), CAPY_API_URL: API, CAPY_KEEP_ORIGIN: 'https://staging-keep.capy.sc' };
const names = [...Object.keys(env), 'CAPY_TOKEN_TTL_SECONDS'];
const before = names.map(name => [name, process.env[name]] as const);

const base64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
/** Signed in for five minutes, the way staging does it. */
const accessToken = (n: number) => [base64({ alg: 'none' }), base64({ org_id: 'workos-1', jti: n, exp: Math.floor(Date.now() / 1000) + 300 }), 'x'].join('.');
const lives = (header: string | null) => {
  const { exp } = JSON.parse(Buffer.from((header ?? '').split('.')[1] ?? '', 'base64url').toString() || '{}') as { exp?: number };
  return exp !== undefined && exp * 1000 > Date.now();
};

/** The service. `renewals` counts how often it was asked for a new sign-in, `clock` is how far ahead of this computer it is. */
const service = (settings: Readonly<{ renew?: () => Response | Promise<Response>; ahead?: number }> = {}) => {
  const renewals = mock((refresh: string) => refresh);
  const created = mock((draft: object) => draft);
  spyOn(globalThis, 'fetch').mockImplementation((async (url: string, init: RequestInit = {}) => {
    const path = String(url).slice(API.length);
    if (path === '/auth/refresh') {
      const { refresh_token } = JSON.parse(String(init.body)) as { refresh_token: string };
      const spent = renewals.mock.calls.some(([sent]) => sent === refresh_token);
      renewals(refresh_token);
      if (settings.renew) return settings.renew();
      if (spent) return Response.json({ error: 'spent' }, { status: 401 });
      const n = renewals.mock.calls.length;
      return Response.json({ access_token: accessToken(n), refresh_token: 'refresh-' + n, expires_in: 300 });
    }
    const real = Date.now();
    setSystemTime(real + (settings.ahead ?? 0));
    const known = lives(new Headers(init.headers).get('Authorization'));
    setSystemTime(real);
    if (!known) return Response.json({ error: 'expired' }, { status: 401 });
    if (path === '/orgs/org-1/connector-definitions') return Response.json({ specs: [] });
    if (path !== '/orgs/org-1/connector-drafts') return Response.json({}, { status: 404 });
    if (init.method !== 'POST') return Response.json({ drafts: created.mock.calls.map(([draft]) => draft) });
    return Response.json(created({ id: 'draft-1', org_id: 'org-1', service_name: 'Example Mail', intent_revision: 1, ...JSON.parse(String(init.body)) }));
  }) as unknown as typeof fetch);
  return { renewals };
};

/** Starts the flow, and answers what opening its page does. */
const started = async () => {
  const auth = new AuthService(API, true, 'user-1');
  expect((await auth.authenticateSilent('org-1')).success).toBe(true);
  const { propose } = connectors(auth, project);
  const connector = { id: 'examplemail', service: 'examplemail', version: 1 };
  return () => propose({ text: '{}', hash: 'h', connector } as never, '11111111-2222-4333-8444-555555555555').then(({ id }) => id, codeOf);
};

beforeAll(() => { names.forEach(name => { delete process.env[name]; }); Object.assign(process.env, env); });
beforeEach(() => {
  setSystemTime(START);
  mkdirSync(join(sessionFile, '..'), { recursive: true });
  writeFileSync(sessionFile, JSON.stringify({ version: 2, user_id: 'user-1', refresh_token: 'refresh-0',
    organizations: [{ id: 'org-1', workos_org_id: 'workos-1', name: 'Org' }],
    sessions: { 'org-1': { access_token: accessToken(0), expires_at: START + 5 * MINUTE } } }));
});
afterEach(() => { mock.restore(); setSystemTime(); });
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  before.forEach(([name, value]) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; });
});

test('a page opened after the first sign-in ran out still gets its review, and renews once', async () => {
  const { renewals } = service();
  const open = await started();
  setSystemTime(START + 54 * MINUTE);
  expect(await open()).toBe('draft-1');
  expect(renewals.mock.calls).toEqual([['refresh-0']]);
});

test('waiting for the page renews the sign-in elsewhere, and the flow never sends a refresh token that is spent', async () => {
  const { renewals } = service();
  const open = await started();
  // The wait for the page signs in for itself, and every other command does too.
  const waiting = new AuthService(API, true, 'user-1');
  await waiting.authenticateSilent('org-1');
  setSystemTime(START + 6 * MINUTE);
  await waiting.getValidToken();
  setSystemTime(START + 12 * MINUTE);
  expect(await open()).toBe('draft-1');
  expect(renewals.mock.calls).toEqual([['refresh-0'], ['refresh-1']]);
  expect(JSON.parse(readFileSync(sessionFile, 'utf8')).refresh_token).toBe('refresh-2');
});

test('a sign-in the service already calls expired is renewed, whatever this computer’s clock says', async () => {
  const { renewals } = service({ ahead: 2 * MINUTE });
  const open = await started();
  setSystemTime(START + 4 * MINUTE);
  expect(await open()).toBe('draft-1');
  expect(renewals).toHaveBeenCalledTimes(1);
});

test('a session that ended is reported as signed out, and a service out of reach is not', async () => {
  for (const [renew, code] of [
    [() => Response.json({ error: 'ended' }, { status: 401 }), 'NOT_SIGNED_IN'],
    [() => Response.json({}, { status: 503 }), 'CONNECTORS_UNAVAILABLE'],
    [() => Promise.reject(new TypeError('offline')), 'CONNECTORS_UNAVAILABLE'],
  ] as const) {
    setSystemTime(START);
    service({ renew });
    const open = await started();
    setSystemTime(START + 54 * MINUTE);
    expect(await open()).toBe(code);
    mock.restore();
  }
});
