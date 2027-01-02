import type { FileReference } from '@canopy/desktop-shared/types';
import {
  buildEditorValueFromMessage,
  serializeEditorValue,
} from '@canopy/ui-rich/editor/editor-value';
import type { Descendant } from 'slate';
import { z } from 'zod';
import { create } from 'zustand';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  appendDraftText,
  richDraftHasContent,
} from '@canopy/ui-rich/editor/append-draft-text';
import {
  INSERT_CHAT_TEXT_EVENT,
  type InsertChatTextDetail,
} from '@/lib/editorSelectionContext';
import {
  adoptOwnedDraft,
  clearSaveFailure,
  hasOwnedDraft,
  hasPrivateDraft,
  holdPrivateReturn,
  holdsPrivateCopy,
  isMessageSavedAsDraft,
  isPrivateReturn,
  isSentDraft,
  joinableDraftOwner,
  keepGuestMessages,
  keepLostReply,
  lostReplies,
  rehomeReturnedDrafts,
  rememberReturnedDraft,
  removePendingReturn,
  restoredDraft,
  returnedMessageId,
  sentDraftOwner,
  settleSentDraft,
  unconfirmedReturns,
  usePendingReturns,
  waitForComposer,
  type OwnedDraft,
} from '@/stores/chat/local-refusal';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { useChatStore } from '@/stores/chatStore';
import { chatBackendFor } from '@/stores/chat/backend';
import type { ChatTab } from '@/stores/chat/types';
import {
  getChatToastAttribution,
  type WorktreeChatNavigationTarget,
} from '@/stores/chat/notifications';
import { splitWorktreeKey, worktreeKey } from '@/stores/chat/utils';
import { useGitHubStore } from '@/stores/githubStore';
import { noteChatDraftChanged } from './chatDraftRevision';
import {
  cancelChatDraftWrite,
  chatDraftFits,
  isSameChatDraft,
  preserveOrdinaryDraft,
  readStoredTabDraft,
  removeOwnChatDrafts,
  writeChatDraft,
  type DraftRefusal,
} from './chatDraftStorage';
import { takeSentChatDraft } from './chatDrafts';
import {
  loadOverflowDrafts,
  readPrivateDrafts,
  removePrivateDraft,
  type PrivateDraftCopy,
} from './privateDraftCopies';
import { rendererSurface } from './rendererSurface';
import {
  dropReturnedRetry,
  dropStoppedSend,
  isDraftLeaving,
  resumeStoppedSends,
  returnedStoppedSends,
  type ReturnedSend,
} from './stoppedSendCopies';

interface OwnedInsertion {
  readonly owner: number;
  readonly userMessageId?: string;
  readonly joins?: true;
  readonly inInbox?: true;
  readonly sentId?: string;
  readonly mustSave?: true;
  readonly onRefused?: (why: DraftRefusal) => void;
}

export interface DraftInsertion extends InsertChatTextDetail {
  fileReferences?: readonly FileReference[];
  owned?: OwnedInsertion;
  adopt?: OwnedDraft;
}

const PREFIX = 'canopy:chat-draft-inbox:v1:';

const PostedSchema = z.strictObject({
  chatId: z.string().min(1),
  text: z.string().min(1),
});

export const useWaitingChatDrafts = create<{
  readonly waitingForOwner?: readonly string[];
  readonly chatIds: readonly string[];
  readonly tooLong: readonly ReturnedSend[];
}>(() => ({ chatIds: [], tooLong: [] }));

function withInsertedText(
  draft: Descendant[] | undefined,
  text: string,
  files?: readonly string[],
  compact?: boolean,
  references?: readonly FileReference[],
): Descendant[] {
  if (!references?.length) return appendDraftText(draft, text, files, compact);
  const rich = buildEditorValueFromMessage(text, references);
  const restored = serializeEditorValue(rich).fileReferences;
  const remaining = references.filter(
    (ref) => !restored.some((node) => node.absolutePath === ref.absolutePath),
  );
  const paths = [...remaining.map((ref) => ref.absolutePath), ...(files ?? [])];
  const joined =
    draft && richDraftHasContent(draft)
      ? [...appendDraftText(draft, '').slice(0, -1), ...rich]
      : rich;
  return paths.length ? appendDraftText(joined, '', paths) : joined;
}

export function saveInsertedDraftText(
  chatId: string,
  draft: Descendant[] | undefined,
  text: string,
  files?: readonly string[],
  compact?: boolean,
  references?: readonly FileReference[],
  owned?: OwnedInsertion,
): Descendant[] | null {
  const current = draft && richDraftHasContent(draft) ? draft : undefined;
  if (owned?.userMessageId && current) return null;
  const host = joinableDraftOwner(chatId);
  const insertion =
    owned ??
    (host === undefined ? undefined : { owner: host, joins: true as const });
  if (
    (!insertion || insertion.joins) &&
    host === undefined &&
    current &&
    isPrivateReturn(chatId, current)
  )
    return null;
  const next = withInsertedText(draft, text, files, compact, references);
  if (insertion && !insertOwnedText(chatId, current, next, insertion))
    return null;
  if (!useChatStore.getState().commitTabDraft(chatId, next)) return null;
  noteChatDraftChanged(chatId);
  return next;
}

function insertOwnedText(
  chatId: string,
  current: Descendant[] | undefined,
  next: Descendant[],
  insertion: OwnedInsertion,
): boolean {
  const { owner, joins, mustSave, onRefused, ...origin } = insertion;
  if (joins && !chatDraftFits(next)) return false;
  const ordinary = hasOwnedDraft(chatId) ? undefined : current;
  const kept = ordinary
    ? preserveOrdinaryDraft(
        chatId,
        ordinary,
        useChatStore.getState().tabDrafts[chatId],
      )
    : 'kept';
  if (kept !== 'kept' && mustSave) {
    onRefused?.(kept);
    return false;
  }
  const all = joins === true || mustSave === true;
  const saved = rememberReturnedDraft(
    chatId,
    owner,
    next,
    {
      ...origin,
      ...(joins && { joins }),
      prior: current,
      includesPrior: ordinary !== undefined,
    },
    all,
  );
  if (all && saved !== 'saved') {
    onRefused?.('unsaved');
    return false;
  }
  if (kept !== 'kept' && saved === 'saved') cancelChatDraftWrite(chatId);
  return true;
}

export function returnRefusedText(
  chatId: string,
  text: string,
  sender: number | undefined,
  fileReferences?: readonly FileReference[],
  files?: readonly string[],
  userMessageId?: string,
  {
    onReturned,
    ...how
  }: Pick<OwnedInsertion, 'inInbox' | 'sentId' | 'mustSave' | 'onRefused'> & {
    readonly onReturned?: () => void;
  } = {},
): boolean {
  const owner = sender ?? sentDraftOwner(how.sentId);
  if (
    owner !== undefined &&
    owner !== useWorkspaceContextStore.getState().accountEpoch
  )
    return false;
  const deliver = (): boolean => {
    const delivered = deliverChatDraftText(
      chatId,
      text,
      files,
      false,
      fileReferences,
      owner === undefined
        ? undefined
        : { owner, ...(userMessageId && { userMessageId }), ...how },
    );
    if (delivered) onReturned?.();
    return delivered;
  };
  if (owner === undefined) return deliver();
  if (userMessageId) {
    const waiting = usePendingReturns.getState().entries;
    if (
      returnedMessageId(chatId) === userMessageId ||
      waiting.some(
        ({ tabId, draft }) =>
          tabId === chatId && draft.userMessageId === userMessageId,
      )
    )
      return true;
    if (!waiting.some(({ tabId }) => tabId === chatId) && deliver())
      return true;
  } else if (how.mustSave || !isDraftLeaving(chatId)) return deliver();
  holdPrivateReturn(
    chatId,
    owner,
    withInsertedText(undefined, text, files, false, fileReferences),
    { userMessageId, inInbox: how.inInbox, sentId: how.sentId },
    onReturned,
  );
  return true;
}

export const keepLostReplyText = (
  chatId: string,
  userMessageId: string,
  sender: { readonly owner: number; readonly account: string | undefined },
  message: {
    readonly text: string;
    readonly fileReferences?: readonly FileReference[];
    readonly attachmentPaths?: readonly string[];
  },
): boolean =>
  keepLostReply(
    chatId,
    userMessageId,
    sender,
    withInsertedText(
      undefined,
      message.text,
      message.attachmentPaths,
      false,
      message.fileReferences,
    ),
  ) === 'saved';

export function restoreQueuedEdit(
  chatId: string,
  text: string,
  owner: number,
  fileReferences?: readonly FileReference[],
): DraftRefusal | undefined {
  let why: DraftRefusal = 'changed';
  return returnRefusedText(
    chatId,
    text,
    owner,
    fileReferences,
    undefined,
    undefined,
    {
      mustSave: true,
      onRefused: (refusal): void => {
        why = refusal;
      },
    },
  )
    ? undefined
    : why;
}

export function saveAdoptedDraft(
  chatId: string,
  current: Descendant[] | undefined,
  draft: OwnedDraft,
): Descendant[] | null {
  if (!adoptOwnedDraft(chatId, current, draft)) return null;
  const { content } = draft;
  useChatStore.getState().commitTabDraft(chatId, content);
  noteChatDraftChanged(chatId);
  return content;
}

function deliverOwnedDraft(chatId: string, draft: OwnedDraft): boolean {
  const { text } = serializeEditorValue(draft.content);
  return offerToComposer(
    { text, adopt: draft, targetTabId: chatId, persist: true },
    () =>
      saveAdoptedDraft(
        chatId,
        useChatStore.getState().getTabDraft(chatId),
        draft,
      ) !== null,
  );
}

export function resumePrivateReturn(tabId: string): void {
  if (isDraftLeaving(tabId)) return;
  const pending = usePendingReturns
    .getState()
    .entries.find((entry) => entry.tabId === tabId);
  if (
    !pending ||
    pending.draft.owner !== useWorkspaceContextStore.getState().accountEpoch
  )
    return;
  if (!deliverOwnedDraft(tabId, pending.draft)) return;
  removePendingReturn(pending);
  pending.onReturned?.();
}

export function moveReturnedDrafts(
  from: string,
  to: string,
  relocate: (content: readonly Descendant[]) => Descendant[],
): void {
  const shown = hasPrivateDraft(from);
  for (const { left, moved } of rehomeReturnedDrafts(from, to, relocate)) {
    if (moved.copy) {
      if (left.userMessageId) dropReturnedRetry(from, left.userMessageId);
      const stored = readStoredTabDraft(from);
      const priorMoved =
        left.includesPrior &&
        moved.prior !== undefined &&
        stored.kind === 'draft' &&
        isSameChatDraft(stored.content, left.prior) &&
        writeChatDraft(to, moved.prior) === 'saved';
      removeOwnChatDrafts(
        from,
        left.content,
        ...left.ordinary,
        ...(priorMoved ? [left.prior] : []),
      );
    }
    if (!deliverOwnedDraft(to, moved)) waitForComposer(to, moved);
  }
  if (!shown || hasPrivateDraft(from)) return;
  useChatStore.setState((state) => {
    const tabDrafts = { ...state.tabDrafts };
    delete tabDrafts[from];
    return { tabDrafts };
  });
}

let restoredFor: string | undefined;
let restoredEpoch: number | undefined;
interface SentCopy {
  readonly chatId: string;
  readonly userMessageId?: string;
}
const sentCopiesToCheck = new Map<string, SentCopy>();
const olderRowsRead = new WeakMap<
  SentCopy,
  'reading' | 'taken' | 'not_taken'
>();
const OLDER_ROWS_RETRY_MS = 15_000;

let overflowAsked = false;

async function restoreOverflowDrafts(): Promise<void> {
  if (overflowAsked) return;
  overflowAsked = true;
  if (!(await loadOverflowDrafts())) return;
  restoredFor = undefined;
  restorePrivateDrafts();
}

function restorePrivateDrafts(): void {
  const { accountEpoch, identityGeneration, messageOwner } =
    useWorkspaceContextStore.getState();
  if (
    identityGeneration === null ||
    !messageOwner ||
    (messageOwner === restoredFor && accountEpoch === restoredEpoch)
  )
    return;
  restoredFor = messageOwner;
  restoredEpoch = accountEpoch;
  sentCopiesToCheck.clear();
  const waitedBehind = ({ copy }: { copy: PrivateDraftCopy }): boolean =>
    copy.includesPrior === true && isSameChatDraft(copy.content, copy.prior);
  const copies = readPrivateDrafts(messageOwner);
  for (const { copy, saved } of [
    ...copies.filter((each) => !waitedBehind(each)),
    ...copies.filter(waitedBehind),
  ]) {
    if (holdsPrivateCopy(saved.key)) continue;
    if (copy.sent) {
      sentCopiesToCheck.set(saved.key, copy);
      continue;
    }
    const draft = restoredDraft(accountEpoch, copy, saved);
    if (!deliverOwnedDraft(copy.chatId, draft))
      waitForComposer(copy.chatId, draft);
  }
  returnSentCopies();
  settleDeliveredReturns();
}

function tookMessage(tab: ChatTab, userMessageId: string): boolean {
  const unanswered = tab.pendingUserMessages?.some(
    ({ id, localSend }) => id === userMessageId && localSend !== undefined,
  );
  return (
    (!unanswered && tab.messages.some(({ id }) => id === userMessageId)) ||
    tab.queuedMessages.some(
      (row) => row.supersedesUserMessageId === userMessageId,
    ) ||
    tab.inputDelivery?.rows.some(({ id }) => id === userMessageId) === true
  );
}

function hasUnnamedRow(tab: ChatTab): boolean {
  const queuedIds =
    useChatStore.getState().runtimeByChatId[tab.id]?.queuedMessageIds ?? [];
  return queuedIds.some(
    (queuedId) =>
      tab.queuedMessages.find(
        ({ hostQueueEntryId }) => hostQueueEntryId === queuedId,
      )?.supersedesUserMessageId === undefined,
  );
}

function hasOlderRows({ transcriptWindow }: ChatTab): boolean {
  return (
    transcriptWindow?.before !== undefined ||
    transcriptWindow?.turns?.some(({ before }) => before !== undefined) === true
  );
}

async function isInTranscript(
  target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  },
  userMessageId: string,
): Promise<boolean> {
  const { chat } = chatBackendFor(target);
  let page = await chat.getTranscriptPage(target);
  while (!page.messages.some(({ id }) => id === userMessageId)) {
    const { before, transcriptRevision } = page;
    if (before === undefined) return false;
    page = await chat.getTranscriptPage({
      ...target,
      before,
      transcriptRevision,
    });
    if (page.before !== undefined && page.before >= before)
      throw new Error("This chat's earlier messages could not be read.");
  }
  return true;
}

async function readOlderRows(
  scopeKey: string,
  sent: SentCopy,
  userMessageId: string,
): Promise<void> {
  olderRowsRead.set(sent, 'reading');
  try {
    const { projectId, worktreeId } = splitWorktreeKey(scopeKey);
    const taken = await isInTranscript(
      { projectId, worktreeId, chatId: sent.chatId },
      userMessageId,
    );
    olderRowsRead.set(sent, taken ? 'taken' : 'not_taken');
    returnSentCopies();
  } catch (error) {
    reportClientAppError(error);
    setTimeout(() => {
      olderRowsRead.delete(sent);
      returnSentCopies();
    }, OLDER_ROWS_RETRY_MS);
  }
}

function sentCopyOutcome(sent: SentCopy): 'taken' | 'not_taken' | 'unknown' {
  const { chatId, userMessageId } = sent;
  const { worktreeChats, chatStateSync } = useChatStore.getState();
  for (const [scopeKey, scope] of Object.entries(worktreeChats)) {
    const tab = scope.tabs.find(({ id }) => id === chatId);
    if (!tab) continue;
    if (userMessageId !== undefined && tookMessage(tab, userMessageId))
      return 'taken';
    if (
      chatStateSync[scopeKey]?.phase !== 'live' ||
      tab.transcriptLoaded === false ||
      tab.transcriptStale === true ||
      hasUnnamedRow(tab)
    )
      return 'unknown';
    if (userMessageId === undefined || !hasOlderRows(tab)) return 'not_taken';
    const read = olderRowsRead.get(sent);
    if (read === 'taken' || read === 'not_taken') return read;
    if (read === undefined) void readOlderRows(scopeKey, sent, userMessageId);
    return 'unknown';
  }
  return 'unknown';
}

function returnSentCopies(): void {
  const { accountEpoch, identityGeneration, messageOwner } =
    useWorkspaceContextStore.getState();
  if (
    identityGeneration === null ||
    !messageOwner ||
    messageOwner !== restoredFor ||
    accountEpoch !== restoredEpoch ||
    ![...sentCopiesToCheck.values()].some(
      (sent) => sentCopyOutcome(sent) !== 'unknown',
    )
  )
    return;
  for (const { copy, saved } of readPrivateDrafts(messageOwner)) {
    const sent = sentCopiesToCheck.get(saved.key);
    if (!sent) continue;
    const outcome = sentCopyOutcome(sent);
    if (outcome === 'unknown') continue;
    sentCopiesToCheck.delete(saved.key);
    if (outcome === 'taken') {
      removePrivateDraft(saved);
      continue;
    }
    const draft = restoredDraft(accountEpoch, copy, saved);
    if (!deliverOwnedDraft(copy.chatId, draft))
      waitForComposer(copy.chatId, draft);
  }
}

function settleDeliveredReturns(): void {
  const returns = unconfirmedReturns();
  const lost = lostReplies();
  if (returns.length === 0 && lost.length === 0) return;
  const tabs = Object.values(useChatStore.getState().worktreeChats).flatMap(
    (scope) => scope.tabs,
  );
  for (const { chatId, userMessageId } of lost) {
    const tab = tabs.find(({ id }) => id === chatId);
    if (!tab || !tookMessage(tab, userMessageId)) continue;
    settleSentDraft(userMessageId);
    clearSaveFailure(chatId);
  }
  for (const { tabId, userMessageId, content, waiting } of returns) {
    const tab = tabs.find(({ id }) => id === tabId);
    if (!tab || !tookMessage(tab, userMessageId)) continue;
    if (waiting) removePendingReturn(waiting, true);
    else takeSentChatDraft({ tabId, sent: content });
  }
}

export function deliverChatDraftText(
  chatId: string,
  text: string,
  files?: readonly string[],
  compact?: boolean,
  fileReferences?: readonly FileReference[],
  owned?: OwnedInsertion,
): boolean {
  return offerToComposer(
    {
      text,
      fileReferences,
      owned,
      ...(files && { files }),
      ...(compact && { compact }),
      targetTabId: chatId,
      persist: true,
    },
    () =>
      saveInsertedDraftText(
        chatId,
        useChatStore.getState().getTabDraft(chatId),
        text,
        files,
        compact,
        fileReferences,
        owned,
      ) !== null,
  );
}

function offerToComposer(
  insertion: DraftInsertion,
  whenClosed: () => boolean,
): boolean {
  let handled = false;
  let refused = false;
  const detail: DraftInsertion = {
    ...insertion,
    markHandled: (): void => {
      handled = true;
    },
    markFailed: (): void => {
      refused = true;
    },
  };
  document.dispatchEvent(new CustomEvent(INSERT_CHAT_TEXT_EVENT, { detail }));
  if (handled) return true;
  if (refused) return false;
  return whenClosed();
}

export function postChatDraftText(chatId: string, text: string): void {
  localStorage.setItem(`${PREFIX}${chatId}`, JSON.stringify({ chatId, text }));
}

function hideReturnedSend(request: ReturnedSend['request']): void {
  const key = worktreeKey(request);
  const { chatId, userMessageId } = request;
  useChatStore.setState((state) => {
    const scope = state.worktreeChats[key];
    const shows = (tab: { readonly id: string }): boolean => tab.id === chatId;
    if (!scope?.tabs.some(shows)) return state;
    const tabs = scope.tabs.map((tab) =>
      shows(tab)
        ? {
            ...tab,
            messages: tab.messages.filter(({ id }) => id !== userMessageId),
          }
        : tab,
    );
    return {
      worktreeChats: { ...state.worktreeChats, [key]: { ...scope, tabs } },
    };
  });
}

export function tellReturnedSend(
  request: WorktreeChatNavigationTarget,
  what: string,
): void {
  const { meta, onClick } = getChatToastAttribution(request);
  useGitHubStore.getState().addToast(what, 'info', onClick, meta);
}

export const returnedSendText = ({
  text,
  attachmentPaths = [],
}: ReturnedSend['request']): string =>
  [text, attachmentPaths.join('\n')].filter((part) => part !== '').join('\n\n');

function formOf({
  text,
  attachmentPaths,
}: ReturnedSend['request']): 'lines' | 'compact' | undefined {
  const fits = (compact: boolean): boolean =>
    chatDraftFits(appendDraftText(undefined, text, attachmentPaths, compact));
  return fits(false) ? 'lines' : fits(true) ? 'compact' : undefined;
}

function receiveStoppedSends(
  waiting: Set<string>,
  waitingForOwner: Set<string>,
): readonly ReturnedSend[] {
  const tooLong: ReturnedSend[] = [];
  const before = useWaitingChatDrafts.getState().tooLong;
  for (const returned of returnedStoppedSends()) {
    const { request, refused, held } = returned;
    const context = useWorkspaceContextStore.getState();
    if (
      context.identityGeneration === null ||
      !context.messageOwner ||
      returned.owner !== context.messageOwner
    ) {
      waitingForOwner.add(request.chatId);
      waiting.add(request.chatId);
      continue;
    }
    const { chatId, text, attachmentPaths, userMessageId } = request;
    if (returned.privateRetryReferences) {
      if (!held && !isSentDraft(userMessageId))
        returnRefusedText(
          chatId,
          text,
          context.accountEpoch,
          returned.privateRetryReferences,
          attachmentPaths,
          userMessageId,
          { inInbox: true },
        );
      continue;
    }
    if (isMessageSavedAsDraft(chatId, userMessageId)) {
      dropStoppedSend(request);
      continue;
    }
    const form = formOf(request);
    if (form === undefined) {
      tooLong.push(returned);
      if (before.some((known) => known.request.userMessageId === userMessageId))
        continue;
      hideReturnedSend(request);
      tellReturnedSend(
        request,
        "Your message wasn't sent. You can copy it in its chat.",
      );
      continue;
    }
    if (held) continue;
    if (
      waiting.has(chatId) ||
      !deliverChatDraftText(
        chatId,
        text,
        attachmentPaths ?? [],
        form === 'compact',
        undefined,
        { owner: context.accountEpoch, joins: true },
      )
    ) {
      waiting.add(chatId);
      continue;
    }
    dropStoppedSend(request);
    hideReturnedSend(request);
    tellReturnedSend(
      request,
      refused
        ? "Your message wasn't sent. It's back in the message box."
        : "Your stopped message couldn't be saved. It's back in the message box.",
    );
  }
  return tooLong;
}

function receive(posted: boolean): void {
  keepGuestMessages(({ text, attachmentPaths, fileReferences }) =>
    withInsertedText(undefined, text, attachmentPaths, false, fileReferences),
  );
  restorePrivateDrafts();
  void restoreOverflowDrafts();
  const waiting = new Set<string>();
  const waitingForOwner = new Set<string>();
  const tooLong = receiveStoppedSends(waiting, waitingForOwner);
  if (posted) receivePostedTexts(waiting);
  useWaitingChatDrafts.setState({
    chatIds: [...waiting],
    waitingForOwner: [...waitingForOwner],
    tooLong,
  });
}

export function receiveChatDraftTexts(): void {
  receive(rendererSurface() !== 'main');
}

export function discardReturnedSend(request: ReturnedSend['request']): void {
  dropStoppedSend(request);
  useWaitingChatDrafts.setState(({ tooLong }) => ({
    tooLong: tooLong.filter((returned) => returned.request !== request),
  }));
}

export function installStoppedSends(): () => void {
  const receiveCurrent = (): void =>
    useWaitingChatDrafts.getState().chatIds.length > 0
      ? receiveChatDraftTexts()
      : receive(false);
  const close = resumeStoppedSends(receiveCurrent);
  const unsubscribe = useWorkspaceContextStore.subscribe((next, previous) => {
    if (
      next.messageOwner !== previous.messageOwner ||
      next.identityGeneration !== previous.identityGeneration
    )
      receiveCurrent();
  });
  const unsubscribeChats = useChatStore.subscribe((next, previous) => {
    if (
      next.worktreeChats === previous.worktreeChats &&
      next.chatStateSync === previous.chatStateSync &&
      next.runtimeByChatId === previous.runtimeByChatId
    )
      return;
    returnSentCopies();
    settleDeliveredReturns();
  });
  return () => {
    unsubscribe();
    unsubscribeChats();
    close();
  };
}

function receivePostedTexts(waiting: Set<string>): void {
  const keys: string[] = [];
  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index);
    if (key?.startsWith(PREFIX)) keys.push(key);
  }
  for (const key of keys.sort()) {
    const raw = localStorage.getItem(key);
    if (raw === null) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      reportClientAppError(error);
      localStorage.removeItem(key);
      continue;
    }
    const posted = PostedSchema.safeParse(parsed);
    if (!posted.success) {
      localStorage.removeItem(key);
      continue;
    }
    const { chatId, text } = posted.data;
    if (waiting.has(chatId) || !deliverChatDraftText(chatId, text)) {
      waiting.add(chatId);
      continue;
    }
    localStorage.removeItem(key);
  }
}

export function installChatDraftInbox(): () => void {
  receiveChatDraftTexts();
  const onStorage = (event: StorageEvent): void => {
    if (event.newValue !== null && event.key?.startsWith(PREFIX) === true)
      receiveChatDraftTexts();
  };
  window.addEventListener('storage', onStorage);
  return (): void => {
    window.removeEventListener('storage', onStorage);
  };
}
