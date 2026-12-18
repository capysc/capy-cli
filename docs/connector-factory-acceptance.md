# Connector factory offline acceptance

Three independent agents used the same staging CLI candidate and general instructions. Each received synthetic code, scope metadata, a draft and the CLI. The agents had no Capy source or private credentials. The draft and scope files stand in for Keep and paired checkout discovery. A deliberate invalid operation or dependency was part of each exercise.

| Service | Inputs inferred from code | Deliberate failure and correction | Independent replay |
| --- | --- | --- | --- |
| Supabase | Browser URL and publishable key on development. Worker URL and server key on preview. | Unpinned tool at `/manifest/dependencies/0`. Removed an unnecessary dependency. | Two distinct project bindings. Both public-prefixed and plain server keys refused in the browser. |
| Resend | Server sending key and sender address | Extra create operation at `/manifest/operations`. Restricted to discover and read. | Both fields mapped from protected input. No domain or key operation. |
| Mailtrap | Server API token and sender address | Extra send operation at `/manifest/operations`. Restricted to discover and read. | Other service with no catalog ID. Both fields mapped from protected input. |

The original candidate was `0.9.20+20261218204930259.86f73a10` with local factory changes, archive SHA-256 `015fcc39b398543c9b9c173855859311336eda189d4f2faae592dc247272df7b`. Each exercise included one guided correction. No human supplied variable names or credentials during generation. Complete comparable timing data was unavailable. Published Brain at `bdd5ca4d1abd4dc7ca3e9057a588a6cf7b8447e4` had no Mailtrap entry. The runner reported `UNKNOWN_PROVIDER` for that service.

## Reproduce

Build from this commit, then run the replay script. To use an already installed staging binary pass its path as the first argument. The script uses an empty home, synthetic contracts and disabled service access. It prints the actual CLI version, hashes, rejection locations and checked fields only.

```sh
bun run build
node scripts/replay-connector-factory.cjs
bun test tests/connectors/bundle.test.ts tests/connectors/draftRegistry.test.ts
```

For one trial, open [Supabase](../tests/connectors/examples/supabase), [Resend](../tests/connectors/examples/resend) or [Mailtrap](../tests/connectors/examples/mailtrap). Read the fixture source first. In that folder, use the staging build for these steps. Use `bad-dependency.json` in the first command for Supabase. The first and last checks should fail.

```text
capy connector check invalid-permission.json --json
capy connector check bundle.json --json
capy connector test bundle.json --draft draft.json --bindings bindings.json --fixture fixture.json --json
capy connector test bundle.json --draft draft.json --bindings wrong-branch.json --fixture fixture.json --json
```

Every fixture checks wrong branch, account changes, cross-project grant replay, stale approval, revocation, duplicate discovery, missing output and browser exposure. Approvals pin the complete draft, the verified provider account and one destination. The runner also rechecks scope after the read and refuses unexpected fields. The independent host contracts describe normalized columns for these exercises. They do not assert real vendor response formats.

## Findings and limits

- The initial instructions left suffix matching implicit. The guide now shows how to reuse a suffix across projects.
- Binding errors originally blamed the bundle. The checker now identifies the rejected file, property and remedy.
- Synthetic data derived from read rules could hide a spelling error. The independent fixture catches column and type mismatches.
- The agents classified sender addresses differently. The fixtures preserve those decisions for review. Neither example authorizes exposing an address to a browser.
- All three generated definitions remain offline. The Supabase exercise uses synthetic authentication. Resend and Mailtrap simulate protected input. No provider sign-in, field transfer, shared registration, signed publication or persistent revocation occurred in these tests. The reviewed Supabase and Resend live paths are separate. A shared registry, reviewed live host implementations and fresh approval are required before these candidates can be exercised as built-ins.
