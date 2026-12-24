// Exercise the shipped Node entrypoint in an isolated installation after build.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, linkSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

const commands = existsSync(resolve(__dirname, '../build/index.cjs')) ? ['bin/capy', 'build/index.cjs'] : ['bin/capy'];
for (const command of commands) test(command + ' pins deployment, installed data and planned commands', t => {
  const root = mkdtempSync(join(tmpdir(), 'capy-installed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(home);
  for (const path of [command, 'dist', 'package.json'])
    cpSync(resolve(__dirname, '..', path), join(root, path), { recursive: true });
  symlinkSync(resolve(__dirname, '../node_modules'), join(root, 'node_modules'), 'junction');
  const pair = { api: 'https://staging-api.capy.sc', keep: 'https://staging-keep.capy.sc' };
  const host = join(root, 'connectorHost.cjs');
  cpSync(join(__dirname, 'fixtures/connectorHost.cjs'), host);
  mkdirSync(join(root, 'external'));
  const exec = (args, overrides = {}) => spawnSync(process.execPath, ['--require', host, ...args], {
    cwd: root, timeout: 10000, encoding: 'utf8', env: { HOME: home, PATH: process.env.PATH, ...overrides },
  });
  const run = (...args) => {
    const result = exec([command, ...args]);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const disabled = exec([command, 'connector', 'list', '--json'], {
    CAPY_API_URL: pair.api, CAPY_KEEP_ORIGIN: pair.keep, CAPY_GLOBAL_DIR_NAME: '.capy-staging',
  });
  assert.equal(JSON.parse(disabled.stdout).code, 'DEPLOYMENT_REQUIRED');
  const select = target => writeFileSync(join(root, 'dist/config/installation.json'), JSON.stringify({ target }));
  select({ ...pair, keep: pair.keep + '/', state: '.capy-staging' });
  assert.notEqual(exec([command, 'flow', '--help']).status, 0);
  select({ ...pair, state: '.capy-staging' });
  for (const cmd of ['add', 'edit', 'rotate']) {
    const help = run(cmd, '--help');
    for (const flag of ['--from', '--hash', '--map', '--plan', '--checkout']) assert.ok(help.includes(flag));
  }
  assert.match(run('flow', '--help'), /start[\s\S]*status[\s\S]*wait[\s\S]*step/);
  const standard = () => JSON.parse(run('connector', 'standard', '--json')).flowContract;
  assert.ok(standard().panels.includes('access.tool-login'));
  assert.ok(!standard().panels.includes('access.demo'));
  const release = { version: 1, profiles: [{
    id: 'demo', protocol: 'terminal-pairing', provider: 'example', tool: 'democtl', exact: '4.0.0',
    endpoint: 'https://example.test/sign-in', sessionParam: 's', publicKeyParam: 'k', params: {},
    resource: 'project', discover: ['list'], read: ['get'], types: ['url'], exposure: 'public',
    legacy: { service: 'demo', panel: 'access.demo' },
    cli: { login: ['pair'], discover: ['list'], read: ['lookup', '{resource}'],
      source: { ids: ['id'], idPattern: '^[0-9]+$', label: 'title', account: 'owner' },
      outputs: { url: { template: 'https://example.test/{resource}' } } },
  }] };
  const services = [{ id: 'bamboo', label: 'Bamboo', env: ['^BAMBOO_'], packages: { npm: ['@bamboo/'] } }];
  const bytes = JSON.stringify({ services: [], policy: release, discovery: services, releases: [] }) + '\n';
  const hash = text => require('node:crypto').createHash('sha256').update(text).digest('hex');
  const certificate = hash(bytes) + '\n';
  const path = join(root, 'external/release.json');
  const pin = join(root, 'external/release.sha256');
  for (const dir of [root, join(root, 'dist/config')]) {
    writeFileSync(join(dir, 'release.json'), bytes);
    writeFileSync(join(dir, 'release.sha256'), certificate);
  }
  const readServices = () => {
    const result = exec(['-e', "console.log(JSON.stringify(require('./dist/core/discovery/scan').CATALOG.services))"]);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.deepEqual(readServices(), []);
  const denied = () => {
    assert.deepEqual(readServices(), []);
    assert.ok(!standard().panels.includes('access.demo'));
  };
  denied();
  writeFileSync(path, bytes);
  denied();
  writeFileSync(pin, hash(bytes.trim()));
  denied();
  writeFileSync(pin, certificate);
  const fault = join(root, 'external/fault');
  for (const kind of ['symlink', 'writable', 'owner', 'group', 'inode']) {
    writeFileSync(fault, kind);
    denied();
  }
  rmSync(fault);
  const hardlink = join(root, 'another-copy');
  linkSync(path, hardlink);
  denied();
  rmSync(hardlink);
  rmSync(path);
  symlinkSync(join(root, 'release.json'), path);
  denied();
  rmSync(path);
  writeFileSync(path, bytes);
  assert.ok(standard().panels.includes('access.demo'));
  assert.deepEqual(readServices(), services);
  const authorized = (spec, digest) => {
    const result = exec(['-e', `
      const policy = require('./dist/portable/transportPolicy');
      console.log(policy.approvedPolicy(${JSON.stringify(spec)}, ${JSON.stringify(digest)}));
    `]);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const digest = require('node:crypto').createHash('sha256').update(JSON.stringify(release)).digest('hex');
  for (const scopes of [[], ['runner:terminal-pairing']]) {
    const spec = { access: [{ auth: 'tool_login' }], operations: [{ scopes }] };
    assert.equal(authorized(spec, digest), true);
    assert.equal(authorized(spec, 'a'.repeat(64)), false);
    assert.equal(authorized(spec, undefined), false);
  }
  const child = exec(['-e', `
    const config = require('./dist/config/connectorDeployment');
    const { api, keep } = config.activeConnectorDeployment();
    const state = require('./dist/config/globalConfig').getGlobalCapyDir();
    const detached = config.supportsDetachedFlow();
    const kb = config.pairedOrigins(api, keep, false);
    console.log(JSON.stringify({api, keep, state, detached, kb}));
  `], { CAPY_API_URL: 'https://example.invalid', CAPY_KEEP_ORIGIN: 'https://example.invalid',
    CAPY_GLOBAL_DIR_NAME: '.capy', CAPY_PROFILE: 'other' });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { ...pair, state: join(home, '.capy-staging'), detached: true, kb: true });
});
