#!/usr/bin/env bash
# Bun's mock.module() is process-wide — mocked modules leak across files in a
# single bun test run.  Work around this by running each file that uses
# mock.module() in its own subprocess, then batching the rest together.

set -euo pipefail
cd "$(dirname "$0")/.."

# Tests run with cwd inside this repo — never let a command flow's keep.lock
# auto-commit (CAP-303) create real commits here.
export CAPY_NO_AUTOCOMMIT=1

# No test may launch the developer's browser. `openScreen` reads this before
# calling `open()`; it is the backstop for the tests that go through a command
# (the sign-in callback, the deploy page), where the flag is not theirs to pass.
export CAPY_WEB_NO_OPEN=1

# CAP-1039: no test may start a real sign-in for a refusal (see tests/preload.ts).
export CAPY_TEST_NO_AGENT_SIGN_IN=1

# No test may report this checkout's repo as a project link (CAP-697); tests that exercise reporting opt back in.
export CAPY_NO_REPO_LINK=1

FAIL=0

# Files that use mock.module() — must run in isolation
ISOLATED_FILES=(
  tests/service/coDecryptContext.test.ts
  tests/auth/authService.test.ts
  tests/commands/branchKeepFile.test.ts
  tests/commands/capyCommand.test.ts
  tests/commands/staleSyncHash.test.ts
  tests/commands/statusSeesNewerPushes.test.ts
  tests/commands/readOnlyRun.e2e.test.ts
  tests/commands/kickCommand.test.ts
  tests/commands/usersWithoutFolder.test.ts
  tests/commands/orgSelectionWithoutFolder.test.ts
  tests/commands/orgSwitchRepoOrgGuard.test.ts
  tests/commands/redeemRepoOrgGuard.test.ts
  tests/commands/inviteCommand.test.ts
  tests/config/globalConfig.test.ts
  tests/core/projectManager.test.ts
  tests/core/discovery.test.ts
  tests/core/findings.test.ts
  tests/core/summary.test.ts
  tests/crypto/keyResolver.test.ts
  tests/crypto/keyResolverLegacyKeychainMode.test.ts
  tests/crypto/localKey.test.ts
  tests/crypto/keyStability.test.ts
  tests/crypto/runKeyResolver.test.ts
  tests/crypto/zeroTrust.test.ts
  tests/commands/logoutCleanup.test.ts
  tests/commands/mintDeployTokenScope.test.ts
  tests/commands/deployDokployWarningOnce.test.ts
  tests/commands/deployDokploySystemStoreToken.test.ts
  tests/commands/deployCiChangeGate.test.ts
  tests/commands/deployCiTargetsRecord.test.ts
  tests/commands/deployThroughConnector.test.ts
  tests/deploy/outFind.test.ts
  tests/commands/connectPublished.test.ts
  tests/commands/connectSignsIn.test.ts
  tests/commands/deployTargetConflict.test.ts
  tests/commands/deployRevokeWiring.test.ts
  tests/commands/deployDirectModeTiming.test.ts
  tests/commands/deployDokployPickerTokenEnv.test.ts
  tests/commands/deployPickerBaseUrlSave.test.ts
  tests/commands/projectPickerWiring.test.ts
  tests/files/fileManager.test.ts
  tests/ui/promptEngine.test.ts
  tests/commands/decryptCommand.test.ts
  tests/commands/roleAccessGuards.test.ts
  tests/commands/recoverCommand.test.ts
  tests/commands/recoverKdf.test.ts
  tests/commands/cleanupOrgData.test.ts
  tests/config/profileConfig.test.ts
  tests/commands/byocCommand.test.ts
  tests/service/serviceClient.test.ts
  tests/commands/profileCommand.test.ts
  tests/commands/localOnlyFlow.test.ts
  tests/ui/secretsScreenSearchHashing.test.ts
  tests/commands/rotatePromotesThenRotates.test.ts
  tests/commands/rotateRefusals.test.ts
  tests/commands/removeCommand.test.ts
  tests/commands/editNamePrompt.test.ts
  tests/commands/connectDokploy.test.ts
  tests/commands/gateFirst.test.ts
  tests/commands/bootstrapNoSecrets.test.ts
  tests/commands/bootstrapBranch.test.ts
  tests/commands/bareCapyCommit.test.ts
  tests/commands/initialSetupTrackedKeep.test.ts
  tests/commands/initialSetupCancel.test.ts
  tests/commands/initialSetupLocalTrackedKeep.test.ts
  tests/commands/agentSetup.test.ts
  tests/sync/missingEnvFile.test.ts
  tests/commands/dryRunNoWrites.test.ts
  tests/commands/deployGate.test.ts
  tests/system/systemStore.test.ts
  tests/system/systemStoreFreshStore.test.ts
  tests/commands/systemCommand.test.ts
  tests/commands/projectsCommand.test.ts
  tests/commands/projectsDeleted.test.ts
  tests/commands/projectsInteractive.test.ts
  tests/commands/projectsSingleRequest.test.ts
  tests/commands/projectsScreenData.test.ts
  tests/commands/projectsLazyLoad.test.ts
  tests/commands/projectLifecycleCommand.test.ts
  tests/commands/projectCreateCommand.test.ts
  tests/commands/projectRenameCommand.test.ts
  tests/commands/secretsCommand.test.ts
  tests/commands/runCommandSystemStore.test.ts
  tests/commands/runComposeWarning.test.ts
  tests/commands/connectDiscoveryRouting.test.ts
  tests/commands/agentsCommand.test.ts
  tests/commands/transportCommand.test.ts
  tests/commands/pairCommand.test.ts
  tests/commands/pairAgentCommand.test.ts
  tests/commands/pairEntry.test.ts
  tests/commands/deployVercelApiMode.test.ts
  tests/deploy/vercelApiModeTokenStore.test.ts
  tests/commands/systemSetKeyHelp.test.ts
  tests/commands/deployVercelSetupPicker.test.ts
  tests/deploy/vercelSetupTokenStore.test.ts
  # Reads process.stdout.isTTY/columns/rows directly; on CI's Linux runner an
  # earlier batch file left isTTY unassignable ("readonly property").
  tests/ui/terminalQr.test.ts
)

# Build a grep pattern to exclude isolated files from the batch run
EXCLUDE_PATTERN=""
for f in "${ISOLATED_FILES[@]}"; do
  if [ -n "$EXCLUDE_PATTERN" ]; then
    EXCLUDE_PATTERN="$EXCLUDE_PATTERN|$f"
  else
    EXCLUDE_PATTERN="$f"
  fi
done

echo "=== Running isolated test files (mock.module) ==="
for f in "${ISOLATED_FILES[@]}"; do
  echo "--- $f ---"
  if ! bun test "$f" 2>&1; then
    FAIL=1
    echo "FAIL: $f"
  fi
done

echo ""
echo "=== Running batch test files ==="
# Collect non-isolated test files
BATCH_FILES=()
while IFS= read -r f; do
  SKIP=0
  for iso in "${ISOLATED_FILES[@]}"; do
    if [[ "$f" == *"$iso" ]]; then
      SKIP=1
      break
    fi
  done
  if [ "$SKIP" -eq 0 ]; then
    BATCH_FILES+=("$f")
  fi
done < <(find tests -name '*.test.ts' -not -path '*/e2e/*' -not -path '*/plugins/*' | sort)

if [ ${#BATCH_FILES[@]} -gt 0 ]; then
  if ! bun test "${BATCH_FILES[@]}" 2>&1; then
    FAIL=1
    echo "FAIL: batch run"
  fi
fi

exit $FAIL
