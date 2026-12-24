import { expect, test } from 'bun:test';
import { mappings } from '../../src/portable/mappings';
import { mappings as legacyMappings } from '../../src/commands/portableRetrieval';

test('offline validation, commands and legacy execution share the same mapping bounds', () => {
  expect(legacyMappings).toBe(mappings);
  const pairs = Array.from({ length: 12 }, (_, i) => 'field' + i + '=APP_' + i);
  expect(mappings('add', pairs)).toHaveLength(12);
  expect(mappings('edit', ['name=' + 'X'.repeat(128)])).toEqual([{ field: 'name', variable: 'X'.repeat(128) }]);
  for (const request of [[], [...pairs, 'extra=EXTRA'], ['a=NAME', 'a=OTHER'], ['a=NAME', 'b=NAME'],
    ['a=' + 'X'.repeat(129)], ['a=1APP'], ['=NAME'], ['a=NAME=x']]) {
    expect(() => mappings('add', request)).toThrow('INVALID_VARIABLES');
  }
  expect(() => mappings('edit', pairs.slice(0, 2))).toThrow('INVALID_VARIABLES');
});
