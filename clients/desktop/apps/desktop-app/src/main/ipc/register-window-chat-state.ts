import { logMainProcessError } from '../lib/main-process-logging';
import { isRemoteBridgeSender } from '../remote-control/host/bridge-window';
import { pairedDeviceMayReadLiveChat } from '../remote-control/host/paired-chat-access';
import { keepOpenChatStoresLoaded } from '../services/open-chat-store-keeper';
import type { startTerminalPlans } from '../terminal/terminal-plan-connection';
import { isChatOnScreen } from './chat-interest-registry';
import { registerChatStateHandlers } from './chat-state';

type GetWindows = Parameters<typeof registerChatStateHandlers>[1];
type ResolveCaller = Parameters<
  typeof registerChatStateHandlers
>[2]['resolveCaller'];

const LOAD_RETRY_MS = 1_000;
const LOAD_RETRY_MAX_MS = 60_000;

function followWith(load: () => Promise<() => () => void>): () => void {
  let closed = false;
  let remove: (() => void) | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const run = async (failures: number): Promise<void> => {
    try {
      const register = await load();
      if (!closed) remove = register();
    } catch (error) {
      logMainProcessError(
        '[daemon-chat-commits] Steps after a daemon chat commit did not load; they are tried again',
        error,
      );
      if (closed) return;
      retry = setTimeout(
        () => void run(failures + 1),
        Math.min(LOAD_RETRY_MS * 2 ** Math.min(failures, 6), LOAD_RETRY_MAX_MS),
      );
      retry.unref?.();
    }
  };
  void run(0);
  return (): void => {
    closed = true;
    clearTimeout(retry);
    remove?.();
  };
}

function followDaemonChatCommits(
  getShownWindows: GetWindows,
  resolveCaller: ResolveCaller,
): () => void {
  const groups = [
    followWith(async () => {
      const [
        { registerDaemonChatAfterCommitSteps },
        { getMainWindow },
        { nudgeCoworkWorkEntrySidebar },
        { installDaemonChatAutoArchiver },
      ] = await Promise.all([
        import('../services/daemon-chat-after-commit'),
        import('../lib/main-window-focus'),
        import('./chat-persistence'),
        import('../services/daemon-chat-auto-archive'),
      ]);
      return (): (() => void) => {
        const archiver = installDaemonChatAutoArchiver({
          onScreen: (target) =>
            isChatOnScreen(getShownWindows(), target, {
              isRemote: isRemoteBridgeSender,
              mayRead: (sender, chat) =>
                pairedDeviceMayReadLiveChat(
                  {
                    sender,
                    read: 'updates',
                    resolveCaller: () =>
                      resolveCaller({ sender, senderFrame: sender.mainFrame }),
                  },
                  chat,
                ),
            }),
        });
        const remove = registerDaemonChatAfterCommitSteps({
          nudgeWorkEntries: (projectId) =>
            nudgeCoworkWorkEntrySidebar(getMainWindow, projectId),
          onScopeRead: archiver.noteScope,
        });
        return (): void => {
          remove();
          archiver.stop();
        };
      };
    }),
    followWith(async () => {
      const [
        { onDaemonChatTurnEnded, registerDaemonChatTurnEnds },
        { installSlackThreadUpdatesNotifier },
        { installBotTriggerReplyTurnWake },
      ] = await Promise.all([
        import('../services/daemon-chat-turn-ends'),
        import('../app-advisor/slack-thread-updates'),
        import('../bots/bot-trigger-reply'),
      ]);
      return (): (() => void) => {
        installSlackThreadUpdatesNotifier(onDaemonChatTurnEnded);
        installBotTriggerReplyTurnWake(onDaemonChatTurnEnded);
        return registerDaemonChatTurnEnds();
      };
    }),
    followWith(async () => {
      const [{ registerDaemonToolSignInNotices }, { getMainWindow }] =
        await Promise.all([
          import('../services/daemon-tool-sign-in-notices'),
          import('../lib/main-window-focus'),
        ]);
      return (): (() => void) =>
        registerDaemonToolSignInNotices({ getWindow: getMainWindow });
    }),
  ];
  return (): void => groups.forEach((close) => close());
}

export function registerWindowChatState(
  mainPort: Parameters<typeof registerChatStateHandlers>[0] | null | undefined,
  getWindows: GetWindows,
  {
    startTerminalPlans: connectTerminalPlans,
    getShownWindows = getWindows,
    ...runtime
  }: Parameters<typeof registerChatStateHandlers>[2] & {
    readonly startTerminalPlans?: typeof startTerminalPlans;
    readonly getShownWindows?: GetWindows;
  },
): () => void {
  const daemonPort = runtime.dispatcher.daemonChatStatePort;
  const port = daemonPort ?? mainPort;
  if (!port) return (): void => undefined;
  const unfollow = daemonPort
    ? followDaemonChatCommits(getShownWindows, runtime.resolveCaller)
    : undefined;
  const stopKeepingOpenChats = daemonPort
    ? keepOpenChatStoresLoaded(getWindows)
    : undefined;
  const stopTerminalPlans = daemonPort
    ? connectTerminalPlans?.(getWindows)
    : undefined;
  const close = registerChatStateHandlers(
    port,
    getWindows,
    daemonPort ? { ...runtime, installScopePinProvider: undefined } : runtime,
  );
  return (): void => {
    close();
    unfollow?.();
    stopKeepingOpenChats?.();
    stopTerminalPlans?.();
  };
}
