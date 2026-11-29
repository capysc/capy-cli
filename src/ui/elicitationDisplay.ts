/**
 * The `display` of an elicitation: a markdown table the agent prints exactly as given, before it asks the question.
 * One renderer per elicitation, so every agent shows the human the same thing and none can shorten or reorder it.
 * Built from names and ids only, like `details`.
 */
import { SETUP_COPY } from '../core/setupCopy';

/** A table cell: pipes escaped and line breaks flattened, so a name can never break the table. */
function cell(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function table(headers: readonly [string, string], rows: readonly (readonly [string, string])[]): string {
  return [
    `| ${cell(headers[0])} | ${cell(headers[1])} |`,
    '| --- | --- |',
    ...rows.map(([a, b]) => `| ${cell(a)} | ${cell(b)} |`),
  ].join('\n');
}

export interface DeleteDisplayInput {
  readonly org: { readonly id: string; readonly name: string };
  readonly project: { readonly id: string; readonly name: string };
  readonly branches: readonly string[];
  readonly variables: ReadonlyArray<{ readonly name: string; readonly branches: readonly string[] }>;
  readonly liveDeployTokens: ReadonlyArray<{ readonly deploy_id: string; readonly label?: string | null }>;
  readonly unavailable: readonly ('branches' | 'variables')[];
}

// COPY-FLAG: every heading and placeholder below is minimal and neutral, awaiting approval.
const NONE = 'none';
const UNREADABLE = 'could not be read';

function branchesCell(input: DeleteDisplayInput): string {
  if (input.unavailable.includes('branches')) return UNREADABLE;
  return input.branches.length === 0 ? NONE : input.branches.join(', ');
}

function tokensCell(input: DeleteDisplayInput): string {
  if (input.liveDeployTokens.length === 0) return NONE;
  return input.liveDeployTokens.map((t) => (t.label ? `${t.deploy_id} (${t.label})` : t.deploy_id)).join(', ');
}

function variablesSection(input: DeleteDisplayInput): string {
  if (input.unavailable.includes('variables')) return `Variables: ${UNREADABLE}`;
  if (input.variables.length === 0) return `Variables: ${NONE}`;
  return table(
    ['Variable', 'Branches'],
    input.variables.map((v) => [v.name, v.branches.length === 0 ? NONE : v.branches.join(', ')] as const),
  );
}

/** The table for `capy project delete`: the project, then every variable, one row each, in keep.lock order. */
export function deleteProjectDisplay(input: DeleteDisplayInput): string {
  const summary = table(['', ''], [
    ['Org', input.org.name],
    ['Project', `${input.project.name} (${input.project.id})`],
    ['Branches', branchesCell(input)],
    ['Variables', input.unavailable.includes('variables') ? UNREADABLE : String(input.variables.length)],
    ['Live deploy tokens', tokensCell(input)],
  ]);
  return `${summary}\n\n${variablesSection(input)}`;
}

/** The table for `capy project restore`: the org, the project and when it was deleted. */
export function restoreProjectDisplay(input: {
  readonly org: { readonly id: string; readonly name: string };
  readonly project: { readonly id: string; readonly name: string };
  readonly deletedAt: string | null;
}): string {
  return table(['', ''], [
    ['Org', input.org.name],
    ['Project', `${input.project.name} (${input.project.id})`],
    ['Deleted', input.deletedAt ?? UNREADABLE], // COPY-FLAG
  ]);
}

/** The table for `capy kick`: the organization and the member who would be removed. */
export function kickMemberDisplay(input: {
  readonly org: { readonly id: string; readonly name: string };
  readonly email: string;
}): string {
  return table(['', ''], [
    ['Org', input.org.name],
    ['Member', input.email], // COPY-FLAG
  ]);
}

/** The table for a name that matches several projects: one numbered row per project, labelled as the options are. */
export function chooseProjectDisplay(labels: readonly string[]): string {
  return table(['', 'Project'], labels.map((label, i) => [String(i + 1), label] as const)); // COPY-FLAG
}

export interface CreateDisplayInput {
  readonly org: { readonly id: string; readonly name: string };
  /** The name already given, if any. */
  readonly name?: string;
  /** The branch already given, if any. */
  readonly branch?: string;
  /** Whether the branch is protected, if already given. */
  readonly isProtected?: boolean;
  /** What a branch is, shown under the table. */
  readonly branchDescription: string;
}

// COPY-FLAG: placeholder for a value still to be chosen.
const TO_CHOOSE = 'to choose';

function protectedCell(isProtected: boolean | undefined): string {
  if (isProtected === undefined) return TO_CHOOSE;
  return isProtected ? 'yes (invite-only)' : 'no'; // COPY-FLAG
}

/** The table for `capy project create` asking for its name and first branch: where it goes, what is chosen so far, and what a branch is. */
export function createProjectDisplay(input: CreateDisplayInput): string {
  const summary = table(['', ''], [
    ['Org', input.org.name],
    ['Project', input.name ?? TO_CHOOSE],
    ['First branch', input.branch ?? TO_CHOOSE], // COPY-FLAG
    ['Protected', protectedCell(input.isProtected)], // COPY-FLAG
  ]);
  return `${summary}\n\n${input.branchDescription}`;
}

/** The table for `capy pair --wait` once the human approved in Keep: the one-time code Keep shows, still to give. */
export function pairCodeDisplay(attemptsLeft: number | null): string {
  return table(['', ''], [['Approved in Keep', 'yes'], ['Code shown in Keep', 'to enter'], ...(attemptsLeft === null ? [] : [['Tries left', String(attemptsLeft)] as const])]); // COPY-FLAG
}

export interface SetupDisplayInput {
  /** The organization's name, when it is decided. */
  readonly org?: string;
  /** The project's name, when it is decided (an existing one, or the name given for a new one). */
  readonly project?: string;
  /** The first branch, when it is decided. */
  readonly branch?: string;
  /** Whether the first branch is protected, when it is decided. */
  readonly isProtected?: boolean;
  /** How many variables the folder's `.env` holds. 0 or absent: no row. */
  readonly variables?: number;
  /** Whether the human is still choosing between a new project and an existing one: then the row says what each choice does to the variables. */
  readonly projectChoice?: boolean;
  /** CAP-936: the project question offers only existing projects ("Start from another project"). */
  readonly linkOnly?: boolean;
  /** Whether the folder is being linked to an existing project: the branch is one of its own, nothing is protected here, and nothing is pushed. */
  readonly existingProject?: boolean;
  /** Whether that existing project has no branch yet, so its first one is made here, open to the project. */
  readonly firstBranchOfExisting?: boolean;
  /** What a branch is, shown under the table. */
  readonly branchDescription: string;
  /** The folder being set up (its full path); absent while it is the question. */
  readonly folder?: string;
  /** Inside a git repository: whether keep.lock is shared through Git, or still to choose. Absent outside Git. */
  readonly sharing?: 'ask' | 'shared' | 'folder-only';
}

/** The first row: the folder being set up. */
function folderRow(input: SetupDisplayInput): readonly [string, string] {
  return ['Folder', input.folder ?? TO_CHOOSE]; // COPY-FLAG
}

/** The sharing row, inside a git repository only. */
function sharingRows(input: SetupDisplayInput): ReadonlyArray<readonly [string, string]> {
  if (input.sharing === undefined) return [];
  const cells = { ask: TO_CHOOSE, shared: 'shared through Git (keep.lock is committed)', 'folder-only': 'this folder only' } as const; // COPY-FLAG
  return [['Setup', cells[input.sharing]]]; // COPY-FLAG
}

const LINKED_PROJECT_OUTCOME = 'nothing is pushed; if the project has secrets they replace these, and the old values are kept in a .pre-capy.old file.'; // COPY-FLAG: the wording of EXISTING_PROJECT_OUTCOME

const EXISTING_PROJECT_OUTCOME = ' (new project). Existing project: nothing is pushed; if it has secrets they replace these, and the old values are kept in a .pre-capy.old file.'; // COPY-FLAG

function variablesCell(count: number, projectChoice: boolean, linkOnly = false): string {
  if (linkOnly) return `${count} ${count === 1 ? 'variable' : 'variables'} here: ${LINKED_PROJECT_OUTCOME}`; // COPY-FLAG
  const base = `${count} ${count === 1 ? 'variable' : 'variables'} to encrypt and push`; // COPY-FLAG
  return projectChoice ? `${base}${EXISTING_PROJECT_OUTCOME}` : base;
}

/**
 * While the folder is the question it is asked alone, before anything else is known, so the summary is just
 * the folder Capy is running in: no org, project or branch rows and no branch line (Vincent, 2026-11-27: "why
 * does it talk about branches when it's asking for folder picking").
 */
/**
 * The Set up step (CAP-936): where it runs, what is always set up (the fixed encrypt line), and the choice when only one
 * fits. The checkboxes are the form's fields.
 */
export function setUpDisplay(input: { readonly folder: string; readonly org: string; readonly encrypt?: string; readonly fixedChoice?: string; readonly envInGit?: boolean; readonly newProjectOnly?: boolean }): string {
  return table(['', ''], [
    ['Running in', input.folder],
    ['Org', input.org],
    ...(input.fixedChoice === undefined ? [] : [['Setting up', input.fixedChoice] as const]),
    // With no .env there is nothing to encrypt, so the fixed line is not shown (user flow 6h).
    ...(input.encrypt === undefined ? [] : [['Always', `${input.encrypt} and manage them with Capy`] as const]), // COPY-FLAG
    // CAP-941: the name and first branch asked beside the choice only apply when it creates a project.
    ...(input.newProjectOnly === true ? [[SETUP_COPY.project.newLabel, 'The project name and first branch are used only when you create a new project'] as const] : []), // COPY-FLAG
    // Run 18: said before the yes, since encrypting does not take the old values out of Git history.
    ...(input.envInGit === true ? [['Note', 'This .env is committed to Git, so its current values are in the Git history, and setting up Capy does not remove them. Rotate them once setup is done.'] as const] : []), // COPY-FLAG
  ]);
}

export function folderQuestionDisplay(here: string): string {
  return table(['', ''], [['Running in', here]]); // COPY-FLAG
}

/**
 * The table for bare `capy` setting up a folder with nobody to ask: where it goes, what is decided so far, and how
 * many variables of the `.env` will be encrypted and pushed. It is the whole summary, so there is no second confirmation.
 */
export function setupDisplay(input: SetupDisplayInput): string {
  if (input.firstBranchOfExisting === true) return firstBranchDisplay(input);
  if (input.existingProject === true) return linkDisplay(input);
  const rows: ReadonlyArray<readonly [string, string]> = [
    folderRow(input),
    ['Org', input.org ?? TO_CHOOSE],
    ['Project', input.project ?? TO_CHOOSE],
    ['First branch', input.branch ?? TO_CHOOSE], // COPY-FLAG
    // Setup never asks protection (run 18): the row shows only when `--protected yes` was typed.
    ...(input.isProtected === true ? [['Protected', protectedCell(true)] as const] : []), // COPY-FLAG
    ...sharingRows(input),
    ...(input.variables !== undefined && input.variables > 0 ? [['Variables', variablesCell(input.variables, input.projectChoice === true, input.linkOnly === true)] as const] : []),
  ];
  return `${table(['', ''], rows)}\n\n${input.branchDescription}`;
}

/** The table for linking the folder to an existing project that has no branch yet: its first branch is made, open to the project. */
function firstBranchDisplay(input: SetupDisplayInput): string {
  const count = input.variables ?? 0;
  const rows: ReadonlyArray<readonly [string, string]> = [
    folderRow(input),
    ['Org', input.org ?? TO_CHOOSE],
    ['Project', input.project ?? TO_CHOOSE],
    ['First branch', input.branch ?? TO_CHOOSE], // COPY-FLAG
    // Kept here: the existing project's members can all read this new branch, which is worth saying before it is made.
    ['Protected', 'no (open to the project; it can be protected later)'], // COPY-FLAG
    ...sharingRows(input),
    ...(count > 0 ? [['Variables', `${count} ${count === 1 ? 'variable' : 'variables'}: ${LINKED_PROJECT_OUTCOME}`] as const] : []),
  ];
  return `${table(['', ''], rows)}\n\n${input.branchDescription}`;
}

/** The table for linking the folder to an existing project: no first branch is made and nothing is protected, so those rows are not shown. */
function linkDisplay(input: SetupDisplayInput): string {
  const count = input.variables ?? 0;
  const rows: ReadonlyArray<readonly [string, string]> = [
    folderRow(input),
    ['Org', input.org ?? TO_CHOOSE],
    ['Project', input.project ?? TO_CHOOSE],
    ['Branch', input.branch ?? TO_CHOOSE], // COPY-FLAG
    ...sharingRows(input),
    ...(count > 0 ? [['Variables', `${count} ${count === 1 ? 'variable' : 'variables'}: ${LINKED_PROJECT_OUTCOME}`] as const] : []),
  ];
  return `${table(['', ''], rows)}\n\n${input.branchDescription}`;
}

/** The table for `capy projects rename` asking for the new name: where the project is, what it is called now, and the name suggested for this folder. */
export function renameProjectDisplay(input: {
  readonly org: { readonly id: string; readonly name: string };
  readonly project: { readonly id: string; readonly name: string };
  readonly suggestion?: string;
}): string {
  return table(['', ''], [
    ['Org', input.org.name],
    ['Project', `${input.project.name} (${input.project.id})`],
    ['New name', input.suggestion ?? TO_CHOOSE], // COPY-FLAG
  ]);
}

/** The table for a project linked to more than one repo: one row per (project, repo) to choose between. */
export function chooseRepoDisplay(rows: ReadonlyArray<readonly [string, string]>): string {
  return table(['Project', 'Repo'], rows); // COPY-FLAG
}

/** The table for `capy agents` asking before it writes or removes its section: one row per file and what would happen to it. */
export function agentsFilesDisplay(
  files: ReadonlyArray<{ readonly path: string; readonly action: 'created' | 'updated' | 'unchanged' | 'removed' | 'absent' }>,
  remove: boolean,
): string {
  // COPY-FLAG: minimal and neutral.
  const outcome: Record<string, string> = {
    created: 'Will be created with the Capy section',
    updated: 'Capy section will be added or updated',
    removed: 'Capy section will be removed (a file holding nothing else is deleted)',
    unchanged: 'Already up to date',
    absent: 'No Capy section',
  };
  if (files.length === 0) return table(['File', 'Change'], [['AGENTS.md / CLAUDE.md', 'none found in this repo']]);
  return table(['File', 'Change'], files.map((f) => [f.path, outcome[f.action] ?? f.action] as const));
}

/** A two-column summary table from label/value rows: what a confirm acts on. */
export function rowsDisplay(rows: ReadonlyArray<readonly [string, string]>): string {
  return table(['', ''], rows);
}

/** CAP-913: the pairing link expired on every renewal, and nothing was installed. */
export function pairExpiredDisplay(linksShown: number): string {
  return table(['', ''], [
    ['Pairing links shown', String(linksShown)], // COPY-FLAG
    ['Installed', 'nothing'], // COPY-FLAG
  ]);
}
