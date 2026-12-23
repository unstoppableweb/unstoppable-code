export interface BotRegistryChangeEventDependencies {
  onCommitted: (listener: () => void) => () => void;
  isEnabled: () => boolean;
  /** Tells every app window that Bot state changed; carries no records. */
  send: () => void;
}

/**
 * CAN-8304: the renderer relay has no change stream, so a Bot written by main
 * (the proposal card's answer, an agent action, Primary provisioning) never
 * reached the windows' Bot lists. After each durable registry commit, and
 * only while the Bots experiment is on, every window is told to re-read the
 * list through `core.bots.list`, which keeps its own visibility rules. Returns
 * a stop function.
 */
export function forwardBotRegistryChanges(
  dependencies: BotRegistryChangeEventDependencies,
): () => void {
  return dependencies.onCommitted(() => {
    if (dependencies.isEnabled()) dependencies.send();
  });
}

const monitorListeners = new Set<() => void>();

/**
 * BOTS-21: main's monitor store wrote a start or stop, from an agent action,
 * a task's end or the person's Stop monitoring. The windows read monitors
 * again over the same `bots:changed` notice, so a mounted creator mark is
 * current without polling.
 */
export function notifyBotMonitorsWritten(): void {
  for (const listener of [...monitorListeners]) listener();
}

export function onBotMonitorsWritten(listener: () => void): () => void {
  monitorListeners.add(listener);
  return (): void => {
    monitorListeners.delete(listener);
  };
}

const workListeners = new Set<() => void>();

/**
 * A Bot's work record or its check-in settings changed through main (the
 * Bot's TrackWork, the person's Work panel, the chat's check-in card or the
 * settings rows). The windows and Remote Control read it again over the
 * same `bots:changed` notice.
 */
export function notifyBotWorkWritten(): void {
  for (const listener of [...workListeners]) listener();
}

export function onBotWorkWritten(listener: () => void): () => void {
  workListeners.add(listener);
  return (): void => {
    workListeners.delete(listener);
  };
}

const updateListeners = new Set<() => void>();

/**
 * CAN-9529: a shared Bot copy's "Update available" state changed in main
 * (a newer version found, a Not now saved). Every window checks its copies
 * again over the same `bots:changed` notice, so the sidebar dot in one
 * window follows a Not now in the Bot page's.
 */
export function notifyBotUpdatesChanged(): void {
  for (const listener of [...updateListeners]) listener();
}

export function onBotUpdatesChanged(listener: () => void): () => void {
  updateListeners.add(listener);
  return (): void => {
    updateListeners.delete(listener);
  };
}
