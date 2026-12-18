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

## Two contracts for every replay

Keep the C1 transcript and the structured UI data together. A valid transcript alone cannot reproduce the screen. Every add and edit snapshot carries `snapshot.connectorDetails` for Keep's `ConnectorStepDetails`. Its destination and runAs IDs come from the simulated binding. The organization, account label and branch protection flag are synthetic. Only the setup-only legacy conversations omit the field.

- Create shows the built-in template and explains one-time setup. Reuse includes the existing connector ID, version and bound source.
- Show the source selection only after the user answers. Preserve a known saved reference on the verification step. Manual entry carries no inferred dashboard name.
- Use the provider manifest's field labels at review. Keep result statuses out of pending questions. A failed or declined write cannot show a successful save.
- Preserve the separate sync table and resolver data. Never derive those cells from free text.

After changing a capture, run the CLI Workbench test, regenerate with the Kit projector, then check both the UI fixtures and transcript. Verify create, reuse, source, review, conflict, keyboard resolution, sign-in, protected input and completion in the actual Workbench. A raw destination ID or a flattened text block cannot substitute for the project, user, variable or conflict components.
