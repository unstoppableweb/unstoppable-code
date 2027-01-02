import { logMainProcessWarn } from '../lib/main-process-logging';

export interface DaemonTakeovers {
  count(): number;
  onTakeover(listener: () => void): () => void;
}

const listeners = new Set<() => void>();
let takeovers = 0;

export const daemonTakeovers: DaemonTakeovers = {
  count: () => takeovers,
  onTakeover: (listener) => {
    listeners.add(listener);
    return (): void => {
      listeners.delete(listener);
    };
  },
};

export function noteDaemonTakeover(): void {
  takeovers += 1;
  for (const listener of Array.from(listeners))
    try {
      listener();
    } catch (error) {
      logMainProcessWarn(
        'A listener failed after the app took over the background service',
        { error },
      );
    }
}
