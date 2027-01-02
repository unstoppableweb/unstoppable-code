import { appendDraftText } from '@canopy/ui-rich/editor/append-draft-text';
import type { Descendant } from 'slate';
import { create } from 'zustand';
import { isWebCoreScope } from '@/lib/chat-authority';
import { draftHasContent } from '@/lib/chat-draft-content';
import {
  cancelChatDraftWrite,
  cancelSameChatDraftWrite,
  CHAT_DRAFT_WRITE_DELAY_MS,
  isSameChatDraft,
  preserveOrdinaryDraft,
  readStoredTabDraft,
  removeOwnChatDrafts,
  removeStoredChatDraft,
} from '@/lib/chatDraftStorage';
import { namesPairedComputer } from '@/lib/paired-storage';
import { registerPairedTeardown } from '@/lib/paired-teardown';
import {
  isOnlyInMemory,
  readSavedDraft,
  rekeyedPrivateDraft,
  rekeyPrivateDrafts,
  removePrivateDraft,
  resentPrivateDraft,
  whenOverflowFails,
  writePrivateDraft,
  type PrivateDraftCopy,
  type SavedPrivateDraft,
} from '@/lib/privateDraftCopies';
import { useWorkspaceContextStore } from '../workspaceContextStore';
import type {
  ChatMessage,
  ChatTab,
  LocalSubmission,
  QueuedChatDispatchOptions,
  QueuedWithoutDispatchLocation,
  SendMessageDispatchOptions,
} from './types';
import { newComposerMessageId } from './ids';
import { ownsLocalSend } from './local-send-owner';
import type { UnansweredSend } from './optimistic-presentation';
import { tryChatStoreApi } from './store-ref';

const refused = new WeakMap<ChatMessage, LocalSubmission & { owner: number }>();
const inputs = new WeakMap<object, number>();
const signedInGuests = new Map<number, number>();

export const presentOwner = (owner: number): number =>
  signedInGuests.get(owner) ?? owner;

export const followsLocalSend = (owner: number | undefined): boolean =>
  ownsLocalSend(owner) ||
  (owner !== undefined && ownsLocalSend(presentOwner(owner)));

export interface OwnedDraft {
  owner: number;
  account?: string;
  content: Descendant[];
  readonly private: boolean;
  ordinary: Descendant[][];
  readonly prior?: Descendant[];
  readonly includesPrior: boolean;
  readonly joins: boolean;
  userMessageId?: string;
  readonly inInbox: boolean;
  unconfirmed: boolean;
  guestMessageId?: string;
  copy?: SavedPrivateDraft;
}

type OwnedDraftSave = 'saved' | 'failed' | 'memory';

interface OwnedDraftOrigin {
  readonly privateDraft?: boolean;
  readonly loaded?: Descendant[];
  readonly prior?: Descendant[];
  readonly includesPrior?: boolean;
  readonly joins?: boolean;
  readonly userMessageId?: string;
  readonly inInbox?: boolean;
  readonly sentId?: string;
}

const drafts = new Map<string, OwnedDraft>();
interface SentDraft {
  chatId: string;
  owner: number;
  copy?: SavedPrivateDraft;
  drop?: () => void;
  readonly ordinary?: boolean;
  readonly lost?: true;
  unsaved?: OwnedDraft;
}
const sentDrafts = new Map<string, SentDraft>();

const lostReplyIds = new Set<string>();
export const noteLostReply = (userMessageId: string): void => {
  lostReplyIds.add(userMessageId);
};
export const isLostReply = (userMessageId: string | undefined): boolean =>
  userMessageId !== undefined && lostReplyIds.has(userMessageId);

export function accountOf(epoch: number): string | undefined {
  const { accountEpoch, identityGeneration, messageOwner } =
    useWorkspaceContextStore.getState();
  return accountEpoch === epoch && identityGeneration !== null
    ? messageOwner
    : undefined;
}

function writeCopy(
  chatId: string,
  draft: OwnedDraft,
  savedAt?: number,
): OwnedDraftSave {
  if (!draft.private || namesPairedComputer(chatId)) return 'memory';
  if (!draft.copy && !draftHasContent(draft.content)) return 'memory';
  draft.account ??= accountOf(draft.owner);
  if (draft.account === undefined) return 'memory';
  const copy = writePrivateDraft(
    {
      owner: draft.account,
      chatId,
      content: draft.content,
      ...(draft.prior && { prior: draft.prior }),
      ...(draft.includesPrior && { includesPrior: true }),
      ...(draft.joins && { joins: true }),
      ...((draft.unconfirmed || draft.inInbox) && {
        userMessageId: draft.userMessageId,
      }),
      ...(draft.unconfirmed && {
        sent: true,
        guestMessageId: draft.guestMessageId,
      }),
    },
    draft.copy,
    savedAt,
  );
  if (!copy) return 'failed';
  draft.copy = copy;
  return 'saved';
}

function newOwnedDraft(
  owner: number,
  content: Descendant[],
  origin: OwnedDraftOrigin,
  before?: OwnedDraft,
): OwnedDraft {
  const isPrivate = origin.privateDraft ?? true;
  const own = before?.owner === owner ? before : undefined;
  const prior = own ? own.prior : origin.prior;
  const sameMessage =
    own !== undefined &&
    (!own.unconfirmed || isSameChatDraft(own.content, content));
  return {
    owner,
    account: own?.account ?? accountOf(owner),
    content: structuredClone(content),
    private: isPrivate,
    ordinary: [
      ...(before?.ordinary ?? []),
      ...(before && !before.private ? [before.content] : []),
      ...(origin.loaded ? [structuredClone(origin.loaded)] : []),
    ],
    prior: prior && draftHasContent(prior) ? structuredClone(prior) : undefined,
    includesPrior: own ? own.includesPrior : origin.includesPrior === true,
    joins: origin.joins ?? own?.joins ?? false,
    userMessageId:
      origin.userMessageId ?? (sameMessage ? own.userMessageId : undefined),
    inInbox: origin.inInbox ?? own?.inInbox ?? false,
    unconfirmed:
      (sameMessage && own.unconfirmed) || isLostReply(origin.userMessageId),
    guestMessageId: own?.guestMessageId,
    copy:
      own?.copy ??
      (origin.sentId === undefined
        ? undefined
        : sentDrafts.get(origin.sentId)?.copy),
  };
}

function takeOverSent(
  sentId: string | undefined,
  draft: OwnedDraft,
  saved: OwnedDraftSave,
): void {
  const sent = sentId === undefined ? undefined : sentDrafts.get(sentId);
  if (sentId === undefined || !sent) return;
  if (sent.copy && sent.copy.key !== draft.copy?.key) {
    if (saved !== 'saved') return;
    removePrivateDraft(sent.copy);
  }
  sentDrafts.delete(sentId);
}

export function rememberRefusal(
  message: ChatMessage,
  owner: number | undefined,
  local?: LocalSubmission,
): void {
  if (owner !== undefined) refused.set(message, { ...local, owner });
}

export function messagesForRecall(
  messages: readonly ChatMessage[],
  pending?: ChatTab['pendingUserMessages'],
): readonly ChatMessage[] {
  const local = new Set(
    pending?.filter((row) => row.localSend).map((row) => row.id),
  );
  return messages.filter(
    (message) => !local.has(message.id) && !refused.has(message),
  );
}

export function withoutRefusedRows(
  tab: ChatTab,
  currentOwner?: number,
): ChatTab {
  let next = tab;
  for (const [index, row] of tab.messages.entries()) {
    const local = refused.get(row);
    if (!local || presentOwner(local.owner) === currentOwner) {
      if (next !== tab) next.messages.push(row);
      continue;
    }
    if (next === tab) next = { ...tab, messages: tab.messages.slice(0, index) };
    if (
      local.ownedTitle &&
      local.priorTitle &&
      !tab.customTitle &&
      tab.title === local.ownedTitle.title &&
      tab.automaticTitleState === local.ownedTitle.automaticTitleState
    )
      Object.assign(next, local.priorTitle);
    if (next.provisionalFirstSend?.userMessageId === row.id)
      delete next.provisionalFirstSend;
  }
  return next;
}

export function rememberReturnedInputs(
  owner: number | undefined,
  returned: readonly object[],
): void {
  if (owner !== undefined)
    for (const input of returned) inputs.set(input, owner);
}

export function departedInput(input: object, owner: number): boolean {
  const who = inputs.get(input);
  return who !== undefined && presentOwner(who) !== owner;
}

export function moveReturnedDrafts(from: string, to: string): void {
  const draft = drafts.get(from);
  if (draft)
    drafts.set(to, {
      ...draft,
      copy: undefined,
      ordinary: [],
      userMessageId: undefined,
      unconfirmed: false,
      guestMessageId: undefined,
    });
  usePendingReturns.setState(({ entries }) => ({
    entries: entries.map((entry) =>
      entry.tabId === from ? { ...entry, tabId: to } : entry,
    ),
  }));
  const moves: {
    readonly before: number;
    readonly write: (savedAt: number) => void;
  }[] = [];
  for (const { tabId, draft: held } of usePendingReturns.getState().entries) {
    const copy = held.copy && readSavedDraft(held.copy);
    if (tabId === to && copy)
      moves.push({
        before: copy.savedAt,
        write: (savedAt) => writeCopy(to, held, savedAt),
      });
  }
  for (const sent of sentDrafts.values()) {
    if (sent.chatId !== from) continue;
    sent.chatId = to;
    const copy = sent.copy && readSavedDraft(sent.copy);
    if (copy)
      moves.push({
        before: copy.savedAt,
        write: (savedAt) => {
          sent.copy =
            writePrivateDraft({ ...copy, chatId: to }, sent.copy, savedAt) ??
            sent.copy;
        },
      });
  }
  const now = Date.now();
  moves
    .sort((a, b) => a.before - b.before)
    .forEach(({ write }, index) => write(now + index));
}

export function rememberReturnedDraft(
  chatId: string,
  owner: number | undefined,
  content: Descendant[] | undefined,
  origin: OwnedDraftOrigin = {},
  mustSave = false,
): OwnedDraftSave {
  const who = owner ?? sentDraftOwner(origin.sentId);
  if (who === undefined || !content) return 'memory';
  if (
    owner === undefined &&
    who !== useWorkspaceContextStore.getState().accountEpoch
  )
    return 'memory';
  const next = newOwnedDraft(who, content, origin, drafts.get(chatId));
  const saved = writeCopy(chatId, next);
  if (mustSave && saved !== 'saved') return saved;
  takeOverSent(origin.sentId, next, saved);
  drafts.set(chatId, next);
  return saved;
}

export function hasOwnedDraft(chatId: string): boolean {
  return drafts.has(chatId);
}

export function joinableDraftOwner(chatId: string): number | undefined {
  const draft = drafts.get(chatId);
  return draft?.private && draft.joins ? draft.owner : undefined;
}

const pressedDrafts = new WeakSet<OwnedDraft>();

export function ownPressedDraft(
  chatId: string,
  owner: number,
  content: Descendant[],
  privateDraft: boolean,
  loaded: Descendant[] | undefined,
): void {
  if (drafts.has(chatId)) return;
  const next = newOwnedDraft(owner, content, { privateDraft, loaded });
  next.ordinary.push(next.content);
  pressedDrafts.add(next);
  drafts.set(chatId, next);
}

export function releasePressedDraft(
  chatId: string,
  owner: number,
): Descendant[] | undefined {
  const draft = drafts.get(chatId);
  if (
    !draft ||
    !pressedDrafts.has(draft) ||
    draft.owner !== owner ||
    draft.account !== undefined ||
    draft.userMessageId !== undefined ||
    draft.copy
  )
    return undefined;
  cancelOwnedDraftSave(chatId);
  drafts.delete(chatId);
  return draft.content;
}

export function editOwnedDraft(
  chatId: string,
  content: Descendant[],
  saved = false,
): boolean {
  const draft = drafts.get(chatId);
  if (!draft) return false;
  if (!draftHasContent(content)) return false;
  if (draft.unconfirmed && !isSameChatDraft(draft.content, content)) {
    draft.unconfirmed = false;
    delete draft.userMessageId;
  }
  draft.content = structuredClone(content);
  if (saved && !draft.private) draft.ordinary = [draft.content];
  return true;
}

const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();

function cancelOwnedDraftSave(chatId: string): void {
  clearTimeout(saveTimers.get(chatId));
  saveTimers.delete(chatId);
}

export function saveOwnedDraft(chatId: string): OwnedDraftSave {
  cancelOwnedDraftSave(chatId);
  const draft = drafts.get(chatId);
  if (!draft) return 'memory';
  const saved = writeCopy(chatId, draft);
  if (draft.ordinary.length === 0) {
    if (draft.private) cancelSameChatDraftWrite(chatId, draft.content);
  } else if (saved === 'saved') {
    removeOwnChatDrafts(chatId, draft.content, ...draft.ordinary);
    draft.ordinary = [];
  }
  return saved;
}

export function scheduleOwnedDraftSave(
  chatId: string,
  onFailed: () => void,
): void {
  cancelOwnedDraftSave(chatId);
  saveTimers.set(
    chatId,
    setTimeout(() => {
      if (saveOwnedDraft(chatId) === 'failed') onFailed();
    }, CHAT_DRAFT_WRITE_DELAY_MS),
  );
}

export function isPrivateReturn(
  chatId: string,
  content: Descendant[],
): boolean {
  const draft = drafts.get(chatId);
  if (!draft) return false;
  return draft.private && isSameChatDraft(draft.content, content);
}

export const isMessageSavedAsDraft = (
  chatId: string,
  userMessageId: string,
): boolean =>
  [
    drafts.get(chatId),
    ...usePendingReturns
      .getState()
      .entries.flatMap(({ tabId, draft }) => (tabId === chatId ? draft : [])),
  ].some((draft) => draft?.userMessageId === userMessageId && draft.copy);

export const hasPrivateDraft = (chatId: string): boolean =>
  drafts.get(chatId)?.private === true;

export function returnedMessageId(chatId: string): string | undefined {
  return drafts.get(chatId)?.userMessageId;
}

const retries = new Map<
  string,
  { readonly content: Descendant[]; readonly attached: boolean }
>();

export function returnedIdToSend(
  chatId: string,
  content: Descendant[],
  attached: boolean,
  drop: (userMessageId: string) => void,
): string | undefined {
  const draft = drafts.get(chatId);
  if (draft?.userMessageId && draft.userMessageId === draft.guestMessageId) {
    draft.userMessageId = newComposerMessageId(crypto.randomUUID());
    draft.unconfirmed = false;
    delete draft.guestMessageId;
  }
  const id = draft?.userMessageId;
  const earlier = id === undefined ? undefined : retries.get(id);
  if (id === undefined || !earlier) return id;
  if (
    !attached &&
    !earlier.attached &&
    isSameChatDraft(earlier.content, content)
  )
    return id;
  detachSentMessage(chatId, id);
  dropWhenSent(id, () => drop(id));
  return undefined;
}

export function holdReturnedId(
  userMessageId: string,
  content: Descendant[],
  attached: boolean,
): () => void {
  const sent = { content, attached };
  retries.set(userMessageId, sent);
  return (): void => {
    if (retries.get(userMessageId) === sent) retries.delete(userMessageId);
  };
}

export function forgetReturnedDraft(
  chatId: string,
): readonly Descendant[][] | undefined {
  cancelOwnedDraftSave(chatId);
  const draft = drafts.get(chatId);
  if (!draft) return undefined;
  drafts.delete(chatId);
  if (draft.copy) removePrivateDraft(draft.copy);
  return [
    draft.content,
    ...draft.ordinary,
    ...(draft.includesPrior && draft.prior ? [draft.prior] : []),
  ];
}

export function holdSentDraft(
  chatId: string,
  userMessageId: string,
  submitted: Descendant[],
  messageOwner?: number,
): void {
  const draft = drafts.get(chatId);
  if (draft?.private && isSameChatDraft(draft.content, submitted)) {
    keepUntilSettled(chatId, userMessageId, draft);
    delete draft.copy;
  } else if (messageOwner !== undefined)
    holdSentMessage(chatId, userMessageId, submitted, messageOwner);
}

export function holdSentMessage(
  chatId: string,
  userMessageId: string,
  submitted: Descendant[],
  owner: number,
): void {
  const held = sentDrafts.get(userMessageId);
  if (held?.copy || held?.unsaved || !draftHasContent(submitted)) return;
  keepUntilSettled(
    chatId,
    userMessageId,
    newOwnedDraft(owner, submitted, {}),
    true,
  );
  const sent = sentDrafts.get(userMessageId);
  if (sent && held?.drop) sent.drop = held.drop;
}

export const holdsSavedMessage = (chatId: string): boolean =>
  [...sentDrafts.values()].some(
    (sent) =>
      sent.chatId === chatId &&
      (sent.copy !== undefined || sent.unsaved !== undefined),
  ) ||
  usePendingReturns
    .getState()
    .entries.some(
      ({ tabId, draft }) => tabId === chatId && draft.copy !== undefined,
    );

function keepUntilSettled(
  chatId: string,
  userMessageId: string,
  draft: OwnedDraft,
  ordinary = false,
): void {
  const sent: OwnedDraft = {
    ...draft,
    prior: undefined,
    includesPrior: false,
    userMessageId,
    unconfirmed: true,
  };
  writeCopy(chatId, sent);
  sentDrafts.set(userMessageId, {
    chatId,
    owner: draft.owner,
    copy: sent.copy,
    ordinary,
    ...(ordinary && !sent.copy && { unsaved: sent }),
  });
}

export function keepSentFiles(
  userMessageId: string,
  files: readonly string[],
  projectId: string,
): void {
  if (isWebCoreScope(projectId)) return;
  const sent = sentDrafts.get(userMessageId);
  const copy = sent?.copy && readSavedDraft(sent.copy);
  if (!sent || !copy || files.length === 0) return;
  sent.copy =
    writePrivateDraft(
      { ...copy, content: appendDraftText(copy.content, '', files) },
      sent.copy,
    ) ?? sent.copy;
}

export function keepLostReply(
  chatId: string,
  userMessageId: string,
  sender: { readonly owner: number; readonly account: string | undefined },
  content: Descendant[],
): OwnedDraftSave {
  const { owner } = sender;
  const known = sentDrafts.get(userMessageId);
  if (signedInGuests.has(owner)) return 'saved';
  if (known?.copy) return isOnlyInMemory(known.copy) ? 'failed' : 'saved';
  const draft: OwnedDraft = {
    owner,
    account: accountOf(owner) ?? sender.account,
    content,
    private: true,
    ordinary: [],
    includesPrior: false,
    joins: false,
    userMessageId,
    inInbox: false,
    unconfirmed: true,
  };
  const saved = writeCopy(chatId, draft);
  if (ownsLocalSend(owner))
    sentDrafts.set(userMessageId, {
      ...known,
      chatId,
      owner,
      copy: draft.copy,
      lost: true,
      unsaved: saved === 'saved' ? undefined : draft,
    });
  return saved;
}

export const lostReplies = (): readonly {
  readonly chatId: string;
  readonly userMessageId: string;
}[] =>
  [...sentDrafts].flatMap(([userMessageId, { chatId, lost }]) =>
    lost || isLostReply(userMessageId) ? [{ chatId, userMessageId }] : [],
  );

export function clearSaveFailure(chatId: string): void {
  const store = tryChatStoreApi();
  if (store?.getState().tabDraftSaveFailure === chatId)
    store.getState().dismissTabDraftSaveFailure();
}

whenOverflowFails((key) => {
  for (const [id, { chatId, copy, lost }] of sentDrafts)
    if (copy?.key === key && (lost || isLostReply(id)))
      tryChatStoreApi()?.setState({ tabDraftSaveFailure: chatId });
});

export const isSentDraft = (userMessageId: string): boolean =>
  sentDrafts.has(userMessageId);

export const sentDraftOwner = (
  userMessageId: string | undefined,
): number | undefined =>
  userMessageId === undefined
    ? undefined
    : sentDrafts.get(userMessageId)?.owner;

export function dropWhenSent(userMessageId: string, drop: () => void): void {
  const sent = sentDrafts.get(userMessageId);
  if (sent && !sent.copy) sent.drop = drop;
  else drop();
}

export function settleSentDraft(
  userMessageId: string,
  keptElsewhere = false,
): void {
  const sent = sentDrafts.get(userMessageId);
  if (!sent) return;
  for (const [id, each] of sentDrafts) if (each === sent) sentDrafts.delete(id);
  if (sent.copy) removePrivateDraft(sent.copy);
  if (!keptElsewhere) sent.drop?.();
}

export function resendSentDraft(
  refusedId: string,
  userMessageId: string,
): void {
  const sent = sentDrafts.get(refusedId);
  if (!sent) return;
  if (sent.copy)
    sent.copy = resentPrivateDraft(sent.copy, userMessageId) ?? sent.copy;
  if (sent.unsaved) sent.unsaved.userMessageId = userMessageId;
  sentDrafts.set(userMessageId, sent);
}

export function sentDraftOutcome(userMessageId: string): {
  readonly accepted: () => void;
  readonly queued: (location: QueuedWithoutDispatchLocation) => void;
} {
  let queuedHere = false;
  return {
    accepted: (): void => {
      queuedHere = false;
      queueMicrotask(() => {
        if (!queuedHere) settleSentDraft(userMessageId);
      });
    },
    queued: (location): void => {
      queuedHere = location === 'renderer';
    },
  };
}

export function queuedDraftOptions(
  options: QueuedChatDispatchOptions | undefined,
): SendMessageDispatchOptions | undefined {
  const id = options?.userMessageId;
  if (!id || options.onDispatchAccepted || !sentDrafts.has(id)) return options;
  const { accepted, queued } = sentDraftOutcome(id);
  return {
    ...options,
    onDispatchAccepted: accepted,
    onQueuedWithoutDispatch: queued,
  };
}

interface PendingReturn {
  readonly tabId: string;
  readonly draft: OwnedDraft;
  readonly onReturned?: () => void;
}

export const usePendingReturns = create<{ entries: readonly PendingReturn[] }>(
  () => ({ entries: [] }),
);

function addPendingReturn(
  tabId: string,
  draft: OwnedDraft,
  onReturned?: () => void,
): void {
  usePendingReturns.setState(({ entries }) => ({
    entries: [...entries, { tabId, draft, ...(onReturned && { onReturned }) }],
  }));
}

export function holdPrivateReturn(
  tabId: string,
  owner: number,
  content: Descendant[],
  origin: OwnedDraftOrigin,
  onReturned?: () => void,
): void {
  const draft = newOwnedDraft(owner, content, origin);
  const saved = draft.inInbox ? 'memory' : writeCopy(tabId, draft);
  takeOverSent(origin.sentId, draft, saved);
  addPendingReturn(tabId, draft, onReturned);
}

function holdOrdinaryDraft(chatId: string, content: Descendant[]): void {
  if (!draftHasContent(content)) return;
  preserveOrdinaryDraft(
    chatId,
    content,
    tryChatStoreApi()?.getState().tabDrafts[chatId],
  );
  const stored = readStoredTabDraft(chatId);
  const isStored =
    stored.kind === 'draft' && isSameChatDraft(stored.content, content);
  const behind = newOwnedDraft(
    useWorkspaceContextStore.getState().accountEpoch,
    content,
    isStored ? { loaded: content, prior: content, includesPrior: true } : {},
  );
  const saved = writeCopy(chatId, behind);
  if (!isStored && saved === 'saved') cancelChatDraftWrite(chatId);
  addPendingReturn(chatId, behind);
}

export function holdDisplacedReturn(
  chatId: string,
  content: Descendant[],
): void {
  const draft = drafts.get(chatId);
  if (!draft) {
    holdOrdinaryDraft(chatId, content);
    return;
  }
  const displaced: OwnedDraft = {
    ...draft,
    content: structuredClone(content),
    private: true,
    ordinary: [],
  };
  const saved = writeCopy(chatId, displaced);
  if (!draft.private && saved === 'saved')
    removeOwnChatDrafts(chatId, displaced.content, ...draft.ordinary);
  addPendingReturn(chatId, displaced);
  drafts.set(chatId, {
    ...draft,
    copy: undefined,
    userMessageId: undefined,
    inInbox: false,
    unconfirmed: false,
  });
}

export function takeDisplacedSend(
  chatId: string,
  submitted: Descendant[],
  before: readonly PendingReturn[],
  returnedId: string | undefined,
  sentId: string | undefined,
): OwnedDraft | undefined {
  const entry = usePendingReturns
    .getState()
    .entries.find(
      (each) =>
        each.tabId === chatId &&
        each.draft.userMessageId === returnedId &&
        !before.includes(each) &&
        (returnedId !== undefined ||
          isSameChatDraft(each.draft.content, submitted)),
    );
  if (!entry) return undefined;
  const { draft } = entry;
  if (!isSameChatDraft(draft.content, submitted)) {
    if (sentId === undefined) return undefined;
    const edited: OwnedDraft = {
      ...draft,
      userMessageId: undefined,
      inInbox: false,
      unconfirmed: false,
    };
    writeCopy(chatId, edited);
    usePendingReturns.setState(({ entries }) => ({
      entries: entries.map((each) =>
        each === entry ? { ...each, draft: edited } : each,
      ),
    }));
    sentDrafts.set(sentId, { chatId, owner: draft.owner });
    return undefined;
  }
  if (sentId !== undefined) keepUntilSettled(chatId, sentId, draft);
  removePendingReturn(entry, sentId === undefined);
  const { prior } = draft;
  if (draft.includesPrior && prior) {
    const drop = (): void => removeStoredChatDraft(chatId, prior);
    if (sentId === undefined) drop();
    else dropWhenSent(sentId, drop);
  }
  return draft;
}

export function returnDisplacedSend(
  chatId: string,
  userMessageId: string,
  draft: OwnedDraft,
): boolean {
  const sent = sentDrafts.get(userMessageId);
  if (!sent) return false;
  sentDrafts.delete(userMessageId);
  const returned: OwnedDraft = {
    ...draft,
    account: accountOf(draft.owner) ?? draft.account,
    inInbox: false,
    copy: sent.copy,
  };
  writeCopy(chatId, returned);
  addPendingReturn(chatId, returned);
  return true;
}

export function detachSentMessage(chatId: string, userMessageId: string): void {
  const draft = drafts.get(chatId);
  if (draft?.userMessageId !== userMessageId) return;
  const edited: OwnedDraft = {
    ...draft,
    userMessageId: undefined,
    inInbox: false,
    unconfirmed: false,
  };
  writeCopy(chatId, edited);
  drafts.set(chatId, edited);
  sentDrafts.set(userMessageId, { chatId, owner: draft.owner });
}

export function restoredDraft(
  owner: number,
  copy: PrivateDraftCopy,
  saved?: SavedPrivateDraft,
): OwnedDraft {
  return {
    owner,
    account: copy.owner,
    content: copy.content,
    private: true,
    ordinary: [],
    prior: copy.prior,
    includesPrior: copy.includesPrior === true,
    joins: copy.joins === true,
    userMessageId: copy.userMessageId,
    inInbox: copy.userMessageId !== undefined && copy.sent !== true,
    unconfirmed: copy.sent === true,
    guestMessageId: copy.guestMessageId,
    copy: saved,
  };
}

export const waitForComposer = addPendingReturn;

export function holdsPrivateCopy(key: string): boolean {
  return [
    ...drafts.values(),
    ...usePendingReturns.getState().entries.map(({ draft }) => draft),
    ...sentDrafts.values(),
  ].some(({ copy }) => copy?.key === key);
}

export function adoptOwnedDraft(
  chatId: string,
  current: Descendant[] | undefined,
  draft: OwnedDraft,
): boolean {
  if (drafts.has(chatId)) return false;
  if (
    current &&
    draftHasContent(current) &&
    !isSameChatDraft(current, draft.prior)
  )
    return false;
  drafts.set(chatId, draft);
  return true;
}

export function unconfirmedReturns(): readonly {
  readonly tabId: string;
  readonly userMessageId: string;
  readonly content: Descendant[];
  readonly waiting?: PendingReturn;
}[] {
  const waiting = usePendingReturns.getState().entries;
  const shown = [...drafts].map(([tabId, draft]) => ({ tabId, draft }));
  return [
    ...shown.map((entry) => ({ entry, held: undefined })),
    ...waiting.map((entry) => ({ entry, held: entry })),
  ].flatMap(({ entry: { tabId, draft }, held }) =>
    draft.unconfirmed && draft.userMessageId
      ? [
          {
            tabId,
            userMessageId: draft.userMessageId,
            content: draft.content,
            waiting: held,
          },
        ]
      : [],
  );
}

export function dropWaitingReturn(chatId: string, userMessageId: string): void {
  for (const entry of usePendingReturns.getState().entries)
    if (entry.tabId === chatId && entry.draft.userMessageId === userMessageId)
      removePendingReturn(entry, true);
}

export function removePendingReturn(entry: PendingReturn, end = false): void {
  if (end && entry.draft.copy) removePrivateDraft(entry.draft.copy);
  usePendingReturns.setState(({ entries }) => ({
    entries: entries.filter((each) => each !== entry),
  }));
}

export function rehomeReturnedDrafts(
  from: string,
  to: string,
  relocate: (content: readonly Descendant[]) => Descendant[],
): readonly { readonly left: OwnedDraft; readonly moved: OwnedDraft }[] {
  const { accountEpoch } = useWorkspaceContextStore.getState();
  const shown = drafts.get(from);
  const held: { readonly left: OwnedDraft; readonly release: () => void }[] = [
    ...(shown?.private
      ? [
          {
            left: shown,
            release: (): void => {
              cancelOwnedDraftSave(from);
              drafts.delete(from);
            },
          },
        ]
      : []),
    ...usePendingReturns
      .getState()
      .entries.filter(({ tabId }) => tabId === from)
      .map((entry) => ({
        left: entry.draft,
        release: (): void => removePendingReturn(entry),
      })),
  ];
  return held.flatMap(({ left, release }) => {
    if (left.owner !== accountEpoch) return [];
    const moved: OwnedDraft = {
      ...left,
      content: relocate(left.content),
      prior: left.prior && relocate(left.prior),
      ordinary: [],
      userMessageId: left.unconfirmed ? left.userMessageId : undefined,
      inInbox: false,
    };
    if (writeCopy(to, moved) === 'failed') return [];
    release();
    return [{ left, moved }];
  });
}

export function saveUnstoredDrafts(): void {
  for (const [chatId, draft] of drafts)
    if (draft.private && !draft.copy) saveOwnedDraft(chatId);
  for (const { tabId, draft } of usePendingReturns.getState().entries)
    if (!draft.copy && !draft.inInbox) writeCopy(tabId, draft);
  for (const sent of sentDrafts.values()) {
    const { chatId, unsaved } = sent;
    if (!unsaved || writeCopy(chatId, unsaved) !== 'saved') continue;
    sent.copy = unsaved.copy;
    delete sent.unsaved;
    clearSaveFailure(chatId);
  }
}

export function rekeyOwnedDrafts(
  from: string,
  to: string,
  guest = false,
): void {
  rekeyPrivateDrafts(from, to, guest);
  const move = (held: { account?: string; copy?: SavedPrivateDraft }): void => {
    if (held.account === from) held.account = to;
    if (held.copy) held.copy = rekeyedPrivateDraft(held.copy, from, to, guest);
  };
  for (const draft of drafts.values()) move(draft);
  for (const { draft } of usePendingReturns.getState().entries) move(draft);
  for (const sent of sentDrafts.values()) {
    move(sent);
    if (sent.unsaved) move(sent.unsaved);
  }
}

interface DraftAccount {
  readonly owner: number;
  readonly account: string;
}

export interface GuestMessage extends UnansweredSend {
  readonly chatId: string;
}

interface LeavingSend extends GuestMessage {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly owner: number;
  readonly whileInDraft?: true;
}

const leavingSends = new Map<string, LeavingSend>();

export function holdLeavingSend(send: LeavingSend): () => void {
  leavingSends.set(send.userMessageId, send);
  return (): void => {
    if (leavingSends.get(send.userMessageId) === send)
      leavingSends.delete(send.userMessageId);
  };
}

export const releaseLeavingSend = (userMessageId: string): void => {
  leavingSends.delete(userMessageId);
};

const handedOver = new Set<string>();

export const isHandedOver = (userMessageId: string | undefined): boolean =>
  userMessageId !== undefined && handedOver.has(userMessageId);

export function handOverToTerminal(userMessageId: string): () => void {
  leavingSends.delete(userMessageId);
  handedOver.add(userMessageId);
  return (): void => {
    handedOver.delete(userMessageId);
  };
}

export const leavingSendsOf = (owner: number): readonly LeavingSend[] =>
  [...leavingSends.values()].filter((send) => send.owner === owner);

const guestMessages: { to: DraftAccount; messages: readonly GuestMessage[] }[] =
  [];

export function keepGuestMessages(
  contentOf: (message: GuestMessage) => Descendant[],
): void {
  const now = Date.now();
  for (const { to, messages } of guestMessages.splice(0))
    for (const [index, message] of messages.entries()) {
      const { chatId, userMessageId } = message;
      const copy: PrivateDraftCopy = {
        owner: to.account,
        chatId,
        content: contentOf(message),
        userMessageId,
        sent: true,
        guestMessageId: userMessageId,
      };
      if (!writePrivateDraft(copy, undefined, now + index))
        addPendingReturn(chatId, restoredDraft(to.owner, copy));
    }
}

export function moveGuestDrafts(
  from: DraftAccount,
  to: DraftAccount,
  unanswered: readonly GuestMessage[],
): void {
  for (const { userMessageId } of unanswered) {
    const sent = sentDrafts.get(userMessageId);
    if (!sent?.ordinary) continue;
    if (sent.copy) removePrivateDraft(sent.copy);
    delete sent.copy;
    delete sent.unsaved;
  }
  const kept = new Set([
    ...[...sentDrafts].flatMap(([id, { copy }]) => (copy ? [id] : [])),
    ...[
      ...drafts.values(),
      ...usePendingReturns.getState().entries.map(({ draft }) => draft),
    ].map(({ userMessageId }) => userMessageId),
  ]);
  signedInGuests.set(from.owner, to.owner);
  rekeyOwnedDrafts(from.account, to.account, true);
  const move = (draft: OwnedDraft): boolean => {
    if (draft.owner !== from.owner) return false;
    draft.owner = to.owner;
    draft.account = to.account;
    if (draft.unconfirmed) draft.guestMessageId = draft.userMessageId;
    return true;
  };
  for (const draft of drafts.values()) move(draft);
  for (const { tabId, draft } of usePendingReturns.getState().entries)
    if (move(draft) && !draft.inInbox) writeCopy(tabId, draft);
  const shown = new Set(
    Object.values(tryChatStoreApi()?.getState().worktreeChats ?? {})
      .flatMap(({ tabs }) => tabs.flatMap(({ messages }) => messages))
      .filter((row) => refused.get(row)?.owner === from.owner)
      .map(({ id }) => id),
  );
  for (const [id, sent] of sentDrafts) {
    if (sent.owner !== from.owner) continue;
    if (sent.unsaved && !sent.ordinary) {
      sentDrafts.delete(id);
      continue;
    }
    sent.owner = to.owner;
    if (sent.ordinary) continue;
    const copy = sent.copy && readSavedDraft(sent.copy);
    if (!sent.copy || !copy || shown.has(id) || handedOver.has(id)) continue;
    sentDrafts.delete(id);
    if (copy.owner !== to.account)
      addPendingReturn(
        copy.chatId,
        restoredDraft(
          to.owner,
          {
            ...copy,
            owner: to.account,
            guestMessageId: copy.userMessageId,
          },
          sent.copy,
        ),
      );
  }
  guestMessages.push({
    to,
    messages: unanswered.filter(
      ({ userMessageId }) => !kept.has(userMessageId),
    ),
  });
}

export const shownPrivateDrafts = (): readonly (readonly [
  chatId: string,
  content: Descendant[],
])[] =>
  [...drafts].flatMap(([chatId, draft]) =>
    draft.private ? [[chatId, draft.content] as const] : [],
  );

const preparing = new Map<string, number>();
export function holdSubmittingChat(tabId: string): () => void {
  preparing.set(tabId, (preparing.get(tabId) ?? 0) + 1);
  return (): void => {
    const remaining = (preparing.get(tabId) ?? 1) - 1;
    if (remaining) preparing.set(tabId, remaining);
    else preparing.delete(tabId);
  };
}

export function hasPrivateChatWork(
  projectId: string,
  worktreeId: string,
): boolean {
  const state = tryChatStoreApi()?.getState();
  if (!state) return false;
  const key = `${projectId}/${worktreeId}`;
  if (
    state.unsavedQueuedEdits.some(
      (edit) =>
        edit.worktreeKey === key && edit.localAccountEpoch !== undefined,
    )
  )
    return true;
  return (
    state.worktreeChats[key]?.tabs.some(
      (tab) =>
        preparing.has(tab.id) ||
        drafts.has(tab.id) ||
        usePendingReturns
          .getState()
          .entries.some((entry) => entry.tabId === tab.id) ||
        tab.pendingUserMessages?.some(
          (message) => message.localSend !== undefined,
        ) ||
        tab.pendingQueueMessages?.some(
          (message) => message.localSend !== undefined,
        ) ||
        tab.queuedMessages.some(
          (message) =>
            !message.hostQueueEntryId &&
            message.dispatchOptions?.localAccountEpoch !== undefined,
        ) ||
        (tab.returnedRevert !== undefined &&
          tab.returnedRevert.path === tab.pendingRevertAttachmentPath) ||
        tab.pendingAttachments?.some((file) => inputs.has(file)) ||
        state.pendingEditorSelections[tab.id]?.some((selection) =>
          inputs.has(selection),
        ),
    ) ?? false
  );
}

export function clearDepartedDrafts(
  owner: number,
  take: (detail: {
    tabId: string;
    sent: Descendant[];
    prior?: Descendant[];
    departed: { own: readonly Descendant[][] };
  }) => void,
): void {
  usePendingReturns.setState(({ entries }) => ({
    entries: entries.filter(({ draft }) => draft.owner === owner),
  }));
  for (const [id, send] of leavingSends)
    if (send.owner !== owner) leavingSends.delete(id);
  for (const [id, sent] of sentDrafts) {
    if (!sent.lost || sent.owner === owner) continue;
    sentDrafts.delete(id);
    lostReplyIds.delete(id);
  }
  for (const [tabId, draft] of drafts) {
    if (draft.owner === owner) continue;
    cancelOwnedDraftSave(tabId);
    writeCopy(tabId, draft);
    drafts.delete(tabId);
    take({
      tabId,
      sent: draft.content,
      prior: draft.prior,
      departed: { own: draft.ordinary },
    });
  }
}

registerPairedTeardown('returned and sent private drafts', (drops) => {
  for (const chatId of saveTimers.keys())
    if (drops(chatId)) cancelOwnedDraftSave(chatId);
  for (const chatId of drafts.keys()) if (drops(chatId)) drafts.delete(chatId);
  for (const [id, { chatId }] of sentDrafts)
    if (drops(chatId)) sentDrafts.delete(id);
  usePendingReturns.setState(({ entries }) => ({
    entries: entries.filter(({ tabId }) => !drops(tabId)),
  }));
});
