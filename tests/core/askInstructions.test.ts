/** Every question says how to ask it, so the AGENTS block does not have to. */
import { describe, expect, test } from 'bun:test';
import { Command } from 'commander';
import { askInstructions, withInstructions, type ElicitationField } from '../../src/ui/elicitation';
import { refusalJson } from '../../src/commands/refusal';
import { buildCommandHelpDoc } from '../../src/core/cliHelpDoc';
import { conflictInstructions } from '../../src/sync/conflicts';
import { projectDeletedInstructions } from '../../src/errors/projectDeleted';

const confirm = { kind: 'confirm', question: 'Delete it?', details: {}, display: '| a |', answer: { yes: 'capy x --yes' } } as const;
const form = (fields: readonly ElicitationField[]) => ({ kind: 'form', question: 'Q?', details: {}, display: '| a |', fields, answer: { rerun: 'capy x <a>' } }) as const;
const typed = { name: 'a', type: 'string', pattern: '.' } as const;
const choice = (n: number) => ({ ...typed, name: 'b', options: Array.from({ length: n }, (_, i) => ({ value: `v${i}`, label: `L${i}` })) });

describe('askInstructions', () => {
  test('a yes/no runs its command only after a yes', () => {
    expect(askInstructions(confirm)).toContain('Run `answer.yes` only after the human says yes; on no, stop.');
  });

  test('a form names each field by how it is asked: typed, chosen, too many for a question tool, already decided', () => {
    expect(askInstructions(form([typed]))).toContain('`a` is typed in: ask it in chat.');
    expect(askInstructions(form([choice(2)]))).toContain('`b`: offer its `options` word for word');
    expect(askInstructions(form([choice(5)]))).toContain('`b` has more choices than a question tool holds');
    expect(askInstructions(form([choice(1)]))).toContain('`b` has one answer, "L0"');
    expect(askInstructions(form([typed, choice(2)]))).toContain('ask the human all 2 questions together');
  });

  test('a refusal adds them, and leaves a link or its own instructions alone', () => {
    const out = JSON.parse(refusalJson({ code: 'X', message: 'm', exitCode: 3, extra: { elicitation: confirm } }));
    expect(out.elicitation.instructions).toBe(askInstructions(confirm));
    const own = { ...confirm, instructions: 'mine' };
    expect(withInstructions(own)).toBe(own);
    const link = { kind: 'link', url: 'u' };
    expect(withInstructions(link)).toBe(link);
  });
});

describe('conflictInstructions', () => {
  const row = { name: 'A', project: 'p', branch: 'b', type: 'modified', pinned: null, local: 'l', remote: 'r' } as any;
  test('names the flags the rows take, and nothing when no row is listed', () => {
    expect(conflictInstructions([])).toBeUndefined();
    expect(conflictInstructions([row])).toContain('`--resolve NAME=<choice>`');
    expect(conflictInstructions([row])).not.toContain('NAME@TARGET');
    expect(conflictInstructions([{ name: 'A', target: 't', pinned: null, local: 'l', remote: 'r' } as any])).toContain('NAME@TARGET');
    expect(conflictInstructions([{ ...row, choices: ['local', 'remote'] }])).toContain('Offer only the `choices` of the row');
  });
});

test('a deleted project: stop, who restores it, never a new one', () => {
  const text = projectDeletedInstructions('/nowhere');
  expect(text).toContain('Stop and tell the human');
  expect(text).toContain('Never create a new project');
});

describe('capy help <command> --json', () => {
  const program = new Command('capy').version('1.2.3+x');
  const secrets = program.command('secrets').description('s');
  secrets.command('set').description('set one').option('--json', 'j');
  program.command('gone', { hidden: true });

  test('is that command alone, sub-commands by their path', () => {
    expect(buildCommandHelpDoc(program, ['secrets', 'set'])).toMatchObject({ ok: true, version: '1.2.3', command: { path: 'secrets set', supportsJson: true } });
    expect(buildCommandHelpDoc(program, ['secrets'])!.command.subcommands.map((c) => c.path)).toEqual(['secrets set']);
  });

  test('an unknown or hidden command is not found', () => {
    expect(buildCommandHelpDoc(program, ['nope'])).toBeUndefined();
    expect(buildCommandHelpDoc(program, ['gone'])).toBeUndefined();
    expect(buildCommandHelpDoc(program, ['secrets', 'nope'])).toBeUndefined();
  });
});
