import type { BotWorkItem } from '@canopy/protocol/canopy-core';

export interface BotRegistryChangeEventDependencies {
  onCommitted: (listener: () => void) => () => void;
  isEnabled: () => boolean;
  send: () => void;
}

export function forwardBotRegistryChanges(
  dependencies: BotRegistryChangeEventDependencies,
): () => void {
  return dependencies.onCommitted(() => {
    if (dependencies.isEnabled()) dependencies.send();
  });
}

const monitorListeners = new Set<() => void>();

export function onBotMonitorsWritten(listener: () => void): () => void {
  monitorListeners.add(listener);
  return (): void => {
    monitorListeners.delete(listener);
  };
}

interface WorkMutation {
  readonly botId: string;
  readonly item: Pick<BotWorkItem, 'itemId' | 'revision'>;
  readonly deleted: boolean;
}

type WorkListener = (mutation?: WorkMutation) => void;

const workListeners = new Set<WorkListener>();

export function notifyBotWorkWritten(mutation?: WorkMutation): void {
  for (const listener of [...workListeners]) listener(mutation);
}

export function onBotWorkWritten(listener: WorkListener): () => void {
  workListeners.add(listener);
  return (): void => {
    workListeners.delete(listener);
  };
}

const updateListeners = new Set<() => void>();

export function notifyBotUpdatesChanged(): void {
  for (const listener of [...updateListeners]) listener();
}

export function onBotUpdatesChanged(listener: () => void): () => void {
  updateListeners.add(listener);
  return (): void => {
    updateListeners.delete(listener);
  };
}

const modeListeners = new Set<() => void>();

export function notifyBotModeChanged(): void {
  for (const listener of [...modeListeners]) listener();
}

export function onBotModeChanged(listener: () => void): () => void {
  modeListeners.add(listener);
  return (): void => {
    modeListeners.delete(listener);
  };
}

const signInListeners = new Set<() => void>();

export function notifyBotSignInsChanged(): void {
  for (const listener of [...signInListeners]) listener();
}

export function onBotSignInsChanged(listener: () => void): () => void {
  signInListeners.add(listener);
  return (): void => {
    signInListeners.delete(listener);
  };
}
