# Authoring a retrieval connector

Start with the customer's feature request. The staging CLI includes the same instructions in `capy connector guide --json`. A service guide is a research aid. Verify which tools and permissions the customer has before selecting a path.

## Base prompt

> Set up the requested service in the selected codebases. Inspect each folder's app code, imports, example environment, framework conventions and browser/server boundaries. Check its active Capy organization, project and branch independently. Stop on a mismatch. Identify missing intent without asking for credentials. Read the connector guide and Brain entry. Verify incomplete or conflicting details with the provider. Propose the smallest set of existing fields and keep explicit constraints binding. Design a portable read-only definition, check it and run offline fixtures. Keep the source project, variable names and permissions in private bindings. For a registered provider, start one Keep flow per destination. Let the user verify the proposed connector or create one for the run, authenticate, select a source and approve the exact variables. Recheck the result and the encrypted lock metadata. Report names and status only. Do not rotate, create credentials, deploy or broaden access.

## Offline quickstart

Run in a new working folder with the staging build. The fixture commands do not use a provider session.

```text
capy connector guide --json
capy connector schema --json
capy connector init supabase --out connector.json --json
capy connector check connector.json --json
capy connector test connector.json --json
capy connector init demo --out demo.json --json
capy connector test demo.json --json
```

The scaffold is a versioned JSON document. Use a unique service ID, exact hostnames, tools pinned to full versions, an authentication mode, and a list of fields. Each field declares its review label, type and environment suffix. A prefix can adapt a suffix to a framework. Secret fields cannot be exposed with supported browser prefixes. Keep account IDs, local paths, project bindings, shell commands and sample secrets out of the manifest.

The schema describes the JSON shape. The validator also rejects ambiguous suffixes and duplicate fields. Try the deliberately broken example with `capy connector check docs/examples/invalid-connector.json --json`. The error points to `/dependencies/0`. Change the version to `3.6.0` and rerun the command. The validator checks declarations and the fixture test exercises mapping and missing-output refusal with synthetic values. Neither grants permissions, installs dependencies, executes external scripts or contacts a vendor. Unknown services stay offline.

## Reviewed built-ins

Only registered local code can reach a live provider. The CLI keeps the review and save steps common across services. The Supabase adapter is the first registered provider. Its pinned CLI, sign-in and dashboard fallback run under the existing customer-controlled approval boundary. Keep carries prompts and sealed responses. With runners offline the service has no vendor token or executable grant. The portable manifest's host and tool declarations describe requirements for review. The runner uses its own implementation and pinned tools. A local file cannot extend these permissions.

To implement another provider, register a reviewed adapter in `src/connectors/builtins.ts` that verifies its template revision, matches a local approval, validates source references and connects a scoped reader. The reader accepts only the unique reviewed fields. Return a complete field map. The shared engine rechecks the source, approval and destination and rejects extra or missing fields before the batch save. A new source needs its own approval. Do not reuse a provider session from another binding. An unsupported auth mode or constraint must stop the operation. The test in `tests/connectors/factory.test.ts` runs a second provider through the engine without live access.

For live Supabase setup, follow [the retrieval walkthrough](private-connectors.md). A new one-time connector leaves the mapping in the lockfile and removes the temporary session. A persistent private connector needs its own draft and approval. A successful read of an identical key returns `UNCHANGED`. An expired prompt returns `FLOW_EXPIRED`. Reconcile the lockfile and staging state before retrying a failed or ambiguous transfer.
