import inquirer from 'inquirer';
import type { TargetSetup } from '../adapter';

export async function workerOptions({ existingOpts, detectedOpts }: TargetSetup) {
  return await inquirer.prompt([
    {
      type: 'input',
      name: 'workerName',
      message: 'Worker name (from wrangler.toml):',
      default: existingOpts.workerName ?? detectedOpts.workerName ?? '',
      validate: (v: string) => (v.trim() ? true : 'required'),
    },
    {
      type: 'input',
      name: 'workerDir',
      message: 'Worker directory (contains wrangler.toml):',
      default: existingOpts.workerDir ?? detectedOpts.workerDir ?? '.',
      validate: (v: string) => (v.trim() ? true : 'required'),
    },
  ]);
}

export async function pagesOptions({ existingOpts, detectedOpts }: TargetSetup) {
  return await inquirer.prompt([
    {
      type: 'input',
      name: 'projectName',
      message: 'Pages project name (from wrangler pages project list):',
      default: existingOpts.projectName ?? detectedOpts.projectName ?? '',
      validate: (v: string) => (v.trim() ? true : 'required'),
    },
    {
      type: 'input',
      name: 'buildCwd',
      message: 'Build directory (contains package.json):',
      default: existingOpts.buildCwd ?? detectedOpts.buildCwd ?? '.',
      validate: (v: string) => (v.trim() ? true : 'required'),
    },
    {
      type: 'input',
      name: 'buildCmd',
      message: 'Build command (run inside the build directory):',
      default: existingOpts.buildCmd ?? detectedOpts.buildCmd ?? 'bun run build',
      validate: (v: string) => (v.trim() ? true : 'required'),
    },
    {
      type: 'input',
      name: 'distDir',
      message: 'Dist directory (relative to build directory):',
      default: existingOpts.distDir ?? detectedOpts.distDir ?? 'dist',
      validate: (v: string) => (v.trim() ? true : 'required'),
    },
  ]);
}
