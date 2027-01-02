import {
  onTerminalOutputListeningChanged,
  terminalOutputListening,
} from '../remote-control/host/main-window-pushes';

type ReadsDirectly = (target: object, terminalId: string) => boolean;

export type TerminalOutputDemandTarget = object &
  Partial<{ isDestroyed(): boolean }>;

export interface TerminalOutputDemand {
  wants(terminalId: string, readsDirectly: ReadsDirectly): boolean;
  noteReplayAsked(target: TerminalOutputDemandTarget, terminalId: string): void;
  noteReleased(target: object, terminalId: string): void;
  forget(terminalId: string): void;
  forgetTarget(target: object): void;
  changed(terminalId?: string): void;
  onChange(listener: (terminalId?: string) => void): () => void;
}

export function createTerminalOutputDemand(port: {
  readonly classicListening: () => boolean;
}): TerminalOutputDemand {
  const asks = new Map<TerminalOutputDemandTarget, Set<string>>();
  const listeners = new Set<(terminalId?: string) => void>();

  const changed = (terminalId?: string): void => {
    for (const listener of Array.from(listeners)) listener(terminalId);
  };

  return {
    wants(terminalId, readsDirectly) {
      if (port.classicListening()) return true;
      for (const [target, terminals] of Array.from(asks)) {
        if (target.isDestroyed?.() === true) {
          asks.delete(target);
          continue;
        }
        if (terminals.has(terminalId) && !readsDirectly(target, terminalId))
          return true;
      }
      return false;
    },
    noteReplayAsked(target, terminalId) {
      const terminals = asks.get(target) ?? new Set<string>();
      asks.set(target, terminals);
      if (terminals.has(terminalId)) return;
      terminals.add(terminalId);
      changed(terminalId);
    },
    noteReleased(target, terminalId) {
      const terminals = asks.get(target);
      terminals?.delete(terminalId);
      if (terminals?.size === 0) asks.delete(target);
      changed(terminalId);
    },
    forget(terminalId) {
      for (const [target, terminals] of Array.from(asks)) {
        terminals.delete(terminalId);
        if (terminals.size === 0) asks.delete(target);
      }
    },
    forgetTarget(target) {
      const terminals = asks.get(target);
      if (!terminals) return;
      asks.delete(target);
      for (const terminalId of terminals) changed(terminalId);
    },
    changed,
    onChange(listener) {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
  };
}

export const terminalOutputDemand = createTerminalOutputDemand({
  classicListening: terminalOutputListening,
});
onTerminalOutputListeningChanged(() => terminalOutputDemand.changed());
