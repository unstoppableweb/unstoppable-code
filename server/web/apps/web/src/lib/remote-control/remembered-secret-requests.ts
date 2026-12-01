/**
 * The secret requests paired computers' chats were last seen waiting on
 * (U7), by chat id, so a chat opened or kept open while its computer is
 * away still shows the form, locked with the offline notice, and the ones
 * whose answer the computer took, so a remount never reopens one of those
 * while its rows still show it waiting. Metadata only, never a value, held
 * in this tab's memory and bounded.
 */
import type { RemoteControlAskUserQuestionState } from '@canopy/protocol/remote-control/shell';

const MAX_REMEMBERED = 32;
const entries = new Map<string, RemoteControlAskUserQuestionState>();
const answered = new Set<string>();
const listeners = new Set<() => void>();

function changed(): void {
  for (const listener of [...listeners]) listener();
}

export function rememberSecretRequest(
  chatId: string,
  state: RemoteControlAskUserQuestionState,
): void {
  if (entries.get(chatId) === state) return;
  entries.delete(chatId);
  entries.set(chatId, state);
  for (const oldest of entries.keys()) {
    if (entries.size <= MAX_REMEMBERED) break;
    entries.delete(oldest);
  }
  changed();
}

/**
 * The computer is reachable and no longer shows it (settled or withdrawn),
 * or it took the answer to `requestId`. With `requestId`, only that request
 * is forgotten, so a late reply never drops a newer request in the chat.
 */
export function forgetSecretRequest(chatId: string, requestId?: string): void {
  const entry = entries.get(chatId);
  if (entry === undefined) return;
  if (requestId !== undefined && entry.requestId !== requestId) return;
  entries.delete(chatId);
  changed();
}

function answeredKey(chatId: string, requestId: string): string {
  return JSON.stringify([chatId, requestId]);
}

/** The computer took the answer to `requestId`: it never shows again here. */
export function markSecretRequestAnswered(
  chatId: string,
  requestId: string,
): void {
  const key = answeredKey(chatId, requestId);
  answered.delete(key);
  answered.add(key);
  for (const oldest of answered) {
    if (answered.size <= MAX_REMEMBERED) break;
    answered.delete(oldest);
  }
  forgetSecretRequest(chatId, requestId);
  changed();
}

export function isSecretRequestAnswered(
  chatId: string,
  requestId: string,
): boolean {
  return answered.has(answeredKey(chatId, requestId));
}

export function rememberedSecretRequest(
  chatId: string,
): RemoteControlAskUserQuestionState | undefined {
  return entries.get(chatId);
}

export function subscribeRememberedSecretRequests(
  listener: () => void,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
