import { expect, test } from 'bun:test';
import { conversationUrl } from '../../src/conversation/engine';
import { sealOpeningPin, sealedLinkOrigin, validSealedLocator } from '../../src/conversation/sealedLink';
import { scrub } from '../../src/utils/scrub';
import { privateEntry } from '../../src/connectors/tailnetHandoff';
import { randomBytes } from 'node:crypto';

const root = randomBytes(32);
const state = {id:'6f1e2d3c-4b5a-4987-8a7b-6c5d4e3f2a1b',userId:'user',orgId:'org',projectId:'project',
  transportId:'transport',k:randomBytes(32).toString('base64url')};
for (const purpose of ['edit','add','setup']) {
  test('staging ' + purpose + ' link carries one encrypted navigation handle', () => {
    const make = () => conversationUrl(sealedLinkOrigin,{...state,purpose},()=>root);
    const url = new URL(make());
    expect(url.hash).toBe('');
    const f = url.searchParams.get('f')!;
    expect(validSealedLocator(f)).toBe(true);
    expect(url.search).toBe('?f=' + f);
    expect(url.href).not.toContain(state.k);
    expect(url.href).not.toContain(root.toString('base64url'));
    expect(url.href).not.toEqual(make());
    const saved = sealOpeningPin({ ...state, purpose }, root);
    expect(validSealedLocator(state.id + '.v1.' + saved)).toBe(true);
    expect(saved).not.toContain(state.k);
    expect(f).not.toContain(saved);
    expect(scrub(url.href)).not.toContain(f);
    expect(()=>conversationUrl(sealedLinkOrigin,{...state,purpose},()=>null)).toThrow();
    expect(conversationUrl('https://keep.example',{...state,purpose},()=>root)).toContain('#k='+state.k);
    const config = {port:3464,owner:'demo',authority:'mac.example.ts.net:3464'};
    expect(()=>privateEntry(url.href,config)).not.toThrow();
    for (const suffix of ['#k=extra','&f=second','&token=unsafe','.']) {
      expect(()=>privateEntry(url.href+suffix,config)).toThrow();
    }
  });
}
