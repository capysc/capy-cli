import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createCipheriv, createHash, randomBytes, hkdfSync } from 'crypto';
import { createServer, Server } from 'http';
import {
  generateDeployId,
  generateInnerSecret,
  encryptEnvBlob,
  buildSecretsBlob,
} from '../../src/crypto/deployCrypto';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

const TEST_DIR = join(tmpdir(), `capy-run-test-${process.pid}`);
const IV_LENGTH = 12;
const KEY_LENGTH = 32;
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

function deriveResourceId(key: string, varName: string): string {
  const hash = createHash('sha256').update(`${key}:${varName}`).digest();
  let id = '';
  for (let i = 0; i < 5; i++) id += ALPHABET[hash[i] % ALPHABET.length];
  return id;
}

function encrypt(value: string, key: string, varName: string = 'SECRET'): string {
  const derivedKey = createHash('sha256').update(key).digest().subarray(0, KEY_LENGTH);
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv('aes-256-gcm', derivedKey, iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf-8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const combined = Buffer.concat([iv, encrypted, authTag]);
  const resourceId = deriveResourceId(key, varName);
  return `capy:${resourceId}:${combined.toString('base64')}`;
}

/**
 * Run `capy run` via the built CLI entry point in a subprocess.
 *
 * Async (Promise-based) rather than spawnSync because deployed-mode tests run
 * a fake HTTP server in the test's own event loop — spawnSync would block
 * that loop and the server could never answer the subprocess's fetch.
 */
function capy(
  args: string[],
  opts: { cwd?: string; env?: Record<string, string> } = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const cliPath = join(__dirname, '../../dist/index.js');
  const { spawn } = require('child_process');

  // The prod entrypoint pins itself to api.capy.sc and ignores an ambient
  // CAPY_API_URL (src/config/prodPins.ts), so a test that needs to reach its
  // fake service retargets the binary the way a BYOC operator does: a profile
  // on disk, under a throwaway HOME. That keeps this suite pointed at the
  // mechanism that is still supported, instead of the one that was removed.
  const { CAPY_API_URL: fakeServiceUrl, ...restEnv } = opts.env ?? {};
  const fakeHome = mkdtempSync(join(tmpdir(), 'capy-run-home-'));
  if (fakeServiceUrl) {
    mkdirSync(join(fakeHome, '.capy'), { recursive: true });
    writeFileSync(
      join(fakeHome, '.capy', 'config.json'),
      JSON.stringify({ default: 'test', profiles: { test: { url: fakeServiceUrl } } }),
    );
  }

  return new Promise((resolve) => {
    const child = spawn('node', [cliPath, 'run', ...args], {
      cwd: opts.cwd ?? TEST_DIR,
      // HOME redirect also keeps these runs off the developer's real ~/.capy.
      env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, ...restEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));

    const killer = setTimeout(() => child.kill('SIGKILL'), 15000);
    child.on('close', (code: number | null) => {
      clearTimeout(killer);
      resolve({ stdout, stderr, exitCode: code ?? 1 });
    });
    child.on('error', () => {
      clearTimeout(killer);
      resolve({ stdout, stderr, exitCode: 1 });
    });
  });
}

// ---------------------------------------------------------------------------
// Setup / Teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  mkdirSync(TEST_DIR, { recursive: true });
});

afterEach(() => {
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('capy run', () => {
  test('passes plaintext env vars through unchanged', async () => {
    writeFileSync(join(TEST_DIR, '.env'), 'PLAIN_VAR=hello-world\n');

    const result = await capy(['--', 'node', '-e', 'console.log(process.env.PLAIN_VAR)']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('hello-world');
  });

  test('forwards subprocess exit code', async () => {
    const result = await capy(['--', 'node', '-e', 'process.exit(42)']);
    expect(result.exitCode).toBe(42);
  });

  test('exits 1 with usage message when no args given', async () => {
    const result = await capy([]);
    expect(result.exitCode).not.toBe(0);
  });

  test('exits 1 with clean error for nonexistent command', async () => {
    const result = await capy(['--', 'nonexistent-command-xyz']);
    expect(result.exitCode).toBe(1);
  });

  test('works with no .env file (passes process.env through)', async () => {
    // No .env written to TEST_DIR
    const result = await capy(['--', 'node', '-e', 'console.log("ok")']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('ok');
  });

  test('exits 1 with clean error when keep.lock is missing for encrypted values', async () => {
    const encValue = encrypt('secret', 'some-key', 'SECRET');
    writeFileSync(join(TEST_DIR, '.env'), `SECRET=${encValue}\n`);

    // No keep.lock → can't resolve project key via server.
    const result = await capy(['--', 'echo', 'should-not-reach']);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/not set up with Capy/);
  });

  test('.env with zero encrypted values needs no key', async () => {
    writeFileSync(join(TEST_DIR, '.env'), 'DB_HOST=localhost\nDB_PORT=5432\n');

    const result = await capy([
      '--', 'node', '-e',
      'console.log(process.env.DB_HOST + ":" + process.env.DB_PORT)',
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('localhost:5432');
  });

  test('fills ${NAME} references in .env values, the way a .env reader would', async () => {
    writeFileSync(join(TEST_DIR, '.env'), 'APP_NAME=Acme\nMAIL_FROM_NAME="${APP_NAME}"\nURL=https://${HOST_NAME}/x\nHOST_NAME=example.test\n');

    const result = await capy(['--', 'node', '-e', 'console.log(process.env.MAIL_FROM_NAME + "|" + process.env.URL)']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('Acme|https://example.test/x');
  });

  test('a reference resolves to the shell value when the shell overrides the name, and a shell value is never rewritten', async () => {
    writeFileSync(join(TEST_DIR, '.env'), 'APP_NAME=Acme\nMAIL_FROM_NAME=${APP_NAME}\nUNSET_REF=${CAPY_TEST_NOT_SET}\n');

    const result = await capy(
      ['--', 'node', '-e', 'console.log([process.env.MAIL_FROM_NAME, process.env.FROM_SHELL, process.env.UNSET_REF].join("|"))'],
      { env: { APP_NAME: 'FromShell', FROM_SHELL: '${APP_NAME}' } },
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('FromShell|${APP_NAME}|${CAPY_TEST_NOT_SET}');
  });
});

// ---------------------------------------------------------------------------
// Deployed-mode tests
//
// SECRETS_BLOB + PROJECT_KEY in process.env triggers the deployed path:
// parse blob, POST to /deploy/:id/decrypt to fetch service_key, derive
// DECRYPT_KEY = HKDF(pk || service_key, deployId, "capy:deploy:decrypt"),
// AES-256-GCM decrypt the env vars, spawn child.
// ---------------------------------------------------------------------------

function buildDeployedFixture(envVars: Record<string, string>) {
  const projectId = 'test-proj-' + randomBytes(4).toString('hex');
  const pk = randomBytes(32);
  const deployId = generateDeployId();

  const innerBlob = generateInnerSecret();
  const encryptedVars = encryptEnvBlob(envVars, pk, innerBlob, projectId, deployId);
  // Simulate KMS outer wrap as a passthrough (local dev KMS fallback path).
  // The fake server uses the same innerBlob bytes to derive service_key so
  // consumer-side derivation matches.
  const outerBlob = innerBlob;
  const secretsBlob = buildSecretsBlob(deployId, outerBlob, encryptedVars);

  const salt = projectId + deployId.toString('hex');
  const serviceKeyHex = Buffer.from(
    hkdfSync('sha256', Buffer.from(innerBlob, 'base64'), salt, 'capy:deploy:service-key', 32),
  ).toString('hex');

  return { projectId, pk, deployId, innerBlob, secretsBlob, serviceKeyHex };
}

/**
 * Starts a minimal HTTP server that answers POST /deploy/:id/decrypt with the
 * provided service_key. Returns { url, close }.
 */
async function startFakeService(serviceKeyHex: string): Promise<{ url: string; close: () => void; server: Server }> {
  const server = createServer((req, res) => {
    if (req.method === 'POST' && /^\/deploy\/[0-9a-f]+\/decrypt$/.test(req.url ?? '')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ service_key: serviceKeyHex }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('server failed to bind');
  const url = `http://127.0.0.1:${addr.port}`;
  return { url, close: () => server.close(), server };
}

describe('capy run (deployed mode)', () => {
  let fake: { url: string; close: () => void } | null = null;

  afterEach(() => {
    if (fake) {
      fake.close();
      fake = null;
    }
  });

  test('decrypts SECRETS_BLOB via fetched service_key and injects env', async () => {
    const envVars = { API_KEY: 'sk-test-xyz', DATABASE_URL: 'postgres://h/d' };
    const { pk, secretsBlob, serviceKeyHex } = buildDeployedFixture(envVars);
    fake = await startFakeService(serviceKeyHex);

    const result = await capy(['--', 'node', '-e', 'console.log(process.env.API_KEY, "|", process.env.DATABASE_URL)'], {
      env: {
        SECRETS_BLOB: secretsBlob,
        PROJECT_KEY: pk.toString('hex'),
        CAPY_API_URL: fake.url,
      },
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('sk-test-xyz | postgres://h/d');
  });

  test('writes .capy/next-env.js with decrypted keys', async () => {
    const envVars = { VERCEL_SECRET: 'v1', STRIPE: 'sk_1' };
    const { pk, secretsBlob, serviceKeyHex } = buildDeployedFixture(envVars);
    fake = await startFakeService(serviceKeyHex);

    const result = await capy(['--', 'node', '-e', 'console.log("ok")'], {
      env: {
        SECRETS_BLOB: secretsBlob,
        PROJECT_KEY: pk.toString('hex'),
        CAPY_API_URL: fake.url,
      },
    });
    expect(result.exitCode).toBe(0);

    const nextEnvPath = join(TEST_DIR, '.capy', 'next-env.js');
    expect(existsSync(nextEnvPath)).toBe(true);
    const content = readFileSync(nextEnvPath, 'utf-8');
    expect(content).toContain('"VERCEL_SECRET"');
    expect(content).toContain('"STRIPE"');
    expect(content).toContain('process.env["VERCEL_SECRET"]');
  });

  test('exits 1 if SECRETS_BLOB set but PROJECT_KEY missing', async () => {
    const result = await capy(['--', 'echo', 'unreached'], {
      env: { SECRETS_BLOB: 'anything', PROJECT_KEY: undefined as any },
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/must both be set/);
  });

  test('exits 1 if PROJECT_KEY set but SECRETS_BLOB missing', async () => {
    const result = await capy(['--', 'echo', 'unreached'], {
      env: { PROJECT_KEY: 'a'.repeat(64), SECRETS_BLOB: undefined as any },
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/must both be set/);
  });

  test('exits 1 with clean error when service is unreachable', async () => {
    const envVars = { X: 'y' };
    const { pk, secretsBlob } = buildDeployedFixture(envVars);
    // Point at a port nothing is listening on
    const result = await capy(['--', 'echo', 'unreached'], {
      env: {
        SECRETS_BLOB: secretsBlob,
        PROJECT_KEY: pk.toString('hex'),
        CAPY_API_URL: 'http://127.0.0.1:1',
      },
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/Cannot reach|Deploy decrypt failed/);
  });

  test('exits 1 with mismatch hint when deploy token is unknown (404)', async () => {
    const envVars = { X: 'y' };
    const { pk, secretsBlob } = buildDeployedFixture(envVars);
    // Service that 404s the decrypt route — simulates a token minted against
    // a different Capy service than the one the build is pointed at.
    const server = createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('server failed to bind');
    fake = { url: `http://127.0.0.1:${addr.port}`, close: () => server.close() };

    const result = await capy(['--', 'echo', 'unreached'], {
      env: {
        SECRETS_BLOB: secretsBlob,
        PROJECT_KEY: pk.toString('hex'),
        CAPY_API_URL: fake.url,
      },
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/not found on .* different Capy service/);
  });

  test('fills ${NAME} references inside decrypted values', async () => {
    const envVars = { APP_NAME: 'Acme', MAIL_FROM_NAME: '${APP_NAME}', VITE_APP_NAME: '${APP_NAME} web' };
    const { pk, secretsBlob, serviceKeyHex } = buildDeployedFixture(envVars);
    fake = await startFakeService(serviceKeyHex);

    const result = await capy(['--', 'node', '-e', 'console.log(process.env.MAIL_FROM_NAME + "|" + process.env.VITE_APP_NAME)'], {
      env: { SECRETS_BLOB: secretsBlob, PROJECT_KEY: pk.toString('hex'), CAPY_API_URL: fake.url },
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('Acme|Acme web');
  });

  test('a reference to the runtime key or blob is never filled in', async () => {
    const envVars = { PUBLIC_A: '${PROJECT_KEY}', PUBLIC_B: '${SECRETS_BLOB}', PUBLIC_C: '${_PROJECT_KEY}${_SECRETS_BLOB}' };
    const { pk, secretsBlob, serviceKeyHex } = buildDeployedFixture(envVars);
    fake = await startFakeService(serviceKeyHex);

    const result = await capy(
      ['--', 'node', '-e', 'console.log([process.env.PUBLIC_A, process.env.PUBLIC_B, process.env.PUBLIC_C].join("|"))'],
      { env: { SECRETS_BLOB: secretsBlob, PROJECT_KEY: pk.toString('hex'), CAPY_API_URL: fake.url } },
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('${PROJECT_KEY}|${SECRETS_BLOB}|${_PROJECT_KEY}${_SECRETS_BLOB}');
  });

  test('with a per-deploy key, references are filled in and the key and blob still never are', async () => {
    const envVars = { APP_NAME: 'Acme', FROM: '${APP_NAME}', PUBLIC_A: '${_DEPLOY_KEY}', PUBLIC_B: '${_SECRETS_BLOB}' };
    const { pk, secretsBlob, serviceKeyHex } = buildDeployedFixture(envVars);
    fake = await startFakeService(serviceKeyHex);

    const result = await capy(
      ['--', 'node', '-e', 'console.log([process.env.FROM, process.env.PUBLIC_A, process.env.PUBLIC_B].join("|"))'],
      { env: { _SECRETS_BLOB: secretsBlob, _DEPLOY_KEY: pk.toString('hex'), CAPY_API_URL: fake.url, APP_NAME: 'Stale' } },
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('Acme|${_DEPLOY_KEY}|${_SECRETS_BLOB}');
  });

  test('shell-set env overrides decrypted value (dotenv precedence)', async () => {
    const envVars = { OVERRIDDEN: 'from-secrets-blob' };
    const { pk, secretsBlob, serviceKeyHex } = buildDeployedFixture(envVars);
    fake = await startFakeService(serviceKeyHex);

    const result = await capy(['--', 'node', '-e', 'console.log(process.env.OVERRIDDEN)'], {
      env: {
        SECRETS_BLOB: secretsBlob,
        PROJECT_KEY: pk.toString('hex'),
        CAPY_API_URL: fake.url,
        OVERRIDDEN: 'from-shell',
      },
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('from-shell');
  });
});
