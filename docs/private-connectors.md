# Private connector integration

The pilot supports a single, repeatable read of an existing Supabase project's publishable key into one Capy variable. The runner and its storage belong on a customer-controlled machine. Keep can guide approval and sign-in. Copying an agent prompt, writing a draft or signing in gives no permission to run other operations.

## Agent-led sign-in

Assume the person has no terminal. The agent runs the staging commands on their runner and presents Keep links in the conversation. Never ask them to run a command. Start with `capy-staging kb supabase --json`. When signed out, the CLI starts a sign-in-only request. For an older build returning `NOT_SIGNED_IN`, the agent can request the same link with `capy-staging --remote --json`. Never fall back to production.

For `PAIR_APPROVAL_PENDING` or `PAIR_LINK_RENEWED`, show the clickable link, matching code, fingerprint, expiry and QR. Wait for the person to approve in Keep and return the four-character Capy handoff code. Follow the returned `answer.wait` with that code as a separate argument, then rerun the original read and check its revision. Never request vendor verification codes, passwords, tokens or keys in chat. A Capy sign-in sends no keys.

Check the exact signed-in organization, paired directory, project and active branch before drafting. Stop on a mismatch. Missing runner keys require a distinct Keep pairing approval. Supabase sign-in and source selection happen in Keep, followed by a separate approval for each Capy save location. A completed proposal already includes the first read. Never repeat the transfer.

## Staging trial

Build with `bun run build` in the CLI checkout. Run its `bin/capy-staging` from the paired Capy project folder. The profile needs a current Capy session, a local key and an active Keep Transport. Use a staging project and branch you control. The user's organization, destination project and active Capy branch must match the reviewed draft at every run.

On the arm64 runner, install the native executable from the official `@supabase/cli-darwin-arm64` or `@supabase/cli-linux-arm64` 3.6.0 package as `~/.capy-staging/tools/supabase-3.6.0`. The binary must be owned by the user, executable, a regular file and not group- or world-writable. Verify SHA-256 `f714710699da82391fb5fd6c165c7992c656299553dcf8c025eebad2716f54f0` on Linux or `3c1fd3e4a828be85b775eacf38533f97bb4c5c60d3719cd904d8b6de5a2a8d19` on macOS and ensure `/usr/bin/python3` is available. The runner refuses any other binary and never takes a command from a generated draft.

Use the prompt from Keep to supply the internal Capy organization ID and template revision. Leave out the source to sign in and select the exact existing project yourself in Keep, including the intended preview branch if applicable. The local draft is created only after selection. Approval is a separate flow. With a known reference you can instead pass `--source <project-ref>` and defer sign-in to the approval flow. The example assumes `capy-staging` resolves to this checkout.

```sh
capy-staging kb supabase --json
capy-staging connector draft supabase --id my-app --organization "$ORG_ID" --project "$PROJECT_ID" --branch "$BRANCH" \
  --tailscale --field publishable --variable SUPABASE_PUBLISHABLE_KEY \
  --revision "$TEMPLATE_REVISION" --prefer-cli true --json
capy-staging connector check my-app --json
capy-staging connector propose my-app --tailscale --json
```

Stop after the first proposal completes. Only for a separately requested later read, use `capy-staging connector run my-app --tailscale --json`. To retire the local approval when requested, use `capy-staging connector disconnect my-app --json`.

For the staging test VM, update its isolated `capy-staging` build before each trial and verify the installed commands, staging origins and Brain revision inside the VM. Never import a host session. A Linux guest without Tailscale can use a trusted local host for navigation only. The guest launcher gives the process an anonymous pipe on descriptor 3 and sets `CAPY_STAGING_TAILNET_PIPE=1` only for that process. Forward the single private URL over a private stream to the host’s `presentOnTailnet` function. Keep the stream out of terminals, logs and files. Close the handoff when the command ends. Authentication, connector storage, approval checks and key processing stay inside the VM.

Omit `--tailscale` to open Keep in the runner's browser. On staging, `--tailscale` can instead offer a temporary, one-use HTTPS entry on this Mac's tailnet. The Mac needs the Tailscale application and Serve enabled. Open the entry printed on stderr from a device signed in to the same Tailscale account. It accepts a browser submission before redirecting to the private Keep conversation. Finish the flow promptly. The entry lasts up to four minutes and the interactive run allows about four and a half minutes including review, authorization and transfer. No CLI text includes the private Keep URL, vendor challenge or verification code.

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
