# Private connector integration

The pilot supports a single, repeatable read of an existing Supabase project's publishable key into one Capy variable. The runner and its storage belong on a customer-controlled machine. Keep can guide approval and sign-in. Copying an agent prompt, writing a draft or signing in gives no permission to run other operations.

## Retrieve into a paired staging project

Start in the codebase. Check the framework, variable references, example environment and Capy metadata. For a greenfield project, propose the minimum client configuration and ask about missing intent. Never ask for secret values. When updating an existing app, identify the exact binding. Fetching a new copy of an existing publishable key does not rotate it.

Use the VM staging launcher described below. Pass arguments directly. Read `capy info --json`, `capy kb supabase --json` and `capy add --help` first. Verify the organization, project, active branch and availability of `--from`. Check the project’s existing bindings with `capy secrets --project-id <project-id> --json`. Stop on an unexpected destination. The following examples use SvelteKit names and a separate existing fixture binding.

```text
capy add PUBLIC_SUPABASE_URL PUBLIC_SUPABASE_PUBLISHABLE_KEY --from supabase --json
capy edit FIXTURE_SUPABASE_PUBLISHABLE_KEY --from supabase --json
```

Relay the complete `CONVERSATION_OPEN` URL from stderr immediately and keep the same process running until its JSON result arrives on stdout. Do not start another transfer while waiting.

**If Keep says the link is incomplete**, use the original URL in the signed-in browser. The first open requires the full `#k=` fragment, which stays in the browser. Chat redirects can lose it, and a list entry only identifies the conversation. If clicking fails, open the original URL directly on the user’s device or have them paste the full link into the address bar. Never move the fragment into a query parameter, logs, a ticket or a short-link service. If the flow has expired, verify the write status before trying again.

Keep handles five steps.

1. The runner automatically selects an approved Supabase connector scoped to the signed-in user, organization, project and branch. For edits, the Supabase project recorded in the variable’s branch entry takes priority over a name match. The runner prefers an exact mapping among approved connectors for that source. A one-time connector must honor the same source. The user checks the connector ID, source and existing mapping before any provider call. Cancel on a mismatch. With no match, the user can create a one-time connector from the built-in template.
2. Keep asks how to proceed when the Supabase CLI is missing. An explicit install choice downloads the pinned package to the runner, checks both archive and executable, then continues sign-in in this conversation. Failed or unsupported installs offer dashboard entry or cancellation. Never install a different version, change the project dependencies or ask for credentials in chat. An existing tool uses its scoped session or requests sign-in through Keep.
3. The user selects the Supabase project in Keep. Reusing a connector restricts selection to its approved source. If the account cannot see that project, choose **Sign in with another Supabase account** and switch accounts in the Supabase browser tab before authorizing. The runner uses a separate session for this retry and discards its local files on exit. If the project remains unavailable, use the dashboard or cancel. Never substitute another project. In dashboard mode open Supabase, sign in and confirm the project reference. For a new connector enter the reference from its dashboard URL. The runner cannot independently verify which project a manually entered key came from.
4. Review the exact field mappings, project and branch. For dashboard retrieval copy only the existing publishable key into the protected field in Keep when requested. A URL-only request needs no key. The approval applies once. Existing connector permissions stay unchanged.
5. The runner reads the selected fields and saves the encrypted changes together. The URL is the standard hosted project URL. Key retrieval requires one unmasked publishable key. No secret key, legacy fallback, rotation, deployment or PR is supported here.

`add` refuses existing names and `edit` requires one existing name. A changed pin invalidates the write. Verify the saved names, versions and Supabase metadata in the active branch's project file and Capy. An unchanged value is reported separately. If completion is uncertain, check these records before any retry. The temporary login directory is removed on exit from the flow. The reusable pilot commands below have a separate approval lifecycle.

### Test without a live Supabase account

Run `bun run build` followed by `bun test tests/connectors/retrievalRoundTrip.test.ts`. The test uses a disposable project and loopback service. A simulated Keep page answers encrypted questions and a fixture stands in for Supabase. The test covers a missing tool, dashboard add, two approved connectors pointing at different sources, cancellation, account retry, edit and unchanged retrieval. Only the add and the changed edit should write. Live browser redirects, vendor authentication and real approval still need a person in Keep.

## Agent-led sign-in

Assume the person has no terminal. Run commands on their runner and present Keep links in the conversation. In the staging VM, update the staging build behind the existing `capy` launcher and keep its account and profile. Verify the API is `https://staging-api.capy.sc`, Keep is `https://staging-keep.capy.sc`, and the CLI has the Brain and connector commands. Use that launcher throughout, including for the examples below. Never borrow a host session or fall back to production.

Start with `capy-staging kb supabase --json` using the verified launcher. Reuse an active session and its local organization keys. When keys are missing, pairing also signs in. For `PAIR_APPROVAL_PENDING` or `PAIR_LINK_RENEWED`, show the clickable link, matching code, fingerprint, expiry and QR. Follow the returned `answer.wait` with the four-character Capy handoff code as a separate argument. Retry the original read and check its revision. Never request vendor verification codes, passwords, tokens or keys in chat.

Check the signed-in organization, paired directory, project and active branch before drafting. Stop on any mismatch. With `--json`, monitor stderr while the process runs. Immediately relay the direct staging Keep URL from the `CONVERSATION_OPEN` event to the requester. Keep the process alive and wait for the final JSON result on stdout. Never log the handoff. The first flow signs in to Supabase and selects a source. The second approves repeat access until disconnected and performs the first read. Never repeat the transfer.

## Staging trial

Build with `bun run build` in the CLI checkout. Run its `bin/capy-staging` from the paired Capy project folder. The profile needs a current Capy session, a local key and an active Keep Transport. Use a staging project and branch you control. The user's organization, destination project and active Capy branch must match the reviewed draft at every run.

On the arm64 runner, install the native executable from the official `@supabase/cli-darwin-arm64` or `@supabase/cli-linux-arm64` 3.6.0 package as `tools/supabase-3.6.0` under the active profile directory. The binary must be owned by the user, executable, a regular file and not group- or world-writable. Verify SHA-256 `f714710699da82391fb5fd6c165c7992c656299553dcf8c025eebad2716f54f0` on Linux or `3c1fd3e4a828be85b775eacf38533f97bb4c5c60d3719cd904d8b6de5a2a8d19` on macOS and ensure `/usr/bin/python3` is available. The runner refuses any other binary and never takes a command from a generated draft.

Use the prompt from Keep to supply the internal Capy organization ID and template revision. Leave out the source to sign in and select the exact existing project yourself in Keep, including the intended preview branch if applicable. The local draft is created only after selection. Approval is a separate flow. With a known reference you can instead pass `--source <project-ref>` and defer sign-in to the approval flow. The example assumes `capy-staging` resolves to this checkout.

```sh
capy-staging kb supabase --json
capy-staging connector draft supabase --id my-app --organization "$ORG_ID" --project "$PROJECT_ID" --branch "$BRANCH" \
  --field publishable --variable SUPABASE_PUBLISHABLE_KEY \
  --revision "$TEMPLATE_REVISION" --prefer-cli true --json
capy-staging connector check my-app --json
capy-staging connector propose my-app --json
```

Stop after the first proposal completes. Only for a separately requested later read, use `capy-staging connector run my-app --json`. To retire the local approval when requested, use `capy-staging connector disconnect my-app --json`.

Interactive review lasts about four and a half minutes. If an unopened link expires, check the draft status and save location before offering another review. Never retry a proposal that has been approved. Without JSON output the runner opens Keep in its browser. Use `--tailscale` only when specifically requested on staging. That flag provides an owner-only link for navigation. Authentication, approval checks, connector storage and key processing stay inside the VM.

Only approve the reviewed project, variable and source. For each interactive step use the new handoff generated by that command. Sign in on Supabase and enter its CLI code in the requesting Keep flow. The encrypted reply is bound to that attempt. The local Supabase CLI writes its access token under a dedicated owner-only home. The runner asks the CLI for the selected project's API keys privately, requires exactly one unmasked publishable key and sends that one value through the same in-process encrypted save used by piped add. No raw provider output goes into an agent message. A matching saved value is a successful no-op. If a different value already exists, choose a new destination and review a new draft.

The CLI prints metadata and status only. `SAVED` with `ended: false` means the write completed but the flow summary failed. Check the project before any further action. A repeat with a valid session returns the command result without another interactive flow. This pilot does not publish a separate unattended flow history entry.

Each connector ID is immutable and scoped to this profile, user and organization. Use a new ID for a changed plan. An omitted optional answer differs from an explicit false answer. The runner rejects `--test-only true` because it cannot independently verify isolation of both sides. A preference is adaptable. The only vendor method available in this version is tool login.

Disconnect revokes the local grant and removes that connector's local tool home. This does not revoke the upstream Supabase token at the vendor, remove a previously saved project value, or revoke any other runner. Revoke upstream access in Supabase separately when necessary. Local approvals are authenticated by the customer-held local root. A compromised customer device or another process running as the same user is outside this trust boundary.

## Who can use a credential

WorkOS handles Capy identity only. Exclude WorkOS Pipes and Relay from every connector path, including recovery and fallback. A provider grant held by a hosted broker would allow a compromised backend to act even if every customer runner were offline.

Keep Flows guide the person through sign-in and report metadata. The customer-controlled CLI or runner owns provider authentication, refresh, credential operations and sealing. Capy can store ciphertext and metadata. A signed-in session, an approved plan and all server records combined must give the backend no ability to retrieve, mint, rotate, revoke or use a provider credential on its own.

The host resolves the approved authentication mode locally. The supported design choices are `tool_login` for the vendor tool's own session, `ambient` for an explicitly approved existing local identity, a client-sealed token opened only on the customer runner, and `none` for unauthenticated operations. Do not silently switch modes. The current prototype supplies a local tool login and leaves the runtime capability outside the generated plan.

To check this boundary, disconnect all customer runners and assume the service and its own API keys are compromised. An approved connector must be unusable, including through any alternate API. Recheck the same property for each new provider and storage adapter.

## Inputs and lifetime

1. Give `privateDraft` an absolute directory in private application storage, the original typed intent and an independent binding. Keep the directory outside the repository. Use opaque internal handles for the owner, organization and source. Never put credentials, raw commands or sign-in links in a plan.
2. The common template produces one data-only read. It binds a service field to one Capy variable, user, organization, project and branch. It preserves explicit false choices. Unknown properties, scopes and operations are refused. The private spec includes the template revision. New research changes no plan.
3. Save once. The directory must be owner-only. The version file is created exclusively with mode 0600. Load rechecks ownership, file type, size and canonical bytes against the original choices. A changed version requires a new review. Use independent authenticated storage for the choices and grants.
4. `review` returns the plan, id, version and SHA-256 of canonical plan JSON. Present the operation, source, destination, constraints, version and digest. Treat the decision as a compare-and-set on this exact tuple under the signed-in owner. Copying a prompt, saving the draft and completing vendor login confer no grant.

## Execution

The host supplies `PrivateRuntime`. Resolve `binding` and `isolation` from current trusted capabilities, never from names or text in the draft. Test isolation means the host confines both source and sink. Reject unknown isolation. Require verified isolation for test-only plans. If the provider cannot enforce a restriction, decline before fetching anything.

The host's `decision` returns the current tuple and status. Its `transfer` must recheck scope and authorization at use, obtain one field privately, and pipe it directly to the authorized Capy destination. It returns only saved, signed_out or refused. Reserve signed_out for a missing session **before** any write. Reconcile ambiguous writes separately. No arbitrary scripts, creation, replacement, deletion, sending, deployment or charges are supported.

Use `execute` for an approved autonomous operation. For intervention inside an open authenticated setup conversation use `runInFlow`. With no open conversation, `interactiveStep` opens one, checks the hello and pins the original hash across the handoff. `privateTrialFlow` supplies real local CLI dependencies and accepts loopback profiles only. Its host presents the Keep link privately to the person. A busy folder, wrong user, missing transport or failed handoff must stop this path. Only the conversation owner should end the flow.

For Supabase the trusted host supplies an absolute, verified CLI binary and an isolated tool home. Call `signInStep` in the authentication callback with a cancellation signal bounded by the conversation deadline. The macOS adapter emits only typed public challenge fields to the encrypted page. Keep constructs the URL on one vendor origin. Check the authorized account and source privately after login. The host must handle OS credential storage isolation independently. Never assume a temporary home isolates a system keychain.

The flow reloads the plan and approval after sign-in and attempts one more transfer. Check both `code` and `ended`. A saved value with a failed end record requires repairing the summary, never repeating the save. A dedicated sign-in conversation uses `authenticateInFlow` instead. It cannot report a save. Autonomous completion reporting and durable grant storage still require host integration.

## Local verification

Build the CLI, then run `bun test tests/connectors/`. In the sibling Brain checkout run `bun tests/vendorFlow.mjs`. This uses a synthetic encrypted page, synthetic grant and synthetic login with a real CLI write to the disposable service double. The optional real vendor challenge is documented in Brain. No test approves an actual account.
