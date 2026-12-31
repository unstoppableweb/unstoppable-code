'use client';

import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  type JSX,
  type ReactNode,
} from 'react';
import type { RemoteControlChatCloudAttachmentRef } from '@canopy/protocol/remote-control/shell';
import type { SerializedFileReference } from '@canopy/ui-rich/types';
import { worktreeLocalIdOfProvisionalChatId } from '@/components/remote-control/provisional-chat-id';
import { isCloudLocalId } from '@/lib/canopy-client/cloud-local-id';
import type { PendingCloudAttachment } from './attachment-draft-recovery';
import { withReturnedSends, type ReturnedSend } from './returned-sends';

interface ChatDraft extends ReturnedSend {
  readonly files: readonly PendingCloudAttachment[];
}

interface ChatDraftOwner {
  readonly account: string;
  readonly computer: string | null;
}

export interface FirstChatSend {
  readonly userMessageId: string;
  readonly chatId?: string;
  readonly answered?: boolean;
  readonly listed?: boolean;
}

const NO_DRAFT: ChatDraft = { text: '', fileReferences: [], files: [] };

const drafts = new Map<string, ChatDraft>();
const returnedSends = new Map<string, readonly ReturnedSend[]>();
const returnedFiles = new Map<string, readonly PendingCloudAttachment[]>();
const firstSends = new Map<string, FirstChatSend>();
const broughtBackFrom = new Map<string, string>();
const returnedSendsListeners = new Set<() => void>();
const returnedFilesListeners = new Set<() => void>();
const sentFiles = new WeakMap<
  RemoteControlChatCloudAttachmentRef,
  PendingCloudAttachment
>();
let signedIn: string | null = null;

const accountPrefix = (account: string): string =>
  `${JSON.stringify(account)} `;

const isSignedInKey = (key: string): boolean =>
  signedIn !== null && key.startsWith(accountPrefix(signedIn));

function chatDraftKey(
  { account, computer }: ChatDraftOwner,
  chatId: string,
): string {
  const cloud = isCloudLocalId(
    worktreeLocalIdOfProvisionalChatId(chatId) ?? chatId,
  );
  return `${accountPrefix(account)}${JSON.stringify([cloud ? 'cloud' : { computer }, chatId])}`;
}

export function filesToUpload(
  files: readonly PendingCloudAttachment[],
  sameChat: boolean,
): PendingCloudAttachment[] {
  return files.map((file): PendingCloudAttachment => {
    if (file.state === 'error') return { ...file, abort: undefined };
    return sameChat && file.state === 'ready' && file.sendStarted
      ? file
      : {
          ...file,
          state: 'uploading',
          uploaded: undefined,
          sendStarted: false,
          abort: undefined,
        };
  });
}

function joinText(own: ReturnedSend, moved: ReturnedSend): ReturnedSend {
  return moved.text.trim() === '' ? own : withReturnedSends(own, [moved]);
}

export function chatDraftText(
  key: string,
  movedFrom?: string,
  shown?: ReturnedSend,
): { text: string; fileReferences: SerializedFileReference[] } {
  const own = drafts.get(key) ?? NO_DRAFT;
  const moved =
    movedFrom === undefined || movedFrom === key
      ? undefined
      : (shown ?? drafts.get(movedFrom));
  const { text, fileReferences } =
    moved === undefined ? own : joinText(own, moved);
  return { text, fileReferences: [...fileReferences] };
}

export function chatDraftFiles(
  key: string,
  movedFrom?: string,
): PendingCloudAttachment[] {
  const own = filesToUpload(drafts.get(key)?.files ?? [], true);
  const moved =
    movedFrom === undefined || movedFrom === key
      ? []
      : (drafts.get(movedFrom)?.files ?? []);
  return [
    ...own,
    ...filesToUpload(moved, false).filter(
      (file) => !own.some(({ localId }) => localId === file.localId),
    ),
  ];
}

export function saveChatDraft(key: string, change: Partial<ChatDraft>): void {
  if (!isSignedInKey(key)) return;
  const { text, fileReferences, files } = {
    ...(drafts.get(key) ?? NO_DRAFT),
    ...change,
  };
  if (text === '' && fileReferences.length === 0 && files.length === 0)
    drafts.delete(key);
  else drafts.set(key, { text, fileReferences, files });
}

export function moveChatDraft(from: string, to: string): void {
  if (from === to || !drafts.has(from)) return;
  saveChatDraft(to, {
    ...chatDraftText(to, from),
    files: chatDraftFiles(to, from),
  });
  drafts.delete(from);
}

export function bringBackChatDraft(
  from: string,
  to: string,
  firstSendAnswered: boolean,
): void {
  if (from === to) return;
  if (firstSendAnswered) broughtBackFrom.delete(to);
  const draft = drafts.get(from) ?? NO_DRAFT;
  const sends = takeReturnedSends(from);
  const files = [...draft.files, ...takeReturnedFiles(from)];
  if (!drafts.delete(from) && sends.length === 0 && files.length === 0) return;
  if (!firstSendAnswered) broughtBackFrom.set(to, from);
  const { text, fileReferences } = draft;
  for (const send of [{ text, fileReferences }, ...sends])
    keepReturnedSend(to, send);
  returnFiles(to, filesToUpload(files, false));
}

export function draftBroughtBackFrom(key: string): string | undefined {
  return broughtBackFrom.get(key);
}

export function noteDraftBroughtBack(from: string, to: string): void {
  if (drafts.has(from)) broughtBackFrom.set(to, from);
}

export function sendDraftBack(key: string): void {
  const from = broughtBackFrom.get(key);
  if (from === undefined) return;
  broughtBackFrom.delete(key);
  moveChatDraft(key, from);
}

export function firstChatSendOf(key: string): FirstChatSend | undefined {
  return firstSends.get(key);
}

export function saveFirstChatSend(
  key: string,
  send: FirstChatSend | undefined,
): void {
  if (send === undefined) firstSends.delete(key);
  else if (isSignedInKey(key)) firstSends.set(key, send);
}

export function keepReturnedSend(key: string, send: ReturnedSend): void {
  if (send.text.trim() === '' && send.fileReferences.length === 0) return;
  if (!isSignedInKey(key)) return;
  returnedSends.set(key, [...(returnedSends.get(key) ?? []), send]);
  for (const listener of [...returnedSendsListeners]) listener();
}

export function takeReturnedSends(key: string): readonly ReturnedSend[] {
  const sends = returnedSends.get(key) ?? [];
  returnedSends.delete(key);
  return sends;
}

export function onReturnedSend(listener: () => void): () => void {
  returnedSendsListeners.add(listener);
  return (): void => {
    returnedSendsListeners.delete(listener);
  };
}

export function returnFiles(
  key: string,
  files: readonly PendingCloudAttachment[],
): void {
  if (files.length === 0 || !isSignedInKey(key)) return;
  returnedFiles.set(key, [...(returnedFiles.get(key) ?? []), ...files]);
  for (const listener of [...returnedFilesListeners]) listener();
}

export function takeReturnedFiles(
  key: string,
): readonly PendingCloudAttachment[] {
  const files = returnedFiles.get(key) ?? [];
  returnedFiles.delete(key);
  return files;
}

export function onReturnedFiles(listener: () => void): () => void {
  returnedFilesListeners.add(listener);
  return (): void => {
    returnedFilesListeners.delete(listener);
  };
}

export function noteSentFiles(files: readonly PendingCloudAttachment[]): void {
  for (const file of files)
    if (file.uploaded !== undefined) sentFiles.set(file.uploaded, file);
}

export function returnSentFiles(
  key: string,
  uploads: readonly RemoteControlChatCloudAttachmentRef[] = [],
): void {
  returnFiles(
    key,
    filesToUpload(
      uploads.flatMap((upload) => sentFiles.get(upload) ?? []),
      false,
    ).map((file) => ({ ...file, localId: `${file.localId}-returned` })),
  );
}

export function dropChatDrafts(): void {
  signedIn = null;
  drafts.clear();
  returnedSends.clear();
  returnedFiles.clear();
  firstSends.clear();
  broughtBackFrom.clear();
}

function keepChatDraftsOf(account: string): void {
  if (signedIn === account) return;
  dropChatDrafts();
  signedIn = account;
}

const ChatDraftOwnerContext = createContext<ChatDraftOwner | null>(null);

export function ChatDraftOwnerProvider({
  account,
  computer,
  children,
}: ChatDraftOwner & { readonly children?: ReactNode }): JSX.Element {
  useLayoutEffect(() => keepChatDraftsOf(account), [account]);
  const owner = useMemo(() => ({ account, computer }), [account, computer]);
  return createElement(
    ChatDraftOwnerContext.Provider,
    { value: owner },
    children,
  );
}

export function useChatDraftKey(): (chatId: string) => string {
  const owner = useContext(ChatDraftOwnerContext);
  return useCallback(
    (chatId) => (owner === null ? chatId : chatDraftKey(owner, chatId)),
    [owner],
  );
}
