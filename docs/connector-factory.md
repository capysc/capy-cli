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
4. Review the mappings. Enter only the requested fields in Keep’s protected inputs, starting with the plain sender address. Capy validates the sender domain and key format. Team, domain verification and key permissions are operator confirmations. The runner never calls Resend or requests a management key.
5. Check the resulting names and source metadata. A batch saves together after every input passes. The lock records the domain, field and dashboard method. A later edit requires fresh confirmation and input. There is no persistent Resend grant to revoke.

### Resolving prerequisites

| CLI result | Operator action |
| --- | --- |
| `RESEND_DOMAIN_REQUIRED` | Choose a subdomain with the DNS owner. Register it only with approval. |
| `RESEND_DNS_PENDING` | Compare each record with the domain’s own [Resend instructions](https://resend.com/docs/dashboard/domains/introduction). Verify the authoritative records and wait for Resend to confirm sending. |
| `RESEND_KEY_REQUIRED` | Locate the saved key or obtain separate approval to issue a domain-restricted sending key. |
| `DASHBOARD_INPUT_INVALID` | Check the plain sender format and exact verified domain. Never paste credentials into chat. |

These stops occur before a write. After resolving a prerequisite, start a fresh flow. Do not guess DNS records from another domain. Resend can issue two CNAMEs for a [return path](https://resend.com/docs/dashboard/domains/custom-return-path). Check zone-relative names and conflicting records before any separately authorized DNS change. Leave receiving, root MX and DMARC alone. The retrieval flow cannot edit DNS, create a credential, send mail or configure hosted SMTP.
