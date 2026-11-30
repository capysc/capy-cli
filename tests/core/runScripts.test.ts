/** CAP-960: setup wraps package.json's local scripts with `capy run`, in place. */
import { describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isShellChain, onlyCapyWrapped, planScripts, runReport, wireScripts, wrapForBase, wrapScriptsText } from '../../src/core/runScripts';
import { scriptsWrappedByCapy, sharedSetupFiles } from '../../src/git/setupKeep';

const pkg = (scripts: Record<string, string>, indent: number | string = 2) => `${JSON.stringify({ name: 'web', scripts, dependencies: { next: '15' } }, null, indent)}\n`;

describe('which scripts are wrapped', () => {
  test('local scripts only: build, deploy, lint and lifecycle hooks are left alone', () => {
    const plan = planScripts({ dev: 'next dev', build: 'next build', start: 'next start', test: 'vitest', 'test:e2e': 'playwright test', lint: 'eslint .', postinstall: 'prisma generate', deploy: 'vercel', storybook: 'storybook dev' });
    expect(plan.wrap).toEqual(['dev', 'test', 'test:e2e', 'storybook']);
  });

  test('variants that build, ship or install are not local', () => {
    expect(planScripts({ storybook: 'storybook dev', 'storybook:build': 'storybook build', 'dev:deploy': 'x', 'serve:prod': 'y', 'test:watch': 'vitest -w' }).wrap).toEqual(['storybook', 'test:watch']);
  });

  test('start counts only when there is no dev script', () => {
    expect(planScripts({ start: 'react-scripts start', build: 'react-scripts build' }).wrap).toEqual(['start']);
    expect(planScripts({ dev: 'next dev', start: 'next start' }).wrap).toEqual(['dev']);
  });

  test('already wrapped and chained command lines are skipped, with why', () => {
    const plan = planScripts({ dev: 'capy run -- next dev', test: 'NODE_ENV=test jest', e2e: 'npm run build && playwright test', serve: 'capy-staging run -- node server.js' });
    expect(plan.wrap).toEqual([]);
    expect(plan.skipped).toEqual([
      { name: 'dev', reason: 'already_wrapped' },
      { name: 'test', reason: 'shell_chain' },
      { name: 'e2e', reason: 'shell_chain' },
      { name: 'serve', reason: 'already_wrapped' },
    ]);
  });

  test('shell operators inside quotes are not a chain', () => {
    expect(isShellChain('concurrently "next dev" "tsc -w"')).toBe(false);
    expect(isShellChain("node -e 'a && b'")).toBe(false);
    expect(isShellChain('cross-env NODE_ENV=dev next dev')).toBe(false);
    expect(isShellChain('next dev | pino-pretty')).toBe(true);
    expect(isShellChain('echo $(date)')).toBe(true);
  });
});

describe('wrapping in place', () => {
  test('only the wrapped values change, the rest of the file is byte for byte', () => {
    const text = '{\n    "name": "web",\n    "scripts": {\n        "dev":   "next dev",\n        "build": "next build"\n    }\n}';
    expect(wrapScriptsText(text, ['dev'], 'capy')).toBe('{\n    "name": "web",\n    "scripts": {\n        "dev":   "capy run -- next dev",\n        "build": "next build"\n    }\n}');
  });

  test('a value that also appears elsewhere falls back to the JSON with the file\'s own indentation', () => {
    const text = pkg({ dev: 'next dev', 'dev:alt': 'next dev' }, '\t');
    const out = wrapScriptsText(text, ['dev'], 'capy-staging');
    expect(JSON.parse(out).scripts).toEqual({ dev: 'capy-staging run -- next dev', 'dev:alt': 'next dev' });
    expect(out).toContain('\n\t"name"');
    expect(out.endsWith('}\n')).toBe(true);
  });

  test('values with escapes are wrapped as JSON', () => {
    const text = pkg({ dev: 'node -e "console.log(\\"hi\\")"' });
    expect(JSON.parse(wrapScriptsText(text, ['dev'], 'capy')).scripts.dev).toBe('capy run -- node -e "console.log(\\"hi\\")"');
  });
});

describe('wireScripts and the run report', () => {
  const folder = () => mkdtempSync(join(tmpdir(), 'capy-scripts-'));

  test('yes wraps and says how to run the app', () => {
    const dir = folder();
    writeFileSync(join(dir, 'package.json'), pkg({ dev: 'next dev', build: 'next build', e2e: 'a && b' }));
    writeFileSync(join(dir, 'pnpm-lock.yaml'), '');
    const wired = wireScripts(dir, 'capy', true);
    expect(wired).toEqual({ file: 'package.json', wrapped: ['dev'], skipped: [{ name: 'e2e', reason: 'shell_chain' }] });
    expect(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).scripts).toEqual({ dev: 'capy run -- next dev', build: 'next build', e2e: 'a && b' });
    const report = runReport(wired, 'capy', dir);
    expect(report.command).toBe('pnpm run dev');
    expect(report.note).toContain('"e2e"');
  });

  test('no leaves package.json as it is and says to prefix the command', () => {
    const dir = folder();
    const text = pkg({ dev: 'next dev' });
    writeFileSync(join(dir, 'package.json'), text);
    const wired = wireScripts(dir, 'capy', false);
    expect(wired?.wrapped).toEqual([]);
    expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(text);
    expect(runReport(wired, 'capy', dir).command).toBe('capy run -- npm run dev');
  });

  test('no package.json: nothing changes and there is no command', () => {
    const dir = folder();
    expect(wireScripts(dir, 'capy', true)).toBeUndefined();
    expect(runReport(undefined, 'capy', dir).command).toBeNull();
  });
});

describe('the shared setup commit', () => {
  const repo = (text: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'capy-scripts-git-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
    git('init', '-q');
    // A machine with no Git identity (CI) gets a test one; otherwise the machine's own is used.
    if (spawnSync('git', ['config', 'user.email'], { cwd: dir }).status !== 0) {
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'test');
    }
    git('config', 'commit.gpgsign', 'false');
    writeFileSync(join(dir, 'package.json'), text);
    git('add', 'package.json');
    git('commit', '-qm', 'init');
    return dir;
  };

  test('package.json joins keep.lock when Capy\'s wrapping is its only change', () => {
    const dir = repo(pkg({ dev: 'next dev', build: 'next build' }));
    wireScripts(dir, 'capy-staging', true);
    expect(scriptsWrappedByCapy(dir)).toBe(true);
    writeFileSync(join(dir, 'keep.lock'), '{}');
    expect(sharedSetupFiles(dir).files).toContain('package.json');
  });

  test('an edit of the user\'s own keeps package.json out', () => {
    const dir = repo(pkg({ dev: 'next dev' }));
    writeFileSync(join(dir, 'package.json'), pkg({ dev: 'capy run -- next dev', lint: 'eslint .' }));
    expect(scriptsWrappedByCapy(dir)).toBe(false);
  });

  test('onlyCapyWrapped and wrapForBase', () => {
    const before = pkg({ dev: 'next dev' });
    const after = pkg({ dev: 'capy run -- next dev' });
    expect(onlyCapyWrapped(before, after)).toBe(true);
    expect(onlyCapyWrapped(undefined, after)).toBe(false);
    // Only what the setup commit wrapped, and only where the base still has that command.
    expect(JSON.parse(wrapForBase(pkg({ dev: 'next dev', test: 'vitest' }), before, after)!).scripts).toEqual({ dev: 'capy run -- next dev', test: 'vitest' });
    expect(wrapForBase(pkg({ dev: 'next dev --turbo' }), before, after)).toBeUndefined();
    expect(wrapForBase(after, before, after)).toBeUndefined();
    expect(onlyCapyWrapped(before, after.replace(/\n/g, '\r\n'))).toBe(true);
  });
});
