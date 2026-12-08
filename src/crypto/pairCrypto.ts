/**
 * `capy pair` envelope (CAP-684, docs/basic-pair.md).
 *
 * Direction is the opposite of transportCrypto.ts: Keep (a browser, WebCrypto)
 * is the SENDER here, sealing every entry it holds for the logged-in user to
 * the CLI's one-time P-384 + ML-KEM-1024 public key. The CLI is the RECEIVER — it is the
 * one that generated that key pair in step 1 of `capy pair`, and this module
 * is how it opens what comes back from `/device-pairings/pickup`.
 *
 * Key agreement (envelope v2, PQC, CAP-1027): hybrid P-384 ECDH + ML-KEM-1024.
 * The CLI's public key is its raw P-384 point (97 bytes) followed by its
 * ML-KEM-1024 encapsulation key. Keep's `epk` is its ephemeral P-384 point
 * followed by the ML-KEM ciphertext. Key = HKDF-SHA384(ECDH secret || ML-KEM
 * secret, salt = epk bytes, info = "capy:pair:v2") → AES-256-GCM key, AAD
 * the same info string. Only v2 is accepted: a P-256-only (v1) envelope is
 * refused, so a downgrade can't strip the post-quantum half. This has to
 * interop byte-for-byte with Keep's sealer (WebCrypto P-384 ECDH + HKDF +
 * AES-GCM, @noble/post-quantum for ML-KEM) — see
 * tests/crypto/pairCrypto.test.ts, which seals the same way via
 * tests/helpers/sealPairV2.ts and opens with the functions below.
 *
 * Node's ECDH `computeSecret()` and WebCrypto's ECDH `deriveBits()` both
 * return the raw X-coordinate of the shared point (no further hashing) —
 * that's what makes them interchangeable inputs to the same HKDF step.
 */
import { createECDH, createDecipheriv, hkdfSync, type ECDH } from 'crypto';
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';
import { CapyError, ERROR_CODES } from '../types/index';
import type { PairingPayload } from './pairingPayload';

export interface PairEnvelope {
  v: 2;
  /** Sender's ephemeral raw P-384 point (97 bytes) || ML-KEM-1024 ciphertext, base64url. */
  epk: string;
  /** 12-byte random IV, base64url. */
  iv: string;
  /** ciphertext with the 16-byte GCM tag appended, base64url. */
  ct: string;
}

const CURVE = 'secp384r1'; // P-384
const P384_POINT_BYTES = 97;
const ML_KEM_1024_CIPHERTEXT_BYTE_LENGTH = 1568;
const IV_LENGTH = 12;
const AES_ALGORITHM = 'aes-256-gcm';
const AUTH_TAG_LENGTH = 16;
const HKDF_INFO = 'capy:pair:v2';

export const PAIR_AAD = Buffer.from(HKDF_INFO, 'utf8');

export interface PairKeyPair {
  /** Keep this for the lifetime of one `capy pair` attempt — never persisted. */
  ecdh: ECDH;
  /** ML-KEM-1024 secret key, same lifetime as `ecdh`. */
  kemSecretKey: Uint8Array;
  /** Raw P-384 point || ML-KEM-1024 encapsulation key, base64url — what goes over `POST /auth/device/authorize`. */
  publicKey: string;
}

/** Mints the CLI's one-time P-384 + ML-KEM-1024 key pair for a single `capy pair` attempt. */
export function generatePairKeyPair(): PairKeyPair {
  const ecdh = createECDH(CURVE);
  ecdh.generateKeys();
  const kem = ml_kem1024.keygen();
  return { ecdh, kemSecretKey: kem.secretKey, publicKey: Buffer.concat([ecdh.getPublicKey(), kem.publicKey]).toString('base64url') };
}

/** A pair key pair as plain strings, for the pending-grant file of `capy pair`'s agent mode. Holds the private key: file mode 0600, removed when the pairing ends. */
export interface SerializedPairKeyPair {
  /** Raw P-384 private scalar, base64url. */
  readonly privateKey: string;
  /** ML-KEM-1024 secret key, base64url. */
  readonly kemSecretKey: string;
  /** Raw P-384 point || ML-KEM-1024 encapsulation key, base64url. */
  readonly publicKey: string;
}

/** ML-KEM-1024 secret key layout (FIPS 203): dk_pke (1536 bytes) || ek (1568) || H(ek) (32) || z (32). */
const ML_KEM_1024_PKE_DECRYPTION_KEY_BYTE_LENGTH = 1536;
const ML_KEM_1024_ENCAPSULATION_KEY_BYTE_LENGTH = 1568;
/** dk_pke + ek + H(ek) + z = 1536 + 1568 + 32 + 32. */
const ML_KEM_1024_DECAPSULATION_KEY_BYTE_LENGTH = 3168;

export function exportPairKeyPair(keyPair: PairKeyPair): SerializedPairKeyPair {
  return {
    privateKey: keyPair.ecdh.getPrivateKey().toString('base64url'),
    kemSecretKey: Buffer.from(keyPair.kemSecretKey).toString('base64url'),
    publicKey: keyPair.publicKey,
  };
}

/** Restores a key pair from {@link exportPairKeyPair}. Throws `INVALID_FORMAT` when the private key does not belong to the stored public key. */
export function importPairKeyPair(serialized: SerializedPairKeyPair): PairKeyPair {
  const ecdh = createECDH(CURVE);
  const ecdhPublicKey = (() => {
    try {
      ecdh.setPrivateKey(Buffer.from(serialized.privateKey, 'base64url'));
      return ecdh.getPublicKey();
    } catch {
      throw new CapyError('The pair key is malformed', ERROR_CODES.INVALID_FORMAT); // COPY-FLAG
    }
  })();
  const kemSecretKey = Buffer.from(serialized.kemSecretKey, 'base64url');
  if (kemSecretKey.length !== ML_KEM_1024_DECAPSULATION_KEY_BYTE_LENGTH) {
    throw new CapyError('The pair key is malformed', ERROR_CODES.INVALID_FORMAT); // COPY-FLAG
  }
  // The ML-KEM secret key embeds its own encapsulation key, so the stored public key can be checked against both halves.
  const kemPublicKey = kemSecretKey.subarray(ML_KEM_1024_PKE_DECRYPTION_KEY_BYTE_LENGTH, ML_KEM_1024_PKE_DECRYPTION_KEY_BYTE_LENGTH + ML_KEM_1024_ENCAPSULATION_KEY_BYTE_LENGTH);
  const restored = Buffer.concat([ecdhPublicKey, kemPublicKey]).toString('base64url');
  if (restored !== serialized.publicKey) {
    throw new CapyError('The pair key is malformed', ERROR_CODES.INVALID_FORMAT); // COPY-FLAG
  }
  return { ecdh, kemSecretKey: new Uint8Array(kemSecretKey), publicKey: restored };
}

/**
 * Parses and validates `POST /device-pairings/pickup`'s `sealed` field.
 *
 * The wire contract is that `sealed` is a JSON STRING — the
 * `JSON.stringify` of the `{v:2, epk, iv, ct}` envelope, the same
 * convention `capy transport`'s `ciphertext` argument uses — never an
 * already-parsed object. A malformed value (not JSON, wrong shape, wrong
 * field types) is refused here with a coded `INVALID_FORMAT`, before any
 * attempt to open it.
 */
export function parsePairEnvelope(sealed: string): PairEnvelope {
  const parsed: unknown = (() => {
    try {
      return JSON.parse(sealed);
    } catch {
      throw new CapyError('Pair envelope is not valid JSON', ERROR_CODES.INVALID_FORMAT);
    }
  })();

  const isEnvelopeShaped = (v: unknown): v is PairEnvelope =>
    typeof v === 'object' &&
    v !== null &&
    (v as Record<string, unknown>).v === 2 &&
    typeof (v as Record<string, unknown>).epk === 'string' &&
    typeof (v as Record<string, unknown>).iv === 'string' &&
    typeof (v as Record<string, unknown>).ct === 'string';

  if (typeof parsed === 'object' && parsed !== null && (parsed as Record<string, unknown>).v === 1) {
    throw new CapyError(
      'Pair envelope v1 (P-256 only) is refused: only the post-quantum v2 envelope is accepted',
      ERROR_CODES.INVALID_FORMAT,
      { v: 1 },
    );
  }
  if (!isEnvelopeShaped(parsed)) {
    throw new CapyError('Pair envelope has the wrong shape', ERROR_CODES.INVALID_FORMAT);
  }
  return parsed;
}

/** HKDF-SHA384(sharedSecret, salt=epk, info="capy:pair:v2") → 32-byte AES key. Exported for the known-answer test. */
export function deriveHkdfKey(sharedSecret: Buffer, epk: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha384', sharedSecret, epk, HKDF_INFO, 32));
}

/**
 * Opens a pair envelope with the CLI's own key pair (from
 * {@link generatePairKeyPair}). Throws `DECRYPT_KEY_MISMATCH` on a wrong
 * peer key or a tampered envelope.
 */
export function openPairEnvelope(envelope: PairEnvelope, keyPair: PairKeyPair): PairingPayload {
  if (envelope.v !== 2) {
    throw new CapyError('Unsupported pair envelope version', ERROR_CODES.INVALID_FORMAT, { v: envelope.v });
  }
  const epk = Buffer.from(envelope.epk, 'base64url');
  const iv = Buffer.from(envelope.iv, 'base64url');
  const combined = Buffer.from(envelope.ct, 'base64url');
  if (epk.length !== P384_POINT_BYTES + ML_KEM_1024_CIPHERTEXT_BYTE_LENGTH || epk[0] !== 0x04) {
    throw new CapyError('Pair envelope epk has the wrong length or format', ERROR_CODES.INVALID_FORMAT);
  }
  if (iv.length !== IV_LENGTH) {
    throw new CapyError('Pair envelope IV has the wrong length', ERROR_CODES.INVALID_FORMAT);
  }
  if (combined.length < AUTH_TAG_LENGTH) {
    throw new CapyError('Pair envelope ciphertext too short', ERROR_CODES.INVALID_FORMAT);
  }
  const ciphertext = combined.subarray(0, combined.length - AUTH_TAG_LENGTH);
  const authTag = combined.subarray(combined.length - AUTH_TAG_LENGTH);

  try {
    const sharedSecret = Buffer.concat([
      keyPair.ecdh.computeSecret(epk.subarray(0, P384_POINT_BYTES)),
      ml_kem1024.decapsulate(epk.subarray(P384_POINT_BYTES), keyPair.kemSecretKey),
    ]);
    const aesKey = deriveHkdfKey(sharedSecret, epk);
    const decipher = createDecipheriv(AES_ALGORITHM, aesKey, iv, { authTagLength: AUTH_TAG_LENGTH });
    decipher.setAAD(PAIR_AAD);
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(plaintext.toString('utf8')) as PairingPayload;
  } catch {
    throw new CapyError(
      'Could not open pair envelope — wrong device key or tampered ciphertext',
      ERROR_CODES.DECRYPT_KEY_MISMATCH,
    );
  }
}
