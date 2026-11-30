/**
 * CAP-940: what a fresh agent needs to get through `capy setup` as fast as one that already knows the flow.
 *
 * During setup the agent has only the setup prompt and this output: the AGENTS block is written at the end. So each
 * stop says, in the output itself, how to ask its form (`instructions`, written from the form's own fields, the way a
 * link's `instructions` already are) and what is still to come (`next`), so the agent asks every question of a form at
 * once, runs the rerun straight away, and never stops to ask whether to go on.
 */
import { ERROR_CODES } from '../types/index';
import { SETUP_COPY } from '../core/setupCopy';
import { ASK_RULES_TEXT, askOf, QUESTION_TOOL_MAX_CHOICES, QUESTION_TOOL_MAX_QUESTIONS, withAsk, type ElicitationField } from '../ui/elicitation';
import type { Refusal } from './refusal';
import { shellWord } from './setupForm';

export { QUESTION_TOOL_MAX_CHOICES };

// COPY-FLAG: the steps of `capy setup` as `next` names them, spec 3o.
export const SETUP_STEP = {
  pairing: 'Pairing, unless this machine is paired already: a link the human approves in Keep, then the one-time code Keep shows them.',
  code: 'The one-time code Keep shows the human once they approve.',
  org: 'The organization, only when the human is in several.',
  setUp: 'The Set up step: one form asking what Capy sets up, with a new project\'s name, first branch and sharing beside it.',
  linkProject: `Only after "${SETUP_COPY.choice.options.import.label}": the project to link and its branch.`,
  project: `The project questions: a new project's name, its first branch and sharing, or the project to link and its branch. Usually one form, sometimes two; none after "${SETUP_COPY.choice.options.skip.label}".`,
  done: 'Once no question is left, setup runs and returns "setup": "complete". Then write its `summary_display` in your reply exactly as given, and tell the human each of its `warnings` with its `next` step. Setup writes the Capy block to AGENTS.md and CLAUDE.md: read it before you run another Capy command, not now.',
} as const;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// COPY-FLAG: the short label a question tool shows above each question (at most 12 characters), CAP-958.
const QUESTION_HEADER: Readonly<Record<string, string>> = {
  folder: 'Folder', org: 'Org', choice: 'Set up', discover: 'Discover', deployments: 'Deployments', name: 'Name',
  branch: 'Branch', share: 'Sharing', project: 'Project', code: 'Code', encrypt: 'Encrypt', protected: 'Access',
};

/** One call of a question tool shaped like Claude Code's AskUserQuestion, ready to pass as is (CAP-958). */
export interface QuestionToolCall {
  readonly questions: readonly {
    readonly question: string;
    readonly header: string;
    readonly multiSelect: false;
    readonly options: readonly { readonly label: string; readonly description: string }[];
  }[];
}

/**
 * CAP-958: the form's question-tool questions, already split into calls of at most QUESTION_TOOL_MAX_QUESTIONS, built
 * from each field's `ask` (so the choices are the same, word for word). A question tool adds its own free-text "Other",
 * so ours is left out; "Cancel" stays. Fields that `ask` sends to chat are not here.
 */
export function questionToolCalls(fields: readonly ElicitationField[], formQuestion: string): readonly QuestionToolCall[] {
  const questions = fields
    .map((field) => ({ field, ask: askOf(field) }))
    .filter(({ ask }) => ask.in === 'question_tool')
    .map(({ field, ask }) => {
      const question = field.question ?? formQuestion;
      return {
        question: field.description === undefined ? question : `${question} ${field.description}`,
        header: (QUESTION_HEADER[field.name] ?? field.name).slice(0, 12),
        multiSelect: false as const,
        options: ask.choices.filter((c) => c.then !== 'type_in_chat').map((c) => ({ label: c.label, description: c.description ?? '' })),
      };
    });
  const calls: QuestionToolCall[] = [];
  for (let i = 0; i < questions.length; i += QUESTION_TOOL_MAX_QUESTIONS) calls.push({ questions: questions.slice(i, i + QUESTION_TOOL_MAX_QUESTIONS) });
  return calls;
}

/**
 * How to ask a form, written from its fields' `ask` (CAP-942), so these sentences, `capy help` and the AGENTS block
 * can't disagree with the choices the form carries. Fixed sentences only, so every agent reads the same words.
 */
export function formInstructions(fields: readonly ElicitationField[]): string {
  const asked = fields.map((f) => ({ field: f, ask: askOf(f) }));
  const long = asked.filter(({ ask }) => ask.in === 'chat' && ask.choices.length > 0);
  const typed = asked.filter(({ ask }) => ask.in === 'chat' && ask.choices.length === 0);
  const names = fields.map((f) => `\`${f.name}\``).join(', ');
  return [
    'Write `display` in your reply exactly as given.', // COPY-FLAG
    ...(asked.some(({ ask }) => ask.in === 'question_tool')
      ? ['`question_tool_calls` holds the question-tool questions ready to use, these rules already applied: if your question tool takes `questions` with `question`, `header`, `options` and `multiSelect`, pass each entry to it as is, one call straight after the other, and fill in the `value` of each picked label from that field\'s `ask.choices`; its own free-text "Other" is the "Other" choice.'] // COPY-FLAG
      : []),
    fields.length > 1
      ? `Then ask all ${fields.length} questions (${names}) together, in this one reply: the ones your question tool holds in one call of it, one question per field, and any that the sentences below send to chat in the same reply. Without a question tool, one message with every question. Never ask one, wait for its answer, then ask the next.` // COPY-FLAG
      : 'Then ask its question.', // COPY-FLAG
    ...(asked.filter(({ ask }) => ask.in === 'question_tool').length > QUESTION_TOOL_MAX_QUESTIONS
      ? [`A question tool holds ${QUESTION_TOOL_MAX_QUESTIONS} questions per call: ask the first ${QUESTION_TOOL_MAX_QUESTIONS} in one call and the rest in a second call straight after, with nothing in between.`] // COPY-FLAG
      : []),
    ASK_RULES_TEXT,
    ...long.map(({ field, ask }) => `\`${field.name}\` has ${ask.choices.length} choices, more than a question tool holds (${QUESTION_TOOL_MAX_CHOICES}): list every one in chat as plain text (its label, then its description) and let the human answer there. Never drop one.`), // COPY-FLAG
    ...typed.map(({ field }) => `\`${field.name}\` is typed in: ask it in chat, in this same reply.`), // COPY-FLAG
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
        ...(elicitation.kind === 'form' && fields !== undefined ? { fields: withAsk(fields) } : {}),
        ...(elicitation.kind === 'form' && fields !== undefined && questionToolCalls(fields, String(elicitation.question ?? '')).length > 0
          ? { question_tool_calls: questionToolCalls(fields, String(elicitation.question ?? '')) } : {}),
        ...(next === undefined ? {} : { next }),
        ...(answer === undefined ? {} : { answer }),
      },
    },
  };
}

