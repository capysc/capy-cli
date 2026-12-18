# Authoring a retrieval connector

Start with the customer's feature request. The staging CLI includes the same instructions in `capy connector guide --json`. A service guide is a research aid. Verify which tools and permissions the customer has before selecting a path.

## Base prompt

> Set up the requested service in the selected codebases. Inspect each folder's app code, imports, example environment, framework conventions and browser/server boundaries. For each operation check API, CLI and browser access in that order. Confirm the authorization available on the runner and explain each fallback. Check its active Capy organization, project and branch independently. Stop on a mismatch. Identify missing intent without asking for credentials. Read the connector guide and Brain entry. Verify incomplete or conflicting details with the provider. Propose the smallest set of existing fields and keep explicit constraints binding. Design a portable read-only definition, check it and run offline fixtures. Keep the source project, variable names and permissions in private bindings. This build supports drafts and offline checks only. Do not rotate, create credentials, deploy or broaden access.

> For each operation prefer the API, then CLI, then browser. Reuse an approved runner session. For new sign-in prefer remote device grant authorization (DGA) through Keep. Never rely on a localhost callback, tunnel or forwarded port. If remote auth is unreachable, say “auth is unreachable” and offer the provider dashboard through Keep. Use protected input for secrets. Stop on refusal, scope mismatch or uncertain writes. Never switch routes to bypass a denial.

## Generate a connector from code

For an offline trial, start with the synthetic draft and bindings in [the acceptance examples](../tests/connectors/examples). Run `node scripts/replay-connector-factory.cjs` from a built staging checkout to try all three. See the [trial record](connector-factory-acceptance.md) for the actual mapping and limitations.

For a shared draft, run from one selected paired folder. The following staging client commands require the draft registry. If the service returns `DRAFT_UNAVAILABLE`, stop and reconcile in Keep. A local fixture cannot take the place of a registered connector.

```text
capy connector list --json
capy connector setup ID --checkout WEB --checkout API --out draft.json --json
```

Ask the user to verify the compatible connector or choose a separate account. To start a distinct draft from the agent, use `capy connector create SERVICE --binding WEB_ID@development --checkout WEB --binding API_ID@preview --checkout API --request-id UUID --json`. Replace each argument with the verified identifier, branch or folder and pass it directly. For an unlisted service use `other --name NAME`. Reuse the same request ID on retry. Creation records intent only. Resume with the returned ID. Never store real drafts or bindings in a shared repository.

Inspect every selected checkout. Identify the actual client and server consumers before writing the portable rules. Start in a new private directory.

```text
capy connector guide --json
capy connector schema --bundle --json
capy connector init SERVICE --bundle --out bundle.json --json
capy connector check bundle.json --json
capy connector test bundle.json --draft draft.json --bindings bindings.json --fixture fixture.json --json
```

1. Edit the scaffold before checking. Use one output for each distinct meaning. Give it a suffix and an exposure type. The same suffix can serve several framework prefixes. For Other, match the service label to the draft name. Stop if it cannot be represented.
2. Use `discover` to name the identifier and label columns. Each read rule projects one property from discovery metadata, a runner response, or protected input. A server credential must use the secret type. The document cannot execute scripts or open connections.
3. Copy the checked hash into private bindings. Bind the connector ID, organization, revision and source. For every selected project, set the explicit Capy branch, runtime and variable names. Recheck the hash after every definition change. Use only synthetic sources in offline trials.
4. Supply a fixture maintained independently of the bundle. Use the runner's discovery column names and maps of each origin's columns to pairs of environment suffix and type. Include no values. Without this fixture the CLI checks internal consistency only.
5. Review the checked fields for each project. The test simulates discovery, read, approval checks and a save in memory. A successful format 2 test does not register live code. Only the reviewed built-in adapters below can use a real provider.

## Inspect a format 1 manifest

Run in a new working folder with the staging build. The fixture commands do not use a provider session.

```text
capy connector guide --json
capy connector schema --json
capy connector init demo --out demo.json --json
capy connector test demo.json --json
```

The scaffold is a versioned JSON document. Use a unique service ID, exact hostnames, tools pinned to full versions, an authentication mode, and a list of fields. Each field declares its review label, type and environment suffix. A prefix can adapt a suffix to a framework. Secret fields cannot be exposed with supported browser prefixes. Keep account IDs, local paths, project bindings, shell commands and sample secrets out of the manifest.

The schema describes the JSON shape. The validator also rejects ambiguous suffixes and duplicate fields. Try the deliberately broken example with `capy connector check docs/examples/invalid-connector.json --json`. The error points to `/dependencies/0`. Change the version to `3.6.0` and rerun the command. The validator checks declarations and the fixture test exercises mapping and missing-output refusal with synthetic values. Neither grants permissions, installs dependencies, executes external scripts or contacts a vendor. Unknown services stay offline.
