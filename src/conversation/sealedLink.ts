import { sealedLinkOrigin } from '../config/connectorDeployment';
import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { b64u, unb64u } from '../crypto/conversationWire';
import { FlowRuntimeError } from '../errors/flowRuntimeError';
import type { ConversationState } from './recovery';

export type LinkState = Pick<ConversationState, 'id' | 'k' | 'userId' | 'orgId' | 'projectId' | 'purpose' | 'transportId'>;
const label = 'capy.conv.link.v1';
export { sealedLinkOrigin };

// A versioned navigation handle only. No credential, task data or unlock
// material is included. Keep has to unlock the same Transport to verify it.
export function sealedLocator(state: LinkState, root: Uint8Array): string {
  return state.id + '.v1.' + sealOpeningPin(state, root);
}

export function sealOpeningPin(state: LinkState, root: Uint8Array): string {
  const { id, userId, orgId, projectId, purpose, transportId } = state;
  const pin = unb64u(state.k);
  if (pin.length !== 32 || root.length !== 32 || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))
    throw new FlowRuntimeError('CONVERSATION_INVALID');
  const aad = Buffer.from(JSON.stringify([label, sealedLinkOrigin, id, userId, orgId, projectId, purpose, transportId]));
  const key = hkdfSync('sha256', root, Buffer.from(id), Buffer.from(label), 32);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key), nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(pin), cipher.final()]);
  return b64u(Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]));
}

export const validSealedLocator = (value: string | null): boolean =>
  !!value && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.v1\.[A-Za-z0-9_-]{80}$/.test(value);
