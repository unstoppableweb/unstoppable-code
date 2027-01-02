import type { TerminalClient } from '@canopy/app-core';

export interface TerminalClientLifetime {
  client: TerminalClient;
  isCurrent: () => boolean;
}

interface Binding {
  client: TerminalClient;
}
interface Consumer {
  start: (binding: Binding) => void;
  stop: () => void;
}
let binding: Binding | undefined;
const consumers = new Set<Consumer>();
const resetCallbacks = new Set<() => void>();

export function registerTerminalClientReset(reset: () => void): () => void {
  resetCallbacks.add(reset);
  return (): void => {
    resetCallbacks.delete(reset);
  };
}

export function registerTerminalClientLifecycle(
  acquire: (lifetime: TerminalClientLifetime) => () => void,
): () => void {
  let stop: (() => void) | undefined;
  const consumer: Consumer = {
    start: (current): void => {
      let active = true;
      try {
        const release = acquire({
          client: current.client,
          isCurrent: (): boolean => active && binding === current,
        });
        stop = (): void => {
          active = false;
          release();
        };
      } catch (error: unknown) {
        active = false;
        throw error;
      }
    },
    stop: (): void => {
      const release = stop;
      stop = undefined;
      release?.();
    },
  };
  consumers.add(consumer);
  try {
    if (binding) consumer.start(binding);
  } catch (error: unknown) {
    consumers.delete(consumer);
    throw error;
  }
  return (): void => {
    if (!consumers.delete(consumer)) return;
    consumer.stop();
  };
}

function clearBinding(): void {
  binding = undefined;
  const errors: unknown[] = [];
  for (const dispose of [
    ...Array.from(consumers, (consumer) => consumer.stop),
    ...Array.from(resetCallbacks),
  ]) {
    try {
      dispose();
    } catch (error: unknown) {
      errors.push(error);
    }
  }
  if (errors.length > 0) throw errors[0];
}

export function bindTerminalClient(client: TerminalClient): () => void {
  clearBinding();
  const current: Binding = { client };
  binding = current;
  try {
    for (const consumer of Array.from(consumers)) consumer.start(current);
  } catch (error: unknown) {
    try {
      clearBinding();
    } catch {}
    throw error;
  }
  return (): void => {
    if (binding === current) clearBinding();
  };
}

export function requireTerminalClient(): TerminalClient {
  if (!binding)
    throw new Error(
      'Terminal host is not bound. Call bindTerminalClient(client) before using terminal state.',
    );
  return binding.client;
}

export function requireTerminalClientLifetime(): TerminalClientLifetime {
  const client = requireTerminalClient();
  const current = binding;
  return { client, isCurrent: (): boolean => binding === current };
}
