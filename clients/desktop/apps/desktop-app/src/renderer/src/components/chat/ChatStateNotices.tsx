import { useState, type JSX } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import {
  ComposerNoticeRank,
  Notice,
  NoticeButton,
} from '@canopy/ui-shared/components';
import { usePanelVisible } from '@canopy/ui-app/panel-contexts';
import { usePanelHostState } from '@/lib/panels/panel-host-context';
import { ActionFailureBanner } from '@/components/shared/ActionFailureBanner';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import {
  hasOpenQueuedEdit,
  moveUnsavedHookChat,
} from '@/lib/moveUnsavedHookChat';
import { chatFailurePlace } from '@/stores/actionFailureStore';
import { useChatStore, useChatTabRenderState } from '@/stores/chatStore';
import { useUnsavedChatCopy } from '@/lib/unsavedChats';
import { reopenPairedSession } from '@/stores/chat/paired-computer';
import { chatStateNoticeShowsInChat } from '@/stores/chat/chat-state-notices';
import { pendingTabCreation } from '@/stores/chat/pending-tab-creation';
import {
  pairedComputerConnectionForProject,
  usePairedComputerConnectionStore,
  type PairedComputerConnectionEntry,
} from '@/stores/chat/paired-computer/connection-store';
import {
  CHAT_CREATE_FAILED_TITLE,
  UNSAVED_CHAT_IN_WINDOW_NOTICE,
  UNSAVED_CHAT_KEPT_NOTICE,
  UNSAVED_CHAT_NOT_KEPT_NOTICE,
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

function UnsavedHookChatNotice({
  save,
  ...target
}: {
  save: 'failed' | 'refused';
  projectId: string;
  worktreeId: string;
  chatId: string;
}): JSX.Element {
  const [moving, setMoving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const editing = useChatTabRenderState(
    target,
    ({ tab }) => tab !== undefined && hasOpenQueuedEdit(tab),
  );
  const move = (): void => {
    setMoving(true);
    setProblem(null);
    void moveUnsavedHookChat(target)
      .then((outcome) => {
        if (outcome === 'sending')
          setProblem(
            'A message is still being sent. Move this chat when that ends.',
          );
      })
      .catch((error: unknown) => {
        reportClientAppError(error, { source: 'chat.move_unsaved_hook_chat' });
        setProblem(
          "Couldn't copy the attached files. Remove them, then move your message.",
        );
      })
      .finally(() => setMoving(false));
  };
  const saveAgain = (): void => {
    void pendingTabCreation(target.projectId, target.worktreeId, target.chatId);
  };
  return (
    <Notice
      intent="attention"
      announcement="assertive"
      composerRank="chat-change-failed"
      data-testid="chat-state-unsaved-hook-chat-notice"
      title="Couldn't save this chat"
      actions={
        <>
          {save === 'failed' && (
            <NoticeButton
              variant="primary"
              data-testid="chat-state-save-hook-chat-again"
              disabled={moving}
              onClick={saveAgain}
            >
              {CHAT_STATE_REFRESH_RETRY_LABEL}
            </NoticeButton>
          )}
          <NoticeButton
            variant={save === 'failed' ? 'secondary' : 'primary'}
            data-testid="chat-state-move-to-new-chat"
            busy={moving}
            busyLabel="Moving…"
            disabled={editing}
            onClick={move}
          >
            Move to new chat
          </NoticeButton>
        </>
      }
    >
      {editing
        ? 'Save or cancel your edit before you move this chat.'
        : (problem ??
          (save === 'failed'
            ? 'Your message is still here.'
            : 'Your message is still here. Move it to a new chat to send it.'))}
    </Notice>
  );
}

export interface ChatStateNoticesProps {
  projectId: string;
  worktreeId: string;
  chatId?: string;
}

export function ChatStateNotices({
  projectId,
  worktreeId,
  chatId,
}: ChatStateNoticesProps): JSX.Element {
  const key = `${projectId}/${worktreeId}`;
  const isPaired = isPairedComputerId(projectId);
  const { phase, firstReadFailed } = useChatStore(
    useShallow((s) => {
      const sync = s.chatStateSync?.[key];
      return {
        phase: sync?.phase,
        firstReadFailed:
          sync?.phase === 'refresh_error' && sync.revision === null,
      };
    }),
  );
  const waitingForCreation = useChatTabRenderState(
    firstReadFailed && chatId ? { projectId, worktreeId, chatId } : null,
    ({ tab }) => tab?.pendingInitialCreation === true,
  );
  const hookTabSave = useChatTabRenderState(
    chatId ? { projectId, worktreeId, chatId } : null,
    ({ tab }) => tab?.hookTabSave,
  );
  const unsavedCopy = useUnsavedChatCopy(chatId);
  const copyMissing = unsavedCopy === 'missing';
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

  const hostVisible = usePanelHostState().visible !== false;
  const panelVisible = usePanelVisible();

  const showRefreshing = phase === 'refreshing';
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
          title={
            waitingForCreation
              ? CHAT_CREATE_FAILED_TITLE
              : CHAT_STATE_REFRESH_ERROR_HEADING
          }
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
          {waitingForCreation
            ? copyMissing
              ? UNSAVED_CHAT_NOT_KEPT_NOTICE
              : unsavedCopy === 'kept'
                ? UNSAVED_CHAT_KEPT_NOTICE
                : UNSAVED_CHAT_IN_WINDOW_NOTICE
            : CHAT_STATE_REFRESH_ERROR_HELPER}
        </Notice>
      )}
      {copyMissing && !(showRefreshError && waitingForCreation) && (
        <Notice
          intent="attention"
          composerRank="draft-save-failed"
          data-testid="unsaved-chat-not-kept"
          title={CHAT_CREATE_FAILED_TITLE}
        >
          {UNSAVED_CHAT_NOT_KEPT_NOTICE}
        </Notice>
      )}
      {chatId !== undefined && (
        <ComposerNoticeRank kind="action-failed">
          <ActionFailureBanner
            place={chatFailurePlace({ projectId, worktreeId, chatId })}
            shown={hostVisible && panelVisible}
          />
        </ComposerNoticeRank>
      )}
      {(hookTabSave === 'failed' || hookTabSave === 'refused') &&
        chatId !== undefined && (
          <UnsavedHookChatNotice
            save={hookTabSave}
            projectId={projectId}
            worktreeId={worktreeId}
            chatId={chatId}
          />
        )}
      {notice && notice.kind === 'unavailable' && (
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
            <span className={POSTHOG_REPLAY_BLOCK_CLASS}>{notice.message}</span>
          ) : (
            notice.message
          )}
        </Notice>
      )}
    </>
  );
}
