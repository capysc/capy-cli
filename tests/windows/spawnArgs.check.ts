/**
 * Real-Windows check that arguments reach a child exactly as given (CI,
 * windows-latest). Not a bun test: it is bundled with esbuild and run with
 * node, because what it checks is Node's spawn plus cmd.exe, which only exist
 * together on Windows.
 *
 *   node spawnArgs.cjs [path-to-capy.exe]
 *
 * It spawns through src/commands/windowsSpawn.ts, with real executables and
 * with generated .cmd shims (npm-style, and a node_modules/.bin shim in
 * cmd-shim's own layout), and checks that every argument comes out the other
 * side unchanged and that an argument cannot run anything. When a capy.exe is
 * given, the same checks go through `capy.exe run -- ...` as well.
 */
import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { planSpawnHere } from '../../src/commands/windowsSpawn';

const capyExe: string | undefined = process.argv[2];

const root = mkdtempSync(join(tmpdir(), 'capy-spawn-'));
const marker = join(root, 'INJECTED.txt');

// What the child does: print its own argv as JSON, one line.
const echoJs = join(root, 'echo-args.js');
writeFileSync(echoJs, 'console.log(JSON.stringify(process.argv.slice(2)));\n');

const NODE = process.execPath;

// An npm-style shim: a plain .cmd that forwards %* to node. In a directory
// with a space and parentheses in its name, like "Program Files (x86)".
const plainDir = join(root, 'plain dir (x86)');
mkdirSync(plainDir, { recursive: true });
writeFileSync(join(plainDir, 'echo-plain.cmd'), `@ECHO off\r\n"${NODE}" "${echoJs}" %*\r\n`);

// A node_modules/.bin shim in the layout cmd-shim writes.
const binDir = join(root, 'proj', 'node_modules', '.bin');
mkdirSync(binDir, { recursive: true });
writeFileSync(
  join(binDir, 'echo-shim.cmd'),
  [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    '',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & ' + `"${NODE}" "${echoJs}" %*`,
    '',
  ].join('\r\n'),
);

// A plain .bat that forwards its parameters.
writeFileSync(join(plainDir, 'echo-bat.bat'), `@ECHO off\r\n"${NODE}" "${echoJs}" %*\r\n`);

const injection = (suffix: string): string[] => [
  `& echo INJECTED> "${marker}"${suffix}`,
  `" & echo INJECTED> "${marker}" & "`,
  `| echo INJECTED> "${marker}"`,
  `x\\" & echo INJECTED> "${marker}" & \\"`,
  `%COMSPEC% /c echo INJECTED> "${marker}"`,
];

const ARGS: readonly string[] = [
  'hello world',
  "echo 'hello world';",
  'a&b',
  'a&&b',
  '100%',
  '%PATH%',
  'say "hi"',
  '"',
  'back\\"slash',
  'C:\\dir with space\\',
  '^',
  'x^y',
  'x|y',
  '<z>',
  '(a)',
  'a;b,c',
  '*?',
  '!PATH!',
  'two  spaces',
  '',
  ...injection(''),
];

type Spawned = { readonly status: number | null; readonly stdout: string; readonly stderr: string; readonly errorCode?: string };

const run = (command: string, args: readonly string[], cwd: string, pathDirs: readonly string[]): Spawned => {
  const env = { ...process.env, PATH: [...pathDirs, process.env.PATH ?? ''].join(delimiter) };
  const plan = planSpawnHere(command, args, env, cwd);
  if (plan.kind === 'refused') return { status: null, stdout: '', stderr: '', errorCode: plan.code };
  const r = spawnSync(plan.file, [...plan.args], { cwd, env, encoding: 'utf-8', ...plan.options });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', errorCode: (r.error as NodeJS.ErrnoException | undefined)?.code };
};

const viaCapy = (exe: string) => (command: string, args: readonly string[], cwd: string, pathDirs: readonly string[]): Spawned => {
  const env = { ...process.env, PATH: [...pathDirs, process.env.PATH ?? ''].join(delimiter) };
  const r = spawnSync(exe, ['run', '--', command, ...args], { cwd, env, encoding: 'utf-8' });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', errorCode: (r.error as NodeJS.ErrnoException | undefined)?.code };
};

/** The child's argv, from the last JSON line it printed. */
const argvOf = (stdout: string): unknown => {
  const lines = stdout.split(/\r?\n/).filter((l) => l.trim() !== '');
  try {
    return JSON.parse(lines[lines.length - 1] ?? '');
  } catch {
    return undefined;
  }
};

type Runner = typeof run;

const checksFor = (label: string, go: Runner): ReadonlyArray<{ readonly name: string; readonly problem: () => string | undefined }> => {
  const argsCheck = (name: string, command: string, prefix: readonly string[], cwd: string, pathDirs: readonly string[]) => ({
    name: `${label}: ${name}`,
    problem: (): string | undefined => {
      const r = go(command, [...prefix, ...ARGS], cwd, pathDirs);
      const got = argvOf(r.stdout);
      const want = [...ARGS];
      if (JSON.stringify(got) !== JSON.stringify(want)) {
        const firstBad = want.findIndex((a, i) => !Array.isArray(got) || got[i] !== a);
        return `argv differs at ${firstBad} (want ${JSON.stringify(want[firstBad])}, got ${JSON.stringify(Array.isArray(got) ? got[firstBad] : got)}); status=${r.status} stderr=${r.stderr.trim()}`;
      }
      return existsSync(marker) ? 'an argument was executed by cmd.exe (marker file exists)' : undefined;
    },
  });
  return [
    argsCheck('node.exe from PATH (real executable)', 'node', [echoJs], root, []),
    argsCheck('node.exe by full path', NODE, [echoJs], root, []),
    argsCheck('npm-style .cmd shim', 'echo-plain', [], root, [plainDir]),
    argsCheck('.cmd shim by explicit extension', 'echo-plain.cmd', [], root, [plainDir]),
    argsCheck('.bat script', 'echo-bat', [], root, [plainDir]),
    argsCheck('node_modules/.bin shim found from PATH', 'echo-shim', [], join(root, 'proj'), [binDir]),
    argsCheck('node_modules/.bin shim by relative path', '.\\node_modules\\.bin\\echo-shim', [], join(root, 'proj'), []),
    argsCheck('node_modules/.bin shim by relative path with forward slashes', './node_modules/.bin/echo-shim', [], join(root, 'proj'), []),
    {
      name: `${label}: the reported example, php -r "echo 'hello world';" shaped argv`,
      problem: (): string | undefined => {
        const want = ['-r', "echo 'hello world';"];
        const r = go('node', ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', '--', ...want], root, []);
        return JSON.stringify(argvOf(r.stdout)) === JSON.stringify(want) ? undefined : `got ${r.stdout.trim()} ${r.stderr.trim()}`;
      },
    },
    {
      name: `${label}: join('|') of the arguments, as in the report`,
      problem: (): string | undefined => {
        const r = go('node', ['-e', "console.log(process.argv.slice(1).join('|'))", 'hello world', 'a&b', '100%', 'say "hi"'], root, []);
        return r.stdout.trim() === 'hello world|a&b|100%|say "hi"' ? undefined : `got ${r.stdout.trim()} ${r.stderr.trim()}`;
      },
    },
    {
      name: `${label}: cmd.exe built-in \`echo hi there\` still works`,
      problem: (): string | undefined => {
        const r = go('echo', ['hi', 'there'], root, []);
        return r.status === 0 && r.stdout.includes('hi') && r.stdout.includes('there') ? undefined : `status=${r.status} out=${r.stdout.trim()} err=${r.stderr.trim()} ${r.errorCode ?? ''}`;
      },
    },
    {
      name: `${label}: a built-in with hostile arguments runs nothing`,
      problem: (): string | undefined => {
        const r = go('echo', injection(''), root, []);
        if (existsSync(marker)) return 'an argument was executed by cmd.exe (marker file exists)';
        return r.status === 0 ? undefined : `status=${r.status} err=${r.stderr.trim()} ${r.errorCode ?? ''}`;
      },
    },
    {
      name: `${label}: an unknown command fails with a non-zero exit and runs nothing`,
      problem: (): string | undefined => {
        const r = go('definitely-not-a-command-xyz', ['a', ...injection('')], root, []);
        if (existsSync(marker)) return 'an argument was executed by cmd.exe (marker file exists)';
        return r.status !== null && r.status !== 0 ? undefined : `status=${r.status} ${r.errorCode ?? ''}`;
      },
    },
  ];
};

const all = [
  ...checksFor('direct', run),
  ...(capyExe === undefined ? [] : checksFor('capy run', viaCapy(capyExe))),
];

const failures = all
  .map((c) => ({ name: c.name, problem: c.problem() }))
  .filter((r): r is { name: string; problem: string } => r.problem !== undefined);

all.forEach((c) => {
  const failed = failures.find((f) => f.name === c.name);
  console.log(`${failed ? 'FAIL' : 'ok  '} ${c.name}${failed ? `\n       ${failed.problem}` : ''}`);
});
console.log(`${all.length - failures.length}/${all.length} passed${capyExe === undefined ? ' (capy.exe not given: capy run not exercised)' : ''}`);
process.exit(failures.length === 0 ? 0 : 1);
