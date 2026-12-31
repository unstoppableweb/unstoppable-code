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
