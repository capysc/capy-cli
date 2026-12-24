import { expect, test } from 'bun:test';
import { configuredPair, pairedOrigins, protectedPair, sealedLinkOrigin } from '../../src/config/connectorDeployment';

test('the authenticated reader and sealed navigation require their exact registered pair', () => {
  const api = 'https://staging-api.capy.sc';
  const keep = 'https://staging-keep.capy.sc';
  expect(sealedLinkOrigin).toBe(keep);
  expect(configuredPair(api, keep)).toBe(protectedPair(api, keep));
  expect(protectedPair(api, keep)).toMatchObject({ api, keep, sealedLinks: true });
  expect(configuredPair('https://api.capy.sc', 'https://keep.capy.sc')).toBeDefined();
  expect(protectedPair('https://api.capy.sc', 'https://keep.capy.sc')).toBeUndefined();
  expect(pairedOrigins('http://localhost:3000', 'http://127.0.0.1:3001', true)).toBe(true);
  expect(protectedPair('http://localhost:3000', 'http://127.0.0.1:3001')).toBeUndefined();
  for (const origin of [undefined, '', 'https://keep.capy.sc', keep + '.evil.test',
    'https://api.capy.sc', api + '.evil.test', 'http://localhost:1234']) {
    expect(configuredPair(api, origin)).toBeUndefined();
    expect(configuredPair(origin, keep)).toBeUndefined();
  }
  for (const suffix of ['/', '/path', '?', '#', '@example.test']) {
    expect(protectedPair(api, keep + suffix)).toBeUndefined();
    expect(protectedPair(api + suffix, keep)).toBeUndefined();
  }
});

import { resolveInstallation } from '../../src/config/installation';

test('only an independently registered pair and an isolated installation select the sealed transport', () => {
  const pair = { api: 'https://staging-api.capy.sc', keep: 'https://staging-keep.capy.sc' };
  const target = { ...pair, state: '.capy-staging' };
  expect(resolveInstallation({ target: null })).toBeUndefined();
  expect(resolveInstallation({ target })).toMatchObject({ ...target, sealedLinks: true });
  expect(resolveInstallation({ target: { ...pair, isolatedHome: '/home/dev' } }, '/home/dev')?.state).toBe('.capy');
  for (const invalid of [null, {}, { target: { ...pair, isolatedHome: '/home/other' } },
    { target: { ...target, state: '.capy' } }, { target: { ...target, state: '../shared' } },
    { target: { ...target, api: pair.api + '/' } }, { target: { ...target, keep: 'https://keep.capy.sc' } },
    { target: { ...target, sealedLinks: true } }, { target, override: true }]) {
    expect(() => resolveInstallation(invalid, '/home/dev')).toThrow('INVALID_INSTALLATION');
  }
});
