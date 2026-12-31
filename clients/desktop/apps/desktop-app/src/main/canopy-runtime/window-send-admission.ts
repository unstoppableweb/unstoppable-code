import { AsyncLocalStorage } from 'node:async_hooks';
import { asOneSend } from './service-overload-repeat';

interface Admission {
  readonly messageId: string;
  readonly current: () => boolean;
  admitted: boolean;
  departed: boolean;
}

const windowSend = new AsyncLocalStorage<Admission>();

export function pendingWindowMessage(): string | undefined {
  const press = windowSend.getStore();
  return press?.admitted ? undefined : press?.messageId;
}

export function checkWindowSend(messageId: string, admit = false): void {
  const press = windowSend.getStore();
  if (!press || press.admitted || press.messageId !== messageId) return;
  if (!press.current()) {
    press.departed = true;
    throw new Error('The sending account changed.');
  }
  if (admit) press.admitted = true;
}

export function isWindowSendDeparted(messageId: string): boolean {
  const press = windowSend.getStore();
  if (!press || press.messageId !== messageId || press.current()) return false;
  press.departed = true;
  return true;
}

export async function withWindowSend<T>(
  messageId: string,
  current: () => boolean,
  send: () => Promise<T>,
): Promise<T | { ownerChanged: true }> {
  const press: Admission = {
    messageId,
    current,
    admitted: false,
    departed: false,
  };
  try {
    const result = await asOneSend(() => windowSend.run(press, send));
    return press.departed ? { ownerChanged: true } : result;
  } catch (error) {
    if (press.departed) return { ownerChanged: true };
    throw error;
  } finally {
    press.admitted = true;
  }
}
