import {
  InputDeliveryRefusal,
  MESSAGE_NO_LONGER_EDITABLE_NOTICE,
} from '@canopy/ui-shared/components';
import { toAppError } from '@canopy/protocol/app-errors';
import { extractIpcErrorMessage } from '@canopy/protocol/app-errors/ipc-rejection';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';
import { resolveIpcAppError } from '@/lib/ipc-app-error';
import { getWorktreeChatContext } from '../context';
import { activeChatSelection } from '../active-chat-selection';
import { getChatToastAttribution } from '../notifications';
import { useGitHubStore } from '../../githubStore';
import { isWebCoreScope } from '@/lib/chat-authority';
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
import { attachmentMetasFromPaths } from '../attachments';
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

// The pending host lock request per edited entry. Leaving the editor (cancel,
// switch, or save) forgets the attempt, so a rejection the host reports only
// because that unlock or edit landed first is not mistaken for a lost message.
const pendingEditLocks = new Map<string, symbol>();

function editLockKey(key: string, chatId: string, entryId: string): string {
  return JSON.stringify([key, chatId, entryId]);
}

/**
 * The identity a queued row keeps across host queue refreshes, which rebuild
 * the row objects. Its edit failure is stored and found by this key.
 */
export function queuedMessageEditFailureKey(
  message: QueuedChatMessage,
): string | undefined {
  return (
    message.hostQueueEntryId ??
    message.dispatchOptions?.acceptedInputId ??
    message.dispatchOptions?.userMessageId
  );
}

/**
 * Whether an unsaved edit is shown: a draft kept for its row's next editor
 * stays out of sight while that row is still queued (CAN-8902).
 */
export function unsavedQueuedEditShown(
  state: Pick<ChatState, 'worktreeChats'>,
  edit: UnsavedQueuedEdit,
): boolean {
  return !(
    edit.resumable &&
    state.worktreeChats[edit.worktreeKey]?.tabs
      .find((tab) => tab.id === edit.chatId)
      ?.queuedMessages.some(
        (row) => queuedMessageEditFailureKey(row) === edit.id,
      )
  );
}

/**
 * What a queued row's editor opens with: the draft the row's last editor
 * closed on, as for a tab switch, or else the row's own (CAN-8902).
 */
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
      edit.worktreeKey === openedIn?.worktreeKey &&
      edit.chatId === openedIn.chatId &&
      edit.id === queuedMessageEditFailureKey(message) &&
      // A paired row's draft resumes only under the pairing it was typed
      // under (CAN-9091).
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

/**
 * The chat whose open editor holds `message`, found by the message's
 * identity when the editor opens (CAN-6799); undefined for a message with
 * no identity, such as a scheduled send.
 */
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
    if (tab) return { worktreeKey, chatId: tab.id };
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

interface QueuedEditScope {
  worktreeKey: string;
  chatId: string;
}

/**
 * Replaces the chat's queued-edit failure: `failure` shows on `row`, or the
 * chat has none when either is missing. A row that already left the queue has
 * nowhere to show it; its disappearance is the outcome the person sees.
 */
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

/** Whether the chat a queued message's command came from is still shown. */
function chatStillShown(
  state: Pick<ChatState, 'worktreeChats'>,
  key: string,
  chatId: string,
): boolean {
  return (
    state.worktreeChats[key]?.tabs.some((tab) => tab.id === chatId) === true
  );
}

/**
 * Says what a cloud queued message's Cancel, Run now or edit left when it
 * can't be confirmed (CAN-7196): a notice, never a failure. False for any
 * other error. The web core backend read the queue again before answering;
 * when that read failed, the notice says it is still checking, and once the
 * backend's next read is in, says what the queue shows. A sign-out, account
 * change or disconnect that cleared the chat while the command or its read
 * was out leaves nothing of it in the next session.
 */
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

/**
 * A cloud Cancel or Run now's failure handler: one that can't be confirmed
 * says what the queue shows; any other is reported as before.
 */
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

// That computer refuses Run now on a row someone is editing with its busy
// reason, as it refuses a dispatching row; the row it showed says which
// (CAN-9145). Any other refusal, such as a row it no longer has, shows as it
// says.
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

/**
 * A paired computer's queued row's Cancel, Steer or move (CAN-8532), under
 * the fence of this press. One that computer didn't answer in time may have
 * been made there, so the chat is read again under the unconfirmed notice
 * (CAN-8536). A refusal shows that computer's reason while the press's
 * account still holds; with `rejectRefusal` it rejects with it instead, for
 * a caller that shows it itself. `onUnconfirmed` runs for one that may have
 * been made (CAN-8586).
 */
export async function runPairedQueueAction(
  sel: { readonly projectId: string; readonly worktreeId: string },
  chatId: string,
  action: PairedQueueAction,
  rejectRefusal = false,
  // An unconfirmed change rejects too, after its notice: a delivery row's
  // Edit opens the row here only once that computer applied it (CAN-8532).
  rejectUnconfirmed = false,
  onUnconfirmed?: () => void,
): Promise<void> {
  const fence = mintFenceTokenFor(sel.projectId);
  try {
    if (fence === undefined)
      throw new Error('The paired computer is unavailable.');
    await dispatchPairedQueueAction(fence, { ...sel, chatId, action });
  } catch (error) {
    // Loaded here, since the module reads the store this slice is part of.
    const timeouts = await import('../paired-call-timeout');
    if (fence !== undefined && timeouts.isPairedCallTimeout(error)) {
      onUnconfirmed?.();
      await timeouts.showUnconfirmedPairedChange(fence, { ...sel, chatId });
      if (rejectUnconfirmed) {
        const message =
          "That computer didn't confirm the change. Review the message's status.";
        // A delivery row's editor waits for the outcome (CAN-8838).
        throw action.kind === 'delivery'
          ? new InputDeliveryRefusal(message, 'unconfirmed')
          : new Error(message);
      }
      return;
    }
    // A delivery row's stale refusal arrives as its code (CAN-8365); the row
    // lets only that move its base (CAN-8838). Only a revision conflict is
    // stale (CAN-8921): any other refusal, and an older host's, keeps the
    // base, so a retry is refused again rather than overwriting.
    if (
      rejectRefusal &&
      action.kind === 'delivery' &&
      error instanceof Error &&
      resolveIpcAppError(error)?.code === 'external.message_changed'
    )
      // Read as this computer's own refusal reads, without the IPC wrapper.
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

/**
 * Holds or releases a queued row for editing: a paired computer's row on
 * that computer, under the fence of this press (CAN-8586).
 */
/**
 * Each paired edit's hold, by row, while it holds the row: its acquisition,
 * and the row revision its editor opened on, which its save is checked at.
 */
const pairedEditHolds = new Map<
  string,
  { readonly acquisitionId: string; revision?: number }
>();
// Each chat's paired editor's fence: its draft never outlives its pairing.
const editorFences = new Map<string, ReturnType<typeof mintFenceTokenFor>>();
// Each paired row's edits so far, so a late save's recovery never replaces a
// newer edit's text.
const pairedEditGenerations = new Map<string, number>();
const isPairedScopeKey = (scopeKey: string): boolean =>
  isPairedComputerId(scopeKey.split('/')[0] ?? '');
// One Window turned off: paired chats' open editors close, and their holds
// and pending opens are forgotten, so an editor opens there again only
// through a new Edit, under a fresh hold. Their fences stay, stale, so an
// editor that unmounts after this keeps no draft. Local chats keep theirs
// (CAN-8586).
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
    // A paired row's kept draft ends with its edit (CAN-9091).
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
  /** The edit whose hold a release is for; by default the row's current one. */
  acquisition?: string,
): Promise<string | void> {
  const key = pairedEditKey(sel, chatId, entryId);
  if (isPairedComputerId(sel.projectId) && locked) {
    // A hold that computer didn't confirm in time opens no editor, and is
    // released in case it was taken.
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
    // A release names its own edit's hold, so a late one never drops a
    // later edit's hold on that computer.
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

/**
 * Saves a queued row's edit: a paired computer's on that computer, text
 * only, at the revision this window saw, under the fence of this press
 * (CAN-8586).
 */
function queuedEdits(
  sel: { readonly projectId: string; readonly worktreeId: string },
  revision: number | undefined,
  /** Keeps the text of a save that may not have landed. */
  keepUnconfirmed: () => void,
  /** The paired edit's hold acquisition, as the save starts. */
  acquisition?: string,
): { editQueuedMessage: (req: ChatQueueEditRequest) => Promise<unknown> } {
  if (!isPairedComputerId(sel.projectId))
    return {
      editQueuedMessage: (req) =>
        chatBackendFor(sel).chat.editQueuedMessage(req),
    };
  return {
    editQueuedMessage: (req) =>
      revision === undefined
        ? Promise.reject(
            new Error('The queued message changed. Refresh and try again.'),
          )
        : // The editor sends empty lists with a text-only edit. A pasted file
          // reference's label is already in the text, so it saves as text.
          [req.attachmentPaths, req.attachmentPromptContexts].some(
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
              // A save that may not have landed keeps its text and leaves the
              // hold to release; one that did already cleared it there.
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

/**
 * Settles a refused Run now as any queue command's failure. A held row's Run
 * now also says why, rather than nothing happening (CAN-7947); a drain's
 * refusal stays quiet.
 */
function settleForceFailure(
  sel: { readonly projectId: string; readonly worktreeId: string },
  chatId: string,
  releasing: boolean,
  shown: () => boolean,
): (error: unknown) => void {
  const settle = settleQueueCommandFailure(sel, chatId, 'force', shown);
  return (error) => {
    settle(error);
    if (!releasing || !shown()) return;
    const { meta, onClick } = getChatToastAttribution({ ...sel, chatId });
    useGitHubStore
      .getState()
      .addToast(extractIpcErrorMessage(error), 'info', onClick, meta);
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
    // Only a malformed call is skipped: a cleared edit keeps its empty text.
    if (typeof edit?.id !== 'string' || typeof edit.text !== 'string') return;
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
    const fence = editorFences.get(
      JSON.stringify([openedIn.worktreeKey, openedIn.chatId]),
    );
    if (fence !== undefined && !fence.isCurrent()) return;
    const id = queuedMessageEditFailureKey(message);
    if (id === undefined || text.trim() === message.text.trim()) return;
    const stillQueued = get()
      .worktreeChats[openedIn.worktreeKey]?.tabs.find(
        (tab) => tab.id === openedIn.chatId,
      )
      ?.queuedMessages.some((row) => queuedMessageEditFailureKey(row) === id);
    // A row still queued (its editor closed for a tab switch) keeps the draft
    // for its next editor, shown only if the row leaves (CAN-8902), a paired
    // computer's row too (CAN-9091).
    get().keepUnsavedQueuedEdit({
      ...openedIn,
      id,
      text,
      ...(stillQueued
        ? { resumable: true as const, fileReferences, attachments }
        : {}),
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

  // A refused steer says so; the message stays queued, so nothing is lost.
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

  clearQueuedMessage: (index, target): void => {
    const context = getWorktreeChatContext(get(), target);
    if (!context) return;
    const { selection: sel, key, chatId, activeTab } = context;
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

            set((state) => {
              const currentWc = state.worktreeChats[key];
              if (!currentWc) return state;

              const currentTab = currentWc.tabs.find(
                (tab) => tab.id === chatId,
              );
              const currentMessage = currentTab?.queuedMessages[index];
              if (
                currentTab?.queuedHookPlaceholder !== true ||
                currentMessage?.queuedHookQueueId !== queuedHookQueueId
              ) {
                return state;
              }

              const filteredTabs = currentWc.tabs.filter(
                (tab) => tab.id !== chatId,
              );
              const previousActiveTabId = currentWc.activeTabId;
              const nextActiveTabId =
                previousActiveTabId === chatId
                  ? (filteredTabs[filteredTabs.length - 1]?.id ?? '')
                  : previousActiveTabId;
              const updated = {
                ...currentWc,
                tabs: filteredTabs,
                activeTabId: nextActiveTabId,
              };
              return {
                worktreeChats: {
                  ...state.worktreeChats,
                  [key]: updated,
                },
              };
            });
          },
          () => {
            // Leave the placeholder intact so the user can retry cancellation.
          },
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
      return;
    }
    // Main retains accepted agent input; settle it first so it can never be
    // delivered later. A refusal keeps the entry so the user can retry.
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

    if (targetMessage.queuedHookQueueId) {
      void localChatBackend()
        .chat.forceQueuedHookChat({
          queueId: targetMessage.queuedHookQueueId,
        })
        .catch((error: unknown) => {
          // Leave the placeholder intact so the user can retry forcing it.
          reportClientAppError(error);
        });
      return;
    }

    // A paired computer's row runs there, at the revision shown; it never
    // releases a hold there, which that computer refuses with its reason
    // (CAN-9145).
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
      // Only a held row's Run now asks to release it, at the revision shown;
      // any other press forces as before, from any window.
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

    // Host queues above dispatch by entry id. Legacy local queues drain their
    // head once cancellation settles, so promote only the selected prompt.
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
            .write({ terminalId: runtime.terminalId, data: '\x03' })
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

    const restoredAttachments = attachmentMetasFromPaths(
      targetMessage.attachmentPaths,
      targetMessage.attachmentPromptContexts,
    );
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
              pendingAttachments: restoredAttachments,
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
    void get().sendMessage(
      targetMessage.text,
      targetMessage.fileReferences,
      {
        projectId: sel.projectId,
        worktreeId: sel.worktreeId,
        chatId,
      },
      targetMessage.inputMode,
      targetMessage.dispatchOptions,
    );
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
    // The failure shows on the row the person chose to edit.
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
        activeTab.queuedMessages.length > 0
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
    const attempt = Symbol(entryId);
    pendingEditLocks.set(attemptKey, attempt);
    updateEditing(null, true, entryId);
    const selection = activeChatSelection(get());
    const activeTabId = get().worktreeChats[key]?.activeTabId;
    const stillInContext = (): boolean => {
      const current = activeChatSelection(get());
      return (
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
        // Only a successful acquisition owns a lock that this attempt may
        // release, and only its own (CAN-8586).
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
      // A paired save is checked at the revision this editor opened on, so a
      // newer change made there refuses it (CAN-8586).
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
    // A paired save's text stays only while the account and pairing it was
    // typed under do (CAN-8586).
    const fence = mintFenceTokenFor(sel.projectId);
    // ...and only while no newer edit of its row has started (CAN-8586).
    const editKey =
      edited?.hostQueueEntryId === undefined
        ? undefined
        : pairedEditKey(sel, chatId, edited.hostQueueEntryId);
    const generation =
      editKey === undefined ? undefined : pairedEditGenerations.get(editKey);
    // Keeps the text the save didn't store (CAN-6799), unless it's unchanged.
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
      if (row === undefined || id === undefined || row.text === text) return;
      get().keepUnsavedQueuedEdit({
        ...scope,
        id,
        text,
        ...(unconfirmed ? { unconfirmed: true as const } : {}),
      });
    };
    // The edited row already left the queue: nothing is left to save to.
    if (index < 0 || !edited) {
      keepUnsaved(expected);
      return;
    }
    const hostQueueEntryId = edited.hostQueueEntryId;
    if (hostQueueEntryId) {
      pendingEditLocks.delete(editLockKey(key, chatId, ''));
      // Close the editor before the host round-trip. Queue refreshes preserve
      // the currently edited host entry by id, so leaving this index set would
      // remount the stale editor even after the host accepted the new text.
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
      void queuedEdits(
        sel,
        hold?.revision,
        () => keepUnsaved(edited, true),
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
        })
        .catch((error: unknown) => {
          // One that may have saved keeps its text as unconfirmed, never as
          // unsaved (CAN-7196).
          keepUnsaved(
            edited,
            isWebCoreScope(sel.projectId) && isUnconfirmedQueueWrite(error),
          );
          // One that may have saved, or that Core forgot, says what the
          // queue now shows, never "Couldn't save" (CAN-7196).
          const unconfirmed = noticeUnconfirmedQueueCommand(
            sel,
            chatId,
            error,
            'edit',
            () => chatStillShown(get(), key, chatId),
          );
          const appError = unconfirmed
            ? null
            : toAppError(resolveClientAppError(error));
          if (appError)
            setQueuedEditFailure(
              set,
              scope,
              findQueuedRow(get(), scope, hostQueueEntryId),
              inlineFailure(appError, 'Couldn’t save your edit.'),
            );
          // A failed edit leaves the host lock intact; release it so the queue
          // can continue draining after the local editor has closed.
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

    // Main retains the attributed body of accepted agent input. Update it
    // before the local copy so the terminal write and transcript import agree;
    // the open editor holds the drain until main answers.
    const acceptedInputId =
      activeTab?.queuedMessages[index]?.dispatchOptions?.acceptedInputId;
    const applyLocalEdit = (applyText: boolean): void => {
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
            // Main refused the edit or the input already left: close the editor.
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
      applyLocalEdit(true);
      return;
    }
    void chatBackendFor(sel)
      .chat.editQueuedMessage({
        projectId: sel.projectId,
        worktreeId: sel.worktreeId,
        chatId,
        entryId: acceptedInputId,
        text,
        ...(fileReferences ? { fileReferences } : {}),
        ...(attachmentPaths ? { attachmentPaths } : {}),
        ...(attachmentPromptContexts ? { attachmentPromptContexts } : {}),
        ...(inputMode ? { inputMode } : {}),
      })
      .then(
        () => applyLocalEdit(true),
        () => {
          keepUnsaved(edited);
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
