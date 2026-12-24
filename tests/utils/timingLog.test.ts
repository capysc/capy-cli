import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';
import { resultCodeOf, routeOf, serviceOf, unionMs } from '../../src/utils/timingLog';

const MODULE = JSON.stringify(join(__dirname, '../../src/utils/timingLog.ts'));
const CLI = join(__dirname, '../../bin/capy-staging');

function runScript(dir: string, body: string, args: string[] = [], env: Record<string, string | undefined> = {}) {
  const file = join(dir, 'probe.ts');
  writeFileSync(file, `const t = require(${MODULE});\nt.startTimingLog('1.2.3', 'capy');\n${body}\n`);
  return spawnSync('bun', [file, ...args], { env: { ...process.env, ...env }, encoding: 'utf8' });
}

describe('timing log (CAP-953)', () => {
  test('logs routes, never identifiers or names', () => {
    expect(routeOf('/orgs/org_01ABC/projects/7f3e9a2b-1c/branches/br9')).toBe('/orgs/:id/projects/:id/branches/:id');
    expect(routeOf('/orgs/acme/projects/marketing-site/branches/staging')).toBe('/orgs/:id/projects/:id/branches/:id');
    expect(routeOf('/orgs/o1/projects/p1/repos/github.com/capysc/synthetic')).toBe('/orgs/:id/projects/:id/repos/:id/:id/:id');
    expect(routeOf('/v9/projects/marketing-site')).toBe('/v9/projects/:id');
    expect(routeOf('/v10/projects/marketing-site/env')).toBe('/v10/projects/:id/env');
    expect(routeOf('/auth/device/token')).toBe('/auth/device/token');
  });

  test('names the service, never the host', () => {
    expect(serviceOf('api.capy.sc', {})).toBe('capy-api');
    expect(serviceOf('keep.capy.sc', {})).toBe('keep');
    const env = { CAPY_API_URL: 'https://api.example:8443', CAPY_KEEP_ORIGIN: 'https://screen.example' };
    expect(serviceOf('api.example:8443', env)).toBe('capy-api');
    expect(serviceOf('screen.example', env)).toBe('keep');
    expect(serviceOf('api.example', env)).toBe('other');
    expect(serviceOf('api.capy.sc', env)).toBe('other');
    expect(serviceOf('staging-api.capy.sc', {})).toBe('other');
    expect(serviceOf('staging-keep.capy.sc', {})).toBe('other');
    expect(serviceOf('dokploy.acme-internal.com', { CAPY_API_URL: 'https://dokploy.acme-internal.com' })).toBe('capy-api');
    expect(serviceOf('api.vercel.com', {})).toBe('vercel');
    expect(serviceOf('internal.acme.example', {})).toBe('other');
  });

  test('takes only a top-level result code', () => {
    expect(resultCodeOf(JSON.stringify({ ok: false, code: 'PAIR_APPROVAL_PENDING' }, null, 2))).toBe('PAIR_APPROVAL_PENDING');
    expect(resultCodeOf(JSON.stringify({ ok: true, elicitation: { code: 'ABCD_EFGH' } }))).toBeNull();
    expect(resultCodeOf(JSON.stringify({ ok: false, code: 'ABCDEFGH' }))).toBeNull();
    expect(resultCodeOf('Pairing…\n{\n  "ok": false,\n  "code": "INIT_INPUT_REQUIRED"\n}\n')).toBe('INIT_INPUT_REQUIRED');
    expect(resultCodeOf('plain "code": "SECRET_VALUE" text')).toBeNull();
  });

  test('unions overlapping HTTP spans', () => {
    expect(unionMs([{ start_ms: 0, ms: 10 }, { start_ms: 5, ms: 10 }, { start_ms: 30, ms: 5 }])).toBe(20);
    expect(unionMs([])).toBe(0);
  });

  test('writes one line at exit with HTTP, waits and result code, and no query, ids or values', () => {
    const dir = mkdtempSync(join(tmpdir(), 'timing-'));
    const log = join(dir, 'timing.jsonl');
    const res = runScript(dir, `
      const http = require('http');
      const srv = http.createServer((q, r) => { r.statusCode = 202; r.end('{}'); }).listen(0, async () => {
        const port = srv.address().port;
        await fetch(new URL('http://127.0.0.1:' + port + '/orgs/acme/projects?code=SECRETCODE'));
        await t.timedWait('wait.approval', async () => { await fetch(new Request('http://127.0.0.1:' + port + '/auth/device/token', { method: 'POST' })); await new Promise(r => setTimeout(r, 30)); });
        await fetch('http://127.0.0.1:1/nothing').catch(() => {});
        process.stdout.write(JSON.stringify({ ok: false, code: 'PAIR_APPROVAL_PENDING' }) + '\\n');
        srv.close();
        process.exit(3);
      });`, [], { CAPY_TIMING_LOG: log, CAPY_BIN_NAME: 'capy-test' });
    expect(res.status).toBe(3);
    const text = readFileSync(log, 'utf8');
    expect(text).not.toContain('SECRETCODE');
    expect(text).not.toContain('acme');
    expect(text).not.toContain('127.0.0.1');
    const lines = text.trim().split('\n');
    expect(lines).toHaveLength(1);
    const rec = JSON.parse(lines[0]);
    expect(rec.exit).toBe(3);
    expect(rec.code).toBe('PAIR_APPROVAL_PENDING');
    expect(rec.bin).toBe('capy-test');
    expect(rec.http.map((h: any) => [h.method, h.route, h.status, h.in_wait])).toEqual([
      ['GET', '/orgs/:id/projects', 202, false],
      ['POST', '/auth/device/token', 202, true],
      ['GET', '/nothing', null, false],
    ]);
    expect(rec.waits[0].name).toBe('wait.approval');
    expect(rec.wait_ms).toBeGreaterThanOrEqual(25);
    expect(rec.local_ms).toBeCloseTo(rec.wall_ms - rec.network_ms - rec.wait_ms, 0);
  });

  test('Ctrl+C still writes its line', () => {
    const dir = mkdtempSync(join(tmpdir(), 'timing-'));
    const log = join(dir, 'timing.jsonl');
    const res = runScript(dir, `setTimeout(() => process.kill(process.pid, 'SIGINT'), 20); setTimeout(() => {}, 5000);`, [], { CAPY_TIMING_LOG: log });
    expect(res.signal ?? res.status).toBeTruthy();
    const rec = JSON.parse(readFileSync(log, 'utf8').trim());
    expect(rec.signal).toBe('SIGINT');
    expect(rec.exit).toBe(130);
  });

  test('writes nothing when CAPY_TIMING_LOG is unset', () => {
    const dir = mkdtempSync(join(tmpdir(), 'timing-'));
    const res = runScript(dir, `require('fs').writeFileSync(${JSON.stringify(join(dir, 'ran'))}, '1');`, [], { CAPY_TIMING_LOG: undefined });
    expect(res.status).toBe(0);
    expect(existsSync(join(dir, 'ran'))).toBe(true);
    expect(existsSync(join(dir, 'timing.jsonl'))).toBe(false);
  });

  test('the CLI logs command words and given flag names, never a flag value that looks like a flag', () => {
    if (!existsSync(join(__dirname, '../../dist/index-dev.js'))) return; // needs `bun run build`
    const dir = mkdtempSync(join(tmpdir(), 'timing-'));
    const log = join(dir, 'timing.jsonl');
    spawnSync('node', [CLI, 'setup', '--json', '--title', '-secretish', '--description', 'x'], {
      cwd: dir,
      env: { ...process.env, CAPY_TIMING_LOG: log, CAPY_GLOBAL_DIR_NAME: `.capy-timing-test-${process.pid}`, CAPY_API_URL: 'http://127.0.0.1:1' },
      encoding: 'utf8',
    });
    const rec = JSON.parse(readFileSync(log, 'utf8').trim().split('\n')[0]);
    expect(rec.command).toEqual(['setup']);
    expect(rec.flags.toSorted()).toEqual(['--description', '--json', '--title']);
    expect(readFileSync(log, 'utf8')).not.toContain('secretish');
    expect(rec.bin).toBe('capy-staging');
  });
});
