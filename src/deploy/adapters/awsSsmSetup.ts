import inquirer from 'inquirer';
import type { TargetSetup } from '../adapter';
import { LIST_THEME } from '../../ui/promptStyle';
import { basename } from 'path';
import { detectAwsRegion, leafFor } from './awsSsm';
import { classify } from '../classify';

const DIM = (s: string) => `\x1b[90m${s}\x1b[0m`;

export async function ssmOptions({ existingOpts, detectedOpts, cwd, branchVars }: TargetSetup) {
  // Show the live name transformation in the naming prompt so the
  // env-var ↔ parameter mapping is never abstract.
  const exampleVar = classify(branchVars).runtime[0] ?? 'DATABASE_URL';
  return await inquirer.prompt([
    {
      type: 'input',
      name: 'region',
      message: 'AWS region:',
      default: existingOpts.region ?? detectedOpts.region ?? detectAwsRegion() ?? 'us-east-1',
      validate: (v: string) => (v.trim() ? true : 'required'),
    },
    {
      type: 'input',
      name: 'pathPrefix',
      message: 'Parameter path prefix:',
      default:
        existingOpts.pathPrefix ??
        detectedOpts.pathPrefix ??
        `/capy/${basename(cwd).toLowerCase().replace(/[^a-z0-9-]/g, '-')}/`,
      validate: (v: string) =>
        /^\/[a-zA-Z0-9_.\-/]*\/$/.test(v.trim()) ? true : "must start and end with '/' (e.g. /capy/prod/)",
      filter: (v: string) => v.trim(),
    },
    {
      type: 'list',
      name: 'naming',
      message: 'Parameter naming:',
      theme: LIST_THEME,
      choices: [
        {
          name: `verbatim    ${DIM(`${exampleVar} → ${leafFor(exampleVar, 'verbatim')}`)}`,
          value: 'verbatim',
          short: 'verbatim',
        },
        {
          name: `kebab-case  ${DIM(`${exampleVar} → ${leafFor(exampleVar, 'kebab')}`)}`,
          value: 'kebab',
          short: 'kebab',
        },
      ],
      default: existingOpts.naming ?? detectedOpts.naming ?? 'verbatim',
    },
  ]);
}
