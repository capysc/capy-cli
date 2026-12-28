import { afterAll, expect, mock, test } from 'bun:test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getGlobalCapyDir } from '../../src/config/globalConfig';
import { mayRequest, mayRun, opensPage, readConnector, type ToolConnector } from '../../src/flow/connector';
import { readOutput, takeValues } from '../../src/flow/request';
import { isShown, signInTool } from '../../src/flow/tool';

// A made-up provider's program. It takes a code only from a terminal, asks again after a wrong one, and renews its
// sign-in on every use.
const script = `#!/bin/sh
case "$1" in
  enter)
    [ -t 0 ] || exit 3
    echo "Docs: https://other.example/start?x=1"
    echo "Go to https://console.example.com/device?session=s1&key=k1 now"
    for try in 1 2 3; do
      printf "Code: "; read -r code
      if [ "$code" = "good-1" ]; then mkdir -p "$BOARD_HOME/a"; echo 1 > "$BOARD_HOME/a/token"; printf '[default]\\nkey = "from-config"\\n' > "$BOARD_HOME/a/config"; exit 0; fi
      echo "Wrong"
    done
    exit 1;;
  items)
    n=$(cat "$BOARD_HOME/a/token" 2>/dev/null) || exit 1
    echo $((n + 1)) > "$BOARD_HOME/a/token"
    printf '{"uses":"%s"}' "$n";;
  open)
    printf 'Go to \\033[36mhttps://console.example.com/device/s2\\033[0m\\n'
    sleep 1; mkdir -p "$BOARD_HOME/a"; echo 1 > "$BOARD_HOME/a/token";;
  pair)
    printf 'Pairing code: \\033[1mcalm-kite-9\\033[0m\\n'
    sleep 1; echo "Go to https://console.example.com/device/s3 now"
    # Gives up before the person is back, the first time.
    [ -f "$0.tried" ] || { : > "$0.tried"; exit 1; }
    mkdir -p "$BOARD_HOME/a"; echo 1 > "$BOARD_HOME/a/token";;
  keychain) /usr/bin/security list-keychains >/dev/null 2>&1; printf '{"exit":"%s"}' "$?";;
  hold) sleep 30;;
  flood) yes;;
  linger) sleep 30 & echo '{}';;
  where) ls -A | wc -l | tr -d ' ';;
  leave) [ -f "$BOARD_HOME/a/token" ];;
esac
`;
const work = mkdtempSync(realpathSync('/tmp') + '/tool-');
mkdirSync(join(work, 'bin'));
writeFileSync(join(work, 'bin/board'), script, { mode: 0o755 });
execFileSync('/usr/bin/tar', ['-czf', join(work, 'board.tgz'), '-C', work, 'bin/board']);
const archive = readFileSync(join(work, 'board.tgz'));
const sha256 = createHash('sha256').update(archive).digest('hex');
const installed = join(getGlobalCapyDir(), 'tools', sha256);
afterAll(() => [work, installed].forEach(path => rmSync(path, { recursive: true, force: true })));

const system = process.platform + '-' + process.arch;
const download = { url: 'https://files.example.com/board.tgz', sha256, file: 'bin/board' };
const described = {
  name: 'board', version: '2.1.0', about: 'https://example.com/board/2.1.0', downloads: { [system]: download }, environment: { BOARD_HOME: '{folder}/state' },
  signIn: { run: ['enter'], page: 'https://console.example.com/device', paste: true }, signOut: ['leave'],
  run: [{ command: ['items'], options: ['--json', '-o'], words: false, creates: false }, { command: ['hold'], options: [], words: false, creates: false },
    { command: ['flood'], options: [], words: false, creates: false }, { command: ['linger'], options: [], words: false, creates: false },
    { command: ['where'], options: [], words: true, creates: false }],
};
const raw = { connector: 3, id: 'boards', service: 'boards', label: 'Boards', version: 1, auth: 'provider_cli', tool: described, show: [['items', '--json']] };
const connector = readConnector(raw) as ToolConnector;
const deliver = (bytes: Buffer) => async () => new Response(new Uint8Array(bytes));

const get = mock(deliver(archive));
const good = async () => 'good-1';

test('only the exact download runs, however the kept copy was changed', async () => {
  const wrong = signInTool(connector, join(work, 'changed'), good, { get: deliver(Buffer.from('other')) });
  await expect(wrong).rejects.toMatchObject({ code: 'TOOL_CHANGED' });
  expect(existsSync(installed)).toBe(false);
  await signInTool(connector, join(work, 'first'), good, { get });
  await signInTool(connector, join(work, 'second'), good, { get });
  expect(get).toHaveBeenCalledTimes(1);
  writeFileSync(installed, 'something else');
  const tool = await signInTool(connector, join(work, 'third'), good, { get });
  expect(get).toHaveBeenCalledTimes(2);
  const program = join(work, 'third/program/bin/board');
  chmodSync(program, 0o700);
  writeFileSync(program, '#!/bin/sh\ncat "$BOARD_HOME/a/token"');
  await expect(tool.exec(['items'])).rejects.toMatchObject({ code: 'TOOL_CHANGED' });
});

test('a link left where the sign-in would go is refused', async () => {
  const elsewhere = join(work, 'elsewhere');
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(work, 'linked'));
  await expect(signInTool(connector, join(work, 'linked'), good, { get })).rejects.toThrow();
  expect(readdirSync(elsewhere)).toEqual([]);
});

test('a command ends when the program does, and starts in an empty folder', async () => {
  const tool = await signInTool(connector, join(work, 'linger'), good, { get });
  const started = Date.now();
  const { next } = await tool.exec(['linger']);
  expect(Date.now() - started).toBeLessThan(5000);
  expect((await next.exec(['where'])).stdout.trim()).toBe('0');
}, 20_000);

test('a command that never stops printing is ended', async () => {
  const tool = await signInTool(connector, join(work, 'flood'), good, { get });
  const started = Date.now();
  await expect(tool.exec(['flood'])).rejects.toMatchObject({ code: 'REPLY_UNCONFIRMED' });
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(readdirSync(join(work, 'flood'))).toEqual(['program']);
}, 20_000);

test('a flow that is killed leaves no sign-in and no running program behind', async () => {
  const folder = join(work, 'killed');
  const flow = `import { readFileSync } from 'node:fs';
    import { signInTool } from ${JSON.stringify(resolve('src/flow/tool'))};
    const get = async () => new Response(readFileSync(${JSON.stringify(join(work, 'board.tgz'))}));
    const tool = await signInTool(${JSON.stringify(connector)}, ${JSON.stringify(folder)}, async () => 'good-1', { get });
    await tool.exec(['hold']);`;
  const child = spawn(process.execPath, ['-e', flow], { stdio: 'ignore' });
  const until = async (check: () => boolean, left = 100): Promise<void> => {
    if (check()) return;
    if (!left) throw Error('TIMED_OUT');
    await new Promise(next => setTimeout(next, 100));
    return until(check, left - 1);
  };
  const holding = () => spawnSync('/usr/bin/pgrep', ['-f', join(folder, 'program') + '.* hold']).status === 0;
  await until(() => holding() && existsSync(join(folder, 'home/state/a/token')));
  child.kill('SIGKILL');
  await until(() => !existsSync(folder) && !holding());
}, 30_000);

test('a pasted code signs in after a wrong one, and nothing stays on disk between commands', async () => {
  const folder = join(work, 'run');
  const ask = mock(async (_: string, again: boolean) => again ? 'good-1' : 'bad-1');
  const tool = await signInTool(connector, folder, ask, { get, settle: 1500 });
  const link = 'https://console.example.com/device?session=s1&key=k1';
  expect(ask.mock.calls).toEqual([[link, false], [link, true]]);
  expect(readdirSync(folder)).toEqual(['program']);
  const first = await tool.exec(['items']);
  expect(readdirSync(folder)).toEqual(['program']);
  const second = await first.next.exec(['items']);
  // The second command got the sign-in that the first one renewed.
  expect([first, second].map(({ exit, stdout }) => [exit, JSON.parse(stdout).uses])).toEqual([[0, '1'], [0, '2']]);
  expect(await second.next.signOut()).toBe(true);
  expect(readdirSync(folder)).toEqual(['program']);
}, 20_000);

test('a tool that finishes by itself signs in without a code, even while the person is still away', async () => {
  const open = readConnector({ ...raw, tool: { ...described, signIn: { ...described.signIn, run: ['open'], paste: false } } }) as ToolConnector;
  for (const away of [0, 1500]) {
    const ask = mock(async (_: string, __: boolean) => new Promise<null>(done => setTimeout(done, away, null)));
    const tool = await signInTool(open, join(work, 'open-' + away), ask, { get, settle: 3000 });
    expect(ask.mock.calls).toEqual([['https://console.example.com/device/s2', false]]);
    expect((await tool.exec(['items'])).exit).toBe(0);
  }
}, 20_000);

test('the code a tool prints is shown for comparing, and a tool that gave up while the person was away starts again', async () => {
  const pairing = (code: string) => readConnector({ ...raw, tool: { ...described, signIn: { run: ['pair'], page: 'https://console.example.com/device', paste: false, code } } }) as ToolConnector;
  const ask = mock(async (_: string, __: boolean, ___?: string) => new Promise<null>(done => setTimeout(done, 1500, null)));
  await signInTool(pairing('Pairing code:'), join(work, 'pair'), ask, { get, settle: 3000 });
  const link = 'https://console.example.com/device/s3';
  expect(ask.mock.calls).toEqual([[link, false, 'calm-kite-9'], [link, true, 'calm-kite-9']]);
  // The person is never asked when the promised code isn't there.
  const never = mock(async () => null);
  await expect(signInTool(pairing('Other code:'), join(work, 'pair-other'), never, { get, settle: 700 })).rejects.toMatchObject({ code: 'SIGN_IN_FAILED' });
  expect(never).not.toHaveBeenCalled();
}, 30_000);

test.if(process.platform === 'darwin')('a tool cannot run the Mac’s keychain program', async () => {
  const tool = await signInTool(connector, join(work, 'keychain'), good, { get });
  expect(JSON.parse((await tool.exec(['keychain'])).stdout).exit).toBe('126');
}, 20_000);

test('only a link at or below the approved page is opened', () => {
  const page = 'https://a.example/cli/login';
  for (const link of [page, page + '?s=1', page + '/abc', page + '#x']) expect(opensPage(link, page)).toBe(true);
  for (const link of [page + 's', 'https://a.example/cli', 'https://a.example.evil.test/cli/login', 'http://a.example/cli/login',
    'https://a.example@evil.test/cli/login', 'https://u@a.example/cli/login', page + '/../../x', 'nothing']) expect(opensPage(link, page)).toBe(false);
});

test('three wrong codes stop the sign-in', async () => {
  await expect(signInTool(connector, join(work, 'wrong'), async () => 'bad-1', { get, settle: 700 })).rejects.toMatchObject({ code: 'SIGN_IN_FAILED' });
  expect(readdirSync(join(work, 'wrong'))).toEqual(['program']);
}, 20_000);

test('an agent runs and sees only what the connector lists', () => {
  expect(isShown(['items', '--json'], connector.show)).toBe(true);
  for (const args of [['items'], ['items', '--json', '--reveal'], ['other', '--json']])
    expect(isShown(args, connector.show)).toBe(false);
  for (const args of [['items'], ['items', '--json'], ['items', '--json=x', '-o=json'], ['where', 'name']])
    expect(mayRun(args, connector.tool.run)).toBe(true);
  for (const args of [[], ['enter'], ['other', 'items'], ['--json', 'items'], ['items', '--server', 'x'], ['items', '--server=x'],
    ['items', 'name'], ['items', '-o', 'json'], ['items', '-ofile'], ['where', 'name', '--json'], ['items', '--'], ['items', '-']]) expect(mayRun(args, connector.tool.run)).toBe(false);
});

test('a program that can only forget its sign-in is never reported as signed out', async () => {
  const local = readConnector({ ...raw, tool: { ...described, signOut: [] } }) as ToolConnector;
  expect(await (await signInTool(local, join(work, 'local'), good, { get })).signOut()).toBe(false);
});

test('a value is taken from the one matching item of a list', () => {
  const item = (name: string, value: string) => ({ name, value });
  const text = JSON.stringify({ keys: [item('web', 'v-web'), item('admin', 'v-admin'), item('twice', 'x'), item('twice', 'y')] });
  expect(takeValues(text, { 'keys.name:admin.value': 'KEY' }).held).toEqual({ KEY: 'v-admin' });
  // Two items match, so neither is chosen.
  expect(takeValues(text, { 'keys.name:twice.value': 'KEY' })).toMatchObject({ held: {}, missing: expect.arrayContaining(['keys.0.name']) });
});

test('a tool connector that could run or reach something unexpected is refused', () => {
  const tool = (change: unknown) => ({ ...raw, tool: { ...described, ...(change as object) } });
  const from = (change: unknown) => tool({ downloads: { [system]: { ...download, ...(change as object) } } });
  const bad: readonly unknown[] = [
    tool({ about: undefined }),
    tool({ about: 'http://example.com/board/2.1.0' }),
    tool({ about: 'https://:example.com@evil.test/board/2.1.0' }),
    tool({ about: 'https://example.com/' + 'a'.repeat(500) }),
    tool({ run: [] }),
    { ...raw, show: [['other']] },
    tool({ environment: { PATH: '/tmp' } }),
    tool({ environment: { DYLD_INSERT_LIBRARIES: '/tmp/x' } }),
    tool({ environment: { BOARD_HOME: '{folder}/../x' } }),
    tool({ downloads: {} }),
    from({ url: 'http://files.example.com/board.tgz' }),
    from({ file: '../board' }),
    from({ sha256: 'abc' }),
    tool({ signIn: { ...described.signIn, page: 'https://console.example.com/device?x=1' } }),
    tool({ signIn: { run: ['enter'], page: described.signIn.page } }),
    tool({ signIn: { ...described.signIn, run: ['enter', '$(id)'] } }),
  ];
  bad.forEach(value => expect(() => readConnector(value)).toThrow('INVALID_CONNECTOR'));
});

test('a value is taken from settings a tool prints as TOML', () => {
  const text = "color = ''\n\n[default]\nshop = \"Ann's # shop\"\nkey = 'k-1' # note\nlimit = 5\n\n['two words']\nkey = 'k-2'\n[last]\r\nkey = 'k-3'\r\n";
  expect(takeValues(text, { 'default.key': 'KEY', 'last.key': 'LAST', 'default.shop': 'SHOP' }, readOutput).held).toEqual({ KEY: 'k-1', LAST: 'k-3', SHOP: "Ann's # shop" });
  expect(takeValues(text, { 'default.token': 'KEY' }, readOutput)).toMatchObject({ held: {}, missing: ['color', 'default.shop', 'default.key', 'last.key'] });
  for (const other of ['', 'plain words', "a = '''\nkey = 'x'\n'''", "a = 1 #\u2028key = 'x'"]) expect(readOutput(other)).toBeUndefined();
  expect(readOutput('{"a":"b"}')).toEqual({ a: 'b' });
  // A provider's reply is only ever JSON.
  expect(takeValues(text, { 'default.key': 'KEY' }).held).toEqual({});
});

const url = 'https://api.example.com/v1/boards/*/keys?reveal=true';
const api = { token: { file: 'state/a/token' }, headers: { 'X-Board-Key': 'k {token}' }, requests: [{ method: 'POST', url, creates: true }] };

test('a connector may list requests for its program’s sign-in, and nothing vague or misplaced', () => {
  expect((readConnector({ ...raw, api }) as ToolConnector).api).toEqual(api);
  expect(readConnector(raw)).not.toHaveProperty('api');
  for (const bad of [{ requests: [] }, { headers: {} }, { headers: { A: 'fixed' } }, { headers: { A: '{token} {other}' } }, { headers: { 'Bad Name\n': '{token}' } }, { headers: { A: '{token}\n' } },
    { token: { file: '/etc/x y' } }, { token: { file: 'a', field: 'b c' } }, { token: 'state/a/token' }, { extra: 1 },
    ...['http://api.example.com/a', 'https://*.example.com/a', 'https://me@api.example.com/a', 'https://api.example.com/a*', 'https://api.example.com/a?b=*', 'https://api.example.com/a#b',
      'https://api.example.com/a/../b'].map(to => ({ requests: [{ method: 'GET', url: to, creates: false }] })), { requests: [{ method: 'TRACE', url, creates: true }] }, { requests: [{ method: 'POST', url }] },
    { requests: [{ method: 'POST', url: 'https://api.example.com/' + 'a'.repeat(501), creates: true }] }])
    expect(() => readConnector({ ...raw, api: { ...api, ...bad } })).toThrow('INVALID_CONNECTOR');
});

test('only a listed request matches, and a * is one plain part of the path', () => {
  const may = (method: string, to: string) => mayRequest(method, new URL(to, 'https://api.example.com'), api.requests);
  expect(may('POST', '/v1/boards/b-1/keys?reveal=true')).toBe(true);
  for (const to of ['/v1/boards/b-1/keys', '/v1/boards/b-1/keys?reveal=true&x=1', '/v1/boards//keys?reveal=true', '/v1/boards/a/b/keys?reveal=true', '/v1/boards/a%2Fb/keys?reveal=true',
    '/v1/boards/../keys?reveal=true', '/v1/boards/b-1/keys?reveal=true#x', '/v1/boards/b-1/keys/k1?reveal=true', 'https://other.example/v1/boards/b-1/keys?reveal=true'])
    expect(may('POST', to)).toBe(false);
  expect(may('DELETE', '/v1/boards/b-1/keys?reveal=true')).toBe(false);
});

test('a request carries the sign-in as the program last left it', async () => {
  const signIn = (more: object, name: string) => signInTool(readConnector({ ...raw, api: { ...api, ...more } }) as ToolConnector, join(work, name), good, { get });
  const tool = await signIn({}, 'web');
  expect(tool.web?.()).toEqual({ addresses: ['https://api.example.com'], requests: api.requests, show: [], headers: { 'X-Board-Key': 'k 1' } });
  expect((await tool.exec(['items'])).next.web?.().headers).toEqual({ 'X-Board-Key': 'k 2' });
  const lost = await signIn({ token: { file: 'state/elsewhere' } }, 'lost');
  expect(() => lost.web?.()).toThrow('TOOL_SIGN_IN_NOT_FOUND');
  const kept = await signIn({ token: { file: 'state/a/config', field: 'default.key' } }, 'field');
  expect(kept.web?.().headers).toEqual({ 'X-Board-Key': 'k from-config' });
  const wrong = await signIn({ token: { file: 'state/a/config', field: 'other.key' } }, 'wrong-field');
  expect(() => wrong.web?.()).toThrow('TOOL_SIGN_IN_NOT_FOUND');
  expect((await signInTool(connector, join(work, 'none'), good, { get })).web).toBeUndefined();
}, 20_000);
