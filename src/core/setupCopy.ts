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
    /** Labels are Vincent's (2026-11-29); `import` means: link this folder to a project that exists (2026-11-27). */
    options: {
      existing: { label: 'Create project from folder', description: 'This folder\'s secrets are encrypted and managed securely.' },
      new: { label: 'Create a new Capy project', description: 'The project starts empty.' },
      import: { label: 'Use existing Capy project', description: 'Use secrets from an existing project in this folder.' },
      skip: { label: 'Skip for now', description: 'This folder\'s secrets are left insecure.' },
    } satisfies Record<SetupChoiceKey, { readonly label: string; readonly description: string }>,
  },
  scope: {
    question: (label: string): string => `${label}?`,
    encrypt: { label: 'Encrypt your variables and manage secrets with Capy', description: 'Always on.' },
    discover: {
      label: 'Discover application services',
      description: 'Capy reads this folder\'s variable names, code and dependencies to find the services your app uses and where each secret is used. Nothing is connected until you choose to.',
      /** The choices' own words, with nothing under them (Vincent, 2026-12-01). */
      choices: { yes: 'Let Capy Detect', no: 'Skip for now' },
    },
    deployments: {
      /** Capy finds where the project deploys, so it can push its secrets there (Vincent, 2026-12-01). */
      label: 'Manage where your secrets go',
      description: 'Capy finds the places your app is deployed, like Vercel or Cloudflare, and keeps their secrets in sync with Capy.',
      /** The choices' own words, with nothing under them (Vincent, 2026-12-01). */
      choices: { yes: 'Find where this project deploys', no: 'Skip for now' },
    },
    /** CAP-960: asked only when package.json has local scripts to wrap. Vincent chose wrapping in place (2026-11-30). */
    runScripts: {
      /** So the app still runs locally once its secrets are encrypted; Capy changes its start scripts (Vincent, 2026-12-01). */
      /** Vincent, 2026-12-16: "Encrypt your local secrets?" (was "Make your local app work with encrypted secrets"). */
      label: 'Encrypt your local secrets', // COPY-FLAG
      description: 'Capy changes your app\'s start commands so it can read your encrypted secrets when you run it locally.',
      /** The choices' own words, with nothing under them (Vincent, 2026-12-01). */
      choices: { yes: 'Yes, update my app (Recommended)', no: 'Skip for now' }, // COPY-FLAG (Vincent, 2026-12-16: "(Recommended)")
    },
  },
  /** CAP-960: what every finished setup says about running the app (terminal line, JSON `run`, AGENTS block). */
  run: {
    wrapped: (scripts: readonly string[], bin: string): string => `Your app reads its encrypted variables through ${bin} run: ${listOf(scripts)} in package.json now start with it.`,
    prefix: (bin: string): string => `Your variables are now encrypted. To run your app with them decrypted, start it with ${bin} run -- <your command>.`,
    /** "Skip for now": the values reached Capy and the .env stays in plain text. */
    plain: 'Your variables are in Capy. Your .env is not encrypted, so your app runs as it did.', // COPY-FLAG
    skipped: (scripts: readonly string[], bin: string): string => `Not changed, because ${scripts.length === 1 ? 'it chains' : 'they chain'} several shell commands: ${listOf(scripts)}. Put ${bin} run -- in front of the command that needs the secrets.`,
    agentsLine: 'To start the app, its tests or any command that reads the .env, use the package.json script when it already starts with `capy run`; otherwise run it as `capy run -- <command>` (for example `capy run -- npm run dev`, `capy run -- make dev`, `capy run -- python app.py`). Without it the app gets ciphertext. Never decrypt the .env any other way.',
  },
  project: {
    question: 'Which project do you want to use?',
    description: 'The Capy project this folder links to.',
    newLabel: 'New project',
    newLabelNamed: (name: string): string => `New project (${name})`,
    newWithEnv: 'Import this folder\'s variables into a new project',
    newEmpty: 'Start a new project for this folder',
    existingWithEnv: 'Link this folder to it. Its secrets replace this folder\'s variables, and a copy of the old ones is kept',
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
  /** The Keep conversation's steps, and Discover's question under its findings. */
  conversation: {
    goals: { folder: 'Choose the folder', discover: 'Discover', setup: 'Set up', summary: 'Summary' }, // COPY-FLAG
    /** Set up's questions in Keep, one at a time, with nothing under them (Vincent, 2026-12-15). */
    name: 'Name your project', // COPY-FLAG
    branch: 'Name your branch', // COPY-FLAG
    discover: {
      question: 'How would you like to proceed?', // COPY-FLAG
      approve: 'Setup Capy in Folder', // COPY-FLAG
      decline: 'Choose another folder', // COPY-FLAG
    },
  },
  share: {
    question: 'How should Capy keep this project in sync across users and devices?',
    folderOnly: {
      label: 'Sync through Capy',
      description: 'Capy keeps this project\'s setup in sync. It isn\'t committed to Git, so a teammate setting up their own copy of the code picks this project in Capy.',
    },
    shared: {
      label: 'Sync through Capy and Git',
      description: 'Capy\'s setup is also committed to Git (and, on GitHub, opened as a pull request), so every copy of the code points to the same Capy project and secret versions without picking it.',
    },
  },
  /**
   * A shared setup whose commit Git refused in the terminal (benchmark run 2: no Git identity). The project is set up;
   * the commit is made by hand. Capy never changes Git settings. In agent mode the agent makes the commit (`github.agent`).
   */
  commitFailed: {
    code: 'SETUP_COMMIT_FAILED',
    message: (reason: string): string => `The project is set up, but Git could not commit Capy's setup${reason === '' ? '' : ` (${reason})`}, so the pull request is not open yet.`,
    next: 'Run these commands in the project folder, then push the commit and open a pull request on the default branch.',
    nextIdentity: 'Git has no name or email on this machine. Set yours first (Capy never changes Git settings), then run these commands in the project folder, push the commit and open a pull request on the default branch.',
    commitMessage: 'Set up Capy for this project',
  },
  /** CAP-954: a shared setup in a GitHub repository opens a pull request through the person's GitHub CLI (gh) sign-in. */
  github: {
    question: 'Sign in to GitHub to open the pull request?',
    description: 'Capy\'s setup is committed in this folder. Its pull request is opened through the GitHub CLI (gh), which is not signed in on this machine yet.',
    signIn: {
      label: 'Sign in to GitHub',
      description: 'GitHub opens in the browser with a one-time code to sign in the GitHub CLI; setup then goes on and opens the pull request.',
    },
    noPr: {
      label: 'Commit without a pull request',
      description: 'Capy\'s setup is committed in this folder only, and no pull request is opened. Push the commit yourself when you are ready.',
    },
    signInNotFinished: 'The GitHub CLI is not signed in to GitHub, so no pull request was opened.',
    prInvalid: '--pr takes yes or no.',
    prTitle: 'Set up Capy for this project',
    prBody: (...paths: readonly string[]): string =>
      `Shares this folder's Capy setup through Git.\n\n${paths.map((p) => `- \`${p}\``).join('\n')}\n\nkeep.lock names the Capy project and branch this code reads its secrets from, so every copy of the code points to the same project. It holds names and versions only, never a secret value.`,
    opened: (url: string): string => `Opened a pull request with Capy's setup: ${url}`,
    notOpened: {
      code: 'PULL_REQUEST_NOT_OPENED',
      ghMissing: 'Capy\'s setup is committed in this folder, but no pull request was opened: the GitHub CLI (gh) is not installed.',
      notGithub: 'Capy\'s setup is committed in this folder, but no pull request was opened: this repository\'s origin is not on GitHub.',
      declined: 'Capy\'s setup is committed in this folder. No pull request was opened, as asked.',
      failed: (reason: string): string => `Capy's setup is committed in this folder, but the pull request could not be opened: ${reason}`,
      alreadyOnBase: (base: string): string => `Capy's setup is committed in this folder. No pull request was needed: ${base} already has the same setup.`,
      next: 'Push the commit "Set up Capy for this project" and open a pull request, so teammates\' copies get the same setup.',
      nextSignIn: 'Sign in with gh auth login, then push the commit "Set up Capy for this project" and open a pull request.',
      nextGhMissing: 'Install the GitHub CLI (gh) and sign in with gh auth login, or push the commit "Set up Capy for this project" and open a pull request yourself.',
    },
    /**
     * Agent mode (Vincent, 2026-11-29: "Most agents have git access directly"): Capy writes the files and the agent
     * commits them and opens the pull request with its own Git and GitHub access. Capy runs no git or gh there.
     */
    agent: {
      instructions: 'Capy wrote these files and committed nothing. With your own Git access, commit exactly `files` in `folder` with `commit_message` on the current branch, and open `pull_request` on `base` (the repository\'s default branch when `base` is null) with your own access to the Git host: when the parent of the new commit is the head of `base` on origin, push that commit as `branch`; otherwise make `branch` from `base` on origin with the same change (keep.lock, and Capy\'s .gitignore lines), so the pull request holds only these files. If the repository has an open pull request from a `capy/` branch, use as `base` the newest open `capy/` branch that no other open pull request is based on, so the two stack and never conflict over keep.lock. Then show the human the pull request link. Never change Git settings: if Git has no name or email, ask the human to set theirs. Without Git tools, run `commands` in `folder`.',
      instructionsNoPr: 'Capy wrote these files and committed nothing. With your own Git access, commit exactly `files` in `folder` with `commit_message` on the current branch. No pull request is opened. Never change Git settings: if Git has no name or email, ask the human to set theirs. Without Git tools, run `commands` in `folder`.',
    },
  },
  encrypt: {
    line: (variables: number): string => `Encrypt these ${variables} secrets`,
    confirmExisting: (variables: number): string => `Encrypt ${variables} secrets and set up`,
    confirmImport: 'Link and set up',
    secrets: (variables: number): string => `${variables} secrets`,
    question: (secrets: string, project: string, org: string, branch: string): string => `Encrypt these ${secrets} and push to ${project} (${org}) on ${branch}?`,
    yes: (project: string, secrets: string): string => `Create ${project}, encrypt your variables and push its ${secrets}`,
    description: 'After this your variables are stored encrypted, so check this is the right project first.',
    no: 'Nothing is created and your variables are not changed',
  },
  /** `--run-scripts` (CAP-960). */
  runScriptsFlag: 'whether setup changes the local scripts in package.json (dev, test and the like) to start with capy run, so they get the decrypted variables (asked when there are any; default yes); build and deploy scripts are never changed',
  runScriptsNoFlag: 'Leave package.json as it is',
  yes: 'Yes',
  no: 'No',
} as const;

/** "dev", "dev and test", "dev, test and e2e". */
function listOf(names: readonly string[] | string): string {
  const quoted = (typeof names === 'string' ? [names] : names).map((n) => `"${n}"`);
  return quoted.length <= 1 ? quoted.join('') : `${quoted.slice(0, -1).join(', ')} and ${quoted[quoted.length - 1]}`;
}
