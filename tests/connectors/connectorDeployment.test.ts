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
