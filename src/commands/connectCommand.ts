import { resolveContext, writeAndSync, writeImportOutcome, ResolvedContext } from './connectors/shared';
import { keptReport, placeholderSetCommand, placeholdersReport } from '../core/placeholder';
import { listProviders, loadProvider, loadPublished, providers, ConnectFailure, ConnectOpts, ConnectorModule } from './connectors/registry';
import { formatKeyHelp } from '../deploy/keyHelp';
import { EXIT_NEEDS_INPUT, isInteractive } from '../ui/interactive';
import { resolveOrgContext } from '../core/orgContext';
import { conflictFlagsOrExit } from '../sync/conflicts';
import { gateFirst, type GateOptions } from '../sync/gate';
import { CapyError, ERROR_CODES } from '../types/index';
import type { DiscoveryContext } from './connectors/registry';

const B = (s: string) => `\x1b[1m${s}\x1b[0m`;

/**
 * A refusal, in the terminal or as one JSON object. `link` + `remedy` (where to
 * get a missing key, and what to do) and `unanswered` are added only when the
 * connector set them. Human text goes to stderr, never stdout.
 */
function printFailure(outcome: ConnectFailure, json: boolean): void {
  if (json) {
    console.log(
      JSON.stringify({
        ok: false,
        code: outcome.code,
        message: outcome.message,
        ...(outcome.unanswered === undefined ? {} : { unanswered: outcome.unanswered }),
        ...(outcome.elicitation === undefined ? {} : { elicitation: outcome.elicitation }),
        ...(outcome.link ? { link: outcome.link } : {}),
        ...(outcome.remedy ? { remedy: outcome.remedy } : {}),
      }),
    );
    return;
  }
  console.error(`\n  ${outcome.message}`);
  // The refusal says what is still needed, as flags: print each hint beside it.
  (outcome.unanswered ?? []).forEach((u) => console.error(`  ${u.flag}: ${u.hint}`));
  console.error('');
  if (outcome.remedy) console.error(formatKeyHelp({ remedy: outcome.remedy, lines: outcome.remedy.split('\n') }) + '\n');
}

/** A refusal that only a flag (or a person) can answer exits `EXIT_NEEDS_INPUT`, so an agent branches on it; every other refusal exits 1. */
const refusalStatusFor = (mod: ConnectorModule) => (code: string): number =>
  mod.inputRefusals?.includes(code) ? EXIT_NEEDS_INPUT : 1;

export { discoveryExitCode } from './connectors/discoveryExit';

/**
 * Discovery's own context — org + auth + serviceClient, exactly what
 * `resolveOrgContext` already gives org-level commands (`invite`, `kick`,
 * the system store) that don't require a project either. Deliberately NOT
 * `resolveContext()`: that function exits "No keep.lock found" outside an
 * already-initialized project, and requires a project key + `.env` decrypt
 * neither of which discovery's PLAN phase needs — a discovered folder only
 * resolves its own project key during APPLY, once that folder's project is
 * known to exist (see `DiscoveryApplyDeps.ensureProject`).
 */
async function resolveDiscoveryContext(devMode: boolean): Promise<DiscoveryContext> {
  const { orgId, userId, authService, serviceClient } = await resolveOrgContext(undefined, devMode);
  return { orgId, userId, authService, serviceClient };
}

export class ConnectCommand {
  constructor(private readonly devMode = false) {}

  /** `capy connect` with no provider: prints the catalogue and stops. */
  async list(): Promise<void> {
    console.log('');
    console.log('  Available connectors:');
    for (const p of listProviders()) {
      console.log(`    ${B(p.name).padEnd(20)} ${p.description}`);
    }
    console.log('');
  }

  /** Loads the named connector; an unknown provider exits 1 with a pointer back to the catalogue. */
  private async resolveProvider(provider: string, discover: boolean, json: boolean, signIn: () => Promise<void>): Promise<ConnectorModule> {
    try {
      const published = await loadPublished(provider, this.devMode).catch(async (error: unknown) => {
        if (!(error instanceof CapyError) || error.code !== ERROR_CODES.NOT_SIGNED_IN) throw error;
        await signIn();
        return loadPublished(provider, this.devMode);
      });
      // Discovery stays with the built-in connector until the published one has its own.
      if (published && (!discover || published.discover || !Object.hasOwn(providers, provider))) return published;
      return await loadProvider(provider);
    } catch (err) {
      if (err instanceof CapyError) {
        printFailure({ ok: false, code: err.code, message: err.message }, json);
        process.exit(1);
      }
      console.error(`\n  ${(err as Error).message}`);
      console.error('  Run `capy connect` to see available providers.\n');
      process.exit(1);
    }
  }

  /**
   * Returns whether the link was actually recorded.
   *
   * A caller that has more journey after this one — `capy rotate` promoting an
   * unmanaged variable — has to know whether to carry on, and the honest
   * signal is a return value rather than re-reading keep.lock and inferring it.
   * Every path that ends in `process.exit` never returns at all.
   */
  async execute(provider: string, opts: ConnectOpts): Promise<{ linked: boolean }> {
    // Live-mode firewall: capy-dev never touches a live key.
    if (this.devMode && opts.live) {
      console.error('\n  Live mode is not allowed in dev mode.');
      console.error('  Use the production `capy` binary against your real Capy service.\n');
      process.exit(1);
    }

    // The mode question needs to know it is running under capy-dev so it can
    // say live is refused beside the option, rather than accepting it and
    // exiting two screens later.
    const effective: ConnectOpts = { ...opts, devMode: this.devMode };

    const mod = await this.resolveProvider(provider, effective.discover === true, effective.json === true, async () => {
      conflictFlagsOrExit(effective.conflictFlags ?? {}, effective.json === true);
      // Bare `capy` signs a person in, or refuses in the way every command does.
      await gateFirst({ devMode: this.devMode, json: effective.discover === true || effective.json === true, nonTty: effective.discover === true || effective.nonTty, conflictFlags: effective.conflictFlags, dryRun: effective.dryRun === true });
    });

    // An option the connector does not take is refused here, before any request, never silently ignored.
    if ((effective.importEnvironments ?? []).length > 0 && !mod.acceptsImportEnvironments) {
      // COPY-FLAG: new user-facing string, minimal/neutral wording.
      printFailure({ ok: false, code: ERROR_CODES.CONNECTOR_OPTION_NOT_APPLICABLE, message: `--import-environment does not apply to ${provider}.` }, !!effective.json);
      process.exitCode = 1;
      return { linked: false };
    }

    if (effective.key !== undefined && !mod.takesSavedKey) {
      printFailure({ ok: false, code: ERROR_CODES.CONNECTOR_OPTION_NOT_APPLICABLE, message: `--key does not apply to ${provider}.` }, !!effective.json); // COPY-FLAG
      process.exitCode = 1;
      return { linked: false };
    }

    // A bad --resolve / --conflict is refused before anything is read.
    conflictFlagsOrExit(effective.conflictFlags ?? {}, effective.json === true);
    // Discovery never prompts (it always answers like `--json --non-tty`), so its gate answers by protocol too.
    const discovering = effective.discover === true && mod.discover !== undefined;
    const gate: GateOptions = {
      devMode: this.devMode,
      json: discovering || effective.json === true,
      nonTty: discovering || effective.nonTty,
      conflictFlags: effective.conflictFlags,
      dryRun: effective.dryRun === true,
    };
    // Bare `capy` runs before anything else, in every mode: the folder and Capy must agree before this writes
    // (docs/conflict-resolution.md). Discovery writes into OTHER checkouts too: each of them is synced by bare `capy`
    // before anything is written into it (dokployDiscovery.ts `syncFolder`), after this one in the working directory.
    await gateFirst(gate);

    if (mod.precheck) mod.precheck();

    // Discover matching services instead of importing one named resource.
    // Checked BEFORE `resolveContext()` below, not after: `resolveContext`
    // exits "No keep.lock found" outside an already-initialized project, but
    // discovery's whole point is running from exactly the opposite — an
    // uninitialized clone, or a parent folder of several repos, neither of
    // which has (or needs) a keep.lock yet. Discovery gets its OWN, lighter
    // context instead: org + auth + serviceClient only, no project key, no
    // `.env` decrypt — see `resolveDiscoveryContext`'s own doc.
    if (effective.discover && mod.discover) {
      if (!mod.reportDiscovery) throw new Error('Discovery reporter missing for ' + mod.name);
      // Discover mode (Vince, 2026-10-03): ALWAYS prints exactly what
      // `--json` prints, in a terminal or not, and never prompts — every
      // choice comes from flags (`--base-url`, `--yes`, …) or is refused
      // with a code.
      const discoveryOpts: ConnectOpts = { ...effective, json: true, nonTty: true };
      const discoveryCtx = await resolveDiscoveryContext(this.devMode);
      return await this.executeDiscovery(mod, provider, discoveryCtx, discoveryOpts);
    }

    const ctx = await resolveContext({ devMode: this.devMode, dryRun: effective.dryRun === true, gate });

    // Import-kind connectors (CAP-662: `dokploy`) pull MANY variables in one
    // run rather than linking one existing one, so they skip the var-picking
    // and live-mode questions below entirely — they never apply to a pull.
    if (mod.kind === 'import') {
      return await this.executeImport(mod, provider, ctx, effective);
    }

    const { varName, value, entry, also } = await mod.connect(ctx, effective);

    // Belt-and-suspenders: if a provider returned mode:'live' (e.g. via an
    // interactive prompt rather than --live), still refuse in dev mode.
    if (this.devMode && entry.mode === 'live') {
      console.error('\n  Live mode is not allowed in dev mode.');
      console.error('  Use the production `capy` binary against your real Capy service.\n');
      process.exit(1);
    }

    // Confirmation gate for live mode in prod: a human typing the account ID.
    // In assisted non-interactive mode we skip the typed echo — when connect
    // ran `stripe login`, completing that browser pairing is the human-presence
    // proof. The typed confirmation only runs in an interactive terminal.
    if (!this.devMode && entry.mode === 'live' && isInteractive(opts.nonTty)) {
      const ok = await confirmLiveAction({
        action: 'connect',
        varName,
        accountId: entry.account_id ?? '(unknown)',
        keyPrefix: entry.key_prefix ?? '(unknown)',
      });
      if (!ok) {
        console.log('  Cancelled.');
        // Nothing was written, and the command is over.
        process.exit(0);
      }
    }

    await writeAndSync(ctx, varName, value, {
      push: !opts.noPush,
      connector: entry,
      alsoConnect: also,
    });

    console.log('');
    if (opts.noPush) {
      // Say what moved AND what did not. The old wording — "wrote VAR to .env"
      // — described a value write that no longer happens, and a success line
      // that overstates its own reach is how a user learns the wrong model of
      // the command.
      console.log(`  ✓ ${B(varName)} is now managed by ${B(provider)} (not pushed).`);
      console.log(
        opts.subStep
          ? '  Its value is unchanged — rotating it now.'
          : `  Its value is unchanged. Run ${B('capy push')} to share the link with teammates.`,
      );
      console.log('');
    } else {
      console.log(`  ✓ ${B(varName)} is now managed by ${B(provider)} (branch: ${ctx.branch}).`);
      // Inside `capy rotate` the usual next step IS what is already running,
      // and telling someone to run the command they are inside is how a flow
      // reads as a loop.
      console.log(
        opts.subStep
          ? '  Its value is unchanged — rotating it now.'
          : `  Its value is unchanged — run ${B(`capy rotate ${varName}`)} to replace it.`,
      );
      console.log('');
    }

    return { linked: true };
  }

  /**
   * `capy connect <import-connector>` — pulls the provider's variables into
   * `.env` in one pass, then reports (`--json` or the terminal).
   *
   * Names and codes only, everywhere — never a value. `outcome.imported`
   * carries the actual values (needed for the write below); every printed or
   * JSON line below maps it down to `.varName` before it is ever rendered.
   */
  private async executeImport(
    mod: ConnectorModule,
    provider: string,
    ctx: ResolvedContext,
    opts: ConnectOpts,
  ): Promise<{ linked: boolean }> {
    const outcome = await mod.import!(ctx, opts);
    const label = mod.displayName ?? mod.name;

    if (!outcome.ok) {
      const exitCodeForRefusalCode = refusalStatusFor(mod);
      // A refusal that asks a question always answers in JSON: the elicitation is only there (spec 3l).
      printFailure(outcome, !!opts.json || outcome.elicitation !== undefined);
      process.exitCode = exitCodeForRefusalCode(outcome.code);
      return { linked: false };
    }

    // Vince's rule: a dry run changes nothing. Under `opts.dryRun`,
    // `outcome.imported`/`outcome.cleared` are a PLAN (what a real run
    // WOULD import/clear) — never actually written, locally or to Capy.
    const dryRun = !!opts.dryRun;

    // Under `--json`, stdout must be exactly one JSON object.
    // `writeImportOutcome` never auto-commits keep.lock and never prints
    // anything itself, so there is nothing left for a `quiet` flag to
    // suppress here.
    const { wrote } = await writeImportOutcome(ctx, outcome, { push: !opts.noPush, dryRun });
    const pushed = !opts.noPush && wrote;
    const cleared = outcome.cleared ?? [];
    const placeholders = outcome.placeholders ?? [];
    const kept = outcome.kept ?? [];
    const hasChange = outcome.imported.length > 0 || cleared.length > 0 || placeholders.length > 0;

    if (opts.json) {
      console.log(
        JSON.stringify({
          ok: true,
          dryRun,
          provider,
          ...(outcome.source ? { source: outcome.source } : {}),
          // Additive, application-only back-compat — see `ImportOutcome.applicationId`.
          ...(outcome.applicationId !== undefined ? { applicationId: outcome.applicationId } : {}),
          imported: outcome.imported.map((e) => e.varName),
          ...(outcome.replacedNames ? { replacedNames: outcome.replacedNames } : {}),
          ...(outcome.cleared ? { cleared: outcome.cleared } : {}),
          unchanged: outcome.unchanged,
          ...(outcome.wouldAsk ? { wouldAsk: outcome.wouldAsk } : {}),
          skipped: outcome.skipped,
          // Names Vercel has but will not give back: recorded with no value (names and codes only).
          ...(outcome.placeholders ? { placeholders: placeholdersReport(outcome.placeholders) } : {}),
          // Names Vercel will not give back where Capy already has a value: left untouched (names and codes only).
          ...(outcome.kept ? { kept: keptReport(outcome.kept) } : {}),
          warnings: outcome.warnings,
          pushed,
        }),
      );
      return { linked: wrote };
    }

    console.log('');
    if (dryRun) console.log('  Dry run — nothing written.');
    if (!hasChange) {
      console.log(dryRun ? '  Nothing to import.' : '  Nothing new to import.');
    } else if (dryRun) {
      if (outcome.imported.length > 0) {
        console.log(`  Would import ${outcome.imported.map((e) => B(e.varName)).join(', ')} from ${label}.`);
      }
      if (cleared.length > 0) {
        console.log(`  Would clear: ${cleared.join(', ')}`);
      }
    } else {
      if (outcome.imported.length > 0) {
        console.log(
          `  ✓ Imported ${outcome.imported.map((e) => B(e.varName)).join(', ')} from ${label}` +
            `${pushed ? ' and pushed' : ' (not pushed)'}.`,
        );
      } else if (cleared.length > 0) {
        console.log(`  ✓ Cleared from ${label}${pushed ? ' and pushed' : ' (not pushed)'}.`);
      }
      if (cleared.length > 0) {
        console.log(`  Cleared: ${cleared.join(', ')}`);
      }
    }
    if (outcome.replacedNames && outcome.replacedNames.length > 0) {
      console.log(`  Replaced: ${outcome.replacedNames.join(', ')}`);
    }
    if (outcome.unchanged.length > 0) {
      console.log(`  Unchanged (already matched locally): ${outcome.unchanged.join(', ')}`);
    }
    if (outcome.wouldAsk && outcome.wouldAsk.length > 0) {
      console.log(`  Conflicts (would ask): ${outcome.wouldAsk.join(', ')}`);
    }
    if (placeholders.length > 0) {
      // COPY-FLAG: new user-facing string, minimal/neutral wording.
      console.log(`  ${dryRun ? 'Would record' : 'Recorded'} with no value yet: ${placeholders.map((p) => `${p.name} (${p.code})`).join(', ')}`);
      console.log(`  Set one with: ${placeholderSetCommand('NAME')}`); // COPY-FLAG
    }
    if (kept.length > 0) {
      // COPY-FLAG: new user-facing string, minimal/neutral wording.
      console.log(`  Kept the Capy value for ${kept.length} name(s) ${label} will not return: ${kept.map((k) => `${k.name} (${k.reason})`).join(', ')}`);
    }
    if (outcome.skipped.length > 0) {
      console.log(`  Skipped: ${outcome.skipped.map((s) => `${s.name} (${s.code})`).join(', ')}`);
    }
    for (const w of outcome.warnings) {
      console.log(`  ⚠ ${w.code}: ${w.names.join(', ')}`);
    }
    console.log('');
    return { linked: wrote };
  }

  /**
   * `capy connect <provider> --discover` reports the plan
   * (names/counts only, never a value), then — for a real, confirmed,
   * non-empty run — what was actually written.
   */
  private async executeDiscovery(
    mod: ConnectorModule,
    provider: string,
    ctx: DiscoveryContext,
    opts: ConnectOpts,
  ): Promise<{ linked: boolean }> {
    const outcome = await mod.discover!(ctx, opts);

    if (!outcome.ok) {
      const exitCodeForRefusalCode = refusalStatusFor(mod);
      // A refusal that asks a question always answers in JSON: the elicitation is only there (spec 3l).
      printFailure(outcome, !!opts.json || outcome.elicitation !== undefined);
      process.exitCode = exitCodeForRefusalCode(outcome.code);
      return { linked: false };
    }

    const { linked, exitCode: failedExit } = mod.reportDiscovery!(outcome, opts, provider);
    if (failedExit !== undefined) process.exitCode = failedExit;
    return { linked };
  }
}

/**
 * Block the call until the user types the account_id exactly. Returns true
 * on confirm, false on any mismatch / cancel. Prod live-mode actions only.
 */
export async function confirmLiveAction(args: {
  action: 'connect' | 'rotate';
  varName: string;
  accountId: string;
  keyPrefix?: string;
}): Promise<boolean> {
  const { action, varName, accountId, keyPrefix } = args;
  console.log('');
  console.log(`  \x1b[31m⚠⚠⚠ LIVE MODE — REAL STRIPE ACCOUNT\x1b[0m`);
  console.log('');
  console.log(`    Account:  ${accountId}`);
  console.log(`    Action:   ${action} ${varName}`);
  if (keyPrefix) console.log(`    Key type: ${keyPrefix}…`);
  console.log('');
  console.log('  This affects real customers and real money. Source-A rotation re-runs');
  console.log('  `stripe login`, which invalidates your existing live key IMMEDIATELY —');
  console.log('  anything currently using it will start failing within seconds.');
  console.log('');

  const inquirer = (await import('inquirer')).default;
  const { typed } = await inquirer.prompt([
    {
      type: 'input',
      name: 'typed',
      message: `Type the account ID to confirm (${accountId}):`,
    },
  ]);
  return typed === accountId;
}
