# Connector Workbench capture

Run from a built CLI checkout. Use a new path for each capture, since writing over an existing file is refused.

```sh
bun run build
node scripts/capture-connectors.cjs /private/tmp/capy-connector-capture-v2.json
bun test tests/connectors/workbench.test.ts
```

The root array contains one object per scenario. Use the stable `config` slug and the ordered `steps`. Each step has a `phase`, an optional `accepted` (boolean, selected option ID, synthetic field value, `sealed` or `protected`), and a `snapshot` immediately before the answer. Repeated phases are numbered by occurrence starting at 1. Only the final `result` snapshot has `end` with outcome and optional summary or code. The `runner` phase waits for the synthetic parent after approval. The `confirm-sync` phase asks before applying conflict choices.

On `conflicts`, `resolve` and `confirm-sync` only, read `step.conflict` for the current review table. It has `projectName`, `branch` and `rows` in gate order. Each row has `variable`, `type`, `pinned`, `local` and `remote`. Fingerprints are masked as `•••abcd` or null. Replace the full table when the gate reports a stale comparison. This companion is local to the capture and stays outside the conversation protocol.

Snapshots contain the CLI's `title`, `about`, `listing`, `purpose`, cumulative `turns` and `answered` by turn ID. Decode each turn as a v1 body with the snapshot purpose using Keep's matching C1 decoder. Use the decoded messages to render. Only the Kit projector may substitute an inert example.test URL for vendor sign-in. Never navigate a fixture to a real provider.

All inputs are synthetic. This runs the compiled retrieval engine, conflict protocol, approval flow, source selector, challenge sealing, listing and completion logic. Fake the folder, sign-in result, vendor responses, transport, clock deadline and save sink. Protected answers are excluded. Only a fixed public placeholder replaces the challenge modulus after use. No real account, pairing, network, vendor CLI, stored credential, or deployment is needed. This is a presentation fixture, not evidence of a live write.
