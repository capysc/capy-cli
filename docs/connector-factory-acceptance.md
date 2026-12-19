# Offline connector checks

The CLI test fixtures use fictional services. Sampledb has a browser client and a server worker with different permissions. Samplemailer and Sampleinbox model protected inputs with and without a catalog ID. No provider SDK, host, authentication or account is involved.

## Reproduce

Build from this commit, then run the replay script. To use an already installed staging binary pass its path as the first argument. The script uses an empty home, synthetic contracts and disabled service access. It prints the actual CLI version, hashes, rejection locations and checked fields only.

```sh
bun run build
node scripts/replay-connector-factory.cjs
bun test tests/connectors/bundle.test.ts tests/connectors/draftRegistry.test.ts
```

For one trial, open [Sampledb](../tests/connectors/examples/sampledb), [Samplemailer](../tests/connectors/examples/samplemailer) or [Sampleinbox](../tests/connectors/examples/sampleinbox). In that folder, use the staging build for these steps. Use `bad-dependency.json` in the first command for Sampledb. The first and last checks should fail.

```text
capy connector check invalid-permission.json --json
capy connector check bundle.json --json
capy connector test bundle.json --draft draft.json --bindings bindings.json --fixture fixture.json --json
capy connector test bundle.json --draft draft.json --bindings wrong-project.json --fixture fixture.json --json
```

Every fixture checks wrong branch, account changes, cross-project grant replay, stale approval, revocation, duplicate discovery, missing output and browser exposure. Approvals pin the complete draft, the verified provider account and one destination. The runner also rechecks scope after the read and refuses unexpected fields. The independent host contracts describe normalized columns for these exercises. They do not assert real vendor response formats.
