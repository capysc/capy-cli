import { expect, test } from 'bun:test';
import { generateKeyPairSync, publicEncrypt } from 'node:crypto';
import { openVendorReply, parseProjects, publishableKey } from '../../src/connectors/supabaseTool';

test('vendor reply ciphertext binds the session and attempt', () => {
  const keys = generateKeyPairSync('rsa', {modulusLength:2048});
  const code = 'synthetic-response';
  const value = publicEncrypt({key:keys.publicKey,oaepHash:'sha256',oaepLabel:Buffer.from('session/turn/sealed')},Buffer.from(code)).toString('base64url');
  expect(openVendorReply(keys.privateKey,'session','turn',value)).toBe(code);
  expect(openVendorReply(keys.privateKey,'session','retry',value)).toBeNull();
  expect(openVendorReply(keys.privateKey,'other','turn',value)).toBeNull();
  expect(openVendorReply(keys.privateKey,'session','turn',code)).toBeNull();
});

test('project choices keep only a sanitized name and unique reference', () => {
  const ref = 'p'.repeat(20);
  const source = {ref, name:'project\n\u202e', organization_id:'omitted'};
  expect(parseProjects([source])).toEqual([{ref,name:'project'}]);
  expect(parseProjects([source,source])).toEqual([]);
  expect(parseProjects([{...source,ref:'invalid'}])).toEqual([]);
});

test('only one full publishable value can leave the reader', () => {
  const value = 'sb_publishable_'+'t'.repeat(28);
  const pub = {type:'publishable',api_key:value};
  const secret = {type:'secret',api_key:'redacted'};
  expect(publishableKey([pub,secret])).toEqual({kind:'value',value});
  for (const input of [[pub,pub],[secret],[],[{...pub,api_key:'sb_publishable_***'}],{data:[pub]}]) {
    expect(publishableKey(input)).toEqual({kind:'refused'});
  }
});
