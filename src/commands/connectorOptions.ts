import type { Command } from 'commander';

export function connectorOptions(command: Command) {
  return command
    .option('--from <id>', 'connector or draft ID')
    .option('--create-connector <directory>', 'review an unpublished connector in this same Keep flow')
    .option('--plan <file>', 'execute a public connector flow plan')
    .option('--plan-events', 'emit public flow progress as JSON lines on stderr')
    .option('--plan-agent-fd <fd>', 'inherited duplex socket for public flow events and scoped suggestions')
    .option('--definition-version <number>', 'exact version from fetch or package')
    .option('--hash <sha256>', 'exact digest from fetch or package')
    .option('--map <field=VARIABLE>', 'map one definition field per variable in order', (v: string, prev: readonly string[] = []) => [...prev, v])
    .option('--email-domain <field>', 'require this mapped email input to use the selected domain, repeat per input', (v: string, prev: readonly string[] = []) => [...prev, v])
    .option('--alternative <id>', 'offer another compatible saved connector, repeat per candidate', (v: string, prev: readonly string[] = []) => [...prev, v])
    .option('--checkout <directory>', 'paired checkout, repeat for all selected projects', (v: string, prev: readonly string[] = []) => [...prev, v]);
}

export const usesConnector = (options: Readonly<Record<string, unknown>>) =>
  ['from', 'plan', 'planEvents', 'planAgentFd', 'createConnector', 'definitionVersion', 'hash', 'map', 'emailDomain', 'alternative', 'checkout'].some(key => options[key] !== undefined);
