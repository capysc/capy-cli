import { afterEach, describe, expect, test } from 'bun:test';
import { forgetSecretsForTest, knownSecretsFromEnv, REDACTED, rememberSecrets, scrub, scrubError, scrubKnown, scrubValue } from '../../src/utils/scrub';

// CAP-980 (spec process doc §5.4): no plaintext material in any error, log line, JSON result or Keep note.
// Every value below is fake. Token-shaped ones are assembled at run time so no scanner mistakes them for real ones.
const STRIPE_LIKE = ['sk', 'live', '51FakeFakeFakeFake0000abcd'].join('_');
const GH_LIKE = ['ghp', '0123456789abcdefABCDEF0123456789abcd'].join('_');
const ENV = [
  'DATABASE_URL="postgres://app:Hunter2pass@db.internal:5432/app"',
  `STRIPE_SECRET_KEY=${STRIPE_LIKE}`,
  'OPENAI_API_KEY=sk-proj-FakeFakeFakeFakeFakeFake1234',
  'SESSION_SECRET=correct-horse-battery-staple',
  "SHORT_PIN='4821'",
  'PORT=3000',
].join('\n');

afterEach(() => forgetSecretsForTest());

describe('scrub (CAP-980)', () => {
  test('knownSecretsFromEnv reads every value, quotes removed', () => {
    expect(knownSecretsFromEnv(ENV)).toEqual([
      'postgres://app:Hunter2pass@db.internal:5432/app',
      STRIPE_LIKE,
      'sk-proj-FakeFakeFakeFakeFakeFake1234',
      'correct-horse-battery-staple',
      '4821',
      '3000',
    ]);
  });

  test('remembered values never survive, in any spelling', () => {
    rememberSecrets(knownSecretsFromEnv(ENV));
    const leaks = [
      'push failed: correct-horse-battery-staple was rejected',
      `Unexpected token 'c', "correct-horse-battery-staple" is not valid JSON`,
      JSON.stringify({ error: 'bad value "correct-horse-battery-staple\\n"' }),
      `GET /x?v=${encodeURIComponent('postgres://app:Hunter2pass@db.internal:5432/app')}`,
    ];
    for (const text of leaks) {
      const out = scrub(text);
      expect(out).not.toContain('correct-horse-battery-staple');
      expect(out).not.toContain('Hunter2pass');
    }
  });

  test('ordinary config values are not remembered: they are spelled like branches, hosts and service ids', () => {
    rememberSecrets(knownSecretsFromEnv('NODE_ENV=development\nREDIS_HOST=redis\nPORT=3000\nDEBUG=true\nAPP=localhost'));
    const text = 'branch development on redis:3000 (debug true, localhost)';
    expect(scrub(text)).toBe(text);
  });

  test('ordinary words and hex identifiers survive the shapes; a YAML password does not', () => {
    const text = 'token refreshed failed. Basic authentication required. Run `capy deploy revoke 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08` at 1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e.';
    expect(scrub(text)).toBe(text);
    expect(scrub('db:\n  password: hunter22')).toBe(`db:\n  password: ${REDACTED}`);
    expect(scrub('run `API_TOKEN=abcd1234 capy`')).toBe(`run \`API_TOKEN=${REDACTED} capy\``);
  });

  test('a short known value is only replaced as a whole word', () => {
    expect(scrub('listening on :30001 and 3000', ['3000'])).toBe(`listening on :30001 and ${REDACTED}`);
  });

  test('secret shapes are masked with no known value', () => {
    const text = [
      'Authorization: Bearer abcDEF123456789xyz',
      `token ${STRIPE_LIKE}`,
      `gh ${GH_LIKE}`,
      'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      'aws AKIAIOSFODNN7EXAMPLE',
      'url https://user:s3cretPass@example.com/path',
      'link https://keep.capy.sc/flow/conversation?id=1#k=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde',
      'API_TOKEN=whatever-value-here',
      '"client_secret": "zzzzzzzzzzzz"',
      '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----',
      'blob Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MEFCQ0RFRkdISUpL',
    ].join('\n');
    const out = scrub(text);
    for (const leak of ['abcDEF123456789xyz', 'sk_live_51', 'ghp_0123', 'eyJhbGci', 'AKIAIOSFODNN7EXAMPLE', 's3cretPass', 'AbCdEfGhIjKlMnOpQrStUvWxYz', 'whatever-value-here', 'zzzzzzzzzzzz', 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC', 'Zm9vYmFyYmF6']) {
      expect(out).not.toContain(leak);
    }
    expect(out).toContain('https://[redacted]@example.com/path');
    expect(out).toContain('API_TOKEN=[redacted]');
  });

  test('an env file pasted into an error keeps its names and loses its values', () => {
    const out = scrub(`could not parse:\n${ENV}`);
    expect(out).toContain('STRIPE_SECRET_KEY=[redacted]');
    expect(out).toContain('PORT=[redacted]');
    expect(out).not.toContain('correct-horse');
  });

  test('identifiers, codes, names, hosts and paths stay readable', () => {
    const text = 'AUTH_FAILED: project 7f3e9a2b-1c4d-4e5f-8a9b-0c1d2e3f4a5b branch main at /Users/v/Dev/capy-cli/src/commands/setup.ts (api.capy.sc) DEPLOY_TOKEN_REVOKED: run `capy deploy`';
    expect(scrub(text)).toBe(text);
  });

  test('scrubKnown leaves shapes alone (a QR data URI survives)', () => {
    const uri = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk';
    expect(scrubKnown(uri)).toBe(uri);
    rememberSecrets(['iVBORw0KGgoAAAANSUhEUg']);
    expect(scrubKnown(uri)).not.toContain('iVBORw0KGgoAAAANSUhEUg');
  });

  test('scrubError and scrubValue cover thrown errors and nested results', () => {
    rememberSecrets(['correct-horse-battery-staple']);
    expect(scrubError(new Error('value correct-horse-battery-staple bad'))).toBe(`value ${REDACTED} bad`);
    const err = Object.assign(new Error('x correct-horse-battery-staple'), { code: 'SERVICE_ERROR' });
    const out = scrubValue({ ok: false, details: [{ stderr: 'correct-horse-battery-staple' }], cause: err });
    expect(JSON.stringify(out)).not.toContain('correct-horse');
    expect((out as { cause: { code: string } }).cause.code).toBe('SERVICE_ERROR');
  });
});

describe('CAP-985: the process\'s own folder path is never scrubbed', () => {
  test('an .env value spelled like the folder name is kept inside the folder path and removed everywhere else', () => {
    const folder = process.cwd();
    const name = folder.split('/').filter((p) => p.length > 0).at(-1)!;
    // A slug long enough to be remembered, as DD_SERVICE=ferry-ops was.
    rememberSecrets([name]);
    const wait = `capy setup --wait --folder ${folder} --flow abc --json`;
    expect(scrub(wait)).toBe(wait);
    expect(scrubKnown(`service is ${name}`)).toBe(`service is ${REDACTED}`);
  });
});
