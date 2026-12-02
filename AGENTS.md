# Working on capy-cli

## CARDINAL RULE: authoritative state only

Vincent, 2026-12-01, for everything in this product: nothing even close to `.capy/summary.md` ever again.

- **One source, one writer.** Every fact has one structured, validated source with one writer: keep.lock, `.capy/deploy.json`, or service state. Services reach keep.lock only through the `capy connect` writer.
- **Display output is never data.** Markdown, the setup summary, labels, messages and file names are generated from state. They are never written to be read back, never parsed, never the source of another fact, and never branched on.
- **Ask first.** Before building anything, ask: "What is the authoritative field, and who writes it?" Branch only on that field, or on a structured result field such as `code`, `state` or `unanswered`.

## Every CLI change needs an agent path

Capy is run by people at a terminal and by coding agents with no terminal. Every change that adds or changes a terminal question must also add the agent path in the same pull request:

- **An elicitation:** in agent mode (`--json`, `--non-tty`, or no terminal), the question is not prompted. The command refuses with a coded JSON answer, exits 3, and carries an `elicitation` (`confirm` or `form`, see `src/ui/elicitation.ts`). It asks the terminal's question word for word, with the same choices.
- **An answer flag:** the elicitation's `answer.yes` or `answer.rerun` is the same command with a flag that answers the question. If no flag answers it yet, add one.
- **Descriptions:** give the question and each choice a short description saying what happens, because agents' question tools show them.
- **No silent defaults:** if a question can't be asked, the command must not answer it for the human.
- **Docs:** update `ELICITATION_HELP` in `src/ui/elicitation.ts`, then regenerate `docs/cli-reference.md` with `npm run docs:cli`.
- **Tests:** test the agent path as well as the terminal path.

Secret values are the exception. A variable's value, a system key, a recovery phrase or a passphrase is never asked through an agent. Those go to Keep's screens instead.

The full rule and the list of prompts that still lack an agent path are in the onboarding v2 spec, section 3l (Elicitation parity, CAP-909).

## User-facing copy never names keep.lock

Vincent, 2026-12-02 (spec copy rule 8, CAP-982): "No user facing copy is allowed to mention `keep.lock` and `.env` is used very sparingly."

- Terminal output a person reads, setup questions and choices (terminal, agent forms, Keep), human-readable errors and the `message` of a JSON result never say `keep.lock`. Say what it is for the person: "the project's variable list", "Capy's project files".
- Name `.env` only where the person needs the file name to act (creating a project from an existing `.env`). Elsewhere say "your variables".
- Agent-facing text may name files: PR bodies, the AGENTS block, `capy help --json` field docs, JSON field names, codes and logs.
