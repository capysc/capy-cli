/**
 * An elicitation: a question a command cannot answer, handed to the agent that ran it so the agent can put it
 * to the human. It rides inside a `--json` refusal (exit 3) next to the refusal's `code`, and never replaces it.
 *
 * Three kinds, one shape each:
 *   - `confirm`: a yes/no. `answer.yes` is the exact command to run when the human says yes.
 *   - `form`: one or more values. `fields` describes each; `answer.rerun` is the command to run with the values filled in.
 *
 * `details` is what the human needs to decide. It is built from names and ids only: never a value, a hash or ciphertext.
 * `display` is the same information as a markdown table (`ui/elicitationDisplay.ts`). The agent prints it exactly as
 * given before asking `question`, so every human sees the same list.
 */

import { SETUP_COPY } from '../core/setupCopy';

export interface ElicitationField {
  readonly name: string;
  readonly type: 'string';
  /**
   * What the string is, beside its JSON-schema `type` (as JSON Schema's `format`): `folder` when each value names a
   * folder, so Keep draws its choices as folders.
   */
  readonly format?: 'folder';
  /** A regular expression (as a string) the value must match. */
  readonly pattern: string;
  /** A value the human can accept as is. Absent when there is no sensible one. */
  readonly default?: string;
  /** CAP-951: what the `default` of a typed field is, shown under it as a choice (`askOf`). */
  readonly defaultDescription?: string;
  /** The question to ask the human for this field. Ask it, then its `description`. */
  readonly question?: string;
  /** What the field is, for the human. Absent when the name says it all. */
  readonly description?: string;
  /**
   * When present, the answer is one of these `value`s; `label` is what the human is shown, and `description` (when
   * there is one) says what picking it does, shown under the label.
   */
  readonly options?: ReadonlyArray<ElicitationOption>;
  /** With `options`: the human may also type an answer of their own ("Other"), which must match `pattern`. */
  readonly other?: boolean;
  /** CAP-942 (`capy setup` only): where to ask this field and exactly which choices to offer (`askOf`). */
  readonly ask?: FieldAsk;
}

/** The most choices a question tool holds (Claude Code's holds 4); a longer list goes in chat as text. */
export const QUESTION_TOOL_MAX_CHOICES = 4;
/** The most questions one call of a question tool holds (Claude Code's holds 4). */
export const QUESTION_TOOL_MAX_QUESTIONS = 4;

/** One choice to offer, word for word. `then` marks the two that are not an answer in themselves. */
export interface AskChoice {
  readonly label: string;
  readonly description?: string;
  /** What to fill in when the human picks it. Absent on "Other" and "Cancel". */
  readonly value?: string;
  /** "Other": ask the field's `question` in chat and fill in what the human types. "Cancel": stop. */
  readonly then?: 'type_in_chat' | 'stop';
  /** The field's `default`: may be shown as recommended, never picked for the human. */
  readonly default?: true;
}

/** CAP-942: where a field is asked and what it offers, worked out once so a question tool and a chat card show the same. */
export interface FieldAsk {
  /** `decided` (CAP-978): one option and no Other, so it is shown as chosen and never asked. */
  readonly in: 'question_tool' | 'chat' | 'decided';
  readonly choices: readonly AskChoice[];
}

// COPY-FLAG: spec 3l, "Asking a form" (CAP-942).
export const OTHER_CHOICE: AskChoice = { label: 'Other', description: 'Type a different answer.', then: 'type_in_chat' };
export const CANCEL_CHOICE: AskChoice = { label: 'Cancel', description: 'Stop here.', then: 'stop' };
const SUGGESTED_DESCRIPTION = 'The suggested answer.'; // COPY-FLAG

/**
 * The choices for one field (spec 3l, CAP-942): its options (or, for a typed field, its default), then "Other" when the
 * human may type their own (a typed field with a default always may, CAP-909), then "Cancel" when only one answer is
 * offered, so a question tool that shows its own "Other" in place of ours still has two choices. A typed field with no
 * default is typed in chat. More than a question tool holds goes to chat, every choice kept.
 */
export function askOf(field: ElicitationField): FieldAsk {
  if (field.options === undefined && field.default === undefined) return { in: 'chat', choices: [] };
  // CAP-978 (Vincent, 2026-12-01): one option and no Other is not a question: it is shown as chosen and never asked.
  if (field.options?.length === 1 && field.other !== true) {
    const only = field.options[0]!;
    return { in: 'decided', choices: [{ label: only.label, ...(only.description === undefined ? {} : { description: only.description }), value: only.value, default: true }] };
  }
  const answers: AskChoice[] = field.options === undefined
    ? [{ label: field.default!, description: field.defaultDescription ?? SUGGESTED_DESCRIPTION, value: field.default!, default: true }]
    : field.options.map((o) => ({
      label: o.label,
      ...(o.description === undefined ? {} : { description: o.description }),
      value: o.value,
      ...(o.value === field.default ? { default: true as const } : {}),
    }));
  const choices = [
    ...answers,
    ...(field.other === true || field.options === undefined ? [OTHER_CHOICE] : []),
    ...(answers.length === 1 ? [CANCEL_CHOICE] : []),
  ];
  return { in: choices.length > QUESTION_TOOL_MAX_CHOICES ? 'chat' : 'question_tool', choices };
}

/** A form's fields with their `ask`. */
export function withAsk(fields: readonly ElicitationField[]): readonly ElicitationField[] {
  return fields.map((f) => ({ ...f, ask: askOf(f) }));
}

/**
 * CAP-942: the rules for asking a form's fields, one set of sentences shared by `capy help`, the AGENTS block and a
 * setup form's `instructions`, so no renderer can ask differently (tests/commands/elicitationParity.test.ts).
 */
export const ASK_RULES = {
  // COPY-FLAG: spec 3l, "Asking a form".
  choices: 'A field with `options` is a choice: offer its `options` (the human picks a `label`, with its `description` under it, and you fill in its `value`), plus "Other" when it has `other: true`.',
  typed: 'A field without `options` is typed in: with a `default`, offer the `default` and "Other"; with no `default`, leave it out of the question tool and ask its `question` in chat, in the same reply as the other questions.',
  cancel: 'A choice with exactly one option and no `other` is already decided (CAP-978): show it as chosen (its label), do not ask it, and fill its `value` into the rerun. A typed field that only offers its `default` gets "Cancel" too; never pick that answer for the human.',
  other: 'On "Other", ask the field\'s `question` in chat and fill in what the human types, as typed; if your question tool adds its own free-text "Other", that is the "Other" choice, so never add a second. On "Cancel", stop.',
  long: 'A field with more choices than your question tool holds (4, counting "Other" and "Cancel"), or one with a label or description your question tool can\'t show word for word, goes in chat instead: list every choice, its label then its description, and let the human answer there. Never shorten, reword, reorder or drop a choice.',
  ask: 'On a `capy setup` form each field also has `ask`, these rules already applied: ask it where `ask.in` says (`question_tool` or `chat`, and in chat when your question tool can\'t show it word for word; `decided` is shown as chosen and never asked) with exactly `ask.choices`, in order and word for word; a choice\'s `then` is "type_in_chat" for "Other" and "stop" for "Cancel"; `default: true` marks the default, which you may show as recommended but never pick.',
} as const;

/** The rules as one paragraph, in a fixed order. */
export const ASK_RULES_TEXT = [ASK_RULES.choices, ASK_RULES.typed, ASK_RULES.cancel, ASK_RULES.other, ASK_RULES.long, ASK_RULES.ask].join(' ');

export interface ElicitationOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
}

export interface ElicitationConfirm {
  readonly kind: 'confirm';
  readonly question: string;
  readonly details: Readonly<Record<string, unknown>>;
  /** Markdown. Print it exactly as given, then ask `question`. */
  readonly display: string;
  /** How to ask it (`withInstructions`). */
  readonly instructions?: string;
  readonly answer: { readonly yes: string };
}

export interface ElicitationForm {
  readonly kind: 'form';
  readonly question: string;
  readonly details: Readonly<Record<string, unknown>>;
  /** Markdown. Print it exactly as given, then ask `question`. */
  readonly display: string;
  readonly fields: readonly ElicitationField[];
  /** How to ask this form, written from its fields: `withInstructions`, or `setupGuidance.ts` for `capy setup` (CAP-940). */
  readonly instructions?: string;
  /** CAP-940 (`capy setup` only): the steps still to come after this one. */
  readonly next?: readonly string[];
  readonly answer: { readonly rerun: string };
}

/**
 * `link`: the human must open `url` and approve there; `code` is the short code the page shows. Nothing is asked in chat.
 * The agent shows it and ends its turn (CAP-987); once the human replies it runs `answer.wait` in the foreground: it
 * returns when the human has approved, and says "still waiting" (the same `link`, exit 3) when it has not yet.
 */
export interface ElicitationLinkQr {
  /** The QR of `url` as terminal text. Show it only in a real terminal with a monospace grid and no extra line spacing. */
  readonly text?: string;
  /** The QR of `url` as a PNG: `file` is a 0600 file on this machine; `data_uri` is the same bytes (absent from a wait response). */
  readonly image?: { readonly mime_type: 'image/png'; readonly file: string; readonly data_uri?: string };
}

export interface ElicitationLink {
  readonly kind: 'link';
  readonly url: string;
  /** The short code the human checks on the page (never the device code). */
  readonly code: string;
  /** Fingerprint of this run's pairing key; the approval page shows the same value. */
  readonly fingerprint?: string;
  readonly purpose: string;
  readonly expires_at: string;
  /** A QR of `url`, when there is one. It encodes `url` and nothing else. */
  readonly qr?: ElicitationLinkQr;
  /** CAP-897: what to do next, the same fixed sentence on every link (`PAIR_LINK_INSTRUCTIONS`). */
  readonly instructions: string;
  /** CAP-940 (`capy setup` only): the steps still to come after this one. */
  readonly next?: readonly string[];
  readonly answer: { readonly wait: string };
}

export type Elicitation = ElicitationConfirm | ElicitationForm | ElicitationLink;

/** What `capy help --json` says about elicitations (`conventions.elicitation`). */
// COPY-FLAG
const SHOW_DISPLAY = 'Write `display` in your reply exactly as given.';
const WITHOUT_TOOL = 'Without a question tool, end your reply with the question and wait.'; // COPY-FLAG

/** How to ask one field, from the same `ask` a setup form carries. */
function fieldInstruction(field: ElicitationField): string {
  const ask = askOf(field);
  const name = `\`${field.name}\``;
  if (ask.in === 'decided') return `${name} has one answer, "${ask.choices[0]!.label}": show it as chosen, do not ask it, and fill in \`${ask.choices[0]!.value}\`.`; // COPY-FLAG
  if (ask.choices.length === 0) return `${name} is typed in: ask it in chat.`; // COPY-FLAG
  if (ask.in === 'chat') return `${name} has more choices than a question tool holds: list every one in chat, word for word, and let the human answer there.`; // COPY-FLAG
  return field.options === undefined
    ? `${name}: offer its \`default\` and "Other", which the human types in chat.` // COPY-FLAG
    : `${name}: offer its \`options\` word for word and fill in the \`value\` of the one picked.`; // COPY-FLAG
}

/**
 * How to ask a question, in the question itself, so an agent needs no rule about it beforehand. Fixed
 * sentences written from the elicitation's own fields.
 */
export function askInstructions(elicitation: ElicitationConfirm | ElicitationForm): string {
  if (elicitation.kind === 'confirm') {
    return `${SHOW_DISPLAY} Then ask the human its \`question\` word for word, with your question tool if you have one. ${WITHOUT_TOOL} Run \`answer.yes\` only after the human says yes; on no, stop. Never answer for the human.`; // COPY-FLAG
  }
  const asked = elicitation.fields.filter((f) => askOf(f).in !== 'decided').length;
  return [
    SHOW_DISPLAY,
    asked > 1 ? `Then ask the human all ${asked} questions together, word for word, with your question tool if you have one.` : 'Then ask the human its `question` word for word, with your question tool if you have one.', // COPY-FLAG
    ...elicitation.fields.map(fieldInstruction),
    WITHOUT_TOOL,
    'Never answer for the human. Once they have answered, run `answer.rerun` at once with the answers filled in.', // COPY-FLAG
  ].join(' ');
}

/** `elicitation` with its `instructions`; one that has them already, or a link, is returned as it is. */
export function withInstructions<T>(elicitation: T): T {
  const e = elicitation as Partial<Elicitation> | null | undefined;
  if (typeof e !== 'object' || e === null || (e.kind !== 'confirm' && e.kind !== 'form') || e.instructions !== undefined) return elicitation;
  if (e.kind === 'form' && !Array.isArray(e.fields)) return elicitation;
  return { ...elicitation, instructions: askInstructions(e as ElicitationConfirm | ElicitationForm) };
}

export const ELICITATION_HELP =
  // COPY-FLAG: minimal and neutral.
  'A refusal with exit code 3 can carry an `elicitation` next to its `code`: a question for the human, never for you. Write `display` (a markdown table) in your reply exactly as given, without shortening or reordering it and never inside the question. Then ask the short `question` as an elicitation with your question tool: one question per field, every field of the form together in one go (never one, then the next), using the field\'s own `question` followed by its `description` when it has them, and its `options` or `default` as the choices; without a question tool, end your reply with the `question` and the human answers in chat. `capy setup` adds two things to each of its stops (CAP-940): a form\'s `instructions`, written from its own fields (ask them all together, list a field with more choices than your question tool holds in chat as text, run `answer.rerun` at once), and `next`, the steps still to come (pairing, the Set up step, the project questions, the finished setup), so you never stop to ask whether to go on; follow both. kind "confirm" is a yes/no ({kind, question, details, display, answer:{yes}}): ask the human; on yes, run the command in `answer.yes`; on no, stop. kind "form" asks for values ({kind, question, details, display, fields:[{name, type, pattern, question?, default?, description?, options?:[{value, label, description?}], other?}], answer:{rerun}}): ask the human for each field, then run `answer.rerun` with the values filled in. ' + ASK_RULES_TEXT + ' `details` holds names and ids only, never a value. Today: `capy project restore` without --yes refuses with CONFIRMATION_REQUIRED and a confirm (details: {org:{id,name}, project:{id,name,deleted_at}}); `capy project delete` without --yes refuses with CONFIRMATION_REQUIRED and a confirm (details: {org:{id,name}, project:{id,name}, branches:[name], variables:[{name, branches:[name]}], live_deploy_tokens:[{deploy_id, label}], unavailable?:["branches"|"variables"]}); `capy project create` missing the name, `--branch` or `--protected` in agent mode refuses with PROJECT_NAME_REQUIRED, BRANCH_NAME_REQUIRED or BRANCH_PROTECTION_REQUIRED and a form (fields: name, branch, protected (options yes/no); details: {org:{id,name}}); `capy project delete` / `project restore` with a name several projects share refuses with PROJECT_AMBIGUOUS and a form with one `project` field whose options are the projects (details: {org:{id,name}, matches:[{id, name, created_at, variables}]}); `capy kick <email>` without --yes refuses with CONFIRMATION_REQUIRED and a confirm (details: {org:{id,name}, member:{email}}); `capy projects rename` with no name refuses with PROJECT_NAME_REQUIRED and a form with one `name` field (details: {org:{id,name}, project:{id,name}}); `capy secrets set` / `capy secrets deploy` with a project that is linked to more than one repo refuses with PR_REPO_AMBIGUOUS and a form with one field per such project whose options are its repos (details: {projects:[{id, name, repos:[owner/name[/folder]]}]}); pass the same `--pr-repo` again on the run with `--confirm`. `capy branch -D NAME` without --yes in agent mode refuses with CONFIRMATION_REQUIRED and a confirm (details: {branch:{name}}); `capy remove NAME...` without --yes refuses with REMOVE_NEEDS_TTY and a confirm (details: {branch, variables:[name], removing_all}); `capy system rm NAME` without --yes refuses with SYSTEM_STORE_NEEDS_TTY and a confirm (details: {name, org?}); `capy connect vercel|dokploy` with --overwrite or --discover and without --yes refuses with VERCEL_CONFIRMATION_REQUIRED or DOKPLOY_CONFIRMATION_REQUIRED (exit 3) and a confirm whose `display` lists the terminal\'s lines (details: {import, replace, clear} or {folders}); `capy connect vercel` with nobody to ask refuses with VERCEL_TEAM_REQUIRED (form, one `team` field whose options are the team slugs; details: {teams:[{id, slug}]}), VERCEL_PROJECT_REQUIRED (form, one typed `project` field; details: {}) or VERCEL_ENVIRONMENT_REQUIRED (form, one `environment` field whose options are the environments; details: {branch, environments:[name]}), all exit 3; `capy connect dokploy` refuses with DOKPLOY_TARGET_AMBIGUOUS (form, one `target` field: each option\'s label is a saved target and its value that target\'s flags; details: {targets:[name]}) or DOKPLOY_SETTINGS_MISSING (form asking only what is missing: `base_url`, then `source` (option values `--application` / `--compose`) and `service_id`; details: {}); fill the values into `answer.rerun` as they are. With nobody at a terminal, these picks refuse with a form of one field whose options are the terminal\'s choices (exit 3): `capy rotate` with no variable, ROTATE_VARIABLE_REQUIRED (field `variable`; details: {branch, variables}); `capy rotate VAR` for an unmanaged variable with several integrations, ROTATE_PROVIDER_REQUIRED (field `provider`; details: {variable, providers}); `capy invite` for a role that needs project access, INVITE_PROJECT_REQUIRED (field `project`, one project; details: {role, projects:[{id, name}]}); `capy connect stripe` with several accounts, STRIPE_ACCOUNT_REQUIRED (field `account`; details: {accounts:[{name, account_id}]}); `capy connect stripe|workos` when the key\'s variable is unclear, CONNECTOR_VAR_REQUIRED (field `var`; details: {branch, variables}). `capy rotate` has no --json, so its `answer.rerun` ends with --non-tty. A command that works on an organization (users, projects, project create|delete|restore, projects rename, secrets, invite, kick, grant-branch, revoke-branch) with several organizations, no keep.lock and no --org refuses with ORG_SELECTION_REQUIRED (exit 3) and a form with one `org` field whose options are the org ids labelled by name (details: {orgs:[{id, name}]}); its rerun adds --org. `capy agents` (or `capy agents --remove`) without --yes in agent mode refuses with AGENTS_SETUP_NEEDS_TTY and a confirm asking the terminal\'s question (details: {files:[{path, action}]}); `capy checkout NAME -b --json` without --protected or --no-protected refuses with BRANCH_PROTECTION_REQUIRED and a form with one `protected` field whose option values are the flags `--protected` and `--no-protected` (details: {branch:{name}}); its `answer.rerun` uses --non-tty, because `-b --json` only describes the route. kind "link" hands the human a page to approve on ({kind, url, code, fingerprint?, purpose, expires_at, qr?:{text?, image?:{mime_type, file, data_uri?}}, instructions, answer:{wait}}): write the `url` as a clickable link, with the `code`, the `fingerprint` (the page shows the same one) and `expires_at`, as plain text, every time a link is shown, with its `qr` (inline from `qr.image.data_uri`, else `qr.text` in a code block in a real terminal, else one line saying the QR can\'t be shown here; it is only an addition, never the only way); for a pairing link (one with a `code`, not `purpose` "conversation"), then end your turn: run nothing, `answer.wait` included, until the human replies (CAP-987: a link written only in your thinking never reaches them). When they reply with the one-time code, run `answer.wait` with `--code <code>`; otherwise run `answer.wait` in the foreground (it can take up to 9 minutes, so give it a tool timeout of at least 10 minutes). Whenever it exits 3 with PAIR_LINK_RENEWED (the old link expired) or PAIR_STILL_WAITING, show that link the same way and end your turn again. Its `instructions` say the same. Pass `--title` and `--description` to `capy pair` and `capy setup`: your own words for what you are doing and why, which Keep shows the human on the unlock request; `capy setup` refuses to start a pairing without them (SETUP_INTENT_REQUIRED, exit 1, with `next_command`). A `--json` command that needs authentication starts a Keep request. It renews the session when organization keys are available and pairs when they are missing. Pairing also signs in. Show the PAIR_APPROVAL_PENDING link and follow `answer.wait`. Run `rerun` after authentication. Once the human approves, the wait refuses with PAIR_CODE_REQUIRED (or PAIR_CODE_MISMATCH after a wrong code) and a form (field: code; details: {attempts_left?}) for the one-time code Keep shows the human; never fill in the code yourself. Bare `capy` in a folder that is not a project, in agent mode, with questions left refuses with INIT_INPUT_REQUIRED and one form that asks only what is unanswered: first, alone, folder when no --folder was typed (options: this folder and every subfolder that holds a .env or a package file, those with a .env first, each option\'s description saying which it holds, with `other`; when there are more choices than your question tool takes, list every option with its description in chat and let the human answer there, never dropping one; the rerun adds --folder), then org (options: the organizations; asked before the project questions when there are several, with only share beside it), then the Set up step when no --choice was typed (CAP-941: when a choice that creates a project fits, the same form also asks that new project\'s `name` and first `branch`, and `share` inside Git, so there is one round trip after the code; `details.new_project_fields` names them; they are used only by `existing` and `new`, and a rerun with `--choice import` ignores `--name`, and ignores `--branch` until the project to link is answered, so it asks the project and then its branch; question "' + SETUP_COPY.setUp.question + '"; field `choice` offers only the choices that fit: `existing` "' + SETUP_COPY.choice.options.existing.label + '" when the .env has secrets, `new` "' + SETUP_COPY.choice.options.new.label + '" when it has none, `import` "' + SETUP_COPY.choice.options.import.label + '" (link this folder to a project that already exists) when the organization has a project, and `skip` "' + SETUP_COPY.choice.options.skip.label + '"; when only one fits, `choice` is a field with that one option, already decided (`ask.in` is `decided`): show it as chosen and never ask it; fields `discover` ("' + SETUP_COPY.scope.discover.label + '") and `deployments` ("' + SETUP_COPY.scope.deployments.label + '"), options yes/no, default yes; CAP-960: when the folder\'s package.json has local scripts (dev, test and the like) also `run_scripts` ("' + SETUP_COPY.scope.runScripts.label + '"), options yes/no, default yes, with the scripts it changes in `details.scripts`; yes changes each to start with `capy run --`, never build, deploy or install scripts, and the rerun adds --run-scripts; encrypting the .env is always on and is never a field, `details.always.encrypt_line` says it; answering the step is the yes to encrypting, so no separate encrypt question follows; the rerun adds --choice, --discover and --deployments (and --run-scripts when asked); `skip` creates nothing, leaves the .env as it is and ends with `skipped: true` (`capy setup` then returns `setup: "skipped"` and writes no AGENTS block); a --choice that does not fit refuses with SETUP_CHOICE_UNAVAILABLE (exit 3, `extra.choices` lists the ones that fit: ask the human again with those); a --choice, --discover or --deployments that is not one of its values refuses with SETUP_CHOICE_INVALID or SETUP_SCOPE_INVALID; the result carries `setup_choice` and `scope`), project (for `import` only; options: the existing projects), then for a new project (`existing` or `new`) name (its default is a free name: the folder\'s, or the first free `<name>-2` to `<name>-9`; a name that turns out to be taken refuses with PROJECT_NAME_EXISTS, exit 3, and the same form asking only `name`, its `display` saying the name is taken: ask the human again and run its `answer.rerun`) and branch (its protection is not asked: the first branch starts open, as in the terminal, unless --protected was typed), and for an existing project branch (options: that project\'s branches, never chosen for the human even when there is one), or, when that project has no branches yet, branch for its first one (default development; the rerun creates it open to the project); and, inside a git repository, share (options yes: "' + SETUP_COPY.share.shared.label + '", no: "' + SETUP_COPY.share.folderOnly.label + '"; the rerun adds --share-setup); a typed --encrypt-env no still creates nothing and leaves the .env as it is; while folder is asked its `display` only names the folder Capy runs in; otherwise its `display` is the whole summary, so after the human answers, run `answer.rerun` with no further confirmation (details: {folder?, org?, orgs?, projects?, project?, branches?, new_project_fields?, variables}; `variables` is a count). Never answer it yourself and never add --yes on your own. A finished setup can carry `warnings`, each with a `code`, a `message` and a `next` step (today ENV_IN_GIT_HISTORY: the .env was committed to Git, so its old values are still in the history; and GITIGNORE_NOT_COMMITTED: the .gitignore is left out of the commit of a shared setup (and of `git.files`), because it has changes Capy did not make): tell the human each `message` and its `next` step in your reply, and never act on it for them. CAP-960: a finished setup carries `run` ({command, message, note?}): the .env now holds ciphertext, so tell the human `message` and `command` (the command that starts the app with the decrypted .env, or null), and `note` when there is one; start the app, its tests and anything that reads the .env only that way. `scripts` ({file, wrapped, skipped}) lists the package.json scripts Capy changed; in a shared setup package.json is in `git.files` when Capy\'s change is its only one. CAP-971: discovery is yours. A finished setup whose Set up step looks for services or deployments carries `discover` in place of `summary`: follow its `instructions`. CAP-954: in agent mode Capy commits nothing and runs no gh. A setup shared through Git ("' + SETUP_COPY.share.shared.label + '") ends with `git`: `folder`, `files`, `commit_message`, `branch`, `base`, `pull_request` ({title, body}, or null with `--pr no` or no origin), `instructions` and `commands`. Follow its `instructions` with your own Git access and access to the Git host: commit exactly `files` in `folder` with `commit_message`, open `pull_request` on `base` from `branch` so it holds only those files (push the commit as `branch` only when its parent is the head of `base` on origin, else make `branch` from `base` on origin); Capy pull requests stack: with an open pull request from a `capy/` branch, open it on the newest open `capy/` branch that no other open pull request is based on, and show the human its link. Never change Git settings or identity yourself; if Git has no name or email, ask the human to set theirs. Without Git tools, run `commands` in `folder` exactly as given. `capy setup --conversation --json` asks those folder questions in a Keep conversation instead (CAP-921): it refuses with CONVERSATION_OPEN (exit 3) and a link whose `purpose` is "conversation" (show its url, fingerprint and expiry the same way, and its `preview` steps; CAP-983: when its `opens_in_keep` is true, Keep is also opening the conversation by itself in the tab where the human approved pairing: still show the link, and say Keep should open it by itself), then run `answer.wait` (`capy setup --wait --folder <folder> --flow <id> --json`, which finds the conversation from any folder) at once and again on every exit 3. When Keep can\'t hold the conversation, `capy setup --conversation` refuses with CONVERSATION_ASK_IN_CHAT (exit 3, `extra.conversation_unavailable.reason`: not_signed_in, no_transport_record, no_local_key or refused) and the same question it would have asked: tell the human its `message`, then ask the question in chat as above; its `answer.rerun` keeps `--conversation`, so the next step tries Keep again. On a machine that must pair first, the pairing\'s commands keep `--conversation`, so the questions go to Keep once it is paired. Waits: CONVERSATION_WAITING means nothing new yet; CONVERSATION_STEP_DONE means the human answered a step in Keep (`step`, `answered_in: "keep"`, `answers`, `goals`): show it as done in one line and run the wait again. Never end your turn between waits while the conversation is open: run `answer.wait` again at once after every exit 3. Nothing is lost if a wait ends or your tool stops it: answers given in Keep while no wait runs are kept and returned by the next wait. To reconnect from a fresh session, run `capy setup --wait --json` in the same folder (add `--flow <id>` only when more than one conversation is open there), or `capy setup --conversation --json` there, which hands back the open conversation\'s link with `resumed: true`. CAP-977: CONVERSATION_STEP_REPEATED (exit 1, `shown_in_keep: true`, `step`) means setup asked the human the exact question they had just answered; it was not posted again, Keep shows the step as failed, and the answers are kept: tell the human in one line and report it as a Capy bug, never answer it yourself. The finished setup has `conversation.code` CONVERSATION_DONE. `goals` lists every step with its status. Add `--note -` to the wait to show the human a plain-text note in Keep (piped on stdin, at most 2,000 characters, no links; it is echoed back as `note`), and `--cancel` to end the conversation. CAP-957: one wait (280 seconds by default) runs on through every step the human answers in Keep (run it in the foreground with a tool timeout of at least 6 minutes) and returns early only at the end, at a stop, or when its time is up; CONVERSATION_STEP_DONE then lists every step answered during it in `steps`. Every stop reaches Keep. A refused answer given in Keep is asked again in Keep, so you only see a wait. Any other stop comes to you as its own refusal with `shown_in_keep: true` and `answer.wait`: Keep has already told the human that this step stopped, so tell them its `message` and next step in one line, then run `answer.wait` again once it is done; the conversation carries on from its saved answers. Running `capy setup --conversation` again in a folder whose conversation is still open hands back the same link with `resumed: true`: show it again and run its `answer.wait`. You never answer a question asked in Keep, and you never see a key or a sealed record.';
