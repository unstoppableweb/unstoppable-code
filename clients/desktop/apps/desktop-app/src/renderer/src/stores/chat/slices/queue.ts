import {
  InputDeliveryRefusal,
  MESSAGE_NO_LONGER_EDITABLE_NOTICE,
} from '@canopy/ui-shared/components';
import { isCreditHeldPressRefusal } from '@canopy/desktop-shared/lib/ai-credits-funding';
import { toAppError } from '@canopy/protocol/app-errors';
import { extractIpcErrorMessage } from '@canopy/protocol/app-errors/ipc-rejection';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';
import { resolveIpcAppError } from '@/lib/ipc-app-error';
import {
  resolveSendIdentity,
  useWorkspaceContextStore,
} from '../../workspaceContextStore';
import { queuedDraftOptions, settleSentDraft } from '../local-refusal';
import { localSendOwner, ownsLocalSend } from '../local-send-owner';
import { getWorktreeChatContext } from '../context';
import { activeChatSelection } from '../active-chat-selection';
import { getChatToastAttribution } from '../notifications';
import { useGitHubStore } from '../../githubStore';
import { addToast } from '../../toastStore';
import { isWebCoreScope } from '@/lib/chat-authority';
import { pressBilling, shownBillingSource } from '@/lib/pressedBilling';
import {
  isUnconfirmedQueueWrite,
  pendingQueueRead,
  queueCommandNotice,
  queueShownNotice,
} from '../web-core/queue-unconfirmed';
import { blockedPersistenceKeys } from '../persistence';
import {
  isTerminalBackedInterfaceMode,
  type AttachmentMeta,
  type ChatQueueEditRequest,
  type FileReference,
} from '@canopy/desktop-shared/types';
import { useClaudeTerminalStore } from '@/stores/claudeTerminalStore';
import {
  attachmentMetasFromPaths,
  queuedSendAttachments,
} from '../attachments';
import { claudeTerminalInterrupt } from '../claudeTerminalPrompt';
import {
  forgetTerminalPromptPress,
  keepDequeuedTerminalPrompt,
  sendTerminalPromptNow,
} from '../kept-terminal-prompts';
import { cancelProvisionalFirstSendQueue } from '../provisional-first-send';
import { type ChatTab, type QueuedChatMessage } from '../types';
import {
  clearWorktreeHydrationState,
  removeWorktreeRuntimeState,
  scheduleIdleChatUnload,
} from '../hydration';
import type { StateCreator } from 'zustand';
import type {
  ChatState,
  ChatQueueSlice,
  QueuedMessageEditFailure,
  UnsavedQueuedEdit,
} from '../state';
import {
  chatBackendFor,
  ignoreUnavailable,
  localChatBackend,
  reportUnlessUnavailable,
} from '../backend';
import {
  dispatchPairedQueueAction,
  onPairedOneWindowOff,
} from '../paired-computer';
import { tryChatStoreApi } from '../store-ref';
import { mintFenceTokenFor } from '../paired-computer/dispatch-fence';
import type { PairedQueueAction } from '../paired-computer/paired-computer-chat-backend';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { CHAT_STEER_FAILED_TITLE } from '../revisioned-copy';

const pendingEditLocks = new Map<string, symbol>();

function editLockKey(key: string, chatId: string, entryId: string): string {
  return JSON.stringify([key, chatId, entryId]);
}

export function queuedMessageEditFailureKey(
  message: QueuedChatMessage,
): string | undefined {
  return (
    message.hostQueueEntryId ??
    message.dispatchOptions?.acceptedInputId ??
    message.dispatchOptions?.userMessageId
  );
}

const ownsQueuedEdit = (
  edit: Pick<UnsavedQueuedEdit, 'localAccountEpoch' | 'editedAsEpoch'>,
): boolean => ownsLocalSend(edit.localAccountEpoch ?? edit.editedAsEpoch);

export function unsavedQueuedEditShown(
  state: Pick<ChatState, 'worktreeChats'>,
  edit: UnsavedQueuedEdit,
): boolean {
  if (edit.localAccountEpoch === undefined && !ownsQueuedEdit(edit))
    return false;
  return !(
    edit.resumable &&
    state.worktreeChats[edit.worktreeKey]?.tabs
      .find((tab) => tab.id === edit.chatId)
      ?.queuedMessages.some(
        (row) => queuedMessageEditFailureKey(row) === edit.id,
      )
  );
}

export function queuedEditStart(
  state: Pick<ChatState, 'unsavedQueuedEdits'>,
  openedIn: { worktreeKey: string; chatId: string } | undefined,
  message: QueuedChatMessage,
): {
  resumed: UnsavedQueuedEdit | undefined;
  text: string;
  fileReferences: FileReference[];
  attachments: AttachmentMeta[];
} {
  const resumed = state.unsavedQueuedEdits.find(
    (edit) =>
      edit.resumable &&
      ownsQueuedEdit(edit) &&
      edit.worktreeKey === openedIn?.worktreeKey &&
      edit.chatId === openedIn.chatId &&
      edit.id === queuedMessageEditFailureKey(message) &&
      (!isPairedScopeKey(edit.worktreeKey) ||
        editorFences
          .get(JSON.stringify([edit.worktreeKey, edit.chatId]))
          ?.isCurrent() === true),
  );
  return {
    resumed,
    text: resumed?.text ?? message.text,
    fileReferences: resumed?.fileReferences ?? message.fileReferences ?? [],
    attachments:
      resumed?.attachments ??
      attachmentMetasFromPaths(
        message.attachmentPaths,
        message.attachmentPromptContexts,
      ) ??
      [],
  };
}

type ChatSet = Parameters<StateCreator<ChatState, [], [], ChatQueueSlice>>[0];

export function findQueuedEditScope(
  state: Pick<ChatState, 'worktreeChats'>,
  message: QueuedChatMessage,
): QueuedEditScope | undefined {
  const id = queuedMessageEditFailureKey(message);
  if (id === undefined) return undefined;
  for (const [worktreeKey, chats] of Object.entries(state.worktreeChats)) {
    const tab = chats?.tabs.find(
      (candidate) =>
        candidate.editingQueuedMessageIndex !== undefined &&
        candidate.queuedMessages.some(
          (row) => queuedMessageEditFailureKey(row) === id,
        ),
    );
    if (tab)
      return {
        worktreeKey,
        chatId: tab.id,
        localAccountEpoch:
          queuedEditOwner(message) ??
          localSendOwner(worktreeKey.split('/')[0] ?? ''),
        editedAsEpoch: useWorkspaceContextStore.getState().accountEpoch,
      };
  }
  return undefined;
}

function sameUnsavedQueuedEdit(
  a: Omit<UnsavedQueuedEdit, 'text'>,
  b: Omit<UnsavedQueuedEdit, 'text'>,
): boolean {
  return (
    a.worktreeKey === b.worktreeKey && a.chatId === b.chatId && a.id === b.id
  );
}

function queuedEditOwner(
  message: QueuedChatMessage | undefined,
): number | undefined {
  return message?.hostQueueEntryId === undefined
    ? message?.dispatchOptions?.localAccountEpoch
    : undefined;
}

interface QueuedEditScope {
  localAccountEpoch?: number;
  editedAsEpoch?: number;
  worktreeKey: string;
  chatId: string;
}

function setQueuedEditFailure(
  set: ChatSet,
  scope: QueuedEditScope,
  row: QueuedChatMessage | undefined,
  failure: InlineFailure | null,
): void {
  set((state) => {
    const current = state.queuedMessageEditFailures;
    const next: Record<string, QueuedMessageEditFailure> = {};
    let removed = false;
    for (const [entryKey, existing] of Object.entries(current)) {
      if (
        existing.worktreeKey === scope.worktreeKey &&
        existing.chatId === scope.chatId
      )
        removed = true;
      else next[entryKey] = existing;
    }
    const entryKey = row ? queuedMessageEditFailureKey(row) : undefined;
    if (!row || !entryKey || !failure)
      return removed ? { queuedMessageEditFailures: next } : state;
    next[entryKey] = { ...failure, ...scope, text: row.text };
    return { queuedMessageEditFailures: next };
  });
}

function findQueuedRow(
  state: ChatState,
  scope: QueuedEditScope,
  entryId: string,
): QueuedChatMessage | undefined {
  return state.worktreeChats[scope.worktreeKey]?.tabs
    .find((tab) => tab.id === scope.chatId)
    ?.queuedMessages.find((row) => row.hostQueueEntryId === entryId);
}

function chatStillShown(
  state: Pick<ChatState, 'worktreeChats'>,
  key: string,
  chatId: string,
): boolean {
  return (
    state.worktreeChats[key]?.tabs.some((tab) => tab.id === chatId) === true
  );
}

function noticeUnconfirmedQueueCommand(
  sel: { readonly projectId: string; readonly worktreeId: string },
  chatId: string,
  error: unknown,
  command: 'cancel' | 'force' | 'edit',
  shown: () => boolean,
): boolean {
  if (!isWebCoreScope(sel.projectId)) return false;
  const notice = queueCommandNotice(error, command);
  if (notice === null) return false;
  if (!shown()) return true;
  const toast = (message: string): void => {
    const { meta, onClick } = getChatToastAttribution({
      projectId: sel.projectId,
      worktreeId: sel.worktreeId,
      chatId,
    });
    useGitHubStore.getState().addToast(message, 'info', onClick, meta);
  };
  toast(notice);
  void pendingQueueRead(error)?.then(() => {
    if (shown()) toast(queueShownNotice(error, command));
  });
  return true;
}

function settleQueueCommandFailure(
  sel: { readonly projectId: string; readonly worktreeId: string },
  chatId: string,
  command: 'cancel' | 'force',
  shown: () => boolean,
): (error: unknown) => void {
  return (error) => {
    if (!noticeUnconfirmedQueueCommand(sel, chatId, error, command, shown))
      reportUnlessUnavailable(error);
  };
}

const HOST_RUN_NOW_BUSY_REASON =
  'The queued message is currently being dispatched';
const PAIRED_RUN_NOW_EDITING =
  "Couldn't run this message. It's being edited on that computer.";
function pairedRowEditLocked(
  sel: { readonly projectId: string; readonly worktreeId: string },
  chatId: string,
  entryId: string,
): boolean {
  const state = tryChatStoreApi()?.getState();
  const tab =
    state && getWorktreeChatContext(state, { ...sel, chatId })?.activeTab;
  return (
    tab?.queuedMessages.some(
      (row) => row.hostQueueEntryId === entryId && row.editLocked === true,
    ) === true
  );
}

export async function runPairedQueueAction(
  sel: { readonly projectId: string; readonly worktreeId: string },
  chatId: string,
  action: PairedQueueAction,
  rejectRefusal = false,
  rejectUnconfirmed = false,
  onUnconfirmed?: () => void,
): Promise<void> {
  const fence = mintFenceTokenFor(sel.projectId);
  try {
    if (fence === undefined)
      throw new Error('The paired computer is unavailable.');
    await dispatchPairedQueueAction(fence, { ...sel, chatId, action });
  } catch (error) {
    const timeouts = await import('../paired-call-timeout');
    if (fence !== undefined && timeouts.isPairedCallTimeout(error)) {
      onUnconfirmed?.();
      await timeouts.showUnconfirmedPairedChange(fence, { ...sel, chatId });
      if (rejectUnconfirmed) {
        const message =
          "That computer didn't confirm the change. Review the message's status.";
        throw action.kind === 'delivery'
          ? new InputDeliveryRefusal(message, 'unconfirmed')
          : new Error(message);
      }
      return;
    }
    if (
      rejectRefusal &&
      action.kind === 'delivery' &&
      error instanceof Error &&
      resolveIpcAppError(error)?.code === 'external.message_changed'
    )
      throw new InputDeliveryRefusal(extractIpcErrorMessage(error), 'stale');
    if (rejectRefusal) throw error;
    if (fence === undefined || (await timeouts.pairedNoticeFenceHolds(fence))) {
      const { meta, onClick } = getChatToastAttribution({ ...sel, chatId });
      useGitHubStore
        .getState()
        .addToast(
          action.kind === 'force' &&
            extractIpcErrorMessage(error) === HOST_RUN_NOW_BUSY_REASON &&
            pairedRowEditLocked(sel, chatId, action.entryId)
            ? PAIRED_RUN_NOW_EDITING
            : extractIpcErrorMessage(error),
          'info',
          onClick,
          meta,
        );
    }
  }
}

const pairedEditHolds = new Map<
  string,
  { readonly acquisitionId: string; revision?: number }
>();
const editorFences = new Map<string, ReturnType<typeof mintFenceTokenFor>>();
const pairedEditGenerations = new Map<string, number>();
const isPairedScopeKey = (scopeKey: string): boolean =>
  isPairedComputerId(scopeKey.split('/')[0] ?? '');
onPairedOneWindowOff(() => {
  for (const map of [pairedEditHolds, pendingEditLocks, pairedEditGenerations])
    for (const key of [...map.keys()]) {
      const scope: unknown = JSON.parse(key);
      if (
        Array.isArray(scope) &&
        typeof scope[0] === 'string' &&
        isPairedScopeKey(scope[0])
      )
        map.delete(key);
    }
  tryChatStoreApi()?.setState((state) => ({
    unsavedQueuedEdits: state.unsavedQueuedEdits.filter(
      (edit) => !edit.resumable || !isPairedScopeKey(edit.worktreeKey),
    ),
    worktreeChats: Object.fromEntries(
      Object.entries(state.worktreeChats).map(([key, chats]) => [
        key,
        isPairedScopeKey(key)
          ? { ...chats, tabs: chats.tabs.map(withoutEditor) }
          : chats,
      ]),
    ),
  }));
});
function withoutEditor(tab: ChatTab): ChatTab {
  const next = { ...tab };
  delete next.editingQueuedMessageIndex;
  return next;
}
const pairedEditKey = (
  sel: { readonly projectId: string; readonly worktreeId: string },
  chatId: string,
  entryId: string,
): string => JSON.stringify([sel.projectId, sel.worktreeId, chatId, entryId]);

function setQueuedEditHold(
  sel: { readonly projectId: string; readonly worktreeId: string },
  chatId: string,
  entryId: string,
  locked: boolean,
  acquisition?: string,
): Promise<string | void> {
  const key = pairedEditKey(sel, chatId, entryId);
  if (isPairedComputerId(sel.projectId) && locked) {
    const fence = mintFenceTokenFor(sel.projectId);
    if (fence === undefined)
      return Promise.reject(new Error('The paired computer is unavailable.'));
    const acquisitionId = globalThis.crypto.randomUUID();
    pairedEditHolds.set(key, { acquisitionId });
    pairedEditGenerations.set(key, (pairedEditGenerations.get(key) ?? 0) + 1);
    const action = { kind: 'hold', entryId, acquisitionId } as const;
    return dispatchPairedQueueAction(fence, {
      ...sel,
      chatId,
      action: { ...action, locked: true },
    }).then(
      () => acquisitionId,
      async (error: unknown) => {
        const timeouts = await import('../paired-call-timeout');
        if (timeouts.isPairedCallTimeout(error))
          void runPairedQueueAction(
            sel,
            chatId,
            { ...action, locked: false },
            true,
          ).catch(reportUnlessUnavailable);
        throw error;
      },
    );
  }
  if (isPairedComputerId(sel.projectId)) {
    const acquisitionId =
      acquisition ?? pairedEditHolds.get(key)?.acquisitionId;
    if (pairedEditHolds.get(key)?.acquisitionId === acquisitionId)
      pairedEditHolds.delete(key);
    return runPairedQueueAction(
      sel,
      chatId,
      { kind: 'hold', entryId, locked: false, acquisitionId },
      true,
    );
  }
  return chatBackendFor(sel).chat.setQueuedMessageEditLock({
    projectId: sel.projectId,
    worktreeId: sel.worktreeId,
    chatId,
    entryId,
    locked,
  });
}

function changedFiles(
  row: QueuedChatMessage,
  attachments: AttachmentMeta[] | undefined,
): boolean {
  const prior =
    attachmentMetasFromPaths(
      row.attachmentPaths,
      row.attachmentPromptContexts,
    ) ?? [];
  return (
    (attachments ?? []).length !== prior.length ||
    (attachments ?? []).some(
      (file, i) =>
        file.absolutePath !== prior[i]?.absolutePath ||
        file.promptKind !== prior[i]?.promptKind,
    )
  );
}

function changedEdit(
  row: QueuedChatMessage,
  text: string,
  references: FileReference[] | undefined,
  attachments: AttachmentMeta[] | undefined,
): boolean {
  return (
    text !== row.text ||
    JSON.stringify(references ?? []) !==
      JSON.stringify(row.fileReferences ?? []) ||
    changedFiles(row, attachments)
  );
}

function localEditUnconfirmed(error: unknown): boolean {
  const code = toAppError(resolveClientAppError(error))?.code;
  return code !== 'external.state_changed' && code !== 'input.not_accepted';
}

async function saveHostEdit(
  req: ChatQueueEditRequest,
  owner: number | undefined,
): Promise<void> {
  const chat = chatBackendFor(req).chat;
  if (owner === undefined) return chat.editQueuedMessage(req);
  const composerOwner =
    useWorkspaceContextStore.getState().identityGeneration ??
    (await resolveSendIdentity(owner));
  if (!ownsLocalSend(owner) || composerOwner === null)
    throw new Error('The sending account changed.');
  return chat.editQueuedMessage({ ...req, composerOwner });
}

function queuedEdits(
  sel: { readonly projectId: string; readonly worktreeId: string },
  revision: number | undefined,
  keepUnconfirmed: () => void,
  owner: number | undefined,
  acquisition?: string,
): { editQueuedMessage: (req: ChatQueueEditRequest) => Promise<unknown> } {
  if (!isPairedComputerId(sel.projectId))
    return {
      editQueuedMessage: (req) => saveHostEdit(req, owner),
    };
  return {
    editQueuedMessage: (req) =>
      revision === undefined
        ? Promise.reject(
            new Error('The queued message changed. Refresh and try again.'),
          )
        : [req.attachmentPaths, req.attachmentPromptContexts].some(
              (list) => (list?.length ?? 0) > 0,
            )
          ? Promise.reject(
              new Error(
                "Attachments can't be added to a message on another computer.",
              ),
            )
          : runPairedQueueAction(
              sel,
              req.chatId,
              { kind: 'edit', entryId: req.entryId, text: req.text, revision },
              true,
              false,
              () => {
                keepUnconfirmed();
                void setQueuedEditHold(
                  sel,
                  req.chatId,
                  req.entryId,
                  false,
                  acquisition,
                ).catch(reportUnlessUnavailable);
              },
            ),
  };
}

function settleForceFailure(
  sel: { readonly projectId: string; readonly worktreeId: string },
  chatId: string,
  releasing: boolean,
  shown: () => boolean,
): (error: unknown) => void {
  const settle = settleQueueCommandFailure(sel, chatId, 'force', shown);
  return (error) => {
    const reason = extractIpcErrorMessage(error);
    const noCredits = isCreditHeldPressRefusal(reason);
    if (!noCredits) settle(error);
    if ((!releasing && !noCredits) || !shown()) return;
    const { meta, onClick } = getChatToastAttribution({ ...sel, chatId });
    useGitHubStore.getState().addToast(reason, 'info', onClick, meta);
  };
}

export const createQueueSlice: StateCreator<
  ChatState,
  [],
  [],
  ChatQueueSlice
> = (set, get, api) => ({
  queuedMessageEditFailures: {},
  unsavedQueuedEdits: [],

  keepUnsavedQueuedEdit: (edit): void => {
    if (
      typeof edit?.id !== 'string' ||
      typeof edit.text !== 'string' ||
      !ownsQueuedEdit(edit)
    )
      return;
    set((state) => ({
      unsavedQueuedEdits: [
        ...state.unsavedQueuedEdits.filter(
          (kept) => !sameUnsavedQueuedEdit(kept, edit),
        ),
        edit,
      ],
    }));
  },

  keepQueuedEditIfRowLeft: (
    openedIn,
    message,
    text,
    fileReferences,
    attachments,
  ): void => {
    if (!ownsLocalSend(openedIn.localAccountEpoch ?? queuedEditOwner(message)))
      return;
    const fence = editorFences.get(
      JSON.stringify([openedIn.worktreeKey, openedIn.chatId]),
    );
    if (fence !== undefined && !fence.isCurrent()) return;
    const id = queuedMessageEditFailureKey(message);
    const localAccountEpoch =
      openedIn.localAccountEpoch ?? queuedEditOwner(message);
    if (
      id === undefined ||
      (localAccountEpoch === undefined
        ? text.trim() === message.text.trim() &&
          !changedFiles(message, attachments)
        : !changedEdit(message, text, fileReferences, attachments))
    )
      return;
    const stillQueued = get()
      .worktreeChats[openedIn.worktreeKey]?.tabs.find(
        (tab) => tab.id === openedIn.chatId,
      )
      ?.queuedMessages.some((row) => queuedMessageEditFailureKey(row) === id);
    get().keepUnsavedQueuedEdit({
      ...openedIn,
      localAccountEpoch,
      id,
      text,
      attachments,
      ...(stillQueued || localAccountEpoch !== undefined
        ? { fileReferences }
        : {}),
      ...(stillQueued ? { resumable: true as const } : {}),
    });
  },

  dismissUnsavedQueuedEdit: (edit): void => {
    set((state) => {
      const kept = state.unsavedQueuedEdits.filter(
        (candidate) => !sameUnsavedQueuedEdit(candidate, edit),
      );
      return kept.length === state.unsavedQueuedEdits.length
        ? state
        : { unsavedQueuedEdits: kept };
    });
  },

  dismissQueuedMessageEditFailure: (entryKey): void => {
    if (get().queuedMessageEditFailures[entryKey] === undefined) return;
    set((state) => {
      const next = { ...state.queuedMessageEditFailures };
      delete next[entryKey];
      return { queuedMessageEditFailures: next };
    });
  },

  steerQueuedMessage: (scope, chatId, entryId): void => {
    if (isPairedComputerId(scope.projectId)) {
      void runPairedQueueAction(scope, chatId, { kind: 'steer', entryId });
      return;
    }
    void get().dispatchChatCommand(
      scope,
      { type: 'chat.steer_queued_message', chatId, queuedMessageId: entryId },
      { failureNotice: { title: CHAT_STEER_FAILED_TITLE, scope: 'chat' } },
    );
  },

  clearQueuedMessage: (requestedIndex, target, expected): void => {
    const context = getWorktreeChatContext(get(), target);
    if (!context) return;
    const { selection: sel, key, chatId, activeTab } = context;
    const id = expected && queuedMessageEditFailureKey(expected);
    const index = expected
      ? (activeTab?.queuedMessages.findIndex(
          (row) =>
            row === expected ||
            (id !== undefined &&
              queuedMessageEditFailureKey(row) === id &&
              row.hostQueueEntryId === expected.hostQueueEntryId),
        ) ?? -1)
      : requestedIndex;
    if (index < 0) return;
    const targetMessage = activeTab?.queuedMessages[index];
    const queuedHookQueueId = targetMessage?.queuedHookQueueId;
    const isHookPlaceholder = queuedHookQueueId !== undefined;

    if (isHookPlaceholder) {
      void localChatBackend()
        .chat.cancelQueuedHookChat({
          queueId: queuedHookQueueId,
        })
        .then(
          ({ cancelled }) => {
            if (!cancelled) {
              return;
            }

            get().handleHookQueueRemoved({
              projectId: sel.projectId,
              worktreeId: sel.worktreeId,
              chatId,
              queueId: queuedHookQueueId,
            });
          },
          () => {},
        );
      return;
    }

    if (targetMessage?.hostQueueEntryId && isPairedComputerId(sel.projectId)) {
      void runPairedQueueAction(sel, chatId, {
        kind: 'cancel',
        entryId: targetMessage.hostQueueEntryId,
      });
      return;
    }

    if (targetMessage?.hostQueueEntryId) {
      void chatBackendFor(sel)
        .chat.cancelQueuedMessage({
          projectId: sel.projectId,
          worktreeId: sel.worktreeId,
          chatId,
          entryId: targetMessage.hostQueueEntryId,
        })
        .catch(
          settleQueueCommandFailure(sel, chatId, 'cancel', () =>
            chatStillShown(get(), key, chatId),
          ),
        );
      return;
    }

    const acceptedInputId = targetMessage?.dispatchOptions?.acceptedInputId;
    const removeLocal = (): void => {
      set((state) => {
        const currentWc = state.worktreeChats[key];
        if (!currentWc) return state;

        const updatedTabs = currentWc.tabs.map((t) =>
          t.id === chatId
            ? {
                ...cancelProvisionalFirstSendQueue(
                  t,
                  targetMessage?.dispatchOptions?.userMessageId,
                ),
                queuedMessages: t.queuedMessages.filter((message, i) =>
                  acceptedInputId
                    ? message.dispatchOptions?.acceptedInputId !==
                      acceptedInputId
                    : i !== index,
                ),
              }
            : t,
        );
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: { ...currentWc, tabs: updatedTabs },
          },
        };
      });
    };
    if (!acceptedInputId) {
      removeLocal();
      const draftId = targetMessage?.dispatchOptions?.userMessageId;
      if (draftId) settleSentDraft(draftId);
      return;
    }
    void chatBackendFor(sel)
      .chat.cancelQueuedMessage({
        projectId: sel.projectId,
        worktreeId: sel.worktreeId,
        chatId,
        entryId: acceptedInputId,
      })
      .then(removeLocal, () => undefined);
  },

  forceQueuedMessage: (index, target, options): void => {
    const context = getWorktreeChatContext(get(), target);
    if (!context) return;
    const { selection: sel, key, chatId, activeTab } = context;
    const targetMessage = activeTab?.queuedMessages[index];
    if (!activeTab || !targetMessage) return;

    const { queuedHookQueueId } = targetMessage;
    if (queuedHookQueueId) {
      if (targetMessage.forceLocked) return;
      void localChatBackend()
        .chat.forceQueuedHookChat({ queueId: queuedHookQueueId })
        .then(({ forced }) => {
          if (forced || !options?.releaseHold) return;
          const stillWaiting = getWorktreeChatContext(get(), {
            ...sel,
            chatId,
          })?.activeTab?.queuedMessages.some(
            (row) => row.queuedHookQueueId === queuedHookQueueId,
          );
          if (!stillWaiting) return;
          const { meta, onClick } = getChatToastAttribution({ ...sel, chatId });
          addToast(
            "This chat couldn't start yet. Try again in a moment.",
            'info',
            onClick,
            meta,
          );
        })
        .catch((error: unknown) => {
          reportClientAppError(error);
        });
      return;
    }

    if (isPairedComputerId(sel.projectId)) {
      if (targetMessage.hostQueueEntryId)
        void runPairedQueueAction(sel, chatId, {
          kind: 'force',
          entryId: targetMessage.hostQueueEntryId,
          ...(targetMessage.hostQueueRevision === undefined
            ? {}
            : { revision: targetMessage.hostQueueRevision }),
        });
      return;
    }

    if (targetMessage.hostQueueEntryId) {
      const releasing =
        options?.releaseHold === true &&
        targetMessage.waitingReason === 'remote_held';
      void chatBackendFor(sel)
        .chat.forceQueuedMessage({
          projectId: sel.projectId,
          worktreeId: sel.worktreeId,
          chatId,
          entryId: targetMessage.hostQueueEntryId,
          ...(releasing
            ? {
                releaseHold: true,
                ...(targetMessage.hostQueueRevision !== undefined
                  ? { entryRevision: targetMessage.hostQueueRevision }
                  : {}),
              }
            : {}),
        })
        .catch(
          settleForceFailure(sel, chatId, releasing, () =>
            chatStillShown(get(), key, chatId),
          ),
        );
      return;
    }

    const promoteTarget = (queued: QueuedChatMessage[]): QueuedChatMessage[] =>
      queued[index] === targetMessage
        ? [targetMessage, ...queued.filter((_, i) => i !== index)]
        : queued;

    if (activeTab.status === 'streaming') {
      if (isTerminalBackedInterfaceMode(activeTab.interfaceMode)) {
        const runtime = useClaudeTerminalStore
          .getState()
          .getStateForChat(sel.projectId, sel.worktreeId, chatId);
        if (runtime?.terminalId) {
          set((state) => {
            const currentWc = state.worktreeChats[key];
            if (!currentWc) return state;

            const updatedTabs = currentWc.tabs.map((tab) =>
              tab.id === chatId
                ? {
                    ...tab,
                    queuedMessages: promoteTarget(tab.queuedMessages),
                    forceQueuedMessageCancelPending: true,
                  }
                : tab,
            );
            return {
              worktreeChats: {
                ...state.worktreeChats,
                [key]: { ...currentWc, tabs: updatedTabs },
              },
            };
          });
          void window.api.terminal
            .write(
              claudeTerminalInterrupt(
                runtime.terminalId,
                options?.releaseHold &&
                  targetMessage.dispatchOptions?.acceptedInputId,
              ),
            )
            .catch((error: unknown) => {
              reportClientAppError(error);
              set((state) => {
                const currentWc = state.worktreeChats[key];
                if (!currentWc) return state;
                const updatedTabs = currentWc.tabs.map((tab) =>
                  tab.id === chatId
                    ? {
                        ...tab,
                        forceQueuedMessageCancelPending: undefined,
                      }
                    : tab,
                );
                return {
                  worktreeChats: {
                    ...state.worktreeChats,
                    [key]: { ...currentWc, tabs: updatedTabs },
                  },
                };
              });
            });
          return;
        }
      }

      set((state) => {
        const currentWc = state.worktreeChats[key];
        if (!currentWc) return state;

        const updatedTabs = currentWc.tabs.map((tab) =>
          tab.id === chatId
            ? {
                ...tab,
                queuedMessages: promoteTarget(tab.queuedMessages),
                forceQueuedMessageCancelPending: true,
              }
            : tab,
        );
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: { ...currentWc, tabs: updatedTabs },
          },
        };
      });
      void get().cancelSession({
        projectId: sel.projectId,
        worktreeId: sel.worktreeId,
        chatId,
      });
      return;
    }

    if (options?.releaseHold) sendTerminalPromptNow(targetMessage);
    const { pendingAttachments, options: attachmentOptions } =
      queuedSendAttachments(activeTab.pendingAttachments, targetMessage);
    set((state) => {
      const currentWc = state.worktreeChats[key];
      if (!currentWc) return state;
      const updatedTabs = currentWc.tabs.map((tab) =>
        tab.id === chatId
          ? {
              ...tab,
              queuedMessages: tab.queuedMessages.filter(
                (message) => message !== targetMessage,
              ),
              pendingAttachments,
            }
          : tab,
      );
      return {
        worktreeChats: {
          ...state.worktreeChats,
          [key]: { ...currentWc, tabs: updatedTabs },
        },
      };
    });
    const sent = get().sendMessage(
      targetMessage.text,
      targetMessage.fileReferences,
      {
        projectId: sel.projectId,
        worktreeId: sel.worktreeId,
        chatId,
      },
      targetMessage.inputMode,
      keepDequeuedTerminalPrompt(
        { ...sel, chatId },
        targetMessage,
        attachmentOptions
          ? {
              ...queuedDraftOptions(targetMessage.dispatchOptions),
              ...attachmentOptions,
            }
          : queuedDraftOptions(targetMessage.dispatchOptions),
      ),
    );
    void sent.finally(() => forgetTerminalPromptPress(targetMessage));
  },

  setEditingQueuedMessage: async (
    requestedIndex,
    target,
    expected,
  ): Promise<void> => {
    const context = getWorktreeChatContext(get(), target);
    if (!context) return;
    const { selection: sel, key, chatId, activeTab } = context;
    const attemptKey = editLockKey(key, chatId, '');
    const scope: QueuedEditScope = { worktreeKey: key, chatId };
    const showUnavailable = (row: QueuedChatMessage | undefined): void => {
      setQueuedEditFailure(set, scope, row, {
        error: MESSAGE_NO_LONGER_EDITABLE_NOTICE,
      });
    };
    const updateEditing = (
      index: number | null,
      focusAllowed = true,
      pendingId?: string,
    ): void => {
      set((state) => {
        const wc = state.worktreeChats[key];
        if (!wc) return state;
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: {
              ...wc,
              tabs: wc.tabs.map((tab) => {
                if (tab.id !== chatId) return tab;
                const next = { ...tab };
                if (pendingId) next.pendingQueuedMessageEditId = pendingId;
                else delete next.pendingQueuedMessageEditId;
                if (index === null) {
                  delete next.editingQueuedMessageIndex;
                  delete next.editingQueuedMessageFocusAllowed;
                } else {
                  next.editingQueuedMessageIndex = index;
                  next.editingQueuedMessageFocusAllowed = focusAllowed;
                }
                return next;
              }),
            },
          },
        };
      });
    };
    if (requestedIndex === null) {
      pendingEditLocks.delete(attemptKey);
      const previousIndex = activeTab?.editingQueuedMessageIndex;
      const previousEntryId =
        previousIndex === undefined
          ? undefined
          : activeTab?.queuedMessages[previousIndex]?.hostQueueEntryId;
      updateEditing(null);
      if (previousEntryId) {
        await setQueuedEditHold(sel, chatId, previousEntryId, false).catch(
          ignoreUnavailable,
        );
      } else if (
        activeTab?.status === 'idle' &&
        activeTab.queuedMessages.length > 0 &&
        activeTab.queuedMessages[0]?.queuedHookQueueId === undefined
      ) {
        get().forceQueuedMessage(0, { ...sel, chatId });
      }
      return;
    }
    if (pendingEditLocks.has(attemptKey)) return;
    const queued = activeTab?.queuedMessages ?? [];
    const index = expected
      ? queued.findIndex(
          (candidate) =>
            candidate === expected ||
            (expected.hostQueueEntryId !== undefined &&
              candidate.hostQueueEntryId === expected.hostQueueEntryId),
        )
      : requestedIndex;
    const message = queued[index];
    if (
      !message ||
      message.pendingSend ||
      message.queuedHookQueueId ||
      message.editLocked ||
      activeTab?.editingQueuedMessageIndex !== undefined
    ) {
      showUnavailable(message);
      return;
    }
    setQueuedEditFailure(set, scope, undefined, null);
    if (!message.hostQueueEntryId) {
      updateEditing(index);
      return;
    }
    const entryId = message.hostQueueEntryId;
    const owner = localSendOwner(sel.projectId);
    const attempt = Symbol(entryId);
    pendingEditLocks.set(attemptKey, attempt);
    updateEditing(null, true, entryId);
    const selection = activeChatSelection(get());
    const activeTabId = get().worktreeChats[key]?.activeTabId;
    const stillInContext = (): boolean => {
      const current = activeChatSelection(get());
      return (
        ownsLocalSend(owner) &&
        current?.projectId === selection?.projectId &&
        current?.worktreeId === selection?.worktreeId &&
        get().worktreeChats[key]?.activeTabId === activeTabId
      );
    };
    const unsubscribe = api.subscribe(() => {
      if (!stillInContext() && pendingEditLocks.get(attemptKey) === attempt) {
        pendingEditLocks.delete(attemptKey);
        updateEditing(null);
      }
    });
    let focusMoved = false;
    const onFocus = (): void => {
      focusMoved = true;
    };
    globalThis.document?.addEventListener('focusin', onFocus);
    try {
      const acquisition = await setQueuedEditHold(sel, chatId, entryId, true);
      const currentTab = get().worktreeChats[key]?.tabs.find(
        (tab) => tab.id === chatId,
      );
      const currentIndex =
        currentTab?.queuedMessages.findIndex(
          (row) => row.hostQueueEntryId === entryId,
        ) ?? -1;
      const currentMessage = currentTab?.queuedMessages[currentIndex];
      if (
        pendingEditLocks.get(attemptKey) !== attempt ||
        !stillInContext() ||
        !currentMessage ||
        currentMessage.pendingSend ||
        currentMessage.queuedHookQueueId ||
        currentTab?.editingQueuedMessageIndex !== undefined
      ) {
        await setQueuedEditHold(
          sel,
          chatId,
          entryId,
          false,
          acquisition || undefined,
        );
        if (pendingEditLocks.get(attemptKey) === attempt && stillInContext())
          showUnavailable(findQueuedRow(get(), scope, entryId));
        return;
      }
      const hold = pairedEditHolds.get(pairedEditKey(sel, chatId, entryId));
      if (hold && hold.acquisitionId === acquisition)
        hold.revision = currentMessage.hostQueueRevision;
      editorFences.set(
        JSON.stringify([key, chatId]),
        mintFenceTokenFor(sel.projectId),
      );
      updateEditing(currentIndex, !focusMoved);
    } catch (error) {
      const appError = toAppError(resolveClientAppError(error));
      if (
        appError &&
        pendingEditLocks.get(attemptKey) === attempt &&
        stillInContext()
      )
        setQueuedEditFailure(
          set,
          scope,
          findQueuedRow(get(), scope, entryId),
          inlineFailure(appError, 'Couldn’t open this message for editing.'),
        );
    } finally {
      unsubscribe();
      globalThis.document?.removeEventListener('focusin', onFocus);
      if (pendingEditLocks.get(attemptKey) === attempt) {
        pendingEditLocks.delete(attemptKey);
        const currentTab = get().worktreeChats[key]?.tabs.find(
          (tab) => tab.id === chatId,
        );
        if (currentTab?.pendingQueuedMessageEditId) updateEditing(null);
      }
    }
  },

  saveEditedQueuedMessage: (
    requestedIndex,
    text,
    fileReferences,
    attachmentPaths,
    attachmentPromptContexts,
    inputMode,
    scheduledSendDraft,
    target,
    expected,
  ): void => {
    const context = getWorktreeChatContext(get(), target);
    if (!context) return;
    const { selection: sel, key, chatId, activeTab } = context;
    const scope: QueuedEditScope = { worktreeKey: key, chatId };
    const index = expected
      ? (activeTab?.queuedMessages.findIndex(
          (candidate) =>
            candidate === expected ||
            (expected.hostQueueEntryId !== undefined &&
              candidate.hostQueueEntryId === expected.hostQueueEntryId),
        ) ?? -1)
      : requestedIndex;
    const edited = activeTab?.queuedMessages[index];
    const localAccountEpoch =
      queuedEditOwner(expected ?? edited) ?? localSendOwner(sel.projectId);
    if (!ownsLocalSend(localAccountEpoch)) return;
    const editedAsEpoch = useWorkspaceContextStore.getState().accountEpoch;
    const fence = mintFenceTokenFor(sel.projectId);
    const editKey =
      edited?.hostQueueEntryId === undefined
        ? undefined
        : pairedEditKey(sel, chatId, edited.hostQueueEntryId);
    const generation =
      editKey === undefined ? undefined : pairedEditGenerations.get(editKey);
    const keepUnsaved = (
      row: QueuedChatMessage | undefined,
      unconfirmed = false,
    ): void => {
      if (fence !== undefined && !fence.isCurrent()) return;
      if (
        editKey !== undefined &&
        pairedEditGenerations.get(editKey) !== generation
      )
        return;
      const id =
        row === undefined ? undefined : queuedMessageEditFailureKey(row);
      const attachments =
        attachmentMetasFromPaths(attachmentPaths, attachmentPromptContexts) ??
        [];
      if (
        row === undefined ||
        id === undefined ||
        (localAccountEpoch === undefined
          ? row.text === text && !changedFiles(row, attachments)
          : !changedEdit(row, text, fileReferences, attachments))
      )
        return;
      get().keepUnsavedQueuedEdit({
        ...scope,
        localAccountEpoch,
        editedAsEpoch,
        id,
        text,
        attachments,
        ...(localAccountEpoch !== undefined ? { fileReferences } : {}),
        ...(unconfirmed ? { unconfirmed: true as const } : {}),
      });
    };
    if (index < 0 || !edited) {
      keepUnsaved(expected);
      return;
    }
    const hostQueueEntryId = edited.hostQueueEntryId;
    if (hostQueueEntryId) {
      pendingEditLocks.delete(editLockKey(key, chatId, ''));
      set((state) => {
        const currentWc = state.worktreeChats[key];
        if (!currentWc) return state;
        const updatedTabs = currentWc.tabs.map((tab) => {
          if (
            tab.id !== chatId ||
            tab.editingQueuedMessageIndex === undefined
          ) {
            return tab;
          }
          const nextTab = { ...tab };
          delete nextTab.editingQueuedMessageIndex;
          return nextTab;
        });
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: { ...currentWc, tabs: updatedTabs },
          },
        };
      });

      const hold = pairedEditHolds.get(
        pairedEditKey(sel, chatId, hostQueueEntryId),
      );
      const acquisition = hold?.acquisitionId;
      const billing =
        !activeTab ||
        isWebCoreScope(sel.projectId) ||
        isPairedComputerId(sel.projectId)
          ? undefined
          : pressBilling(activeTab, shownBillingSource({ ...sel, chatId }));
      void queuedEdits(
        sel,
        hold?.revision,
        () => keepUnsaved(edited, true),
        localAccountEpoch,
        acquisition,
      )
        .editQueuedMessage({
          projectId: sel.projectId,
          worktreeId: sel.worktreeId,
          chatId,
          entryId: hostQueueEntryId,
          text,
          ...(fileReferences ? { fileReferences } : {}),
          ...(attachmentPaths ? { attachmentPaths } : {}),
          ...(attachmentPromptContexts ? { attachmentPromptContexts } : {}),
          ...(inputMode ? { inputMode } : {}),
          ...(billing ? { billing } : {}),
        })
        .catch((error: unknown) => {
          const localUnknown =
            localAccountEpoch !== undefined && localEditUnconfirmed(error);
          keepUnsaved(
            edited,
            localUnknown ||
              (isWebCoreScope(sel.projectId) && isUnconfirmedQueueWrite(error)),
          );
          const unconfirmed = noticeUnconfirmedQueueCommand(
            sel,
            chatId,
            error,
            'edit',
            () => chatStillShown(get(), key, chatId),
          );
          const appError =
            unconfirmed || localUnknown
              ? null
              : toAppError(resolveClientAppError(error));
          if (appError && ownsLocalSend(localAccountEpoch))
            setQueuedEditFailure(
              set,
              scope,
              findQueuedRow(get(), scope, hostQueueEntryId),
              inlineFailure(appError, 'Couldn’t save your edit.'),
            );
          void setQueuedEditHold(
            sel,
            chatId,
            hostQueueEntryId,
            false,
            acquisition,
          ).catch(reportUnlessUnavailable);
        });
      return;
    }

    const acceptedInputId =
      activeTab?.queuedMessages[index]?.dispatchOptions?.acceptedInputId;
    const applyLocalEdit = (applyText: boolean): void => {
      if (!ownsLocalSend(localAccountEpoch)) return;
      set((state) => {
        const currentWc = state.worktreeChats[key];
        if (!currentWc) return state;
        const updatedTabs = currentWc.tabs.map((tab) => {
          if (tab.id !== chatId) return tab;
          const targetIndex = acceptedInputId
            ? tab.queuedMessages.findIndex(
                (message) =>
                  message.dispatchOptions?.acceptedInputId === acceptedInputId,
              )
            : index;
          const existing = tab.queuedMessages[targetIndex];
          if (!existing || !applyText) {
            if (!acceptedInputId) return tab;
            const nextTab = { ...tab };
            delete nextTab.editingQueuedMessageIndex;
            return nextTab;
          }
          const updatedMessage: QueuedChatMessage = {
            ...existing,
            text,
            ...(fileReferences && fileReferences.length > 0
              ? { fileReferences }
              : { fileReferences: undefined }),
            ...(attachmentPaths && attachmentPaths.length > 0
              ? { attachmentPaths }
              : { attachmentPaths: undefined }),
            ...(attachmentPromptContexts && attachmentPromptContexts.length > 0
              ? { attachmentPromptContexts }
              : { attachmentPromptContexts: undefined }),
            ...(inputMode ? { inputMode } : {}),
            ...(scheduledSendDraft
              ? { scheduledSendDraft }
              : { scheduledSendDraft: undefined }),
            ...(existing.dispatchOptions?.textKeptByCaller && {
              dispatchOptions: {
                ...existing.dispatchOptions,
                textKeptByCaller: undefined,
              },
            }),
          };
          const nextMessages = tab.queuedMessages.slice();
          nextMessages[targetIndex] = updatedMessage;
          const nextTab: ChatTab = {
            ...tab,
            queuedMessages: nextMessages,
          };
          delete nextTab.editingQueuedMessageIndex;
          return nextTab;
        });
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: { ...currentWc, tabs: updatedTabs },
          },
        };
      });

      const refreshedWc = get().worktreeChats[key];
      const refreshedTab = refreshedWc?.tabs.find((t) => t.id === chatId);
      if (
        refreshedTab &&
        refreshedTab.status === 'idle' &&
        refreshedTab.queuedMessages.length > 0 &&
        refreshedTab.queuedMessages[0]?.queuedHookQueueId === undefined &&
        refreshedTab.editingQueuedMessageIndex === undefined
      ) {
        get().forceQueuedMessage(0, {
          projectId: sel.projectId,
          worktreeId: sel.worktreeId,
          chatId,
        });
      }
    };
    if (!acceptedInputId) {
      if (edited.dispatchOptions?.textKeptByCaller)
        edited.dispatchOptions.onDispatchAccepted?.();
      applyLocalEdit(true);
      return;
    }
    void saveHostEdit(
      {
        projectId: sel.projectId,
        worktreeId: sel.worktreeId,
        chatId,
        entryId: acceptedInputId,
        text,
        ...(fileReferences ? { fileReferences } : {}),
        ...(attachmentPaths ? { attachmentPaths } : {}),
        ...(attachmentPromptContexts ? { attachmentPromptContexts } : {}),
        ...(inputMode ? { inputMode } : {}),
      },
      localAccountEpoch,
    ).then(
      () => applyLocalEdit(true),
      (error: unknown) => {
        keepUnsaved(
          edited,
          localAccountEpoch !== undefined && localEditUnconfirmed(error),
        );
        applyLocalEdit(false);
      },
    );
  },

  dropWorktreeQueuedState: (projectId, worktreeId): void => {
    const key = `${projectId}/${worktreeId}`;
    set((state) => removeWorktreeRuntimeState(state, projectId, worktreeId));
    set((state) => {
      const failures = Object.entries(state.queuedMessageEditFailures);
      const unsaved = state.unsavedQueuedEdits.filter(
        (edit) => edit.worktreeKey !== key,
      );
      if (
        !failures.some(([, failure]) => failure.worktreeKey === key) &&
        unsaved.length === state.unsavedQueuedEdits.length
      )
        return state;
      return {
        queuedMessageEditFailures: Object.fromEntries(
          failures.filter(([, failure]) => failure.worktreeKey !== key),
        ),
        unsavedQueuedEdits: unsaved,
      };
    });

    blockedPersistenceKeys.delete(key);
    clearWorktreeHydrationState(key);
    scheduleIdleChatUnload();
  },
});
