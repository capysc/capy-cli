/** `capy connect` signed out: it signs in as every command does, then looks the connector up again. `mock.module()` is process-wide: this file runs isolated. */
import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import * as realFind from '../../src/flow/findConnector';
import * as realGate from '../../src/sync/gate';
import { FlowRuntimeError } from '../../src/errors/flowRuntimeError';

const signedIn = mock((): boolean => false);
const fromCatalog = mock(async () => { if (!signedIn()) throw new FlowRuntimeError('NOT_SIGNED_IN'); return null; });
mock.module('../../src/flow/findConnector', () => ({ ...realFind, fromCatalog }));
const gateFirst = mock(async (_opts: unknown) => { signedIn.mockReturnValue(true); });
mock.module('../../src/sync/gate', () => ({ ...realGate, gateFirst }));

import { ConnectCommand } from '../../src/commands/connectCommand';
import { routeDeployDiscover } from '../../src/commands/deployDiscover/route';
import { ERROR_CODES } from '../../src/types/index';
import { withEnv } from '../helpers/processState';

const staging = { CAPY_API_URL: 'https://staging-api.capy.sc', CAPY_KEEP_ORIGIN: 'https://staging-keep.capy.sc' };
const quietly = async (run: () => Promise<unknown>) => {
  const log = spyOn(console, 'log').mockImplementation(() => {});
  const error = spyOn(console, 'error').mockImplementation(() => {});
  const exit = spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
  const result = await withEnv(staging, async () => run().catch(() => 'stopped'));
  const printed = [...log.mock.calls, ...error.mock.calls].flat().join('\n');
  [log, error, exit].forEach(spy => spy.mockRestore());
  return { result, printed };
};
afterEach(() => { signedIn.mockReturnValue(false); [fromCatalog, gateFirst].forEach(one => one.mockClear()); process.exitCode = 0; });

test('a signed-out person is signed in and the connector is looked up again', async () => {
  // --key stops it right after the lookup, before anything is read.
  const { printed } = await quietly(() => new ConnectCommand(true).execute('workos', { key: 'Main' }));
  expect([fromCatalog.mock.calls.length, gateFirst.mock.calls.length]).toEqual([2, 1]);
  expect(printed).toContain('--key does not apply to workos.');
});

test('a sign-in that fails is said once, with its code', async () => {
  gateFirst.mockImplementationOnce(async () => {});
  const { result, printed } = await quietly(() => new ConnectCommand(true).execute('workos', { json: true }));
  expect(result).toBe('stopped');
  expect(JSON.parse(printed)).toMatchObject({ ok: false, code: ERROR_CODES.NOT_SIGNED_IN });
});

test('deploy --discover refuses with a code instead of a crash', async () => {
  const { result, printed } = await quietly(() => routeDeployDiscover('dokploy', { discover: true }, false, true));
  expect(result).toBe(1);
  expect(JSON.parse(printed)).toMatchObject({ ok: false, code: ERROR_CODES.NOT_SIGNED_IN });
});

test('a name that can\'t be a connector is not called an outage', async () => {
  signedIn.mockReturnValue(true);
  fromCatalog.mockImplementationOnce(async () => { throw new realFind.ConnectorMissing(realFind.ConnectorIssue.NotFound); });
  const { printed } = await quietly(() => new ConnectCommand(true).execute('Workos', { json: true }));
  expect(JSON.parse(printed)).toMatchObject({ ok: false, code: 'CONNECTOR_NOT_FOUND', message: 'Capy has no connector with that name. Connector names are lowercase.' });
});
