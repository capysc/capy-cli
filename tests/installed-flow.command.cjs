// Exercise the shipped Node entrypoint in an isolated installation after build.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

test('plain capy pins deployment, child state and the complete planned command surface', t => {
  const root = mkdtempSync(join(tmpdir(), 'capy-installed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(home);
  for (const path of ['bin/capy', 'dist', 'package.json'])
    cpSync(resolve(__dirname, '..', path), join(root, path), { recursive: true });
  symlinkSync(resolve(__dirname, '../node_modules'), join(root, 'node_modules'), 'junction');
  const pair = { api: 'https://staging-api.capy.sc', keep: 'https://staging-keep.capy.sc' };
  const exec = (args, overrides = {}) => spawnSync(process.execPath, args, {
    cwd: root, timeout: 10000, encoding: 'utf8', env: { HOME: home, PATH: process.env.PATH, ...overrides },
  });
  const run = (...args) => {
    const result = exec(['bin/capy', ...args]);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const disabled = exec(['bin/capy', 'connector', 'list', '--json'], {
    CAPY_API_URL: pair.api, CAPY_KEEP_ORIGIN: pair.keep, CAPY_GLOBAL_DIR_NAME: '.capy-staging',
  });
  assert.equal(JSON.parse(disabled.stdout).code, 'DEPLOYMENT_REQUIRED');
  const select = target => writeFileSync(join(root, 'dist/config/installation.json'), JSON.stringify({ target }));
  select({ ...pair, keep: pair.keep + '/', state: '.capy-staging' });
  assert.notEqual(exec(['bin/capy', 'flow', '--help']).status, 0);
  select({ ...pair, state: '.capy-staging' });
  for (const cmd of ['add', 'edit', 'rotate']) {
    const help = run(cmd, '--help');
    for (const flag of ['--from', '--hash', '--map', '--plan', '--checkout']) assert.ok(help.includes(flag));
  }
  assert.match(run('flow', '--help'), /start[\s\S]*status[\s\S]*wait[\s\S]*step/);
  const contract = JSON.parse(run('connector', 'standard', '--json')).flowContract;
  assert.ok(contract.panels.includes('access.tool-login') && contract.panels.includes('access.supabase'));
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
