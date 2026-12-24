import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';

// Explicit opt-in for the sibling Keep checkout and its C1 relay fixture.
for (const mode of ['answer', 'defer', 'timeout', 'eof'] as const) {
  test.skipIf(!process.env.KEEP_APP)('attached CLI decision: ' + mode, async () => {
    const child = spawn(process.execPath, [
      resolve(import.meta.dir, 'fixtures/attachedFlow.mjs'), '--attached',
      ...(mode === 'timeout' ? ['--timeout'] : []),
    ], { stdio: ['pipe', 'pipe', 'inherit'], timeout: 8000 });
    const exited = once(child, 'exit');
    const lines = createInterface({ input: child.stdout });
    const output = lines[Symbol.asyncIterator]();
    const read = async () => {
      const line = await output.next();
      if (line.done) throw Error('Missing CLI response');
      return line.value;
    };
    try {
      const pending = JSON.parse(await read());
      expect(Object.keys(pending)).toEqual(['flow', 'step', 'field', 'turn', 'deadline']);
      expect(pending.field).toBe('price_id');
      if (mode === 'answer') {
        child.stdin.write('{"approve":true}\nstatus\n');
        expect(await read()).toBe('Rejected');
        expect(JSON.parse(await read())).toEqual(pending);
        child.stdin.write(JSON.stringify({ turn: pending.turn, values: { price_id: 'price_month' } }) + '\n');
      }
      if (mode === 'defer') child.stdin.write('defer\n');
      if (mode === 'eof') child.stdin.end();
      expect(JSON.parse(await read())).toEqual({
        flow: pending.flow, step: 'review', via: mode === 'answer' ? 'agent' : 'Keep fixture',
        stableGoals: true, lateAnswerRejected: true, stoppedBeforeWrite: true,
      });
      expect(await exited).toEqual([0, null]);
    } finally {
      lines.close();
      if (child.exitCode === null) child.kill();
    }
  }, 10000);
}
