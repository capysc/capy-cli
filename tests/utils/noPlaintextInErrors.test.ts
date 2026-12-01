import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';

// CAP-980 (spec process doc §5.4): no secret value may reach an error, a crash, a JSON refusal or a Keep note.
// Each case runs in its own process (refusals and crashes exit), reads a planted .env the way the CLI does, then fails
// with the value inside the failure. The output must not hold any planted value. Every value is fake.
const PLANTED = {
  SESSION_SECRET: 'planted-session-secret-7Qx9',
  DATABASE_URL: 'postgres://app:PlantedDbPass42@db.internal:5432/app',
  OPAQUE_ID: 'Xq7pLm2v',
} as const;
const ENV = Object.entries(PLANTED).map(([k, v]) => `${k}="${v}"`).join('\n');
const SRC = join(__dirname, '../../src');

function run(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'capy-noplain-'));
  writeFileSync(join(dir, '.env'), ENV);
  const file = join(dir, 'probe.ts');
  writeFileSync(file, [
    `const { FileManager } = require(${JSON.stringify(join(SRC, 'files/fileManager.ts'))});`,
    `const { readFileSync } = require('fs');`,
    `const env = new FileManager(${JSON.stringify(dir)}).parseEnvContent(readFileSync(${JSON.stringify(join(dir, '.env'))}, 'utf8'));`,
    body,
  ].join('\n'));
  const r = spawnSync('bun', [file], { cwd: dir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  return `${r.stdout}\n${r.stderr}`;
}

function expectNoPlanted(output: string): void {
  for (const value of Object.values(PLANTED)) expect(output).not.toContain(value);
  expect(output).not.toContain('PlantedDbPass42');
}

describe('no plaintext in errors (CAP-980)', () => {
  test('a JSON refusal whose message quotes a value', () => {
    const out = run(`
      const { refuse } = require(${JSON.stringify(join(SRC, 'commands/refusal.ts'))});
      refuse(true, { code: 'SERVICE_ERROR', message: 'push failed for ' + env.SESSION_SECRET + ' and ' + env.SHORT_PIN, exitCode: 1, extra: { detail: env.DATABASE_URL } });
    `);
    expect(out).toContain('"code":"SERVICE_ERROR"');
    expectNoPlanted(out);
  });

  test('a terminal refusal', () => {
    const out = run(`
      const { refuse } = require(${JSON.stringify(join(SRC, 'commands/refusal.ts'))});
      refuse(false, { code: 'SERVICE_ERROR', message: 'bad ' + env.DATABASE_URL, lines: ['value ' + env.SESSION_SECRET], exitCode: 1 });
    `);
    expect(out).toContain('bad ');
    expectNoPlanted(out);
  });

  test('a thrown JSON.parse error on a value, through the error screen', () => {
    const out = run(`
      const { displayErrorAndExit } = require(${JSON.stringify(join(SRC, 'ui/errorScreen.ts'))});
      try { JSON.parse(env.SESSION_SECRET); } catch (e) { displayErrorAndExit(e); }
    `);
    expectNoPlanted(out);
  });

  test('a Keep note that carries a refusal message', () => {
    const out = run(`
      const { scrubbedForKeep } = require(${JSON.stringify(join(SRC, 'conversation/engine.ts'))});
      const body = { v: 1, turn: { kind: 'note', id: 'd-3', text: 'could not record ' + env.DATABASE_URL + ' ' + env.SESSION_SECRET } };
      console.log(JSON.stringify(scrubbedForKeep(body)));
    `);
    expect(out).toContain('"kind":"note"');
    expectNoPlanted(out);
  });

  test('a Keep question keeps its options even when an option equals an ordinary .env value', () => {
    const out = run(`
      const { scrubbedForKeep } = require(${JSON.stringify(join(SRC, 'conversation/engine.ts'))});
      env.NODE_ENV = 'development';
      const { rememberSecrets } = require(${JSON.stringify(join(SRC, 'utils/scrub.ts'))});
      rememberSecrets(['development']);
      const body = { v: 1, turn: { kind: 'question', id: 'q-1', fields: [{ id: 'branch', options: [{ value: 'development' }] }] } };
      console.log(JSON.stringify(scrubbedForKeep(body)));
    `);
    expect(out).toContain('"value":"development"');
  });

  test('a value only ever decrypted (never in the .env) is scrubbed too', () => {
    const out = run(`
      const { Encryptor } = require(${JSON.stringify(join(SRC, 'crypto/encryptor.ts'))});
      const { FileManager: FM } = require(${JSON.stringify(join(SRC, 'files/fileManager.ts'))});
      const { refuse } = require(${JSON.stringify(join(SRC, 'commands/refusal.ts'))});
      const key = Encryptor.generateKey ? Encryptor.generateKey() : 'a'.repeat(64);
      const plain = new FM().decryptValue(Encryptor.encrypt('only-decrypted-value-9Zk', key), key);
      refuse(true, { code: 'SERVICE_ERROR', message: 'rejected ' + plain + ' with key ' + key, exitCode: 1 });
    `);
    expect(out).toContain('SERVICE_ERROR');
    expect(out).not.toContain('only-decrypted-value-9Zk');
  });
});
