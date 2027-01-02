import { CORE_CHAT_MESSAGE_SEND_ACCOUNT_BOUND_REVISION } from '@canopy/protocol/canopy-core';
import { ownsLocalSend } from '../local-send-owner';
import {
  followWebCoreDescription,
  resetWebCoreDescription,
  webCoreAdvertises,
  webCoreDescription,
} from './web-core-description';

const SEND = 'core.chat.message.send';

const pressed = new Map<string, string>();
const pressedEpochs = new Map<string, number>();

function connectionPrincipal(): string | null {
  const principalId = webCoreDescription()?.principalId ?? null;
  return principalId !== null &&
    principalId !== '' &&
    webCoreAdvertises(SEND, CORE_CHAT_MESSAGE_SEND_ACCOUNT_BOUND_REVISION)
    ? principalId
    : null;
}

export function followWebCoreSendBinding(): void {
  followWebCoreDescription();
}

export function pressedWebCorePrincipal(): string | undefined {
  return connectionPrincipal() ?? undefined;
}

export function bindWebCoreSend(messageId: string, principalId: string): void {
  if (!pressed.has(messageId)) pressed.set(messageId, principalId);
}

export function webCoreSendBinding(messageId: string): string | undefined {
  return pressed.get(messageId);
}

export function bindWebCoreSendAccount(
  messageId: string,
  accountEpoch: number,
): void {
  pressedEpochs.set(messageId, accountEpoch);
}

export const webCoreSendAccountLeft = (messageId: string): boolean =>
  !ownsLocalSend(pressedEpochs.get(messageId));

export function releaseWebCoreSendAccount(messageId: string): void {
  pressedEpochs.delete(messageId);
}

export function releaseWebCoreSend(messageId: string): void {
  pressed.delete(messageId);
}

export function resetWebCoreSendBinding(): void {
  resetWebCoreDescription();
  pressed.clear();
  pressedEpochs.clear();
}

followWebCoreSendBinding();
