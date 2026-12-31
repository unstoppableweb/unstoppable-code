import { useState, type JSX } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { Notice, NoticeButton } from '@canopy/ui-shared/components';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { useChatStore } from '@/stores/chatStore';
import { reopenPairedSession } from '@/stores/chat/paired-computer';
import { chatStateNoticeShowsInChat } from '@/stores/chat/chat-state-notices';
import {
  pairedComputerConnectionForProject,
  usePairedComputerConnectionStore,
  type PairedComputerConnectionEntry,
} from '@/stores/chat/paired-computer/connection-store';
import {
  CHAT_STATE_COMMAND_FAILED_TITLE,
  CHAT_STATE_CONFLICT_TITLE,
  CHAT_STATE_UNCONFIRMED_TITLE,
  CHAT_STATE_REFRESHING_TOAST,
  CHAT_STATE_REFRESH_ERROR_HEADING,
  CHAT_STATE_REFRESH_ERROR_HELPER,
  CHAT_STATE_REFRESH_RETRY_LABEL,
} from '@/stores/chat/revisioned-copy';

function pairedConnectionBanner(
  entry: PairedComputerConnectionEntry | undefined,
): {
  readonly intent: 'neutral' | 'attention';
  readonly message: string;
  /**
   * Whether the chat can't proceed until it clears. A first connect or a
   * reconnect in progress is passing news, so it ranks as status instead of
   * hiding every other notice and dropping failures.
   */
  readonly stopsChat: boolean;
} | null {
  if (entry === undefined) return null;
  switch (entry.state.status) {
    case 'connected':
    case 'idle':
      return null;
    case 'connecting':
      return {
        intent: 'neutral',
        message: entry.everConnected
          ? 'Reconnecting to paired computer…'
          : 'Connecting to paired computer…',
        stopsChat: false,
      };
    case 'needs-update':
      return {
        intent: 'attention',
        message: 'Paired computer needs an update to open this chat.',
        stopsChat: true,
      };
    case 'unavailable':
      switch (entry.state.reason) {
        case 'offline':
          return {
            intent: 'attention',
            message: 'Paired computer is offline. Waiting to reconnect.',
            stopsChat: true,
          };
        case 'not-paired':
          return {
            intent: 'attention',
            message: 'This computer is no longer paired.',
            stopsChat: true,
          };
        case 'ended':
          return {
            intent: 'attention',
            message: 'Connection to paired computer ended.',
            stopsChat: true,
          };
        case 'one-window-off':
        case 'remote-control-off':
          return {
            intent: 'attention',
            message: 'Remote control is turned off.',
            stopsChat: true,
          };
        case 'error':
          return {
            intent: 'attention',
            message: entry.everConnected
              ? 'Connection lost. Reconnecting to paired computer…'
              : 'Could not connect to paired computer. Trying again…',
            stopsChat: true,
          };
      }
  }
}

/**
 * Revisioned chat-state recovery treatments (frontend plan, "Required UI
 * Behavior"), as members of the composer's notice stack. Renders nothing in
 * the normal live path:
 *
 * - While a delta gap forces a one-shot snapshot refresh, the last good
 *   transcript stays visible above and this shows the refreshing toast.
 * - When a paired computer disconnects or reconnects, a status notice keeps
 *   the last transcript visible until live state resumes.
 * - When the refresh fails, an inline error keeps the last transcript and
 *   offers an explicit Retry (destructive commands are never auto-retried).
 * - Stale-conflict and non-conflict command failures surface their approved
 *   copy as a dismissible notice. A failure scoped to one chat shows only
 *   under that chat.
 *
 * Every treatment is a ranked shared `Notice` with no wrapper, so the
 * composer's `ComposerNoticeStack` owns their spacing and shape and its
 * one-notice slot decides which shows. Mount it once per chat surface: in
 * `ChatInput`'s stack, or `ChatContent`'s fallback stack when no composer
 * renders.
 */
export interface ChatStateNoticesProps {
  projectId: string;
  worktreeId: string;
  /** The chat on screen; a failure scoped to another chat is not shown. */
  chatId?: string;
}

export function ChatStateNotices({
  projectId,
  worktreeId,
  chatId,
}: ChatStateNoticesProps): JSX.Element {
  const key = `${projectId}/${worktreeId}`;
  const isPaired = isPairedComputerId(projectId);
  // Optional-chained: host surfaces render these notices unconditionally,
  // and partial store doubles in tests may omit the revisioned slice.
  const phase = useChatStore((s) => s.chatStateSync?.[key]?.phase);
  const storedNotice = useChatStore(
    useShallow((s) => s.chatStateNotices?.[key]),
  );
  const notice =
    storedNotice !== undefined &&
    chatStateNoticeShowsInChat(storedNotice, chatId)
      ? storedNotice
      : undefined;
  const retryChatStateRefresh = useChatStore((s) => s.retryChatStateRefresh);
  const dismissChatStateNotice = useChatStore((s) => s.dismissChatStateNotice);
  const pairedConnection = usePairedComputerConnectionStore((state) =>
    isPaired ? pairedComputerConnectionForProject(state, projectId) : undefined,
  );
  const pairedBanner = isPaired
    ? pairedConnectionBanner(pairedConnection)
    : null;

  const showRefreshing = phase === 'refreshing';
  // The close icon hides this failure; the next failed refresh shows it again.
  const [refreshErrorDismissedFor, setRefreshErrorDismissedFor] = useState<
    string | null
  >(null);
  if (phase !== 'refresh_error' && refreshErrorDismissedFor !== null)
    setRefreshErrorDismissedFor(null);
  const showRefreshError =
    phase === 'refresh_error' && refreshErrorDismissedFor !== key;
  useCurrentUiStateReporter(
    'chat.stateRecovery',
    showRefreshing || showRefreshError || notice || pairedBanner
      ? {
          ...(showRefreshing
            ? { phase: 'refreshing' }
            : showRefreshError
              ? { phase: 'refresh_error' }
              : {}),
          ...(notice ? { noticeKind: notice.kind } : {}),
          ...(pairedConnection
            ? { pairedComputerStatus: pairedConnection.state.status }
            : {}),
          retryAvailable: showRefreshError,
          dismissAvailable: Boolean(notice),
        }
      : null,
  );
  // The person's own click, the only way back into a paired session its
  // computer ended (CAN-8711): it reads the scope again, tracked or not.
  const reconnectAndRetry = (): void => {
    reopenPairedSession(projectId);
    retryChatStateRefresh(projectId, worktreeId);
  };
  const dismissNotice = (): void => {
    dismissChatStateNotice(projectId, worktreeId, chatId);
  };

  return (
    <>
      {pairedBanner && (
        <Notice
          intent={pairedBanner.intent}
          role="status"
          composerRank={
            pairedBanner.stopsChat
              ? 'paired-connection'
              : 'paired-connection-info'
          }
          data-testid="paired-computer-connection-banner"
          actions={
            pairedConnection?.state.status === 'unavailable' &&
            pairedConnection.state.reason === 'ended' ? (
              <NoticeButton
                variant="primary"
                data-testid="paired-computer-reconnect"
                onClick={reconnectAndRetry}
              >
                Reconnect
              </NoticeButton>
            ) : undefined
          }
        >
          {pairedBanner.message}
        </Notice>
      )}
      {showRefreshing && (
        <Notice
          intent="neutral"
          icon={null}
          role="status"
          composerRank="chat-refreshing"
          data-testid="chat-state-refreshing-toast"
        >
          {CHAT_STATE_REFRESHING_TOAST}
        </Notice>
      )}
      {showRefreshError && (
        <Notice
          errorSource="chat-state-refresh-error"
          intent="destructive"
          composerRank="chat-refresh-error"
          data-testid="chat-state-refresh-error"
          title={CHAT_STATE_REFRESH_ERROR_HEADING}
          onDismiss={(): void => setRefreshErrorDismissedFor(key)}
          dismissTestId="chat-state-refresh-error-dismiss"
          actions={
            <NoticeButton
              variant="primary"
              data-testid="chat-state-refresh-retry"
              onClick={reconnectAndRetry}
            >
              {CHAT_STATE_REFRESH_RETRY_LABEL}
            </NoticeButton>
          }
        >
          {CHAT_STATE_REFRESH_ERROR_HELPER}
        </Notice>
      )}
      {notice && notice.kind === 'unavailable' && (
        // A change this chat's backend doesn't serve (CAN-6646): nothing
        // failed, so it says what isn't available and clears by itself.
        <Notice
          intent="neutral"
          role="status"
          composerRank="chat-change-failed"
          data-testid="chat-state-unavailable-notice"
          onDismiss={dismissNotice}
          dismissLabel="Dismiss chat state notice"
          dismissTestId="chat-state-notice-dismiss"
        >
          {notice.message}
        </Notice>
      )}
      {notice && notice.kind !== 'unavailable' && (
        <Notice
          intent="attention"
          // A rejected or failed change is interrupted news, so it is announced
          // assertively even though it uses the attention look.
          announcement="assertive"
          composerRank="chat-change-failed"
          data-testid={
            notice.kind === 'conflict'
              ? 'chat-state-conflict-notice'
              : notice.kind === 'unconfirmed'
                ? 'chat-state-unconfirmed-notice'
                : 'chat-state-command-failed-notice'
          }
          title={
            notice.kind === 'conflict'
              ? CHAT_STATE_CONFLICT_TITLE
              : notice.kind === 'unconfirmed'
                ? CHAT_STATE_UNCONFIRMED_TITLE
                : (notice.title ?? CHAT_STATE_COMMAND_FAILED_TITLE)
          }
          onDismiss={dismissNotice}
          dismissLabel="Dismiss chat state notice"
          dismissTestId="chat-state-notice-dismiss"
        >
          {isPaired ? (
            // A paired computer's own words can name its files and account:
            // kept out of session replay, under the recorded title (CAN-8345).
            <span className={POSTHOG_REPLAY_BLOCK_CLASS}>{notice.message}</span>
          ) : (
            notice.message
          )}
        </Notice>
      )}
    </>
  );
}
