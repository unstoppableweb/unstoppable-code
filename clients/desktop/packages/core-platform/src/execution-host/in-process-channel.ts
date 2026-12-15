import type { ConnectedExecutionHostChannel } from './channel';

/**
 * The launcher end of an in-process host's channel (CAN-9909 8a-H).
 */
export interface InProcessExecutionHostLauncher {
  /**
   * Delivers a copy of `message` to the host as `{ data }`, after the ones
   * posted before it. Throws once the host has exited or been disconnected.
   */
  postMessage(message: unknown): void;
  /** Called with a copy of each message the host posts, in order. */
  onMessage(listener: (message: unknown) => void): void;
  /** Called once, after every message the host posted before its exit. */
  onExit(listener: (code: number) => void): void;
  /** The launcher goes away: the host's disconnect handlers run once. */
  disconnect(): void;
}

type Delivery = () => void;

/**
 * A channel pair for a host that runs inside its launcher's process. It
 * keeps the stdio channel's contract: messages are copied, as a structured
 * clone, and arrive in order on a later turn, never synchronously; the host's
 * `exit` reaches the launcher only after every message posted before it; a
 * post to an ended side is dropped (host) or throws (launcher). Nothing is
 * ever queued past a pipe's high-water mark, so the host is never congested.
 */
export function createInProcessExecutionHostChannelPair(): {
  host: ConnectedExecutionHostChannel;
  launcher: InProcessExecutionHostLauncher;
} {
  const hostListeners = new Set<(event: { data: unknown }) => void>();
  const launcherListeners = new Set<(message: unknown) => void>();
  const exitListeners = new Set<(code: number) => void>();
  const disconnectHandlers = new Set<() => void>();
  const queue: Delivery[] = [];
  let scheduled = false;
  let exited = false;
  let disconnected = false;

  const flush = (): void => {
    scheduled = false;
    while (queue.length > 0) queue.shift()?.();
  };
  const enqueue = (delivery: Delivery): void => {
    queue.push(delivery);
    if (scheduled) return;
    scheduled = true;
    setImmediate(flush);
  };

  const host: ConnectedExecutionHostChannel = {
    postMessage(message) {
      // A host that has exited, or whose launcher is gone, reaches no one.
      if (exited || disconnected) return;
      const copy = structuredClone(message);
      enqueue(() => {
        for (const listener of [...launcherListeners]) listener(copy);
      });
    },
    on(event, listener) {
      if (event === 'message') hostListeners.add(listener);
      return host;
    },
    once(event, listener) {
      if (event !== 'message') return host;
      const once = (value: { data: unknown }): void => {
        hostListeners.delete(once);
        listener(value);
      };
      hostListeners.add(once);
      return host;
    },
    exit(code) {
      if (exited) return;
      exited = true;
      // Queued after every post before it, so the launcher sees them first.
      enqueue(() => {
        for (const listener of [...exitListeners]) listener(code);
      });
    },
    congested: () => false,
    onceDrained(listener) {
      enqueue(listener);
    },
    onDisconnect(handler) {
      if (disconnected) enqueue(handler);
      else disconnectHandlers.add(handler);
    },
  };

  const launcher: InProcessExecutionHostLauncher = {
    postMessage(message) {
      if (exited || disconnected)
        throw new Error('The in-process host can no longer be reached.');
      const data = structuredClone(message);
      enqueue(() => {
        if (exited || disconnected) return;
        for (const listener of [...hostListeners]) listener({ data });
      });
    },
    onMessage(listener) {
      launcherListeners.add(listener);
    },
    onExit(listener) {
      exitListeners.add(listener);
    },
    disconnect() {
      if (disconnected) return;
      disconnected = true;
      const handlers = [...disconnectHandlers];
      disconnectHandlers.clear();
      enqueue(() => {
        for (const handler of handlers) handler();
      });
    },
  };
  return { host, launcher };
}
