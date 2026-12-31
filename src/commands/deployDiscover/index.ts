/**
 * The real wiring of `capy deploy dokploy --discover` (CAP-703): silent auth,
 * the org system store, the real Dokploy API, the user's own `gh` login.
 * The behaviour lives in `./command.ts`, which takes all of it as injectable
 * seams; this file only plugs the real ones in and prints.
 */
import { startAgentSignInInstead } from '../../auth/agentSignIn';
import { noTerminalTyped } from '../../core/requestedOrg';
import { readFileSync } from 'node:fs';
import { createDokployClient } from '../../deploy/dokployApi';
import { realBaseUrlStoreOpener, savedDokployTargetUrl } from '../../deploy/dokployBaseUrl';
import { dokployConnectorSecret } from '../connectors/dokploy';
import { vercelConnectorSecret } from '../connectors/vercel';
import { newPrBranchName } from '../keepLockPr';
import { realGithub } from '../secretsSet';
import { resolveSilentContext } from '../secretsSetCommand';
import { createVercelClient } from '../../deploy/vercelApi';
import { DeployDiscoverIo, DeployDiscoverOpts, runDeployDokployDiscover } from './command';
import { runConnectorDiscover, type ConnectorDiscoverIo } from './connector';
import { DeployVercelDiscoverIo, DeployVercelDiscoverOpts, runDeployVercelDiscover } from './vercel';

export async function realDeployDiscoverIo(devMode: boolean, cwd: string = process.cwd()): Promise<DeployDiscoverIo> {
  const savedBaseUrl = await savedDokployTargetUrl(cwd);
  return {
    devMode,
    env: process.env,
    savedBaseUrl: () => savedBaseUrl,
    openBaseUrlStore: (orgId) => realBaseUrlStoreOpener(orgId, devMode)(),
    readFile: (path) => readFileSync(path, 'utf-8'),
    context: async () => {
      const resolved = await resolveSilentContext(devMode);
      // CAP-1039: a missing sign-in in an agent run starts the sign-in instead of stopping.
      if (!resolved.ok) startAgentSignInInstead(noTerminalTyped(), resolved.code, resolved.reason);
      return resolved.ok
        ? { ok: true, orgId: resolved.context.orgId, client: resolved.context.client }
        : { ok: false, code: resolved.code, message: resolved.message };
    },
    getConnectorSecret: dokployConnectorSecret,
    dokploy: (baseUrl, token) => createDokployClient(baseUrl, token),
    github: realGithub,
    branchName: () => newPrBranchName(new Date(), undefined, 'dokploy-targets'),
    progress: (line) => {
      process.stderr.write(`${line}\n`);
    },
  };
}

/**
 * `capy deploy dokploy --discover`: prints ONE JSON document on stdout, in a terminal or not, and returns the exit code.
 * `io` is the seam tests use; the real command passes none.
 */
export async function deployDokployDiscoverCommand(
  opts: DeployDiscoverOpts,
  devMode: boolean = false,
  io?: DeployDiscoverIo,
): Promise<number> {
  const { exitCode, body } = await runDeployDokployDiscover(opts, io ?? (await realDeployDiscoverIo(devMode)));
  console.log(JSON.stringify(body, null, 2));
  return exitCode;
}

/** The real wiring of `capy deploy vercel --discover` (CAP-696): silent auth, the org system store, the real (read-only) Vercel API, the user's own `gh` login. */
export async function realVercelDiscoverIo(devMode: boolean): Promise<DeployVercelDiscoverIo> {
  return {
    devMode,
    env: process.env,
    readFile: (path) => readFileSync(path, 'utf-8'),
    context: async () => {
      const resolved = await resolveSilentContext(devMode);
      // CAP-1039: a missing sign-in in an agent run starts the sign-in instead of stopping.
      if (!resolved.ok) startAgentSignInInstead(noTerminalTyped(), resolved.code, resolved.reason);
      return resolved.ok
        ? { ok: true, orgId: resolved.context.orgId, client: resolved.context.client }
        : { ok: false, code: resolved.code, message: resolved.message };
    },
    // Discovery only reads Vercel: the import-side token, like Dokploy's discovery.
    getSecret: vercelConnectorSecret,
    // Names only: the client drops any value a response carries.
    vercel: (token) => createVercelClient(token, { dropValues: true }),
    github: realGithub,
    branchName: () => newPrBranchName(new Date(), undefined, 'vercel-targets'),
    progress: (line) => {
      process.stderr.write(`${line}\n`);
    },
  };
}

/**
 * `capy deploy vercel --discover`: prints ONE JSON document on stdout, in a terminal or not, and returns the exit code.
 * `io` is the seam tests use; the real command passes none.
 */
export async function deployVercelDiscoverCommand(
  opts: DeployVercelDiscoverOpts,
  devMode: boolean = false,
  io?: DeployVercelDiscoverIo,
): Promise<number> {
  const { exitCode, body } = await runDeployVercelDiscover(opts, io ?? (await realVercelDiscoverIo(devMode)));
  console.log(JSON.stringify(body, null, 2));
  return exitCode;
}

/** The real wiring of `capy deploy <provider> --discover` through a published connector. */
export async function realConnectorDiscoverIo(id: string, devMode: boolean, cwd: string = process.cwd()): Promise<ConnectorDiscoverIo> {
  const { openSystemStore } = await import('../../system/systemStore');
  const { listTargets } = await import('../../deploy/config');
  return {
    devMode,
    env: process.env,
    readFile: (path) => readFileSync(path, 'utf-8'),
    context: async () => {
      const resolved = await resolveSilentContext(devMode);
      // CAP-1039: a missing sign-in in an agent run starts the sign-in instead of stopping.
      if (!resolved.ok) startAgentSignInInstead(noTerminalTyped(), resolved.code, resolved.reason);
      return resolved.ok
        ? { ok: true, orgId: resolved.context.orgId, client: resolved.context.client }
        : { ok: false, code: resolved.code, message: resolved.message };
    },
    openStore: (orgId) => openSystemStore({ orgId, devMode }),
    savedAddress: (kind, option) => {
      const address = listTargets(cwd).find((t) => t.kind === kind)?.options[option];
      return typeof address === 'string' ? address : undefined;
    },
    github: realGithub,
    branchName: () => newPrBranchName(new Date(), undefined, `${id}-targets`),
    progress: (line) => {
      process.stderr.write(`${line}\n`);
    },
  };
}

/** Prints ONE JSON document on stdout, in a terminal or not, and returns the exit code. */
export async function deployConnectorDiscoverCommand(connector: Parameters<typeof runConnectorDiscover>[0], opts: DeployDiscoverOpts, devMode: boolean = false): Promise<number> {
  const { exitCode, body } = await runConnectorDiscover(connector, opts, await realConnectorDiscoverIo(connector.id, devMode));
  console.log(JSON.stringify(body, null, 2));
  return exitCode;
}
