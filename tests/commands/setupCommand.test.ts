/**
 * `capy setup` (CAP-891): the order of the steps, where it stops, and that every stop names `capy setup` as the
 * command to run next. The steps themselves (pairing, the folder, the agent instructions) have their own tests; here
 * they are stand-ins that record what was asked of them. Nothing is prefilled for the human: a stop is passed on as it is.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { asSetupCommand, discoveryCard, forSetup, setupCommand, setupOutcome, type FolderOutcome, type LinkedFolder, type PendingPair, type SetupCommandOptions, type SetupDeps } from '../../src/commands/setupCommand';
import type { PairAgentOutcome } from '../../src/commands/pairAgentCommand';
import type { Refusal } from '../../src/commands/refusal';
import { CATALOG, type Discovery } from '../../src/core/discovery/scan';
import { DISCOVERY_COPY } from '../../src/core/discovery/findings';
import { CapyError, ERROR_CODES } from '../../src/types/index';

const INTENT = { title: 'Set up Capy for the web app', description: 'Encrypt its .env and link it to a Capy project.' } as const;
const OPTIONS: SetupCommandOptions = { answers: {}, intent: INTENT };

const NOT_SIGNED_IN: Refusal = { code: ERROR_CODES.AUTH_FAILED, message: 'Not authenticated. Run `capy --remote` to sign in from another device.', exitCode: 1, extra: { reason: 'no_session', next_command: 'capy --remote' } };

const LINK: Refusal = {
  code: ERROR_CODES.PAIR_APPROVAL_PENDING,
  message: 'Waiting for approval.',
  exitCode: 3,
  extra: { elicitation: { kind: 'link', url: 'https://keep.example/pair/abc', code: 'ABCD', purpose: 'p', expires_at: 'soon', answer: { wait: 'capy pair --wait' } } },
};

const CODE_FORM: Refusal = {
  code: ERROR_CODES.PAIR_CODE_REQUIRED,
  message: 'Approved in Keep.',
  exitCode: 3,
  extra: { elicitation: { kind: 'form', fields: [{ name: 'code' }], answer: { rerun: 'capy pair --wait --code <code>' } } },
};

const FOLDER_FORM: Refusal = {
  code: ERROR_CODES.INIT_INPUT_REQUIRED,
  message: 'Questions left.',
  exitCode: 3,
  extra: { elicitation: { kind: 'form', fields: [{ name: 'project' }], answer: { rerun: 'capy --org org_1 --project <project> --json' } } },
};

const CREATED = { ok: true, created: true, org: { id: 'org_1', name: 'Acme' }, project: { id: 'p_1', name: 'web' }, branch: { name: 'development', protected: false }, pushed: 2, env_found: true };

const paired: PairAgentOutcome = { kind: 'done', body: { ok: true, user_id: 'u_1', paired: true, keys: 'installed' } };

const LINKED: LinkedFolder = { organizationId: 'org_1', projectId: 'p_1', projectName: 'web', activeBranch: 'main' };

interface Stand {
  /** `true` is a pairing that is waiting. */
  readonly pending?: boolean | PendingPair;
  readonly folder?: readonly FolderOutcome[];
  readonly pair?: readonly PairAgentOutcome[];
  readonly linked?: readonly LinkedFolder[];
  /** What the session check answers, in order: a refusal, or undefined for "signed in". */
  readonly session?: readonly (Refusal | undefined)[];
  readonly agentsFiles?: SetupDeps['agentsFiles'];
  readonly localOnly?: boolean;
  readonly pendingIntent?: { readonly title?: string; readonly description?: string };
}

/** Stand-in steps. Each answers from its list in order (the last answer repeats); `calls` is what was asked. */
function deps(over: Stand) {
  const calls: string[] = [];
  const intents: unknown[] = [];
  const count = (prefix: string) => calls.filter((c) => c.startsWith(prefix)).length;
  const at = <T,>(list: readonly T[], index: number): T => list[Math.min(index, list.length - 1)] as T;
  let pending: PendingPair = over.pending === true ? 'waiting' : over.pending === false || over.pending === undefined ? 'none' : over.pending;
  const made: SetupDeps = {
    localOnly: () => over.localOnly === true,
    pendingPair: () => pending,
    pendingIntent: () => over.pendingIntent,
    pair: async (step) => {
      const answer = at(over.pair ?? [paired], count('pair'));
      intents.push(step.intent);
      calls.push(`pair ${step.wait ? 'wait' : 'start'}${step.code === undefined ? '' : ` code=${step.code}`}${step.noRenew === true ? ' no-renew' : ''}`);
      // As the real wait does: a pairing the service says is gone is dropped (CAP-902).
      if (answer.kind === 'refusal' && answer.refusal.code === ERROR_CODES.PAIR_EXPIRED) pending = 'none';
      return answer;
    },
    folder: async (answers) => {
      const answer = at(over.folder ?? [{ kind: 'done', result: CREATED }], count('folder'));
      calls.push(answers === undefined ? 'folder' : `folder name=${answers.name} branch=${answers.branch} protected=${answers.protectedAnswer}`);
      return answer;
    },
    linked: async () => at(over.linked ?? [LINKED], count('linked-read')),
    session: async (orgId) => {
      const answer = at(over.session ?? [undefined], count('session'));
      calls.push(`session org=${orgId}`);
      return answer;
    },
    agentsFiles: over.agentsFiles ?? ((apply) => {
      calls.push(`agents apply=${apply}`);
      return [{ path: 'AGENTS.md', action: 'created' }, { path: 'CLAUDE.md', action: 'unchanged' }];
    }),
    discovery: () => DISCOVERY,
  };
  return { made, calls, intents };
}

const DISCOVERY: Discovery = {
  catalog_version: 1,
  services: [{ provider: 'stripe', label: 'Stripe', variables: [{ name: 'STRIPE_SECRET_KEY', in_env: true, read_in: [] }], packages: [], status: 'discovered', next: 'capy connect stripe' }],
  unmapped: [],
  infrastructure: [],
  scanned: { files: 1, truncated: false, names_capped: false },
};

describe('the agent\'s intent for the unlock request (CAP-925)', () => {
  const signedOut = () => deps({ folder: [{ kind: 'refusal', refusal: NOT_SIGNED_IN }], pair: [{ kind: 'refusal', refusal: LINK }] });

  test('a new pairing is sent the typed --title and --description, trimmed, for Keep to show the human', async () => {
    const { made, calls, intents } = signedOut();
    await setupOutcome({ ...OPTIONS, intent: { title: '  Set up Capy  ', description: ' Link this folder. ' } }, made);
    expect(calls).toEqual(['folder', 'pair start']);
    expect(intents).toEqual([{ title: 'Set up Capy', description: 'Link this folder.' }]);
  });

  test('with no intent, no pairing starts: SETUP_INTENT_REQUIRED, with the rerun that adds it (and the --folder answered)', async () => {
    for (const intent of [undefined, { title: '  ', description: '' }]) {
      const { made, calls } = signedOut();
      const outcome = await setupOutcome({ answers: { folder: 'my-api' }, ...(intent === undefined ? {} : { intent }) }, made);
      expect(calls).toEqual(['folder']);
      if (outcome.kind !== 'refusal') throw new Error('expected a refusal');
      expect(outcome.refusal).toMatchObject({
        code: ERROR_CODES.SETUP_INTENT_REQUIRED,
        exitCode: 1,
        extra: { next_command: 'capy setup --folder my-api --title <title> --description <description> --json', fields: ['title', 'description'] },
      });
      // Asked of the agent, never of the human: no elicitation.
      expect(outcome.refusal.extra?.elicitation).toBeUndefined();
    }
  });

  test('the rerun repeats every folder answer the agent typed, not only --folder', async () => {
    const { made } = signedOut();
    const outcome = await setupOutcome({ answers: { folder: 'My App', org: 'acme', project: 'web', branch: 'main', shareAnswer: 'no' } }, made);
    if (outcome.kind !== 'refusal') throw new Error('expected a refusal');
    expect(outcome.refusal.extra?.next_command).toBe("capy setup --folder 'My App' --org acme --project web --branch main --share-setup no --title <title> --description <description> --json");
  });

  test('when every link ran out, the human\'s yes to starting again carries the intent the pairing was started with', async () => {
    const expired: Refusal = {
      code: ERROR_CODES.PAIR_EXPIRED,
      message: 'expired',
      exitCode: 3,
      extra: { elicitation: { kind: 'confirm', question: 'Start again with a new link?', answer: { yes: 'capy pair --json' } } },
    };
    const { made, intents } = deps({ pending: true, pendingIntent: { title: "Set up Capy's web app", description: 'Link it.' }, folder: [{ kind: 'refusal', refusal: NOT_SIGNED_IN }], pair: [{ kind: 'refusal', refusal: expired }] });
    const outcome = await setupOutcome({ answers: { folder: 'my-api' } }, made);
    expect(intents).toEqual([undefined]);
    if (outcome.kind !== 'refusal') throw new Error('expected a refusal');
    expect(elicitationAnswer(outcome.refusal)).toEqual({ yes: "capy setup --title 'Set up Capy'\\''s web app' --description 'Link it.' --folder my-api --json" });
  });

  test('either part alone is enough', async () => {
    const { made, intents } = signedOut();
    await setupOutcome({ answers: {}, intent: { title: 'Set up Capy' } }, made);
    expect(intents).toEqual([{ title: 'Set up Capy' }]);
  });

  test('a pairing already waiting keeps the intent it started with: the wait needs none, and is sent none', async () => {
    const { made, calls, intents } = deps({ pending: true, folder: [{ kind: 'refusal', refusal: NOT_SIGNED_IN }], pair: [{ kind: 'refusal', refusal: CODE_FORM }] });
    const outcome = await setupOutcome({ answers: {} }, made);
    expect(calls).toEqual(['folder', 'pair wait']);
    expect(intents).toEqual([undefined]);
    expect(outcome.kind).toBe('refusal');
  });

  test('someone signed in already needs no intent', async () => {
    const { made, calls } = deps({});
    const outcome = await setupOutcome({ answers: {} }, made);
    expect(calls).not.toContain('pair start');
    expect(outcome.kind).toBe('done');
  });
});

const elicitationAnswer = (r: Refusal) => (r.extra?.elicitation as { answer: Record<string, string> }).answer;

describe('asSetupCommand', () => {
  test('the pairing wait, the pairing code and the folder answers all become capy setup', () => {
    expect(asSetupCommand('capy pair --wait', 'capy')).toBe('capy setup --json');
    expect(asSetupCommand('capy pair --wait --json', 'capy')).toBe('capy setup --json');
    expect(asSetupCommand('capy pair --wait --code <code> --json', 'capy')).toBe('capy setup --code <code> --json');
    expect(asSetupCommand('capy pair --wait --code <code>', 'capy')).toBe('capy setup --code <code> --json');
    // CAP-913: starting again after the last link expired is setup again.
    expect(asSetupCommand('capy pair --json', 'capy')).toBe('capy setup --json');
    // CAP-1039: a sign-in grant's answers name capy --remote; setup answers them the same way.
    expect(asSetupCommand('capy --remote --wait --json', 'capy')).toBe('capy setup --json');
    expect(asSetupCommand('capy --remote --wait --code <code> --json', 'capy')).toBe('capy setup --code <code> --json');
    expect(asSetupCommand('capy --remote --json', 'capy')).toBe('capy setup --json');
    expect(asSetupCommand('capy --org org_1 --project <project> --json', 'capy')).toBe('capy setup --org org_1 --project <project> --json');
    expect(asSetupCommand('capy-staging --env-path apps/web/.env --name <name> --json', 'capy-staging')).toBe('capy-staging setup --env-path apps/web/.env --name <name> --json');
  });

  test('any other command is left as it is', () => {
    expect(asSetupCommand('capy project restore web --yes', 'capy')).toBe('capy project restore web --yes');
  });

  test('a refusal with no elicitation is left as it is', () => {
    const plain: Refusal = { code: 'X', message: 'm', exitCode: 1 };
    expect(forSetup(plain, 'capy')).toBe(plain);
  });
});

const OFF = { discoverAnswer: 'no', deploymentsAnswer: 'no' } as const;

describe('setupOutcome', () => {
  test('signed in, questions answered: folder, agent instructions, then the finished setup with discovery', async () => {
    const { made, calls } = deps({});
    const outcome = await setupOutcome(OPTIONS, made);
    expect(calls).toEqual(['folder', 'agents apply=true']);
    expect(outcome).toEqual({
      kind: 'done',
      result: {
        ok: true,
        setup: 'complete',
        created: true,
        org: { id: 'org_1', name: 'Acme' },
        project: { id: 'p_1', name: 'web' },
        branch: { name: 'development', protected: false },
        pushed: 2,
        env_found: true,
        agents_files: [{ path: 'AGENTS.md', action: 'created' }, { path: 'CLAUDE.md', action: 'unchanged' }],
        // CAP-971: discovery is the agent's: the scan is only its suggestions, and the summary comes from its findings.
        discover: {
          instructions: DISCOVERY_COPY.instructions('capy summary --findings - --json', { services: true, deployments: true }),
          command: 'capy summary --findings - --json',
          variables: [],
          suggestions: DISCOVERY,
        },
      },
    });
  });

  test('CAP-971: the discovery step hands the agent the project\'s names, so it never opens the .env', async () => {
    const { made } = deps({});
    const outcome = await setupOutcome(OPTIONS, { ...made, envNames: () => ['STRIPE_SECRET_KEY', 'APP_NAME'] });
    if (outcome.kind !== 'done') throw new Error('expected done');
    expect((outcome.result.discover as { variables: string[] }).variables).toEqual(['APP_NAME', 'STRIPE_SECRET_KEY']);
    expect(outcome.result.summary_display).toBeUndefined();
  });

  test('CAP-971: with nothing to discover, setup carries the summary itself, every name under Other', async () => {
    const { made } = deps({});
    const outcome = await setupOutcome({ ...OPTIONS, answers: OFF }, { ...made, envNames: () => ['STRIPE_SECRET_KEY'] });
    if (outcome.kind !== 'done') throw new Error('expected done');
    expect(outcome.result.discover).toBeUndefined();
    expect(outcome.result.summary).toEqual({ project: 'web', org: 'Acme', branch: 'development', variable_count: 1, services: [], other: ['STRIPE_SECRET_KEY'], deployments: [] });
    expect(outcome.result.summary_display).toBe('### Project Summary\n\n**web** · Acme · development · 1 variable\n\n**Detected services**\n\n| Service | Variables |\n| --- | --- |\n| Other | 1 variable |\n\n**Detected Deployment Targets**\n\nNo deployment found.');
  });

  test('CAP-981: setup writes no summary file; the summary is shown, never stored', async () => {
    const { made } = deps({});
    const outcome = await setupOutcome({ ...OPTIONS, answers: OFF }, { ...made, envNames: () => ['STRIPE_SECRET_KEY'] });
    if (outcome.kind !== 'done') throw new Error('expected done');
    expect('summary_path' in outcome.result).toBe(false);
    expect(String(outcome.result.summary_display)).not.toContain('See full summary');
  });

  test('CAP-952: names that cannot be read leave the summary empty, and setup still finishes', async () => {
    const { made } = deps({});
    const outcome = await setupOutcome(OPTIONS, { ...made, envNames: () => { throw new Error('unreadable'); } });
    expect(outcome.kind).toBe('done');
  });

  test('a code with a pairing waiting: the pairing is finished with that code first, then the folder', async () => {
    const { made, calls } = deps({ pending: true });
    const outcome = await setupOutcome({ ...OPTIONS, code: ' ABCD ' }, made);
    expect(calls).toEqual(['pair wait code=ABCD', 'folder', 'agents apply=true']);
    expect(outcome.kind).toBe('done');
  });

  test('a wrong code stops there, and the form reruns capy setup --code', async () => {
    const { made, calls } = deps({ pending: true, pair: [{ kind: 'refusal', refusal: { ...CODE_FORM, code: ERROR_CODES.PAIR_CODE_MISMATCH } }] });
    const outcome = await setupOutcome({ ...OPTIONS, code: 'ZZZZ' }, made);
    expect(calls).toEqual(['pair wait code=ZZZZ']);
    if (outcome.kind !== 'refusal') throw new Error('expected a refusal');
    expect(outcome.refusal.code).toBe(ERROR_CODES.PAIR_CODE_MISMATCH);
    expect(outcome.refusal.exitCode).toBe(3);
    expect(elicitationAnswer(outcome.refusal)).toEqual({ rerun: 'capy setup --code <code> --json' });
  });

  test('a code with no pairing waiting was used already: the rerun goes straight to the folder', async () => {
    const { made, calls } = deps({ pending: false });
    await setupOutcome({ ...OPTIONS, code: 'ABCD' }, made);
    expect(calls).toEqual(['folder', 'agents apply=true']);
  });

  test('nobody signed in: a pairing starts and its link waits on capy setup', async () => {
    const { made, calls } = deps({ folder: [{ kind: 'refusal', refusal: NOT_SIGNED_IN }], pair: [{ kind: 'refusal', refusal: LINK }] });
    const outcome = await setupOutcome(OPTIONS, made);
    expect(calls).toEqual(['folder', 'pair start']);
    if (outcome.kind !== 'refusal') throw new Error('expected a refusal');
    expect(outcome.refusal.code).toBe(ERROR_CODES.PAIR_APPROVAL_PENDING);
    expect(elicitationAnswer(outcome.refusal)).toEqual({ wait: 'capy setup --json' });
    // The link itself is the pairing's own, untouched.
    expect((outcome.refusal.extra?.elicitation as { url: string; code: string }).url).toBe('https://keep.example/pair/abc');
  });

  test('nobody signed in and a pairing already waiting: it is waited on, never replaced', async () => {
    const { made, calls } = deps({ pending: true, folder: [{ kind: 'refusal', refusal: NOT_SIGNED_IN }], pair: [{ kind: 'refusal', refusal: CODE_FORM }] });
    const outcome = await setupOutcome(OPTIONS, made);
    expect(calls).toEqual(['folder', 'pair wait']);
    if (outcome.kind !== 'refusal') throw new Error('expected a refusal');
    expect(elicitationAnswer(outcome.refusal)).toEqual({ rerun: 'capy setup --code <code> --json' });
  });

  test('a pairing that completes inside the run goes on to the folder, once', async () => {
    const { made, calls } = deps({ pending: true, folder: [{ kind: 'refusal', refusal: NOT_SIGNED_IN }, { kind: 'done', result: CREATED }] });
    const outcome = await setupOutcome(OPTIONS, made);
    expect(calls).toEqual(['folder', 'pair wait', 'folder', 'agents apply=true']);
    expect(outcome.kind).toBe('done');
  });

  test('still not signed in after pairing: the refusal is passed on and no second pairing starts', async () => {
    const { made, calls } = deps({ folder: [{ kind: 'refusal', refusal: NOT_SIGNED_IN }] });
    const outcome = await setupOutcome(OPTIONS, made);
    expect(calls).toEqual(['folder', 'pair start', 'folder']);
    if (outcome.kind !== 'refusal') throw new Error('expected a refusal');
    expect(outcome.refusal.code).toBe(ERROR_CODES.AUTH_FAILED);
    expect(outcome.refusal.extra?.next_command).toBe('capy setup --json');
  });

  test('a sign-in failure pairing cannot fix (no next_command) starts no pairing', async () => {
    const offline: Refusal = { code: ERROR_CODES.AUTH_FAILED, message: 'offline', exitCode: 1, extra: { reason: 'network' } };
    const { made, calls } = deps({ folder: [{ kind: 'refusal', refusal: offline }] });
    const outcome = await setupOutcome(OPTIONS, made);
    expect(calls).toEqual(['folder']);
    expect(outcome).toEqual({ kind: 'refusal', refusal: offline });
  });

  test('folder questions left: the form is passed on and reruns capy setup with the same flags', async () => {
    const { made, calls } = deps({ folder: [{ kind: 'refusal', refusal: FOLDER_FORM }] });
    const outcome = await setupOutcome(OPTIONS, made);
    expect(calls).toEqual(['folder']);
    if (outcome.kind !== 'refusal') throw new Error('expected a refusal');
    expect(outcome.refusal.code).toBe(ERROR_CODES.INIT_INPUT_REQUIRED);
    expect(outcome.refusal.exitCode).toBe(3);
    expect(elicitationAnswer(outcome.refusal)).toEqual({ rerun: 'capy setup --org org_1 --project <project> --json' });
    expect((outcome.refusal.extra?.elicitation as { fields: unknown }).fields).toEqual([{ name: 'project' }]);
  });

  test('a folder the human chose is kept through pairing: the wait, the code and the sync name it again (CAP-909 review)', async () => {
    const withFolder: SetupCommandOptions = { answers: { folder: 'my-api' }, intent: INTENT };
    const link = deps({ folder: [{ kind: 'refusal', refusal: NOT_SIGNED_IN }], pair: [{ kind: 'refusal', refusal: LINK }] });
    const waiting = await setupOutcome(withFolder, link.made);
    if (waiting.kind !== 'refusal') throw new Error('expected a refusal');
    expect(elicitationAnswer(waiting.refusal)).toEqual({ wait: 'capy setup --folder my-api --json' });

    const code = deps({ pending: true, folder: [{ kind: 'refusal', refusal: NOT_SIGNED_IN }], pair: [{ kind: 'refusal', refusal: CODE_FORM }] });
    const asked = await setupOutcome(withFolder, code.made);
    if (asked.kind !== 'refusal') throw new Error('expected a refusal');
    expect(elicitationAnswer(asked.refusal)).toEqual({ rerun: 'capy setup --folder my-api --code <code> --json' });

    const dry = deps({ folder: [{ kind: 'refusal', refusal: NOT_SIGNED_IN }] });
    const stopped = await setupOutcome({ ...withFolder, dryRun: true }, dry.made);
    if (stopped.kind !== 'refusal') throw new Error('expected a refusal');
    expect(stopped.refusal.extra?.next_command).toBe('capy setup --folder my-api --title <title> --description <description> --json');

    const linked = deps({ folder: [{ kind: 'sync' }] });
    const done = await setupOutcome(withFolder, linked.made);
    if (done.kind !== 'done') throw new Error('expected a result');
    expect(done.result.next).toBe('capy --folder my-api --json');
  });

  test('a rerun that names its own --folder is left as it is', () => {
    expect(asSetupCommand('capy --folder <folder> --json', 'capy', 'api')).toBe('capy setup --folder <folder> --json');
    expect(asSetupCommand('capy pair --wait', 'capy', 'My App')).toBe("capy setup --folder 'My App' --json");
  });

  test('a folder that is a project already, signed in: the agent instructions and discovery, and the sync to run next', async () => {
    const { made, calls } = deps({ folder: [{ kind: 'sync', ignoredFlags: ['--name'] }] });
    const outcome = await setupOutcome(OPTIONS, made);
    expect(calls).toEqual(['folder', 'session org=org_1', 'agents apply=true']);
    if (outcome.kind !== 'done') throw new Error('expected a result');
    expect(outcome.result).toMatchObject({
      ok: true,
      setup: 'complete',
      created: false,
      already_set_up: true,
      org: { id: 'org_1' },
      project: { id: 'p_1', name: 'web' },
      branch: { name: 'main', protected: null },
      ignored_flags: ['--name'],
      next: 'capy --json',
    });
  });

  test('a cloned project on a machine that was never paired is not complete: pairing starts and nothing is written', async () => {
    const { made, calls } = deps({ folder: [{ kind: 'sync' }], session: [NOT_SIGNED_IN], pair: [{ kind: 'refusal', refusal: LINK }] });
    const outcome = await setupOutcome(OPTIONS, made);
    expect(calls).toEqual(['folder', 'session org=org_1', 'pair start']);
    if (outcome.kind !== 'refusal') throw new Error('expected a refusal');
    expect(outcome.refusal.code).toBe(ERROR_CODES.PAIR_APPROVAL_PENDING);
    expect(elicitationAnswer(outcome.refusal)).toEqual({ wait: 'capy setup --json' });
  });

  test('a signed-in account missing its organization keys gets one pairing approval', async () => {
    const missing = { ...NOT_SIGNED_IN, code: ERROR_CODES.ORG_KEYS_MISSING };
    const { made, calls } = deps({ folder: [{ kind: 'sync' }], session: [missing], pair: [{ kind: 'refusal', refusal: LINK }] });
    const outcome = await setupOutcome(OPTIONS, made);
    expect(calls).toEqual(['folder', 'session org=org_1', 'pair start']);
    expect(outcome).toMatchObject({ kind: 'refusal', refusal: { code: ERROR_CODES.PAIR_APPROVAL_PENDING } });
  });

  test('a cloned project and the code from Keep: the pairing is finished, the session is checked again, then it completes', async () => {
    const { made, calls } = deps({ pending: true, folder: [{ kind: 'sync' }] });
    const outcome = await setupOutcome({ ...OPTIONS, code: 'ABCD' }, made);
    expect(calls).toEqual(['pair wait code=ABCD', 'folder', 'session org=org_1', 'agents apply=true']);
    expect(outcome.kind).toBe('done');
  });

  test('a cloned project, signed out, with a pairing waiting: it is waited on, then the folder is read again', async () => {
    const { made, calls } = deps({ pending: true, folder: [{ kind: 'sync' }], session: [NOT_SIGNED_IN, undefined] });
    const outcome = await setupOutcome(OPTIONS, made);
    expect(calls).toEqual(['folder', 'session org=org_1', 'pair wait', 'folder', 'session org=org_1', 'agents apply=true']);
    expect(outcome.kind).toBe('done');
  });

  test('a linked folder that cannot reach the service is a refusal, never complete', async () => {
    const offline: Refusal = { code: ERROR_CODES.AUTH_FAILED, message: 'offline', exitCode: 1, extra: { reason: 'network' } };
    const { made, calls } = deps({ folder: [{ kind: 'sync' }], session: [offline] });
    const outcome = await setupOutcome(OPTIONS, made);
    expect(calls).toEqual(['folder', 'session org=org_1']);
    expect(outcome).toEqual({ kind: 'refusal', refusal: offline });
  });

  test('a setup that stopped half way is picked back up with the answers the folder kept, once', async () => {
    const half: LinkedFolder = { ...LINKED, pendingSetup: { branch: 'development', protected: true } };
    const { made, calls } = deps({ folder: [{ kind: 'sync' }, { kind: 'done', result: { ...CREATED, created: false, resumed: true } }], linked: [half] });
    const outcome = await setupOutcome(OPTIONS, made);
    expect(calls).toEqual(['folder', 'session org=org_1', 'folder name=web branch=development protected=yes', 'agents apply=true']);
    if (outcome.kind !== 'done') throw new Error('expected a result');
    expect(outcome.result).toMatchObject({ setup: 'complete', resumed: true, branch: { name: 'development' } });
  });

  test('a half-way setup whose resume fails is that refusal, never complete', async () => {
    const half: LinkedFolder = { ...LINKED, pendingSetup: { branch: 'development', protected: false } };
    const failed: Refusal = { code: 'BRANCH_CREATE_FAILED', message: 'no', exitCode: 1 };
    const { made, calls } = deps({ folder: [{ kind: 'sync' }, { kind: 'refusal', refusal: failed }], linked: [half] });
    const outcome = await setupOutcome(OPTIONS, made);
    expect(calls).toEqual(['folder', 'session org=org_1', 'folder name=web branch=development protected=no']);
    expect(outcome).toEqual({ kind: 'refusal', refusal: failed });
  });

  // CAP-902: the service may still hold the approval after the link ran out on this machine's clock, so the code is sent.
  test('a code with a pairing whose link ran out locally is still sent to it, and setup carries on', async () => {
    const { made, calls } = deps({ pending: 'expired' });
    const outcome = await setupOutcome({ ...OPTIONS, code: 'ABCD' }, made);
    expect(calls).toEqual(['pair wait code=ABCD no-renew', 'folder', 'agents apply=true']);
    expect(outcome.kind).toBe('done');
  });

  test('signed in, a code, and a pairing the service says is gone: it is dropped, no new link, and setup carries on', async () => {
    const gone: Refusal = { code: ERROR_CODES.PAIR_EXPIRED, message: 'expired', exitCode: 1 };
    const { made, calls } = deps({ pending: 'expired', pair: [{ kind: 'refusal', refusal: gone }] });
    const outcome = await setupOutcome({ ...OPTIONS, code: 'ABCD' }, made);
    expect(calls).toEqual(['pair wait code=ABCD no-renew', 'folder', 'agents apply=true']);
    expect(outcome.kind).toBe('done');
  });

  test('signed out with a pairing the service says is gone: the code is sent, it is dropped, and one new pairing starts', async () => {
    const gone: Refusal = { code: ERROR_CODES.PAIR_EXPIRED, message: 'expired', exitCode: 1 };
    const fresh: Refusal = { ...LINK, code: ERROR_CODES.PAIR_APPROVAL_PENDING };
    const { made, calls } = deps({ pending: 'expired', folder: [{ kind: 'refusal', refusal: NOT_SIGNED_IN }], pair: [{ kind: 'refusal', refusal: gone }, { kind: 'refusal', refusal: fresh }] });
    const outcome = await setupOutcome({ ...OPTIONS, code: 'ABCD' }, made);
    expect(calls).toEqual(['pair wait code=ABCD no-renew', 'folder', 'pair start']);
    if (outcome.kind !== 'refusal') throw new Error('expected a refusal');
    expect(outcome.refusal.code).toBe(ERROR_CODES.PAIR_APPROVAL_PENDING);
  });

  test('a dry run starts no pairing, writes no file and says so', async () => {
    const signedOut = deps({ pending: true, folder: [{ kind: 'refusal', refusal: NOT_SIGNED_IN }] });
    const stopped = await setupOutcome({ ...OPTIONS, code: 'ABCD', dryRun: true }, signedOut.made);
    expect(signedOut.calls).toEqual(['folder']);
    if (stopped.kind !== 'refusal') throw new Error('expected a refusal');
    expect(stopped.refusal.code).toBe(ERROR_CODES.AUTH_FAILED);
    // The run that pairs needs the agent's intent.
    expect(stopped.refusal.extra?.next_command).toBe('capy setup --title <title> --description <description> --json');

    const signedIn = deps({ folder: [{ kind: 'done', result: { ok: true, dry_run: true, org: { id: 'org_1', name: 'Acme' }, would_push: 2 } }] });
    const outcome = await setupOutcome({ ...OPTIONS, dryRun: true }, signedIn.made);
    expect(signedIn.calls).toEqual(['folder', 'agents apply=false']);
    if (outcome.kind !== 'done') throw new Error('expected a result');
    expect(outcome.result.setup).toBe('dry_run');
    expect(outcome.result.would_push).toBe(2);
    expect('dry_run' in outcome.result).toBe(false);
  });

  test('agent instructions that cannot be written end as a coded refusal', async () => {
    const { made } = deps({ agentsFiles: () => { throw new CapyError('AGENTS.md has a damaged Capy block.', ERROR_CODES.AGENTS_BLOCK_MALFORMED); } });
    const outcome = await setupOutcome(OPTIONS, made);
    if (outcome.kind !== 'refusal') throw new Error('expected a refusal');
    expect(outcome.refusal.code).toBe(ERROR_CODES.AGENTS_BLOCK_MALFORMED);
    expect(outcome.refusal.exitCode).toBe(1);
  });

  test('local-only mode is refused before any step, so a linked folder never reaches pairing', async () => {
    const { made, calls } = deps({ localOnly: true, pending: true, folder: [{ kind: 'sync' }], session: [NOT_SIGNED_IN] });
    const outcome = await setupOutcome({ ...OPTIONS, code: 'ABCD' }, made);
    expect(calls).toEqual([]);
    if (outcome.kind !== 'refusal') throw new Error('expected a refusal');
    expect(outcome.refusal.exitCode).toBe(1);
  });

  test('a folder step with nothing to say is a refusal', async () => {
    const { made, calls } = deps({ folder: [undefined] });
    const outcome = await setupOutcome(OPTIONS, made);
    expect(calls).toEqual(['folder']);
    expect(outcome.kind).toBe('refusal');
  });
});

describe('the Set up step in capy setup (CAP-936)', () => {
  const INFRA: Discovery = { ...DISCOVERY, unmapped: [{ name: 'DATABASE_URL', in_env: true, read_in: [] }] as never, infrastructure: [{ target: 'vercel', label: 'Vercel', found: ['vercel.json'], environments: [], adapters: ['vercel'], needs: 'A Vercel access token.' }] };

  test('skip (or "Not now"): nothing was created, so no agent instructions are written and nothing is discovered', async () => {
    const skipped = { ok: true, created: false, skipped: true, setup_choice: 'skip', message: 'Not set up.', org: { id: 'org_1', name: 'Acme' } };
    const { made, calls } = deps({ folder: [{ kind: 'done', result: skipped }] });
    const outcome = await setupOutcome({ ...OPTIONS, answers: { choice: 'skip' } }, made);
    if (outcome.kind !== 'done') throw new Error('expected done');
    expect(outcome.result).toMatchObject({ ok: true, setup: 'skipped', skipped: true, setup_choice: 'skip' });
    expect(outcome.result.agents_files).toBeUndefined();
    expect(outcome.result.discovery).toBeUndefined();
    expect(calls.some((c) => c.startsWith('agents'))).toBe(false);
  });

  test('the scope trims discovery: --discover no leaves services out, --deployments no leaves deployment targets out', async () => {
    const run = async (answers: SetupCommandOptions['answers']) => {
      const { made } = deps({});
      const outcome = await setupOutcome({ ...OPTIONS, answers }, { ...made, discovery: () => INFRA });
      if (outcome.kind !== 'done') throw new Error('expected done');
      return (outcome.result.discover as { suggestions: Discovery }).suggestions;
    };
    const all = await run({});
    expect(all.services).toHaveLength(1);
    expect(all.infrastructure).toHaveLength(1);
    const noServices = await run({ discoverAnswer: 'no' });
    expect(noServices.services).toEqual([]);
    expect(noServices.unmapped).toEqual([]);
    expect(noServices.infrastructure).toHaveLength(1);
    const noTargets = await run({ deploymentsAnswer: 'no' });
    expect(noTargets.services).toHaveLength(1);
    expect(noTargets.infrastructure).toEqual([]);
  });

  test('every command handed back repeats the Set up answers', async () => {
    const { made } = deps({ folder: [{ kind: 'refusal', refusal: FOLDER_FORM }] });
    const outcome = await setupOutcome({ ...OPTIONS, answers: { choice: 'import', discoverAnswer: 'no', deploymentsAnswer: 'yes' } }, made);
    if (outcome.kind !== 'refusal') throw new Error('expected a refusal');
    // The folder step's own rerun is rewritten to capy setup; the typed answers ride on intent-carrying reruns.
    expect(JSON.stringify(outcome.refusal)).toContain('capy setup');
  });
});

describe('the discovery step (CAP-971)', () => {
  test('its command runs in the folder the human chose, and a dry run hands back none', async () => {
    const { made } = deps({});
    const chosen = await setupOutcome({ ...OPTIONS, answers: { folder: 'apps/web' } }, made);
    if (chosen.kind !== 'done') throw new Error('expected done');
    expect((chosen.result.discover as { command: string }).command).toBe('capy summary --folder apps/web --findings - --json');
    const dry = await setupOutcome({ ...OPTIONS, dryRun: true }, made);
    if (dry.kind !== 'done') throw new Error('expected done');
    expect(dry.result.discover).toBeUndefined();
  });

  test('with services off, the agent is asked for deployments only', async () => {
    const { made } = deps({});
    const outcome = await setupOutcome({ ...OPTIONS, answers: { discoverAnswer: 'no' } }, made);
    if (outcome.kind !== 'done') throw new Error('expected done');
    expect((outcome.result.discover as { instructions: string }).instructions).toContain('Leave `services` empty');
  });
});

describe('setup asks only in Keep', () => {
  test('a dry run that reaches a question hands back no form to ask in chat: it says so and names the real command', async () => {
    const { made } = deps({ folder: [{ kind: 'refusal', refusal: FOLDER_FORM }] });
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await setupCommand({ ...OPTIONS, dryRun: true, answers: { folder: 'apps/web' } }, made);
      const printed = JSON.parse(String(log.mock.calls[0]![0])) as Record<string, unknown>;
      expect(printed).toMatchObject({ ok: true, setup: 'dry_run', created: false });
      expect(printed.elicitation).toBeUndefined();
      expect(printed.next_command).toBe(`capy setup --title '${INTENT.title}' --description '${INTENT.description}' --folder apps/web --json`);
    } finally {
      log.mockRestore();
    }
  });

  test('the Discover card holds only what Keep accepts: an .env name like A.old or A-B is left out, and an id has no underscore', () => {
    const catalog = { ...CATALOG, services: [{ id: 'sample_api', label: 'Sample', env: ['^SAMPLE_'] }] };
    const card = discoveryCard({ discovery: () => DISCOVERY, envNames: () => ['SAMPLE_KEY', 'SAMPLE_KEY.old', 'SAMPLE_KEY-B'] }, '/code/web', catalog);
    expect(card.services).toEqual([{ id: 'sample-api', label: 'Sample', names: ['SAMPLE_KEY'] }]);
  });

  test("Discover's yes still hands the agent its discovery: the summary waits for the agent's findings", async () => {
    const { made } = deps({});
    const outcome = await setupOutcome({ ...OPTIONS, answers: { manageAnswer: 'yes' } }, made);
    if (outcome.kind !== 'done') throw new Error('expected done');
    expect(outcome.result.discover).toBeDefined();
    expect(outcome.result.summary).toBeUndefined();
  });
});
