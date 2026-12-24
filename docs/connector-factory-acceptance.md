# Offline connector checks

The connector repository supplies synthetic services and their expected outcomes. Tests cover browser and server permissions, protected inputs and optional catalog IDs.

## Reproduce

Build from this commit, then run the replay script. To use an already installed staging binary pass its path as the first argument. The script uses an empty home, synthetic contracts and disabled service access. It prints the actual CLI version, hashes, rejection locations and checked fields only.

```sh
export CAPY_TEST_DATA="$PWD/../capy-connectors/testdata"
bun run build
node scripts/replay-connector-factory.cjs
bun test tests/connectors/bundle.test.ts tests/connectors/draftRegistry.test.ts
```

Choose a case from `$CAPY_TEST_DATA/cli/examples.json`. In the matching folder under `$CAPY_TEST_DATA/cli/examples/`, substitute the case’s invalid file for INVALID_FILE. The first and last checks should fail.

```text
capy connector check INVALID_FILE --json
capy connector check bundle.json --json
capy connector test bundle.json --draft draft.json --bindings bindings.json --fixture fixture.json --json
capy connector test bundle.json --draft draft.json --bindings wrong-project.json --fixture fixture.json --json
```

Every fixture checks wrong branch, account changes, cross-project grant replay, stale approval, revocation, duplicate discovery, missing output and browser exposure. Approvals pin the complete draft, the verified provider account and one destination. The runner also rechecks scope after the read and refuses unexpected fields. The independent host contracts describe normalized columns for these exercises. They do not assert real vendor response formats.
