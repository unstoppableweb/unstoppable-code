import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { isRecord } from '../../lib/type-guards';
import { observeWebContentsSends } from '../../lib/web-contents-send';
import { observeMissingWindowSends } from '../../lib/window-send';

export interface MainWindowPushSource {
  subscribe(
    listener: (channel: string, args: ReadonlyArray<unknown>) => void,
    options: { terminalOutput: boolean },
  ): () => void;
}

const PER_PAGE_CHANNELS: ReadonlySet<string> = new Set([
  IPC_CHANNELS.chatStateChanged,
]);

const ADDRESSED_CHANNELS: ReadonlySet<string> = new Set([
  IPC_CHANNELS.appAdvisorToolRequest,
  IPC_CHANNELS.appAdvisorToolRequestCancelled,
  IPC_CHANNELS.appAdvisorWindowCommand,
  IPC_CHANNELS.appAdvisorWindowStateChanged,
  IPC_CHANNELS.appAdvisorWindowUiStateChanged,
]);

const SIGN_IN_CHANNELS: ReadonlySet<string> = new Set([
  IPC_CHANNELS.codexLoginState,
  IPC_CHANNELS.authTerminalOutput,
  IPC_CHANNELS.authTerminalExit,
]);

const INSTALL_PROGRESS_CHANNELS: ReadonlySet<string> = new Set([
  IPC_CHANNELS.antigravityRuntimeProgress,
  IPC_CHANNELS.copilotConnectionProgress,
]);

export function isMirrored(channel: string): boolean {
  return (
    !PER_PAGE_CHANNELS.has(channel) &&
    !ADDRESSED_CHANNELS.has(channel) &&
    !SIGN_IN_CHANNELS.has(channel) &&
    !INSTALL_PROGRESS_CHANNELS.has(channel)
  );
}

function isBotMemoryChanged(
  channel: string,
  args: ReadonlyArray<unknown>,
): boolean {
  const scope = args[0];
  return (
    channel === IPC_CHANNELS.localMemoryChanged &&
    typeof scope === 'object' &&
    scope !== null &&
    'scope' in scope &&
    scope.scope === 'bot'
  );
}

function isMirroredPush(
  channel: string,
  args: ReadonlyArray<unknown>,
): boolean {
  if (
    channel === IPC_CHANNELS.modelRegistryUpdated &&
    isRecord(args[0]) &&
    'antigravityConnectId' in args[0]
  )
    return false;
  return isMirrored(channel) && !isBotMemoryChanged(channel, args);
}

let terminalOutputListeners = 0;
const terminalOutputListeningChanged = new Set<() => void>();

export function terminalOutputListening(): boolean {
  return terminalOutputListeners > 0;
}

export function onTerminalOutputListeningChanged(
  listener: () => void,
): () => void {
  terminalOutputListeningChanged.add(listener);
  return (): void => {
    terminalOutputListeningChanged.delete(listener);
  };
}

function countTerminalOutputListener(delta: 1 | -1): void {
  const was = terminalOutputListeners > 0;
  terminalOutputListeners += delta;
  if (was === terminalOutputListeners > 0) return;
  for (const listener of Array.from(terminalOutputListeningChanged)) listener();
}

export function openMainWebContents(
  window: {
    isDestroyed(): boolean;
    readonly webContents: { isDestroyed(): boolean };
  } | null,
): object | null {
  return window === null ||
    window.isDestroyed() ||
    window.webContents.isDestroyed()
    ? null
    : window.webContents;
}

export function createMainWindowPushSource(
  getMainWebContents: () => object | null,
): MainWindowPushSource {
  const listeners = new Map<
    object,
    (channel: string, args: ReadonlyArray<unknown>) => void
  >();
  let stopObserving: (() => void) | null = null;

  const observe = (
    target: object,
    channel: string,
    args: readonly unknown[],
  ): void => {
    if (!isMirroredPush(channel, args) || target !== getMainWebContents()) {
      return;
    }
    for (const listener of Array.from(listeners.values()))
      listener(channel, args);
  };

  const observeMissing = (channel: string, args: readonly unknown[]): void => {
    if (!isMirroredPush(channel, args) || getMainWebContents() !== null) return;
    for (const listener of Array.from(listeners.values()))
      listener(channel, args);
  };

  return {
    subscribe(listener, { terminalOutput }) {
      const subscription = {};
      listeners.set(subscription, listener);
      if (terminalOutput) countTerminalOutputListener(1);
      if (stopObserving === null) {
        const stopSends = observeWebContentsSends(observe);
        const stopMissing = observeMissingWindowSends(observeMissing);
        stopObserving = (): void => {
          stopSends();
          stopMissing();
        };
      }
      return (): void => {
        if (!listeners.delete(subscription)) return;
        if (terminalOutput) countTerminalOutputListener(-1);
        if (listeners.size === 0 && stopObserving !== null) {
          stopObserving();
          stopObserving = null;
        }
      };
    },
  };
}
