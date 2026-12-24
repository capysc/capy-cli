#!/usr/bin/env node
// Imported first, and applied below before any other statement: the pin has to
// land before a single Capy module reads configuration.
import { setCommandShape, setRequestedOrg, setTypedNoTerminal } from './core/requestedOrg';
import { scrub } from './utils/scrub';
import { exitIfOrgRefusal } from './core/orgSelection';
import { applyProdPins, formatPinNotice } from './config/prodPins';
import { connectorOptions, usesConnector } from './commands/connectorOptions';
import { Command, Option } from 'commander';
import { execSync } from 'child_process';
import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'fs';
import { CapyCommand } from './commands/capyCommand';
import { CliOptions } from './types/index';
import { assertNotLocalOnly } from './core/localGate';
import { cliVersion } from './cliVersion';
import { refuseWebMode } from './core/webModeRemoved';
import { commandPath, dryRunRefusal } from './core/dryRunGuard';
import { REMOTE_OPTION_DESCRIPTION, refuseMisplacedRemoteFlag, refuseSignInFlagsWithoutRemote } from './core/remoteFlag';
import { refuseDryRunUnsupported } from './commands/pipedValue';
import { ACCENT } from './ui/colors';
import { SYNC_HOOK_MARKER, withoutSyncHookBlock } from './git/syncHooks';
import { conflictOption, rawConflictFlagsOf, resolveOption } from './sync/conflicts';
import { answersByProtocol } from './sync/gate';
import { registerBareSetupOptions, setupOptionsFrom } from './core/bareSetupFlags';
import { enterFolder } from './core/folderFlag';
import { SETUP_COPY } from './core/setupCopy';
import { setTimingCommand, startTimingLog } from './utils/timingLog';
import { PROJECT_FILE_COPY } from './core/projectFileCopy';

// Prod talks to api.capy.sc and ~/.capy, full stop. Strip the environment's
// attempts to move it before anything can read them — see config/prodPins.ts
// for why an ambient CAPY_API_URL is a foot-gun rather than a feature. Keep
// this the first statement in the file.
const strippedPins = applyProdPins();

// Benchmark timing (CAP-953): installed only when CAPY_TIMING_LOG is set; writes nothing otherwise.
startTimingLog(cliVersion, 'capy');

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
  // CAP-980: a crash prints its stack, scrubbed: a thrown message can quote a value (JSON.parse does).
  console.error(scrub(String(error?.stack ?? error?.message ?? error)));
  process.exit(1);
});
process.on('unhandledRejection', (error: any) => {
  if (error?.name === 'ExitPromptError') {
    console.log('\nCancelled.');
    process.exit(0);
  }
  if (exitIfOrgRefusal(error)) return;
  // CAP-980: a crash prints its stack, scrubbed: a thrown message can quote a value (JSON.parse does).
  console.error(scrub(String(error?.stack ?? error?.message ?? error)));
  process.exit(1);
});

// One verbosity switch for the whole CLI: diagnostic logs (see ui/debug.ts)
// are silent unless `-v`/`--verbose`. Set from argv here, at the head, before
// any command runs — the gated output lives in deep shared code that isn't
// threaded the parsed option.
if (process.argv.includes('-v') || process.argv.includes('--verbose')) {
  process.env.CAPY_VERBOSE = '1';
}

// Say so when an override was ignored. The bug this pin fixes was invisible:
// the CLI silently spoke to a URL the user never chose.
const pinNotice = formatPinNotice(strippedPins);
if (pinNotice) console.error(pinNotice);

const program = new Command();

program
  // Bin name is overridable so sibling wrappers (e.g. bin/capy-staging) render
  // their own name in --help/usage instead of the hardcoded "capy".
  .name(process.env.CAPY_BIN_NAME || 'capy')
  .description('Capy CLI - SecretOps for the AI age')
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
      assertNotLocalOnly('--remote');
      const { pairEntry } = await import('./commands/pairEntry');
      await pairEntry({ signIn: true, json: options.json === true || options.nonTty === true, wait: options.wait === true, cancel: options.cancel === true, code: options.code, org: options.org, title: options.title, description: options.description });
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

    const command = new CapyCommand(cliOptions);
    await command.execute(options.folder === undefined ? undefined : '.');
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
    const code = await runCommand(childArgs);
    process.exit(code);
  });

program
  .command('status')
  .description('Show secret drift between local, pinned, and remote')
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .action(async (options, command) => {
    const { StatusCommand } = await import('./commands/statusCommand');
    const cmd = new StatusCommand();
    await cmd.execute({ json: options.json });
  });

connectorOptions(program
  .command('edit [name]'))
  // COPY-FLAG — minimal-neutral; names the three modes.
  .description('Inspect and edit secrets in an interactive TUI, or set one variable from a hidden prompt or a piped value')
  .option('--no-push', 'with a name: write .env only; do not push to Capy') // COPY-FLAG
  .option('--json', 'emit machine-readable JSON instead of the human UI (piped value)')
  .option('--non-tty', 'treat stdin as not a terminal; never prompt (agents/CI)')
  .option('--pr', 'open a pull request with the change to Capy\'s project file (answers the prompt)') // COPY-FLAG
  .option('--no-pr', 'do not open a pull request with the change to Capy\'s project file') // COPY-FLAG
  .option('--pr-base <branch>', 'base branch for the PR (answers the prompt)') // COPY-FLAG
  .addHelpText(
    'after',
    // COPY-FLAG
    '\n' +
      'With a name on a terminal, asks for the value (hidden) and sets that variable, like: capy add NAME --force\n' +
      'With a name and a piped value, sets that one variable. The value is read from stdin only:\n' +
      '  <cmd> | capy edit NAME --json\n' +
      'Agents may get the value from the provider\'s CLI or another command and pipe it straight in. A new variable takes: <cmd> | capy add NAME --json\n',
  )
  .addOption(resolveOption())
  .addOption(conflictOption())
  .action(async (name, options, command) => {
    if (usesConnector(options)) {
      const { fromConnector } = await import('./commands/fromConnector');
      return fromConnector('edit', name ? [name] : [], command.optsWithGlobals());
    }
    const { EditCommand } = await import('./commands/editCommand');
    const { prFlagsFromCommand } = await import('./commands/keepLockPr');
    const cmd = new EditCommand();
    await cmd.execute({
      name,
      json: options.json,
      noPush: options.push === false,
      nonTty: options.nonTty,
      pr: prFlagsFromCommand(command, options.prBase),
      // The program-level `--dry-run`, wherever it was typed.
      dryRun: command.optsWithGlobals().dryRun === true,
      conflictFlags: rawConflictFlagsOf(command),
    });
  });

program
  .command('branch')
  .description('List secret branches')
  .option('-D <name>', 'Delete a branch')
  .option('--yes', 'the human\'s yes to the confirmation. An agent never adds it on its own: run without it to get the question to ask the human') // COPY-FLAG
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .option('--non-tty', 'treat stdin as not a terminal; never prompt (agents/CI)')
  .action(async (options, command) => {
    assertNotLocalOnly('branch');
    const deleteOpts = { yes: options.yes, json: options.json, nonTty: options.nonTty };
    if (options.D) {
      // Nobody to ask and no --yes: refused here, before any prompt, sign-in or request.
      const { needsConfirmation, refuseNeedsConfirmation } = await import('./commands/branchDeleteCommand');
      if (needsConfirmation(deleteOpts)) refuseNeedsConfirmation(options.D, false);
    }
    const { AuthService } = await import('./auth/authService');
    const { ServiceClient } = await import('./service/serviceClient');
    const { ProjectManager } = await import('./core/projectManager');

    const pm = new ProjectManager();
    const projectState = await pm.detectProjectState();
    if (!projectState.initialized) {
      console.error(PROJECT_FILE_COPY.notSetUp(B('capy')));
      process.exit(1);
    }

    const authService = new AuthService(undefined, false, projectState.userId);
    const serviceClient = new ServiceClient();
    serviceClient.setTokenProvider((rejected, refusal) => authService.getValidToken(rejected, refusal));
    const authResult = await authService.authenticate(projectState.organizationId);
    if (!authResult.success) {
      console.error(authResult.error || 'Authentication failed');
      process.exit(1);
    }

    try {

    // Delete branch
    if (options.D) {
      const { runBranchDelete, promptConfirm } = await import('./commands/branchDeleteCommand');
      await runBranchDelete(
        {
          projectId: projectState.projectId!,
          activeBranch: projectState.activeBranch,
          checkoutHint: 'capy',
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
    console.log(`  Project "${projectName}"`);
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
        const cmd = new CheckoutCommand();
        // `capy branch` hands its switch step to checkout, so the flag has to
        // travel with it — otherwise picking a branch here drops out of the
        // browser and into a TTY prompt halfway through the same run.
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
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .option('--non-tty', 'treat stdin as not a terminal; differences from Capy stop the checkout with the conflict_id (agents/CI)') // COPY-FLAG
  .addOption(resolveOption())
  .addOption(conflictOption())
  .action(async (branch, options, command) => {
    assertNotLocalOnly('checkout');

    // `--json` on a create describes the route rather than travelling it: the
    // same stop array the browser screen is served, so a headless caller can
    // see which stops a flag already settled and which it would be asked
    // about. Printed before any network call, because the plan is knowable
    // without one — that is what makes it a plan.
    if (options.json && options.create) {
      const { branchCreatePlan, unansweredStops } = await import('./core/branchCreatePlan');
      // Commander sets `protected` to false only when `--no-protected` was
      // typed; an untouched flag leaves it undefined, which is the difference
      // between "answered open" and "not answered".
      const stops = branchCreatePlan({ branchName: branch, isProtected: options.protected });
      const unanswered = unansweredStops(stops);
      if (unanswered.includes('protection')) {
        // Nobody can be asked here: the terminal's question goes to the human as an elicitation (spec 3l, CAP-909).
        const { protectionRefusal } = await import('./commands/checkoutProtection');
        console.log(JSON.stringify(protectionRefusal(branch, false, { stops, unanswered }), null, 2));
        process.exit(3);
      }
      console.log(JSON.stringify({ stops, unanswered }, null, 2));
      return;
    }

    const { CheckoutCommand } = await import('./commands/checkoutCommand');
    const cmd = new CheckoutCommand();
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
    const cmd = new PushCommand();
    await cmd.execute({ nonTty: options.nonTty, conflictFlags: rawConflictFlagsOf(command) });
  });

// `capy deploy` is a single picker that surfaces both:
//   • existing flow: deploy-token + docs page (works for any platform)
//   • new target flow: real deploy via adapter (cf-worker, …)
// When the user picks a platform with a target adapter available, an extra
// prompt asks which mode they want; otherwise the existing token+docs flow
// runs.
//
// CAP-679 follow-up wording pass: this picker's user-facing text stopped
// calling the outbound adapter path "connector" (that word is now the
// INBOUND half of "integrations" — `capy connect`) in favor of "target". The
// OLD spelling is kept working as a HIDDEN alias so existing scripts never
// break: `--connect` itself is untouched (its own name was always "connect",
// never "connector"), and `--mode connector` still resolves exactly like
// `--mode target` — see the `--mode` normalization below.
const deploy = program
  .command('deploy [target]')
  .description('Set up secret delivery — token + docs (existing) or target deploy')
  .option('--target <id>', 'adapter id; requires --yes (CI mode)')
  .option('--yes', 'skip all prompts (CI); any difference between the folder and Capy stops the deploy with exit 3') // COPY-FLAG
  .option('--dry-run', 'preflight + show plan, push nothing (target mode)')
  .option('--force', 'redeploy even when no secret changed: touches Capy\'s project file to trigger CI')
  .option('--edit', 're-enter the picker for an existing target')
  .option('--connect', 'force target mode (skip the token+docs path)')
  .option('--platform <id>', 'skip platform picker (token+docs flow; e.g. github-actions, vercel)')
  .option('--mode <mode>', 'skip mode picker: "target" or "token" (also accepts the old "connector" spelling)')
  .option('--scope <scope>', 'gh-actions: "repo" or "env"')
  .option('--env-name <name>', 'gh-actions: env name when --scope env')
  .option('--no-deploy', 'write and verify the target, but skip the platform deploy/redeploy (target mode)')
  .option('--replace-sensitive', 'vercel: allow replacing a value Vercel holds as sensitive, for the first time for a target, without asking') // COPY-FLAG
  .option('--json', 'describe the route (unanswered stops + any known branch problem) as JSON instead of travelling it')
  // COPY-FLAG: the option descriptions of `deploy <target> --discover` are minimal and neutral.
  .option('--discover', 'dokploy/vercel: find the services that match Capy projects and print JSON (never prompts)')
  .option('--plan <file>', 'dokploy/vercel --discover: the plan file to check (see schemas.deploy_dokploy_plan and schemas.deploy_vercel_plan in `capy help --json`)')
  .option('--confirm <plan_id>', 'dokploy/vercel --discover: write the plan that --dry-run printed (one PR per repo)')
  .option('--base-url <url>', 'dokploy --discover: the Dokploy dashboard URL (else the org system variable _CONNECTOR_DOKPLOY_BASE_URL)')
  .addOption(resolveOption())
  .addOption(conflictOption())
  .action(async (target: string | undefined, options: any, cmd: any) => {
    assertNotLocalOnly('deploy');
    // Top-level program also defines --dry-run; merge globals so either
    // `capy --dry-run deploy ...` or `capy deploy ... --dry-run` works.
    const merged = cmd.optsWithGlobals ? cmd.optsWithGlobals() : options;

    // `capy deploy dokploy --discover` (CAP-703): always JSON, never prompts.
    const { routeDeployDiscover } = await import('./commands/deployDiscover/route');
    const discoverCode = await routeDeployDiscover(target, options, (options.dryRun ?? merged.dryRun) === true, false, rawConflictFlagsOf(cmd));
    if (discoverCode !== undefined) process.exit(discoverCode);

    // CI/explicit target path — go straight to the adapter flow.
    if (options.target || options.connect || target) {
      const { deployCommand } = await import('./commands/deployCommand');
      const code = await deployCommand(target, {
        target: options.target,
        yes: options.yes ?? merged.yes,
        dryRun: options.dryRun ?? merged.dryRun,
        edit: options.edit,
        // `--force` is also the program's `-f/--force` ("re-encrypt"), and commander gives
        // that flag to the program, never to `deploy`: only the merged view carries it.
        force: options.force ?? merged.force,
        // commander negates `--no-deploy` onto the positive `deploy` property.
        noDeploy: options.deploy === false,
        replaceSensitive: !!options.replaceSensitive,
        json: !!options.json,
        conflictFlags: rawConflictFlagsOf(cmd),
      });
      if ((options.dryRun ?? merged.dryRun) !== true) await sendDeployConfig();
      process.exit(code);
    }

    // Default path: existing token+docs picker. It auto-routes to the
    // target flow when the user picks a target-enabled platform.
    const { DeployCommand } = await import('./commands/deployTokenCommand');
    const c = new DeployCommand(undefined, false, {
      platform: options.platform,
      // `--mode target` (new) and `--mode connector` (old, hidden alias) both
      // resolve to the same internal 'connector' value DeployCommand already
      // understands — see DeployCommand's own doc for why that internal name
      // is untouched. Any other value (undefined, 'token', a typo) passes
      // through unchanged.
      mode: options.mode === 'target' ? 'connector' : options.mode,
      scope: options.scope,
      envName: options.envName,
      yes: !!options.yes,
      force: !!(options.force ?? merged.force),
      json: !!options.json,
      dryRun: (options.dryRun ?? merged.dryRun) === true,
      conflictFlags: rawConflictFlagsOf(cmd),
    });
    await c.execute();
    if ((options.dryRun ?? merged.dryRun) !== true) await sendDeployConfig();
  });

/**
 * CAP-976: after `capy deploy` adds, edits or removes a target in `.capy/deploy.json`, send the file to Capy at
 * once (only when it changed since it was last sent), so the Keep home card shows it. Never fails the command.
 */
async function sendDeployConfig(): Promise<void> {
  // CAP-980: a send that fails is said on stderr (the command's JSON on stdout stays one object), never dropped.
  const unsent = await new CapyCommand({}).sendDeployConfig();
  if (unsent !== undefined) {
    const { printStepFailure } = await import('./core/stepFailure');
    printStepFailure(unsent);
  }
}

deploy
  .command('revoke <deployId>')
  .description('Revoke a deploy token')
  .option('--non-tty', 'treat stdin as not a terminal; differences from Capy stop the revoke with the conflict_id (agents/CI)') // COPY-FLAG
  .addOption(resolveOption())
  .addOption(conflictOption())
  .action(async (deployId: string, options: any, command) => {
    assertNotLocalOnly('deploy revoke');
    const { DeployRevokeCommand } = await import('./commands/deployTokenCommand');
    const cmd = new DeployRevokeCommand();
    await cmd.execute(deployId, { nonTty: options.nonTty, conflictFlags: rawConflictFlagsOf(command) });
  });

deploy
  .command('list')
  .description('List deploy tokens for this project')
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .action(async (options, command) => {
    assertNotLocalOnly('deploy list');
    const { DeployListCommand } = await import('./commands/deployTokenCommand');
    const cmd = new DeployListCommand();
    await cmd.execute({ json: options.json });
  });

deploy
  .command('targets')
  .description('List configured targets (target mode)')
  .action(async (_options, command) => {
    assertNotLocalOnly('deploy targets');
    const { deployList } = await import('./commands/deployCommand');
    process.exit(await deployList(process.cwd()));
  });

deploy
  .command('targets-remove <name>')
  .description('Remove a configured target')
  .option('--no-deploy', 'strip the config but skip the redeploy that would apply the revert')
  .option('--non-tty', 'treat stdin as not a terminal; differences from Capy stop the removal with the conflict_id (agents/CI)') // COPY-FLAG
  .addOption(resolveOption())
  .addOption(conflictOption())
  .action(async (name: string, options: any, command) => {
    assertNotLocalOnly('deploy targets-remove');
    const { deployRemove } = await import('./commands/deployCommand');
    const code = await deployRemove(name, process.cwd(), {
      // commander negates `--no-deploy` onto the positive `deploy` property.
      noDeploy: options.deploy === false,
      nonTty: options.nonTty,
      conflictFlags: rawConflictFlagsOf(command),
    });
    await sendDeployConfig();
    process.exit(code);
  });

program
  .command('logout')
  .description('End the current session')
  .action(async () => {
    const { isLocalOnly } = await import('./config/profileConfig');
    if (isLocalOnly()) {
      // Local-only mode has no account/server session. Never touch the local
      // keystore here — `capy lock` is how the user locks their key.
      console.log('Local-only mode has no account to log out of. Use `capy lock` to lock your key.');
      return;
    }

    const { performLogoutCleanup } = await import('./commands/logoutCommand');
    const cleared = await performLogoutCleanup();

    if (cleared) {
      console.log('Logged out. Session cleared.');
    } else {
      console.log('No active session.');
    }
  });

program
  .command('byoc [url]')
  .description('Connect to a self-hosted Capy (BYOC) instance')
  .action(async (url: string | undefined, _options: unknown, command: Command) => {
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
  .command('help')
  .argument('[command...]', 'the command to show, for example `add` or `secrets set`; every command when left out') // COPY-FLAG
  .description('Show help information')
  .option('--json', 'emit a machine-readable command reference instead of human help')
  .action(async (words: string[], options) => {
    const { helpCommand } = await import('./commands/helpCommand');
    helpCommand(program, words, { json: options.json, devMode: false });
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
    });
  });

program
  .command('invite <email>')
  .option('--org <id|name>', 'the organization, when your account has several and the folder is not set up with Capy') // COPY-FLAG
  .description('Invite a teammate to this organization')
  .option('--role <role>', 'invitee role: member | project-admin | admin')
  .option('--project <id|name>', 'grant project access (repeatable, comma-ok)', collectProjects, [])
  .option('--ttl <duration>', 'invite lifetime, max 12h, e.g. 30m, 2h, 12h (or seconds)')
  .option('--expires <iso>', 'absolute expiry (ISO date); overrides --ttl')
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .option('--non-tty', 'never prompt; resolve from flags or fail fast (agents/CI)')
  .action(async (email, options, command) => {
    assertNotLocalOnly('invite');
    const { InviteCommand } = await import('./commands/inviteCommand');
    const cmd = new InviteCommand();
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
    assertNotLocalOnly('redeem');
    const { RedeemCommand } = await import('./commands/redeemCommand');
    const cmd = new RedeemCommand();
    await cmd.execute(code);
  });

program
  .command('transport')
  .description('Move your local key to another device via Keep (prints a QR code + link)')
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .action(async (options) => {
    assertNotLocalOnly('transport');
    const { TransportCommand } = await import('./commands/transportCommand');
    const cmd = new TransportCommand();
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
  .addHelpText('after', '\nIn a terminal, after you approve in Keep: Enter the code shown in Keep.\nAgents: run `capy pair --title "<what you are doing and why>" --description "<what you will do once approved>" --json`, in your own words (Keep shows them on the unlock request), without asking anything first, write the url as a clickable link, with the code, fingerprint and expires_at, as plain text (the QR is only an addition), and end your turn. When the human replies with the code Keep shows, run `capy pair --wait --code <code> --json`; otherwise run `capy pair --wait --json` and show any link it returns (PAIR_LINK_RENEWED or PAIR_STILL_WAITING) the same way and end your turn again. Never fill in the code yourself.\n') // COPY-FLAG
  .action(async (options, command) => {
    assertNotLocalOnly('pair');
    const { pairEntry } = await import('./commands/pairEntry');
    // Read from the merged view: the program's `-f/--force` takes that flag before this command sees it.
    const merged = command.optsWithGlobals();
    await pairEntry({ json: options.json === true, force: merged.force === true, wait: options.wait === true, cancel: options.cancel === true, code: options.code, signup: options.signup === true, org: options.org, title: options.title, description: options.description });
  });


program
  .command('setup')
  .description('Set this folder up with Capy in one command, for agents: pair, choose the organization, project and branch, write the agent instructions, and list the services and deployment targets found. Always answers in JSON; run it again after every stop until it says "setup": "complete"') // COPY-FLAG
  .option('--code <code>', 'the one-time code Keep shows the person who approved the pairing; ask them for it') // COPY-FLAG
  .option('--title <text>', 'your short summary of what you are setting up and why, shown to the human on Keep\'s unlock request (max 120 chars); needed when setup starts a pairing. With --conversation it is also kept, sealed, as the conversation\'s title') // COPY-FLAG
  .option('--description <text>', 'what you will do once the request is approved, shown under the title (max 600 chars). With --conversation it is also kept, sealed, with the conversation') // COPY-FLAG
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
  .addHelpText('after', '\nAgents: run `capy setup --title "<what you are setting up and why>" --description "<what you will do once approved>" --json`, in your own words: when setup starts a pairing, Keep shows them to the human on the unlock request (without them it refuses with SETUP_INTENT_REQUIRED). On exit 3, show the human the elicitation and ask its questions, then run the command in its `answer`. Never answer for the human. The result with "setup": "complete" names the organization, project and branch. When the Set up step looks for services or deployments it carries `discover` (CAP-971): discovery is yours, so follow `discover.instructions`, and the summary comes from `discover.command`: `summary` (CAP-952: Detected services and Detected Deployment Targets), `summary_display` (markdown) and `ignored`. Without `discover`, setup carries `summary` and `summary_display` itself. Write `summary_display` in your reply as given. The summary is for showing only: never read it back, parse it or decide anything from it; branch only on structured fields such as `code`, `state` and `unanswered`. Names and file paths only, never values. The .env now holds ciphertext, so the result also carries `run` (CAP-960): tell the human its `message` and `command`, the way to start the app with the decrypted .env; `scripts` lists the package.json scripts Capy changed to start with `capy run --`. Discovery against a provider needs a token that an owner or admin saves with `capy system set`. A run that waits on a pairing can take up to 9 minutes, so give it a tool timeout of at least 10 minutes.\n') // COPY-FLAG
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
    process.exit(await kbCommand(ref ?? '', options.json === true, false));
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
    await summaryCommand({ json: options.json === true, envPath: merged.envPath, devMode: false, ...(typeof options.findings === 'string' ? { findings: options.findings } : {}) });
  });

program
  .command('kick <email>')
  .option('--org <id|name>', 'the organization, when your account has several and the folder is not set up with Capy') // COPY-FLAG
  .description('Remove a teammate from this organization')
  .option('--yes', 'the human\'s yes to the confirmation. An agent never adds it on its own: run without it to get the question to ask the human') // COPY-FLAG
  .option('--non-tty', 'same as --json: never ask, and answer in JSON (agents/CI)') // COPY-FLAG
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .action(async (email, _options, command) => {
    assertNotLocalOnly('kick');
    const { KickCommand } = await import('./commands/kickCommand');
    const { lifecycleOptsFrom } = await import('./commands/projectLifecycleCommand');
    const { yes, nonTty, json } = lifecycleOptsFrom(command);
    const cmd = new KickCommand();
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
    assertNotLocalOnly('system set');
    const { systemSetCommand } = await import('./commands/systemCommand');
    await systemSetCommand(name, { org: options.org, json: options.json });
  });

systemCmd
  .command('list')
  .description('List connector credential names (never values; owners/admins only)')
  .option('--org <id>', 'org id, if you belong to more than one')
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .action(async (options: any) => {
    assertNotLocalOnly('system list');
    const { systemListCommand } = await import('./commands/systemCommand');
    await systemListCommand({ org: options.org, json: options.json });
  });

systemCmd
  .command('rm <name>')
  .description('Remove a connector credential (asks for confirmation; owners/admins only)')
  .option('--org <id>', 'org id, if you belong to more than one')
  .option('--yes', 'the human\'s yes to the confirmation. An agent never adds it on its own: run without it to get the question to ask the human') // COPY-FLAG
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .action(async (name: string, options: any) => {
    assertNotLocalOnly('system rm');
    const { systemRmCommand } = await import('./commands/systemCommand');
    await systemRmCommand(name, { org: options.org, json: options.json, yes: options.yes });
  });

const orgCmd = program
  .command('org')
  .description('Switch organization')
  .option('--non-tty', 'treat stdin as not a terminal; differences from Capy stop the switch with the conflict_id (agents/CI)') // COPY-FLAG
  .addOption(resolveOption())
  .addOption(conflictOption())
  .action(async (options, command) => {
    assertNotLocalOnly('org');
    const { OrgCommand } = await import('./commands/orgCommand');
    // OrgCommand takes it at construction — see its own note on why a
    // subcommand must read the inherited global rather than its own options.
    const cmd = new OrgCommand();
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
    assertNotLocalOnly('project create');
    const { createProjectCommand, createProjectOptsFrom } = await import('./commands/projectCreateCommand');
    // Read from the merged view: the program's `--dry-run` takes that flag before this command sees it.
    await createProjectCommand(name, createProjectOptsFrom(command));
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
    assertNotLocalOnly('project delete');
    const { deleteProjectCommand, lifecycleOptsFrom } = await import('./commands/projectLifecycleCommand');
    // Read from the merged view: the program's `-f/--force` takes that flag before this command sees it.
    await deleteProjectCommand(ref, lifecycleOptsFrom(command));
  });

projectCmd
  .command('restore <name-or-id>')
  .option('--org <id|name>', 'the organization, when your account has several and the folder is not set up with Capy') // COPY-FLAG
  .description('Restore a deleted project (owners and admins only)') // COPY-FLAG
  .option('--yes', 'the human\'s yes to the confirmation. An agent never adds it on its own: run without it to get the question to ask the human') // COPY-FLAG
  .option('--non-tty', 'same as --json: never ask, and answer in JSON (agents/CI)') // COPY-FLAG
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .action(async (ref: string, _options: any, command: any) => {
    assertNotLocalOnly('project restore');
    const { restoreProjectCommand, lifecycleOptsFrom } = await import('./commands/projectLifecycleCommand');
    const { yes, nonTty, json, dryRun } = lifecycleOptsFrom(command);
    await restoreProjectCommand(ref, { yes, nonTty, json, dryRun });
  });

program
  .command('info')
  .description('Show current session info')
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .action(async (options) => {
    assertNotLocalOnly('info');
    const { InfoCommand } = await import('./commands/infoCommand');
    const cmd = new InfoCommand();
    await cmd.execute({ json: options.json });
  });

program
  .command('list')
  .description('List variable names + connector metadata for the active branch (no values)')
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .action(async (options) => {
    assertNotLocalOnly('list');
    const { ListCommand } = await import('./commands/listCommand');
    const cmd = new ListCommand();
    await cmd.execute({ json: options.json });
  });

program
  .command('users')
  .option('--org <id|name>', 'the organization, when your account has several and the folder is not set up with Capy') // COPY-FLAG
  .description('List organization users and their project access')
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .action(async (options) => {
    assertNotLocalOnly('users');
    const { UsersCommand } = await import('./commands/usersCommand');
    const cmd = new UsersCommand();
    await cmd.execute({ json: options.json });
  });

const projectsCmd = program
  .command('projects')
  .option('--org <id|name>', 'the organization, when your account has several and the folder is not set up with Capy') // COPY-FLAG
  .description('List projects in the active organization and their branches')
  .option('--deleted', 'also list deleted projects, marked as deleted, with the date (owners and admins only)') // COPY-FLAG
  .option('--json', 'emit machine-readable JSON instead of the human UI')
  .action(async (options, command) => {
    assertNotLocalOnly('projects');
    const { ProjectsCommand } = await import('./commands/projectsCommand');
    const cmd = new ProjectsCommand();
    // The program-level `--dry-run`, wherever it was typed: the screen's edit, deploy and delete only plan.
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
    assertNotLocalOnly('projects rename');
    const { renameProjectCommand, renameProjectOptsFrom } = await import('./commands/projectRenameCommand');
    // Read from the merged view: the parent `projects` takes `--json`, and the program takes `--dry-run`.
    await renameProjectCommand(name, renameProjectOptsFrom(command));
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
    assertNotLocalOnly('secrets');
    const { SecretsCommand } = await import('./commands/secretsCommand');
    const cmd = new SecretsCommand();
    await cmd.execute({
      json: options.json,
      project: options.project,
      projectId: options.projectId,
      branch: options.branch,
      name: options.name,
      // The program-level `--dry-run`, wherever it was typed.
      dryRun: command.optsWithGlobals().dryRun === true,
    });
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
    assertNotLocalOnly('secrets set');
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
      false,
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
    assertNotLocalOnly('secrets deploy');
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
      false,
    );
    process.exit(code);
  });

program
  .command('grant-branch <email> <project> <branch>')
  .option('--org <id|name>', 'the organization, when your account has several and the folder is not set up with Capy') // COPY-FLAG
  .description('Grant a user wildcard access to a protected branch')
  .action(async (email: string, project: string, branch: string) => {
    assertNotLocalOnly('grant-branch');
    const { UsersCommand } = await import('./commands/usersCommand');
    const cmd = new UsersCommand();
    await cmd.grantBranch(email, project, branch);
  });

program
  .command('revoke-branch <email> <project> <branch>')
  .option('--org <id|name>', 'the organization, when your account has several and the folder is not set up with Capy') // COPY-FLAG
  .description("Revoke a user's wildcard access to a protected branch")
  .action(async (email: string, project: string, branch: string) => {
    assertNotLocalOnly('revoke-branch');
    const { UsersCommand } = await import('./commands/usersCommand');
    const cmd = new UsersCommand();
    await cmd.revokeBranch(email, project, branch);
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
    assertNotLocalOnly('recover');
    const { RecoverCommand } = await import('./commands/recoverCommand');
    const cmd = new RecoverCommand();
    await cmd.execute();
  });

connectorOptions(program
  .command('add <vars...>'))
  .description('Add one or more secret values to the project (encrypts + syncs)')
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
      '  <cmd> | capy add NAME --json\n' +
      'Agents may get the value from the provider\'s CLI or another command and pipe it straight in. A variable that exists takes: <cmd> | capy edit NAME --json\n',
  )
  .addOption(resolveOption())
  .addOption(conflictOption())
  .action(async (varNames, options, command) => {
    assertNotLocalOnly('add');
    if (usesConnector(options)) {
      const { fromConnector } = await import('./commands/fromConnector');
      return fromConnector('add', varNames, command.optsWithGlobals());
    }
    const { AddCommand } = await import('./commands/addCommand');
    const { prFlagsFromCommand } = await import('./commands/keepLockPr');
    const cmd = new AddCommand();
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
    assertNotLocalOnly('remove');
    const { RemoveCommand } = await import('./commands/removeCommand');
    const { prFlagsFromCommand } = await import('./commands/keepLockPr');
    const cmd = new RemoveCommand();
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
  .option('--token-env <name>', 'dokploy/vercel import: env var holding the API token')
  .option('--project <project>', 'vercel import: Vercel project id or name (under --discover: the project that wins a mapping collision)')
  .option('--team <team>', 'vercel import/discover: Vercel team slug or id (default: the token\'s only team)')
  .option('--json', 'emit machine-readable JSON instead of the human UI (import connectors)')
  .option(
    '--dry-run',
    'dokploy import/discover: preview the plan only — resolve settings + read Dokploy, write/push nothing',
  )
  .option(
    '--discover',
    'dokploy/vercel: find every Dokploy service / Vercel project matching a repo under cwd, instead of one named --application/--compose/--project',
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
    'dokploy/vercel discover: restrict the plan to these environment names, comma-separated (e.g. staging,preview); vercel import: which Vercel environment to read (default: the current branch\'s name)',
  )
  .option(
    '--import-environment <environment[=branch]>',
    // COPY-FLAG: new option description, minimal/neutral wording.
    'vercel discover: import only this environment, on a branch of the same name or on <branch> (repeatable; e.g. preview=staging)',
    collectRepeatable,
    [],
  )
  .addOption(resolveOption())
  .addOption(conflictOption())
  .action(async (provider, options, command) => {
    assertNotLocalOnly('connect');
    const { ConnectCommand } = await import('./commands/connectCommand');
    const cmd = new ConnectCommand();
    if (!provider) {
      await cmd.list();
      return;
    }
    // `--dry-run` is declared once on the root program —
    // merge globals so `capy --dry-run connect dokploy` and
    // `capy connect dokploy --dry-run` both work, same pattern as `deploy`.
    const merged = command.optsWithGlobals();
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
      importEnvironments: options.importEnvironment,
      project: options.project,
      team: options.team,
      conflictFlags: rawConflictFlagsOf(command),
    });
  });

program
  .command('rotate [var]')
  .option('--plan <file>', 'portable rotation needs separate authority and is unavailable in this release')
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
  .option('-y, --yes', 'skip prompts; run rotate + push + deploy unattended (for CI/automation)')
  .option('--skip-prompts', 'alias for --yes')
  .option('--non-tty', 'never prompt; resolve choices from flags or fail fast (agents/CI)')
  .option('--provider <name>', 'integration to promote an unmanaged var through (non-interactive)')
  .addOption(resolveOption())
  .addOption(conflictOption())
  .action(async (varName, options, command) => {
    assertNotLocalOnly('rotate');
    if (usesConnector(options)) {
      const { fromConnector } = await import('./commands/fromConnector');
      return fromConnector('rotate', varName ? [varName] : [], command.optsWithGlobals());
    }
    const { RotateCommand } = await import('./commands/rotateCommand');
    const cmd = new RotateCommand();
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
  .command('lock')
  .description('Lock the local-only key (re-prompts the passphrase next time)')
  .action(async () => {
    const { LockCommand } = await import('./commands/lockCommand');
    await new LockCommand().execute();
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
  if (!waiting) return options.conversation === true ? { conversation: true } : {};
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
