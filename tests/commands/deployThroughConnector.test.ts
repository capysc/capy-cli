/**
 * Setup, `capy deploy` and `capy deploy targets-remove` for a provider this command has no code for, from its published connector
 * alone: real git repo and bare origin, with the provider, the catalog, the sign-in and Capy's service standing in.
 *
 * `mock.module()` is process-wide: this file runs isolated (tests/run-tests.sh).
 */
import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { spawnSync } from 'child_process';
import { SyncEngine } from '../../src/sync/syncEngine';
import { agreeingDecryptData, fixedKeyResolver } from '../helpers/deployServer';
import { stubbedGate } from '../helpers/gateMock';

mock.module('../../src/sync/gate', () => stubbedGate());

const TMP = join(tmpdir(), `capy-deploy-through-connector-${process.pid}`);
const REPO = join(TMP, 'repo');
const ORIGIN = join(TMP, 'origin.git');
const SERVER_SNAPSHOTS_PATH = join(TMP, 'server-snapshots.json');

mock.module('../../src/auth/authService', () => ({
  AuthService: class {
    async authenticateSilent() {
      return { success: true, user_id: 'user_1' };
    }
    async getValidToken() {
      return { access_token: 'fake-session-token' };
    }
    getLastRefreshFailure() {
      return null;
    }
  },
  silentAuthFailureMessage: () => 'auth failed',
  renewalOutage: () => null,
}));

const pushSecretsMock = mock(async (_projectId: string, keepFileJson: string, _envBlob: string, _branch: string) => ({
  keep_hash: 'h'.repeat(16),
  keep_file: keepFileJson,
}));
mock.module('../../src/service/serviceClient', () => ({
  ServiceClient: class {
    setTokenProvider() {}
    async pushSecrets(projectId: string, keepFileJson: string, envBlob: string, branch: string) {
      const pushed = await pushSecretsMock(projectId, keepFileJson, envBlob, branch);
      // The server keeps what it accepted: the next read (a later push's base) is the pushed state.
      const existing = existsSync(SERVER_SNAPSHOTS_PATH)
        ? (JSON.parse(readFileSync(SERVER_SNAPSHOTS_PATH, 'utf-8')) as Record<string, { keepFile: string; envFile: string }>)
        : {};
      writeFileSync(SERVER_SNAPSHOTS_PATH, JSON.stringify({ ...existing, [branch]: { keepFile: keepFileJson, envFile: envBlob } }));
      return pushed;
    }
    // The same snapshot as `getLatestSecrets`, for the commit path (which reads the server's latest before it writes).
    async getDecryptData(_projectId: string, branch: string) {
      const snap = existsSync(SERVER_SNAPSHOTS_PATH)
        ? (JSON.parse(readFileSync(SERVER_SNAPSHOTS_PATH, 'utf-8')) as Record<string, { keepFile: string; envFile: string }>)[branch]
        : undefined;
      if (!snap) throw new Error('no server snapshot written for this branch');
      return agreeingDecryptData(JSON.parse(snap.keepFile), branch, snap.envFile);
    }
    async getLatestSecrets(_projectId: string, branch: string) {
      if (!existsSync(SERVER_SNAPSHOTS_PATH)) return null;
      const snapshots = JSON.parse(readFileSync(SERVER_SNAPSHOTS_PATH, 'utf-8')) as Record<string, { keepFile: string; envFile: string }>;
      const snap = snapshots[branch];
      if (!snap) return null;
      return {
        env_file: snap.envFile,
        keep_hash: SyncEngine.computeKeepHash(JSON.parse(snap.keepFile), branch),
        keep_file: snap.keepFile,
      };
    }
  },
}));
mock.module('../../src/crypto/keyResolver', () => fixedKeyResolver());
mock.module('../../src/utils/gh', () => ({ resolveGh: () => null, GH_SEARCHED: ['PATH'] }));
const savedKey = mock(async (..._args: readonly unknown[]) => KEY);
mock.module('../../src/system/systemStore', () => ({ getDirectionalConnectorSecret: savedKey }));
type Question = Readonly<{ name: string; message: string; type: string; default?: unknown; choices?: ReadonlyArray<Readonly<{ name?: string; value?: unknown; checked?: boolean }>>; validate?: (answer: any) => string | true }>;
const ANSWERS: Readonly<Record<string, unknown>> = { kind: 'boats', place: 1, harbor: ' https://boats.example ', boatId: 'b_1', deck: '', branch: 'main', mode: 'direct', name: 'boat' };
const answerTo = ({ name, type, choices }: Question): unknown =>
  name in ANSWERS ? ANSWERS[name] : type === 'checkbox' ? choices!.map(c => c.value) : true;
const asked = mock(async (questions: readonly Question[]) => Object.fromEntries(questions.map(q => {
  expect(q.validate?.(answerTo(q)) ?? true).toBe(true);
  return [q.name, answerTo(q)];
})));
mock.module('inquirer', () => ({ default: { prompt: asked, Separator: class {} } }));

import { deployCommand, deployRemove, runPicker } from '../../src/commands/deployCommand';
import { upsertTarget } from '../../src/deploy/config';
import { hashValue } from '../../src/deploy/keepGate';
import { serializeKeep } from '../../src/files/fileManager';
import type { KeepFile } from '../../src/types/index';

const KEY = 'key-never-print';
const VALUES = { API_URL: 'https://api.example/x?a=1', API_KEY: 'two words #1' };
const HOST = 'https://boats.example';
const { sealed } = JSON.parse(readFileSync(join(import.meta.dir, '../../src/config/originPolicy.json'), 'utf-8')) as { sealed: { api: string; keep: string } };
process.env.CAPY_API_URL = sealed.api;
process.env.CAPY_KEEP_ORIGIN = sealed.keep;

const CONNECTOR = JSON.stringify({
  connector: 3, id: 'boats', service: 'boats', label: 'Boats', version: 1, auth: 'org_key', key: { from: 'Harbor key', environments: [] },
  out: {
    asks: { harbor: 'Harbor address', fleetId: 'Fleet ID', boatId: 'Boat ID', deck: 'Deck (leave blank for all)' },
    address: { option: 'harbor', saved: '_CONNECTOR_BOATS_URL', path: '/v2' },
    key: { saved: '_TARGET_BOATS_KEY', shared: '_CONNECTOR_BOATS_KEY', variable: 'BOATS_KEY', page: '/keys' },
    headers: { 'x-harbor': 'Key {key}' },
    places: [{
      options: { harbor: 'required', fleetId: 'required' }, ref: { fleetId: '{option.fleetId}' }, checks: [],
      text: { read: { method: 'GET', path: '/fleets/{option.fleetId}' }, field: 'cargo', reserved: [],
        write: { method: 'PUT', path: '/fleets/{option.fleetId}', json: { cargo: '{text}' } } },
    }, {
      options: { harbor: 'required', boatId: 'required', deck: 'optional' }, ref: { boatId: '{option.boatId}', deck: '{option.deck}' }, checks: [],
      text: { read: { method: 'GET', path: '/boats/{option.boatId}' }, field: 'cargo', reserved: [],
        write: { method: 'PUT', path: '/boats/{option.boatId}', json: { cargo: '{text}' } } },
      release: { request: { method: 'POST', path: '/boats/{option.boatId}/sail' },
        follow: { list: { method: 'GET', path: '/trips' }, items: 'trips', id: 'trip', status: 'state', done: ['arrived'], failed: ['sunk'] } },
    }],
  },
});
const keep = {
  version: '3.0', org_id: 'org_1', project_id: 'proj_1', project_name: 'demo',
  variables: Object.fromEntries(Object.entries(VALUES).map(([name, value], i) => [name, [{ resource_id: 'r-' + i, branch: 'main', value_hash: hashValue(value) }]])),
} as unknown as KeepFile;

const git = (args: readonly string[], cwd: string) => spawnSync('git', [...args], { cwd, encoding: 'utf-8' });
function setUpRepo(): void {
  mkdirSync(join(REPO, '.capy'), { recursive: true });
  git(['init', '--bare', '-b', 'main', ORIGIN], TMP);
  git(['init', '-q', '-b', 'main', REPO], TMP);
  for (const [name, value] of [['user.email', 't@e.com'], ['user.name', 'T'], ['commit.gpgsign', 'false']]) git(['config', name, value], REPO);
  git(['remote', 'add', 'origin', ORIGIN], REPO);
  writeFileSync(join(REPO, 'keep.lock'), serializeKeep(keep));
  writeFileSync(join(REPO, '.env'), Object.entries(VALUES).map(([name, value]) => `${name}="${value}"\n`).join(''));
  git(['add', '.'], REPO);
  git(['commit', '-q', '-m', 'base'], REPO);
  git(['push', '-q', 'origin', 'main'], REPO);
  writeFileSync(SERVER_SNAPSHOTS_PATH, JSON.stringify({ main: { keepFile: JSON.stringify(keep), envFile: 'API_URL=STORED\nAPI_KEY=STORED' } }));
}

type Sent = Readonly<{ method: string; path: string; cargo?: string }>;
/** The provider and the catalog. What the boat holds and which trips it made are worked out from the requests it got. */
const provider = mock(async (input: unknown, init?: RequestInit): Promise<Response> => {
  const url = new URL(String(input));
  if (url.origin === sealed.api && url.pathname === '/connector-releases') return Response.json({ targets: [{ id: 'dokploy', label: 'Dokploy' }, { id: 'boats', label: 'Boats' }] });
  if (url.origin === sealed.api) return url.pathname === '/connector-releases/boats' ? new Response(CONNECTOR) : new Response('{}', { status: 404 });
  if (url.origin !== HOST || (init?.headers as Record<string, string>)['x-harbor'] !== 'Key ' + KEY) throw new Error('unexpected request to ' + url.host);
  if (url.pathname === '/v2/trips') return Response.json({ trips: sent().filter(s => s.method === 'POST').map((_, i) => ({ trip: i, state: 'arrived' })) });
  return Response.json({ cargo: held() });
});
const sent = (): readonly Sent[] => provider.mock.calls.filter(([url]) => String(url).startsWith(HOST)).map(([url, init]) => ({
  method: init?.method ?? 'GET', path: new URL(String(url)).pathname, ...(init?.body ? { cargo: JSON.parse(String(init.body)).cargo } : {}) }));
const held = (): string => sent().filter(s => s.method === 'PUT').at(-1)?.cargo ?? 'OLD=1\n';

/** What the command printed, with its exit code. */
async function quietly(command: () => Promise<number>): Promise<Readonly<{ code: number; shown: string }>> {
  const spies = [spyOn(console, 'log').mockImplementation(() => {}), spyOn(console, 'error').mockImplementation(() => {}), spyOn(globalThis, 'fetch').mockImplementation(provider as never)];
  const [cwd, tty] = [process.cwd(), Object.getOwnPropertyDescriptor(process.stdin, 'isTTY')];
  process.chdir(REPO);
  Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
  try {
    const code = await command();
    return { code, shown: spies.slice(0, 2).flatMap(spy => spy.mock.calls).map(line => line.map(String).join(' ')).join('\n') };
  } finally {
    process.chdir(cwd);
    Object.defineProperty(process.stdin, 'isTTY', tty ?? { value: undefined, configurable: true });
    spies.forEach(spy => spy.mockRestore());
  }
}
afterEach(() => rmSync(TMP, { recursive: true, force: true }));

test('sets up a target, delivers every variable and deploys, then takes only its own part back out after a yes', async () => {
  setUpRepo();
  await quietly(async () => {
    const target = await runPicker(REPO, { orgId: 'org_1', projectId: 'proj_1', variables: Object.keys(VALUES), branches: ['main'] });
    upsertTarget(REPO, target!);
    return 0;
  });
  const questions = asked.mock.calls.flatMap(([all]) => all);
  // One the command has its own setup for is listed once, as before.
  const listed = questions[0].choices!.map(c => c.value);
  expect([listed.filter(id => id === 'dokploy').length, listed.filter(id => id === 'boats').length]).toEqual([1, 1]);
  expect(questions.map(q => q.name)).toEqual(['kind', 'branch', 'place', 'harbor', 'boatId', 'deck', 'vars', 'mode', 'name']);
  expect(questions[2].choices!.map(c => c.name)).toEqual(['Fleet ID', 'Boat ID']);
  expect(questions.slice(3, 6).map(q => q.message)).toEqual(['Harbor address:', 'Boat ID:', 'Deck (leave blank for all):']);
  expect([questions[4].validate!(''), questions[3].validate!('http://boats.example/x?y')].every(problem => typeof problem === 'string')).toBe(true);
  expect(JSON.parse(readFileSync(join(REPO, '.capy', 'deploy.json'), 'utf-8')).targets.boat).toEqual({
    name: 'boat', kind: 'boats', branch: 'main', vars: Object.keys(VALUES), knownVars: Object.keys(VALUES), mode: 'direct', options: { harbor: HOST, boatId: 'b_1' } });
  asked.mockClear();
  // Editing can drop an optional setting, and leaves alone what a person wrote into the file for any provider.
  const written = JSON.parse(readFileSync(join(REPO, '.capy', 'deploy.json'), 'utf-8')).targets.boat;
  await quietly(async () => {
    const edited = await runPicker(REPO, { orgId: 'org_1', projectId: 'proj_1', variables: Object.keys(VALUES), branches: ['main'] },
      { ...written, options: { ...written.options, deck: '3', tokenEnv: 'MINE', timeoutSeconds: 30 } });
    expect(edited!.options).toEqual({ harbor: HOST, boatId: 'b_1', tokenEnv: 'MINE', timeoutSeconds: 30 });
    return 0;
  });
  expect(asked.mock.calls.flatMap(([all]) => all).filter(q => q.name === 'deck').map(q => [q.type, q.message])).toEqual([['confirm', 'Keep "3"? (Deck (leave blank for all))'], ['input', 'Deck (leave blank for all):']]);
  asked.mockClear();
  const saved = readFileSync(join(REPO, '.capy', 'deploy.json'), 'utf-8');
  const deployed = await quietly(() => deployCommand('boat', { yes: true }, REPO));
  expect(deployed.shown).toContain('2 written');
  expect(deployed.code).toBe(0);
  expect(held()).toStartWith('OLD=1\n');
  expect(held()).toContain('API_URL=');
  expect(held()).toContain('API_KEY=');
  expect(sent().filter(s => s.method !== 'GET').map(s => s.method)).toEqual(['PUT', 'POST']);
  expect(readFileSync(join(REPO, '.capy', 'deploy.json'), 'utf-8')).toBe(saved);
  const records = Object.values(JSON.parse(pushSecretsMock.mock.calls.at(-1)![1]).variables as KeepFile['variables']).flatMap(entries => entries.flatMap(e => e.targets ?? []));
  expect(records.map(r => [r.provider, r.target, r.ref])).toEqual([['boats', 'boat', { boatId: 'b_1' }], ['boats', 'boat', { boatId: 'b_1' }]]);

  const removed = await quietly(() => deployRemove('boat', REPO, {}));
  expect(removed.code).toBe(0);
  expect(held()).toBe('OLD=1\n');
  expect(asked.mock.calls.map(([[question]]) => question.message)).toEqual(['Also remove the variables Capy put in Boats for "boat", and deploy it again?']);
  expect(JSON.parse(readFileSync(join(REPO, '.capy', 'deploy.json'), 'utf-8')).targets).toEqual({});
  expect(sent().filter(s => s.method !== 'GET').map(s => s.method)).toEqual(['PUT', 'POST', 'PUT', 'POST']);
  expect(savedKey.mock.calls.map(call => call.slice(0, 2))).toEqual([['_TARGET_BOATS_KEY', '_CONNECTOR_BOATS_KEY'], ['_TARGET_BOATS_KEY', '_CONNECTOR_BOATS_KEY']]);
  for (const secret of [KEY, ...Object.values(VALUES)]) expect(deployed.shown + removed.shown).not.toContain(secret);
}, 60_000);
