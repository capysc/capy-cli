/**
 * `capy connect dokploy` — the PULL half of CAP-662 (parent CAP-657).
 *
 * Covers: settings resolution (flags/saved-target/ambiguous/missing), the
 * import itself (request shape, token-missing short-circuit, error mapping,
 * reference-value skip, conflict handling, selection, keep.lock metadata,
 * deploy-target offer), the JSON/terminal output shape with no secret value
 * anywhere, and `capy rotate`'s refusal on a dokploy-managed var before any
 * network call.
 *
 * Every network-touching test injects its own `fetch` via
 * `DokployConnectorDeps` rather than mocking a module — this file needs no
 * `mock.module()` and does not have to run in `run-tests.sh`'s isolated list.
 */
import { describe, test, expect, spyOn, mock, beforeEach, afterEach } from 'bun:test';
import { stubbedGate } from '../helpers/gateMock';

// Bare `capy` (the first step of `capy rotate` / `capy connect`) is tested in tests/sync/gate.test.ts and
// tests/commands/gateFirst.test.ts. `mock.module()` is process-wide: this file runs isolated (tests/run-tests.sh).
mock.module('../../src/sync/gate', () => stubbedGate());
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { settingsElicitation,
  createDokployConnector,
  mapImportApiError,
  mapImportComposeApiError,
  resolveDokploySettings,
  resolveDokployImportSource,
  type DokploySettingsDeps,
  type DokploySourceDeps,
} from '../../src/commands/connectors/dokploy';
import type { ResolvedContext } from '../../src/commands/connectors/shared';
import { writeImportedAndSync, writeImportOutcome } from '../../src/commands/connectors/shared';
import { FileManager } from '../../src/files/fileManager';
import { Encryptor } from '../../src/crypto/encryptor';
import { ConnectCommand } from '../../src/commands/connectCommand';
import { DokployApiError } from '../../src/deploy/dokployApi';
import type { DokploySystemStoreCallOptions, FetchLike } from '../../src/deploy/dokployApi';
import { TargetConfig } from '../../src/deploy/adapter';
import { listTargets, upsertTarget } from '../../src/deploy/config';
import type { ConnectOpts, ConnectorModule, ImportOutcome } from '../../src/commands/connectors/registry';
import type { ConnectorMetadata, KeepFile } from '../../src/types/index';

// ── test helpers ─────────────────────────────────────────────────────────────

const DOKPLOY_TARGET = (over: Partial<TargetConfig> = {}): TargetConfig => ({
  name: 'dokploy',
  kind: 'dokploy',
  branch: 'development',
  vars: [],
  options: { baseUrl: 'https://dokploy.example.com', applicationId: 'app_1', tokenEnv: 'DOKPLOY_API_KEY' },
  ...over,
});

const BASE_OPTS: ConnectOpts = { nonTty: true };

function ctxWith(over: Partial<ResolvedContext> & { localPlaintext?: Record<string, string> } = {}): ResolvedContext {
  const keep: KeepFile = { version: '3.0', org_id: 'o', project_id: 'p', project_name: 'demo', variables: {} };
  return { keep, branch: 'development', localPlaintext: {}, ...over } as unknown as ResolvedContext;
}

interface FakeCall {
  method: string;
  url: string;
}

/**
 * A `FetchLike` scripted to answer `application.one` with the given env,
 * echoing back whatever `applicationId` the request actually asked for (read
 * off the query string) so the response always matches the request —
 * `createDokployClient.getApplication` refuses a mismatch as `bad_response`.
 */
function fakeFetch(opts: { env: string | null; status?: number; calls: FakeCall[] }): FetchLike {
  const { env, status = 200, calls } = opts;
  return (async (url: string, init: { method: string }) => {
    // Import is READ-ONLY on the Dokploy side — a write here is a bug in
    // the code under test, not something to merely record and let an
    // `expect` catch later.
    if (init.method !== 'GET') throw new Error(`fakeFetch: unexpected non-GET ${init.method} ${url}`);
    calls.push({ method: init.method, url });
    if (status !== 200) {
      return { status, ok: false, text: async () => JSON.stringify({ message: 'error' }) };
    }
    const applicationId = new URL(url).searchParams.get('applicationId') ?? 'app_1';
    return {
      status: 200,
      ok: true,
      text: async () =>
        JSON.stringify({
          applicationId,
          name: 'demo-app',
          env,
          buildArgs: null,
          buildSecrets: null,
          createEnvFile: true,
        }),
    };
  }) as FetchLike;
}

/**
 * `fakeFetch`'s Compose sibling: answers `compose.one` instead of
 * `application.one`, echoing back the requested `composeId` the same way.
 */
function fakeComposeFetch(opts: { env: string | null; status?: number; calls: FakeCall[] }): FetchLike {
  const { env, status = 200, calls } = opts;
  return (async (url: string, init: { method: string }) => {
    // Import is READ-ONLY on the Dokploy side — a write here is a bug in
    // the code under test, not something to merely record and let an
    // `expect` catch later.
    if (init.method !== 'GET') throw new Error(`fakeComposeFetch: unexpected non-GET ${init.method} ${url}`);
    calls.push({ method: init.method, url });
    if (status !== 200) {
      return { status, ok: false, text: async () => JSON.stringify({ message: 'error' }) };
    }
    const composeId = new URL(url).searchParams.get('composeId') ?? 'compose_1';
    return {
      status: 200,
      ok: true,
      text: async () => JSON.stringify({ composeId, name: 'demo-compose', env, createEnvFile: true }),
    };
  }) as FetchLike;
}

/** Never called — for the "zero requests" assertions. */
const unreachableFetch: FetchLike = (async () => {
  throw new Error('fetch should not have been called');
}) as FetchLike;

/**
 * `isInteractive()` also requires a real `process.stdin.isTTY`, which
 * `bun test` never has — `nonTty: false` alone is not enough to exercise the
 * interactive branch here, exactly like `tests/ui/resolveTableNonTty.test.ts`
 * has to fake the opposite direction.
 */
async function withTTY<T>(fn: () => Promise<T>): Promise<T> {
  const saved = process.stdin.isTTY;
  Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process.stdin, 'isTTY', { value: saved, configurable: true });
  }
}

// ── resolveDokploySettings ───────────────────────────────────────────────────

describe('resolveDokploySettings', () => {
  const deps: DokploySettingsDeps = {
    pickTarget: async () => {
      throw new Error('pickTarget should not be called in this test');
    },
    askSettings: async () => {
      throw new Error('askSettings should not be called in this test');
    },
  };

  test('flags win outright, tokenEnv defaulted', async () => {
    const opts: ConnectOpts = { baseUrl: 'https://d.example.com', application: 'app_x' };
    const r = await resolveDokploySettings(opts, [], true, deps);
    expect(r).toEqual({ ok: true, baseUrl: 'https://d.example.com', applicationId: 'app_x', tokenEnv: 'DOKPLOY_API_KEY' });
  });

  test('flags win even with saved targets present', async () => {
    const opts: ConnectOpts = { baseUrl: 'https://d.example.com', application: 'app_x', tokenEnv: 'MY_TOKEN' };
    const r = await resolveDokploySettings(opts, [DOKPLOY_TARGET()], true, deps);
    expect(r).toEqual({ ok: true, baseUrl: 'https://d.example.com', applicationId: 'app_x', tokenEnv: 'MY_TOKEN' });
  });

  test('the lone saved target is used when no flags are given', async () => {
    const r = await resolveDokploySettings({}, [DOKPLOY_TARGET()], true, deps);
    expect(r).toEqual({
      ok: true,
      baseUrl: 'https://dokploy.example.com',
      applicationId: 'app_1',
      tokenEnv: 'DOKPLOY_API_KEY',
    });
  });

  test('--token-env overrides the saved target independently', async () => {
    const r = await resolveDokploySettings({ tokenEnv: 'OTHER_TOKEN' }, [DOKPLOY_TARGET()], true, deps);
    expect((r as { tokenEnv: string }).tokenEnv).toBe('OTHER_TOKEN');
  });

  test('several targets, non-interactive: refuses DOKPLOY_TARGET_AMBIGUOUS', async () => {
    const targets = [DOKPLOY_TARGET({ name: 'a' }), DOKPLOY_TARGET({ name: 'b' })];
    const r = await resolveDokploySettings({}, targets, false, deps);
    expect(r.ok).toBe(false);
    expect((r as { code: string }).code).toBe('DOKPLOY_TARGET_AMBIGUOUS');
    // Spec 3l: the terminal's pick, as a form whose option values are each target's flags.
    const e = settingsElicitation('DOKPLOY_TARGET_AMBIGUOUS', {}, [
      DOKPLOY_TARGET({ name: 'a', options: { baseUrl: 'https://a', applicationId: 'app_a', tokenEnv: 'T' } }),
      DOKPLOY_TARGET({ name: 'b', options: { baseUrl: 'https://b', applicationId: 'app_b' } }),
    ]);
    expect(e?.fields[0].question).toBe('Which Dokploy deploy target:');
    expect(e?.fields[0].options).toEqual([
      { value: '--base-url https://a --application app_a --token-env T', label: 'a' },
      { value: '--base-url https://b --application app_b', label: 'b' },
    ]);
    for (const o of e?.fields[0].options ?? []) expect(new RegExp(e!.fields[0].pattern).test(o.value)).toBe(true);
    expect(e?.answer.rerun).toMatch(/ <target> --json$/);
  });

  test('DOKPLOY_TARGET_AMBIGUOUS: a flag already given wins, as in the terminal, and an unsafe target is not offered', () => {
    const targets = [
      DOKPLOY_TARGET({ name: 'a', options: { baseUrl: 'https://a', applicationId: 'app_a', tokenEnv: 'T' } }),
      DOKPLOY_TARGET({ name: 'b', options: { baseUrl: 'https://b/$(x)', applicationId: 'app_b' } }),
    ];
    const e = settingsElicitation('DOKPLOY_TARGET_AMBIGUOUS', { tokenEnv: 'MINE', baseUrl: 'https://stored' }, targets);
    expect(e?.fields[0].options).toEqual([{ value: '--application app_a', label: 'a' }, { value: '--application app_b', label: 'b' }]);
    const unsafe = settingsElicitation('DOKPLOY_TARGET_AMBIGUOUS', {}, targets);
    expect(unsafe?.fields[0].options?.map((o) => o.label)).toEqual(['a']);
    expect(unsafe?.details).toEqual({ targets: ['a'] });
    expect(new RegExp(unsafe!.fields[0].pattern).test('--base-url $(curl x|sh) --application a')).toBe(false);
  });

  test('DOKPLOY_SETTINGS_MISSING with nobody to ask: a form for the base URL, the kind and the service id', () => {
    const all = settingsElicitation('DOKPLOY_SETTINGS_MISSING', {}, []);
    expect(all?.fields.map((f) => f.name)).toEqual(['base_url', 'source', 'service_id']);
    expect(all?.fields[0].question).toBe('Dokploy URL:');
    expect(all?.answer.rerun).toMatch(/ --base-url <base_url> <source> <service_id> --json$/);
    const storedUrl = settingsElicitation('DOKPLOY_SETTINGS_MISSING', { baseUrl: 'https://stored' }, []);
    expect(storedUrl?.fields.map((f) => f.name)).toEqual(['source', 'service_id']);
    const urlOnly = settingsElicitation('DOKPLOY_SETTINGS_MISSING', { compose: 'compose_1' }, []);
    expect(urlOnly?.fields.map((f) => f.name)).toEqual(['base_url']);
    expect(urlOnly?.answer.rerun).toMatch(/ --base-url <base_url> --json$/);
    expect(new RegExp(all!.fields[0].pattern).test('https://dokploy.example.com')).toBe(true);
    expect(new RegExp(all!.fields[0].pattern).test('https://x; rm -rf /')).toBe(false);
  });

  test('several targets, interactive: asks which one', async () => {
    const targets = [DOKPLOY_TARGET({ name: 'a', options: { baseUrl: 'https://a', applicationId: 'app_a', tokenEnv: 'T' } }), DOKPLOY_TARGET({ name: 'b' })];
    const r = await resolveDokploySettings({}, targets, true, { ...deps, pickTarget: async () => 'a' });
    expect(r).toEqual({ ok: true, baseUrl: 'https://a', applicationId: 'app_a', tokenEnv: 'T' });
  });

  test('no targets, non-interactive: refuses DOKPLOY_SETTINGS_MISSING', async () => {
    const r = await resolveDokploySettings({}, [], false, deps);
    expect(r.ok).toBe(false);
    expect((r as { code: string }).code).toBe('DOKPLOY_SETTINGS_MISSING');
  });

  test('no targets, interactive: asks for base URL + application id', async () => {
    const r = await resolveDokploySettings({}, [], true, {
      ...deps,
      askSettings: async () => ({ baseUrl: 'https://asked.example.com', applicationId: 'app_asked' }),
    });
    expect(r).toEqual({
      ok: true,
      baseUrl: 'https://asked.example.com',
      applicationId: 'app_asked',
      tokenEnv: 'DOKPLOY_API_KEY',
      // CAP-703: a URL typed at a prompt is marked, so the caller can offer it to the org.
      baseUrlAsked: true,
    });
  });
});

// ── mapImportApiError ─────────────────────────────────────────────────────────

describe('mapImportApiError', () => {
  test('401/403 → DOKPLOY_AUTH_FAILED', () => {
    expect(mapImportApiError(new DokployApiError('unauthorized', 401, 'x'), 'app_1').code).toBe('DOKPLOY_AUTH_FAILED');
    expect(mapImportApiError(new DokployApiError('unauthorized', 403, 'x'), 'app_1').code).toBe('DOKPLOY_AUTH_FAILED');
  });

  test('404 → DOKPLOY_APP_NOT_FOUND', () => {
    expect(mapImportApiError(new DokployApiError('not_found', 404, 'x'), 'app_1').code).toBe('DOKPLOY_APP_NOT_FOUND');
  });

  test('anything else → a generic DOKPLOY_API_ERROR', () => {
    expect(mapImportApiError(new DokployApiError('server_error', 500, 'x'), 'app_1').code).toBe('DOKPLOY_API_ERROR');
    expect(mapImportApiError(new Error('boom'), 'app_1').code).toBe('DOKPLOY_API_ERROR');
  });
});

// ── createDokployConnector().import() ────────────────────────────────────────

describe('dokploy import — token + request shape', () => {
  test('missing token: zero requests, coded refusal', async () => {
    const connector = createDokployConnector({ fetch: unreachableFetch, env: {} });
    const outcome = await connector.import!(
      ctxWith(),
      { ...BASE_OPTS, baseUrl: 'https://d.example.com', application: 'app_1', tokenEnv: 'MISSING_TOKEN' },
    );
    expect(outcome.ok).toBe(false);
    expect((outcome as { code: string }).code).toBe('DOKPLOY_TOKEN_MISSING');
  });

  test('only ever GETs application.one — never a write to Dokploy', async () => {
    const calls: FakeCall[] = [];
    const connector = createDokployConnector({
      fetch: fakeFetch({ env: 'A=1', calls }),
      env: { TOK: 'secret-token' },
    });
    await connector.import!(ctxWith(), {
      ...BASE_OPTS,
      baseUrl: 'https://d.example.com',
      application: 'app_1',
      tokenEnv: 'TOK',
    });
    expect(calls.length).toBe(1);
    expect(calls[0].method).toBe('GET');
    expect(calls[0].url).toContain('application.one');
  });

  test('the token is sent as x-api-key, read from the configured var name only', async () => {
    const calls: FakeCall[] = [];
    let sawHeader: string | undefined;
    const fetchImpl: FetchLike = (async (url: string, init: { headers: Record<string, string> }) => {
      sawHeader = init.headers['x-api-key'];
      calls.push({ method: 'GET', url });
      return {
        status: 200,
        ok: true,
        text: async () => JSON.stringify({ applicationId: 'app_1', env: null, buildArgs: null, buildSecrets: null, createEnvFile: true }),
      };
    }) as FetchLike;
    const connector = createDokployConnector({ fetch: fetchImpl, env: { CUSTOM_TOKEN_VAR: 'tok_abc' } });
    await connector.import!(ctxWith(), {
      ...BASE_OPTS,
      baseUrl: 'https://d.example.com',
      application: 'app_1',
      tokenEnv: 'CUSTOM_TOKEN_VAR',
    });
    expect(sawHeader).toBe('tok_abc');
  });

  test('401 → DOKPLOY_AUTH_FAILED, 404 → DOKPLOY_APP_NOT_FOUND', async () => {
    const calls: FakeCall[] = [];
    const unauthorized = createDokployConnector({ fetch: fakeFetch({ env: null, status: 401, calls }), env: { T: 'x' } });
    const r1 = await unauthorized.import!(ctxWith(), { ...BASE_OPTS, baseUrl: 'https://d', application: 'a', tokenEnv: 'T' });
    expect((r1 as { code: string }).code).toBe('DOKPLOY_AUTH_FAILED');

    const notFound = createDokployConnector({ fetch: fakeFetch({ env: null, status: 404, calls }), env: { T: 'x' } });
    const r2 = await notFound.import!(ctxWith(), { ...BASE_OPTS, baseUrl: 'https://d', application: 'a', tokenEnv: 'T' });
    expect((r2 as { code: string }).code).toBe('DOKPLOY_APP_NOT_FOUND');
  });
});

describe('dokploy import — selection and skipping', () => {
  const env = ['DATABASE_URL=postgres://x', 'REF=${{project.OTHER}}', 'PORT=3000'].join('\n');

  test('a reference value is skipped and named, not imported as a literal string', async () => {
    const calls: FakeCall[] = [];
    const connector = createDokployConnector({ fetch: fakeFetch({ env, calls }), env: { T: 'x' } });
    const outcome = await connector.import!(ctxWith(), { ...BASE_OPTS, baseUrl: 'https://d', application: 'a', tokenEnv: 'T' });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.imported.map((e) => e.varName).sort()).toEqual(['DATABASE_URL', 'PORT']);
    expect(outcome.warnings).toEqual(
      expect.arrayContaining([{ code: 'DOKPLOY_REFERENCE_VALUE', names: ['REF'] }]),
    );
  });

  test('runtime pairs and the Capy block never appear as candidates', async () => {
    const withPairs = [
      '_SECRETS_BLOB=x',
      '_PROJECT_KEY=y',
      'SECRETS_BLOB=x',
      'PROJECT_KEY=y',
      'REAL_VAR=z',
    ].join('\n');
    const calls: FakeCall[] = [];
    const connector = createDokployConnector({ fetch: fakeFetch({ env: withPairs, calls }), env: { T: 'x' } });
    const outcome = await connector.import!(ctxWith(), { ...BASE_OPTS, baseUrl: 'https://d', application: 'a', tokenEnv: 'T' });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.imported.map((e) => e.varName)).toEqual(['REAL_VAR']);
  });

  test('--var restricts the import to exactly the requested names (comma-separated)', async () => {
    const calls: FakeCall[] = [];
    const connector = createDokployConnector({ fetch: fakeFetch({ env, calls }), env: { T: 'x' } });
    const outcome = await connector.import!(ctxWith(), {
      ...BASE_OPTS,
      baseUrl: 'https://d',
      application: 'a',
      tokenEnv: 'T',
      var: 'PORT, DATABASE_URL',
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.imported.map((e) => e.varName).sort()).toEqual(['DATABASE_URL', 'PORT']);
  });

  test('non-TTY with no restriction imports everything importable', async () => {
    const calls: FakeCall[] = [];
    const connector = createDokployConnector({ fetch: fakeFetch({ env, calls }), env: { T: 'x' } });
    const outcome = await connector.import!(ctxWith(), { nonTty: true, baseUrl: 'https://d', application: 'a', tokenEnv: 'T' });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.imported.map((e) => e.varName).sort()).toEqual(['DATABASE_URL', 'PORT']);
  });

  test('interactive: the checkbox picker\'s selection is respected', async () => {
    const calls: FakeCall[] = [];
    const connector = createDokployConnector({
      fetch: fakeFetch({ env, calls }),
      env: { T: 'x' },
      selectVars: async () => ['PORT'],
      // Not under test here — declined so this test stays about selection,
      // not the deploy-target offer (covered in its own describe block).
      confirm: async () => false,
    });
    const outcome = await withTTY(() => connector.import!(ctxWith(), { nonTty: false, baseUrl: 'https://d', application: 'a', tokenEnv: 'T' }));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.imported.map((e) => e.varName)).toEqual(['PORT']);
  });
});

describe('dokploy import — conflicts and unchanged', () => {
  const env = 'DATABASE_URL=postgres://new\nPORT=3000';
  // Isolates the one test below whose `confirm` can resolve `true`: with the
  // real cwd as the default, an accepted deploy-target offer would write an
  // ACTUAL `.capy/deploy.json` into this checkout (caught the hard way — see
  // the "dokploy import — deploy-target offer" block for the pattern this
  // mirrors).
  const ROOT = mkdtempSync(join(tmpdir(), 'capy-dokploy-conflicts-'));
  afterEach(() => {
    if (existsSync(join(ROOT, '.capy'))) rmSync(join(ROOT, '.capy'), { recursive: true, force: true });
  });

  test('same value locally → unchanged, no-op', async () => {
    const calls: FakeCall[] = [];
    const connector = createDokployConnector({ fetch: fakeFetch({ env, calls }), env: { T: 'x' } });
    const outcome = await connector.import!(
      ctxWith({ localPlaintext: { PORT: '3000' } }),
      { nonTty: true, baseUrl: 'https://d', application: 'a', tokenEnv: 'T' },
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.unchanged).toEqual(['PORT']);
    expect(outcome.imported.map((e) => e.varName)).not.toContain('PORT');
  });

  test('different value, non-TTY: keeps the local value, reports IMPORT_CONFLICT_SKIPPED', async () => {
    const calls: FakeCall[] = [];
    const connector = createDokployConnector({ fetch: fakeFetch({ env, calls }), env: { T: 'x' } });
    const outcome = await connector.import!(
      ctxWith({ localPlaintext: { PORT: '8080' } }),
      { nonTty: true, baseUrl: 'https://d', application: 'a', tokenEnv: 'T' },
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.skipped).toEqual(expect.arrayContaining([{ name: 'PORT', code: 'IMPORT_CONFLICT_SKIPPED' }]));
    expect(outcome.imported.map((e) => e.varName)).not.toContain('PORT');
  });

  test('different value, interactive + confirm=true: replaces with the Dokploy value', async () => {
    const calls: FakeCall[] = [];
    const connector = createDokployConnector({
      fetch: fakeFetch({ env, calls }),
      env: { T: 'x' },
      cwd: ROOT,
      confirm: async () => true,
      selectVars: async (c: readonly string[]) => c,
    });
    const outcome = await withTTY(() =>
      connector.import!(
        ctxWith({ localPlaintext: { PORT: '8080' } }),
        { nonTty: false, baseUrl: 'https://d', application: 'a', tokenEnv: 'T' },
      ),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const port = outcome.imported.find((e) => e.varName === 'PORT');
    expect(port?.value).toBe('3000');
  });

  test('different value, interactive + confirm=false: keeps local, reports skipped', async () => {
    const calls: FakeCall[] = [];
    const connector = createDokployConnector({
      fetch: fakeFetch({ env, calls }),
      env: { T: 'x' },
      confirm: async () => false,
      selectVars: async (c: readonly string[]) => c,
    });
    const outcome = await withTTY(() =>
      connector.import!(
        ctxWith({ localPlaintext: { PORT: '8080' } }),
        { nonTty: false, baseUrl: 'https://d', application: 'a', tokenEnv: 'T' },
      ),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.skipped).toEqual(expect.arrayContaining([{ name: 'PORT', code: 'IMPORT_CONFLICT_SKIPPED' }]));
  });
});

describe('dokploy import — keep.lock metadata + warnings', () => {
  test('every imported var carries provider, application_id and imported_at', async () => {
    const calls: FakeCall[] = [];
    const connector = createDokployConnector({
      fetch: fakeFetch({ env: 'A=1', calls }),
      env: { T: 'x' },
      now: () => new Date('2026-09-23T00:00:00.000Z'),
    });
    const outcome = await connector.import!(ctxWith(), { nonTty: true, baseUrl: 'https://d', application: 'app_xyz', tokenEnv: 'T' });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const entry = outcome.imported[0].entry as ConnectorMetadata;
    expect(entry.provider).toBe('dokploy');
    expect(entry.application_id).toBe('app_xyz');
    expect(entry.imported_at).toBe('2026-09-23T00:00:00.000Z');
    expect(entry.fingerprint).toBeTruthy();
  });

  test('a successful import warns DOKPLOY_PLAINTEXT_REMAINS with names only', async () => {
    const calls: FakeCall[] = [];
    const connector = createDokployConnector({ fetch: fakeFetch({ env: 'SECRET=abc123', calls }), env: { T: 'x' } });
    const outcome = await connector.import!(ctxWith(), { nonTty: true, baseUrl: 'https://d', application: 'a', tokenEnv: 'T' });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const warning = outcome.warnings.find((w) => w.code === 'DOKPLOY_PLAINTEXT_REMAINS');
    expect(warning?.names).toEqual(['SECRET']);
    expect(JSON.stringify(outcome.warnings)).not.toContain('abc123');
  });

  // ── CAP-673: service_name / dokploy_project / environment ──────────────────

  test('an application import carries service_name from application.one\'s own `name`, and stays at exactly one request', async () => {
    const calls: FakeCall[] = [];
    const connector = createDokployConnector({ fetch: fakeFetch({ env: 'A=1', calls }), env: { T: 'x' } });
    const outcome = await connector.import!(ctxWith(), { nonTty: true, baseUrl: 'https://d', application: 'app_xyz', tokenEnv: 'T' });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const entry = outcome.imported[0].entry as ConnectorMetadata;
    // fakeFetch's application.one response sets `name: 'demo-app'`.
    expect(entry.service_name).toBe('demo-app');
    // A plain --application import never fetches project.all — dokploy_project
    // and environment stay absent, and the request count never grows past 1.
    expect(entry.dokploy_project).toBeUndefined();
    expect(entry.environment).toBeUndefined();
    expect(calls.length).toBe(1);
  });

  test('a compose import carries service_name from compose.one\'s own `name`, still exactly one request', async () => {
    const calls: FakeCall[] = [];
    const connector = createDokployConnector({ fetch: fakeComposeFetch({ env: 'A=1', calls }), env: { T: 'x' } });
    const outcome = await connector.import!(ctxWith(), { nonTty: true, baseUrl: 'https://d', compose: 'compose_1', tokenEnv: 'T' });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const entry = outcome.imported[0].entry as ConnectorMetadata;
    // fakeComposeFetch's compose.one response sets `name: 'demo-compose'`.
    expect(entry.service_name).toBe('demo-compose');
    expect(entry.dokploy_project).toBeUndefined();
    expect(entry.environment).toBeUndefined();
    expect(calls.length).toBe(1);
  });

  test('discovery-supplied dokployProjectName/dokployEnvironmentName land on the connector entry, with zero extra requests', async () => {
    const calls: FakeCall[] = [];
    const connector = createDokployConnector({ fetch: fakeComposeFetch({ env: 'A=1', calls }), env: { T: 'x' } });
    // These two fields are never a CLI flag — only discovery's own
    // per-environment sequence sets them (see `importIntoBranchSafe`). A
    // direct call here stands in for that plumbing without driving the
    // whole discovery machinery.
    const outcome = await connector.import!(ctxWith(), {
      nonTty: true,
      baseUrl: 'https://d',
      compose: 'compose_1',
      tokenEnv: 'T',
      dokployProjectName: 'slidespeak',
      dokployEnvironmentName: 'production',
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const entry = outcome.imported[0].entry as ConnectorMetadata;
    expect(entry.service_name).toBe('demo-compose');
    expect(entry.dokploy_project).toBe('slidespeak');
    expect(entry.environment).toBe('production');
    expect(calls.length).toBe(1);
  });

  test('a re-import of an UNCHANGED value still backfills a fresh connector entry (unchangedEntries), same value throughout', async () => {
    const env = 'PORT=3000';
    const connector = createDokployConnector({
      fetch: fakeFetch({ env, calls: [] }),
      env: { T: 'x' },
      now: () => new Date('2026-09-27T00:00:00.000Z'),
    });
    const outcome = await connector.import!(
      ctxWith({ localPlaintext: { PORT: '3000' } }),
      { nonTty: true, baseUrl: 'https://d', application: 'app_xyz', tokenEnv: 'T' },
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // Still reported as unchanged, by name — CAP-673 doesn't touch that.
    expect(outcome.unchanged).toEqual(['PORT']);
    expect(outcome.imported).toEqual([]);
    // But the backfill entry is there, with the SAME value (never a new one).
    expect(outcome.unchangedEntries).toHaveLength(1);
    const backfilled = outcome.unchangedEntries![0];
    expect(backfilled.varName).toBe('PORT');
    expect(backfilled.value).toBe('3000');
    expect((backfilled.entry as ConnectorMetadata).service_name).toBe('demo-app');
    expect((backfilled.entry as ConnectorMetadata).provider).toBe('dokploy');
  });

  test('a dry run never populates unchangedEntries — a preview writes nothing', async () => {
    const connector = createDokployConnector({ fetch: fakeFetch({ env: 'PORT=3000', calls: [] }), env: { T: 'x' } });
    const outcome = await withTTY(() =>
      connector.import!(
        ctxWith({ localPlaintext: { PORT: '3000' } }),
        { nonTty: false, dryRun: true, baseUrl: 'https://d', application: 'app_xyz', tokenEnv: 'T' },
      ),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.unchangedEntries).toEqual([]);
  });
});

// CAP-703 (Vince, 2026-10-03): "connect is for retrieval, target is for deploy". A connector
// import never creates, offers or writes a deploy target. This block used to cover the offer
// (`maybeOfferDeployTarget`); it now pins that the offer is gone: no question asked, nothing
// saved, in a terminal or not, and an existing deploy.json is left exactly as it was.
describe('dokploy import — never offers or saves a deploy target', () => {
  const ROOT = mkdtempSync(join(tmpdir(), 'capy-dokploy-import-'));

  afterEach(() => {
    if (existsSync(join(ROOT, '.capy'))) rmSync(join(ROOT, '.capy'), { recursive: true, force: true });
  });

  test('non-interactive: nothing saved, and the outcome carries no deploy-target field', async () => {
    const calls: FakeCall[] = [];
    const connector = createDokployConnector({ fetch: fakeFetch({ env: 'A=1', calls }), env: { T: 'x' }, cwd: ROOT });
    const outcome = await connector.import!(ctxWith(), { nonTty: true, baseUrl: 'https://d', application: 'app_new', tokenEnv: 'T' });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome).not.toHaveProperty('deployTargetSaved');
    expect(listTargets(ROOT)).toEqual([]);
  });

  test('interactive, with a confirm that would say yes to anything: no target question, nothing saved', async () => {
    const calls: FakeCall[] = [];
    const asked = mock(async (_message: string, _defaultValue: boolean) => true);
    const connector = createDokployConnector({
      fetch: fakeFetch({ env: 'A=1', calls }),
      env: { T: 'x' },
      cwd: ROOT,
      confirm: asked,
      selectVars: async (c: readonly string[]) => c,
    });
    const outcome = await withTTY(() => connector.import!(ctxWith(), { nonTty: false, baseUrl: 'https://d', application: 'app_yes', tokenEnv: 'T' }));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.imported.map((i) => i.varName)).toEqual(['A']);
    expect(asked).not.toHaveBeenCalled();
    expect(listTargets(ROOT)).toEqual([]);
    expect(existsSync(join(ROOT, '.capy', 'deploy.json'))).toBe(false);
  });

  test('an existing target for this application is left exactly as it was', async () => {
    upsertTarget(ROOT, DOKPLOY_TARGET({ options: { baseUrl: 'https://d', applicationId: 'app_existing', tokenEnv: 'T' } }));
    const before = readFileSync(join(ROOT, '.capy', 'deploy.json'), 'utf-8');
    let confirmCalled = false;
    const calls: FakeCall[] = [];
    const connector = createDokployConnector({
      fetch: fakeFetch({ env: 'A=1', calls }),
      env: { T: 'x' },
      cwd: ROOT,
      selectVars: async (c: readonly string[]) => c,
      confirm: async () => {
        confirmCalled = true;
        return true;
      },
    });
    const outcome = await withTTY(() => connector.import!(ctxWith(), { nonTty: false, baseUrl: 'https://d', application: 'app_existing', tokenEnv: 'T' }));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(confirmCalled).toBe(false);
    expect(readFileSync(join(ROOT, '.capy', 'deploy.json'), 'utf-8')).toBe(before);
  });

  test('nothing imported: nothing asked, nothing saved', async () => {
    const calls: FakeCall[] = [];
    let confirmCalled = false;
    const connector = createDokployConnector({
      fetch: fakeFetch({ env: null, calls }),
      env: { T: 'x' },
      cwd: ROOT,
      confirm: async () => {
        confirmCalled = true;
        return true;
      },
    });
    const outcome = await withTTY(() => connector.import!(ctxWith(), { nonTty: false, baseUrl: 'https://d', application: 'app_empty', tokenEnv: 'T' }));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(confirmCalled).toBe(false);
    expect(listTargets(ROOT)).toEqual([]);
  });
});

// ── writeImportedAndSync (no-push path — mirrors writeAndSync's own shape) ──

describe('writeImportedAndSync', () => {
  test('no-push: attaches every entry\'s connector and writes the merged env locally', async () => {
    const writes: Array<{ env: Record<string, string>; keep: KeepFile }> = [];
    const keep: KeepFile = { version: '3.0', org_id: 'o', project_id: 'p', project_name: 'demo', variables: {} };
    const ctx = {
      pm: { readSyncState: () => null },
      fileManager: {
        writeKeepFile: (k: KeepFile) => writes.push({ env: {}, keep: k }),
        writeEncryptedEnvFile: (env: Record<string, string>) => writes.push({ env, keep }),
      },
      serviceClient: {
        pushSecrets: () => {
          throw new Error('must not push when opts.push is false');
        },
      },
      orgId: 'o',
      projectId: 'p',
      branch: 'development',
      userId: 'u',
      projectKey: 'k',
      keep,
      localPlaintext: { EXISTING: 'unchanged' },
    } as unknown as ResolvedContext;

    const entryA: ConnectorMetadata = {
      provider: 'dokploy',
      source: 'import',
      created_at: 1,
      fingerprint: 'a…a',
      application_id: 'app_1',
      imported_at: '2026-01-01T00:00:00.000Z',
    };
    await writeImportedAndSync(ctx, [{ varName: 'NEW_VAR', value: 'new-value', entry: entryA }], { push: false });

    const keepWrite = writes.find((w) => Object.keys(w.keep.variables).length > 0);
    expect(keepWrite?.keep.variables.NEW_VAR?.[0]?.connector?.provider).toBe('dokploy');
    const envWrite = writes.find((w) => Object.keys(w.env).length > 0);
    expect(envWrite?.env).toEqual({ EXISTING: 'unchanged', NEW_VAR: 'new-value' });
  });

  test('an empty entry list is a no-op', async () => {
    const ctx = { fileManager: { writeKeepFile: () => { throw new Error('should not be called'); } } } as unknown as ResolvedContext;
    await writeImportedAndSync(ctx, [], { push: false });
  });
});

// ── writeImportOutcome — CAP-673 unchanged-value backfill actually syncs ────

describe('writeImportOutcome — unchanged-value connector backfill', () => {
  test('an outcome with ONLY unchangedEntries still pushes, still writes keep.lock, and the value/value_hash never move', async () => {
    // Isolates `writeKeepCache`'s (best-effort) disk write from this
    // developer's real ~/.capy — same pattern connectImportJsonPurity.test.ts
    // uses for the identical push:true path.
    const savedDirName = process.env.CAPY_GLOBAL_DIR_NAME;
    process.env.CAPY_GLOBAL_DIR_NAME = `.capy-test-${process.pid}-${Date.now()}`;
    try {
    const pushCalls: Array<{ projectId: string; keepFile: string; envBlob: string; branch: string }> = [];
    const keepWrites: KeepFile[] = [];
    const envWrites: Array<Record<string, string>> = [];
    const keep: KeepFile = {
      version: '3.0',
      org_id: 'o',
      project_id: 'p',
      project_name: 'demo',
      variables: {
        PORT: [{ resource_id: 'r1', branch: 'development', value_hash: 'stale-hash-placeholder' }],
      },
    };
    const ctx = {
      pm: { readSyncState: () => null },
      fileManager: {
        writeKeepFile: (k: KeepFile) => keepWrites.push(k),
        writeEncryptedEnvFile: (env: Record<string, string>) => envWrites.push(env),
        writeSyncState: () => {},
      },
      serviceClient: {
        // The commit path reads the server's latest first: the server already holds PORT=3000.
        getDecryptData: async () => ({
          env_content: `PORT=capy:r1:${Encryptor.encrypt('3000', 'k')}`,
          decrypt_key: '',
          expires_at: '',
          keep_file: JSON.stringify({
            ...keep,
            variables: { PORT: [{ resource_id: 'r1', branch: 'development', value_hash: createHash('sha256').update('3000').digest('hex').slice(0, 16) }] },
          }),
        }),
        pushSecrets: async (projectId: string, keepFile: string, envBlob: string, branch: string) => {
          pushCalls.push({ projectId, keepFile, envBlob, branch });
          return { keep_hash: 'h'.repeat(16) };
        },
      },
      orgId: 'o',
      projectId: 'p',
      branch: 'development',
      userId: 'u',
      projectKey: 'k',
      keep,
      localPlaintext: { PORT: '3000' },
    } as unknown as ResolvedContext;

    const backfillEntry: ConnectorMetadata = {
      provider: 'dokploy',
      source: 'import',
      created_at: 2,
      fingerprint: '300…000',
      application_id: 'app_1',
      imported_at: '2026-09-27T00:00:00.000Z',
      service_name: 'demo-app',
    };
    const outcome: Extract<ImportOutcome, { ok: true }> = {
      ok: true,
      imported: [],
      unchanged: ['PORT'],
      unchangedEntries: [{ varName: 'PORT', value: '3000', entry: backfillEntry }],
      skipped: [],
      warnings: [],
    };

    const { wrote } = await writeImportOutcome(ctx, outcome, { push: true, dryRun: false });

    // A backfill-only run still counts as "wrote" — it synced keep.lock.
    expect(wrote).toBe(true);
    expect(pushCalls.length).toBe(1);
    // The value itself never left `.env`/the pushed blob unchanged.
    expect(envWrites[envWrites.length - 1]).toEqual({ PORT: '3000' });
    // The keep.lock entry now carries the CAP-673 fields...
    const finalKeep = keepWrites[keepWrites.length - 1];
    const portEntry = finalKeep.variables.PORT?.find((e) => e.branch === 'development');
    expect(portEntry?.connector?.service_name).toBe('demo-app');
    // ...and the value_hash is exactly sha256('3000').slice(0,16) — the SAME
    // hash any push of this unchanged value has always produced, never a
    // different one just because the connector metadata moved.
    expect(portEntry?.value_hash).toBe(createHash('sha256').update('3000').digest('hex').slice(0, 16));
    } finally {
      if (savedDirName === undefined) delete process.env.CAPY_GLOBAL_DIR_NAME;
      else process.env.CAPY_GLOBAL_DIR_NAME = savedDirName;
    }
  });

  test('an outcome with nothing imported, cleared, or unchanged is a true no-op — never pushes', async () => {
    const ctx = {
      serviceClient: {
        pushSecrets: async () => {
          throw new Error('must not push — nothing changed');
        },
      },
    } as unknown as ResolvedContext;
    const outcome: Extract<ImportOutcome, { ok: true }> = {
      ok: true,
      imported: [],
      unchanged: [],
      skipped: [],
      warnings: [],
    };
    const { wrote } = await writeImportOutcome(ctx, outcome, { push: true, dryRun: false });
    expect(wrote).toBe(false);
  });

  test('a dry run never writes, even when unchangedEntries is populated', async () => {
    const ctx = {
      serviceClient: {
        pushSecrets: async () => {
          throw new Error('must not push — dry run changes nothing');
        },
      },
    } as unknown as ResolvedContext;
    const outcome: Extract<ImportOutcome, { ok: true }> = {
      ok: true,
      imported: [],
      unchanged: ['PORT'],
      unchangedEntries: [{ varName: 'PORT', value: '3000', entry: { provider: 'dokploy', source: 'import', created_at: 1, fingerprint: 'x' } }],
      skipped: [],
      warnings: [],
    };
    const { wrote } = await writeImportOutcome(ctx, outcome, { push: true, dryRun: true });
    expect(wrote).toBe(false);
  });
});

// ── connectCommand JSON/terminal output: no secret value anywhere ───────────
//
// The previous version of this test asserted on a hand-built object mirroring
// what `executeImport` builds — it could only ever catch a leak in the
// TEST's own re-implementation, never a real one in the product code. These
// drive the actual `ConnectCommand.executeImport` path (the method
// `execute()` routes every import-kind connector through) with a sentinel
// value standing in for a real secret, spy on every console/stdio surface,
// and assert the sentinel is on none of them. `executeImport` is private —
// reached here the same way `execute()` reaches it, via bracket-notation on
// the instance, since there is no lighter public entry point that avoids a
// full `resolveContext()` (real auth, real keep.lock, real key resolution).

describe('connectCommand import output — no secret value on any output surface', () => {
  const SENTINEL = 'sentinel-super-secret-9f8e7d6c5b4a';

  function fakeImportModule(outcome: ImportOutcome): ConnectorModule {
    return {
      name: 'dokploy',
      description: 'test double',
      kind: 'import',
      connect: async () => {
        throw new Error('connect() must not be called for an import-kind connector');
      },
      rotate: async () => {
        throw new Error('rotate() must not be called for an import-kind connector');
      },
      import: async () => outcome,
    };
  }

  function fakeCtx(): ResolvedContext {
    const keep: KeepFile = { version: '3.0', org_id: 'o', project_id: 'p', project_name: 'demo', variables: {} };
    return {
      pm: { readSyncState: () => null },
      fileManager: {
        writeKeepFile: () => {},
        writeEncryptedEnvFile: () => {},
      },
      serviceClient: {
        pushSecrets: () => {
          throw new Error('must not push — every test here passes noPush: true');
        },
      },
      orgId: 'o',
      projectId: 'p',
      branch: 'development',
      userId: 'u',
      projectKey: 'k',
      keep,
      localPlaintext: {},
    } as unknown as ResolvedContext;
  }

  const successOutcome = (): ImportOutcome => ({
    ok: true,
    applicationId: 'app_1',
    imported: [
      {
        varName: 'API_KEY',
        value: SENTINEL,
        entry: { provider: 'dokploy', source: 'import', created_at: 1, fingerprint: 'x…y' } as ConnectorMetadata,
      },
    ],
    unchanged: [],
    skipped: [],
    warnings: [{ code: 'DOKPLOY_PLAINTEXT_REMAINS', names: ['API_KEY'] }],
  });

  /**
   * Spies `console.log`/`console.error` — the only two surfaces anything on
   * this path ever writes through (neither `executeImport` nor
   * `autoCommitKeep` calls `process.stdout`/`stderr.write` directly) — and
   * returns everything captured so far plus a restore fn.
   *
   * Deliberately does NOT also spy `process.stdout.write`/`process.stderr.write`:
   * doing so intercepts bun's OWN test-runner output too (it writes there
   * directly, bypassing `console.*`), which left this file exiting 1 despite
   * reporting 0 failures — caught by running it standalone and bisecting.
   */
  function captureAllOutput(): { text: () => string; restore: () => void } {
    const chunks: string[] = [];
    const record = (...a: unknown[]) => void chunks.push(a.map(String).join(' '));
    const logSpy = spyOn(console, 'log').mockImplementation(record as never);
    const errSpy = spyOn(console, 'error').mockImplementation(record as never);
    return {
      text: () => chunks.join('\n'),
      restore: () => {
        logSpy.mockRestore();
        errSpy.mockRestore();
      },
    };
  }

  test('--json success: the sentinel never reaches any output surface', async () => {
    const command = new ConnectCommand(false);
    const cap = captureAllOutput();
    try {
      await (command as unknown as { executeImport: Function }).executeImport(
        fakeImportModule(successOutcome()),
        'dokploy',
        fakeCtx(),
        { json: true, noPush: true } as ConnectOpts,
      );
    } finally {
      cap.restore();
    }
    expect(cap.text()).not.toContain(SENTINEL);
  });

  test('terminal success: the sentinel never reaches any output surface', async () => {
    const command = new ConnectCommand(false);
    const cap = captureAllOutput();
    try {
      await (command as unknown as { executeImport: Function }).executeImport(
        fakeImportModule(successOutcome()),
        'dokploy',
        fakeCtx(),
        { noPush: true } as ConnectOpts,
      );
    } finally {
      cap.restore();
    }
    expect(cap.text()).not.toContain(SENTINEL);
  });

  test('a refusal path: no sentinel anywhere, and the refusal is still visible (the capture itself works)', async () => {
    const command = new ConnectCommand(false);
    const cap = captureAllOutput();
    const refusal: ImportOutcome = { ok: false, code: 'DOKPLOY_API_ERROR', message: 'Dokploy rejected the request.' };
    // A real refusal sets `process.exitCode = 1` (see `executeImport` in
    // connectCommand.ts) — correct for the CLI, but `process.exitCode` is a
    // process-wide global this test run does not own. Left set, it makes the
    // WHOLE `bun test` process exit 1 later even though every assertion here
    // passes — confirmed with a minimal repro (setting it back to `undefined`
    // is NOT enough for bun to treat the run as clean again; it has to be
    // reset to `0` explicitly). Save/restore it like any other host global
    // this suite touches (e.g. `process.env`).
    const savedExitCode = process.exitCode;
    try {
      await (command as unknown as { executeImport: Function }).executeImport(
        fakeImportModule(refusal),
        'dokploy',
        fakeCtx(),
        { json: true } as ConnectOpts,
      );
    } finally {
      cap.restore();
      process.exitCode = savedExitCode ?? 0;
    }
    expect(cap.text()).not.toContain(SENTINEL);
    // Proves the capture harness is not vacuously passing — it really did
    // observe what the command printed.
    expect(cap.text()).toContain('DOKPLOY_API_ERROR');
  });
});

// ── capy rotate refuses on a dokploy-managed var, before any network call ──
//
// Plain terminal (`web` unset, `nonTty: true`): `planAndRotate` skips its
// deploy-target setup step entirely on that combination (neither `web` nor
// `isTTY`, see rotateCommand.ts) and calls `rotateMany` directly, which is
// where CAP-662's refusal lives — the earliest point this fixture can reach
// it without also driving an unrelated interactive deploy-target wizard that
// `--web`'s equivalent path would open first (out of this brief's zone).
describe('capy rotate refuses on a dokploy-managed var', () => {
  const TEST_DIR = mkdtempSync(join(tmpdir(), 'capy-rotate-dokploy-'));
  const ORIGINAL_CWD = process.cwd();

  const dokployConnectorEntry: ConnectorMetadata = {
    provider: 'dokploy',
    source: 'import',
    created_at: 1700000000,
    fingerprint: 'a…z',
    application_id: 'app_1',
    imported_at: '2026-01-01T00:00:00.000Z',
  };

  function writeFixture() {
    const keep: KeepFile = {
      version: '3.0',
      org_id: 'org-1',
      project_id: 'proj-1',
      project_name: 'demo',
      variables: {
        IMPORTED_VAR: [
          { resource_id: 'r-1', branch: 'development', value_hash: 'h-1', connector: dokployConnectorEntry },
        ],
      },
    };
    writeFileSync(join(TEST_DIR, 'keep.lock'), JSON.stringify(keep), 'utf-8');
    mkdirSync(join(TEST_DIR, '.capy'), { recursive: true });
    writeFileSync(join(TEST_DIR, '.capy', 'branch'), 'development', 'utf-8');
  }

  beforeEach(() => {
    writeFixture();
    process.chdir(TEST_DIR);
  });

  afterEach(() => {
    process.chdir(ORIGINAL_CWD);
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  test('refuses, exits non-zero, makes zero network calls', async () => {
    let exitCode: number | undefined;
    let out = '';
    const record = (...args: unknown[]) => {
      out += args.map(String).join(' ') + '\n';
    };
    const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exitCode = code;
      throw new Error(`__exit_${code}__`);
    }) as never);
    const logSpy = spyOn(console, 'log').mockImplementation(record as never);
    const errSpy = spyOn(console, 'error').mockImplementation(record as never);
    const fetchSpy = spyOn(globalThis, 'fetch');

    try {
      const { RotateCommand } = await import('../../src/commands/rotateCommand');
      await new RotateCommand(false)
        .execute('IMPORTED_VAR', { nonTty: true } as never)
        .catch((err: unknown) => {
          const m = err instanceof Error ? err.message : String(err);
          if (!m.startsWith('__exit_')) throw err;
        });
    } finally {
      exitSpy.mockRestore();
      logSpy.mockRestore();
      errSpy.mockRestore();
      fetchSpy.mockRestore();
    }

    expect(exitCode).toBe(1);
    // The terminal renders `error.message` (no raw code — see
    // `errorScreen.ts`'s `renderGeneric`), so this checks the one fragment
    // that is actually ours: "import-only". The decision itself is coded
    // (`ERROR_CODES.ROTATE_NOT_SUPPORTED_IMPORTED`, asserted structurally
    // above via `mapImportApiError`/`resolveDokploySettings` and by the
    // `mod.kind === 'import'` branch in rotateCommand.ts itself); this test's
    // job is the OUTCOME — refuses, exits 1, touches no network.
    expect(out).toContain('import-only');
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 30_000);
});

// ── capy rotate's link-first picker excludes import connectors ─────────────
//
// A different bug from the one above: `IMPORTED_VAR` there was ALREADY
// dokploy-managed, so `rotateMany`'s precheck catches it. Here the variable
// has NO connector yet, so `capy rotate` routes it through
// `promoteAndConnect`'s "which integration owns this?" picker — and that
// picker used to offer `dokploy` too. Picking it ran a real import and only
// THEN refused with `ROTATE_NOT_SUPPORTED_IMPORTED`, after `connect.execute()`
// had already done its work. The fix excludes any connector whose module
// `kind === 'import'` from every one of the picker's three surfaces (browser,
// terminal, non-interactive `--provider`/auto-pick), keyed off `kind` — never
// off the string `'dokploy'` (cardinal Rule 4) — plus an explicit early
// refusal for a named import provider before `connect.execute()` (or any
// network call) ever runs.
//
// Real `listProviders`/`loadProvider` throughout (stripe, workos, dokploy):
// this is the actual registry a picker would show, not a stand-in for it.
describe("capy rotate's link-first picker excludes import connectors", () => {
  const TEST_DIR = mkdtempSync(join(tmpdir(), 'capy-rotate-promote-dokploy-'));
  const ORIGINAL_CWD = process.cwd();

  function writeFixture() {
    // Recreated on every test: the previous test's `afterEach` below removes
    // the whole directory, and this describe block (unlike the single-test
    // one above) runs more than one test against it.
    mkdirSync(TEST_DIR, { recursive: true });
    const keep: KeepFile = {
      version: '3.0',
      org_id: 'org-1',
      project_id: 'proj-1',
      project_name: 'demo',
      // No connector on this entry: unmanaged, so `capy rotate` has to ask
      // which integration owns it before it can rotate anything.
      variables: {
        UNMANAGED_VAR: [{ resource_id: 'r-1', branch: 'development', value_hash: 'h-1' }],
      },
    };
    writeFileSync(join(TEST_DIR, 'keep.lock'), JSON.stringify(keep), 'utf-8');
    mkdirSync(join(TEST_DIR, '.capy'), { recursive: true });
    writeFileSync(join(TEST_DIR, '.capy', 'branch'), 'development', 'utf-8');
  }

  beforeEach(() => {
    writeFixture();
    process.chdir(TEST_DIR);
  });

  afterEach(() => {
    process.chdir(ORIGINAL_CWD);
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  test("the picker's choices do not include dokploy (or any import connector)", async () => {
    // No `--provider`, non-interactive, and MORE than one linkable provider
    // remains (stripe, workos) — so `promoteAndConnect` refuses rather than
    // guessing, and names the candidates it actually offered. `dokploy` IS
    // registered (three providers exist), so its absence here is the filter
    // working, not a fixture that never included it.
    let out = '';
    const record = (...args: unknown[]) => {
      out += args.map(String).join(' ') + '\n';
    };
    const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`__exit_${code}__`);
    }) as never);
    const errSpy = spyOn(console, 'error').mockImplementation(record as never);
    // Spec 3l: the refusal is JSON on stdout, with the integrations as the form's options.
    const logSpy = spyOn(console, 'log').mockImplementation(record as never);

    try {
      const { RotateCommand } = await import('../../src/commands/rotateCommand');
      await new RotateCommand(false)
        .execute('UNMANAGED_VAR', { nonTty: true } as never)
        .catch((err: unknown) => {
          const m = err instanceof Error ? err.message : String(err);
          if (!m.startsWith('__exit_')) throw err;
        });
    } finally {
      exitSpy.mockRestore();
      errSpy.mockRestore();
      logSpy.mockRestore();
    }

    expect(out).toContain('stripe');
    expect(out).toContain('workos');
    expect(out).not.toContain('dokploy');
  }, 30_000);

  test('an explicitly named import provider is refused before any network call', async () => {
    let exitCode: number | undefined;
    let out = '';
    const record = (...args: unknown[]) => {
      out += args.map(String).join(' ') + '\n';
    };
    const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exitCode = code;
      throw new Error(`__exit_${code}__`);
    }) as never);
    const logSpy = spyOn(console, 'log').mockImplementation(record as never);
    const errSpy = spyOn(console, 'error').mockImplementation(record as never);
    const fetchSpy = spyOn(globalThis, 'fetch');

    try {
      const { RotateCommand } = await import('../../src/commands/rotateCommand');
      await new RotateCommand(false)
        .execute('UNMANAGED_VAR', { nonTty: true, provider: 'dokploy' } as never)
        .catch((err: unknown) => {
          const m = err instanceof Error ? err.message : String(err);
          if (!m.startsWith('__exit_')) throw err;
        });
    } finally {
      exitSpy.mockRestore();
      logSpy.mockRestore();
      errSpy.mockRestore();
      fetchSpy.mockRestore();
    }

    expect(exitCode).toBe(1);
    // Same coded refusal as the already-managed case above — asserted here
    // via the one fragment that is actually ours ("import-only"), same as
    // that test. The point of THIS test is that it never reached the network:
    // no Dokploy `application.one` call, because the refusal happens before
    // `connect.execute()` (and its import) ever runs.
    expect(out).toContain('import-only');
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 30_000);
});

// ── System store token resolution (CAP-664) ─────────────────────────────────
//
// `resolveDokployApiKey` sits in front of the plain env-var lookup every
// test above exercises. `DokployConnectorDeps.getConnectorSecret` defaults
// to a no-op (see the connector module's own doc), so every test above is
// unaffected — these tests cover the store path via explicit injection.

describe('dokploy import — system store token resolution', () => {
  test('a system-store entry is used when no tokenEnv resolves from env, before any Dokploy request', async () => {
    // A bun spy, not a variable of our own: `fetchMock.mock.calls` is bun's
    // own accumulator, read afterward rather than pushed into by us.
    const fetchMock = mock(async (_url: string, _init: { headers: Record<string, string> }) => ({
      status: 200,
      ok: true,
      text: async () =>
        JSON.stringify({ applicationId: 'app_1', env: null, buildArgs: null, buildSecrets: null, createEnvFile: true }),
    }));

    const getConnectorSecret = mock(async (name: string, opts: DokploySystemStoreCallOptions) => {
      expect(name).toBe('_CONNECTOR_DOKPLOY_API_KEY');
      expect(opts.orgId).toBe('org_test');
      return 'store-token';
    });
    const connector = createDokployConnector({ fetch: fetchMock as unknown as FetchLike, env: {}, getConnectorSecret });
    const outcome = await connector.import!(ctxWith({ orgId: 'org_test' }), {
      ...BASE_OPTS,
      baseUrl: 'https://d.example.com',
      application: 'app_1',
      // No tokenEnv flag at all — the store is the only source.
    });
    expect(outcome.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].headers['x-api-key']).toBe('store-token');
    expect(getConnectorSecret).toHaveBeenCalledTimes(1);
  });

  test("the store checks every address, and one the person gave with --base-url may be used before any is saved", async () => {
    const asked = async (opts: Readonly<{ baseUrl?: string }>) => {
      const folder = mkdtempSync(join(tmpdir(), 'capy-key-address-'));
      mkdirSync(join(folder, '.capy'));
      const options = { baseUrl: 'https://file.example.com', applicationId: 'app_1' };
      writeFileSync(join(folder, '.capy', 'deploy.json'), JSON.stringify({
        version: '1', targets: { web: { name: 'web', kind: 'dokploy', branch: 'production', vars: [], options } },
      }));
      const getConnectorSecret = mock(async (_name: string, _opts: DokploySystemStoreCallOptions) => null);
      const connector = createDokployConnector({ fetch: unreachableFetch, env: {}, cwd: folder, getConnectorSecret });
      await connector.import!(ctxWith(), { ...BASE_OPTS, ...opts, application: 'app_1' });
      rmSync(folder, { recursive: true, force: true });
      return getConnectorSecret.mock.calls.map(([, given]) => given.address);
    };
    expect(await asked({})).toEqual([{ name: '_CONNECTOR_DOKPLOY_BASE_URL', value: 'https://file.example.com', approved: false }]);
    expect(await asked({ baseUrl: 'https://typed.example.com' })).toEqual([{ name: '_CONNECTOR_DOKPLOY_BASE_URL', value: 'https://typed.example.com', approved: true }]);
  });

  test('an explicit --token-env that IS set wins outright — the store is never called', async () => {
    const getConnectorSecret = mock(async () => 'store-token');
    const connector = createDokployConnector({
      fetch: fakeFetch({ env: null, calls: [] }),
      env: { TOK: 'env-token' },
      getConnectorSecret,
    });
    const outcome = await connector.import!(ctxWith(), {
      ...BASE_OPTS,
      baseUrl: 'https://d.example.com',
      application: 'app_1',
      tokenEnv: 'TOK',
    });
    expect(outcome.ok).toBe(true);
    expect(getConnectorSecret).not.toHaveBeenCalled();
  });

  test('missing everywhere: zero Dokploy requests, coded refusal from the store', async () => {
    const getConnectorSecret = mock(async () => null);
    const connector = createDokployConnector({ fetch: unreachableFetch, env: {}, getConnectorSecret });
    const outcome = await connector.import!(ctxWith(), {
      ...BASE_OPTS,
      baseUrl: 'https://d.example.com',
      application: 'app_1',
    });
    expect(outcome.ok).toBe(false);
    expect((outcome as { code: string }).code).toBe('DOKPLOY_TOKEN_MISSING');
  });

  test('a non-admin store refusal with no env fallback: coded refusal, zero requests', async () => {
    const getConnectorSecret = mock(async () => {
      throw { code: 'SYSTEM_STORE_ADMIN_ONLY' };
    });
    const connector = createDokployConnector({ fetch: unreachableFetch, env: {}, getConnectorSecret });
    const outcome = await connector.import!(ctxWith(), {
      ...BASE_OPTS,
      baseUrl: 'https://d.example.com',
      application: 'app_1',
    });
    expect(outcome.ok).toBe(false);
    expect((outcome as { code: string }).code).toBe('SYSTEM_STORE_ADMIN_ONLY');
  });

  test('a non-admin store refusal still falls back to the default env var when it is set', async () => {
    const getConnectorSecret = mock(async () => {
      throw { code: 'SYSTEM_STORE_ADMIN_ONLY' };
    });
    const connector = createDokployConnector({
      fetch: fakeFetch({ env: null, calls: [] }),
      env: { DOKPLOY_API_KEY: 'legacy-value' },
      getConnectorSecret,
    });
    const outcome = await connector.import!(ctxWith(), {
      ...BASE_OPTS,
      baseUrl: 'https://d.example.com',
      application: 'app_1',
    });
    expect(outcome.ok).toBe(true);
  });

  test('a sentinel store value never appears in the --json outcome', async () => {
    const SENTINEL = 'sk_never_leak_this_9f3';
    const getConnectorSecret = mock(async () => SENTINEL);
    const connector = createDokployConnector({
      fetch: fakeFetch({ env: 'A=1', calls: [] }),
      env: {},
      getConnectorSecret,
    });
    const outcome = await connector.import!(ctxWith(), {
      ...BASE_OPTS,
      baseUrl: 'https://d.example.com',
      application: 'app_1',
      json: true,
    });
    expect(JSON.stringify(outcome)).not.toContain(SENTINEL);
  });

  /**
   * Mirrors the REAL `getConnectorSecret`'s interactive-gated contract
   * (`system/systemStore.ts`): an existing entry returns with no prompt; a
   * missing one prompts (and saves) ONLY when `opts.interactive` is true.
   * `promptFn` is a bun spy — "zero prompt calls" is read off IT, never a
   * counter this file owns.
   */
  function fakeSystemStore(entry: string | null) {
    const promptFn = mock(async () => 'prompted-value');
    const getConnectorSecret = mock(async (_name: string, opts: { interactive: boolean }) => {
      if (entry !== null) return entry;
      if (!opts.interactive) return null;
      return promptFn();
    });
    return { getConnectorSecret, promptFn };
  }

  test('--json: a real TTY does not let the store prompt — refused, zero prompt calls', async () => {
    const { getConnectorSecret, promptFn } = fakeSystemStore(null);
    const connector = createDokployConnector({ fetch: unreachableFetch, env: {}, getConnectorSecret });
    const outcome = await withTTY(() =>
      connector.import!(ctxWith(), {
        ...BASE_OPTS,
        nonTty: false,
        json: true,
        baseUrl: 'https://d.example.com',
        application: 'app_1',
      }),
    );
    expect(outcome.ok).toBe(false);
    expect(promptFn).not.toHaveBeenCalled();
  });

  test('without --json: a real TTY DOES let the store prompt (sanity check for the test above)', async () => {
    const { getConnectorSecret, promptFn } = fakeSystemStore(null);
    const connector = createDokployConnector({
      fetch: fakeFetch({ env: 'A=1', calls: [] }),
      env: {},
      getConnectorSecret,
      // Avoid REAL inquirer prompts (var selection, deploy-target offer)
      // under the faked TTY — irrelevant to what this test proves (the
      // SECRET prompt).
      selectVars: async (c: readonly string[]) => c,
      confirm: async () => false,
    });
    const outcome = await withTTY(() =>
      connector.import!(ctxWith(), {
        ...BASE_OPTS,
        nonTty: false,
        baseUrl: 'https://d.example.com',
        application: 'app_1',
      }),
    );
    expect(outcome.ok).toBe(true);
    expect(promptFn).toHaveBeenCalledTimes(1);
  });
});

// ── Compose Docker Compose support (CAP-657 follow-up) ──────────────────────
//
// Every one of the target org's Dokploy services is a Compose service
// (compose.one), not an Application — the import only read application.one
// before this. Covers: `--application` + `--compose` refused before any
// request, `compose.one` request shape (GET-only, x-api-key, never
// application.one), error mapping, keep.lock's `compose_id` field, and that
// a compose import never offers a deploy target (there is no compose deploy
// adapter yet).

describe('resolveDokployImportSource', () => {
  const deps: DokploySourceDeps = {
    pickTarget: async () => {
      throw new Error('pickTarget should not be called in this test');
    },
    askSettings: async () => {
      throw new Error('askSettings should not be called in this test');
    },
    askComposeSettings: async () => {
      throw new Error('askComposeSettings should not be called in this test');
    },
    askSourceKind: async () => {
      throw new Error('askSourceKind should not be called in this test');
    },
  };

  test('--application + --compose → DOKPLOY_SOURCE_AMBIGUOUS', async () => {
    const r = await resolveDokployImportSource(
      { application: 'app_1', compose: 'compose_1', baseUrl: 'https://d' },
      [],
      true,
      deps,
    );
    expect(r).toEqual({
      ok: false,
      code: 'DOKPLOY_SOURCE_AMBIGUOUS',
      message: '--application and --compose are mutually exclusive. Pass exactly one.',
    });
  });

  test('--compose + --base-url resolves a compose source, tokenEnv defaulted', async () => {
    const r = await resolveDokployImportSource({ compose: 'compose_1', baseUrl: 'https://d.example.com' }, [], true, deps);
    expect(r).toEqual({
      ok: true,
      baseUrl: 'https://d.example.com',
      source: { kind: 'compose', id: 'compose_1' },
      tokenEnv: 'DOKPLOY_API_KEY',
    });
  });

  test('--compose without --base-url, non-interactive: refuses DOKPLOY_SETTINGS_MISSING', async () => {
    const r = await resolveDokployImportSource({ compose: 'compose_1' }, [], false, deps);
    expect(r.ok).toBe(false);
    expect((r as { code: string }).code).toBe('DOKPLOY_SETTINGS_MISSING');
  });

  test('--compose without --base-url, interactive: asks for base URL + compose id', async () => {
    const r = await resolveDokployImportSource({ compose: 'compose_1' }, [], true, {
      ...deps,
      askComposeSettings: async () => ({ baseUrl: 'https://asked.example.com', composeId: 'compose_asked' }),
    });
    expect(r).toEqual({
      ok: true,
      baseUrl: 'https://asked.example.com',
      source: { kind: 'compose', id: 'compose_asked' },
      tokenEnv: 'DOKPLOY_API_KEY',
      // CAP-703: a URL typed at a prompt is marked, so the caller can offer it to the org.
      baseUrlAsked: true,
    });
  });

  test('an --application flag delegates to resolveDokploySettings unchanged', async () => {
    const r = await resolveDokployImportSource(
      { application: 'app_1', baseUrl: 'https://d.example.com' },
      [],
      true,
      deps,
    );
    expect(r).toEqual({
      ok: true,
      baseUrl: 'https://d.example.com',
      source: { kind: 'application', id: 'app_1' },
      tokenEnv: 'DOKPLOY_API_KEY',
    });
  });

  test('a saved (Application) target delegates to resolveDokploySettings unchanged', async () => {
    const r = await resolveDokployImportSource({}, [DOKPLOY_TARGET()], true, deps);
    expect(r).toEqual({
      ok: true,
      baseUrl: 'https://dokploy.example.com',
      source: { kind: 'application', id: 'app_1' },
      tokenEnv: 'DOKPLOY_API_KEY',
    });
  });

  test('neither flag, no saved target, non-interactive: refuses DOKPLOY_SETTINGS_MISSING', async () => {
    const r = await resolveDokployImportSource({}, [], false, deps);
    expect(r.ok).toBe(false);
    expect((r as { code: string }).code).toBe('DOKPLOY_SETTINGS_MISSING');
  });

  test('neither flag, no saved target, interactive: asks which KIND first, then compose settings', async () => {
    const r = await resolveDokployImportSource({}, [], true, {
      ...deps,
      askSourceKind: async () => 'compose',
      askComposeSettings: async () => ({ baseUrl: 'https://asked.example.com', composeId: 'compose_asked' }),
    });
    expect(r).toEqual({
      ok: true,
      baseUrl: 'https://asked.example.com',
      source: { kind: 'compose', id: 'compose_asked' },
      tokenEnv: 'DOKPLOY_API_KEY',
      // CAP-703: a URL typed at a prompt is marked, so the caller can offer it to the org.
      baseUrlAsked: true,
    });
  });

  test('neither flag, no saved target, interactive, kind=application: falls through to askSettings', async () => {
    const r = await resolveDokployImportSource({}, [], true, {
      ...deps,
      askSourceKind: async () => 'application',
      askSettings: async () => ({ baseUrl: 'https://asked.example.com', applicationId: 'app_asked' }),
    });
    expect(r).toEqual({
      ok: true,
      baseUrl: 'https://asked.example.com',
      source: { kind: 'application', id: 'app_asked' },
      tokenEnv: 'DOKPLOY_API_KEY',
      // CAP-703: a URL typed at a prompt is marked, so the caller can offer it to the org.
      baseUrlAsked: true,
    });
  });
});

describe('mapImportComposeApiError', () => {
  test('401/403 → DOKPLOY_AUTH_FAILED, 404 → DOKPLOY_APP_NOT_FOUND, other → DOKPLOY_API_ERROR', () => {
    expect(mapImportComposeApiError(new DokployApiError('unauthorized', 401, 'x'), 'c_1').code).toBe(
      'DOKPLOY_AUTH_FAILED',
    );
    expect(mapImportComposeApiError(new DokployApiError('not_found', 404, 'x'), 'c_1').code).toBe(
      'DOKPLOY_APP_NOT_FOUND',
    );
    expect(mapImportComposeApiError(new DokployApiError('server_error', 500, 'x'), 'c_1').code).toBe(
      'DOKPLOY_API_ERROR',
    );
    expect(mapImportComposeApiError(new Error('boom'), 'c_1').code).toBe('DOKPLOY_API_ERROR');
  });
});

describe('dokploy import — compose source, end to end', () => {
  test('--application + --compose together: DOKPLOY_SOURCE_AMBIGUOUS, zero Dokploy requests', async () => {
    const connector = createDokployConnector({ fetch: unreachableFetch, env: { T: 'x' } });
    const outcome = await connector.import!(ctxWith(), {
      ...BASE_OPTS,
      baseUrl: 'https://d',
      application: 'app_1',
      compose: 'compose_1',
      tokenEnv: 'T',
    });
    expect(outcome.ok).toBe(false);
    expect((outcome as { code: string }).code).toBe('DOKPLOY_SOURCE_AMBIGUOUS');
  });

  test('a compose import only ever GETs compose.one — never application.one, never a write', async () => {
    const calls: FakeCall[] = [];
    const connector = createDokployConnector({ fetch: fakeComposeFetch({ env: 'A=1', calls }), env: { T: 'x' } });
    const outcome = await connector.import!(ctxWith(), {
      ...BASE_OPTS,
      baseUrl: 'https://d',
      compose: 'compose_1',
      tokenEnv: 'T',
    });
    expect(outcome.ok).toBe(true);
    expect(calls.length).toBe(1);
    expect(calls[0].method).toBe('GET');
    expect(calls[0].url).toContain('compose.one');
    expect(calls[0].url).not.toContain('application.one');
  });

  test('the token is sent as x-api-key for a compose read too', async () => {
    const seenHeaders: string[] = [];
    const fetchImpl: FetchLike = (async (url: string, init: { method: string; headers: Record<string, string> }) => {
      if (init.method !== 'GET') throw new Error(`unexpected non-GET ${init.method} ${url}`);
      seenHeaders.push(init.headers['x-api-key']);
      return {
        status: 200,
        ok: true,
        text: async () => JSON.stringify({ composeId: 'compose_1', env: null, createEnvFile: true }),
      };
    }) as FetchLike;
    const connector = createDokployConnector({ fetch: fetchImpl, env: { CUSTOM_TOKEN_VAR: 'tok_xyz' } });
    await connector.import!(ctxWith(), {
      ...BASE_OPTS,
      baseUrl: 'https://d',
      compose: 'compose_1',
      tokenEnv: 'CUSTOM_TOKEN_VAR',
    });
    expect(seenHeaders).toEqual(['tok_xyz']);
  });

  test('401 → DOKPLOY_AUTH_FAILED, 404 → DOKPLOY_APP_NOT_FOUND for a compose read', async () => {
    const unauthorized = createDokployConnector({
      fetch: fakeComposeFetch({ env: null, status: 401, calls: [] }),
      env: { T: 'x' },
    });
    const r1 = await unauthorized.import!(ctxWith(), { ...BASE_OPTS, baseUrl: 'https://d', compose: 'c_1', tokenEnv: 'T' });
    expect((r1 as { code: string }).code).toBe('DOKPLOY_AUTH_FAILED');

    const notFound = createDokployConnector({
      fetch: fakeComposeFetch({ env: null, status: 404, calls: [] }),
      env: { T: 'x' },
    });
    const r2 = await notFound.import!(ctxWith(), { ...BASE_OPTS, baseUrl: 'https://d', compose: 'c_1', tokenEnv: 'T' });
    expect((r2 as { code: string }).code).toBe('DOKPLOY_APP_NOT_FOUND');
  });

  test('a compose import records compose_id on the keep.lock entry, never application_id', async () => {
    const connector = createDokployConnector({
      fetch: fakeComposeFetch({ env: 'SECRET=abc', calls: [] }),
      env: { T: 'x' },
    });
    const outcome = await connector.import!(ctxWith(), {
      nonTty: true,
      baseUrl: 'https://d',
      compose: 'compose_xyz',
      tokenEnv: 'T',
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const entry = outcome.imported[0].entry as ConnectorMetadata;
    expect(entry.compose_id).toBe('compose_xyz');
    expect(entry.application_id).toBeUndefined();
    expect(outcome.applicationId).toBeUndefined();
    expect(outcome.source).toEqual({ kind: 'compose', id: 'compose_xyz' });
  });

  test('a compose import never offers a deploy target — no ask, no save, even interactive', async () => {
    const ROOT = mkdtempSync(join(tmpdir(), 'capy-dokploy-compose-notarget-'));
    try {
      const confirmCalls: true[] = [];
      const connector = createDokployConnector({
        fetch: fakeComposeFetch({ env: 'A=1', calls: [] }),
        env: { T: 'x' },
        cwd: ROOT,
        selectVars: async (c: readonly string[]) => c,
        confirm: async () => {
          confirmCalls.push(true);
          return true;
        },
      });
      const outcome = await withTTY(() =>
        connector.import!(ctxWith(), { nonTty: false, baseUrl: 'https://d', compose: 'compose_1', tokenEnv: 'T' }),
      );
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome).not.toHaveProperty('deployTargetSaved');
      expect(confirmCalls.length).toBe(0);
      expect(listTargets(ROOT)).toEqual([]);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  test('a compose import lands encrypted locally, and the sentinel never reaches stdout/stderr/--json', async () => {
    const SENTINEL = 'compose-e2e-sentinel-3f9a7c1d';
    const ROOT = mkdtempSync(join(tmpdir(), 'capy-dokploy-compose-e2e-'));
    const fileManager = new FileManager(ROOT);
    try {
      const keep: KeepFile = { version: '3.0', org_id: 'o', project_id: 'p', project_name: 'demo', variables: {} };
      const ctx = {
        pm: { readSyncState: () => null },
        fileManager,
        serviceClient: {
          pushSecrets: () => {
            throw new Error('must not push — this test passes noPush: true');
          },
        },
        orgId: 'o',
        projectId: 'p',
        branch: 'development',
        userId: 'u',
        projectKey: 'e2e-project-key-0123456789',
        keep,
        localPlaintext: {},
      } as unknown as ResolvedContext;

      const outcome: ImportOutcome = {
        ok: true,
        source: { kind: 'compose', id: 'compose_e2e' },
        imported: [
          {
            varName: 'SECRET_TOKEN',
            value: SENTINEL,
            entry: {
              provider: 'dokploy',
              source: 'import',
              created_at: 1,
              fingerprint: 'x…y',
              compose_id: 'compose_e2e',
              imported_at: '2026-01-01T00:00:00.000Z',
            } as ConnectorMetadata,
          },
        ],
        unchanged: [],
        skipped: [],
        warnings: [{ code: 'DOKPLOY_PLAINTEXT_REMAINS', names: ['SECRET_TOKEN'] }],
      };

      const fakeMod: ConnectorModule = {
        name: 'dokploy',
        description: 'test double',
        kind: 'import',
        connect: async () => {
          throw new Error('connect() must not be called for an import-kind connector');
        },
        rotate: async () => {
          throw new Error('rotate() must not be called for an import-kind connector');
        },
        import: async () => outcome,
      };

      const chunks: string[] = [];
      const record = (...a: unknown[]) => void chunks.push(a.map(String).join(' '));
      const logSpy = spyOn(console, 'log').mockImplementation(record as never);
      const errSpy = spyOn(console, 'error').mockImplementation(record as never);

      const command = new ConnectCommand(false);
      try {
        await (command as unknown as { executeImport: Function }).executeImport(fakeMod, 'dokploy', ctx, {
          json: true,
          noPush: true,
        } as ConnectOpts);
      } finally {
        logSpy.mockRestore();
        errSpy.mockRestore();
      }

      const printed = chunks.join('\n');
      expect(printed).not.toContain(SENTINEL);
      const parsed = JSON.parse(printed.trim());
      expect(parsed.imported).toEqual(['SECRET_TOKEN']);
      expect(parsed.source).toEqual({ kind: 'compose', id: 'compose_e2e' });
      expect(parsed.applicationId).toBeUndefined();

      // "lands encrypted": the on-disk .env line for SECRET_TOKEN is never the
      // plaintext sentinel, and decrypts back to it with the SAME project key.
      const written = readFileSync(join(ROOT, '.env'), 'utf-8');
      expect(written).not.toContain(SENTINEL);
      expect(written).toMatch(/SECRET_TOKEN=capy:/);
      const decrypted = fileManager.readEncryptedEnvFile('e2e-project-key-0123456789');
      expect(decrypted.SECRET_TOKEN).toBe(SENTINEL);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });
});

// ── dotenv.parse-accurate import values (CAP-657 live bug, 2026-09-27) ──────

describe('dokploy import — a quoted Dokploy value lands as dotenv.parse would read it', () => {
  test('decrypt-verified: a double-quoted line stores WITHOUT its quotes, and a $-bearing value is flagged by name only, never by value', async () => {
    const ROOT = mkdtempSync(join(tmpdir(), 'capy-dokploy-dotenv-e2e-'));
    const fileManager = new FileManager(ROOT);
    try {
      const keep: KeepFile = { version: '3.0', org_id: 'o', project_id: 'p', project_name: 'demo', variables: {} };
      const PROJECT_KEY = 'e2e-project-key-dotenv-0123456';
      const rawEnv = ['DATABASE_URL="postgres://u:p@h:5432/db?sslmode=require"', 'H="$$2b$$12$$abc"'].join('\n');
      const ctx = {
        pm: { readSyncState: () => null },
        fileManager,
        serviceClient: {
          pushSecrets: () => {
            throw new Error('must not push — this test passes noPush: true');
          },
        },
        orgId: 'o',
        projectId: 'p',
        branch: 'development',
        userId: 'u',
        projectKey: PROJECT_KEY,
        keep,
        localPlaintext: {},
      } as unknown as ResolvedContext;

      const connector = createDokployConnector({ fetch: fakeComposeFetch({ env: rawEnv, calls: [] }), env: { T: 'x' } });

      const chunks: string[] = [];
      const record = (...a: unknown[]) => void chunks.push(a.map(String).join(' '));
      const logSpy = spyOn(console, 'log').mockImplementation(record as never);
      const errSpy = spyOn(console, 'error').mockImplementation(record as never);

      const command = new ConnectCommand(false);
      try {
        await (command as unknown as { executeImport: Function }).executeImport(connector, 'dokploy', ctx, {
          nonTty: true,
          baseUrl: 'https://d',
          compose: 'compose_1',
          tokenEnv: 'T',
          json: true,
          noPush: true,
        } as ConnectOpts);
      } finally {
        logSpy.mockRestore();
        errSpy.mockRestore();
      }

      const printed = chunks.join('\n');
      // Names only, never the value, on ANY output surface.
      expect(printed).not.toContain('2b$12');
      expect(printed).not.toContain('postgres://u:p@h');
      const parsedOut = JSON.parse(printed.trim());
      expect(parsedOut.imported).toEqual(expect.arrayContaining(['DATABASE_URL', 'H']));
      expect(parsedOut.warnings).toEqual(expect.arrayContaining([{ code: 'DOKPLOY_VALUE_HAS_DOLLAR', names: ['H'] }]));

      // "lands as dotenv.parse would read it": the decrypted on-disk value
      // for the quoted line has NO surrounding quotes — this is the CAP-657
      // live bug (6 of 148 SlideSpeak staging values stored WITH their
      // quotes) — and the dollar-bearing value round-trips unescaped too.
      const decrypted = fileManager.readEncryptedEnvFile(PROJECT_KEY);
      expect(decrypted.DATABASE_URL).toBe('postgres://u:p@h:5432/db?sslmode=require');
      expect(decrypted.H).toBe('$$2b$$12$$abc');
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });
});

// ── Dry run (`--dry-run`): Vince's rule — a dry run changes nothing ─────────

describe('dokploy import — dry run', () => {
  test('never prompts for the key, even with a real TTY and no other suppressor', async () => {
    const promptCalls: boolean[] = [];
    const getConnectorSecret = async (_name: string, opts: { interactive: boolean }) => {
      if (opts.interactive) promptCalls.push(true);
      return null;
    };
    const connector = createDokployConnector({ fetch: unreachableFetch, env: {}, getConnectorSecret });
    const outcome = await withTTY(() =>
      connector.import!(ctxWith(), {
        nonTty: false,
        dryRun: true,
        baseUrl: 'https://d.example.com',
        application: 'app_1',
      }),
    );
    expect(outcome.ok).toBe(false);
    expect((outcome as { code: string }).code).toBe('DOKPLOY_TOKEN_MISSING');
    expect(promptCalls.length).toBe(0);
  });

  test('never selects via the checkbox picker — previews every candidate, even with a real TTY', async () => {
    const selectVarsCalls: true[] = [];
    const connector = createDokployConnector({
      fetch: fakeFetch({ env: 'A=1\nB=2', calls: [] }),
      env: { T: 'x' },
      selectVars: async (c: readonly string[]) => {
        selectVarsCalls.push(true);
        return c;
      },
    });
    const outcome = await withTTY(() =>
      connector.import!(ctxWith(), {
        nonTty: false,
        dryRun: true,
        baseUrl: 'https://d',
        application: 'app_1',
        tokenEnv: 'T',
      }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(selectVarsCalls.length).toBe(0);
    expect(outcome.imported.map((e) => e.varName).sort()).toEqual(['A', 'B']);
  });

  test('a conflicting local value is reported as `wouldAsk`, never prompted, even with a real TTY', async () => {
    const confirmCalls: true[] = [];
    const connector = createDokployConnector({
      fetch: fakeFetch({ env: 'PORT=3000', calls: [] }),
      env: { T: 'x' },
      confirm: async () => {
        confirmCalls.push(true);
        return true;
      },
    });
    const outcome = await withTTY(() =>
      connector.import!(ctxWith({ localPlaintext: { PORT: '8080' } }), {
        nonTty: false,
        dryRun: true,
        baseUrl: 'https://d',
        application: 'app_1',
        tokenEnv: 'T',
      }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(confirmCalls.length).toBe(0);
    expect(outcome.wouldAsk).toEqual(['PORT']);
    expect(outcome.imported.map((e) => e.varName)).not.toContain('PORT');
    expect(outcome.skipped).toEqual([]);
  });

  test('never offers (or saves) a deploy target, even with something to import and a real TTY', async () => {
    const ROOT = mkdtempSync(join(tmpdir(), 'capy-dokploy-dryrun-notarget-'));
    try {
      const confirmCalls: true[] = [];
      const connector = createDokployConnector({
        fetch: fakeFetch({ env: 'A=1', calls: [] }),
        env: { T: 'x' },
        cwd: ROOT,
        confirm: async () => {
          confirmCalls.push(true);
          return true;
        },
      });
      const outcome = await withTTY(() =>
        connector.import!(ctxWith(), {
          nonTty: false,
          dryRun: true,
          baseUrl: 'https://d',
          application: 'app_dry',
          tokenEnv: 'T',
        }),
      );
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome).not.toHaveProperty('deployTargetSaved');
      expect(confirmCalls.length).toBe(0);
      expect(listTargets(ROOT)).toEqual([]);
    } finally {
      rmSync(ROOT, { recursive: true, force: true });
    }
  });

  describe('ConnectCommand.executeImport under --dry-run: zero writes, names only', () => {
    const SENTINEL = 'dry-run-sentinel-9f8e7d6c5b4a';

    /** Throws on ANY write/push attempt — a dry run must never reach one. */
    function throwingCtx(): ResolvedContext {
      const keep: KeepFile = { version: '3.0', org_id: 'o', project_id: 'p', project_name: 'demo', variables: {} };
      return {
        pm: {
          readSyncState: () => {
            throw new Error('must not read sync state — dry run writes nothing');
          },
        },
        fileManager: {
          writeKeepFile: () => {
            throw new Error('must not write keep.lock — dry run writes nothing');
          },
          writeEncryptedEnvFile: () => {
            throw new Error('must not write .env — dry run writes nothing');
          },
        },
        serviceClient: {
          pushSecrets: () => {
            throw new Error('must not push — dry run writes nothing');
          },
        },
        orgId: 'o',
        projectId: 'p',
        branch: 'development',
        userId: 'u',
        projectKey: 'k',
        keep,
        localPlaintext: {},
      } as unknown as ResolvedContext;
    }

    function planOutcome(): ImportOutcome {
      return {
        ok: true,
        source: { kind: 'compose', id: 'compose_dry' },
        imported: [
          {
            varName: 'DRY_VAR',
            value: SENTINEL,
            entry: { provider: 'dokploy', source: 'import', created_at: 1, fingerprint: 'x…y' } as ConnectorMetadata,
          },
        ],
        unchanged: ['UNCHANGED_VAR'],
        skipped: [{ name: 'SKIPPED_VAR', code: 'IMPORT_CONFLICT_SKIPPED' }],
        warnings: [],
        wouldAsk: ['CONFLICT_VAR'],
      };
    }

    function fakeModule(outcome: ImportOutcome): ConnectorModule {
      return {
        name: 'dokploy',
        description: 'test double',
        kind: 'import',
        connect: async () => {
          throw new Error('not used');
        },
        rotate: async () => {
          throw new Error('not used');
        },
        import: async () => outcome,
      };
    }

    test('--json: no write/push, one JSON object with dryRun:true and names only', async () => {
      const chunks: string[] = [];
      const record = (...a: unknown[]) => void chunks.push(a.map(String).join(' '));
      const logSpy = spyOn(console, 'log').mockImplementation(record as never);
      const errSpy = spyOn(console, 'error').mockImplementation(record as never);

      const command = new ConnectCommand(false);
      const result = await (async () => {
        try {
          return await (command as unknown as { executeImport: Function }).executeImport(
            fakeModule(planOutcome()),
            'dokploy',
            throwingCtx(),
            { json: true, dryRun: true } as ConnectOpts,
          );
        } finally {
          logSpy.mockRestore();
          errSpy.mockRestore();
        }
      })();

      expect(result).toEqual({ linked: false });
      const printed = chunks.join('\n');
      expect(printed).not.toContain(SENTINEL);
      const parsed = JSON.parse(printed.trim());
      expect(parsed.ok).toBe(true);
      expect(parsed.dryRun).toBe(true);
      expect(parsed.imported).toEqual(['DRY_VAR']);
      expect(parsed.unchanged).toEqual(['UNCHANGED_VAR']);
      expect(parsed.wouldAsk).toEqual(['CONFLICT_VAR']);
      expect(parsed.skipped).toEqual([{ name: 'SKIPPED_VAR', code: 'IMPORT_CONFLICT_SKIPPED' }]);
      expect(parsed.pushed).toBe(false);
      expect(parsed).not.toHaveProperty('deployTargetSaved');
    });

    test('terminal: no write/push, prints names only (never the sentinel value)', async () => {
      const chunks: string[] = [];
      const record = (...a: unknown[]) => void chunks.push(a.map(String).join(' '));
      const logSpy = spyOn(console, 'log').mockImplementation(record as never);
      const errSpy = spyOn(console, 'error').mockImplementation(record as never);

      const command = new ConnectCommand(false);
      const result = await (async () => {
        try {
          return await (command as unknown as { executeImport: Function }).executeImport(
            fakeModule(planOutcome()),
            'dokploy',
            throwingCtx(),
            { dryRun: true } as ConnectOpts,
          );
        } finally {
          logSpy.mockRestore();
          errSpy.mockRestore();
        }
      })();

      expect(result).toEqual({ linked: false });
      const printed = chunks.join('\n');
      expect(printed).not.toContain(SENTINEL);
      expect(printed).toContain('DRY_VAR');
      expect(printed).toContain('UNCHANGED_VAR');
      expect(printed).toContain('CONFLICT_VAR');
      expect(printed).toContain('SKIPPED_VAR');
    });
  });
});

// ── --overwrite: set the branch's vars to EXACTLY Dokploy's set ────────────
//
// By-name lists (never a value), confirm defaults to no, `--yes` skips it,
// non-interactive without `--yes` refuses, `--dry-run` shows the lists and
// writes nothing, a reference value is never cleared, and — without
// `--overwrite` at all — behavior is byte-for-byte what it always was.

describe('dokploy import — --overwrite', () => {
  test('by-name lists: clear / replace / import / unchanged, computed against the FULL Dokploy set', async () => {
    const connector = createDokployConnector({
      fetch: fakeFetch({ env: 'SAME=1\nCHANGED=dokploy-value\nNEW=v', calls: [] }),
      env: { T: 'x' },
    });
    const outcome = await connector.import!(
      ctxWith({ localPlaintext: { SAME: '1', CHANGED: 'local-value', GONE: 'local-only' } }),
      { ...BASE_OPTS, baseUrl: 'https://d', application: 'app_1', tokenEnv: 'T', overwrite: true, yes: true },
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.imported.map((e) => e.varName).sort()).toEqual(['CHANGED', 'NEW']);
    expect(outcome.replacedNames).toEqual(['CHANGED']);
    expect(outcome.cleared).toEqual(['GONE']);
    expect(outcome.unchanged).toEqual(['SAME']);
  });

  test('CAP-673: --overwrite backfills a fresh connector entry for the SAME-value name too', async () => {
    const connector = createDokployConnector({
      fetch: fakeFetch({ env: 'SAME=1\nNEW=v', calls: [] }),
      env: { T: 'x' },
    });
    const outcome = await connector.import!(
      ctxWith({ localPlaintext: { SAME: '1' } }),
      { ...BASE_OPTS, baseUrl: 'https://d', application: 'app_1', tokenEnv: 'T', overwrite: true, yes: true },
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.unchanged).toEqual(['SAME']);
    expect(outcome.unchangedEntries).toHaveLength(1);
    const backfilled = outcome.unchangedEntries![0];
    expect(backfilled.varName).toBe('SAME');
    expect(backfilled.value).toBe('1');
    expect((backfilled.entry as ConnectorMetadata).service_name).toBe('demo-app');
  });

  test('a reference value (${{...}}) is never cleared — skipped and reported, not removed', async () => {
    const connector = createDokployConnector({
      fetch: fakeFetch({ env: 'PLAIN=1\nREF=${{project.OTHER}}', calls: [] }),
      env: { T: 'x' },
    });
    const outcome = await connector.import!(
      ctxWith({ localPlaintext: { PLAIN: '1', REF: 'old-local-value', GONE: 'x' } }),
      { ...BASE_OPTS, baseUrl: 'https://d', application: 'app_1', tokenEnv: 'T', overwrite: true, yes: true },
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.cleared).toEqual(['GONE']);
    expect(outcome.cleared).not.toContain('REF');
    expect(outcome.warnings).toEqual([{ code: 'DOKPLOY_REFERENCE_VALUE', names: ['REF'] }]);
  });

  test('confirm defaults to no: interactive + decline leaves everything unwritten, reports nothing changed', async () => {
    const confirmCalls: string[] = [];
    const connector = createDokployConnector({
      fetch: fakeFetch({ env: 'NEW=v', calls: [] }),
      env: { T: 'x' },
      confirm: async (message: string, defaultValue: boolean) => {
        confirmCalls.push(message);
        expect(defaultValue).toBe(false);
        return false;
      },
    });
    const outcome = await withTTY(() =>
      connector.import!(ctxWith({ localPlaintext: { GONE: 'x' } }), {
        nonTty: false,
        baseUrl: 'https://d',
        application: 'app_1',
        tokenEnv: 'T',
        overwrite: true,
      }),
    );
    expect(confirmCalls.length).toBe(1);
    expect(confirmCalls[0]).toContain('NEW');
    expect(confirmCalls[0]).toContain('GONE');
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.imported).toEqual([]);
    expect(outcome.cleared).toEqual([]);
  });

  test('--yes skips the confirm entirely, even on a real TTY', async () => {
    const confirmCalls: true[] = [];
    const connector = createDokployConnector({
      fetch: fakeFetch({ env: 'NEW=v', calls: [] }),
      env: { T: 'x' },
      confirm: async () => {
        confirmCalls.push(true);
        return false;
      },
    });
    const outcome = await withTTY(() =>
      connector.import!(ctxWith(), {
        nonTty: false,
        baseUrl: 'https://d',
        application: 'app_1',
        tokenEnv: 'T',
        overwrite: true,
        yes: true,
      }),
    );
    expect(confirmCalls.length).toBe(0);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.imported.map((e) => e.varName)).toEqual(['NEW']);
  });

  test('non-interactive without --yes: DOKPLOY_CONFIRMATION_REQUIRED, zero requests to write anything', async () => {
    const connector = createDokployConnector({
      fetch: fakeFetch({ env: 'NEW=v', calls: [] }),
      env: { T: 'x' },
    });
    const outcome = await connector.import!(ctxWith({ localPlaintext: { GONE: 'x' } }), {
      ...BASE_OPTS,
      baseUrl: 'https://d',
      application: 'app_1',
      tokenEnv: 'T',
      overwrite: true,
    });
    expect(outcome.ok).toBe(false);
    expect((outcome as { code: string }).code).toBe('DOKPLOY_CONFIRMATION_REQUIRED');
    // Spec 3l: the refusal carries the terminal's question as a confirm, answered by the same command with --yes.
    const e = (outcome as { elicitation?: { kind: string; answer: { yes: string } } }).elicitation;
    expect(e?.kind).toBe('confirm');
    expect(e?.answer.yes.endsWith('--yes --json')).toBe(true);
  });

  test('--dry-run: shows the by-name lists, never prompts, and the caller writes nothing (Vince\'s rule)', async () => {
    const confirmCalls: true[] = [];
    const connector = createDokployConnector({
      fetch: fakeFetch({ env: 'SAME=1\nNEW=v', calls: [] }),
      env: { T: 'x' },
      confirm: async () => {
        confirmCalls.push(true);
        return true;
      },
    });
    const outcome = await withTTY(() =>
      connector.import!(ctxWith({ localPlaintext: { SAME: '1', GONE: 'x' } }), {
        nonTty: false,
        dryRun: true,
        baseUrl: 'https://d',
        application: 'app_1',
        tokenEnv: 'T',
        overwrite: true,
      }),
    );
    expect(confirmCalls.length).toBe(0);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // The PLAN is still reported by name — a dry run previews, it doesn't hide.
    expect(outcome.imported.map((e) => e.varName)).toEqual(['NEW']);
    expect(outcome.cleared).toEqual(['GONE']);
    expect(outcome.unchanged).toEqual(['SAME']);
  });

  test('without --overwrite: identical to today — no cleared/replacedNames fields at all, existing conflict rule applies', async () => {
    const connector = createDokployConnector({
      fetch: fakeFetch({ env: 'CHANGED=dokploy-value\nNEW=v', calls: [] }),
      env: { T: 'x' },
    });
    const outcome = await connector.import!(ctxWith({ localPlaintext: { CHANGED: 'local-value', GONE: 'x' } }), {
      ...BASE_OPTS,
      baseUrl: 'https://d',
      application: 'app_1',
      tokenEnv: 'T',
      // overwrite intentionally omitted
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.cleared).toBeUndefined();
    expect(outcome.replacedNames).toBeUndefined();
    // GONE is untouched — plain import never clears anything.
    expect(outcome.imported.map((e) => e.varName)).toEqual(['NEW']);
    expect(outcome.wouldAsk).toBeUndefined(); // non-dry-run, non-interactive → CHANGED is skipped, not asked
    expect(outcome.skipped).toEqual([{ name: 'CHANGED', code: 'IMPORT_CONFLICT_SKIPPED' }]);
  });

  test('--var is ignored entirely under --overwrite — a name outside the restriction is never wrongly cleared', async () => {
    // `--overwrite` acts on Dokploy's FULL importable set regardless of
    // `--var` (see `computeOverwritePlan`'s own doc): a restricted overwrite
    // that only looked at `--var`'s subset would otherwise clear a name
    // Dokploy still has, just because `--var` excluded it from view. The
    // property under test is exactly that — `RESTRICTED_OUT` is NOT in the
    // clear list — not that `--var` narrows an overwrite the way it narrows
    // a plain import.
    const connector = createDokployConnector({
      fetch: fakeFetch({ env: 'RESTRICTED_OUT=dokploy-value\nOTHER=v', calls: [] }),
      env: { T: 'x' },
    });
    const outcome = await connector.import!(
      ctxWith({ localPlaintext: { RESTRICTED_OUT: 'local-value' } }),
      { ...BASE_OPTS, baseUrl: 'https://d', application: 'app_1', tokenEnv: 'T', overwrite: true, yes: true, var: 'OTHER' },
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.cleared).not.toContain('RESTRICTED_OUT');
    expect(outcome.replacedNames).toContain('RESTRICTED_OUT');
  });

  describe('ConnectCommand.executeImport — a clear-only --overwrite actually removes the var on disk', () => {
    test('decrypt-verified: a cleared name is gone from .env and from keep.lock\'s entry for this branch', async () => {
      const ROOT = mkdtempSync(join(tmpdir(), 'capy-dokploy-overwrite-clear-'));
      try {
        const fm = new FileManager(ROOT);
        const projectKey = 'a'.repeat(64);
        const keep: KeepFile = {
          version: '3.0',
          org_id: 'o',
          project_id: 'p',
          project_name: 'demo',
          variables: {
            GONE: [{ resource_id: 'r1', branch: 'development', value_hash: 'h1' }],
            KEPT: [{ resource_id: 'r2', branch: 'development', value_hash: 'h2' }],
          },
        };
        fm.writeEncryptedEnvFile({ GONE: 'old-value', KEPT: 'still-here' }, projectKey, undefined, keep, 'development');

        const ctx = {
          pm: { readSyncState: () => null },
          fileManager: fm,
          serviceClient: {
            pushSecrets: () => {
              throw new Error('must not push — this test writes locally only');
            },
          },
          orgId: 'o',
          projectId: 'p',
          branch: 'development',
          userId: 'u',
          projectKey,
          keep,
          localPlaintext: { GONE: 'old-value', KEPT: 'still-here' },
        } as unknown as ResolvedContext;

        const outcome: ImportOutcome = { ok: true, source: { kind: 'compose', id: 'c1' }, imported: [], cleared: ['GONE'], replacedNames: [], unchanged: ['KEPT'], skipped: [], warnings: [] };
        const fakeModule: ConnectorModule = {
          name: 'dokploy',
          description: 'test double',
          kind: 'import',
          connect: async () => { throw new Error('not used'); },
          rotate: async () => { throw new Error('not used'); },
          import: async () => outcome,
        };

        const command = new ConnectCommand(false);
        const result = await (command as unknown as { executeImport: Function }).executeImport(
          fakeModule,
          'dokploy',
          ctx,
          { noPush: true } as ConnectOpts,
        );
        expect(result).toEqual({ linked: true });

        const onDisk = fm.readEncryptedEnvFile(projectKey);
        expect(onDisk.GONE).toBeUndefined();
        expect(onDisk.KEPT).toBe('still-here');
      } finally {
        rmSync(ROOT, { recursive: true, force: true });
      }
    });
  });
});
