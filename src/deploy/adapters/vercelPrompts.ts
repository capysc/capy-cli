import inquirer from 'inquirer';
import type { TargetConfig, RepairResult } from '../adapter';
import { isVercelApiMode } from '../vercelTargetApi';
import { listAllBranches } from '../git';
import { LIST_THEME } from '../../ui/promptStyle';

const RED = (s: string) => `\x1b[31m${s}\x1b[0m`;

/**
 * Ask which GIT branch the Vercel Preview environment is wired to, picking
 * from the repo's real branches (local + origin) rather than free text — a
 * typo or a capy branch name here fails at `vercel env add` with "Branch not
 * found in the connected Git repository". Free input stays available behind
 * an "other" choice for branches the local clone hasn't fetched.
 */
async function promptVercelGitBranch(
  cwd: string,
  preferred?: string,
): Promise<string> {
  const message = 'Which git branch is the Vercel Preview environment wired to?';
  const branches = listAllBranches(cwd);
  if (branches.length === 0) {
    const ans = await inquirer.prompt([
      {
        type: 'input',
        name: 'gitBranch',
        message,
        default: preferred,
        validate: (v: string) => (v.trim() ? true : 'required'),
      },
    ]);
    return (ans.gitBranch as string).trim();
  }
  const fallback = ['main', 'master'].find((b) => branches.includes(b));
  const ans = await inquirer.prompt([
    {
      type: 'list',
      name: 'gitBranch',
      message,
      theme: LIST_THEME,
      choices: [
        ...branches.map((b) => ({ name: b, value: b })),
        new inquirer.Separator() as any,
        { name: 'Other — type a branch name', value: '__other__' },
      ],
      default:
        preferred && branches.includes(preferred)
          ? preferred
          : fallback ?? branches[0],
    } as any,
  ]);
  if (ans.gitBranch !== '__other__') return ans.gitBranch;
  const typed = await inquirer.prompt([
    {
      type: 'input',
      name: 'gitBranch',
      message,
      validate: (v: string) => (v.trim() ? true : 'required'),
    },
  ]);
  return (typed.gitBranch as string).trim();
}

/**
 * Heal Vercel Preview targets saved before options.gitBranch existed. The
 * old fallback scoped the Preview env to the CAPY branch name, which fails
 * at `vercel env add` with "Branch not found in the connected Git
 * repository" whenever the names don't coincide. Ask once and persist.
 */
export async function repairPreview(
  cwd: string,
  target: TargetConfig,
  unattended: boolean,
): Promise<RepairResult> {
  const targetOpts = target.options as Record<string, unknown>;
  // API-mode targets (CAP-696) do not need a git branch: without one, the
  // vars apply to every Preview branch — so they are never healed here.
  if (!(target.kind === 'vercel' && !isVercelApiMode(targetOpts) && targetOpts.vercelEnv === 'preview' && !targetOpts.gitBranch)) {
    return undefined;
  }
  if (unattended) {
    console.error(
      `${RED('✗')} target "${target.name}" is missing options.gitBranch ` +
        `(the git branch its Vercel Preview env is wired to).`,
    );
    console.error(`\nRun \`capy deploy --edit\` once interactively to set it.`);
    return 'stop';
  }
  const gitBranch = await promptVercelGitBranch(cwd);
  const healed: TargetConfig = { ...target, options: { ...target.options, gitBranch } };
  return {
    target: healed,
    message: gitBranch
      ? `✓ Saved gitBranch=${gitBranch} to target "${healed.name}"`
      : `✓ Saved vercelEnv=${targetOpts.vercelEnv} to target "${healed.name}"`,
  };
}

export async function askToReplaceSensitive(names: readonly string[]): Promise<boolean> {
  const ans = await inquirer.prompt([
    {
      type: 'confirm',
      name: 'yes',
      // COPY-FLAG: new user-facing string, minimal/neutral wording.
      message: `Replace the value Vercel holds as sensitive for ${names.join(', ')}? Capy cannot read it, so it cannot tell whether it differs.`,
      default: false,
    },
  ]);
  return !!ans.yes;
}
