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
    /** CAP-960: asked only when package.json has local scripts to wrap. Vincent chose wrapping in place (2026-11-30). */
    runScripts: {
      label: 'Run your scripts with the encrypted .env',
      description: (scripts: readonly string[], bin: string): string =>
        `After setup the .env holds ciphertext, so your app only gets the real values through ${bin} run. Capy changes ${listOf(scripts)} in package.json to start with "${bin} run --". Build, deploy and install scripts are not changed.`,
      yes: (bin: string): string => `The listed scripts start with "${bin} run --", so npm run dev and the others work as before.`,
      no: (bin: string): string => `package.json is left as it is. Start the app with ${bin} run -- <your command>.`,
    },
  },
  /** CAP-960: what every finished setup says about running the app (terminal line, JSON `run`, AGENTS block). */
  run: {
    wrapped: (scripts: readonly string[], bin: string): string => `Your app reads the encrypted .env through ${bin} run: ${listOf(scripts)} in package.json now start with it.`,
    prefix: (bin: string): string => `Your .env is now encrypted. To run your app with decrypted secrets, start it with ${bin} run -- <your command>.`,
    skipped: (scripts: readonly string[], bin: string): string => `Not changed, because ${scripts.length === 1 ? 'it chains' : 'they chain'} several shell commands: ${listOf(scripts)}. Put ${bin} run -- in front of the command that needs the secrets.`,
    agentsLine: 'To start the app, its tests or any command that reads the .env, use the package.json script when it already starts with `capy run`; otherwise run it as `capy run -- <command>` (for example `capy run -- npm run dev`, `capy run -- make dev`, `capy run -- python app.py`). Without it the app gets ciphertext. Never decrypt the .env any other way.',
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
      label: 'Share the setup with your team',
      description: 'keep.lock is committed to Git (and, on GitHub, opened as a pull request), so copies of the same code point to the same Capy project and secret versions (this is useful for keeping larger teams or more complex projects in sync).',
    },
  },
  /**
   * A shared setup whose commit Git refused in the terminal (benchmark run 2: no Git identity). The project is set up;
   * the commit is made by hand. Capy never changes Git settings. In agent mode the agent makes the commit (`github.agent`).
   */
  commitFailed: {
    code: 'SETUP_COMMIT_FAILED',
    message: (reason: string): string => `The project is set up, but Git could not commit keep.lock${reason === '' ? '' : ` (${reason})`}, so the pull request is not open yet.`,
    next: 'Run these commands in the project folder, then push the commit and open a pull request on the default branch.',
    nextIdentity: 'Git has no name or email on this machine. Set yours first (Capy never changes Git settings), then run these commands in the project folder, push the commit and open a pull request on the default branch.',
    commitMessage: 'Set up Capy for this project',
  },
  /** CAP-954: a shared setup in a GitHub repository opens a pull request through the person's GitHub CLI (gh) sign-in. */
  github: {
    question: 'Sign in to GitHub to open the pull request?',
    description: 'keep.lock is committed in this folder. Its pull request, with keep.lock and Capy\'s .gitignore lines, is opened through the GitHub CLI (gh), which is not signed in on this machine yet.',
    signIn: {
      label: 'Sign in to GitHub',
      description: 'GitHub opens in the browser with a one-time code to sign in the GitHub CLI; setup then goes on and opens the pull request.',
    },
    noPr: {
      label: 'Commit without a pull request',
      description: 'keep.lock is committed in this folder only, and no pull request is opened. Push the commit yourself when you are ready.',
    },
    signInNotFinished: 'The GitHub CLI is not signed in to GitHub, so no pull request was opened.',
    prInvalid: '--pr takes yes or no.',
    prTitle: 'Set up Capy for this project',
    prBody: (...paths: readonly string[]): string =>
      `Shares this folder's Capy setup through Git.\n\n${paths.map((p) => `- \`${p}\``).join('\n')}\n\nkeep.lock names the Capy project and branch this code reads its secrets from, so every copy of the code points to the same project. It holds names and versions only, never a secret value.`,
    opened: (url: string): string => `Opened a pull request with keep.lock: ${url}`,
    notOpened: {
      code: 'PULL_REQUEST_NOT_OPENED',
      ghMissing: 'keep.lock is committed in this folder, but no pull request was opened: the GitHub CLI (gh) is not installed.',
      notGithub: 'keep.lock is committed in this folder, but no pull request was opened: this repository\'s origin is not on GitHub.',
      declined: 'keep.lock is committed in this folder. No pull request was opened, as asked.',
      failed: (reason: string): string => `keep.lock is committed in this folder, but the pull request could not be opened: ${reason}`,
      alreadyOnBase: (base: string): string => `keep.lock is committed in this folder. No pull request was needed: ${base} already has the same keep.lock.`,
      next: 'Push the commit "Set up Capy for this project" and open a pull request, so teammates\' copies get keep.lock.',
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
    yes: (project: string, secrets: string): string => `Create ${project}, encrypt the .env and push its ${secrets}`,
    description: 'After this the .env holds ciphertext, so check this is the right project first.',
    no: 'Nothing is created and the .env is not changed',
  },
  /** `--run-scripts` (CAP-960). */
  runScriptsFlag: 'whether setup changes the local scripts in package.json (dev, test and the like) to start with capy run, so they get the decrypted .env (asked when there are any; default yes); build and deploy scripts are never changed',
  runScriptsNoFlag: 'Leave package.json as it is',
  yes: 'Yes',
  no: 'No',
} as const;

/** "dev", "dev and test", "dev, test and e2e". */
function listOf(names: readonly string[] | string): string {
  const quoted = (typeof names === 'string' ? [names] : names).map((n) => `"${n}"`);
  return quoted.length <= 1 ? quoted.join('') : `${quoted.slice(0, -1).join(', ')} and ${quoted[quoted.length - 1]}`;
}
