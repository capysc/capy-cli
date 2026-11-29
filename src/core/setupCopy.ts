/**
 * CAP-951: every word setup shows, in one place (spec 3l, "Setup copy"). The terminal prompts, the agent form (and its
 * `ask`), `capy help`, the flag help and the AGENTS block all read from here and never restate a string
 * (tests/commands/elicitationParity.test.ts fails when one is written out anywhere else). Every question and every
 * choice has a description, and no choice's description repeats its label.
 *
 * Pure: no imports, so any layer can read it.
 */

export type SetupChoiceKey = 'existing' | 'new' | 'import' | 'skip';

// COPY-FLAG: the whole file is setup copy (spec 3l).
export const SETUP_COPY = {
  folder: {
    question: 'Which folder contains your project?',
    description: 'Capy sets up the folder you choose: its .env, and keep.lock.',
    thisFolder: 'Use this folder',
    thisFolderDescription: (path: string): string => `The folder Capy is running in: ${path}.`,
    hasEnv: 'Has a .env',
    hasMarker: (marker: string): string => `Has a ${marker}, no .env`,
  },
  org: {
    question: 'Select organization for project:',
    description: 'The organization this folder\'s project belongs to.',
    optionDescription: (org: string): string => `Set up this folder's project in ${org}.`,
  },
  setUp: {
    title: 'Set up',
    question: 'What would you like Capy to set up?',
  },
  choice: {
    question: 'How are you using Capy here?',
    description: 'Only the choices that fit this folder are offered.',
    /** Labels are Vincent's (2026-11-29); `import` means: link this folder to a project that exists (2026-11-27). */
    options: {
      existing: { label: 'Create a new Capy project from the existing .env file', description: 'This folder\'s .env is imported and encrypted.' },
      new: { label: 'Create a new Capy project', description: 'The project starts empty.' },
      import: { label: 'Start from another project', description: 'Link this folder to a Capy project that already exists.' },
      skip: { label: 'Skip project setup for now', description: 'Nothing is created and the .env is left as it is. Run setup again later.' },
    } satisfies Record<SetupChoiceKey, { readonly label: string; readonly description: string }>,
  },
  scope: {
    question: (label: string): string => `${label}?`,
    encrypt: { label: 'Encrypt your local .env and manage secrets with Capy', description: 'Always on.' },
    discover: {
      label: 'Discover application services',
      description: 'Capy reads this folder\'s variable names, code and dependencies to find the services your app uses and where each secret is used. Nothing is connected until you choose to.',
      yes: 'Capy looks for them during setup and lists what it finds.',
      no: 'Set up without looking for services. You can look for them later.',
    },
    deployments: {
      label: 'Manage secrets deployments',
      description: 'Capy scans your codebase and lets you connect it to your infrastructure, to automate secrets deployments to the right environments.',
      yes: 'Capy looks for where this app is deployed and lists the targets it can deploy secrets to.',
      no: 'Set up without looking for deployment targets. You can connect one later.',
    },
  },
  project: {
    question: 'Which project do you want to use?',
    description: 'The Capy project this folder links to.',
    newLabel: 'New project',
    newLabelNamed: (name: string): string => `New project (${name})`,
    onlyNew: 'The project name and first branch are used only when you create a new project',
    newWithEnv: 'Import this folder\'s .env into a new project',
    newEmpty: 'Start a new project for this folder',
    existingWithEnv: 'Link this folder to it. Its secrets replace this .env, and a copy of the old one is kept',
    existingEmpty: 'Link this folder to it',
  },
  /** The whole form's question while the project questions are asked. */
  formQuestion: 'How should Capy set up this folder?',
  name: {
    question: 'What should the project be called?',
    description: 'The name your team sees in Keep. It can be renamed later.',
    suggested: 'A name no other project in this organization uses.',
  },
  firstBranch: {
    /** Approved wording (Vince, 2026-11-09): use it verbatim. */
    question: 'What should its first branch be called?',
    /** Approved wording (Vince, 2026-11-09): use it verbatim. */
    description: 'A Capy branch works like a git branch. Capy branches can be used to set different variables for different environments.',
    suggested: 'Capy\'s usual name for a first branch.',
    /** The terminal's two-step ask: the usual name, or another typed in. */
    defaultChoice: (name: string): string => `${name} (default)`,
    otherChoice: 'another branch',
    typeName: 'Branch name:',
  },
  protect: {
    /** `capy checkout -b`'s question; before the branch has a name it says "the first branch". */
    question: (branch: string | undefined): string => `Make ${branch === undefined ? 'the first branch' : `"${branch}"`} a protected branch?`,
    hint: '(invite-only)',
  },
  branch: {
    question: 'Which branch do you want to use?',
    description: 'The branch this folder reads its secrets from.',
    protectedMark: '(protected)',
  },
  access: {
    open: 'Everyone on the project can use its secrets',
    protected: 'Invite-only: only people added to the branch can use its secrets',
    description: 'A protected branch is invite-only: only people added to the branch can read or change its secrets.',
  },
  share: {
    question: 'How would you like to set up Capy for this project?',
    description: 'Whether keep.lock, which names this folder\'s Capy project, is committed to Git.',
    folderOnly: {
      label: 'Set up this folder only',
      description: 'When teammates set up their own copy of the app, they’ll need to choose this project in Capy to get its secrets.',
    },
    shared: {
      label: 'Share the setup through Git',
      description: 'Capy commits keep.lock so copies of the same code point to the same Capy project and secret versions (this is useful for keeping larger teams or more complex projects in sync).',
    },
  },
  encrypt: {
    line: (variables: number): string => `Encrypt these ${variables} secrets`,
    confirmExisting: (variables: number): string => `Encrypt ${variables} secrets and set up`,
    confirmImport: 'Link and set up',
    secrets: (variables: number): string => `${variables} secrets`,
    question: (secrets: string, project: string, org: string, branch: string): string => `Encrypt these ${secrets} and push to ${project} (${org}) on ${branch}?`,
    yes: (project: string, secrets: string): string => `Create ${project}, encrypt the .env and push its ${secrets}`,
    description: 'After this the .env holds ciphertext, so check this is the right project first.',
    no: 'Nothing is created and the .env is not changed',
  },
  yes: 'Yes',
  no: 'No',
} as const;
