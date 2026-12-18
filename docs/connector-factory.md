# Authoring a retrieval connector

Start with the customer's feature request. The staging CLI includes the same instructions in `capy connector guide --json`. A service guide is a research aid. Verify which tools and permissions the customer has before selecting a path.

## Base prompt

> Set up the requested service in the selected codebases. Inspect each folder's app code, imports, example environment, framework conventions and browser/server boundaries. For each operation check API, CLI and browser access in that order. Confirm the authorization available on the runner and explain each fallback. Check its active Capy organization, project and branch independently. Stop on a mismatch. Identify missing intent without asking for credentials. Read the connector guide and Brain entry. Verify incomplete or conflicting details with the provider. Propose the smallest set of existing fields and keep explicit constraints binding. Design a portable read-only definition, check it and run offline fixtures. Keep the source project, variable names and permissions in private bindings. For a registered provider, start one Keep flow per destination. If versions differ, let the user resolve them in that flow. Never select a winner for them or restart the command to bypass review. Let the user verify the proposed connector or create one for the run, authenticate, select a source and approve the exact variables. Recheck the result and the encrypted lock metadata. Report names and status only. Do not rotate, create credentials, deploy or broaden access.

> For each operation prefer the API, then CLI, then browser. Reuse an approved runner session. For new sign-in prefer remote device grant authorization (DGA) through Keep. Never rely on a localhost callback, tunnel or forwarded port. If remote auth is unreachable, say “auth is unreachable” and offer the provider dashboard through Keep. Use protected input for secrets. Stop on refusal, scope mismatch or uncertain writes. Never switch routes to bypass a denial.

## Checking access

Run `capy connector routes SERVICE --json` for each built-in. The report distinguishes what the vendor exposes from what this runner implements. It checks local tool presence without signing in, executing binaries from PATH or inspecting any tokens. A route to check still needs verified authorization. An installable tool requires a user decision. Never use an unreviewed route or silently expand permissions. If all routes are blocked, explain the prerequisite in Keep.

A provider may expose one operation through all three routes and another through none. For example, Resend offers [key creation](https://resend.com/docs/api-reference/api-keys/create-api-key) through API, CLI and browser, but a saved secret cannot be recovered through the key list. Supabase supports a [management API](https://supabase.com/docs/reference/api/v1-get-project-api-keys) for key lookup. Capy uses that API with a compatible isolated session, then CLI or dashboard when the preceding route is unavailable.

## Generate a connector from code

For an offline trial, start with the synthetic draft and folders in [the acceptance examples](../tests/connectors/examples). Run `node scripts/replay-connector-factory.cjs` from a built staging checkout to try all three. See the [trial record](connector-factory-acceptance.md) for the actual mapping and limitations.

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

## Resend through Keep

From each paired server folder, inspect the sender implementation first. Hosted SMTP, browser code and a server calling the email API have different requirements. Check the active organization, project and branch with `capy info --json`. Stop on a mismatch. Use `capy kb resend --json` for the guide. These commands require the staging build.

```text
capy connector init resend --out resend.json --json
capy connector check resend.json --json
capy connector test resend.json --json
capy add RESEND_API_KEY EMAIL_FROM_ADDRESS --from resend --json
```

Choose only missing fields for add. To update one existing field, use `capy edit RESEND_API_KEY --from resend --json` or `capy edit EMAIL_FROM_ADDRESS --from resend --json`. Use the server-side names from the code. Pass the complete private Keep link to the operator and wait for that same process.

1. Review the one-time connector, destination and branch. Sign in at [Resend Domains](https://resend.com/domains) and confirm the team.
2. Check sending verification in Resend. Enter the exact lowercase domain. On edit, Keep uses the previously recorded domain if available. A discovery hint alone does not pin a domain.
3. Confirm that the existing key was saved and restricted to sending from that domain. Skip this step for sender-only work. [Listing keys](https://resend.com/docs/api-reference/api-keys/list-api-keys) cannot recover the secret.
4. Review the mappings. Enter only the requested fields in Keep’s protected inputs, starting with the plain sender address. Capy validates the sender domain and key format. Team, domain verification and key permissions are operator confirmations. This manual import never calls Resend or requests a management key.
5. Check the resulting names and source metadata. A batch saves together after every input passes. The lock records the domain, field and dashboard method. A later edit requires fresh confirmation and input. There is no persistent Resend grant to revoke.

### Resolving prerequisites

| CLI result | Operator action |
| --- | --- |
| `RESEND_DOMAIN_REQUIRED` | Choose a subdomain with the DNS owner. Register it only with approval. |
| `RESEND_DNS_PENDING` | Compare each record with the domain’s own [Resend instructions](https://resend.com/docs/dashboard/domains/introduction). Verify the authoritative records and wait for Resend to confirm sending. |
| `RESEND_KEY_REQUIRED` | Locate the saved key or obtain separate approval to issue a domain-restricted sending key. |
| `DASHBOARD_INPUT_INVALID` | Check the plain sender format and exact verified domain. Never paste credentials into chat. |

These stops occur before a write. After resolving a prerequisite, start a fresh flow. Do not guess DNS records from another domain. Resend can issue two CNAMEs for a [return path](https://resend.com/docs/dashboard/domains/custom-return-path). Check zone-relative names and conflicting records before any separately authorized DNS change. Leave receiving, root MX and DMARC alone. The retrieval flow cannot edit DNS, create a credential, send mail or configure hosted SMTP.

### Separately approved Resend API issuance

Only use this path for an explicit request to issue one sending key. A retrieval request alone cannot authorize creation. The user-controlled parent runner owns the API session. The project CLI never needs management access. Check the API first. When it cannot perform an operation, check the vendor CLI, then the browser. Stop for a denial or ambiguous write. Never retry those by switching routes.

* In the parent, use `resendApi` from `src/connectors/resendApi.ts` with a short-lived management session, exact domain ID and name, and unique key name. Call `verify()` to check sending status and rule out duplicates. Resend CLI 2.34.0 requires a same-machine web callback. Skip that login entirely. Without a previously approved runner session, report “auth is unreachable” and offer the Resend dashboard through Keep. Do not start the API issuance command in this case. A browser cannot reveal a lost token. Never put the management token in Capy, a command argument or a log.
* Launch the staging CLI as a child with a private stdin pipe. For both missing fields use `capy add RESEND_API_KEY EMAIL_FROM_ADDRESS --from resend --issue-for DOMAIN --json`. Bind the exact sender and paired organization, user, project, branch and ordered names in the parent. Open only the child's private Keep link. The operator reviews the domain, destination, one issuance and one save.
* Only after that same child's `RESEND_ISSUE_APPROVED` event, call `issueForGrant` once with the preauthorized binding. It rechecks the domain and existing names and calls the API once. Forward the returned line directly to the child's stdin. Never display it. An unknown result requires reconciliation of the vendor key list and encrypted project before any further action.
* Verify the saved names and `api` source in the lockfile. Dispose of temporary management access. This path does not send mail, rotate an existing key, configure DNS or provide a general-purpose provisioning permission.
