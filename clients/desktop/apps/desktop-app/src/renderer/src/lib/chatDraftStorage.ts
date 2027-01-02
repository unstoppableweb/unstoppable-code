import { Element, Text } from 'slate';
import type { Descendant } from 'slate';
import type { CustomText, FileReferenceElement } from '@canopy/ui-rich/types';
import { richDraftHasContent } from '@canopy/ui-rich/editor/append-draft-text';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { namesPairedComputer } from './paired-storage';
import { registerPairedTeardown } from './paired-teardown';
import { clearTryItDraft, readTryItDraft } from './tryItDraftStorage';

const PREFIX = 'canopy:chat-draft:v1:';
const VERSION = 1;

export const CHAT_DRAFT_MAX_CHARS = 64 * 1024;
export const CHAT_DRAFT_BUDGET_CHARS = 1024 * 1024;
export const CHAT_DRAFT_WRITE_DELAY_MS = 500;

export type StoredChatDraft =
  | { readonly kind: 'none' }
  | { readonly kind: 'draft'; readonly content: Descendant[] }
  | { readonly kind: 'unreadable' };

export type ChatDraftWriteResult = 'saved' | 'removed' | 'failed';

const NONE: StoredChatDraft = { kind: 'none' };
const UNREADABLE: StoredChatDraft = { kind: 'unreadable' };

function isPayloadUrl(value: string): boolean {
  return /^\s*(?:data|blob):/i.test(value);
}

function sanitizeText(node: CustomText): CustomText {
  return { text: node.text };
}

function sanitizeReference(
  node: FileReferenceElement,
): FileReferenceElement | null {
  if (isPayloadUrl(node.absolutePath) || isPayloadUrl(node.displayPath))
    return null;
  return {
    type: 'file-reference',
    displayPath: node.displayPath,
    absolutePath: node.absolutePath,
    ...(node.repoName !== undefined ? { repoName: node.repoName } : {}),
    ...(node.kind !== undefined ? { kind: node.kind } : {}),
    children: [{ text: '' }],
  };
}

function sanitizeInlines(
  children: readonly Descendant[],
): (CustomText | FileReferenceElement)[] {
  const result: (CustomText | FileReferenceElement)[] = [];
  for (const child of children) {
    if (Text.isText(child)) {
      result.push(sanitizeText(child));
    } else if (Element.isElement(child)) {
      if (child.type === 'file-reference') {
        const reference = sanitizeReference(child);
        if (reference) result.push(reference);
      } else {
        result.push(...sanitizeInlines(child.children));
      }
    }
  }
  return result.length === 0 || !Text.isText(result[result.length - 1])
    ? [...result, { text: '' }]
    : result;
}

export function sanitizeChatDraft(
  content: readonly Descendant[],
): Descendant[] {
  const result: Descendant[] = [];
  for (const node of content) {
    if (Text.isText(node)) {
      result.push({ type: 'paragraph', children: [sanitizeText(node)] });
    } else if (Element.isElement(node)) {
      result.push({
        type: 'paragraph',
        children: sanitizeInlines(
          node.type === 'paragraph' ? node.children : [node],
        ),
      });
    }
  }
  return result;
}

function storageKey(chatId: string): string {
  return PREFIX + chatId;
}

function removeKeyQuietly(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch (error) {
    reportClientAppError(error);
  }
}

export function isDraftContent(value: unknown): value is Descendant[] {
  return (
    Array.isArray(value) &&
    value.every(
      (node: unknown) =>
        (Element.isElement(node) &&
          (node.type === 'paragraph' || node.type === 'file-reference')) ||
        Text.isText(node),
    )
  );
}

export function readChatDraft(chatId: string): StoredChatDraft {
  if (namesPairedComputer(chatId)) {
    removeKeyQuietly(storageKey(chatId));
    return NONE;
  }
  let raw: string | null;
  try {
    raw = localStorage.getItem(storageKey(chatId));
  } catch (error) {
    reportClientAppError(error);
    return NONE;
  }
  if (raw === null) return NONE;
  try {
    const value: unknown = JSON.parse(raw);
    if (
      typeof value !== 'object' ||
      value === null ||
      !('v' in value) ||
      value.v !== VERSION ||
      !('savedAt' in value) ||
      typeof value.savedAt !== 'number' ||
      !('content' in value) ||
      !isDraftContent(value.content)
    )
      return UNREADABLE;
    const content = sanitizeChatDraft(value.content);
    return richDraftHasContent(content) ? { kind: 'draft', content } : NONE;
  } catch (error) {
    reportClientAppError(error);
    return UNREADABLE;
  }
}

export function readStoredTabDraft(chatId: string): StoredChatDraft {
  if (namesPairedComputer(chatId)) return readChatDraft(chatId);
  const tryIt = readTryItDraft(chatId);
  if (tryIt) return { kind: 'draft', content: tryIt.content };
  return readChatDraft(chatId);
}

const SAVED_AT = /^\{"v":\d+,"savedAt":(\d+),/;

function makeRoom(key: string, needed: number): void {
  const others: { key: string; size: number; savedAt: number }[] = [];
  let total = 0;
  for (let index = 0; index < localStorage.length; index += 1) {
    const otherKey = localStorage.key(index);
    if (otherKey === null || otherKey === key || !otherKey.startsWith(PREFIX))
      continue;
    const value = localStorage.getItem(otherKey) ?? '';
    const size = otherKey.length + value.length;
    total += size;
    others.push({
      key: otherKey,
      size,
      savedAt: Number(SAVED_AT.exec(value)?.[1] ?? 0),
    });
  }
  if (total + needed <= CHAT_DRAFT_BUDGET_CHARS) return;
  others.sort((a, b) => a.savedAt - b.savedAt);
  for (const other of others) {
    if (total + needed <= CHAT_DRAFT_BUDGET_CHARS) return;
    localStorage.removeItem(other.key);
    total -= other.size;
  }
}

function storedChatDraftValue(sanitized: readonly Descendant[]): string {
  return JSON.stringify({
    v: VERSION,
    savedAt: Date.now(),
    content: sanitized,
  });
}

export function chatDraftFits(content: readonly Descendant[]): boolean {
  return (
    storedChatDraftValue(sanitizeChatDraft(content)).length <=
    CHAT_DRAFT_MAX_CHARS
  );
}

let writeFailureRecorded = false;

export function writeChatDraft(
  chatId: string,
  content: readonly Descendant[],
): ChatDraftWriteResult {
  const key = storageKey(chatId);
  if (namesPairedComputer(chatId)) {
    removeKeyQuietly(key);
    return 'saved';
  }
  const sanitized = sanitizeChatDraft(content);
  if (!richDraftHasContent(sanitized)) {
    removeKeyQuietly(key);
    return 'removed';
  }
  const value = storedChatDraftValue(sanitized);
  if (value.length > CHAT_DRAFT_MAX_CHARS) {
    removeKeyQuietly(key);
    return 'failed';
  }
  try {
    makeRoom(key, key.length + value.length);
    localStorage.setItem(key, value);
    return 'saved';
  } catch (error) {
    if (!writeFailureRecorded) {
      writeFailureRecorded = true;
      reportClientAppError(error);
    }
    removeKeyQuietly(key);
    return 'failed';
  }
}

export function commitChatDraft(
  chatId: string,
  content: readonly Descendant[],
): boolean {
  if (namesPairedComputer(chatId))
    return writeChatDraft(chatId, content) === 'saved';
  const sanitized = sanitizeChatDraft(content);
  if (!richDraftHasContent(sanitized)) return false;
  const value = storedChatDraftValue(sanitized);
  if (value.length > CHAT_DRAFT_MAX_CHARS) return false;
  const key = storageKey(chatId);
  try {
    makeRoom(key, key.length + value.length);
    localStorage.setItem(key, value);
    return true;
  } catch (error) {
    reportClientAppError(error);
    return false;
  }
}

interface PendingWrite {
  readonly timer: ReturnType<typeof setTimeout>;
  readonly content: readonly Descendant[];
  readonly onFailed: (() => void) | undefined;
  readonly onSaved: (() => void) | undefined;
}

const pendingWrites = new Map<string, PendingWrite>();

const typedDrafts = new Map<string, readonly Descendant[]>();

function chatDraftValue(content: readonly Descendant[] | undefined): string {
  const sanitized = sanitizeChatDraft(content ?? []);
  return richDraftHasContent(sanitized) ? JSON.stringify(sanitized) : '';
}

export const isSameChatDraft = (
  one: readonly Descendant[] | undefined,
  other: readonly Descendant[] | undefined,
): boolean => chatDraftValue(one) === chatDraftValue(other);

export function shownChatDraftValue(
  chatId: string,
  loaded: readonly Descendant[] | undefined,
): string {
  return chatDraftValue(
    pendingWrites.get(chatId)?.content ?? typedDrafts.get(chatId) ?? loaded,
  );
}

export function removeOwnChatDrafts(
  chatId: string,
  ...loaded: readonly (readonly Descendant[] | undefined)[]
): void {
  const own = [
    '',
    chatDraftValue(pendingWrites.get(chatId)?.content),
    chatDraftValue(typedDrafts.get(chatId)),
    ...loaded.map(chatDraftValue),
  ];
  cancelChatDraftWrite(chatId);
  const stored = readChatDraft(chatId);
  if (stored.kind === 'draft' && own.includes(chatDraftValue(stored.content)))
    removeKeyQuietly(storageKey(chatId));
  const tryIt = readTryItDraft(chatId);
  if (tryIt && own.includes(chatDraftValue(tryIt.content)))
    clearTryItDraft(chatId);
}

export function removeStoredChatDraft(
  chatId: string,
  content: readonly Descendant[],
): void {
  const stored = readChatDraft(chatId);
  if (stored.kind === 'draft' && isSameChatDraft(stored.content, content))
    removeKeyQuietly(storageKey(chatId));
  const tryIt = readTryItDraft(chatId);
  if (tryIt && isSameChatDraft(tryIt.content, content)) clearTryItDraft(chatId);
}

export type DraftRefusal = 'changed' | 'unsaved';

export function preserveOrdinaryDraft(
  chatId: string,
  draft: readonly Descendant[],
  loaded: readonly Descendant[] | undefined,
): 'kept' | DraftRefusal {
  const pending = pendingWrites.get(chatId);
  if (pending) {
    if (!isSameChatDraft(pending.content, draft)) return 'changed';
    const stored = readStoredTabDraft(chatId);
    if (
      stored.kind === 'unreadable' ||
      (stored.kind === 'draft' &&
        !isSameChatDraft(stored.content, typedDrafts.get(chatId) ?? loaded) &&
        !isSameChatDraft(stored.content, draft))
    )
      return 'changed';
    if (!commitChatDraft(chatId, pending.content)) return 'unsaved';
  }
  cancelChatDraftWrite(chatId);
  return 'kept';
}

function runPendingWrite(chatId: string): void {
  const pending = pendingWrites.get(chatId);
  if (!pending) return;
  clearTimeout(pending.timer);
  pendingWrites.delete(chatId);
  typedDrafts.set(chatId, pending.content);
  if (writeChatDraft(chatId, pending.content) === 'failed')
    pending.onFailed?.();
  else pending.onSaved?.();
}

export function cancelChatDraftWrite(chatId: string): void {
  typedDrafts.delete(chatId);
  const pending = pendingWrites.get(chatId);
  if (!pending) return;
  clearTimeout(pending.timer);
  pendingWrites.delete(chatId);
}

export function cancelSameChatDraftWrite(
  chatId: string,
  content: readonly Descendant[],
): void {
  const pending = pendingWrites.get(chatId);
  if (!pending || !isSameChatDraft(pending.content, content)) return;
  clearTimeout(pending.timer);
  pendingWrites.delete(chatId);
}

export function isWaitingChatDraft(
  chatId: string,
  draft: readonly Descendant[],
): boolean {
  const pending = pendingWrites.get(chatId);
  return pending !== undefined && isSameChatDraft(pending.content, draft);
}

export function scheduleChatDraftWrite(
  chatId: string,
  content: readonly Descendant[],
  onFailed?: () => void,
  onSaved?: () => void,
): void {
  clearTimeout(pendingWrites.get(chatId)?.timer);
  pendingWrites.set(chatId, {
    timer: setTimeout(() => runPendingWrite(chatId), CHAT_DRAFT_WRITE_DELAY_MS),
    content,
    onFailed,
    onSaved,
  });
}

export function flushPendingChatDraftWrites(): void {
  for (const chatId of Array.from(pendingWrites.keys()))
    runPendingWrite(chatId);
}

export function removeChatDraft(chatId: string): void {
  cancelChatDraftWrite(chatId);
  removeKeyQuietly(storageKey(chatId));
}

function removeChatDraftsWhere(matches: (chatId: string) => boolean): void {
  for (const chatId of [...pendingWrites.keys(), ...typedDrafts.keys()])
    if (matches(chatId)) cancelChatDraftWrite(chatId);
  const keys: string[] = [];
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key?.startsWith(PREFIX) && matches(key.slice(PREFIX.length)))
        keys.push(key);
    }
  } catch (error) {
    reportClientAppError(error);
    return;
  }
  for (const key of keys) removeKeyQuietly(key);
}

registerPairedTeardown('chat drafts', (drops) => {
  removeChatDraftsWhere(drops);
});

export function purgeStoredPairedChatDrafts(): void {
  removeChatDraftsWhere(namesPairedComputer);
}

let saveFailureReported = false;

export function claimChatDraftSaveFailureReport(): boolean {
  if (saveFailureReported) return false;
  saveFailureReported = true;
  return true;
}

let quitFlushInstalled = false;

export function installChatDraftQuitFlush(saveOpenDrafts: () => void): void {
  if (quitFlushInstalled || typeof window === 'undefined') return;
  quitFlushInstalled = true;
  const flush = (): void => {
    saveOpenDrafts();
    flushPendingChatDraftWrites();
  };
  window.addEventListener('pagehide', flush);
  window.addEventListener('beforeunload', flush);
}
