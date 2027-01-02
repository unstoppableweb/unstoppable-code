import { create } from 'zustand';

const inputListeners = new Map<string, Set<() => void>>();

export const useTerminalInputFailures = create<
  Readonly<Record<string, 'partial' | 'too-large' | false>>
>(() => ({}));

const MAX_INPUT_BYTES = 4 * 1024 * 1024;

export function exceedsTerminalInputLimit(data: string): boolean {
  if (data.length * 3 <= MAX_INPUT_BYTES) return false;
  if (data.length > MAX_INPUT_BYTES) return true;
  const { read } = new TextEncoder().encodeInto(
    data,
    new Uint8Array(MAX_INPUT_BYTES),
  );
  return read < data.length;
}

export function subscribeTerminalInput(
  terminalId: string,
  listener: () => void,
): () => void {
  let listeners = inputListeners.get(terminalId);
  if (!listeners) {
    listeners = new Set();
    inputListeners.set(terminalId, listeners);
  }
  listeners.add(listener);
  return (): void => {
    if (listeners.delete(listener) && listeners.size === 0)
      inputListeners.delete(terminalId);
  };
}

export function notifyTerminalInput(terminalId: string): void {
  for (const listener of inputListeners.get(terminalId) ?? []) listener();
}
