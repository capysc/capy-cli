/**
 * CAP-940: what a fresh agent needs to get through `capy setup` as fast as one that already knows the flow.
 *
 * During setup the agent has only the setup prompt and this output: the AGENTS block is written at the end. So each
 * stop says, in the output itself, how to ask its form (`instructions`, written from the form's own fields, the way a
 * link's `instructions` already are) and what is still to come (`next`), so the agent asks every question of a form at
 * once, runs the rerun straight away, and never stops to ask whether to go on.
 */
import { ERROR_CODES } from '../types/index';
import type { ElicitationField } from '../ui/elicitation';
import type { Refusal } from './refusal';
import { shellWord } from './setupForm';

/** The most choices a question tool holds (Claude Code's holds 4); a longer list goes in chat as text. */
export const QUESTION_TOOL_MAX_CHOICES = 4;

/** The most questions one call of a question tool holds (Claude Code's holds 4); more go in a second call. */
export const QUESTION_TOOL_MAX_QUESTIONS = 4;

// COPY-FLAG: the steps of `capy setup` as `next` names them, spec 3o.
export const SETUP_STEP = {
  pairing: 'Pairing, unless this machine is paired already: a link the human approves in Keep, then the one-time code Keep shows them.',
  code: 'The one-time code Keep shows the human once they approve.',
  org: 'The organization, only when the human is in several.',
  setUp: 'The Set up step: one form asking what Capy sets up, with a new project\'s name, first branch and sharing beside it.',
  linkProject: 'Only after "Start from another project": the project to link and its branch.',
  project: 'The project questions: a new project\'s name, its first branch and sharing, or the project to link and its branch. Usually one form, sometimes two; none after "Skip project setup for now".',
  done: 'Once no question is left, setup runs and returns "setup": "complete". It writes the Capy block to AGENTS.md and CLAUDE.md: read it. Then tell the human the org, project and branch, any `warnings`, and the `discovery` table.',
} as const;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function choicesOf(field: ElicitationField): number {
  return (field.options?.length ?? 0) + (field.other === true ? 1 : 0);
}

/** `fields` in calls of at most QUESTION_TOOL_MAX_QUESTIONS, in order. */
function callsOf(fields: readonly ElicitationField[]): readonly (readonly ElicitationField[])[] {
  const calls: ElicitationField[][] = [];
  for (let i = 0; i < fields.length; i += QUESTION_TOOL_MAX_QUESTIONS) calls.push(fields.slice(i, i + QUESTION_TOOL_MAX_QUESTIONS));
  return calls;
}

/** How to ask a form, written from its fields. Fixed sentences only, so every agent reads the same words. */
export function formInstructions(fields: readonly ElicitationField[]): string {
  const long = fields.filter((f) => choicesOf(f) > QUESTION_TOOL_MAX_CHOICES);
  const typed = fields.filter((f) => f.options === undefined && f.default === undefined);
  const names = fields.map((f) => `\`${f.name}\``).join(', ');
  const inTool = fields.filter((f) => !long.includes(f) && !typed.includes(f));
  return [
    'Write `display` in your reply exactly as given.', // COPY-FLAG
    fields.length > 1
      ? `Then ask all ${fields.length} questions (${names}) together, in this one reply: the ones your question tool holds in it, one question per field, and any that the sentences below send to chat in the same reply. Without a question tool, one message with every question. Never ask one, wait for its answer, then ask the next.` // COPY-FLAG
      : 'Then ask its question.', // COPY-FLAG
    ...(inTool.length > QUESTION_TOOL_MAX_QUESTIONS
      ? [`A question tool holds ${QUESTION_TOOL_MAX_QUESTIONS} questions per call, so ask ${callsOf(inTool).map((call) => call.map((f) => `\`${f.name}\``).join(', ')).map((names, i) => (i === 0 ? `${names} in one call` : `then ${names} in the next call`)).join(', ')}, each call straight after the last with nothing else between. Never drop a question to fit.`] // COPY-FLAG
      : []),
    ...long.map((f) => `\`${f.name}\` has ${choicesOf(f)} choices, more than a question tool holds: list every one in chat as plain text (its label, then its description) and let the human answer by name or path. Never drop one.`), // COPY-FLAG
    ...typed.map((f) => `\`${f.name}\` is typed in: ask it in chat, in the same reply, and let the human type it.`), // COPY-FLAG
    'Never answer for the human. Once they have answered, run `answer.rerun` at once with every answer filled in, without asking them to confirm: `next` says what follows.', // COPY-FLAG
  ].join(' ');
}

/** The steps still to come after this stop, or none when the stop is not one of setup's own. */
export function setupNext(r: Refusal): readonly string[] | undefined {
  const elicitation = r.extra?.elicitation;
  const details = isRecord(elicitation) && isRecord(elicitation.details) ? elicitation.details : {};
  switch (r.code) {
    case ERROR_CODES.PAIR_APPROVAL_PENDING:
    case ERROR_CODES.PAIR_STILL_WAITING:
    case ERROR_CODES.PAIR_LINK_RENEWED:
      return [SETUP_STEP.code, SETUP_STEP.org, SETUP_STEP.setUp, SETUP_STEP.project, SETUP_STEP.done];
    case ERROR_CODES.PAIR_CODE_REQUIRED:
    case ERROR_CODES.PAIR_CODE_MISMATCH:
      return [SETUP_STEP.org, SETUP_STEP.setUp, SETUP_STEP.project, SETUP_STEP.done];
    case ERROR_CODES.PAIR_EXPIRED:
      // On the human's yes, setup starts a new pairing.
      return [SETUP_STEP.pairing, SETUP_STEP.org, SETUP_STEP.setUp, SETUP_STEP.project, SETUP_STEP.done];
    case ERROR_CODES.INIT_INPUT_REQUIRED:
      if (isRecord(details.folder)) return [SETUP_STEP.pairing, SETUP_STEP.org, SETUP_STEP.setUp, SETUP_STEP.project, SETUP_STEP.done];
      if (details.orgs !== undefined) return [SETUP_STEP.setUp, SETUP_STEP.project, SETUP_STEP.done];
      // CAP-941: the new project's questions are in the Set up form itself; only linking another project asks more.
      if (details.step === 'set_up') return details.new_project_fields !== undefined ? [SETUP_STEP.linkProject, SETUP_STEP.done] : [SETUP_STEP.project, SETUP_STEP.done];
      return [SETUP_STEP.done];
    case ERROR_CODES.PROJECT_NAME_EXISTS:
      return [SETUP_STEP.done];
    default:
      return undefined;
  }
}

/** `command` (a `capy setup` run) with the agent's intent, unless it has it already. */
function described(command: string, bin: string, intent: { readonly title?: string; readonly description?: string } | undefined): string {
  const prefix = `${bin} setup`;
  if (intent === undefined || / --title | --description /.test(command) || !(command === prefix || command.startsWith(`${prefix} `))) return command;
  const words = [
    ...(intent.title === undefined ? [] : ['--title', shellWord(intent.title)]),
    ...(intent.description === undefined ? [] : ['--description', shellWord(intent.description)]),
  ];
  return words.length === 0 ? command : `${prefix} ${words.join(' ')}${command.slice(prefix.length)}`;
}

/**
 * A setup stop with its guidance: `next` on every stop of setup's own, `instructions` on every form that has none, and,
 * on the folder question (asked before any pairing), the agent's intent kept on the rerun, so the run after the folder
 * answer can start the pairing instead of refusing with SETUP_INTENT_REQUIRED.
 */
export function withSetupGuidance(r: Refusal, bin: string, intent?: { readonly title?: string; readonly description?: string }): Refusal {
  const elicitation = r.extra?.elicitation;
  if (!isRecord(elicitation)) return r;
  const next = setupNext(r);
  const fields = Array.isArray(elicitation.fields) ? (elicitation.fields as readonly ElicitationField[]) : undefined;
  const isFolderQuestion = r.code === ERROR_CODES.INIT_INPUT_REQUIRED && isRecord(elicitation.details) && isRecord(elicitation.details.folder);
  const answer = isRecord(elicitation.answer) && isFolderQuestion && typeof elicitation.answer.rerun === 'string'
    ? { ...elicitation.answer, rerun: described(elicitation.answer.rerun, bin, intent) } : elicitation.answer;
  return {
    ...r,
    extra: {
      ...r.extra,
      elicitation: {
        ...elicitation,
        ...(elicitation.kind === 'form' && fields !== undefined && typeof elicitation.instructions !== 'string' ? { instructions: formInstructions(fields) } : {}),
        ...(next === undefined ? {} : { next }),
        ...(answer === undefined ? {} : { answer }),
      },
    },
  };
}
