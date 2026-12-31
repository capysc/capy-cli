import { expect, test } from 'bun:test';
import { fingerprint } from '../../../src/commands/connectors/shared';

test('keep.lock never gets a short value, whole or in part', () => {
  const value = 'abcdefghijklmnopqrstuvwxyz';
  Array.from({ length: 20 }, (_, length) => value.slice(0, length)).map(short => expect(fingerprint(short)).toBe('hidden'));
  expect(fingerprint(value.slice(0, 20))).toBe('abc…rst');
});
