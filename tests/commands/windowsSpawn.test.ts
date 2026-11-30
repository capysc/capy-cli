/**
 * Windows spawn planning (windowsSpawn.ts): platform forced to win32 and a fake
 * file system, so every decision is checked on any machine. What cmd.exe then
 * does with the line is checked on a real Windows runner (see ci.yml).
 */
import { describe, test, expect } from 'bun:test';
import { planSpawn, type SpawnPlan, type SpawnRequest } from '../../src/commands/windowsSpawn';

const CWD = 'C:\\proj';

const fakeFiles = (...files: string[]): ((p: string) => boolean) => {
  const known = new Set(files.map((f) => f.toLowerCase()));
  return (p) => known.has(p.toLowerCase());
};

const win = (over: Partial<SpawnRequest> & Pick<SpawnRequest, 'command'>): SpawnPlan =>
  planSpawn({
    args: [],
    env: { PATH: 'C:\\bin;C:\\php;C:\\nodejs', PATHEXT: '.COM;.EXE;.BAT;.CMD' },
    cwd: CWD,
    platform: 'win32',
    isFile: fakeFiles('C:\\php\\php.exe', 'C:\\nodejs\\npm.cmd', 'C:\\bin\\git.exe'),
    ...over,
  });

/** The command line inside the quotes `cmd.exe /d /s /c "..."` strips (/s). */
const cmdLine = (plan: SpawnPlan): string => {
  if (plan.kind !== 'spawn') throw new Error('not a spawn plan');
  const last = plan.args[3];
  return last.slice(1, -1);
};

/** What cmd.exe's own parsing leaves of a line: each caret takes the next character literally. */
const afterCaretPass = (line: string): string => line.replace(/\^([\s\S])/g, '$1');

/** Characters that would run something if cmd.exe saw them unescaped and outside quotes. */
const DANGEROUS = /[&|<>()%^"!`;,*?[\]]/;

/** The metacharacters left once caret pairs are taken out: there must be none, every one is escaped. */
const unescapedDanger = (line: string): string => line.replace(/\^[\s\S]/g, '').split('').filter((c) => DANGEROUS.test(c)).join('');

/** Dangerous characters outside double quotes in a line that has real quotes (what a batch file's `%*` is parsed as). */
const outsideQuotes = (text: string): string =>
  text
    .split('')
    .reduce<{ readonly inQuote: boolean; readonly found: string }>(
      (st, c) => (c === '"' ? { ...st, inQuote: !st.inQuote } : st.inQuote || !DANGEROUS.test(c) ? st : { ...st, found: st.found + c }),
      { inQuote: false, found: '' },
    ).found;

describe('planSpawn: a real executable goes straight to spawn, no shell, args untouched', () => {
  test('php.exe with an argument that has spaces and quotes', () => {
    const args = ['-r', "echo 'hello world';"];
    const plan = win({ command: 'php', args });
    expect(plan).toEqual({ kind: 'spawn', file: 'C:\\php\\php.EXE', args, options: {} });
  });

  test('git commit -m "fix login": the message stays one argument', () => {
    const args = ['commit', '-m', 'fix login'];
    expect(win({ command: 'git', args })).toEqual({ kind: 'spawn', file: 'C:\\bin\\git.EXE', args, options: {} });
  });

  test('an explicit .exe extension and a full path both resolve', () => {
    expect(win({ command: 'git.exe' })).toMatchObject({ file: 'C:\\bin\\git.exe' });
    expect(win({ command: 'C:\\bin\\git.exe' })).toMatchObject({ file: 'C:\\bin\\git.exe' });
  });

  test('arguments full of cmd.exe metacharacters are passed as they are to an .exe', () => {
    const args = ['a&b', '100%', '%PATH%', '^', 'x|y', '<z>', 'say "hi"', '', 'C:\\dir\\', 'two  spaces'];
    expect(win({ command: 'php', args })).toMatchObject({ args, options: {} });
  });

  test('a newline in an argument is fine for an .exe (Node quotes it); only cmd.exe cannot carry it', () => {
    expect(win({ command: 'php', args: ['a\nb'] })).toMatchObject({ kind: 'spawn', args: ['a\nb'] });
  });
});

describe('planSpawn: lookup', () => {
  test('PATH order decides, then PATHEXT order within a directory', () => {
    const files = fakeFiles('C:\\php\\php.bat', 'C:\\php\\php.exe');
    expect(win({ command: 'php', isFile: files })).toMatchObject({ file: 'C:\\php\\php.EXE' });
    const batFirst = win({ command: 'php', isFile: files, env: { PATH: 'C:\\php', PATHEXT: '.BAT;.EXE' } });
    expect(cmdLine(batFirst)).toBe('C:\\php\\php.BAT');
  });

  test('the working directory is searched first, as cmd.exe does', () => {
    const plan = win({ command: 'git', isFile: fakeFiles('C:\\proj\\git.exe', 'C:\\bin\\git.exe') });
    expect(plan).toMatchObject({ file: 'C:\\proj\\git.EXE' });
  });

  test('PATH and PATHEXT are found whatever their case, PATHEXT defaults when absent', () => {
    const plan = win({ command: 'php', env: { Path: 'C:\\php' } });
    expect(plan).toMatchObject({ file: 'C:\\php\\php.EXE' });
    expect(win({ command: 'php', env: { path: 'C:\\php', pathext: '.EXE' } })).toMatchObject({ file: 'C:\\php\\php.EXE' });
  });

  test('quoted PATH entries and empty ones are tolerated', () => {
    expect(win({ command: 'php', env: { PATH: ';"C:\\php";' } })).toMatchObject({ file: 'C:\\php\\php.EXE' });
  });

  test('a directory with the command name is not a match', () => {
    expect(win({ command: 'php', isFile: fakeFiles() })).toEqual({ kind: 'spawn', file: 'php', args: [], options: {} });
  });

  test('a command with a separator is a path from the working directory, not looked up on PATH', () => {
    const files = fakeFiles('C:\\proj\\node_modules\\.bin\\cross-env.cmd', 'C:\\bin\\cross-env.cmd');
    const forward = win({ command: './node_modules/.bin/cross-env', isFile: files });
    const back = win({ command: '.\\node_modules\\.bin\\cross-env', isFile: files });
    expect(cmdLine(forward)).toBe('C:\\proj\\node_modules\\.bin\\cross-env.CMD');
    expect(back).toEqual(forward);
    expect(win({ command: 'node_modules/.bin/missing', isFile: files })).toMatchObject({ file: 'node_modules/.bin/missing' });
  });
});

describe('planSpawn: a .cmd or .bat goes through cmd.exe with every argument escaped', () => {
  test('npm.cmd: shape of the call', () => {
    const plan = win({ command: 'npm', args: ['run', 'test'] });
    expect(plan).toEqual({
      kind: 'spawn',
      file: 'cmd.exe',
      args: ['/d', '/s', '/c', '"C:\\nodejs\\npm.CMD ^"run^" ^"test^""'],
      options: { windowsVerbatimArguments: true },
    });
  });

  test('ComSpec names the shell when set', () => {
    const plan = win({ command: 'npm', env: { PATH: 'C:\\nodejs', ComSpec: 'C:\\Windows\\System32\\cmd.exe' } });
    expect(plan).toMatchObject({ file: 'C:\\Windows\\System32\\cmd.exe' });
  });

  const lineFor = (arg: string): string => cmdLine(win({ command: 'npm', args: [arg] })).replace('C:\\nodejs\\npm.CMD ', '');

  test.each([
    ['a b', '^"a^ b^"'],
    ['100%', '^"100^%^"'],
    ['%PATH%', '^"^%PATH^%^"'],
    ['a&&b', '^"a^&^&b^"'],
    ['x^y', '^"x^^y^"'],
    ['C:\\dir\\', '^"C:\\dir\\\\^"'],
    ['', '^"^"'],
    ['say "hi"', '^"say^ ^"^"hi^"^"^"'],
    ['a\\"b', '^"a\\\\^"^"b^"'],
    ['a\\\\"b', '^"a\\\\\\\\^"^"b^"'],
    ['& echo INJECTED', '^"^&^ echo^ INJECTED^"'],
  ])('single-escaped %j -> %s', (arg, expected) => {
    expect(lineFor(arg)).toBe(expected);
  });

  test('each argument is a separate quoted word, joined by single spaces', () => {
    const line = cmdLine(win({ command: 'npm', args: ['a b', '', 'c'] }));
    expect(line).toBe('C:\\nodejs\\npm.CMD ^"a^ b^" ^"^" ^"c^"');
  });

  test('a node_modules/.bin shim is escaped twice (cmd-shim re-parses %*)', () => {
    const files = fakeFiles('C:\\proj\\node_modules\\.bin\\cross-env.cmd');
    const plan = win({ command: 'cross-env', args: ['A=a b', '50%'], env: { PATH: 'C:\\proj\\node_modules\\.bin' }, isFile: files });
    expect(cmdLine(plan)).toBe('C:\\proj\\node_modules\\.bin\\cross-env.CMD ^^^"A=a^^^ b^^^" ^^^"50^^^%^^^"');
    expect(plan).toMatchObject({ file: 'cmd.exe', options: { windowsVerbatimArguments: true } });
  });

  test('a script path with spaces and parentheses is caret-escaped, not quoted', () => {
    const files = fakeFiles('C:\\Program Files (x86)\\tool\\tool.bat');
    const plan = win({ command: 'tool', env: { PATH: 'C:\\Program Files (x86)\\tool' }, isFile: files });
    expect(cmdLine(plan)).toBe('C:\\Program^ Files^ ^(x86^)\\tool\\tool.BAT');
  });

  const HOSTILE = [
    '& echo INJECTED',
    '" & echo INJECTED & "',
    'x\\" & echo INJECTED & \\"',
    '| echo INJECTED',
    '> out.txt',
    '< in.txt',
    '%PATH%',
    '%COMSPEC% /c calc',
    '!PATH!',
    '^& echo INJECTED',
    '`calc`',
    '(echo INJECTED)',
    'a;b,c',
    '*?[]',
    'C:\\dir\\',
    'C:\\dir\\\\',
    '"',
    '""',
    '\\',
    '',
  ];
  const shim = fakeFiles('C:\\proj\\node_modules\\.bin\\tool.cmd', 'C:\\nodejs\\npm.cmd');

  test.each([
    ['npm.cmd', 'npm', 'C:\\nodejs'],
    ['a node_modules shim', 'tool', 'C:\\proj\\node_modules\\.bin'],
  ])('%s: no metacharacter reaches cmd.exe unescaped, however hostile the argument', (_name, command, dir) => {
    const plan = win({ command, args: HOSTILE, env: { PATH: dir }, isFile: shim });
    const line = cmdLine(plan);
    // First pass (the /c line): every dangerous character is behind a caret.
    expect(unescapedDanger(line)).toBe('');
    // The line is one command: no line break, nothing that ends it.
    expect(line).not.toMatch(/[\r\n]/);
  });

  test('npm.cmd (single escape): what the batch file re-parses has no dangerous character outside quotes', () => {
    const plan = win({ command: 'npm', args: HOSTILE, env: { PATH: 'C:\\nodejs' }, isFile: shim });
    const reparsed = afterCaretPass(cmdLine(plan)).replace('C:\\nodejs\\npm.CMD ', '');
    expect(outsideQuotes(reparsed)).toBe('');
  });

  test('a node_modules shim (double escape): the second pass leaves only caret-escaped text', () => {
    const plan = win({ command: 'tool', args: HOSTILE, env: { PATH: 'C:\\proj\\node_modules\\.bin' }, isFile: shim });
    const onceDone = afterCaretPass(cmdLine(plan)).replace('C:\\proj\\node_modules\\.bin\\tool.CMD ', '');
    expect(unescapedDanger(onceDone)).toBe('');
  });

  test('an argument with a line break or NUL is refused for cmd.exe, with the code Node uses for it', () => {
    ['a\nb', 'a\rb', 'a\0b'].forEach((arg) => {
      expect(win({ command: 'npm', args: ['ok', arg] })).toEqual({ kind: 'refused', code: 'EINVAL', command: 'npm' });
    });
  });
});

describe('planSpawn: an unresolvable command', () => {
  test('is handed to spawn as it is: no shell, so Node reports ENOENT', () => {
    const args = ['hi & echo INJECTED'];
    expect(win({ command: 'nonexistent-tool', args })).toEqual({ kind: 'spawn', file: 'nonexistent-tool', args, options: {} });
  });

  test('cmd.exe built-ins (echo, dir) are not on PATH, so they are not run through a shell any more', () => {
    expect(win({ command: 'echo', args: ['hi'] })).toEqual({ kind: 'spawn', file: 'echo', args: ['hi'], options: {} });
    expect(win({ command: 'dir' })).toMatchObject({ file: 'dir', options: {} });
  });

  test('a file that is not a PATHEXT type is not guessed at', () => {
    expect(win({ command: 'script.js', isFile: fakeFiles('C:\\bin\\script.js') })).toMatchObject({ file: 'script.js' });
  });
});

describe('planSpawn: everywhere but Windows it is the plain command', () => {
  test.each(['darwin', 'linux', 'freebsd'] as const)('%s', (platform) => {
    const args = ['-r', "echo 'hello world';", '& echo', '%PATH%'];
    const plan = planSpawn({
      command: 'php',
      args,
      env: { PATH: '/usr/bin', PATHEXT: '.CMD' },
      cwd: '/proj',
      platform,
      isFile: () => true, // would resolve everything if it were asked
    });
    expect(plan).toEqual({ kind: 'spawn', file: 'php', args, options: {} });
    expect(Object.keys(plan.kind === 'spawn' ? plan.options : {})).toEqual([]);
  });
});
