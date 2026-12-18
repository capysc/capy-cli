#!/usr/bin/env node
// Run the installed staging build against the three independent, synthetic examples.
// Always invoke the executable directly. No provider, registry, or pairing is used.
const { execFileSync, spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

const executable = process.argv[2] || resolve(__dirname, '../bin/capy-staging');
const root = resolve(__dirname, '../tests/connectors/examples');
const home = mkdtempSync(join(tmpdir(), 'capy-offline-'));
const env = {
  PATH: process.env.PATH,
  HOME: home,
  CAPY_API_URL: 'http://127.0.0.1:1',
  CAPY_KEEP_ORIGIN: 'https://example.invalid',
};
try {
  const version = execFileSync(executable, ['--version'], { env, cwd: home, encoding: 'utf8' }).trim();
  const results = ['supabase', 'resend', 'mailtrap'].map(service => {
    const cwd = join(root, service);
    const run = (args, status = 0) => {
      const call = spawnSync(executable, ['connector', ...args, '--json'], {
        env, cwd, timeout: 15000, encoding: 'utf8',
      });
      assert.equal(call.status, status, service + ' ' + args[0] + ' failed');
      assert.equal(call.stderr.length, 0);
      assert(!call.stdout.includes('synthetic-'));
      return JSON.parse(call.stdout);
    };
    const scaffold = run(['init', service, '--bundle']);
    assert.equal(scaffold.format, 2);
    assert.equal(scaffold.manifest.service, service);
    const invalid = service === 'supabase' ? 'bad-dependency.json' : 'invalid-permission.json';
    const failure = run(['check', invalid], 1);
    assert.equal(failure.file, invalid);
    assert.equal(failure.location, service === 'supabase' ? '/manifest/dependencies/0' : '/manifest/operations');
    const checked = run(['check', 'bundle.json']);
    const bindings = JSON.parse(readFileSync(join(cwd, 'bindings.json'), 'utf8'));
    assert.equal(checked.hash, bindings.bundle_hash);
    const test = (file, status) => run(['test', 'bundle.json', '--draft', 'draft.json',
      '--fixture', 'fixture.json', '--bindings', file], status);
    const valid = test('bindings.json', 0);
    assert(valid.ok && valid.offline && valid.fixtureVerified && !valid.builtin);
    assert.equal(valid.projects, service === 'supabase' ? 2 : 1);
    assert.equal(valid.hash, checked.hash);
    for (const key of ['wrongBranchRejected', 'wrongAccountRejected', 'crossProjectGrantRejected', 'revocationEnforced', 'staleApprovalRejected',
      'malformedOutputRejected', 'browserSecretRejected']) assert.equal(valid.results[key], true);
    const wrong = test('wrong-branch.json', 1);
    assert.equal(wrong.file, 'wrong-branch.json');
    assert(wrong.location.endsWith('/branch'));
    if (service === 'supabase') {
      for (const file of ['browser-secret.json', 'browser-direct-secret.json']) {
        assert.equal(test(file, 1).location, '/projects/0/variables');
      }
    }
    return { service, hash: checked.hash, rejected: failure.location, targets: valid.results.targets };
  });
  console.log(JSON.stringify({ version, offline: true, results }, null, 2));
} finally {
  rmSync(home, { recursive: true, force: true });
}
