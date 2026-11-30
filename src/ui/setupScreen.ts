/**
 * The terminal's Set up step (CAP-936; spec 3k §2 and §3, user flow Step 6 turn 1): one screen with the choice (only
 * when more than one fits), the fixed encrypt line, the two scope checkboxes, and two buttons: the one that says what
 * happens ("Encrypt N secrets and set up", "Link and set up", "Set up") and "Not now", which creates nothing.
 *
 * The words are `core/setupChoice.ts`'s, the same the agent's form and Keep use. The agent path asks the same step with
 * `--choice`, `--discover` and `--deployments`.
 *
 *   ↑ ↓      move between rows
 *   space    pick the highlighted choice, or tick and untick a checkbox
 *   Enter    on a choice, pick it and go on to the next row; on "Not now", stop; anywhere else, set up
 *   Esc      same as "Not now"
 *
 * Key handling is a pure function (`stepSetUpKey`) so it is tested without a terminal.
 */
import { createPrompt, useState, useKeypress, usePrefix, makeTheme, isUpKey, isDownKey, isEnterKey, isSpaceKey } from '@inquirer/core';
import {
  CHOICE_COPY,
  CHOICE_QUESTION,
  NOT_NOW,
  SCOPE_COPY,
  SET_UP_QUESTION,
  confirmLabel,
  encryptLine,
  type SetUpAnswer,
  type SetupChoice,
} from '../core/setupChoice';

const ESC = '\x1b[';
const DIM = (s: string) => `${ESC}90m${s}${ESC}0m`;
const ACCENT = (s: string) => `${ESC}36m${s}${ESC}0m`;
const BOLD = (s: string) => `${ESC}1m${s}${ESC}0m`;

export interface SetUpScreenInput {
  /** The choices offered (from `offeredChoices`); empty when only one fits, which is then `fixed`. */
  readonly offered: readonly SetupChoice[];
  /** The one choice that fits, when nothing is offered. */
  readonly fixed?: SetupChoice;
  /** The secrets in this folder's `.env`. */
  readonly variables: number;
  /** CAP-960: package.json's local scripts that can start with `capy run`; the row is shown only when there are some. */
  readonly scripts?: readonly string[];
  /** The binary the scripts will start with (`capy`, `capy-staging`). */
  readonly bin?: string;
}

export type SetUpRow =
  | { readonly kind: 'choice'; readonly choice: SetupChoice }
  | { readonly kind: 'discover' }
  | { readonly kind: 'deployments' }
  | { readonly kind: 'runScripts' }
  | { readonly kind: 'confirm' }
  | { readonly kind: 'notNow' };

export interface SetUpState {
  readonly input: SetUpScreenInput;
  readonly choice: SetupChoice;
  readonly discover: boolean;
  readonly deployments: boolean;
  readonly runScripts: boolean;
  /** The highlighted row, an index into `setUpRows`. */
  readonly active: number;
}

export type SetUpStep =
  | { readonly kind: 'state'; readonly state: SetUpState }
  | { readonly kind: 'done'; readonly answer: SetUpAnswer };

export interface SetUpKey {
  readonly name?: string;
  readonly sequence?: string;
  readonly ctrl?: boolean;
}

/** The rows the cursor moves through. Skip is the "Not now" button here, not a radio. */
export function setUpRows(input: SetUpScreenInput): readonly SetUpRow[] {
  return [
    ...input.offered.filter((c) => c !== 'skip').map((choice) => ({ kind: 'choice' as const, choice })),
    { kind: 'discover' },
    { kind: 'deployments' },
    ...((input.scripts?.length ?? 0) > 0 ? [{ kind: 'runScripts' as const }] : []),
    { kind: 'confirm' },
    { kind: 'notNow' },
  ];
}

export function initialSetUpState(input: SetUpScreenInput): SetUpState {
  const first = input.offered.find((c) => c !== 'skip') ?? input.fixed ?? 'new';
  return { input, choice: first, discover: true, deployments: true, runScripts: true, active: 0 };
}

const answer = (state: SetUpState, choice: SetupChoice = state.choice): SetUpStep => ({
  kind: 'done',
  // No scripts to wrap: nothing is asked and nothing is changed.
  answer: { choice, discover: state.discover, deployments: state.deployments, runScripts: state.runScripts && (state.input.scripts?.length ?? 0) > 0 },
});

/** One keypress applied to the screen. Pure. */
export function stepSetUpKey(state: SetUpState, key: SetUpKey): SetUpStep {
  const rows = setUpRows(state.input);
  const row = rows[state.active];
  const same = (next: SetUpState): SetUpStep => ({ kind: 'state', state: next });
  const move = (active: number): SetUpStep => same({ ...state, active: Math.min(Math.max(active, 0), rows.length - 1) });

  if (isUpKey(key as never)) return move(state.active - 1);
  if (isDownKey(key as never)) return move(state.active + 1);
  if (key.name === 'escape') return answer(state, 'skip');
  if (isSpaceKey(key as never)) {
    if (row.kind === 'choice') return same({ ...state, choice: row.choice });
    if (row.kind === 'discover') return same({ ...state, discover: !state.discover });
    if (row.kind === 'deployments') return same({ ...state, deployments: !state.deployments });
    if (row.kind === 'runScripts') return same({ ...state, runScripts: !state.runScripts });
    return same(state);
  }
  if (isEnterKey(key as never)) {
    if (row.kind === 'choice') return same({ ...state, choice: row.choice, active: state.active + 1 });
    if (row.kind === 'notNow') return answer(state, 'skip');
    return answer(state);
  }
  return same(state);
}

/** The screen's lines, plain apart from colour. */
export function setUpLines(state: SetUpState): readonly string[] {
  const rows = setUpRows(state.input);
  const cursor = (i: number) => (i === state.active ? ACCENT('❯') : ' ');
  const box = (on: boolean) => (on ? ACCENT('◉') : '◯');
  const tick = (on: boolean) => (on ? ACCENT('[x]') : '[ ]');
  const line = (i: number, row: SetUpRow): string => {
    switch (row.kind) {
      case 'choice': return `${cursor(i)} ${box(state.choice === row.choice)} ${CHOICE_COPY[row.choice].label}  ${DIM(CHOICE_COPY[row.choice].description)}`;
      case 'discover': return `${cursor(i)} ${tick(state.discover)} ${SCOPE_COPY.discover.label}  ${DIM(SCOPE_COPY.discover.description)}`;
      case 'deployments': return `${cursor(i)} ${tick(state.deployments)} ${SCOPE_COPY.deployments.label}  ${DIM(SCOPE_COPY.deployments.description)}`;
      case 'runScripts': return `${cursor(i)} ${tick(state.runScripts)} ${SCOPE_COPY.runScripts.label}  ${DIM(SCOPE_COPY.runScripts.description(state.input.scripts ?? [], state.input.bin ?? 'capy'))}`;
      case 'confirm': return `${cursor(i)} ${i === state.active ? BOLD(confirmLabel(state.choice, state.input.variables)) : confirmLabel(state.choice, state.input.variables)}`;
      case 'notNow': return `${cursor(i)} ${i === state.active ? BOLD(NOT_NOW) : NOT_NOW}`;
    }
  };
  const choiceRows = rows.flatMap((row, i) => (row.kind === 'choice' ? [line(i, row)] : []));
  const index = (kind: SetUpRow['kind']) => rows.findIndex((row) => row.kind === kind);
  const fixed = state.input.offered.length === 0 && state.input.fixed !== undefined ? `  ${DIM('Setting up:')} ${CHOICE_COPY[state.input.fixed].label}` : '';
  const encrypt = encryptLine(state.input.variables);
  return [
    ...(choiceRows.length > 0 ? [`  ${CHOICE_QUESTION}`, ...choiceRows, ''] : []),
    fixed,
    // The fixed encrypt line; with no .env there is nothing to encrypt and it is not shown (user flow 6h).
    encrypt === undefined ? '' : `  ${ACCENT('✓')} ${encrypt}  ${DIM(SCOPE_COPY.encrypt.description)}`,
    line(index('discover'), rows[index('discover')]),
    line(index('deployments'), rows[index('deployments')]),
    ...(index('runScripts') === -1 ? [] : [line(index('runScripts'), rows[index('runScripts')])]),
    '',
    line(index('confirm'), rows[index('confirm')]),
    line(index('notNow'), rows[index('notNow')]),
    '',
    DIM('↑↓ move · space picks or ticks · enter confirms · esc: not now'), // COPY-FLAG
  ].filter((l, i, all) => l !== '' || (i > 0 && all[i - 1] !== ''));
}

export const setUpScreen = createPrompt<SetUpAnswer, SetUpScreenInput>((config, done) => {
  const theme = makeTheme({} as any) as any;
  const [status, setStatus] = useState<'idle' | 'done'>('idle');
  const prefix = usePrefix({ status, theme });
  const [state, setState] = useState<SetUpState>(() => initialSetUpState(config));
  const [result, setResult] = useState<SetUpAnswer | undefined>(undefined);

  useKeypress((key, rl) => {
    rl.clearLine(0);
    const step = stepSetUpKey(state, key as SetUpKey);
    if (step.kind === 'state') {
      setState(step.state);
      return;
    }
    setResult(step.answer);
    setStatus('done');
    done(step.answer);
  });

  const message = theme.style.message(SET_UP_QUESTION, status);
  if (status === 'done' && result !== undefined) {
    const said = result.choice === 'skip' ? NOT_NOW : confirmLabel(result.choice, config.variables);
    return [prefix, message, theme.style.answer(said)].filter(Boolean).join(' ');
  }
  return [[prefix, message].filter(Boolean).join(' '), ...setUpLines(state)].join('\n');
}) as unknown as (config: SetUpScreenInput, context?: { input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream }) => Promise<SetUpAnswer>;
