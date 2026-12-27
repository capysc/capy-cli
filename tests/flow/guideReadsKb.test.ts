/** The flow guide sends the agent to Capy's own guide for the provider, whether or not Capy has a connector for it. */
import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { Command } from 'commander';
import { AuthService } from '../../src/auth/authService';
import * as deployment from '../../src/config/connectorDeployment';
import { sealedOrigins } from '../../src/config/installation';
import { registerFlowCommands } from '../../src/commands/flowCommand';
import { connectorExample } from '../../src/flow/guide';

afterEach(() => mock.restore());

async function guide(args: readonly string[], release: Response) {
  spyOn(deployment, 'activeConnectorDeployment').mockReturnValue(sealedOrigins);
  spyOn(AuthService.prototype, 'authenticateSilent').mockResolvedValue({ success: true });
  spyOn(AuthService.prototype, 'getValidToken').mockResolvedValue({ access_token: 'test' } as Awaited<ReturnType<AuthService['getValidToken']>>);
  spyOn(globalThis, 'fetch').mockResolvedValue(release);
  const printed = spyOn(console, 'log').mockImplementation(() => undefined);
  const program = new Command();
  registerFlowCommands(program);
  await program.parseAsync(['flow', 'guide', ...args, '--json'], { from: 'user' });
  return JSON.parse(String(printed.mock.calls.at(-1)?.[0])) as Readonly<{ ok: boolean; guide: readonly string[]; connector?: unknown }>;
}

test.each([
  ['a connector', ['example'], () => Response.json(connectorExample), true],
  ['no connector', ['example'], () => Response.json({}, { status: 404 }), false],
  ['no service named', [], () => Response.json({}, { status: 404 }), false],
] as const)('with %s, it says to read capy kb before the plan is written', async (_, args, release, hasConnector) => {
  const result = await guide(args, release());
  expect(result.ok).toBe(true);
  expect(Boolean(result.connector)).toBe(hasConnector);
  const kb = result.guide.findIndex(line => line.includes('capy kb SERVICE --json'));
  expect(kb).toBeGreaterThanOrEqual(0);
  expect(kb).toBeLessThan(result.guide.findIndex(line => line.includes('Write a plan file')));
});
