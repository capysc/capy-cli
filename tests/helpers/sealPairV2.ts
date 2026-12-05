/**
 * Seals a pair payload the way Keep's browser code does for envelope v2
 * (CAP-1026/1027): WebCrypto P-384 ECDH + @noble/post-quantum ML-KEM-1024,
 * HKDF-SHA-384(ecdh || kem, salt = epk, info "capy:pair:v2"), AES-256-GCM.
 */
import { webcrypto } from 'crypto';
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';
import type { PairEnvelope } from '../../src/crypto/pairCrypto';
import type { PairingPayload } from '../../src/crypto/pairingPayload';

export async function sealPairV2AsBrowser(payload: PairingPayload, recipientPublicKeyRaw: Buffer): Promise<PairEnvelope> {
  const subtle = webcrypto.subtle;
  const info = new TextEncoder().encode('capy:pair:v2');
  const recipientEcdh = await subtle.importKey('raw', recipientPublicKeyRaw.subarray(0, 97), { name: 'ECDH', namedCurve: 'P-384' }, false, []);
  const ephemeral = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-384' }, true, ['deriveBits']);
  const ecdhSecret = Buffer.from(await subtle.deriveBits({ name: 'ECDH', public: recipientEcdh }, ephemeral.privateKey, 384));
  const { cipherText, sharedSecret } = ml_kem1024.encapsulate(recipientPublicKeyRaw.subarray(97));
  const epk = Buffer.concat([Buffer.from(await subtle.exportKey('raw', ephemeral.publicKey)), cipherText]);
  const ikm = await subtle.importKey('raw', Buffer.concat([ecdhSecret, sharedSecret]), 'HKDF', false, ['deriveKey']);
  const aesKey = await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-384', salt: epk, info }, ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const ct = Buffer.from(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: info }, aesKey, new TextEncoder().encode(JSON.stringify(payload))));
  return { v: 2, epk: epk.toString('base64url'), iv: Buffer.from(iv).toString('base64url'), ct: ct.toString('base64url') };
}
