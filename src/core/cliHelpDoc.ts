/**
 * Builds a stable, machine-readable document describing every command this
 * CLI registers — served by `capy help --json` (CAP-681).
 *
 * The whole point is that this can never drift from the real command tree:
 * `buildCliHelpDoc` walks the live Commander `program` object at runtime
 * rather than hand-maintaining a parallel list, so a command added to
 * `index.ts`/`index-dev.ts` shows up here automatically. It is a pure
 * function (`Command` in, plain data out) so it is testable without spawning
 * a process.
 */
import { Option, type Argument, type Command } from 'commander';
import { ERROR_CODES } from '../types/index';
import { ELICITATION_HELP } from '../ui/elicitation';
import { PAIRING_PRESENTATION } from '../ui/pairingPresentation';
import { DEPLOY_DOKPLOY_PLAN_SCHEMA, DEPLOY_VERCEL_PLAN_SCHEMA } from '../commands/deployDiscover/schema';
import { bareSetupOptions } from './bareSetupFlags';
import { REMOTE_OPTION_DESCRIPTION, bareSignInOptions } from './remoteFlag';

export interface CliArgumentDoc {
  name: string;
  required: boolean;
  variadic: boolean;
}

export interface CliOptionDoc {
  flags: string;
  long: string;
  description: string;
  default?: unknown;
  negatable: boolean;
}

/**
 * A way of running a command that is not a sub-command of its own (`capy deploy dokploy --discover`):
 * what to type, which flags belong to it, and what it reads. Structured, so an agent never has to
 * parse prose to learn that a mode exists.
 */
export interface CliModeDoc {
  /** What is typed, e.g. `capy deploy dokploy --discover`. */
  invocation: string;
  description: string;
  /** The flags that belong to this mode (a subset of the command's `options`). */
  flags: string[];
  supportsJson: boolean;
  /** Always prints exactly what `--json` prints, in a terminal or not, and never prompts. */
  alwaysJson: boolean;
  supportsDryRun: boolean;
  /** Key under the top-level `schemas` of the file this mode reads (`--plan`), when it reads one. */
  planSchema?: string;
}

export interface CliCommandDoc {
  name: string;
  /** Full space-joined path from the root, e.g. "deploy targets-remove". */
  path: string;
  description: string;
  arguments: CliArgumentDoc[];
  options: CliOptionDoc[];
  supportsJson: boolean;
  /** Honors the global `-d/--dry-run` (previews, or refuses a path that cannot preview with `DRY_RUN_UNSUPPORTED`). */
  supportsDryRun: boolean;
  /** Modes of this command that are not sub-commands, when it has any. */
  modes?: CliModeDoc[];
  subcommands: CliCommandDoc[];
}

/** Bare `capy` (no subcommand): the flags only it takes. They are registered on the root only for a bare invocation, so they are listed here. */
export interface CliRootDoc {
  description: string;
  options: CliOptionDoc[];
  supportsJson: boolean;
}

export interface CliHelpDoc {
  ok: true;
  name: string;
  version: string;
  /** What bare `capy` takes. Absent from docs made before it had flags. */
  root?: CliRootDoc;
  commands: CliCommandDoc[];
  /** JSON Schemas of the files commands read, by name (`deploy_dokploy_plan`, `deploy_vercel_plan`). */
  schemas: Record<string, unknown>;
  errorCodes: string[];
  conventions: {
    json: string;
    codes: string;
    /** What a command that writes from a folder does first, and how a difference is answered off a terminal (CAP-717). */
    conflicts?: string;
    /** Which commands run with no project folder, and how the organization is found. */
    orgs?: string;
    /** What an `elicitation` in a refusal is and what to do with it (CAP-748). */
    elicitation?: string;
    /** How an agent runs `capy pair` and shows its link step (the one agent pairing flow). */
    readonly pairing: typeof PAIRING_PRESENTATION;
  };
}

/** `capy help <command> --json`: that command alone, so an agent never loads every command to use one. */
export interface CliCommandHelpDoc {
  ok: true;
  name: string;
  version: string;
  command: CliCommandDoc;
  /** The plan schemas the command's modes read, when it has any. */
  schemas?: Record<string, unknown>;
}

/** Commander doesn't expose a public getter for a hidden command — `._hidden` is the only signal. */
function isHiddenCommand(cmd: Command): boolean {
  return (cmd as unknown as { _hidden?: boolean })._hidden === true;
}

function optionDoc(option: Option): CliOptionDoc {
  const withDefault: CliOptionDoc = {
    flags: option.flags,
    // A short-only option (e.g. `-D <name>`) has no `.long` — fall back to
    // the bare short flag rather than the full `flags` string, so `long`
    // never carries a value placeholder.
    long: option.long ?? option.short ?? option.flags,
    description: option.description ?? '',
    negatable: option.negate === true,
  };
  return option.defaultValue !== undefined
    ? { ...withDefault, default: option.defaultValue }
    : withDefault;
}

function argumentDoc(arg: Argument): CliArgumentDoc {
  return {
    name: arg.name(),
    required: arg.required,
    variadic: arg.variadic,
  };
}

/**
 * The commands that honor the global `--dry-run`. A command is listed only once
 * it previews or refuses; the rest still ignore the flag.
 */
export const DRY_RUN_COMMANDS: ReadonlySet<string> = new Set([
  'add',
  'agents',
  'connect',
  'deploy',
  'edit',
  'project create',
  'project delete',
  'project restore',
  'projects rename',
  'remove',
  'secrets',
  'secrets set',
  'secrets deploy',
  'setup',
]);

/** The JSON Schemas published in `capy help --json`. */
export const HELP_SCHEMAS: Readonly<Record<string, unknown>> = {
  deploy_dokploy_plan: DEPLOY_DOKPLOY_PLAN_SCHEMA,
  deploy_vercel_plan: DEPLOY_VERCEL_PLAN_SCHEMA,
};

/**
 * Modes that are flags of a command rather than sub-commands, by command path.
 * `capy deploy vercel --discover` is the same mode with another target: it is not listed
 * separately, and its plan schema is published under `schemas.deploy_vercel_plan`.
 */
export const COMMAND_MODES: Readonly<Record<string, readonly CliModeDoc[]>> = {
  deploy: [
    {
      invocation: 'capy deploy dokploy --discover',
      // COPY-FLAG: minimal and neutral.
      description: 'Find the Dokploy services that match Capy projects, check a plan for them, and write the deploy targets as one pull request per repo. Pushes no values.',
      flags: ['--discover', '--plan', '--confirm', '--base-url', '--dry-run', '--json'],
      supportsJson: true,
      alwaysJson: true,
      supportsDryRun: true,
      planSchema: 'deploy_dokploy_plan',
    },
  ],
};

function commandDoc(cmd: Command, parentPath: string): CliCommandDoc {
  const name = cmd.name();
  const path = parentPath ? `${parentPath} ${name}` : name;
  const options = cmd.options.filter((o) => o.hidden !== true).map(optionDoc);
  const subcommands = cmd.commands.filter((c) => !isHiddenCommand(c)).map((c) => commandDoc(c, path));

  return {
    name,
    path,
    description: cmd.description() ?? '',
    arguments: (cmd.registeredArguments ?? []).map(argumentDoc),
    options,
    supportsJson: options.some((o) => o.long === '--json'),
    supportsDryRun: DRY_RUN_COMMANDS.has(path),
    ...(COMMAND_MODES[path] ? { modes: COMMAND_MODES[path].map((m) => ({ ...m, flags: [...m.flags] })) } : {}),
    subcommands,
  };
}

// COPY-FLAG: minimal and neutral.
const ROOT_DESCRIPTION =
  'Bare `capy` syncs a folder that is a Capy project. In a folder that is not one, in a terminal it asks how to set it up; with --json, --non-tty or no terminal it asks nothing: with questions left it refuses with INIT_INPUT_REQUIRED (exit 3) and one elicitation form, and when every answer is given as a flag it creates the project and first branch, links the folder (keep.lock) and pushes the .env. Linking to an existing project always needs --branch naming one of that project\'s branches.';

const versionOf = (program: Command): string => (program.version() ?? '').split('+')[0];

/** The registered command `words` names (`['branch']`, `['secrets', 'set']`), by name or alias; undefined when there is none. */
export function findCommand(program: Command, words: readonly string[]): Command | undefined {
  return words.reduce<Command | undefined>(
    (parent, word) => parent?.commands.find((c) => !isHiddenCommand(c) && (c.name() === word || c.aliases().includes(word))),
    program,
  );
}

/** Pure: the document of one command, or undefined when `words` names none. */
export function buildCommandHelpDoc(program: Command, words: readonly string[]): CliCommandHelpDoc | undefined {
  const found = findCommand(program, words);
  if (found === undefined || found === program) return undefined;
  const parentPath = words.slice(0, -1).reduce<{ readonly cmd: Command; readonly path: string }>(
    ({ cmd, path }, word) => {
      const next = findCommand(cmd, [word])!;
      return { cmd: next, path: path ? `${path} ${next.name()}` : next.name() };
    },
    { cmd: program, path: '' },
  ).path;
  const command = commandDoc(found, parentPath);
  const schemas = Object.fromEntries(
    (command.modes ?? []).flatMap((m) => (m.planSchema === undefined ? [] : [[m.planSchema, HELP_SCHEMAS[m.planSchema]]])),
  );
  return {
    ok: true,
    name: program.name(),
    version: versionOf(program),
    command,
    ...(Object.keys(schemas).length === 0 ? {} : { schemas }),
  };
}

/** Pure: walks the fully-registered `program` tree into a stable JSON document. */
export function buildCliHelpDoc(program: Command): CliHelpDoc {
  const commands = program.commands.filter((c) => !isHiddenCommand(c)).map((c) => commandDoc(c, ''));

  return {
    ok: true,
    name: program.name(),
    version: versionOf(program),
    root: { description: ROOT_DESCRIPTION, options: [...bareSetupOptions(), new Option('--remote', REMOTE_OPTION_DESCRIPTION), ...bareSignInOptions()].map(optionDoc), supportsJson: true },
    commands,
    schemas: { ...HELP_SCHEMAS },
    errorCodes: Object.values(ERROR_CODES),
    conventions: {
      json: 'Pass --json on any command whose supportsJson is true and parse stdout as JSON; prose (progress, prompts, errors) goes to stderr so stdout stays pure JSON.',
      codes: 'Branch only on the machine-readable `code` field (from --json output or a CapyError), never on human-readable message text — messages may be reworded without notice.',
      // COPY-FLAG: minimal and neutral; the contract is docs/conflict-resolution.md.
      conflicts:
        'Every command that writes from a folder (edit, add, remove, connect, rotate, push, checkout, org, deploy, deploy revoke, deploy targets-remove) runs bare `capy` first; `checkout -b` is the one exception (a new branch carries the uncommitted values of the folder). Off a terminal, if the folder and Capy differ on any variable, nothing is written, the exit code is 3, and stdout is {ok:false, code:"SECRETS_CONFLICT", conflict_id, conflicts:[{name, project, branch, type, pinned, local, remote}]} (fingerprints only, never values; a Dokploy value has {name, target, pinned, local, remote}). Folder-only rows omit pinned and list their available choices. Choosing an absent side removes that name. Ask the person to select from the choices for each row, then rerun the same command with --resolve NAME=<choice> for every row (NAME@TARGET=local|remote for a Dokploy value) and --conflict <conflict_id>. A state that moved since is SECRETS_CONFLICT_STALE with the fresh rows. There is no resolve-all. `secrets set` and `secrets deploy` take the same --resolve and --conflict for a location that changed since its row was listed.',
      // COPY-FLAG: minimal and neutral.
      orgs:
        'These commands work on an organization, not on a folder, and run with no project folder: users, grant-branch, revoke-branch, invite, kick, projects, projects rename --project-id, project create, project delete, project restore, secrets, secrets set, secrets deploy, system. The organization is the one in the keep.lock of the folder when it has one, else the only organization the account belongs to. With several organizations, no keep.lock and nobody to ask, `users --json`, `projects rename` and `project create|delete|restore` refuse with ORG_SELECTION_REQUIRED (exit 3), `orgs:[{id, name}]` and a form asking which; each of those commands takes `--org <id|name>`, which picks among the account\'s own organizations only.',
      elicitation: ELICITATION_HELP,
      pairing: PAIRING_PRESENTATION,
    },
  };
}
