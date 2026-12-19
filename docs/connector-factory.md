# Authoring a retrieval connector

Start with the customer's feature request. The staging CLI includes the same instructions in `capy connector guide --json`. A service guide is a research aid. Verify which tools and permissions the customer has before selecting a path.

## Base prompt

> Set up the requested service in the selected codebases. Inspect each folder's app code, imports, example environment, framework conventions and browser/server boundaries. For each operation check API, CLI and browser access in that order. Confirm the authorization available on the runner and explain each fallback. Check its active Capy organization, project and branch independently. Stop on a mismatch. Identify missing intent without asking for credentials. Read the connector guide and Brain entry. Verify incomplete or conflicting details with the provider. Propose the smallest set of existing fields and keep explicit constraints binding. Design a portable read-only definition, check it and run offline fixtures. Keep the source project, variable names and permissions in private bindings. Use Keep to approve storage of the checked version. Defer provider account and source selection to the retrieval flow in Keep. Do not rotate, create credentials, deploy or broaden access.

> For each operation prefer the API, then CLI, then browser. Reuse an approved runner session. For new sign-in prefer remote device grant authorization (DGA) through Keep. Never rely on a localhost callback, tunnel or forwarded port. If remote auth is unreachable, say “auth is unreachable” and offer the provider dashboard through Keep. Use protected input for secrets. Stop on refusal, scope mismatch or uncertain writes. Never switch routes to bypass a denial.

## Create or reuse a connector on staging

Use the installed staging build from a paired checkout. Pass arguments directly. For multiple checkouts repeat each project and branch pair and its directory. Check the active identity, organization, project ID and branch in every directory. Stop on a mismatch.

```text
capy info --json
capy connector guide --json
capy connector list --json
capy kb SERVICE --json
```

Match definitions to drafts by ID and compare their full scope. Fetch an approved match using the reviewed digest. For an unfinished draft use `capy connector setup ID --checkout DIR --json`. If neither exists, run `capy connector create SERVICE --binding PROJECT_ID@BRANCH --checkout DIR --request-id UUID --json`. Use the same request ID on retry. A draft records intent only. An unknown hosted project does not block this step.

## Generate and verify a portable version

Read the schemas with `capy connector standard --json`. Create a private source directory with `connector.json`, `bundle.json` and referenced `ops/*.mjs`. Keep the exact source file digest in the bundle and credentials and private bindings outside it. Supply synthetic cases in a separate file. For each discovery and read implementation exercise valid results and rejected inputs. Compare request descriptions without issuing them.

```text
capy connector package SOURCE --json
capy connector exercise SOURCE --cases CASES.json --hash SHA256 --json
capy connector propose ID --checkout DIR --directory SOURCE --hash SHA256 --json
```

Share the complete Keep flow URL with the owner. Saving a version gives the runner no provider access. Recover the same bytes from a second paired checkout with the reviewed SHA-256. Choose a new private output path outside the repository.

```text
capy connector fetch ID --checkout DIR --definition-version N --hash SHA256 --out PRIVATE.json --json
capy connector exercise PRIVATE.json --cases CASES.json --hash SHA256 --json
```

Leave provider account and source selection to the authenticated Keep retrieval flow. A working app still requires provider access, approved mappings, the native Add or Edit operation and an application-level check.

## Legacy formats

The [earlier trials](connector-factory-acceptance.md) cover offline projections. Their `init --bundle` output cannot be proposed as a portable connector.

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
