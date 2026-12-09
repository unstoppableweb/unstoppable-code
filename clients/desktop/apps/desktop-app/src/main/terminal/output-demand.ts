import {
  onTerminalOutputListeningChanged,
  terminalOutputListening,
} from '../remote-control/host/main-window-pushes';

/** Whether a renderer reads a terminal on its own daemon connection. */
type ReadsDirectly = (target: object, terminalId: string) => boolean;

/** A renderer that asked main to replay a terminal. */
export type TerminalOutputDemandTarget = object &
  Partial<{ isDestroyed(): boolean }>;

/**
 * Which daemon terminals main must read the bytes of (CAN-8072). RC-A: every
 * one while a classic Remote Control session listens, since its copy of the
 * app window's `terminal:output` comes from main; a one-window, phone or
 * browser session never gets it, so it doesn't count (CAN-9033), and a
 * bridge's attach reads the daemon's replay itself. And a terminal a
 * local window asked main to replay while that window does not read it on
 * its own connection, so main relays it there: over the window's stream
 * cap, before its grant lands, after the window hands it back, or from an
 * older daemon that admits no windows. A window hands a terminal back, and
 * so ends its ask, when its last view of it unmounts. A window whose page
 * reloads or whose renderer goes ends its asks in the step its admission
 * resets it; a page main never admitted keeps them until the terminal ends
 * or the window is destroyed.
 */
export interface TerminalOutputDemand {
  wants(terminalId: string, readsDirectly: ReadsDirectly): boolean;
  /** A local window asked for the terminal's replay. */
  noteReplayAsked(target: TerminalOutputDemandTarget, terminalId: string): void;
  /** The window handed the terminal back, or holds no grant on it. */
  noteReleased(target: object, terminalId: string): void;
  /** The terminal ended. */
  forget(terminalId: string): void;
  /** The window's page reloaded or its renderer went: its asks end. */
  forgetTarget(target: object): void;
  /** Something a `wants` answer reads changed, for one terminal or all. */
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
