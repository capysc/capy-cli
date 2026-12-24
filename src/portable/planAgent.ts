import { randomUUID } from 'node:crypto';
import { fstatSync } from 'node:fs';
import { Socket } from 'node:net';
import { continuousId, publicReply, recordProgress } from '../commands/continuousFlow';
import { validPublicInput, type PublicInputKind, type PublicRequest } from './publicInputs';
import type { FlowPlan } from './flowContract';

type Event = Readonly<{
  bindings?: Readonly<Record<string, string>>;
  checklist?: readonly Readonly<{id: string; title: string; status: string}>[];
  conversation?: string;
  saved?: readonly string[];
  code?: import('./discoveryFailure').DiscoveryCode;
  event?: 'progress' | 'receipt'; previous?: Readonly<{ step: string; status: string }>;
  step?: string; status: string; panel?: string; turn?: number; field?: string;
  count?: number; parent?: string; account?: string; deadline?: number;
  request?: string; inputKind?: PublicInputKind; inputs?: readonly string[]; source?: 'keep' | 'agent' | 'prefill';
}>;
type Candidate = Readonly<{ field: string; account: string; value: string; parent?: string }>;
const reference = (v: unknown): v is string => validPublicInput('reference', v);
const row = (x: unknown): x is Readonly<Record<string, unknown>> =>
  !!x && typeof x === 'object' && !Array.isArray(x);

function attach(fd: string) {
  if (process.versions.bun || !/^[1-9][0-9]{0,4}$/.test(fd) || Number(fd) < 3 || !fstatSync(Number(fd)).isSocket())
    throw Error('INVALID_AGENT_CHANNEL');
  const socket = new Socket({ fd: Number(fd), readable: true, writable: true });
  if (!socket.readable || !socket.writable) {
    socket.destroy();
    throw Error('INVALID_AGENT_CHANNEL');
  }
  socket.on('error', () => socket.destroy());
  socket.resume();
  return socket;
}

// No stdin, file paths or recorded answers. The attached caller must echo a
// per-question nonce. A disconnected or slow caller hands control back to Keep.
async function reply(socket: Socket, deadline: number): Promise<unknown> {
  if (socket.destroyed || !socket.readable || Date.now() >= deadline) return;
  const read = (prior: string): Promise<unknown> => new Promise(resolve => {
    const finish = (answer?: unknown) => {
      clearTimeout(timer);
      socket.off('data', receive);
      socket.off('close', close);
      socket.off('end', close);
      resolve(answer);
    };
    const close = () => finish();
    const receive = (chunk: Buffer) => {
      const frame = prior + chunk.toString('utf8');
      if (frame.length > 4096 || Date.now() >= deadline) return close();
      if (!frame.includes('\n')) return finish(read(frame));
      try { finish(JSON.parse(frame)); } catch { close(); }
    };
    const timer = setTimeout(close, Math.max(1, deadline - Date.now()));
    socket.once('close', close);
    socket.once('end', close);
    socket.once('data', receive);
  });
  return read('');
}

export function planAgent(plan: FlowPlan, events?: boolean, fd?: string) {
  const socket = (() => {
    if (fd === undefined) return undefined;
    try { return attach(fd); } catch { throw Error('INVALID_AGENT_CHANNEL'); }
  })();
  const prepare = async () => {
    const independent = continuousId();
    const run = independent ?? randomUUID();
    const emit = (event: Event) => {
      const frame = { v: 1, event: 'progress', run, connector: plan.connector, action: plan.action ?? 'add', ...event };
      if (independent) recordProgress(frame);
      const line = JSON.stringify(frame) + '\n';
      if (events) process.stderr.write(line);
      if (socket?.writable && socket.writableLength < 65536) socket.write(line);
    };
    const request = async (event: Event, until: number): Promise<readonly Candidate[]> => {
      if (independent && event.status === 'prefill') return [];
      if ((!independent && (!socket?.writable || !socket.readable)) || until <= Date.now()) {
        if (event.status === 'input') emit(event);
        return [];
      }
      const id = randomUUID();
      const incoming = independent ? publicReply(run, id, until) : socket ? reply(socket, until) : undefined;
      emit({ ...event, request: id, deadline: until });
      const frame = await incoming;
      if (!row(frame) || Object.keys(frame).some(k => !['run', 'request', 'candidates'].includes(k)) || frame.run !== run || frame.request !== id || !Array.isArray(frame.candidates) ||
          frame.candidates.length > 16 || Date.now() >= until) return [];
      return frame.candidates.flatMap((c: unknown) =>
        row(c) && Object.keys(c).every(k => ['field', 'account', 'parent', 'value'].includes(k)) &&
        reference(c.field) && reference(c.account) &&
        (c.parent === undefined || reference(c.parent)) && typeof c.value === 'string' && c.value.length <= 254
          ? [{ field: c.field, account: c.account, parent: c.parent, value: c.value }] : []);
    };
    const inputs = plan.steps.flatMap(step => step.inputs ?? []);
    emit({ status: 'accepted', inputs, bindings: plan.bind, count: plan.steps.length,
      checklist: plan.steps.map(({id,title})=>({id,title,status:'pending'})) });
    const prefills = inputs.length ? await request({ status: 'prefill', inputs }, Date.now() + 3000) : [];
    const suggest = async (step: string, turn: number, field: string, account: string, deadline: number,
      eligible: (value: string) => boolean, input: PublicRequest) => {
      const owner = plan.steps.find(s => s.id === step && s.inputs?.includes(field));
      const { inputKind } = input;
      const parent = inputKind === 'email' ? input.parent : undefined;
      if (!owner || !('panels' in owner) || !owner.panels.includes(inputKind === 'email' ? 'text' : 'select') ||
          !reference(account) ||
          (parent !== undefined && !reference(parent))) return;
      const accept = (items: readonly Candidate[]) => {
        const matches = items.filter(c => c.field === field && c.account === account && c.parent === parent);
        return matches.length === 1 && validPublicInput(inputKind, matches[0].value) &&
          eligible(matches[0].value) ? matches[0].value : undefined;
      };
      const early = accept(prefills);
      const facts = { step, turn, field, account, ...input } as const;
      const value = early ?? accept(await request({ ...facts, status: 'input' }, Math.min(deadline, Date.now() + 30000)));
      emit({ step, turn, field, status: 'decision', source: early ? 'prefill' : value ? 'agent' : 'keep' });
      return value;
    };
    return { emit, suggest };
  };
  return { prepare, close: () => {
    socket?.end();
    socket?.unref();
  } };
}
