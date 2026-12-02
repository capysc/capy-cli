import { describe, test, expect } from 'bun:test';
import { initialSetUpState, setUpLines, setUpRows, stepSetUpKey, type SetUpKey, type SetUpState } from '../../src/ui/setupScreen';
import { CHOICE_COPY, NOT_NOW, SCOPE_COPY, offeredChoices } from '../../src/core/setupChoice';

const DOWN: SetUpKey = { name: 'down' };
const UP: SetUpKey = { name: 'up' };
const SPACE: SetUpKey = { name: 'space' };
const ENTER: SetUpKey = { name: 'return' };
const ESCAPE: SetUpKey = { name: 'escape' };

const plain = (lines: readonly string[]): string => lines.join('\n').replace(/\x1b\[[0-9;]*m/g, '');

/** Presses keys in order; returns the last state, or the answer when one ends the screen. */
function press(state: SetUpState, ...keys: SetUpKey[]) {
  let current = state;
  for (const key of keys) {
    const step = stepSetUpKey(current, key);
    if (step.kind === 'done') return step.answer;
    current = step.state;
  }
  return current;
}

describe('CAP-960: the "Make your local app work with encrypted secrets" row', () => {
  const withScripts = { offered: [], fixed: 'existing' as const, variables: 2, scripts: ['dev', 'test'], bin: 'capy' };

  test('shown only when package.json has scripts to wrap, ticked, with its description', () => {
    expect(setUpRows(withScripts).map((r) => r.kind)).toEqual(['discover', 'deployments', 'runScripts', 'confirm', 'notNow']);
    const text = plain(setUpLines(initialSetUpState(withScripts)));
    expect(text).toContain(`[x] ${SCOPE_COPY.runScripts.label}`);
    expect(text).toContain(SCOPE_COPY.runScripts.description);
    expect(setUpRows({ offered: [], fixed: 'new', variables: 0 }).some((r) => r.kind === 'runScripts')).toBe(false);
  });

  test('on by default; space unticks it', () => {
    expect(press(initialSetUpState(withScripts), ENTER)).toEqual({ choice: 'existing', discover: true, deployments: true, runScripts: true });
    expect(press(initialSetUpState(withScripts), DOWN, DOWN, SPACE, DOWN, ENTER)).toEqual({ choice: 'existing', discover: true, deployments: true, runScripts: false });
  });
});

describe('the terminal Set up step (CAP-936, spec 3k §2/§3)', () => {
  const both = { offered: offeredChoices(3, 1), variables: 3 };

  test('the choices that fit are radios, skip is the "Not now" button, then the two checkboxes and two buttons', () => {
    expect(setUpRows(both).map((r) => (r.kind === 'choice' ? r.choice : r.kind))).toEqual(['existing', 'import', 'discover', 'deployments', 'confirm', 'notNow']);
    const text = plain(setUpLines(initialSetUpState(both)));
    expect(text).toContain(CHOICE_COPY.existing.label);
    expect(text).toContain(CHOICE_COPY.import.label);
    expect(text).not.toContain(CHOICE_COPY.skip.label);
    expect(text).toContain('Encrypt these 3 secrets');
    expect(text).toContain(`[x] ${SCOPE_COPY.discover.label}`);
    expect(text).toContain(`[x] ${SCOPE_COPY.deployments.label}`);
    expect(text).toContain('Encrypt 3 secrets and set up');
    expect(text).toContain(NOT_NOW);
  });

  test('Enter on the first row picks it and moves on; Enter again sets up with both scope items on', () => {
    const state = press(initialSetUpState(both), ENTER) as SetUpState;
    expect(state.active).toBe(1);
    expect(press(state, DOWN, DOWN, DOWN, ENTER)).toEqual({ choice: 'existing', discover: true, deployments: true, runScripts: false });
  });

  test('space picks "Import" and unticks a scope item; the button then says "Link and set up"', () => {
    const state = press(initialSetUpState(both), DOWN, SPACE, DOWN, DOWN, SPACE) as SetUpState;
    expect(state.choice).toBe('import');
    expect(state.deployments).toBe(false);
    expect(plain(setUpLines(state))).toContain('Link and set up');
    expect(press(state, DOWN, ENTER)).toEqual({ choice: 'import', discover: true, deployments: false, runScripts: false });
  });

  test('"Not now" and Esc answer skip', () => {
    expect(press(initialSetUpState(both), DOWN, DOWN, DOWN, DOWN, DOWN, ENTER)).toMatchObject({ choice: 'skip' });
    expect(press(initialSetUpState(both), ESCAPE)).toMatchObject({ choice: 'skip' });
  });

  test('the encrypt line is fixed: it is never a row the cursor reaches', () => {
    const rows = setUpRows(both);
    expect(rows.some((r) => (r.kind as string) === 'encrypt')).toBe(false);
    const top = press(initialSetUpState(both), UP, UP) as SetUpState;
    expect(top.active).toBe(0);
  });

  test('when one choice fits it is not asked: the screen says what is set up, with no .env no encrypt count', () => {
    const state = initialSetUpState({ offered: offeredChoices(0, 0), fixed: 'new', variables: 0 });
    expect(setUpRows(state.input).map((r) => r.kind)).toEqual(['discover', 'deployments', 'confirm', 'notNow']);
    const text = plain(setUpLines(state));
    expect(text).toContain(`Setting up: ${CHOICE_COPY.new.label}`);
    expect(text).not.toContain('Encrypt');
    expect(press(state, ENTER)).toEqual({ choice: 'new', discover: true, deployments: true, runScripts: false });
  });
});
