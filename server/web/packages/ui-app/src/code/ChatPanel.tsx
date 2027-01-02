'use client';

import { isPlanModeReadOnly } from '@canopy/ui-shared/lib/plan-mode-suggestion';
import { usePlanModeHintStore } from './composer/PlanModeHintContext';

import type { ChatPlanReviewApproval } from '@canopy/protocol/remote-control/shell';
import { requestChatComposerText } from '@canopy/app-core';

import {
  Suspense,
  lazy,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactElement,
  type ReactNode,
} from 'react';
import {
  decideRunningTurnSend,
  useCanopyClient,
  useChatStore,
  useRetainChatThread,
} from '@canopy/app-state';
import { remoteControlChatMessageAttachmentsFromRefs } from '@canopy/protocol/remote-control/shell';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import type {
  RemoteControlChatCloudAttachmentRef,
  RemoteControlChatFileReference,
  RemoteControlChatMessage,
  RemoteControlChatThinkingLevel,
  RemoteControlQueuedMessage,
  SendWhileRunning,
} from '@canopy/protocol/remote-control/shell';
import type { ModelCatalogThinkingLevel } from '@canopy/protocol/models';
import {
  MESSAGE_NO_LONGER_EDITABLE_NOTICE,
  MemoryHoldNotice,
  MessageEditNotice,
  runningTurnPlaceholder,
  QueuedMessageBubble,
  queuedEntryMoves,
  queuedMessageForceKind,
  queuedMessageRetryBlock,
  queuedMessageHeldElsewhereReason,
  type QueuedMessageHeldOn,
  splitSubagentReference,
  SubagentReferenceChip,
} from '@canopy/ui-shared';
import {
  InputDeliveryList,
  rethrowInputDeliveryRefusal,
} from '@canopy/ui-shared';
import {
  ComposerTray,
  ComposerTrayProvider,
  MessageEditSurface,
  QUEUED_MESSAGE_EDITING_TOOLTIP,
  QUEUED_MESSAGE_SENDING_TOOLTIP,
  QueuedMessageRow,
  QueuedMessageReason,
  QueuedMessagesStallNotice,
  queuedMessagesStall,
  UnsavedMessageEdits,
  useCompactQueue,
  useComposerNoticeSlot,
  type UnsavedMessageEdit,
  ChatEmptyState,
} from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  AgentSentTitle,
  AgentSentReceivingContextProvider,
  type AgentSentReceivingContext,
} from '@canopy/ui-shared';
import { ChatComposer } from './ChatComposer';
import { messageField } from './composer/message-field';
import { QueuedEditComposerSlot } from './composer/QueuedEditComposerSlot';
import {
  QueuedMessageComposer,
  type QueuedMessageEditControls,
} from './composer/QueuedMessageComposer';
import type { ChatTranscriptProps } from './ChatTranscript';
import { ChatWaitingDelegationsContext } from './ChatPartView';
import { QueuedMessageStack } from './QueuedMessageStack';
import { useChatTranscriptFind } from '../find/useChatTranscriptFind';
import { isPersonPromptText } from './sent-prompt-summary';
import {
  CreditsNotice,
  type CreditsNoticeOwner,
  type CreditsNoticePurchase,
} from '../credits/CreditsNotice';

const EMPTY_QUEUED_MESSAGES: readonly RemoteControlQueuedMessage[] = [];

const QUEUED_CREDITS_OWNER: CreditsNoticeOwner = { kind: 'unknown' };
const QUEUED_CREDITS_PURCHASE: CreditsNoticePurchase = { kind: 'elsewhere' };

const LazyChatTranscript = lazy(async () => {
  const module = await import('./ChatTranscript');
  return { default: module.ChatTranscript };
});

function ChatTranscriptPlaceholder({
  emptyState,
}: Pick<ChatTranscriptProps, 'emptyState'>): JSX.Element {
  return (
    <div
      className="flex h-full items-center justify-center p-6 text-center text-s fg-secondary"
      data-testid="chat-transcript-empty"
    >
      {emptyState ?? <ChatEmptyState />}
    </div>
  );
}

export interface ChatPanelSendContext {
  readonly onSubmissionIdentity?: (userMessageId: string) => void;
  readonly planReviewApproval?: ChatPlanReviewApproval;
  readonly optimisticLocalId?: string;
  readonly fileReferences?: readonly RemoteControlChatFileReference[];
  readonly cloudAttachments?: readonly RemoteControlChatCloudAttachmentRef[];
}

export interface ChatComposerSendOptions {
  readonly onSubmissionIdentity?: (userMessageId: string) => void;
  readonly planReviewApproval?: ChatPlanReviewApproval;
  readonly fileReferences?: readonly RemoteControlChatFileReference[];
  readonly cloudAttachments?: readonly RemoteControlChatCloudAttachmentRef[];
}

const QUEUE_ACTION_REFUSED_NOTICE =
  'The queued message changed. Refresh and try again.';

export interface ChatPanelProps {
  readonly composerWorkDrawer?: boolean;
  readonly receivingContext?: AgentSentReceivingContext;
  readonly chatId: string;
  readonly transcriptInitialized?: boolean;
  readonly onSend?: (
    text: string,
    context: ChatPanelSendContext,
  ) => void | Promise<void>;
  readonly onStop?: () => void;
  readonly onCancelQueuedMessage?: (messageId: string) => boolean;
  readonly pendingQueuedMessageIds?: ReadonlySet<string>;
  readonly onQueueReordered?: () => void;
  readonly queueActionsEnabled?: boolean;
  readonly requireLocalEdit?: boolean;
  readonly queuedHeldOn?: QueuedMessageHeldOn;
  readonly queuesSendsBehindPendingMessages?: boolean;
  readonly providerType?: string;
  readonly appIcon?: ReactNode;
  readonly emptyState?: ReactNode;
  readonly footerStatus?: ReactNode;
  readonly transcriptTail?: ReactNode;
  readonly errorDetails?: ChatTranscriptProps['errorDetails'];
  readonly forkContext?: ChatTranscriptProps['forkContext'];
  readonly firstSendStartingEnabled?: boolean;
  readonly worktreeSetup?: ChatTranscriptProps['worktreeSetup'];
  readonly foldSilentRuns?: ChatTranscriptProps['foldSilentRuns'];
  readonly renderLatestTurnAction?: ChatTranscriptProps['renderLatestTurnAction'];
  readonly onLoadOlder?: () => Promise<void>;
  readonly olderPagesKey?: ChatTranscriptProps['olderPagesKey'];
  readonly liveRunKeys?: ReadonlySet<string>;
  readonly renderTranscript?: (
    controls: ChatTranscriptHostControls,
  ) => ReactNode;
  readonly transformTranscript?: (
    view: ChatTranscriptView,
  ) => ChatTranscriptView;
  readonly findScope?: { readonly title: string };
  readonly renderComposer?: (controls: ChatComposerHostControls) => ReactNode;
  readonly queuedCreditNoticeHandled?: boolean;
  readonly hostQueuedMessageEditor?: ReactElement | null;
}

export interface ChatComposerHostControls {
  readonly queuedPanel?: ReactNode;
  readonly queuedCount?: number;
  readonly queuedWaitingForBackgroundWork?: boolean;
  readonly onSend?: (
    text: string,
    options?: ChatComposerSendOptions,
  ) => void | Promise<void>;
  readonly onStop?: () => void;
  readonly isStreaming: boolean;
  readonly runningTurnSendMode: SendWhileRunning;
  readonly planMode: boolean;
  readonly onTogglePlanMode: () => void;
  readonly thinkingLevel?: RemoteControlChatThinkingLevel;
  readonly onCycleThinking: (
    supportedLevels?: readonly ModelCatalogThinkingLevel[],
  ) => void;
}

export interface ChatTranscriptView {
  readonly messages: ChatTranscriptProps['messages'];
  readonly turnGroups: ChatTranscriptProps['turnGroups'];
}

export interface ChatTranscriptHostControls {
  readonly messages: ChatTranscriptProps['messages'];
  readonly turnGroups: ChatTranscriptProps['turnGroups'];
  readonly status: ChatTranscriptProps['status'];
  readonly error: ChatTranscriptProps['error'];
  readonly renderLatestTurnAction: ChatTranscriptProps['renderLatestTurnAction'];
  readonly footerStatus: ChatTranscriptProps['footerStatus'];
  readonly firstSendStartingEnabled?: boolean;
  readonly worktreeSetup: ChatTranscriptProps['worktreeSetup'];
  readonly chatId: ChatTranscriptProps['chatId'];
  readonly queuedPromptCount: ChatTranscriptProps['queuedPromptCount'];
  readonly queuedPromptIds: ChatTranscriptProps['queuedPromptIds'];
  readonly queuedPromptMessageIds: ChatTranscriptProps['queuedPromptMessageIds'];
  readonly initialized: ChatTranscriptProps['initialized'];
  readonly deliveringMessages: ChatTranscriptProps['deliveringMessages'];
}

export function ChatPanel({
  chatId,
  receivingContext: explicitContext,
  transcriptInitialized,
  onSend,
  onStop,
  onCancelQueuedMessage,
  pendingQueuedMessageIds,
  onQueueReordered,
  queueActionsEnabled = true,
  requireLocalEdit = false,
  queuedHeldOn,
  queuesSendsBehindPendingMessages = false,
  providerType,
  appIcon,
  emptyState,
  footerStatus,
  transcriptTail,
  errorDetails,
  forkContext,
  firstSendStartingEnabled = true,
  worktreeSetup,
  foldSilentRuns,
  renderLatestTurnAction,
  liveRunKeys,
  renderTranscript,
  transformTranscript,
  renderComposer,
  queuedCreditNoticeHandled = false,
  composerWorkDrawer = false,
  hostQueuedMessageEditor = null,
  onLoadOlder,
  olderPagesKey,
  findScope,
}: ChatPanelProps): JSX.Element {
  useRetainChatThread(chatId);
  const composerContainer = useRef<HTMLDivElement>(null);
  const panelRoot = useRef<HTMLDivElement>(null);
  const find = useChatTranscriptFind({
    enabled: findScope !== undefined,
    scopeKey: chatId,
    title: findScope?.title ?? '',
    rootRef: panelRoot,
  });
  const thread = useChatStore((state) => state.threads[chatId]);
  const waitingDelegationIds = useChatStore(
    (state) => state.threads[chatId]?.waitingDelegationIds,
  );
  const waitingDelegations = useMemo(
    () => new Set(waitingDelegationIds ?? []),
    [waitingDelegationIds],
  );
  const client = useCanopyClient();
  /* eslint-disable @typescript-eslint/unbound-method -- Zustand store actions never use `this`, so they are safe to call detached */
  const setPlanMode = useChatStore((state) => state.setPlanMode);
  const cycleThinkingLevel = useChatStore((state) => state.cycleThinkingLevel);
  const addOptimisticUserMessage = useChatStore(
    (state) => state.addOptimisticUserMessage,
  );
  /* eslint-enable @typescript-eslint/unbound-method */

  const messages = thread?.messages ?? [];
  const turnGroups = thread?.turnGroups ?? [];
  const transcriptView = useMemo(
    (): ChatTranscriptView =>
      transformTranscript
        ? transformTranscript({ messages, turnGroups })
        : { messages, turnGroups },
    [messages, turnGroups, transformTranscript],
  );
  const status = thread?.status ?? 'idle';
  const error = thread?.error ?? null;
  const hintStore = usePlanModeHintStore();
  const planMode = thread?.planMode ?? false;
  const thinkingLevel = thread?.thinkingLevel;
  const queuedMessages = thread?.queuedMessages ?? EMPTY_QUEUED_MESSAGES;
  const runningTurnSendMode = decideRunningTurnSend({
    preference: undefined,
    hostAcceptsSteerIntent: false,
    steeringCapabilities: thread?.steeringCapabilities,
    runningTurnId: undefined,
    typedSteerChat: false,
    otherRowsWaiting: queuedMessages.length > 0,
  }).mode;
  const compactQueuePreference = useCompactQueue();
  const compactQueue = composerWorkDrawer || compactQueuePreference;
  const waitingQueuedMessages = useMemo(
    () => queuedMessages.filter((message) => message.delivering !== true),
    [queuedMessages],
  );
  const deliveringMessages = useMemo(
    () =>
      queuedMessages
        .filter((message) => message.delivering === true)
        .map((message): RemoteControlChatMessage => ({
          messageId: message.id,
          chatId,
          role: 'user',
          status: 'complete',
          text: message.text,
          createdAtMs: message.enqueuedAtMs,
          promptSource: message.promptSource ?? 'human',
          ...(message.agentSent ? { agentSent: message.agentSent } : {}),
        })),
    [chatId, queuedMessages],
  );
  const route = thread?.route;
  const targetCapabilities =
    route?.workspaceLocalId === undefined
      ? client.capabilities
      : (client.capabilitiesFor?.(route.workspaceLocalId) ??
        client.capabilities);
  const genuinePlanAvailable =
    (targetCapabilities.workspaceCreation === 'full' ||
      targetCapabilities.workspaceCreation === 'remote-clone') &&
    !isPlanModeReadOnly(providerType);
  const receivingContext = useMemo<AgentSentReceivingContext | undefined>(
    () =>
      explicitContext ??
      (route?.scope === 'app_advisor'
        ? { kind: 'bot', botId: APP_ADVISOR_BOT_ID }
        : route?.workspaceLocalId
          ? { kind: 'project', projectId: route.workspaceLocalId }
          : undefined),
    [explicitContext, route],
  );
  const threadQueuedMessages = thread?.queuedMessages;
  const queuedPromptIds = useMemo(
    () =>
      (threadQueuedMessages ?? [])
        .filter(
          (message) =>
            message.promptSource === 'human' &&
            isPersonPromptText(message.text),
        )
        .map((message) => message.id),
    [threadQueuedMessages],
  );
  const queuedPromptCount = queuedPromptIds.length;
  const queuedPromptMessageIds = useMemo(
    () =>
      (threadQueuedMessages ?? [])
        .filter((message) => message.promptSource === 'human')
        .flatMap((message) =>
          message.supersedesUserMessageId
            ? [message.supersedesUserMessageId]
            : [],
        ),
    [threadQueuedMessages],
  );
  const initialized = transcriptInitialized ?? thread !== undefined;

  const queueTarget = useMemo(
    () =>
      route?.scope === 'worktree' &&
      route.workspaceLocalId !== undefined &&
      route.worktreeLocalId !== undefined
        ? {
            projectId: route.workspaceLocalId,
            worktreeId: route.worktreeLocalId,
            chatId,
          }
        : undefined,
    [chatId, route],
  );
  const [editingQueueEntry, setEditingQueueEntry] = useState<{
    id: string;
    text: string;
  } | null>(null);
  const editingQueueEntryRef = useRef<{
    entry: { id: string; text: string };
    target: NonNullable<typeof queueTarget>;
  } | null>(null);
  const pendingQueueEdit = useRef<{
    entry: { id: string; text: string };
    target: NonNullable<typeof queueTarget>;
    focusMoved: boolean;
  } | null>(null);
  const [queueEditPending, setQueueEditPending] = useState(false);
  const [dismissedHeldKey, setDismissedHeldKey] = useState<string | null>(null);
  const [queueEditSaving, setQueueEditSaving] = useState(false);
  const currentQueue = useRef({
    queuedMessages,
    queueTarget,
    queueActionsEnabled,
  });
  useLayoutEffect(() => {
    currentQueue.current = { queuedMessages, queueTarget, queueActionsEnabled };
  }, [queuedMessages, queueTarget, queueActionsEnabled]);
  const [queueEditNotice, setQueueEditNotice] = useState('');
  const [unsavedQueueEdits, setUnsavedQueueEdits] = useState<
    readonly UnsavedMessageEdit[]
  >([]);
  const [queueEditAutoFocus, setQueueEditAutoFocus] = useState(true);

  useEffect(
    () => (): void => {
      pendingQueueEdit.current = null;
      const editing = editingQueueEntryRef.current;
      editingQueueEntryRef.current = null;
      if (!editing) return;
      void client.command('chat.queue.set_edit_lock', {
        ...editing.target,
        entryId: editing.entry.id,
        locked: false,
      });
    },
    [client, chatId, queueTarget?.projectId, queueTarget?.worktreeId],
  );

  useEffect(() => {
    const editing = editingQueueEntryRef.current;
    if (
      !editingQueueEntry ||
      !editing ||
      queuedMessages.some((row) => row.id === editingQueueEntry.id)
    )
      return;
    editingQueueEntryRef.current = null;
    setEditingQueueEntry(null);
    setQueueEditNotice(MESSAGE_NO_LONGER_EDITABLE_NOTICE);
    if (editingQueueEntry.text !== editing.entry.text) {
      const recovered = { id: editing.entry.id, text: editingQueueEntry.text };
      setUnsavedQueueEdits((drafts) => [
        ...drafts.filter((draft) => draft.id !== recovered.id),
        recovered,
      ]);
    }
    client
      .command('chat.queue.set_edit_lock', {
        ...editing.target,
        entryId: editing.entry.id,
        locked: false,
      })
      .catch(() => undefined);
  }, [client, editingQueueEntry, queuedMessages]);

  const beginQueueEdit = async (id: string): Promise<void> => {
    if (pendingQueueEdit.current || editingQueueEntryRef.current) return;
    const current = currentQueue.current;
    const message = current.queuedMessages.find((row) => row.id === id);
    if (
      !current.queueTarget ||
      !current.queueActionsEnabled ||
      !message ||
      message.editLocked ||
      (message.hasAttachments && !message.attachmentEditsPreservePayload)
    ) {
      setQueueEditNotice(MESSAGE_NO_LONGER_EDITABLE_NOTICE);
      return;
    }
    const attempt = {
      entry: { id, text: message.text },
      target: current.queueTarget,
      focusMoved: false,
    };
    pendingQueueEdit.current = attempt;
    setQueueEditPending(true);
    const document =
      composerContainer.current?.ownerDocument ?? globalThis.document;
    const recordFocusMove = (): void => {
      attempt.focusMoved = true;
    };
    document.addEventListener('focusin', recordFocusMove);
    const release = (): Promise<void> =>
      client.command('chat.queue.set_edit_lock', {
        ...attempt.target,
        entryId: id,
        locked: false,
      });
    try {
      await client.command('chat.queue.set_edit_lock', {
        ...attempt.target,
        entryId: id,
        locked: true,
      });
      if (pendingQueueEdit.current !== attempt) {
        await release();
        return;
      }
      const latest = currentQueue.current;
      const row = latest.queuedMessages.find(
        (candidate) => candidate.id === id,
      );
      if (
        !row ||
        !latest.queueActionsEnabled ||
        latest.queueTarget?.chatId !== attempt.target.chatId ||
        latest.queueTarget?.projectId !== attempt.target.projectId ||
        latest.queueTarget?.worktreeId !== attempt.target.worktreeId ||
        (row.hasAttachments && !row.attachmentEditsPreservePayload)
      ) {
        await release();
        setQueueEditNotice(MESSAGE_NO_LONGER_EDITABLE_NOTICE);
        return;
      }
      editingQueueEntryRef.current = attempt;
      setQueueEditAutoFocus(!attempt.focusMoved);
      setQueueEditNotice('');
      setEditingQueueEntry({ id, text: row.text });
    } catch (error) {
      if (pendingQueueEdit.current === attempt) {
        setQueueEditNotice(
          error instanceof Error
            ? error.message
            : MESSAGE_NO_LONGER_EDITABLE_NOTICE,
        );
      }
    } finally {
      document.removeEventListener('focusin', recordFocusMove);
      if (pendingQueueEdit.current === attempt) {
        pendingQueueEdit.current = null;
        setQueueEditPending(false);
      }
    }
  };

  const runQueueAction = (command: () => Promise<unknown>): void => {
    void Promise.resolve()
      .then(command)
      .catch((error: unknown) => {
        setQueueEditNotice(
          error instanceof Error && error.message !== ''
            ? error.message
            : QUEUE_ACTION_REFUSED_NOTICE,
        );
      });
  };

  const saveEditingQueueEntry = (text: string): void => {
    const editing = editingQueueEntryRef.current;
    if (!editing || editingQueueEntry?.id !== editing.entry.id) return;

    const { entry, target } = editing;
    const clearCapturedEdit = (): void => {
      if (editingQueueEntryRef.current === editing) {
        editingQueueEntryRef.current = null;
        setQueueEditSaving(false);
      }
    };
    const releaseEditLock = (error?: unknown): void => {
      setQueueEditNotice(
        error instanceof Error
          ? error.message
          : MESSAGE_NO_LONGER_EDITABLE_NOTICE,
      );
      if (text !== entry.text) {
        setUnsavedQueueEdits((drafts) => [
          ...drafts.filter((draft) => draft.id !== entry.id),
          { id: entry.id, text },
        ]);
      }
      clearCapturedEdit();
      void client.command('chat.queue.set_edit_lock', {
        ...target,
        entryId: entry.id,
        locked: false,
      });
    };

    setEditingQueueEntry(null);
    setQueueEditSaving(true);
    try {
      void client
        .command('chat.queue.edit', {
          ...target,
          entryId: entry.id,
          text,
        })
        .then(clearCapturedEdit)
        .catch(releaseEditLock);
    } catch {
      releaseEditLock();
    }
  };

  const cancelEditingQueueEntry = (): void => {
    const editing = editingQueueEntryRef.current;
    editingQueueEntryRef.current = null;
    setEditingQueueEntry(null);
    if (!editing) return;
    void client.command('chat.queue.set_edit_lock', {
      ...editing.target,
      entryId: editing.entry.id,
      locked: false,
    });
  };

  const editingQueuedMessage =
    editingQueueEntry === null
      ? undefined
      : queuedMessages.find((message) => message.id === editingQueueEntry.id);

  const sendSeq = useRef(0);
  const handleSend =
    onSend === undefined
      ? undefined
      : (
          text: string,
          options?: ChatComposerSendOptions,
        ): void | Promise<void> => {
          const isQueuedFollowUp =
            thread?.turnActive === true ||
            status === 'streaming' ||
            (queuesSendsBehindPendingMessages && queuedMessages.length > 0);
          const cloudAttachments = options?.cloudAttachments;
          let optimisticLocalId: string | undefined;
          if (!isQueuedFollowUp) {
            const now = Date.now();
            sendSeq.current += 1;
            optimisticLocalId = `optimistic-${now}-${sendSeq.current}`;
            addOptimisticUserMessage(chatId, {
              text,
              createdAtMs: now,
              localId: optimisticLocalId,
              ...(cloudAttachments && cloudAttachments.length > 0
                ? {
                    attachments:
                      remoteControlChatMessageAttachmentsFromRefs(
                        cloudAttachments,
                      ),
                  }
                : {}),
            });
          }
          const fileReferences = options?.fileReferences;
          const sent = onSend(text, {
            optimisticLocalId,
            ...(options?.onSubmissionIdentity
              ? { onSubmissionIdentity: options.onSubmissionIdentity }
              : {}),
            ...(options?.planReviewApproval
              ? { planReviewApproval: options.planReviewApproval }
              : {}),
            ...(fileReferences && fileReferences.length > 0
              ? { fileReferences }
              : {}),
            ...(cloudAttachments && cloudAttachments.length > 0
              ? { cloudAttachments }
              : {}),
          });
          if (
            renderComposer === undefined &&
            planMode &&
            genuinePlanAvailable
          ) {
            if (sent === undefined) void hintStore?.getState().markTried();
            else
              return sent.then(() => {
                void hintStore?.getState().markTried();
              });
          }
          return sent;
        };

  const queuedEntryActions = (
    message: RemoteControlQueuedMessage,
  ): {
    onSteer?: () => void;
    onCancel?: () => void;
    onEdit?: () => Promise<void>;
    onForce?: () => void;
    onRetry?: () => void;
    onRunNow?: () => void;
    onStartNow?: () => void;
  } => {
    const forceKind = queuedMessageForceKind(message);
    const heldElsewhere = queuedMessageHeldElsewhereReason(
      message.waitingReason,
      queuedHeldOn,
    );
    const forceQueuedMessage =
      queueActionsEnabled &&
      queueTarget &&
      heldElsewhere === undefined &&
      queuedMessageRetryBlock(message) === undefined &&
      !(message.forceLocked ?? message.editLocked)
        ? (): void =>
            runQueueAction(() =>
              client.command('chat.queue.force', {
                ...queueTarget,
                entryId: message.id,
              }),
            )
        : undefined;
    return {
      onSteer:
        queueActionsEnabled &&
        queueTarget &&
        thread?.steeringCapabilities?.steer &&
        message.canSteer === true &&
        message.retryBlockedReason === undefined &&
        !message.editLocked
          ? (): void =>
              runQueueAction(() =>
                client.command('chat.queue.steer', {
                  ...queueTarget,
                  entryId: message.id,
                }),
              )
          : undefined,
      onCancel: queueActionsEnabled
        ? (): void => {
            if (onCancelQueuedMessage?.(message.id)) return;
            if (!queueTarget) return;
            runQueueAction(() =>
              client.command('chat.queue.cancel', {
                ...queueTarget,
                entryId: message.id,
              }),
            );
          }
        : undefined,
      onEdit:
        queueActionsEnabled &&
        queueTarget &&
        !queueEditPending &&
        !queueEditSaving &&
        !editingQueueEntry &&
        !message.editLocked &&
        (!message.hasAttachments ||
          message.attachmentEditsPreservePayload === true)
          ? (): Promise<void> => beginQueueEdit(message.id)
          : undefined,
      onForce: forceKind === 'interrupt' ? forceQueuedMessage : undefined,
      onRetry: forceKind === 'retry' ? forceQueuedMessage : undefined,
      onRunNow: forceKind === 'run-now' ? forceQueuedMessage : undefined,
      onStartNow: forceKind === 'start-now' ? forceQueuedMessage : undefined,
    };
  };

  const canReorderQueue =
    queueActionsEnabled &&
    queueTarget !== undefined &&
    targetCapabilities.chatQueueSteerAndMove === true;
  const queueEditing =
    editingQueueEntry !== null ||
    waitingQueuedMessages.some((message) => message.editLocked === true);
  const visibleBubbleIds = !compactQueue
    ? waitingQueuedMessages
        .filter(
          (message) =>
            !(queueActionsEnabled && editingQueueEntry?.id === message.id),
        )
        .map((message) => message.id)
    : [];

  const renderQueuedEntry = (
    message: RemoteControlQueuedMessage,
  ): JSX.Element | null => {
    if (queueActionsEnabled && editingQueueEntry?.id === message.id) {
      return null;
    }
    const actions = queuedEntryActions(message);
    const bubbleIndex = visibleBubbleIds.indexOf(message.id);
    const bubbleMoves =
      canReorderQueue && !queueEditing && bubbleIndex !== -1
        ? queuedEntryMoves(
            visibleBubbleIds,
            bubbleIndex,
            pendingQueuedMessageIds
              ? (candidate): boolean => pendingQueuedMessageIds.has(candidate)
              : undefined,
          )
        : { moveUpBeforeId: undefined, moveDownBeforeId: undefined };
    const subagentReference = splitSubagentReference(message.text);
    const displayMessage = subagentReference.reference
      ? { ...message, text: subagentReference.body }
      : message;
    const attachment = subagentReference.reference ? (
      <SubagentReferenceChip title={subagentReference.reference.title} />
    ) : undefined;
    const moveBubbleEntry = (
      beforeEntryId: string | null | undefined,
    ): (() => void) | undefined => {
      if (beforeEntryId === undefined || !queueTarget) return undefined;
      return (): void => {
        runQueueAction(async () => {
          await client.command('chat.queue.move', {
            ...queueTarget,
            entryId: message.id,
            beforeEntryId,
          });
          onQueueReordered?.();
        });
      };
    };
    return (
      <QueuedMessageBubble
        key={message.id}
        message={displayMessage}
        attachment={attachment}
        steeringSupported={thread?.steeringCapabilities?.steer === true}
        onMoveUp={moveBubbleEntry(bubbleMoves.moveUpBeforeId)}
        onMoveDown={moveBubbleEntry(bubbleMoves.moveDownBeforeId)}
        onSteer={actions.onSteer}
        onCancel={actions.onCancel}
        onEdit={actions.onEdit}
        onForce={actions.onForce}
        onRetry={actions.onRetry}
        onRunNow={actions.onRunNow}
        onStartNow={actions.onStartNow}
        turnPhase={message.turnPhase}
        {...(queuedHeldOn ? { heldOn: queuedHeldOn } : {})}
      />
    );
  };

  const queueStall = queuedMessagesStall(waitingQueuedMessages);
  const queueStallActions =
    queueStall === undefined || editingQueueEntry?.id === queueStall.row.id
      ? undefined
      : queuedEntryActions(queueStall.row);
  const queueStallNotice =
    queueStall === undefined ? null : (
      <QueuedMessagesStallNotice
        stall={queueStall.stall}
        onStartNow={
          queueStallActions?.onForce ??
          queueStallActions?.onRetry ??
          queueStallActions?.onRunNow
        }
      />
    );

  const compactRows = compactQueue
    ? waitingQueuedMessages.filter(
        (message) => editingQueueEntry?.id !== message.id,
      )
    : [];
  const compactMoveUnavailableReason = (id: string): string | undefined => {
    if (pendingQueuedMessageIds?.has(id)) return QUEUED_MESSAGE_SENDING_TOOLTIP;
    if (queueEditing) return QUEUED_MESSAGE_EDITING_TOOLTIP;
    return undefined;
  };
  const compactQueueList =
    compactRows.length > 0 ? (
      <div
        className={
          renderComposer
            ? REPLAY_BLOCK_CLASS
            : `${REPLAY_BLOCK_CLASS} relative z-30 mx-auto -mb-3 w-full max-w-[var(--chat-reading-width)] chat-width-transition px-4 pt-2`
        }
      >
        {queueStallNotice === null || composerWorkDrawer ? null : (
          <div className="pb-2">{queueStallNotice}</div>
        )}
        <QueuedMessageStack
          surface={composerWorkDrawer ? 'drawer' : 'tray'}
          ids={compactRows.map((message) => message.id)}
          moveUnavailableReason={
            canReorderQueue ? compactMoveUnavailableReason : undefined
          }
          onMove={
            canReorderQueue && queueTarget
              ? async (id, beforeId): Promise<void> => {
                  await client.command('chat.queue.move', {
                    ...queueTarget,
                    entryId: id,
                    beforeEntryId: beforeId,
                  });
                  onQueueReordered?.();
                }
              : undefined
          }
          renderRow={(id, reorder) => {
            const message = compactRows.find((row) => row.id === id);
            if (!message) return null;
            const actions = queuedEntryActions(message);
            const heldElsewhere = queuedMessageHeldElsewhereReason(
              message.waitingReason,
              queuedHeldOn,
              composerWorkDrawer ? 'drawer' : 'tray',
            );
            const subagentReference = splitSubagentReference(message.text);
            return (
              <QueuedMessageRow
                surface={composerWorkDrawer ? 'drawer' : 'tray'}
                data-testid="queued-message-bubble"
                reorder={reorder}
                text={
                  subagentReference.reference
                    ? subagentReference.body
                    : message.text
                }
                watcherFired={message.watcherFired}
                label={
                  message.agentSent ? (
                    <AgentSentTitle
                      agentSent={message.agentSent}
                      receivingContext={
                        receivingContext ?? { kind: 'project', projectId: '' }
                      }
                      layout="inline"
                    />
                  ) : undefined
                }
                attachments={
                  message.hasAttachments === true
                    ? [{ key: 'attachments', kind: 'file', name: 'Attachment' }]
                    : undefined
                }
                editLockAdvisory={message.editLockAdvisory}
                status={
                  message.waitingReason ? (
                    <QueuedMessageReason
                      waitingReason={message.waitingReason}
                      {...(message.heldRemoteSenderLabel
                        ? { senderLabel: message.heldRemoteSenderLabel }
                        : {})}
                      {...(queuedHeldOn ? { heldOn: queuedHeldOn } : {})}
                      {...(message.steerRefusal
                        ? { steerRefusal: message.steerRefusal }
                        : {})}
                      layout="inline"
                    />
                  ) : undefined
                }
                forceKind={
                  heldElsewhere ? 'run-now' : queuedMessageForceKind(message)
                }
                interruptUnavailableReason={heldElsewhere}
                onEdit={actions.onEdit}
                onSteer={actions.onSteer}
                steerBlockedByCapabilityChange={
                  thread?.steeringCapabilities?.steer === true &&
                  message.steerBlockedByCapabilityChange === true
                }
                settingsHeld={message.restartHeldChanges}
                onInterrupt={
                  actions.onForce ??
                  actions.onRetry ??
                  actions.onRunNow ??
                  actions.onStartNow
                }
                sendBlockedReason={
                  queueActionsEnabled &&
                  !(message.forceLocked ?? message.editLocked)
                    ? queuedMessageRetryBlock(message)
                    : undefined
                }
                onDelete={actions.onCancel}
              />
            );
          }}
        />
      </div>
    ) : null;

  const heldKey = waitingQueuedMessages
    .filter((message) => message.retryBlockedReason === 'insufficient_credits')
    .map((message) => message.id)
    .join('|');
  const creditHeldOffered =
    !queuedCreditNoticeHandled &&
    heldKey !== '' &&
    heldKey !== dismissedHeldKey;
  const creditHeldSlot = useComposerNoticeSlot(
    creditHeldOffered ? 'credits-held' : null,
    { label: 'chat-panel-credits-held' },
  );
  const creditHeld = creditHeldOffered && creditHeldSlot === 'shown';
  const memoryHeldMessages = waitingQueuedMessages.filter(
    (message) => message.waitingReason === 'memory',
  );
  const memoryHoldSlot = useComposerNoticeSlot(
    memoryHeldMessages.length > 0 ? 'memory-hold' : null,
    { label: 'chat-panel-memory-hold' },
  );
  const oldestMemoryHeld = memoryHeldMessages[0];
  const memoryHold =
    oldestMemoryHeld !== undefined && memoryHoldSlot === 'shown'
      ? {
          count: memoryHeldMessages.length,
          onStartNow: queuedEntryActions(oldestMemoryHeld).onStartNow,
        }
      : undefined;
  const queuedList =
    creditHeld ||
    memoryHold !== undefined ||
    (!compactQueue && waitingQueuedMessages.length > 0) ||
    (queueTarget !== undefined &&
      queueActionsEnabled &&
      (thread?.inputDelivery?.length ?? 0) > 0) ||
    queueEditNotice !== '' ||
    unsavedQueueEdits.length > 0 ? (
      <div
        className={`${REPLAY_BLOCK_CLASS} flex flex-col gap-2 px-4 pb-2`}
        data-testid="queued-message-list"
      >
        {creditHeld && (
          <CreditsNotice
            condition="queued_held"
            heldUntilRetry={waitingQueuedMessages.some(
              (message) => message.heldUntilRetry === true,
            )}
            owner={QUEUED_CREDITS_OWNER}
            placement="composer"
            purchase={QUEUED_CREDITS_PURCHASE}
            onDismiss={(): void => setDismissedHeldKey(heldKey)}
          />
        )}
        {memoryHold && (
          <MemoryHoldNotice
            count={memoryHold.count}
            {...(memoryHold.onStartNow
              ? { onStartNow: memoryHold.onStartNow }
              : {})}
          />
        )}
        {queueTarget && queueActionsEnabled && (
          <InputDeliveryList
            onError={setQueueEditNotice}
            rows={thread?.inputDelivery ?? []}
            requireLocalEdit={requireLocalEdit}
            editTokens={targetCapabilities.chatDeliveryEditTokens === true}
            onFocusedRowRemoved={() => {
              messageField(composerContainer.current)?.focus();
            }}
            onAction={(row, action, text) =>
              client
                .command('chat.inputDelivery', {
                  ...queueTarget,
                  rowId: row.id,
                  rowRevision: row.revision,
                  action,
                  ...(text !== undefined ? { text } : {}),
                  ...(row.editToken !== undefined
                    ? { editToken: row.editToken }
                    : {}),
                })
                .catch(rethrowInputDeliveryRefusal)
            }
          />
        )}
        {queueEditNotice !== '' && (
          <MessageEditNotice
            message={queueEditNotice}
            onDismiss={() => setQueueEditNotice('')}
          />
        )}
        <UnsavedMessageEdits
          drafts={unsavedQueueEdits}
          onDismiss={(draft): void =>
            setUnsavedQueueEdits((drafts) =>
              drafts.filter((candidate) => candidate !== draft),
            )
          }
          onRestore={(draft): void => {
            if (requestChatComposerText({ chatId, text: draft.text }))
              setUnsavedQueueEdits((drafts) =>
                drafts.filter((candidate) => candidate !== draft),
              );
          }}
        />
        {compactQueue ? null : queueStallNotice}
        {(compactQueue ? [] : waitingQueuedMessages).map(renderQueuedEntry)}
      </div>
    ) : null;

  const queueEdit: QueuedMessageEditControls | null =
    queueActionsEnabled && editingQueueEntry && editingQueuedMessage
      ? {
          entryId: editingQueueEntry.id,
          initialText: editingQueueEntry.text,
          allowEmpty: editingQueuedMessage.hasAttachments === true,
          autoFocus: queueEditAutoFocus,
          label: editingQueuedMessage.agentSent ? (
            <AgentSentTitle
              agentSent={editingQueuedMessage.agentSent}
              receivingContext={
                receivingContext ?? { kind: 'project', projectId: '' }
              }
            />
          ) : undefined,
          onTextChange: (text): void =>
            setEditingQueueEntry({ id: editingQueueEntry.id, text }),
          onSave: saveEditingQueueEntry,
          onCancel: cancelEditingQueueEntry,
        }
      : null;
  const queueEditor =
    queueEdit === null ? (
      hostQueuedMessageEditor
    ) : (
      <QueuedMessageComposer
        key={`queued-edit:${queueEdit.entryId}`}
        edit={queueEdit}
      />
    );

  const showPlaceholder =
    !renderTranscript &&
    (forkContext == null || emptyState != null) &&
    messages.length === 0 &&
    deliveringMessages.length === 0 &&
    footerStatus == null &&
    unsavedQueueEdits.length === 0 &&
    (queuedList === null || emptyState != null);

  return (
    <ComposerTrayProvider enabled={renderComposer !== undefined}>
      <AgentSentReceivingContextProvider receivingContext={receivingContext}>
        <div
          ref={panelRoot}
          className="flex h-full flex-col outline-none"
          data-testid="chat-panel"
          data-chat-window
          {...find.surfaceProps}
        >
          {findScope !== undefined ? (
            <style>{find.highlightStyle}</style>
          ) : null}
          <ChatWaitingDelegationsContext.Provider value={waitingDelegations}>
            <div className="flex min-h-0 flex-1 flex-col">
              {renderTranscript ? (
                renderTranscript({
                  messages,
                  turnGroups,
                  status,
                  error,
                  renderLatestTurnAction,
                  footerStatus,
                  firstSendStartingEnabled,
                  worktreeSetup,
                  chatId,
                  queuedPromptCount,
                  queuedPromptIds,
                  queuedPromptMessageIds,
                  initialized,
                  deliveringMessages,
                })
              ) : showPlaceholder ? (
                <ChatTranscriptPlaceholder emptyState={emptyState} />
              ) : (
                <Suspense
                  fallback={
                    <div
                      className="h-full p-3"
                      data-testid="chat-transcript-loading"
                    >
                      {(queuedList !== null ||
                        footerStatus != null ||
                        deliveringMessages.length > 0) && (
                        <div className="mx-auto w-full max-w-[var(--chat-reading-width)] chat-width-transition">
                          {deliveringMessages.map((message) => (
                            <MessageEditSurface key={message.messageId}>
                              <p className="whitespace-pre-wrap">
                                {message.text}
                              </p>
                            </MessageEditSurface>
                          ))}
                          {queuedList}
                          {footerStatus}
                        </div>
                      )}
                    </div>
                  }
                >
                  <LazyChatTranscript
                    chatId={chatId}
                    messages={transcriptView.messages}
                    turnGroups={transcriptView.turnGroups}
                    liveRunKeys={liveRunKeys}
                    status={status}
                    error={error}
                    errorDetails={errorDetails}
                    appIcon={appIcon}
                    emptyState={emptyState}
                    forkContext={forkContext}
                    renderLatestTurnAction={renderLatestTurnAction}
                    footerSlot={
                      transcriptTail == null ? (
                        queuedList
                      ) : (
                        <>
                          {queuedList}
                          {transcriptTail}
                        </>
                      )
                    }
                    footerStatus={footerStatus}
                    firstSendStartingEnabled={firstSendStartingEnabled}
                    worktreeSetup={worktreeSetup}
                    foldSilentRuns={foldSilentRuns}
                    deliveringMessages={deliveringMessages}
                    queuedPromptCount={queuedPromptCount}
                    queuedPromptIds={queuedPromptIds}
                    queuedPromptMessageIds={queuedPromptMessageIds}
                    initialized={initialized}
                    onLoadOlder={onLoadOlder}
                    hasOlderMessages={
                      thread?.hasOlderMessages === true ||
                      thread?.historyIncomplete === true
                    }
                    olderPagesKey={olderPagesKey}
                  />
                </Suspense>
              )}
            </div>
          </ChatWaitingDelegationsContext.Provider>
          {(renderTranscript || showPlaceholder) && queuedList ? (
            <div className="mx-auto w-full max-w-[var(--chat-reading-width)] chat-width-transition">
              {queuedList}
            </div>
          ) : null}
          {compactQueueList && (!composerWorkDrawer || queueEditor != null) ? (
            <ComposerTray>
              {composerWorkDrawer ? (
                <div
                  className="max-h-[min(40vh,20rem)] overflow-y-auto"
                  data-testid="queued-edit-queue-scroll"
                >
                  {compactQueueList}
                </div>
              ) : (
                compactQueueList
              )}
            </ComposerTray>
          ) : null}
          {compactQueue &&
          queueStallNotice &&
          (composerWorkDrawer || compactRows.length === 0) ? (
            <ComposerTray>{queueStallNotice}</ComposerTray>
          ) : null}
          <div ref={composerContainer} className="contents">
            <QueuedEditComposerSlot editor={queueEditor}>
              {renderComposer ? (
                renderComposer({
                  queuedPanel:
                    composerWorkDrawer && queueEditor == null
                      ? compactQueueList
                      : undefined,
                  queuedCount: compactRows.length,
                  queuedWaitingForBackgroundWork: compactRows.some(
                    (message) => message.waitingReason === 'background_work',
                  ),
                  onSend: handleSend,
                  onStop,
                  isStreaming: status === 'streaming',
                  runningTurnSendMode,
                  planMode,
                  onTogglePlanMode: () => setPlanMode(chatId, !planMode),
                  thinkingLevel,
                  onCycleThinking: (supportedLevels) =>
                    cycleThinkingLevel(chatId, providerType, supportedLevels),
                })
              ) : (
                <ChatComposer
                  key={chatId}
                  typeToFocus
                  onSend={handleSend}
                  onStop={onStop}
                  isStreaming={status === 'streaming'}
                  placeholder={
                    status === 'streaming'
                      ? runningTurnPlaceholder(runningTurnSendMode)
                      : undefined
                  }
                  planMode={planMode}
                  onTogglePlanMode={() => setPlanMode(chatId, !planMode)}
                  draftKey={chatId}
                  insertChatId={chatId}
                  planAvailable={onSend !== undefined && genuinePlanAvailable}
                  onEnablePlanMode={() => {
                    setPlanMode(chatId, true);
                    return true;
                  }}
                  thinkingLevel={thinkingLevel}
                  onCycleThinking={() =>
                    cycleThinkingLevel(chatId, providerType)
                  }
                  providerType={providerType}
                />
              )}
            </QueuedEditComposerSlot>
          </div>
        </div>
      </AgentSentReceivingContextProvider>
    </ComposerTrayProvider>
  );
}
