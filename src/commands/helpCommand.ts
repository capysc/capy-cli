/**
 * `capy help [command...]`: the whole reference, or one command's. An agent asks for the command it is about to run,
 * so the answer has to be that command alone: the whole reference is far more than an agent's shell tool shows.
 */
import type { Command } from 'commander';
import { ERROR_CODES } from '../types/index';
import { buildCliHelpDoc, buildCommandHelpDoc, findCommand } from '../core/cliHelpDoc';
import { binName } from './binName';
import { refuse } from './refusal';

export function helpCommand(program: Command, words: readonly string[], options: { readonly json?: boolean; readonly devMode?: boolean }): void {
  const json = options.json === true;
  if (words.length === 0) {
    if (json) console.log(JSON.stringify(buildCliHelpDoc(program), null, 2));
    else program.outputHelp();
    return;
  }
  const command = findCommand(program, words);
  if (command === undefined) {
    const list = `${binName(options.devMode === true)} help`;
    refuse(json, {
      code: ERROR_CODES.COMMAND_NOT_FOUND,
      message: `There is no command called "${words.join(' ')}". Run \`${list}\` to see every command.`, // COPY-FLAG
      exitCode: 1,
      extra: { next_command: list },
    });
  }
  if (json) console.log(JSON.stringify(buildCommandHelpDoc(program, words)));
  else command.outputHelp();
}
