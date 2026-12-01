import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { isRecord } from '../../lib/type-guards';
import { observeWebContentsSends } from '../../lib/web-contents-send';
import { observeMissingWindowSends } from '../../lib/window-send';

/**
 * Observes what main sends to this computer's app window so remote sessions
 * see main-window-only events (for example the streaming chat events of a
 * turn started here). It watches only while a session listens, and sees
 * each message as main published it, before any per-page encoding.
 */
export interface MainWindowPushSource {
  subscribe(
    listener: (channel: string, args: ReadonlyArray<unknown>) => void,
  ): () => void;
}

/**
 * Channels main addresses to each subscribed page separately. Bridge windows
 * are among those pages (`ipc/index.ts`) and declare their controller's
 * subscriptions, so the app window's copy, cut to that window's own, is not
 * mirrored.
 */
const PER_PAGE_CHANNELS: ReadonlySet<string> = new Set([
  IPC_CHANNELS.chatStateChanged,
]);

/**
 * Channels main addresses to one App Advisor window. A copy meant for this
 * computer's own window must not run in the controller's too; main reaches
 * the controller's windows through its bridges instead.
 */
const ADDRESSED_CHANNELS: ReadonlySet<string> = new Set([
  IPC_CHANNELS.appAdvisorToolRequest,
  IPC_CHANNELS.appAdvisorToolRequestCancelled,
  IPC_CHANNELS.appAdvisorWindowCommand,
  IPC_CHANNELS.appAdvisorWindowStateChanged,
  IPC_CHANNELS.appAdvisorWindowUiStateChanged,
]);

/**
 * Sign-in channels main addresses to the window that owns the attempt
 * (`ipc/codex-login.ts`, `ipc/auth-terminal.ts`). They carry device codes,
 * sign-in links and the session id that input is typed into, so a copy for
 * this computer's own window must never reach a controller; a bridge that
 * owns an attempt hears it through its own window.
 */
const SIGN_IN_CHANNELS: ReadonlySet<string> = new Set([
  IPC_CHANNELS.codexLoginState,
  IPC_CHANNELS.authTerminalOutput,
  IPC_CHANNELS.authTerminalExit,
]);

/**
 * Install progress main sends only to the windows waiting on that install
 * (`ipc/antigravity-runtime.ts`). A controller that joined an install hears it
 * through its own bridge; a copy for this computer's window must not reach
 * controllers that never joined it.
 */
const INSTALL_PROGRESS_CHANNELS: ReadonlySet<string> = new Set([
  IPC_CHANNELS.antigravityRuntimeProgress,
  // Copilot's progress goes to the window running its setup
  // (`ipc/copilot-connection.ts`) and carries its device code; a controller
  // that runs it hears it through its own bridge (CAN-6718).
  IPC_CHANNELS.copilotConnectionProgress,
]);

/** Whether a push main sends to this computer's app window reaches controllers. */
export function isMirrored(channel: string): boolean {
  return (
    !PER_PAGE_CHANNELS.has(channel) &&
    !ADDRESSED_CHANNELS.has(channel) &&
    !SIGN_IN_CHANNELS.has(channel) &&
    !INSTALL_PROGRESS_CHANNELS.has(channel)
  );
}

/**
 * A Bot memory change event: a Bot's memory belongs to the computer the Bot
 * runs on, so its change events never reach a controller.
 */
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
  // An ordinary registry update is shared. A Connect receipt goes only to
  // its initiating window, including a controller's own bridge.
  if (
    channel === IPC_CHANNELS.modelRegistryUpdated &&
    isRecord(args[0]) &&
    'antigravityConnectId' in args[0]
  )
    return false;
  return isMirrored(channel) && !isBotMemoryChanged(channel, args);
}

/** Push sources with at least one listening remote session. */
let listeningSources = 0;
const listeningChanged = new Set<() => void>();

/**
 * Whether a remote session hears this computer's app window, so main must
 * produce what it sends there, daemon terminal output included (CAN-8072).
 */
export function remoteSessionsListening(): boolean {
  return listeningSources > 0;
}

/** Calls `listener` when {@link remoteSessionsListening} changes; returns its removal. */
export function onRemoteSessionsListeningChanged(
  listener: () => void,
): () => void {
  listeningChanged.add(listener);
  return (): void => {
    listeningChanged.delete(listener);
  };
}

function countListening(delta: 1 | -1): void {
  const was = listeningSources > 0;
  listeningSources += delta;
  if (was === listeningSources > 0) return;
  for (const listener of Array.from(listeningChanged)) listener();
}

export function createMainWindowPushSource(
  getMainWebContents: () => object | null,
): MainWindowPushSource {
  const listeners = new Set<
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
    for (const listener of Array.from(listeners)) listener(channel, args);
  };

  // While the app window is closed (macOS keeps the app running), main's
  // sends to it fail before any page sees them; the controller still needs
  // them. Sends to a missing window while the app window is open were meant
  // for another window and are not mirrored.
  const observeMissing = (channel: string, args: readonly unknown[]): void => {
    if (!isMirroredPush(channel, args) || getMainWebContents() !== null) return;
    for (const listener of Array.from(listeners)) listener(channel, args);
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      if (stopObserving === null) {
        const stopSends = observeWebContentsSends(observe);
        const stopMissing = observeMissingWindowSends(observeMissing);
        stopObserving = (): void => {
          stopSends();
          stopMissing();
        };
        countListening(1);
      }
      return (): void => {
        listeners.delete(listener);
        if (listeners.size === 0 && stopObserving !== null) {
          stopObserving();
          stopObserving = null;
          countListening(-1);
        }
      };
    },
  };
}
