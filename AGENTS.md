# Working on capy-cli

## CARDINAL RULE: authoritative state only

Vincent, 2026-12-01, for everything in this product: nothing even close to `.capy/summary.md` ever again.

- **One source, one writer.** Every fact has one structured, validated source with one writer: keep.lock, `.capy/deploy.json`, or service state. Services reach keep.lock only through the `capy connect` writer.
- **Display output is never data.** Markdown, the setup summary, labels, messages and file names are generated from state. They are never written to be read back, never parsed, never the source of another fact, and never branched on.
- **Ask first.** Before building anything, ask: "What is the authoritative field, and who writes it?" Branch only on that field, or on a structured result field such as `code`, `state` or `unanswered`.
