import type { terminalProof } from './terminalCapability';
import { validPairingChallenge, validPairingReply, type PairingRules } from '../conversation/terminalPairing';
import { ProviderFailure } from './providerFailure';
import { generateKeyPairSync, privateDecrypt } from 'node:crypto';
import { EventEmitter, on } from 'node:events';
import { stripVTControlCharacters } from 'node:util';
import type { ConversationRun } from '../conversation/engine';

type Flow = Pick<ConversationRun, 'state' | 'send' | 'nextNumber' | 'next' | 'update'>;
export type Launch = Readonly<{ file: string; cwd: string; env: Readonly<Record<string, string>> }>;
export type Challenge = Readonly<{ base: string; session: string; publicKey: string }>;

type ParametersPolicy = Readonly<Record<string, string>>;
export function challengeIn(text: string, challenge: Challenge, rules: PairingRules, params: ParametersPolicy) {
  const plain = stripVTControlCharacters(text);
  const start = plain.indexOf(challenge.base + '?');
  if (start < 0 || (start > 0 && !/\s/.test(plain[start - 1])) ||
      plain.indexOf(challenge.base + '?', start + 1) !== -1) return;
  const raw = plain.slice(start).replace(/\r?\n[ \t]+/g, '').split(/\s/)[0];
  if (!URL.canParse(raw)) return;
  const url = new URL(raw);
  if (
    url.protocol !== 'https:' ||
    url.origin + url.pathname !== challenge.base ||
    url.username ||
    url.password ||
    url.hash
  )
    return;
  const session = url.searchParams.get(challenge.session);
  const publicKey = url.searchParams.get(challenge.publicKey);
  if (
    session &&
    publicKey &&
    url.searchParams.getAll(challenge.session).length === 1 &&
    url.searchParams.getAll(challenge.publicKey).length === 1 &&
    (url.searchParams.size === Object.keys(params).length + 2 &&
      Object.entries(params).every(([key, value]) => url.searchParams.get(key) === value)) &&
    validPairingChallenge(session, publicKey, rules)
  )
    return { session, publicKey };
}

export async function code(
  run: Flow,
  provider: string,
  challenge: NonNullable<ReturnType<typeof challengeIn>> | Readonly<{
    protocol: 'oauth-pkce'; hash?: string; session: string; challenge: string; clientId: string; endpoint: string; scope: string;
  }>,
  deadline: number,
  proof?: ReturnType<typeof terminalProof>['wire'],
  rules?: PairingRules,
) {
  if (run.state.pending || Date.now() >= deadline) return;
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const modulus = keys.publicKey.export({ format: 'jwk' }).n;
  if (!modulus) return;
  const id = 'vendor-' + challenge.session + '-1';
  const pending = {
    id,
    n: run.nextNumber,
    goal: 'connector',
    fingerprint: id,
    kind: 'form',
    fields: [{ name: 'sealed' }],
  } as const;
  const oauth = 'protocol' in challenge;
  const turn = { kind: 'provider-auth', id, provider, ...challenge, modulus, ...(oauth ? {} : { attempt: 1, ...proof }) };
  await run.send('turn', { v: 1, turn }, (s) => ({ ...s, pending }));
  const event = await run.next(deadline);
  if (
    event.kind !== 'answer' ||
    event.secret ||
    event.question.fingerprint !== id ||
    event.answer.turn !== id ||
    !('values' in event.answer) ||
    Date.now() >= deadline
  )
    return;
  run.update((s) => ({ ...s, pending: null }));
  const sealed = event.answer.values.sealed;
  if (Object.keys(event.answer.values).length !== 1 || !/^[A-Za-z0-9_-]{342}$/.test(sealed)) return;
  const reply = privateDecrypt(
    {
      key: keys.privateKey,
      oaepHash: 'sha256',
      oaepLabel: Buffer.from(challenge.session + '/' + id + '/sealed'),
    },
    Buffer.from(sealed, 'base64url'),
  ).toString('utf8');
  if (oauth && (reply === '!denied' || reply === '!scope' || reply === '!unavailable'))
    throw new ProviderFailure(reply === '!scope' ? 'scope' : reply === '!denied' ? 'denied' : 'unavailable', 'signin');
  const valid = oauth ? /^[A-Za-z0-9._~-]{1,180}$/.test(reply) : rules && validPairingReply(reply, rules);
  return valid ? reply : undefined;
}

// Only the pinned tool receives the answer. Terminal data never enters the
// connector sandbox, diagnostics, logs, or conversation transcript.
export async function terminalLogin(
  launch: Launch,
  args: readonly string[],
  challenge: Challenge,
  provider: string,
  run: Flow,
  deadline: number,
  check: () => Promise<void>,
  proof: ReturnType<typeof terminalProof>['wire'],
  params: ParametersPolicy,
  rules: PairingRules,
) {
  const terminal = await import('@lydell/node-pty');
  await check();
  const child = terminal.spawn(launch.file, [...args], {
    cwd: launch.cwd,
    env: { ...launch.env },
    cols: 1024,
    rows: 40,
    name: 'xterm-256color',
  });
  const stream = new EventEmitter();
  const events = on(stream, 'frame');
  const data = child.onData((value) => stream.emit('frame', { value }));
  const end = child.onExit(({ exitCode }) => stream.emit('frame', { exitCode }));
  const timer = setTimeout(() => stream.emit('frame', { exitCode: 1 }), Math.max(1, deadline - Date.now()));
  const step = async (text: string, sent: boolean): Promise<boolean> => {
    const next = await events.next();
    if (next.done || Date.now() >= deadline) return false;
    const frame = next.value[0];
    if (frame.exitCode !== undefined) return sent && frame.exitCode === 0;
    if (sent) return step('', true);
    const transcript = text + frame.value;
    if (transcript.length > 65536) return false;
    const parsed = challengeIn(transcript, challenge, rules, params);
    if (!parsed) return step(transcript, false);
    const reply = await code(run, provider, parsed, deadline, proof, rules);
    if (!reply) return false;
    await check();
    child.write(reply + '\r');
    return step('', true);
  };
  try {
    return await step('', false);
  } finally {
    clearTimeout(timer);
    data.dispose();
    end.dispose();
    await events.return?.();
    try {
      child.kill();
    } catch {
      /* already closed */
    }
  }
}
