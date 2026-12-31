/** How runFlow connects to the save: real folders, sync, writer and stale refusals against the mock service. */
import { describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { SAVED_KEY_SOURCE } from '../../src/commands/connectors/shared';
import { KeyEnvironment } from '../../src/flow/connector';
import { createHarness, trackFixtureKeep, USER_ID } from '../helpers/pipedHarness';
import type { Case } from './runFlowSaveChild';

type Facts = Readonly<{ note?: unknown; noteThen?: unknown; held?: string; heldThen?: string; asked: readonly unknown[]; saved?: readonly string[]; stopped?: string; entry?: object; card?: unknown; keySaved?: unknown; read?: unknown; checked?: unknown; stored?: unknown; capy: object; folder: object }>;
const run = async (input: Case): Promise<Facts> => {
  const h = await createHarness();
  if (input.git) trackFixtureKeep(h.project);
  try {
    const child = spawn('bun', [join(import.meta.dir, 'runFlowSaveChild.ts'), h.root, h.projectKey, JSON.stringify(input)], { cwd: h.project,
      env: { ...process.env, HOME: h.home, USERPROFILE: h.home, CAPY_API_URL: h.apiUrl, CAPY_WEB_NO_OPEN: '1', CAPY_NO_AUTOCOMMIT: '1' } });
    const [out, err] = await Promise.all([text(child.stdout), text(child.stderr)]);
    const facts = out.split('\n').filter(line => line.startsWith('FACT ')).map(line => JSON.parse(line.slice(5)));
    if (!facts.some(fact => fact.capy) || (facts.some(fact => fact.saved) && facts.some(fact => fact.stopped))) throw Error(out + err);
    return { ...Object.assign({}, ...facts), asked: facts.flatMap(fact => fact.asked ?? []) };
  } finally {
    await h.dispose();
  }
};
const both = { A: 'old', OTHER: 'o' };
const row = (remote: string) => ['A', 'old', 'flow', remote];

describe.each([['a plain folder', false], ['a Git-shared folder', true]] as const)('saving a flow in %s', (_, git) => {
  const edit = (more: Partial<Case> = {}) => run({ git, action: 'edit', save: ['A'], ...more });
  const add = (more: Partial<Case> = {}) => run({ git, action: 'add', save: ['N'], ...more });

  test.concurrent('replaces only its own variable, and asks nobody', async () => {
    expect(await edit()).toEqual({ asked: [], saved: ['A'], capy: { A: 'flow', OTHER: 'o' }, folder: { A: 'flow', OTHER: 'o' } });
    expect(await edit({ during: { mate: { OTHER: 'mate' } } })).toMatchObject({ asked: [], saved: ['A'], capy: { A: 'flow', OTHER: 'mate' } });
  }, 60_000);

  test.concurrent('asks about a value someone else saved, before the save or just as it uploads', async () => {
    for (const during of [{ mate: { A: 'mate' } }, { race: { A: 'mate' } }])
      expect(await edit({ during, answers: [{ pick: 'remote' }] })).toEqual({ asked: [row('mate')], saved: [], capy: { A: 'mate', OTHER: 'o' }, folder: both });
    expect(await edit({ during: { mate: { A: 'mate' } }, answers: [{ pick: 'local' }] })).toMatchObject({ saved: ['A'], capy: { A: 'flow', OTHER: 'o' } });
    expect(await edit({ during: { mate: { A: 'mate' } }, answers: [{ pick: 'local', mate: { A: 'mate2' } }, { pick: 'remote' }] }))
      .toMatchObject({ asked: [row('mate'), row('mate2')], saved: [], capy: { A: 'mate2', OTHER: 'o' } });
    expect(await add({ during: { race: { N: 'mate' } }, answers: [{ pick: 'remote' }] }))
      .toMatchObject({ asked: [['N', null, 'flow', 'mate']], saved: [], capy: { ...both, N: 'mate' } });
  }, 60_000);

  test.concurrent('stops with everything as it was when the folder holds its own edit of a variable it saves', async () => {
    const stopped = { asked: [], stopped: 'SECRETS_CONFLICT' };
    const hand = { A: 'hand', OTHER: 'o' };
    expect(await edit({ during: { hand: { A: 'hand' } } })).toEqual({ ...stopped, capy: both, folder: hand });
    expect(await edit({ before: { hand: { A: 'hand' }, mate: { A: 'mate' } } })).toEqual({ ...stopped, capy: { A: 'mate', OTHER: 'o' }, folder: hand });
    expect(await edit({ save: ['A', 'OTHER'], during: { hand: { A: 'hand' }, mate: { A: 'mate' } } }))
      .toEqual({ ...stopped, capy: { A: 'mate', OTHER: 'o' }, folder: hand });
    expect(await add({ during: { hand: { N: 'hand' } } })).toEqual({ ...stopped, capy: both, folder: { ...both, N: 'hand' } });
    // Edited while the question is open.
    expect(await edit({ during: { mate: { A: 'mate' } }, answers: [{ pick: 'local', hand: { A: 'hand' } }] }))
      .toEqual({ asked: [row('mate')], stopped: 'SECRETS_CONFLICT', capy: { A: 'mate', OTHER: 'o' }, folder: hand });
  }, 60_000);

  test.concurrent('cancelling leaves the folder and Capy as they were', async () => {
    expect(await edit({ during: { hand: { OTHER: 'hand' }, mate: { A: 'mate' } }, answers: [{ pick: 'cancel' }] }))
      .toEqual({ asked: [row('mate')], stopped: 'DECLINED', capy: { A: 'mate', OTHER: 'o' }, folder: { A: 'old', OTHER: 'hand' } });
    // Asked twice, because Capy moved again meanwhile.
    expect(await edit({ during: { hand: { OTHER: 'hand' }, mate: { A: 'mate' } }, answers: [{ pick: 'local', mate: { A: 'mate2' } }, { pick: 'cancel' }] }))
      .toEqual({ asked: [row('mate'), row('mate2')], stopped: 'DECLINED', capy: { A: 'mate2', OTHER: 'o' }, folder: { A: 'old', OTHER: 'hand' } });
  }, 60_000);
});

const mailKey = { service: 'examplemail', label: 'Mail sandbox', environment: KeyEnvironment.Sandbox };

test('a copied key is saved in the project with a record of which saved key it is', async () => {
  const added = await run({ git: false, action: 'add', save: ['N'], copied: mailKey });
  expect(added).toMatchObject({ saved: ['N'], capy: { ...both, N: 'flow' }, folder: { ...both, N: 'flow' },
    entry: { provider: 'examplemail', label: 'Mail sandbox', source: SAVED_KEY_SOURCE, mode: 'sandbox', fingerprint: 'hidden' } });
}, 60_000);

test('a saved key is copied only while the catalog still allows it', async () => {
  const copy = (read: typeof mailKey) => run({ git: false, action: 'add', save: ['N'], read, copied: read });
  expect(await copy(mailKey)).toMatchObject({ read: mailKey, card: { artifact: 'connector', hash: 'h', saved: null }, saved: ['N'] });
  expect(await copy({ ...mailKey, service: 'boards' })).toMatchObject({ stopped: 'KEY_NOT_ALLOWED', capy: both, folder: both });
}, 60_000);

test('a key only the organization keeps is saved there, and never reaches a project', async () => {
  const ours = { ...mailKey, service: 'ours' };
  const nothing = { stopped: 'KEY_NOT_FOR_PROJECTS', capy: both, folder: both };
  expect(await run({ git: false, action: 'add', save: ['N'], setup: ours })).toMatchObject({ stored: [ours, 'flow', 'add'], capy: both, folder: both });
  expect(await run({ git: false, action: 'add', save: ['N', 'P'], setup: ours, keyVariable: 'N' })).toMatchObject(nothing);
  expect(await run({ git: false, action: 'add', save: ['N'], read: ours, copied: ours })).toMatchObject(nothing);
}, 60_000);

test('saving a key for the organization is checked first, and changes nothing in the project', async () => {
  const before = { by: 'someone', at: '2026-12-01T00:00:00.000Z' };
  for (const action of ['add', 'edit'] as const)
    expect(await run({ git: false, action, save: ['N'], setup: mailKey, saved: before })).toEqual({ asked: [], saved: ['N'],
      card: { artifact: 'connector', hash: 'h', saved: before }, keySaved: { by: USER_ID, at: '2026-12-28T00:00:00.000Z' },
      checked: [mailKey, action], stored: [mailKey, 'flow', action], project: both, capy: both, folder: both });
  expect(await run({ git: false, action: 'add', save: ['N'], setup: { ...mailKey, service: 'boards' } }))
    .toEqual({ asked: [], stopped: 'KEY_NOT_ALLOWED', capy: both, folder: both });
}, 60_000);

test('one flow saves the key in the project and then for the organization, and cancelling saves it in neither', async () => {
  const flow = { git: false, action: 'add', save: ['N', 'P'], setup: mailKey, keyVariable: 'N' } as const;
  const after = { ...both, N: 'flow', P: 'flow' };
  const note = { provider: 'examplemail', label: 'Mail sandbox', source: 'saved-key', mode: 'sandbox' };
  expect(await run(flow)).toMatchObject({ saved: ['N', 'P'], keySaved: { by: USER_ID }, stored: [mailKey, 'flow', 'add'], project: after, noteThen: null, capy: after, folder: after,
    note, entry: note });
  const cancelled = await run({ ...flow, during: { mate: { N: 'mate' } }, answers: [{ pick: 'cancel' }] });
  expect(cancelled).toMatchObject({ asked: [['N', null, 'flow', 'mate']], stopped: 'DECLINED', capy: { N: 'mate' } });
  expect(cancelled.stored).toBeUndefined();
  // The project has it, so the flow says what was saved and why the rest wasn't.
  expect(await run({ ...flow, storeFails: true })).toMatchObject({ saved: ['N', 'P'], keyFailed: 'NETWORK_ERROR', capy: after, note: null });
  // The note changes nothing else, and is left out when someone changed the variable in the meantime.
  const noted = await run(flow);
  expect(noted.heldThen).toBeString();
  expect(noted.held).toBe(noted.heldThen);
  expect(await run({ ...flow, between: { N: 'mate' } })).toMatchObject({ saved: ['N', 'P'], capy: { ...after, N: 'mate' }, note: null });
  // Replacing it: the old note goes with the old value, and comes back only once the organization has the new one.
  const replace = { ...flow, action: 'edit', save: ['A'], keyVariable: 'A', noted: mailKey } as const;
  expect(await run(replace)).toMatchObject({ saved: ['A'], noteThen: null, note, capy: { A: 'flow' } });
  expect(await run({ ...replace, storeFails: true })).toMatchObject({ saved: ['A'], keyFailed: 'NETWORK_ERROR', note: null, capy: { A: 'flow' } });
  // The person keeps someone else's value: the organization gets the pasted key, and the project doesn't say it uses it.
  expect(await run({ ...flow, during: { mate: { N: 'mate' } }, answers: [{ pick: 'remote' }] }))
    .toMatchObject({ saved: ['P'], stored: [mailKey, 'flow', 'add'], capy: { N: 'mate', P: 'flow' }, note: null });
  const alone = { ...flow, save: ['N'] } as const;
  expect(await run({ ...alone, during: { mate: { N: 'mate' } }, answers: [{ pick: 'remote' }] }))
    .toMatchObject({ saved: [], stored: [mailKey, 'flow', 'add'], capy: { N: 'mate' }, note: null });
  expect(await run({ ...replace, during: { mate: { A: 'mate' } }, answers: [{ pick: 'remote' }] }))
    .toMatchObject({ saved: [], stored: [mailKey, 'flow', 'edit'], capy: { A: 'mate' }, note: null });
  expect(await run({ ...replace, save: ['A', 'OTHER'], during: { mate: { A: 'mate' } }, answers: [{ pick: 'remote' }] }))
    .toMatchObject({ saved: ['OTHER'], stored: [mailKey, 'flow', 'edit'], capy: { A: 'mate', OTHER: 'flow' }, note: null });
  expect(await run({ ...flow, action: 'edit' })).toMatchObject({ stopped: 'VARIABLE_MISSING', capy: both });
}, 60_000);

test('in a plain folder an edit of another variable is saved with the flow, even when someone else saves too', async () => {
  const edit = (race?: Readonly<Record<string, string>>) => run({ git: false, action: 'edit', save: ['A'], during: { hand: { OTHER: 'hand' }, ...(race ? { race } : {}) } });
  expect(await edit()).toMatchObject({ saved: ['A'], capy: { A: 'flow', OTHER: 'hand' }, folder: { A: 'flow', OTHER: 'hand' } });
  expect(await edit({ Z: 'z' })).toMatchObject({ saved: ['A'], capy: { A: 'flow', OTHER: 'hand', Z: 'z' } });
}, 60_000);
