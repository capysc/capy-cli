#!/usr/bin/env node
/**
 * Dev-only entrypoint for Capy CLI.
 * Enables mock authentication for local testing.
 * This file is NOT included in production builds or npm packages.
 */
import { setCommandShape, setRequestedOrg, setTypedNoTerminal } from './core/requestedOrg';

// CAP-1039: commands this build prints (a sign-in's rerun) name its own binary.
import { exitIfOrgRefusal } from './core/orgSelection';
import { config } from 'dotenv';
import { join, resolve } from 'path';
import { execSync } from 'child_process';
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { Command, Option } from 'commander';
import { CapyCommand } from './commands/capyCommand';
import { CliOptions } from './types/index';
import { cliVersion } from './cliVersion';
import { conflictOption, rawConflictFlagsOf, resolveOption } from './sync/conflicts';
import { answersByProtocol } from './sync/gate';
import { registerBareSetupOptions, setupOptionsFrom } from './core/bareSetupFlags';
import { enterFolder } from './core/folderFlag';
import { refuseWebMode } from './core/webModeRemoved';
import { commandPath, dryRunRefusal } from './core/dryRunGuard';
import { REMOTE_OPTION_DESCRIPTION, refuseMisplacedRemoteFlag, refuseSignInFlagsWithoutRemote } from './core/remoteFlag';
import { refuseDryRunUnsupported } from './commands/pipedValue';
import { ACCENT } from './ui/colors';
import { SETUP_COPY } from './core/setupCopy';
import { setTimingCommand, startTimingLog } from './utils/timingLog';
import { SYNC_HOOK_MARKER, withoutSyncHookBlock } from './git/syncHooks';
import { PROJECT_FILE_COPY } from './core/projectFileCopy';

const B = (s: string) => `\x1b[1m${s}\x1b[0m`;

/** Commander accumulator for repeatable options whose values are taken whole (e.g. --row, --exclude). */
function collectRepeatable(val: string, acc: string[]): string[] {
  return acc.concat(val);
}

/** Commander accumulator for repeatable, comma-splittable options (e.g. --project). */
function collectProjects(val: string, acc: string[]): string[] {
  return acc.concat(val.split(',').map((s) => s.trim()).filter(Boolean));
}

// Handle Ctrl+C gracefully — exit cleanly instead of dumping a stack trace
process.on('uncaughtException', (error: any) => {
  if (error?.name === 'ExitPromptError') {
    console.log('\nCancelled.');
    process.exit(0);
  }
  if (exitIfOrgRefusal(error)) return;
  console.error(error);
  process.exit(1);
});
process.on('unhandledRejection', (error: any) => {
  if (error?.name === 'ExitPromptError') {
    console.log('\nCancelled.');
    process.exit(0);
  }
  if (exitIfOrgRefusal(error)) return;
  console.error(error);
  process.exit(1);
});

// Load .env from the CLI package directory (not the user's project cwd)
config({ path: resolve(__dirname, '..', '.env') });

// Benchmark timing (CAP-953): installed only when CAPY_TIMING_LOG is set; writes nothing otherwise.
startTimingLog(cliVersion, 'capy-dev');

// Isolate dev global state at `~/.capy-dev/` so dev tooling (e.g. sandbox nuke
// scripts) can never collateral-damage the user's prod `~/.capy/`, which holds
// recovery-equivalent wrapped master keys. Lazy-resolved in globalConfig.ts.
if (!process.env.CAPY_GLOBAL_DIR_NAME) {
  process.env.CAPY_GLOBAL_DIR_NAME = '.capy-dev';
}

// One verbosity switch for the whole CLI: diagnostic logs (see ui/debug.ts)
// are silent unless `-v`/`--verbose`. Set from argv here, at the head, before
// any command runs — the gated output lives in deep shared code that isn't
// threaded the parsed option.
if (process.argv.includes('-v') || process.argv.includes('--verbose')) {
  process.env.CAPY_VERBOSE = '1';
}

// Default to localhost for dev builds — but only when neither CAPY_API_URL nor
// a saved profile is present. Without this guard, the auto-set silently wins
// over `capy-dev byoc` profiles, making them functionally useless in dev.
// Resolution order in dev with this guard:
//   explicit CAPY_API_URL > saved profile in ~/.capy-dev/config.json > localhost
if (!process.env.CAPY_API_URL) {
  const { existsSync } = require('fs') as typeof import('fs');
  const { join } = require('path') as typeof import('path');
  const { homedir } = require('os') as typeof import('os');
  const configPath = join(homedir(), process.env.CAPY_GLOBAL_DIR_NAME, 'config.json');
  if (!existsSync(configPath)) {
    process.env.CAPY_API_URL = 'http://localhost:3000';
  }
}

const program = new Command();

program
  .name('capy-dev')
  .description('Capy CLI (DEV MODE - mock auth enabled)')
  .version(cliVersion)
  .option('--folder <path>', 'run in this project folder (default: current directory)')
  .option('--env-path <path>', 'specify custom .env file location')
  .option('-v, --verbose', 'enable detailed logging')
  .option('-f, --force', 're-encrypt existing variables')
  .option('-d, --dry-run', 'preview changes without applying; a command that cannot preview refuses and changes nothing')
  .addOption(resolveOption())
  .addOption(conflictOption())
  // Hidden: `--web` was removed. It still parses so the hook below can refuse it (WEB_MODE_REMOVED).
  .option('--remote', REMOTE_OPTION_DESCRIPTION)
  .addOption(new Option('--web').hideHelp())
  // Root help only (Commander scopes addHelpText to the command it's called
  // on) — points an agent at `capy help --json` for the full, drift-proof
  // command reference (CAP-681).
  .addHelpText('after', '\nAgents: run `capy help --json` for a machine-readable command reference.')
  // `--web` is gone: refuse it before any handler runs, so an agent that still
  // passes it is told so instead of having the command run unattended.
  .hook('preAction', (_thisCommand, actionCommand) => {
    // Command words and given flag names only (never arguments or values), for the benchmark timing log.
    setTimingCommand(actionCommand);
    const opts = actionCommand.optsWithGlobals();
    if (opts.web === true) refuseWebMode(opts.json === true);
    if (opts.remote === true) refuseMisplacedRemoteFlag(commandPath(actionCommand), opts);
    if (opts.folder !== undefined) enterFolder(opts.folder, opts);
    // `--org` on a command that works on an organization (spec 3l): picks among the account's own organizations.
    const takes = (flag: string): boolean => actionCommand.options.some((o: { long?: string }) => o.long === flag);
    setCommandShape({ org: takes('--org'), json: takes('--json'), nonTty: takes('--non-tty') });
    setTypedNoTerminal(opts.json === true || opts.nonTty === true);
    if (typeof opts.org === 'string' && takes('--org')) setRequestedOrg(opts.org);
    // `--dry-run` never runs a command for real: one that cannot preview refuses here, before it starts.
    if (opts.dryRun === true) {
      const refusal = dryRunRefusal(commandPath(actionCommand), opts);
      if (refusal !== undefined) refuseDryRunUnsupported(opts.json === true, refusal);
    }
  })
  .action(async (options, cmd) => {
    if (cmd.args.length > 0) {
      const { unknownCommandText } = await import('./core/availableCommands');
      console.log(unknownCommandText(program, cmd.args[0]));
      process.exit(1);
    }

    // CAP-1039 (spec 3t): `capy --remote` only signs in, through the device grant with the paste-back code; it does not
    // go on to sync. `--wait`, `--code` and `--cancel` answer that sign-in, as `capy pair`'s do for a key handover.
    if (options.remote === true) {
      const { pairEntry } = await import('./commands/pairEntry');
      await pairEntry({ signIn: true, json: options.json === true || options.nonTty === true, wait: options.wait === true, cancel: options.cancel === true, code: options.code, org: options.org, title: options.title, description: options.description, apiUrl: process.env.CAPY_API_URL, devMode: true });
      return;
    }
    refuseSignInFlagsWithoutRemote(options);

    // The flags that answer the setup questions of a folder that is not a project yet (only bare `capy` has them).
    const setup = setupOptionsFrom(options);
    const cliOptions: CliOptions = {
      envPath: options.envPath,
      verbose: options.verbose,
      force: options.force,
      dryRun: options.dryRun,
      conflictFlags: rawConflictFlagsOf(cmd),
      // Off a terminal, under --dry-run, or given --resolve nobody can answer the menu: the flags do (CAP-717).
      protocol: answersByProtocol({ conflictFlags: rawConflictFlagsOf(cmd), dryRun: options.dryRun === true, json: setup.json, nonTty: setup.nonTty }),
      setup,
    };

    const command = new CapyCommand(cliOptions, true);
    await command.execute(options.folder === undefined ? undefined : '.');
  });

program
  .command('branch')
  .description('List secret branches')
  .option('-D <name>', 'Delete a branch')
  .option('--yes', 'the human\'s yes to the confirmation. An agent never adds it on its own: run without it to get the question to ask the human') // COPY-FLAG
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .option('--non-tty', 'treat stdin as not a terminal; never prompt (agents/CI)')
  .action(async (options, command) => {
    const deleteOpts = { yes: options.yes, json: options.json, nonTty: options.nonTty };
    if (options.D) {
      // Nobody to ask and no --yes: refused here, before any prompt, sign-in or request.
      const { needsConfirmation, refuseNeedsConfirmation } = await import('./commands/branchDeleteCommand');
      if (needsConfirmation(deleteOpts)) refuseNeedsConfirmation(options.D, true);
    }
    const { AuthService } = await import('./auth/authService');
    const { ServiceClient } = await import('./service/serviceClient');
    const { ProjectManager } = await import('./core/projectManager');

    const pm = new ProjectManager();
    const projectState = await pm.detectProjectState();
    if (!projectState.initialized) {
      console.error(PROJECT_FILE_COPY.notSetUp(B('capy-dev')));
      process.exit(1);
    }

    const authService = new AuthService(undefined, true, projectState.userId);
    const serviceClient = new ServiceClient(undefined, true);
    serviceClient.setTokenProvider((rejected, refusal) => authService.getValidToken(rejected, refusal));
    const authResult = await authService.authenticate(projectState.organizationId);
    if (!authResult.success) {
      console.error(authResult.error || 'Authentication failed');
      process.exit(1);
    }

    try {

    // Delete branch
    if (options.D) {
      // v4: branches no longer stored in keep.lock, no cleanup needed after a delete.
      const { runBranchDelete, promptConfirm } = await import('./commands/branchDeleteCommand');
      await runBranchDelete(
        {
          projectId: projectState.projectId!,
          activeBranch: projectState.activeBranch,
          checkoutHint: 'capy-dev',
          emphasize: B,
          listBranches: (projectId) => serviceClient.listBranches(projectId),
          deleteBranch: (projectId, branchId) => serviceClient.deleteBranch(projectId, branchId),
          confirm: promptConfirm,
        },
        options.D,
        deleteOpts,
      );
      return;
    }

    const branches = await serviceClient.listBranches(projectState.projectId!);
    const activeBranch = projectState.activeBranch;
    const projectName = projectState.projectName || 'project';

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            projectName,
            activeBranch,
            branches: branches.map((b) => ({
              id: b.id,
              name: b.name,
              isProtected: b.is_protected,
              createdAt: b.created_at ?? null,
              isCurrent: b.name === activeBranch,
            })),
          },
          null,
          2,
        ),
      );
      return;
    }

    // Tree view
    console.log('');
    console.log(`Project "${projectName}"`);
    branches.forEach((b, i) => {
      const isLast = i === branches.length - 1;
      const connector = isLast ? '└──' : '├──';
      const name = b.name;
      const prot = b.is_protected ? '  \x1b[90m(protected)\x1b[0m' : '';
      const isCurrent = b.name === activeBranch;
      const current = isCurrent ? `  ${ACCENT}← current\x1b[0m` : '';
      console.log(`  ${connector} ${name}  ${prot}${current}`);
    });
    console.log('');

    // Prompt to switch
    const inquirer = (await import('inquirer')).default;
    const choices = branches
      .filter(b => b.name !== activeBranch)
      .map(b => ({ name: b.name, value: b.name }));

    if (choices.length > 0) {
      choices.push({ name: 'Stay on current branch', value: '__stay__' });
      const { selected } = await inquirer.prompt([{
        type: 'list',
        name: 'selected',
        message: 'Switch branch:',
        choices,
      }]);

      if (selected !== '__stay__') {
        const { CheckoutCommand } = await import('./commands/checkoutCommand');
        const cmd = new CheckoutCommand(true);
        await cmd.execute(selected);
      }
    }

    } catch (error: any) {
      const { displayErrorAndExit } = await import('./ui/errorScreen');
      await displayErrorAndExit(error, {
        projectName: projectState.projectName,
        projectId: projectState.projectId,
        branch: projectState.activeBranch ?? undefined,
      });
    }
  });

program
  .command('checkout <branch>')
  .description('Switch to a secret branch')
  .option('-b, --create', 'Create the branch if it does not exist')
  .option('--protected', 'Mark as a protected branch (invite-only)')
  .option('--no-protected', 'Create it open to the project')
  .option('--json', 'describe the route of a create (-b) as JSON instead of travelling it')
  .option('--non-tty', 'treat stdin as not a terminal; differences from Capy stop the checkout with the conflict_id (agents/CI)') // COPY-FLAG
  .addOption(resolveOption())
  .addOption(conflictOption())
  .action(async (branch, options, command) => {
    if (options.json && options.create) {
      const { branchCreatePlan, unansweredStops } = await import('./core/branchCreatePlan');
      const stops = branchCreatePlan({ branchName: branch, isProtected: options.protected });
      const unanswered = unansweredStops(stops);
      if (unanswered.includes('protection')) {
        const { protectionRefusal } = await import('./commands/checkoutProtection');
        console.log(JSON.stringify(protectionRefusal(branch, true, { stops, unanswered }), null, 2));
        process.exit(3);
      }
      console.log(JSON.stringify({ stops, unanswered }, null, 2));
      return;
    }
    const { CheckoutCommand } = await import('./commands/checkoutCommand');
    const cmd = new CheckoutCommand(true);
    await cmd.execute(branch, {
      create: options.create,
      protected: options.protected,
      json: options.json === true,
      nonTty: options.nonTty === true,
      conflictFlags: rawConflictFlagsOf(command),
    });
  });

program
  .command('push')
  .description('Push encrypted values to Keep')
  .option('--non-tty', 'treat stdin as not a terminal; differences from Capy stop the push with the conflict_id (agents/CI)') // COPY-FLAG
  .addOption(resolveOption())
  .addOption(conflictOption())
  .action(async (options, command) => {
    const { PushCommand } = await import('./commands/pushCommand');
    const cmd = new PushCommand(true);
    await cmd.execute({ nonTty: options.nonTty, conflictFlags: rawConflictFlagsOf(command) });
  });

program
  .command('status')
  .description('Show secret drift between local, pinned, and remote')
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .action(async (options, command) => {
    const { StatusCommand } = await import('./commands/statusCommand');
    const cmd = new StatusCommand(false, true);
    await cmd.execute({ json: options.json });
  });

program
  .command('edit [name]')
  // COPY-FLAG — minimal-neutral; names the two modes.
  .description('Edit secrets interactively or replace one value from a connector or stdin')
  .option('--from <id>', 'connector or draft ID')
  .option('--create-connector <directory>', 'review an unpublished connector in this same Keep flow')
  .option('--plan <file>', 'execute a public connector flow plan')
  .option('--plan-events', 'emit public flow progress as JSON lines on stderr')
  .option('--plan-agent-fd <fd>', 'inherited duplex socket for public flow events and scoped suggestions')
  .option('--definition-version <number>', 'exact version from fetch or package')
  .option('--hash <sha256>', 'exact digest from fetch or package')
  .option('--map <field=VARIABLE>', 'map one definition field per variable in order', (v: string, prev: readonly string[] = []) => [...prev, v])
  .option('--email-domain <field>', 'require this mapped email input to use the selected domain, repeat per input', (v: string, prev: readonly string[] = []) => [...prev, v])
  .option('--alternative <id>', 'offer another compatible saved connector, repeat per candidate', (v: string, prev: readonly string[] = []) => [...prev, v])
  .option('--checkout <directory>', 'paired checkout, repeat for all selected projects', (v: string, prev: readonly string[] = []) => [...prev, v])
  .option('--no-push', 'piped value: write .env only; do not push to Capy')
  .option('--json', 'emit machine-readable JSON instead of the human UI (piped value)')
  .option('--non-tty', 'treat stdin as not a terminal; never prompt (agents/CI)')
  .option('--pr', 'open a pull request with the change to Capy\'s project file (answers the prompt)') // COPY-FLAG
  .option('--no-pr', 'do not open a pull request with the change to Capy\'s project file') // COPY-FLAG
  .option('--pr-base <branch>', 'base branch for the PR (answers the prompt)') // COPY-FLAG
  .addHelpText(
    'after',
    // COPY-FLAG
    '\n' +
      'With a name and a piped value, sets that one variable. The value is read from stdin only:\n' +
      '  <cmd> | capy-dev edit NAME --json\n' +
      'Agents may get the value from the provider\'s CLI or another command and pipe it straight in. A new variable takes: <cmd> | capy-dev add NAME --json\n',
  )
  .addOption(resolveOption())
  .addOption(conflictOption())
  .action(async (name, options, command) => {
    if (['from', 'plan', 'planEvents', 'planAgentFd', 'createConnector', 'definitionVersion', 'hash', 'map', 'emailDomain', 'alternative', 'checkout'].some(key => options[key] !== undefined)) {
      const { fromConnector } = await import('./commands/fromConnector');
      return fromConnector('edit', name ? [name] : [], command.optsWithGlobals());
    }
    const { EditCommand } = await import('./commands/editCommand');
    const { prFlagsFromCommand } = await import('./commands/keepLockPr');
    const cmd = new EditCommand(process.env.CAPY_API_URL, true);
    await cmd.execute({
      name,
      json: options.json,
      noPush: options.push === false,
      nonTty: options.nonTty,
      pr: prFlagsFromCommand(command, options.prBase),
      // The program-level `--dry-run`, wherever it was typed.
      dryRun: command.optsWithGlobals().dryRun === true,
    });
  });

const deploy = program
  .command('deploy [target]')
  .description('Set up secret delivery — token + docs (existing) or connector deploy')
  .option('--target <id>', 'adapter id; requires --yes (CI mode)')
  .option('--yes', 'skip all prompts (CI); any difference between the folder and Capy stops the deploy with exit 3') // COPY-FLAG
  .option('--dry-run', 'preflight + show plan, push nothing (connector mode)')
  .option('--edit', 're-enter the picker for an existing connector target')
  .option('--connect', 'force connector mode (skip the token+docs path)')
  .option('--platform <id>', 'skip platform picker (token+docs flow; e.g. github-actions, vercel)')
  .option('--mode <mode>', 'skip mode picker: "connector" or "token"')
  .option('--scope <scope>', 'gh-actions: "repo" or "env"')
  .option('--env-name <name>', 'gh-actions: env name when --scope env')
  // COPY-FLAG: the option descriptions of `deploy <target> --discover` are minimal and neutral.
  .option('--discover', 'dokploy/vercel: find the services that match Capy projects and print JSON (never prompts)')
  .option('--plan <file>', 'dokploy/vercel --discover: the plan file to check (see schemas.deploy_dokploy_plan and schemas.deploy_vercel_plan in `capy help --json`)')
  .option('--confirm <plan_id>', 'dokploy/vercel --discover: write the plan that --dry-run printed (one PR per repo)')
  .option('--base-url <url>', 'dokploy --discover: the Dokploy dashboard URL (else the org system variable _CONNECTOR_DOKPLOY_BASE_URL)')
  .addOption(resolveOption())
  .addOption(conflictOption())
  .action(async (target: string | undefined, options: any, cmd: any) => {
    const merged = cmd.optsWithGlobals ? cmd.optsWithGlobals() : options;

    // `capy-dev deploy dokploy --discover` (CAP-703): always JSON, never prompts.
    const { routeDeployDiscover } = await import('./commands/deployDiscover/route');
    const discoverCode = await routeDeployDiscover(target, options, (options.dryRun ?? merged.dryRun) === true, true, rawConflictFlagsOf(cmd));
    if (discoverCode !== undefined) process.exit(discoverCode);

    // CI/explicit connector path — go straight to the adapter flow (devMode).
    if (options.target || options.connect || target) {
      const { deployCommand } = await import('./commands/deployCommand');
      const code = await deployCommand(target, {
        target: options.target,
        yes: options.yes ?? merged.yes,
        dryRun: options.dryRun ?? merged.dryRun,
        edit: options.edit,
        devMode: true,
        conflictFlags: rawConflictFlagsOf(cmd),
      });
      process.exit(code);
    }

    // Default path: existing token+docs picker (auto-routes to connector mode
    // when the user picks a connector-enabled platform; that route is devMode).
    const { DeployCommand } = await import('./commands/deployTokenCommand');
    const c = new DeployCommand(process.env.CAPY_API_URL, true, {
      platform: options.platform,
      mode: options.mode,
      scope: options.scope,
      envName: options.envName,
      yes: !!options.yes,
      json: !!options.json,
      dryRun: (options.dryRun ?? merged.dryRun) === true,
      conflictFlags: rawConflictFlagsOf(cmd),
    });
    await c.execute();
  });

deploy
  .command('revoke <deployId>')
  .description('Revoke a deploy token')
  .option('--non-tty', 'treat stdin as not a terminal; differences from Capy stop the revoke with the conflict_id (agents/CI)') // COPY-FLAG
  .addOption(resolveOption())
  .addOption(conflictOption())
  .action(async (deployId: string, options: any, command: any) => {
    const { DeployRevokeCommand } = await import('./commands/deployTokenCommand');
    const cmd = new DeployRevokeCommand(process.env.CAPY_API_URL, true);
    await cmd.execute(deployId, { nonTty: options.nonTty, conflictFlags: rawConflictFlagsOf(command) });
  });

deploy
  .command('list')
  .description('List deploy tokens for this project')
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .action(async (options, command) => {
    const { DeployListCommand } = await import('./commands/deployTokenCommand');
    const cmd = new DeployListCommand(process.env.CAPY_API_URL, true);
    await cmd.execute({ json: options.json });
  });

// `targets` / `targets-remove` exist on the production binary and were missing
// here, so `capy-dev deploy targets` resolved `targets` as a TARGET NAME and
// failed with `No target named "targets"`. Dev is meant to be the same CLI
// against the dev backend; a subcommand present on one and not the other is
// drift, and it surfaced as an MCP tool that works in production and breaks in
// the only configuration anyone tests in.
deploy
  .command('targets')
  .description('List configured connector targets (connector mode)')
  .action(async (_options, command) => {
    const { deployList } = await import('./commands/deployCommand');
    process.exit(await deployList(process.cwd()));
  });

deploy
  .command('targets-remove <name>')
  .description('Remove a configured connector target')
  .option('--non-tty', 'treat stdin as not a terminal; differences from Capy stop the removal with the conflict_id (agents/CI)') // COPY-FLAG
  .addOption(resolveOption())
  .addOption(conflictOption())
  .action(async (name: string, options: any, command) => {
    const { deployRemove } = await import('./commands/deployCommand');
    process.exit(
      await deployRemove(name, process.cwd(), { devMode: true, nonTty: options.nonTty, conflictFlags: rawConflictFlagsOf(command) }),
    );
  });

program
  .command('invite <email>')
  .option('--org <id|name>', 'the organization, when your account has several and the folder is not set up with Capy') // COPY-FLAG
  .description('Invite a teammate to your organization')
  .option('--role <role>', 'invitee role: member | project-admin | admin')
  .option('--project <id|name>', 'grant project access (repeatable, comma-ok)', collectProjects, [])
  .option('--ttl <duration>', 'invite lifetime, max 12h, e.g. 30m, 2h, 12h (or seconds)')
  .option('--expires <iso>', 'absolute expiry (ISO date); overrides --ttl')
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .option('--non-tty', 'never prompt; resolve from flags or fail fast (agents/CI)')
  .action(async (email, options, command) => {
    const { InviteCommand } = await import('./commands/inviteCommand');
    const cmd = new InviteCommand(process.env.CAPY_API_URL, true);
    await cmd.execute(email, {
      role: options.role,
      projects: options.project,
      ttl: options.ttl,
      expires: options.expires,
      json: options.json,
      nonTty: options.nonTty,
    });
  });

program
  .command('redeem <code>')
  .description('Redeem an invite code to join an organization')
  .action(async (code) => {
    const { RedeemCommand } = await import('./commands/redeemCommand');
    const cmd = new RedeemCommand(process.env.CAPY_API_URL, true);
    await cmd.execute(code);
  });

program
  .command('transport')
  .description('Move your local key to another device via Keep (prints a QR code + link)')
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .action(async (options) => {
    const { TransportCommand } = await import('./commands/transportCommand');
    const cmd = new TransportCommand(process.env.CAPY_API_URL, true);
    await cmd.execute({ json: options.json === true });
  });

program
  .command('pair')
  .description('Receive this project\'s keys from Keep and sign in, once per machine. Nothing is installed until the one-time code Keep shows the approver is entered here. Signing in alone sends no keys: commands sign in by themselves, or run capy --remote') // COPY-FLAG
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .option('--force', 'receive the keys again when this machine already has them, and overwrite a different local key already on this machine')
  .option('--wait', 'agent mode: wait for the pending pairing to be approved (returns only when something changes, up to 9 minutes: exits 3 with PAIR_CODE_REQUIRED once approved, PAIR_LINK_RENEWED with a new link when the old one expired, PAIR_STILL_WAITING at the 9-minute cap, or PAIR_EXPIRED with a question to start again once 5 links expired unapproved; give it a tool timeout of at least 10 minutes; when it returns a link, show it and end your turn)') // COPY-FLAG
  .option('--cancel', 'agent mode: drop the pending pairing') // COPY-FLAG
  .option('--code <code>', 'agent mode, with --wait: the one-time code Keep shows the person who approved; ask them for it') // COPY-FLAG
  .option('--signup', 'a new project: the approver creates the organization in Keep and this machine gets its first keys') // COPY-FLAG
  .option('--org <id>', 'prefer this organization when your account has several and the folder does not say (it is not set up with Capy); the organization you approve in Keep decides') // COPY-FLAG
  .option('--title <text>', 'short summary of why you are pairing, shown as the Keep pairing heading (max 120 chars)') // COPY-FLAG
  .option('--description <text>', 'what you will do once paired, shown under it on the Keep pairing page (max 600 chars)') // COPY-FLAG
  .addHelpText('after', '\nIn a terminal, after you approve in Keep: Enter the code shown in Keep.\nAgents: run `capy pair --title "<what you are doing and why>" --description "<what you will do once approved>" --json`, in your own words (Keep shows them on the unlock request), without asking anything first, write the url as a clickable link, with the code, fingerprint and expires_at, as plain text (the QR is only an addition), and end your turn. When the human replies with the code Keep shows, run `capy pair --wait --code <code>`; otherwise run `capy pair --wait` and show any link it returns (PAIR_LINK_RENEWED or PAIR_STILL_WAITING) the same way and end your turn again. Never fill in the code yourself.\n') // COPY-FLAG
  .action(async (options, command) => {
    const { pairEntry } = await import('./commands/pairEntry');
    // Read from the merged view: the program's `-f/--force` takes that flag before this command sees it.
    const merged = command.optsWithGlobals();
    await pairEntry({ json: options.json === true, force: merged.force === true, wait: options.wait === true, cancel: options.cancel === true, code: options.code, signup: options.signup === true, org: options.org, title: options.title, description: options.description, apiUrl: process.env.CAPY_API_URL, devMode: true });
  });


program
  .command('setup')
  .description('Set this folder up with Capy in one command, for agents: pair, choose the organization, project and branch, write the agent instructions, and list the services and deployment targets found. Always answers in JSON; run it again after every stop until it says "setup": "complete"') // COPY-FLAG
  .option('--code <code>', 'the one-time code Keep shows the person who approved the pairing; ask them for it') // COPY-FLAG
  .option('--title <text>', 'your short summary of what you are setting up and why, shown to the human on Keep\'s unlock request (max 120 chars); needed when setup starts a pairing') // COPY-FLAG
  .option('--description <text>', 'what you will do once the request is approved, shown under the title (max 600 chars)') // COPY-FLAG
  .option('--org <id|name>', 'the organization to set this folder up in (asked when you belong to more than one)') // COPY-FLAG
  .option('--project <id|name>', 'link this folder to an existing project in the organization, or "new" to create one') // COPY-FLAG
  .option('--name <name>', 'the name of a new project') // COPY-FLAG
  .option('--branch <name>', 'the first branch of a new project (offered by default: development), or the branch of an existing project to use') // COPY-FLAG
  .option('--protected [yes|no]', 'whether the first branch is protected (invite-only)')
  .option('--no-protected', 'Create it open to the project')
  .option('--share-setup [yes|no]', 'whether Capy\'s setup is also committed to Git so every copy of the code points to the same Capy project (asked in a git repository); Capy syncs it either way') // COPY-FLAG
  .option('--no-share-setup', SETUP_COPY.share.folderOnly.label) // COPY-FLAG
  .option('--pr [yes|no]', 'whether a shared setup opens a pull request with Capy\'s setup (default yes; in agent mode, no leaves the pull request out of the git action)') // COPY-FLAG
  .option('--no-pr', SETUP_COPY.github.noPr.label) // COPY-FLAG
  .option('--encrypt-env [yes|no]', 'whether a new project encrypts this folder\'s .env and pushes its secrets (asked when the .env has any); no creates nothing') // COPY-FLAG
  .option('--no-encrypt-env', 'Create nothing and leave the .env as it is') // COPY-FLAG
  .option('--choice <existing|new|import|skip>', 'what Capy sets up here: existing (import this folder\'s .env into a new project), new (a new project, no .env), import (link this folder to an existing project) or skip (create nothing). Answering it is the yes to encrypting the .env') // COPY-FLAG
  .option('--discover [yes|no]', 'whether setup discovers the application services this folder uses (default yes)') // COPY-FLAG
  .option('--no-discover', 'Do not discover application services') // COPY-FLAG
  .option('--deployments [yes|no]', 'whether setup looks for deployment targets to manage secrets deployments to (default yes)') // COPY-FLAG
  .option('--no-deployments', 'Do not look for deployment targets') // COPY-FLAG
  .option('--run-scripts [yes|no]', SETUP_COPY.runScriptsFlag) // COPY-FLAG
  .option('--no-run-scripts', SETUP_COPY.runScriptsNoFlag) // COPY-FLAG
  .option('--conversation', 'ask the folder questions in a Keep conversation instead of in chat: setup opens one and returns its link') // COPY-FLAG
  .option('--wait', 'wait once on the open Keep conversation, for the length of --wait-seconds, then exit; run it again whenever it exits 3') // COPY-FLAG
  .option('--flow <id>', 'the conversation to wait on (needed only when more than one is open for this folder)') // COPY-FLAG
  .option('--wait-seconds <n>', 'how long one --wait waits, in seconds (default 280, at most 300)') // COPY-FLAG
  .option('--note <text>', 'with --wait: a plain-text note for the human, shown in Keep in its own box; "-" reads it from stdin (at most 2,000 characters, no links)') // COPY-FLAG
  .option('--cancel', 'with --wait: end the open Keep conversation') // COPY-FLAG
  .option('--json', 'accepted for symmetry: setup always answers in JSON') // COPY-FLAG
  .addHelpText('after', '\nAgents: run `capy setup --title "<what you are setting up and why>" --description "<what you will do once approved>" --json`, in your own words: when setup starts a pairing, Keep shows them to the human on the unlock request (without them it refuses with SETUP_INTENT_REQUIRED). On exit 3, show the human the elicitation and ask its questions, then run the command in its `answer`. Never answer for the human. The result with "setup": "complete" names the organization, project and branch. When the Set up step looks for services or deployments it carries `discover` (CAP-971): discovery is yours, so follow `discover.instructions`, and the summary comes from `discover.command`: `summary` (CAP-952: Detected services and Detected Deployment Targets), `summary_display` (markdown) and `ignored`. Without `discover`, setup carries `summary` and `summary_display` itself. Write `summary_display` in your reply as given. The summary is for showing only: never read it back, parse it or decide anything from it; branch only on structured fields such as `code`, `state` and `unanswered`. Names and file paths only, never values. The .env now holds ciphertext, so the result also carries `run` (CAP-960): tell the human its `message` and `command`, the way to start the app with the decrypted .env; `scripts` lists the package.json scripts Capy changed to start with `capy run --`. Discovery against a provider needs a token that an owner or admin saves with `capy system set`.\n') // COPY-FLAG
  .action(async (options, command) => {
    const { setupCommand } = await import('./commands/setupCommand');
    const merged = command.optsWithGlobals();
    // `--folder` is the program's own option, so it is read from the merged options.
    const { org, project, name, branch, protectedAnswer, shareAnswer, encryptAnswer, folder, choice, discoverAnswer, deploymentsAnswer, prAnswer, runScriptsAnswer } = setupOptionsFrom({ ...options, folder: merged.folder });
    await setupCommand({
      code: options.code,
      intent: { title: options.title, description: options.description },
      answers: { org, project, name, branch, protectedAnswer, shareAnswer, encryptAnswer, folder, choice, discoverAnswer, deploymentsAnswer, prAnswer, runScriptsAnswer },
      envPath: merged.envPath,
      dryRun: merged.dryRun === true,
      ...(await conversationFlagsFrom(options)),
      devMode: true,
      apiUrl: process.env.CAPY_API_URL,
    });
  });

import { registerFlowCommands } from './commands/continuousFlow';
registerFlowCommands(program);

import { registerFactory } from './commands/connectorFactoryCommand';
registerFactory(program.command('connector').description('Run capy connector guide --json to choose or create a connector for Add or Edit'));

program
  .command('kb [ref]')
  .description('Read service or deployment guides from Brain')
  .option('--json', 'include structured status and the Brain revision')
  .action(async (ref: string | undefined, options: Readonly<{ json?: boolean }>) => {
    const { kbCommand } = await import('./commands/kbCommand');
    process.exit(await kbCommand(ref ?? '', options.json === true, true));
  });

program
  .command('summary')
  .description('Show what this folder has hooked up: its detected services and its deployments') // COPY-FLAG
  .option('--json', 'emit machine-readable JSON instead of the table: `summary` and `summary_display`') // COPY-FLAG
  .option('--findings <file|->', 'your discovery of this folder as JSON (a file, `-` for stdin, or the JSON itself), kept in `.capy/discovery.json`: see `discover.instructions`') // COPY-FLAG
  .addHelpText('after', '\nAgents: `capy summary --json` returns `summary` and `summary_display`. Without `--findings` it carries `discover`, the same discovery step `capy setup` hands you (CAP-971): follow `discover.instructions`. Until findings are kept (`.capy/discovery.json`, Git-ignored), it carries only `discover`. Write `summary_display` in your reply as given. The summary is for showing only: never read it back, parse it or decide anything from it. Names only, never values.\n') // COPY-FLAG
  .action(async (options, command) => {
    const { summaryCommand } = await import('./commands/summaryCommand');
    const merged = command.optsWithGlobals();
    await summaryCommand({ json: options.json === true, envPath: merged.envPath, devMode: true, ...(typeof options.findings === 'string' ? { findings: options.findings } : {}) });
  });

program
  .command('kick <email>')
  .option('--org <id|name>', 'the organization, when your account has several and the folder is not set up with Capy') // COPY-FLAG
  .description('Remove a teammate from this organization')
  .option('--yes', 'the human\'s yes to the confirmation. An agent never adds it on its own: run without it to get the question to ask the human') // COPY-FLAG
  .option('--non-tty', 'same as --json: never ask, and answer in JSON (agents/CI)') // COPY-FLAG
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .action(async (email, _options, command) => {
    const { KickCommand } = await import('./commands/kickCommand');
    const { lifecycleOptsFrom } = await import('./commands/projectLifecycleCommand');
    const { yes, nonTty, json } = lifecycleOptsFrom(command);
    const cmd = new KickCommand(process.env.CAPY_API_URL, true);
    await cmd.execute(email, { yes, nonTty, json });
  });

const systemCmd = program
  .command('system')
  .description('Manage this org\'s system store (connector credentials, CAP-664)');

systemCmd
  .command('set <name>')
  .description('Set a connector credential (hidden prompt; owners/admins only)')
  .option('--org <id>', 'org id, if you belong to more than one')
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .action(async (name: string, options: any) => {
    const { systemSetCommand } = await import('./commands/systemCommand');
    await systemSetCommand(name, { org: options.org, json: options.json, apiUrl: process.env.CAPY_API_URL, devMode: true });
  });

systemCmd
  .command('list')
  .description('List connector credential names (never values; owners/admins only)')
  .option('--org <id>', 'org id, if you belong to more than one')
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .action(async (options: any) => {
    const { systemListCommand } = await import('./commands/systemCommand');
    await systemListCommand({ org: options.org, json: options.json, apiUrl: process.env.CAPY_API_URL, devMode: true });
  });

systemCmd
  .command('rm <name>')
  .description('Remove a connector credential (asks for confirmation; owners/admins only)')
  .option('--org <id>', 'org id, if you belong to more than one')
  .option('--yes', 'the human\'s yes to the confirmation. An agent never adds it on its own: run without it to get the question to ask the human') // COPY-FLAG
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .action(async (name: string, options: any) => {
    const { systemRmCommand } = await import('./commands/systemCommand');
    await systemRmCommand(name, { org: options.org, json: options.json, yes: options.yes, apiUrl: process.env.CAPY_API_URL, devMode: true });
  });

program
  .command('help')
  .argument('[command...]', 'the command to show, for example `add` or `secrets set`; every command when left out') // COPY-FLAG
  .description('Show help information')
  .option('--json', 'emit a machine-readable command reference instead of human help')
  .action(async (words: string[], options) => {
    const { helpCommand } = await import('./commands/helpCommand');
    helpCommand(program, words, { json: options.json, devMode: true });
  });

program
  .command('agents')
  .description('Tell AI coding agents in this repo how to use Capy (writes AGENTS.md / CLAUDE.md)')
  .option('--print', 'print the block to stdout without writing anything')
  .option('--remove', 'remove the block from AGENTS.md / CLAUDE.md')
  .option('-y, --yes', 'the human\'s yes to the confirmation. An agent never adds it on its own: run without it to get the question to ask the human') // COPY-FLAG
  .option('--non-tty', 'never prompt; resolve from flags or fail fast (agents/CI)')
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .addHelpText(
    'after',
    // COPY-FLAG — minimal-neutral; names what the block contains
    // structurally rather than any approved marketing wording.
    '\n' +
      'The block tells an AI coding agent to run `capy help <command> --json` and branch on error codes, never on message text.\n' +
      '\n' +
      'Examples:\n' +
      '  capy agents --print\n' +
      '  capy agents --yes\n' +
      '  capy agents --remove --yes\n' +
      '  capy agents --json --yes\n' +
      '  capy agents --dry-run\n' +
      '  capy agents --remove --dry-run --json',
  )
  .action(async (options, command) => {
    const { agentsCommand } = await import('./commands/agentsCommand');
    // `--dry-run` is declared once on the root program; read it from the
    // merged globals so `capy agents --dry-run` and `capy --dry-run agents` both work.
    await agentsCommand({
      print: options.print,
      remove: options.remove,
      json: options.json,
      yes: options.yes,
      nonTty: options.nonTty,
      dryRun: command.optsWithGlobals().dryRun === true,
      devMode: true,
    });
  });

program
  .command('auth-decrypt')
  .description('Decrypt .env file back to plaintext using auth (dev only)')
  .option('--env-path <path>', 'specify custom .env file location')
  .action(async (options) => {
    const { FileManager } = await import('./files/fileManager');
    const { ProjectManager } = await import('./core/projectManager');
    const { resolveProjectKey } = await import('./crypto/keyResolver');
    const { AuthService } = await import('./auth/authService');
    const { ServiceClient } = await import('./service/serviceClient');

    const fm = new FileManager();
    const pm = new ProjectManager();
    const keep = pm.readKeepFile();

    if (!keep) {
      console.error(PROJECT_FILE_COPY.notSetUp(B('capy-dev')));
      process.exit(1);
    }

    // Authenticate and resolve key (requires server co-decrypt for KMS unwrap)
    const resolveKey = async (): Promise<string | null> => {
    try {
      const syncState = pm.readSyncState();
      const authService = new AuthService(undefined, true, syncState?.user_id);
      const serviceClient = new ServiceClient(undefined, true);
      serviceClient.setTokenProvider((rejected, refusal) => authService.getValidToken(rejected, refusal));
      const authResult = await authService.authenticateSilent(keep.org_id);
      if (!authResult.success) {
        throw new Error(`${authResult.error || 'Not authenticated'} — run ${B('capy-dev')} first`);
      }

      const keyOps = {
        coDecrypt: (oid: string, ct: string) => serviceClient.coDecrypt(oid, ct).then(r => r.plaintext),
        wrapOuterLayer: (oid: string, pt: string) => serviceClient.wrapOuterLayer(oid, pt).then(r => r.ciphertext),
      };
      return await resolveProjectKey(keep.org_id, keep.project_id, authResult.user_id!, keyOps);
    } catch {
      return null;
    }
    };
    const encryptionKey = await resolveKey();
    if (encryptionKey === null) {
      console.error(`Cannot decrypt — server co-sign required. Run ${B('capy-dev')} first to sync.`);
      process.exit(1);
    }

    const envPath = options.envPath || '.env';

    try {
      const decrypted = fm.readEncryptedEnvFile(encryptionKey, envPath);

      if (Object.keys(decrypted).length === 0) {
        console.log('No variables found in .env');
        process.exit(0);
      }

      const { dotenvEscape } = await import('./commands/exportCommand');
      const { upsertEnvText } = await import('./files/envUpsert');
      // Escape so multi-line secrets survive being re-read by dotenv. Values are
      // upserted in place so the file's comments, dividers and order survive.
      const entries = Object.entries(decrypted).map(([key, value]) => [key, dotenvEscape(value as string)] as const);
      const content = upsertEnvText(readFileSync(envPath, 'utf-8'), {}, entries);

      writeFileSync(envPath, content, 'utf-8');
      console.log(`Decrypted ${Object.keys(decrypted).length} variable(s) in ${envPath}`);
    } catch (error: any) {
      const { displayErrorAndExit } = await import('./ui/errorScreen');
      await displayErrorAndExit(error, {
        projectName: keep.project_name,
        projectId: keep.project_id,
      });
    }
  });

program
  .command('logout')
  .description('End the current session')
  .action(async () => {
    const { getGlobalCapyDir } = await import('./config/globalConfig');

    const capyDir = join(process.cwd(), '.capy');
    const sessionFiles = ['token'];

    let cleared = false;
    for (const file of sessionFiles) {
      const filePath = join(capyDir, file);
      if (existsSync(filePath)) {
        unlinkSync(filePath);
        cleared = true;
      }
    }

    // Drop user_id from .capy/sync-state — see logout in src/index.ts for the
    // full reasoning. Short version: prevents the next `capy` from pinning
    // the previous user's session on shared eval machines.
    try {
      const { ProjectManager } = await import('./core/projectManager');
      if (new ProjectManager().clearSyncStateUserId()) cleared = true;
    } catch {
      // best-effort
    }

    // Clear global auth session and project key caches
    const globalCapyDir = getGlobalCapyDir();
    const authSession = join(globalCapyDir, 'auth', 'session.json');
    if (existsSync(authSession)) {
      unlinkSync(authSession);
      cleared = true;
    }

    // Clear per-user session files
    const sessionsDir = join(globalCapyDir, 'auth', 'sessions');
    if (existsSync(sessionsDir)) {
      rmSync(sessionsDir, { recursive: true, force: true });
      cleared = true;
    }

    // Clear project key caches (master keys survive logout — they require the seed phrase)
    const orgsDir = join(globalCapyDir, 'orgs');
    if (existsSync(orgsDir)) {
      for (const orgId of readdirSync(orgsDir)) {
        const projectsDir = join(orgsDir, orgId, 'projects');
        if (existsSync(projectsDir)) {
          rmSync(projectsDir, { recursive: true, force: true });
          cleared = true;
        }
      }
    }

    // Force the next OAuth round-trip to re-prompt instead of reusing the
    // AuthKit SSO cookie — see logout in src/index.ts for full reasoning.
    try {
      const { setForceLoginMarker } = await import('./config/globalConfig');
      setForceLoginMarker();
    } catch {
      // best-effort
    }

    if (cleared) {
      console.log('Logged out. Session cleared.');
    } else {
      console.log('No active session.');
    }
  });

const orgCmd = program
  .command('org')
  .description('Switch organization')
  .option('--non-tty', 'treat stdin as not a terminal; differences from Capy stop the switch with the conflict_id (agents/CI)') // COPY-FLAG
  .addOption(resolveOption())
  .addOption(conflictOption())
  .action(async (options, command) => {
    const { OrgCommand } = await import('./commands/orgCommand');
    const cmd = new OrgCommand(process.env.CAPY_API_URL, true);
    await cmd.execute({ nonTty: options.nonTty === true, conflictFlags: rawConflictFlagsOf(command) });
  });

const projectCmd = program
  .command('project')
  .description('Create, delete or restore a project in the active organization'); // COPY-FLAG

projectCmd
  .command('create [name]')
  .option('--org <id|name>', 'the organization, when your account has several and the folder is not set up with Capy') // COPY-FLAG
  .description('Create a project and its first branch in the active organization (owners and admins only; does not link this folder)') // COPY-FLAG
  .option('--branch <name>', 'the first branch; a Capy branch works like a git branch (offered by default: development)') // COPY-FLAG
  .option('--protected <yes|no>', 'whether the first branch is protected (invite-only)') // COPY-FLAG
  .option('--non-tty', 'same as --json: never ask, and answer in JSON (agents/CI)') // COPY-FLAG
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .action(async (name: string | undefined, _options: any, command: any) => {
    const { createProjectCommand, createProjectOptsFrom } = await import('./commands/projectCreateCommand');
    // Read from the merged view: the program's `--dry-run` takes that flag before this command sees it.
    await createProjectCommand(name, { ...createProjectOptsFrom(command), apiUrl: process.env.CAPY_API_URL, devMode: true });
  });

projectCmd
  .command('delete <name-or-id>')
  .option('--org <id|name>', 'the organization, when your account has several and the folder is not set up with Capy') // COPY-FLAG
  .description('Delete a project (owners and admins only; hidden, not destroyed; an owner or admin can restore it)') // COPY-FLAG
  .option('--force', 'delete even if the project has live deploy tokens (those deploys stop on their next restart)') // COPY-FLAG
  .option('--yes', 'the human\'s yes to the confirmation. An agent never adds it on its own: run without it to get the question to ask the human') // COPY-FLAG
  .option('--non-tty', 'same as --json: never ask, and answer in JSON (agents/CI)') // COPY-FLAG
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .action(async (ref: string, _options: any, command: any) => {
    const { deleteProjectCommand, lifecycleOptsFrom } = await import('./commands/projectLifecycleCommand');
    // Read from the merged view: the program's `-f/--force` takes that flag before this command sees it.
    await deleteProjectCommand(ref, { ...lifecycleOptsFrom(command), apiUrl: process.env.CAPY_API_URL, devMode: true });
  });

projectCmd
  .command('restore <name-or-id>')
  .option('--org <id|name>', 'the organization, when your account has several and the folder is not set up with Capy') // COPY-FLAG
  .description('Restore a deleted project (owners and admins only)') // COPY-FLAG
  .option('--yes', 'the human\'s yes to the confirmation. An agent never adds it on its own: run without it to get the question to ask the human') // COPY-FLAG
  .option('--non-tty', 'same as --json: never ask, and answer in JSON (agents/CI)') // COPY-FLAG
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .action(async (ref: string, _options: any, command: any) => {
    const { restoreProjectCommand, lifecycleOptsFrom } = await import('./commands/projectLifecycleCommand');
    const { yes, nonTty, json, dryRun } = lifecycleOptsFrom(command);
    await restoreProjectCommand(ref, { yes, nonTty, json, dryRun, apiUrl: process.env.CAPY_API_URL, devMode: true });
  });

program
  .command('info')
  .description('Show current session info')
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .action(async (options) => {
    const { InfoCommand } = await import('./commands/infoCommand');
    const cmd = new InfoCommand(process.env.CAPY_API_URL, true);
    await cmd.execute({ json: options.json });
  });

program
  .command('list')
  .description('List variable names + connector metadata for the active branch (no values)')
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .action(async (options) => {
    const { ListCommand } = await import('./commands/listCommand');
    const cmd = new ListCommand(true);
    await cmd.execute({ json: options.json });
  });

program
  .command('users')
  .option('--org <id|name>', 'the organization, when your account has several and the folder is not set up with Capy') // COPY-FLAG
  .description('List organization users and their project access')
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .action(async (options) => {
    const { UsersCommand } = await import('./commands/usersCommand');
    const cmd = new UsersCommand(process.env.CAPY_API_URL, true);
    await cmd.execute({ json: options.json });
  });

const projectsCmd = program
  .command('projects')
  .option('--org <id|name>', 'the organization, when your account has several and the folder is not set up with Capy') // COPY-FLAG
  .description('List projects in the active organization and their branches')
  .option('--deleted', 'also list deleted projects, marked as deleted, with the date (owners and admins only)') // COPY-FLAG
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .action(async (options, command) => {
    const { ProjectsCommand } = await import('./commands/projectsCommand');
    const cmd = new ProjectsCommand(process.env.CAPY_API_URL, true);
    await cmd.execute({ json: options.json, deleted: options.deleted === true, dryRun: command.optsWithGlobals().dryRun === true });
  });

projectsCmd
  .command('rename [new-name]')
  .option('--org <id|name>', 'the organization, when your account has several and the folder is not set up with Capy') // COPY-FLAG
  .description("Rename a project: this folder's project, or the one --project-id names (owners and admins only)") // COPY-FLAG
  .option('--project-id <id>', 'rename the project with this id instead of the one this folder belongs to') // COPY-FLAG
  .option('--non-tty', 'same as --json: never ask, and answer in JSON (agents/CI)') // COPY-FLAG
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .action(async (name: string | undefined, _options: any, command: any) => {
    const { renameProjectCommand, renameProjectOptsFrom } = await import('./commands/projectRenameCommand');
    // Read from the merged view: the parent `projects` takes `--json`, and the program takes `--dry-run`.
    await renameProjectCommand(name, { ...renameProjectOptsFrom(command), apiUrl: process.env.CAPY_API_URL, devMode: true });
  });

const secretsCmd = program
  .command('secrets')
  .option('--org <id|name>', 'the organization, when your account has several and the folder is not set up with Capy') // COPY-FLAG
  .description('List every secret name across the active organization, grouped by value (read-only, never shows a value)')
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .option('--project <name>', 'only rows with a location in this project')
  .option('--project-id <id>', 'only rows with a location in the project with this id') // COPY-FLAG
  .option('--branch <name>', 'only rows with a location on this branch')
  .option('--name <NAME>', 'only rows with exactly this secret name') // COPY-FLAG
  .action(async (options, command) => {
    const { SecretsCommand } = await import('./commands/secretsCommand');
    const cmd = new SecretsCommand(process.env.CAPY_API_URL, true);
    await cmd.execute({ json: options.json, project: options.project, projectId: options.projectId, branch: options.branch, name: options.name, dryRun: command.optsWithGlobals().dryRun === true });
  });

secretsCmd
  .command('set <name>')
  .option('--org <id|name>', 'the organization, when your account has several and the folder is not set up with Capy') // COPY-FLAG
  // COPY-FLAG: minimal-neutral. Agent mode: never prompts; the value is read from stdin only.
  .description('Set one secret to a new value (read from stdin) in several locations and open a pull request in each. Never prompts.')
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  // COPY-FLAG: the option descriptions of `secrets set` are minimal and neutral.
  .option('--row <row_id>', 'change this row of that name (repeatable; ids from `capy secrets --name NAME --json`)', collectRepeatable, [])
  .option('--all-rows', 'change every row of that name')
  .option('--exclude <project:branch>', 'leave this location out (repeatable)', collectRepeatable, [])
  .addOption(new Option('--no-pr-for <owner/name>', 'do not open a PR in this repo (repeatable)').argParser(collectRepeatable).default([]))
  .option('--no-pr', 'do not open any PR')
  .option('--pr-repo <project_id=owner/name[/folder]>', 'the repo a project\'s PR goes to, when the project is linked to more than one (repeatable)', collectRepeatable, [])
  .option('--confirm <plan_id>', 'run the plan that --dry-run printed (required for a real run)')
  .addHelpText(
    'after',
    // COPY-FLAG
    '\n' +
      'Agents: look the rows up, show the human a table, let the human pick the row(s), dry run, get approval, then run with --confirm. Never pick a row yourself.\n' +
      '  capy secrets --name NAME --json\n' +
      '  <cmd> | capy secrets set NAME --row <row_id> --dry-run --json\n' +
      '  <cmd> | capy secrets set NAME --row <row_id> --confirm <plan_id> --json\n',
  )
  .addOption(resolveOption())
  .addOption(conflictOption())
  .action(async (name: string, options: any, command: any) => {
    // `--json` is also a `capy secrets` option, which Commander lets the parent claim;
    // `--dry-run` is the program-level flag. Read both from the merged options.
    const merged = command.optsWithGlobals();
    const { secretsSetCommand } = await import('./commands/secretsSetCommand');
    const code = await secretsSetCommand(
      name,
      {
        json: merged.json === true,
        dryRun: merged.dryRun === true,
        confirm: options.confirm,
        row: options.row,
        allRows: options.allRows === true,
        exclude: options.exclude,
        noPrFor: options.prFor,
        noPr: options.pr === false,
        prRepo: options.prRepo,
        conflictFlags: rawConflictFlagsOf(command),
      },
      true,
    );
    process.exit(code);
  });

secretsCmd
  .command('deploy <names...>')
  .option('--org <id|name>', 'the organization, when your account has several and the folder is not set up with Capy') // COPY-FLAG
  // COPY-FLAG: minimal-neutral. Agent mode: never prompts; takes no value.
  .description('Deploy the Dokploy targets of one or more secrets with no project folder, and open one pull request per target. Never prompts.')
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  // COPY-FLAG: the option descriptions of `secrets deploy` are minimal and neutral.
  .option('--row <row_id>', 'deploy this row of a name (repeatable; ids from `capy secrets --name NAME --json`)', collectRepeatable, [])
  .option('--all-rows', 'deploy every row of those names')
  .option('--exclude <project:branch>', 'leave this location out (repeatable)', collectRepeatable, [])
  .option('--pr-repo <project_id=owner/name[/folder]>', 'the repo a project is deployed from and its PR goes to, when the project is linked to more than one (repeatable)', collectRepeatable, [])
  .option('--confirm <plan_id>', 'run the plan that --dry-run printed (required for a real run)')
  .addHelpText(
    'after',
    // COPY-FLAG
    '\n' +
      'Agents: look the rows up, show the human a table, let the human pick the row(s), dry run, get approval, then run with --confirm. Never pick a row yourself.\n' +
      '  capy secrets --name NAME --json\n' +
      '  capy secrets deploy NAME --row <row_id> --dry-run --json\n' +
      '  capy secrets deploy NAME --row <row_id> --confirm <plan_id> --json\n',
  )
  .addOption(resolveOption())
  .addOption(conflictOption())
  .action(async (names: string[], options: any, command: any) => {
    // `--json` is also a `capy secrets` option, which Commander lets the parent claim;
    // `--dry-run` is the program-level flag. Read both from the merged options.
    const merged = command.optsWithGlobals();
    const { secretsDeployCommand } = await import('./commands/secretsDeployCommand');
    const code = await secretsDeployCommand(
      names,
      {
        json: merged.json === true,
        dryRun: merged.dryRun === true,
        confirm: options.confirm,
        row: options.row,
        allRows: options.allRows === true,
        exclude: options.exclude,
        prRepo: options.prRepo,
        conflictFlags: rawConflictFlagsOf(command),
      },
      true,
    );
    process.exit(code);
  });

program
  .command('grant-branch <email> <project> <branch>')
  .option('--org <id|name>', 'the organization, when your account has several and the folder is not set up with Capy') // COPY-FLAG
  .description('Grant a user wildcard access to a protected branch')
  .action(async (email: string, project: string, branch: string) => {
    const { UsersCommand } = await import('./commands/usersCommand');
    const cmd = new UsersCommand(process.env.CAPY_API_URL, true);
    await cmd.grantBranch(email, project, branch);
  });

program
  .command('revoke-branch <email> <project> <branch>')
  .option('--org <id|name>', 'the organization, when your account has several and the folder is not set up with Capy') // COPY-FLAG
  .description("Revoke a user's wildcard access to a protected branch")
  .action(async (email: string, project: string, branch: string) => {
    const { UsersCommand } = await import('./commands/usersCommand');
    const cmd = new UsersCommand(process.env.CAPY_API_URL, true);
    await cmd.revokeBranch(email, project, branch);
  });

program
  .command('byoc [url]')
  .description('Connect to a self-hosted Capy (BYOC) instance')
  .action(async (url: string | undefined, _options: unknown, command: any) => {
    const { byocCommand } = await import('./commands/byocCommand');
    process.exit(await byocCommand(url));
  });

program
  .command('use <profile>')
  .description('Switch to a different profile')
  .action(async (name: string) => {
    const { useCommand } = await import('./commands/profileCommand');
    process.exit(await useCommand(name));
  });

const profileCmd = program
  .command('profile')
  .description('Manage CLI profiles (cloud, BYOC, etc.)');

profileCmd
  .command('list')
  .description('List configured profiles')
  .action(async () => {
    const { profileListCommand } = await import('./commands/profileCommand');
    process.exit(await profileListCommand());
  });

profileCmd
  .command('show [name]')
  .description('Show profile details (defaults to active)')
  .action(async (name?: string) => {
    const { profileShowCommand } = await import('./commands/profileCommand');
    process.exit(await profileShowCommand(name));
  });

profileCmd
  .command('remove <name>')
  .description('Delete a profile')
  .action(async (name: string) => {
    const { profileRemoveCommand } = await import('./commands/profileCommand');
    process.exit(await profileRemoveCommand(name));
  });

program
  .command('cleanup')
  .description('Remove Capy git hooks from this repository')
  .action(async () => {

    let gitDir: string;
    try {
      gitDir = execSync('git rev-parse --git-dir', { stdio: 'pipe', encoding: 'utf-8' }).trim();
    } catch {
      console.log('Not a git repository.');
      return;
    }

    const hooksDir = `${gitDir}/hooks`;
    const hookNames = ['post-checkout', 'post-merge', 'pre-push'];
    let removed = false;

    for (const hookName of hookNames) {
      const hookPath = `${hooksDir}/${hookName}`;
      if (!existsSync(hookPath)) continue;

      const content = readFileSync(hookPath, 'utf-8');
      if (!content.includes(SYNC_HOOK_MARKER)) continue;

      const updated = withoutSyncHookBlock(content).trim();

      if (!updated || /^#!.*sh$/.test(updated)) {
        unlinkSync(hookPath);
      } else {
        writeFileSync(hookPath, updated + '\n', 'utf-8');
        chmodSync(hookPath, 0o755);
      }
      removed = true;
      console.log(`Removed ${B('Capy')} hook from ${hookName}`);
    }

    if (removed) {
      console.log(`${B('Capy')} git hooks removed.`);
    } else {
      console.log(`No ${B('Capy')} hooks found.`);
    }
  });

program
  .command('decrypt')
  .description('Decrypt secrets offline using seed phrase (owner only)')
  .action(async (_options, command) => {
    const { DecryptCommand } = await import('./commands/decryptCommand');
    const cmd = new DecryptCommand();
    await cmd.execute();
  });

program
  .command('end-recover')
  .description('End recovery session and clean up decrypted files')
  .action(async (_options, command) => {
    const { EndRecoverCommand } = await import('./commands/endRecoverCommand');
    const cmd = new EndRecoverCommand();
    await cmd.execute();
  });

program
  .command('recover')
  .description('Reconstruct the wrapped master key from a 24-word recovery phrase')
  .action(async (_options, command) => {
    const { RecoverCommand } = await import('./commands/recoverCommand');
    const cmd = new RecoverCommand(process.env.CAPY_API_URL, true);
    await cmd.execute();
  });

program
  .command('run')
  .description('Run a command with decrypted secrets (sets CAPY_RUN=1 for that command)') // COPY-FLAG
  .allowUnknownOption()
  .helpOption(false)
  .action(async (_opts: any, cmd: any) => {
    const { runCommand } = await import('./commands/runCommand');
    const dashIdx = process.argv.indexOf('--');
    const childArgs = dashIdx >= 0 ? process.argv.slice(dashIdx + 1) : cmd.args;
    const code = await runCommand(childArgs, true);
    process.exit(code);
  });

program
  .command('add <vars...>')
  .description('Add project variables from a connector or local input (encrypts + syncs)')
  .option('--from <id>', 'connector or draft ID')
  .option('--create-connector <directory>', 'review an unpublished connector in this same Keep flow')
  .option('--plan <file>', 'execute a public connector flow plan')
  .option('--plan-events', 'emit public flow progress as JSON lines on stderr')
  .option('--plan-agent-fd <fd>', 'inherited duplex socket for public flow events and scoped suggestions')
  .option('--definition-version <number>', 'exact version from fetch or package')
  .option('--hash <sha256>', 'exact digest from fetch or package')
  .option('--map <field=VARIABLE>', 'map one definition field per variable in order', (v: string, prev: readonly string[] = []) => [...prev, v])
  .option('--email-domain <field>', 'require this mapped email input to use the selected domain, repeat per input', (v: string, prev: readonly string[] = []) => [...prev, v])
  .option('--alternative <id>', 'offer another compatible saved connector, repeat per candidate', (v: string, prev: readonly string[] = []) => [...prev, v])
  .option('--checkout <directory>', 'paired checkout, repeat for all selected projects', (v: string, prev: readonly string[] = []) => [...prev, v])
  .option('--no-push', 'write to .env only; do not push to Capy')
  .option('-f, --force', 'overwrite existing values without prompting')
  .option('--non-tty', 'never prompt; resolve from flags or fail fast (agents/CI)')
  .option('--json', 'emit machine-readable JSON instead of the human UI (piped value)')
  .option('--pr', 'open a pull request with the change to Capy\'s project file (answers the prompt)') // COPY-FLAG
  .option('--no-pr', 'do not open a pull request with the change to Capy\'s project file') // COPY-FLAG
  .option('--pr-base <branch>', 'base branch for the PR (answers the prompt)') // COPY-FLAG
  .addHelpText(
    'after',
    // COPY-FLAG
    '\n' +
      'With a value piped in and one name, adds that variable:\n' +
      '  <cmd> | capy-dev add NAME --json\n' +
      'Agents may get the value from the provider\'s CLI or another command and pipe it straight in. A variable that exists takes: <cmd> | capy-dev edit NAME --json\n',
  )
  .addOption(resolveOption())
  .addOption(conflictOption())
  .action(async (varNames, options, command) => {
    if (['from', 'plan', 'planEvents', 'planAgentFd', 'createConnector', 'definitionVersion', 'hash', 'map', 'emailDomain', 'alternative', 'checkout'].some(key => options[key] !== undefined)) {
      const { fromConnector } = await import('./commands/fromConnector');
      return fromConnector('add', varNames, command.optsWithGlobals());
    }
    const { AddCommand } = await import('./commands/addCommand');
    const { prFlagsFromCommand } = await import('./commands/keepLockPr');
    const cmd = new AddCommand(true); // devMode: dev backend + ~/.capy-dev
    const merged = command.optsWithGlobals();
    await cmd.execute(varNames, {
      noPush: options.push === false,
      force: merged.force,
      nonTty: options.nonTty,
      json: options.json,
      pr: prFlagsFromCommand(command, options.prBase),
      dryRun: merged.dryRun === true,
      conflictFlags: rawConflictFlagsOf(command),
    });
  });

program
  .command('remove <vars...>')
  .description('Delete one or more secret values from the active branch (encrypts + syncs)')
  .option('-y, --yes', 'the human\'s yes to the confirmation. An agent never adds it on its own: run without it to get the question to ask the human') // COPY-FLAG
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .option('--non-tty', 'never prompt; resolve from flags or fail fast (agents/CI)')
  .option('--pr', 'open a pull request with the change to Capy\'s project file (answers the prompt)') // COPY-FLAG
  .option('--no-pr', 'do not open a pull request with the change to Capy\'s project file') // COPY-FLAG
  .option('--pr-base <branch>', 'base branch for the PR (answers the prompt)') // COPY-FLAG
  .addOption(resolveOption())
  .addOption(conflictOption())
  .action(async (varNames, options, command) => {
    const { RemoveCommand } = await import('./commands/removeCommand');
    const { prFlagsFromCommand } = await import('./commands/keepLockPr');
    const cmd = new RemoveCommand(true); // devMode: dev backend + ~/.capy-dev
    await cmd.execute(varNames, {
      yes: options.yes,
      json: options.json,
      nonTty: options.nonTty,
      pr: prFlagsFromCommand(command, options.prBase),
      dryRun: command.optsWithGlobals().dryRun === true,
      conflictFlags: rawConflictFlagsOf(command),
    });
  });

program
  .command('connect [provider]')
  .description('Link an existing .env variable to a third-party provider')
  .option('--live', 'use live mode (default: test)')
  .option('--var <name>', 'which existing env var the connection describes')
  .option('--account <id>', 'pick a specific provider account when multiple are configured')
  .option('--no-push', 'record the link locally; do not push it to Capy')
  .option('--non-tty', 'never prompt; resolve choices from flags or fail fast (agents/CI)')
  .option('--reauth', 'pair with the provider again even if a usable session exists')
  .option('--base-url <url>', 'dokploy import: dashboard URL')
  .option('--application <id>', 'dokploy import: Application id (mutually exclusive with --compose)')
  .option('--compose <id>', 'dokploy import: Compose service id (mutually exclusive with --application)')
  .option('--token-env <name>', 'dokploy import: env var holding the API token')
  .option('--json', 'emit machine-readable JSON instead of the human UI (import connectors)')
  .option(
    '--dry-run',
    'dokploy import/discover: preview the plan only — resolve settings + read Dokploy, write/push nothing',
  )
  .option(
    '--discover',
    'dokploy: find every Dokploy service matching a repo under cwd, instead of one named --application/--compose',
  )
  .option(
    '-y, --yes',
    // COPY-FLAG: discover never prompts (it always prints JSON), so `--yes` is what lets it write.
    'dokploy import/discover: skip the confirmation prompt (import: --overwrite\'s clear/replace/import ask) — discover never prompts and needs --yes to write',
  )
  .option(
    '--overwrite',
    'dokploy import: set the branch\'s vars to EXACTLY Dokploy\'s set — clear names not in Dokploy, replace differing values, import new ones',
  )
  .option(
    '--environment <names>',
    'dokploy discover: restrict the plan to these Dokploy environment names, comma-separated (e.g. staging,preview)',
  )
  .addOption(resolveOption())
  .addOption(conflictOption())
  .action(async (provider, options, command) => {
    const { ConnectCommand } = await import('./commands/connectCommand');
    const cmd = new ConnectCommand(true); // devMode: hard-blocks live
    const merged = command.optsWithGlobals();
    if (!provider) {
      await cmd.list();
      return;
    }
    await cmd.execute(provider, {
      live: options.live,
      var: options.var,
      account: options.account,
      noPush: options.push === false,
      nonTty: options.nonTty,
      reauth: options.reauth === true,
      baseUrl: options.baseUrl,
      application: options.application,
      compose: options.compose,
      tokenEnv: options.tokenEnv,
      json: options.json,
      dryRun: options.dryRun ?? merged.dryRun,
      discover: options.discover === true,
      yes: options.yes === true,
      overwrite: options.overwrite === true,
      environment: options.environment,
      conflictFlags: rawConflictFlagsOf(command),
    });
  });

program
  .command('rotate [var]')
  .option('--plan <file>', 'execute a public connector flow plan')
  .option('--plan-events', 'emit public flow progress as JSON lines on stderr')
  .option('--plan-agent-fd <fd>', 'inherited duplex socket for public flow events and scoped suggestions')
  .option('--from <id>', 'connector or draft ID')
  .option('--definition-version <number>', 'exact version from fetch or package')
  .option('--hash <sha256>', 'exact digest from fetch or package')
  .option('--map <field=VARIABLE>', 'map one definition field per variable in order', (v: string, prev: readonly string[] = []) => [...prev, v])
  .option('--checkout <directory>', 'paired checkout, repeat for all selected projects', (v: string, prev: readonly string[] = []) => [...prev, v])
  .option('--json', 'emit machine-readable connector results')
  .description('Rotate a managed credential previously set up via `capy connect`')
  .option('--all', 'rotate every managed credential in this project')
  .option('--no-push', 'update .env only; do not push to Capy')
  .option('-y, --yes', 'skip prompts; run rotate + push unattended (for CI/automation)')
  .option('--skip-prompts', 'alias for --yes')
  .option('--non-tty', 'never prompt; resolve choices from flags or fail fast (agents/CI)')
  .option('--provider <name>', 'integration to promote an unmanaged var through (non-interactive)')
  .addOption(resolveOption())
  .addOption(conflictOption())
  .action(async (varName, options, command) => {
    if (['from', 'plan', 'planEvents', 'planAgentFd', 'createConnector', 'definitionVersion', 'hash', 'map', 'emailDomain', 'alternative', 'checkout'].some(key => options[key] !== undefined)) {
      const { fromConnector } = await import('./commands/fromConnector');
      return fromConnector('rotate', varName ? [varName] : [], command.optsWithGlobals());
    }
    const { RotateCommand } = await import('./commands/rotateCommand');
    const cmd = new RotateCommand(true); // devMode: skips live entries
    await cmd.execute(varName, {
      all: options.all,
      noPush: options.push === false,
      skipPrompts: !!(options.yes || options.skipPrompts),
      nonTty: options.nonTty,
      provider: options.provider,
      conflictFlags: rawConflictFlagsOf(command),
    });
  });

program
  .command('ui-preview <screen>')
  .description('[dev] Serve an embedded browser screen via the secure local screen server')
  .option('--data <json>', 'JSON payload to inject as window.__CAPY_DATA__')
  .option('--no-open', 'print the URL instead of opening a browser')
  .action(async (screen, options) => {
    const { ScreenServer } = await import('./ui/screens/serve');
    const { SCREEN_HTML } = await import('./ui/screens/generated');
    if (!(screen in SCREEN_HTML)) {
      console.error(`Unknown screen "${screen}". Available: ${Object.keys(SCREEN_HTML).join(', ')}`);
      process.exit(1);
    }
    const name = screen as keyof typeof SCREEN_HTML;
    const data = JSON.parse(options.data ?? '{}');
    const server = new ScreenServer(name, data, { timeoutMs: 300000 });
    const url = await server.start();
    console.log(`Serving ${B(screen)} at ${url}`);
    console.log('One-time token URL — a second request will 404. Ctrl+C to stop.');
    if (options.open !== false) {
      // The same window a real run of this screen would get, so what is being
      // previewed here is what ships.
      const { openScreen } = await import('./ui/openScreen');
      const { SCREEN_WIDE } = await import('./ui/screens/generated');
      await openScreen(url, { kind: 'dialog', wide: SCREEN_WIDE[name] });
    }
  });

// Hidden: git calls this as the keep.lock merge driver (`<cmd> %O %A %B`); it is not for people.
program
  .command('merge-keep-lock <ancestor> <ours> <theirs> [ourLabel] [baseLabel] [theirLabel] [markerSize]', { hidden: true })
  // COPY-FLAG
  .description('Merge Capy\'s project file (git merge driver)')
  .action(async (ancestor: string, ours: string, theirs: string, ourLabel?: string, baseLabel?: string, theirLabel?: string, markerSize?: string) => {
    const { mergeKeepLockCommand } = await import('./commands/mergeKeepLockCommand');
    process.exit(mergeKeepLockCommand(ancestor, ours, theirs, ourLabel, baseLabel, theirLabel, markerSize));
  });

// Bare `capy` gets the setup flags (`--org`, `--project`, `--name`, `--branch`, `--protected`, `--json`, `--non-tty`); a
// subcommand's own flags of those names are untouched.
registerBareSetupOptions(program, process.argv);

program.parse(process.argv);

/** CAP-921: the Keep conversation flags of `capy setup`. `--note -` reads the note from stdin. */
async function conversationFlagsFrom(options: Record<string, unknown>): Promise<{ conversation?: boolean; conversationWait?: { flow?: string; waitSeconds?: number; note?: string; cancel?: boolean } }> {
  const waiting = options.wait === true || options.cancel === true || options.note !== undefined || options.flow !== undefined;
  // CAP-957 experiment: the capy-staging-conversation build sets CAPY_SETUP_CONVERSATION=1, so setup asks in Keep by default.
  if (!waiting) return options.conversation === true || process.env.CAPY_SETUP_CONVERSATION === '1' ? { conversation: true } : {};
  let note = typeof options.note === 'string' ? options.note : undefined;
  if (note === '-') {
    // Read at most 64 KiB: the note is cut to 2,000 characters anyway, and stdin may never end.
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      const piece = Buffer.from(chunk as Buffer);
      chunks.push(piece);
      size += piece.length;
      if (size >= 64 * 1024) break;
    }
    note = Buffer.concat(chunks).subarray(0, 64 * 1024).toString('utf8');
  }
  const seconds = typeof options.waitSeconds === 'string' ? Number(options.waitSeconds) : undefined;
  return {
    conversationWait: {
      ...(typeof options.flow === 'string' ? { flow: options.flow } : {}),
      ...(seconds !== undefined && Number.isFinite(seconds) ? { waitSeconds: seconds } : {}),
      ...(note !== undefined ? { note } : {}),
      ...(options.cancel === true ? { cancel: true } : {}),
    },
  };
}
