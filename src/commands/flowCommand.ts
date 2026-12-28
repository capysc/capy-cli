import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Command } from 'commander';
import { activeConnectorDeployment, supportsDetachedFlow } from '../config/connectorDeployment';
import { startAgentSignInInstead } from '../auth/agentSignIn';
import { ERROR_CODES } from '../types/index';
import { FlowRuntimeError } from '../errors/flowRuntimeError';
import { codeOf } from '../flow/codeOf';
import { nextStep } from '../flow/nextStep';
import { parsePlanText, readPlan } from '../flow/plan';
import { pending } from '../flow/progress';
import { allRecords, FlowStatus, readRecord, socketPath, type FlowRecord } from '../flow/record';

type Row = Readonly<Record<string, unknown>>;
const fail = (code: string): never => { throw new FlowRuntimeError(code); };
/** Tells the flow's own process which flow it is. */
const flowProcess = 'CAPY_CONTINUOUS_ID';
const shown = ({ owner, folder, conversation, ...record }: FlowRecord): Row =>
  ({ ok: record.status !== FlowStatus.Failed && record.status !== FlowStatus.Declined, ...record });
const readFile = (path: string) => { try { return readFileSync(path, 'utf8'); } catch { return fail('FILE_UNAVAILABLE'); } };
const seconds = (text: string, max: number) => /^\d{1,3}$/.test(text) && Number(text) <= max ? Number(text) : fail('INVALID_WAIT');

function start(planFile: string, connector?: string): Promise<Row> {
  if (process.versions.bun || process.platform === 'win32' || !supportsDetachedFlow() || process.env[flowProcess]) return fail('CONFIGURED_NODE_REQUIRED');
  const { steps } = readPlan(parsePlanText(readFile(planFile)));
  const flow = randomUUID();
  const child = fork(resolve(process.argv[1]), ['flow', 'run', resolve(planFile), ...(connector ? ['--connector', resolve(connector)] : [])],
    { env: { ...process.env, [flowProcess]: flow }, execArgv: [], detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  return new Promise((done, reject) => {
    child.once('error', () => reject(new FlowRuntimeError('FLOW_START_FAILED')));
    child.once('exit', () => reject(new FlowRuntimeError('FLOW_START_FAILED')));
    child.once('message', message => {
      const { code } = message as Readonly<{ code: string }>;
      if (code !== 'CONVERSATION_OPEN') return reject(new FlowRuntimeError(code));
      // The link opens once, so it is relayed here and never kept where status could show it.
      console.error(JSON.stringify(message));
      child.disconnect();
      child.unref();
      // The flow's own process may not have written its steps yet, and the agent copies them from here.
      done({ ...shown(readRecord(flow)), steps: pending(steps) });
    });
  });
}
async function wait(flow: string, after: number, until: number): Promise<Row> {
  const record = readRecord(flow);
  if (record.terminal || record.revision > after || Date.now() >= until) return shown(record);
  await delay(200);
  return wait(flow, after, until);
}
/** Hands a command to the flow's process. Only this user, on this computer, can reach it. */
function send(flow: string, command: Row, patience: number): Promise<Row> {
  if (readRecord(flow).terminal) return Promise.resolve(shown(readRecord(flow)));
  return new Promise((done, reject) => {
    const client = createConnection(socketPath(flow), () => client.write(JSON.stringify(command) + '\n'));
    client.once('error', () => reject(new FlowRuntimeError('FLOW_NOT_READY')));
    client.setTimeout(patience * 1000, () => { client.destroy(); done({ ok: true, flow, status: 'waiting' }); });
    client.toArray().then(parts => JSON.parse(Buffer.concat(parts as readonly Buffer[]).toString('utf8')) as Row)
      .then(reply => done(readRecord(flow).terminal ? { ...reply, terminal: true } : reply))
      .catch(() => {
        const record = readRecord(flow);
        return record.terminal ? done(shown(record)) : reject(new FlowRuntimeError('FLOW_NOT_REACHABLE'));
      });
  });
}
/** The keys this project's organization saved for a provider, without their values. The guide is still useful when they can't be read. */
async function savedFor(service: string): Promise<Row> {
  try {
    const { location } = await import('./connectorLocation');
    const { organizationKeys } = await import('../flow/savedKeys');
    const { api } = activeConnectorDeployment();
    const { binding } = await location(api, true);
    const keys = await organizationKeys(binding, api).list();
    return { savedKeys: keys.filter(key => key.service === service) };
  } catch (error) {
    const code = codeOf(error);
    return { savedKeys: null, savedKeysCode: code, savedKeysNext: nextStep(code) };
  }
}
async function guide(service?: string): Promise<Row> {
  const { flowGuide, connectorExample } = await import('../flow/guide');
  if (!service) return { ok: true, guide: flowGuide, connectorExample };
  const { AuthService } = await import('../auth/authService');
  const { fromCatalog } = await import('../flow/findConnector');
  const auth = new AuthService(activeConnectorDeployment().api, true);
  const signedIn = await auth.authenticateSilent();
  if (!signedIn.success) {
    // Agents run this first, so it hands back the link that fits this machine (keys or none), like every other command.
    startAgentSignInInstead(true, ERROR_CODES.AUTH_FAILED, signedIn.error_code);
    return fail('NOT_SIGNED_IN');
  }
  const { Auth } = await import('../flow/connector');
  const release = await fromCatalog(auth, service);
  const saved = release?.connector.auth === Auth.OrgKey ? await savedFor(service) : { savedKeys: [] };
  return { ok: true, guide: flowGuide, connector: release?.connector ?? null, ...(release ? {} : { connectorExample }), ...saved };
}
async function runProcess(planFile: string, connector?: string) {
  try {
    const { runFlow } = await import('../flow/run');
    await runFlow(process.env[flowProcess] ?? fail('CONFIGURED_NODE_REQUIRED'), readPlan(parsePlanText(readFile(planFile))), connector && readFile(connector));
  } catch (error) {
    if (process.connected) process.send?.({ code: codeOf(error) });
  }
}

async function output(work: () => Promise<Row> | Row) {
  try {
    const result = await work();
    console.log(JSON.stringify(typeof result.code === 'string' ? { ...result, next: nextStep(result.code, result.terminal === true, result) } : result));
    if (result.ok === false) process.exit(1);
  } catch (error) {
    const code = codeOf(error);
    console.log(JSON.stringify({ ok: false, code, next: nextStep(code) }));
    process.exit(1);
  }
}
const pairs = (rows: readonly string[]): Readonly<Record<string, string>> => {
  const entries = rows.map(text => {
    const at = text.indexOf('=');
    return at > 0 ? [text.slice(0, at), text.slice(at + 1)] as const : fail('INVALID_FLOW_COMMAND');
  });
  return new Set(entries.map(([k]) => k)).size === entries.length ? Object.fromEntries(entries) : fail('INVALID_FLOW_COMMAND');
};
const collect = (value: string, before: readonly string[]) => [...before, value];
const patience = '100';

export function registerFlowCommands(program: Command) {
  const group = program.command('flow').description('Get or change an app’s credentials and other values, with a person approving in Keep');
  group.command('guide [service]').option('--json').description('How to run a flow, and the connector for a provider. Read this first.')
    .action((service?: string) => output(() => guide(service)));
  group.command('start').requiredOption('--plan <file>', 'Your steps and the variables to save, as JSON')
    .option('--connector <file>', 'A connector you wrote, when Capy has none for this provider').option('--json')
    .description('Start a flow and print its Keep link')
    .action((opts: Readonly<{ plan: string; connector?: string }>) => output(() => start(opts.plan, opts.connector)));
  group.command('run <plan>', { hidden: true }).option('--connector <file>')
    .action((plan: string, opts: Readonly<{ connector?: string }>) => runProcess(plan, opts.connector));
  group.command('status [flow]').option('--json').description('Show a flow’s steps and state, or every flow started in this folder')
    .action((flow?: string) => output(() => flow ? shown(readRecord(flow))
      : { ok: true, flows: allRecords().filter(r => r.folder === process.cwd()).map(shown) }));
  group.command('wait <flow>').option('--after <revision>', 'Return when the revision is higher. Default: when the person has answered')
    .option('--seconds <n>', 'At most 60', '50').option('--json').description('Wait for the person or for the next change')
    .action((flow: string, opts: Readonly<{ after?: string; seconds: string }>) => output(() => {
      const record = readRecord(flow);
      const waiting = record.status === FlowStatus.Person ? record.revision : 0;
      return wait(flow, opts.after === undefined ? waiting : seconds(opts.after, 999), Date.now() + seconds(opts.seconds, 60) * 1000);
    }));
  group.command('fetch <flow> <url>').requiredOption('--step <id>').option('--method <method>', 'GET, POST, PUT, PATCH or DELETE', 'GET')
    .option('--body <json>').option('--save <field=VARIABLE>', 'Keep a reply field as this variable without showing it', collect, [])
    .option('--made <name>', 'What the new credential is called at the provider')
    .option('--again', 'Ask again. The person confirms in Keep that the earlier credential is gone.').option('--json')
    .description('Send a request with the person’s sign-in added')
    .action((flow: string, url: string, { step, method, body, save, made, again }: Readonly<{ step: string; method: string; body?: string; save: readonly string[]; made?: string; again?: boolean }>) =>
      output(() => send(flow, { do: 'fetch', step, url, method, body, save: pairs(save), made, again }, Number(patience))));
  group.command('exec <flow> <command...>').requiredOption('--step <id>')
    .option('--save <field=VARIABLE>', 'Keep a field of the output as this variable without showing it', collect, [])
    .option('--made <name>', 'What a new credential is called at the provider. Leave out for one that already exists.')
    .option('--again', 'Ask again. The person confirms in Keep that the earlier credential is gone.').option('--json')
    .description('Run the provider’s own tool with the person’s sign-in. Put its command after --')
    .action((flow: string, [tool, ...args]: readonly string[], { step, save, made, again }: Readonly<{ step: string; save: readonly string[]; made?: string; again?: boolean }>) =>
      output(() => send(flow, { do: 'exec', step, tool, args, save: pairs(save), made, again }, Number(patience))));
  group.command('ask <flow>').requiredOption('--step <id>').requiredOption('--question <text>')
    .requiredOption('--option <value=label>', 'Repeat for each choice', collect, []).option('--seconds <n>', 'At most 600', patience).option('--json')
    .description('Ask the person in Keep where a value should come from, when the choices are known only after the sign-in. Never for a secret.')
    .action((flow: string, opts: Readonly<{ step: string; question: string; option: readonly string[]; seconds: string }>) =>
      output(() => send(flow, { do: 'ask', step: opts.step, question: opts.question,
        options: Object.entries(pairs(opts.option)).map(([value, label]) => ({ value, label })) }, seconds(opts.seconds, 600))));
  group.command('sign-in <flow>').requiredOption('--step <id>').option('--seconds <n>', 'At most 600', '600').option('--json')
    .description('Ask the person whether to sign in to the provider with another account, when this one doesn’t have what the app needs')
    .action((flow: string, opts: Readonly<{ step: string; seconds: string }>) =>
      output(() => send(flow, { do: 'sign-in', step: opts.step }, seconds(opts.seconds, 600))));
  group.command('enter <flow>').requiredOption('--step <id>').requiredOption('--variable <VARIABLE>', 'One variable from the plan')
    .option('--service <id>', 'Whose value it is, if it comes from a provider').option('--page <url>', 'The provider’s page where a person finds it')
    .option('--line <text>', 'Where to go from that page').option('--page-name <text>', 'A short description of that page, needed for an organization’s key').option('--seconds <n>', 'At most 600', patience).option('--json')
    .description('Ask the person to type a value in Keep, or pick one already in Capy. You never see it.')
    .action((flow: string, { step, variable, service, page, line, pageName, seconds: limit }: Readonly<{ step: string; variable: string; service?: string; page?: string; line?: string; pageName?: string; seconds: string }>) =>
      output(() => send(flow, { do: 'enter', step, variable, service, page, line, pageName }, seconds(limit, 600))));
  group.command('copy <flow>').requiredOption('--step <id>').requiredOption('--variable <VARIABLE>', 'One variable from the plan')
    .requiredOption('--service <id>', 'The provider').requiredOption('--key <label>', 'The label of a key in savedKeys').option('--json')
    .description('Copy a key the organization saved into this flow. You never see it.')
    .action((flow: string, { step, variable, service, key }: Readonly<{ step: string; variable: string; service: string; key: string }>) =>
      output(() => send(flow, { do: 'copy', step, variable, service, label: key }, Number(patience))));
  group.command('result <flow>').requiredOption('--step <id>').requiredOption('--value <NAME=value>', 'What the step found. Never a secret.').option('--json')
    .description('Show the person what a step found, beside that step in Keep')
    .action((flow: string, opts: Readonly<{ step: string; value: string }>) =>
      output(() => send(flow, { do: 'result', step: opts.step, result: pairs([opts.value]) }, Number(patience))));
  group.command('save <flow>').requiredOption('--step <id>').requiredOption('--code <file>', 'The commands or code you used, without values')
    .option('--value <VARIABLE=value>', 'A value you suggest. Never a secret. The person can change it.', collect, [])
    .option('--ending <VARIABLE=text>', 'What that value must still end with if the person changes it', collect, []).option('--seconds <n>', 'At most 600', patience).option('--json')
    .description('Ask the person once to save everything in the plan')
    .action((flow: string, opts: Readonly<{ step: string; code: string; value: readonly string[]; ending: readonly string[]; seconds: string }>) =>
      output(() => send(flow, { do: 'save', step: opts.step, values: pairs(opts.value), endings: pairs(opts.ending), code: readFile(opts.code) }, seconds(opts.seconds, 600))));
}
