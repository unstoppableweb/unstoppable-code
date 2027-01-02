import type { Descendant } from 'slate';
import { Element, Text } from 'slate';
import { useSyncExternalStore } from 'react';
import { z } from 'zod';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { CHAT_DRAFT_MAX_CHARS, sanitizeChatDraft } from './chatDraftStorage';
import { draftHasContent } from './chat-draft-content';
import { isRemoteWindow } from '@/client/relay-call';
import { namesPairedComputer } from './paired-storage';
import { registerPairedTeardown } from './paired-teardown';

const PREFIX = 'canopy:prompt-stash:v1:';
const VERSION = 1;

export const PROMPT_STASH_MAX_ENTRIES = 50;
export const PROMPT_STASH_BUDGET_CHARS = 2 * 1024 * 1024;

export interface PromptStashEntry {
  readonly id: string;
  readonly savedAt: number;
  readonly content: Descendant[];
}

export type PromptStashResult =
  | 'stashed'
  | 'empty'
  | 'full'
  | 'too-large'
  | 'failed';

const ContentSchema = z.custom<Descendant[]>(
  (value) =>
    Array.isArray(value) &&
    value.every(
      (node: unknown) =>
        (Element.isElement(node) &&
          (node.type === 'paragraph' || node.type === 'file-reference')) ||
        Text.isText(node),
    ),
);

const EntrySchema = z.object({
  id: z.string().min(1),
  savedAt: z.number(),
  content: ContentSchema,
});

const StoredSchema = z.object({
  v: z.literal(VERSION),
  scope: z.string().optional(),
  entries: z.array(z.unknown()),
});

const NO_ENTRIES: readonly PromptStashEntry[] = Object.freeze([]);

interface MemoryStash {
  readonly scope: string | undefined;
  readonly entries: readonly PromptStashEntry[];
}

const memoryStashes = new Map<string, MemoryStash>();
const cache = new Map<string, readonly PromptStashEntry[]>();
const listeners = new Set<() => void>();

function storageKey(chatId: string): string {
  return PREFIX + chatId;
}

function memoryOnly(chatId: string): boolean {
  return namesPairedComputer(chatId) || isRemoteWindow();
}

export function promptStashScope(
  projectId: string,
  worktreeId: string,
): string {
  return `${projectId}/${worktreeId}`;
}

function notify(): void {
  cache.clear();
  for (const listener of listeners) listener();
}

function parseEntries(raw: string): readonly PromptStashEntry[] {
  const stored = StoredSchema.safeParse(JSON.parse(raw));
  if (!stored.success) return NO_ENTRIES;
  const entries: PromptStashEntry[] = [];
  for (const value of stored.data.entries) {
    const entry = EntrySchema.safeParse(value);
    if (!entry.success) continue;
    entries.push({
      id: entry.data.id,
      savedAt: entry.data.savedAt,
      content: sanitizeChatDraft(entry.data.content),
    });
  }
  return entries;
}

function merge(
  first: readonly PromptStashEntry[],
  added: readonly PromptStashEntry[] = NO_ENTRIES,
): readonly PromptStashEntry[] {
  const ids = new Set(first.map(({ id }) => id));
  return [...first, ...added.filter(({ id }) => !ids.has(id))];
}

function readStored(chatId: string): readonly PromptStashEntry[] {
  if (memoryOnly(chatId))
    return memoryStashes.get(chatId)?.entries ?? NO_ENTRIES;
  let raw: string | null;
  try {
    raw = localStorage.getItem(storageKey(chatId));
  } catch (error) {
    reportClientAppError(error);
    return NO_ENTRIES;
  }
  if (raw === null) return NO_ENTRIES;
  try {
    return parseEntries(raw);
  } catch (error) {
    reportClientAppError(error);
    return NO_ENTRIES;
  }
}

export function readPromptStash(chatId: string): readonly PromptStashEntry[] {
  const cached = cache.get(chatId);
  if (cached) return cached;
  const entries = merge(readStored(chatId), memoryStashes.get(chatId)?.entries);
  cache.set(chatId, entries);
  return entries;
}

function serialize(
  entries: readonly PromptStashEntry[],
  scope: string | undefined,
): string {
  return JSON.stringify({
    v: VERSION,
    ...(scope === undefined ? {} : { scope }),
    entries,
  });
}

function storedScope(key: string): string | undefined {
  const raw = localStorage.getItem(key);
  if (raw === null) return undefined;
  try {
    const stored = StoredSchema.safeParse(JSON.parse(raw));
    return stored.success ? stored.data.scope : undefined;
  } catch (error) {
    reportClientAppError(error);
    return undefined;
  }
}

function otherStashesSize(key: string | null): number {
  let total = 0;
  for (let index = 0; index < localStorage.length; index += 1) {
    const otherKey = localStorage.key(index);
    if (otherKey === null || otherKey === key || !otherKey.startsWith(PREFIX))
      continue;
    total += otherKey.length + (localStorage.getItem(otherKey)?.length ?? 0);
  }
  return total;
}

function storedStashesSize(): number {
  try {
    return otherStashesSize(null);
  } catch (error) {
    reportClientAppError(error);
    return 0;
  }
}

function otherMemoryStashesSize(chatId: string): number {
  let total = 0;
  for (const [otherId, stash] of memoryStashes) {
    if (otherId !== chatId) total += JSON.stringify(stash.entries).length;
  }
  return total;
}

function writeStash(
  chatId: string,
  entries: readonly PromptStashEntry[],
  scope?: string,
  checkBudget = true,
): 'written' | 'too-large' | 'failed' {
  if (memoryOnly(chatId)) {
    const size = JSON.stringify(entries).length;
    const before = JSON.stringify(
      memoryStashes.get(chatId)?.entries ?? [],
    ).length;
    if (
      checkBudget &&
      size > before &&
      otherMemoryStashesSize(chatId) + storedStashesSize() + size >
        PROMPT_STASH_BUDGET_CHARS
    )
      return 'too-large';
    if (entries.length === 0) memoryStashes.delete(chatId);
    else
      memoryStashes.set(chatId, {
        scope: scope ?? memoryStashes.get(chatId)?.scope,
        entries,
      });
    notify();
    return 'written';
  }
  const key = storageKey(chatId);
  try {
    if (entries.length === 0) {
      localStorage.removeItem(key);
    } else {
      const value = serialize(entries, scope ?? storedScope(key));
      if (
        checkBudget &&
        value.length > (localStorage.getItem(key)?.length ?? 0) &&
        otherStashesSize(key) +
          otherMemoryStashesSize(chatId) +
          key.length +
          value.length >
          PROMPT_STASH_BUDGET_CHARS
      )
        return 'too-large';
      localStorage.setItem(key, value);
    }
    memoryStashes.delete(chatId);
  } catch (error) {
    reportClientAppError(error);
    return 'failed';
  } finally {
    cache.delete(chatId);
  }
  notify();
  return 'written';
}

function newEntryId(): string {
  return crypto.randomUUID();
}

export function stashPrompt(
  chatId: string,
  draft: readonly Descendant[],
  scope?: string,
): PromptStashResult {
  const content = sanitizeChatDraft(draft);
  if (!draftHasContent(content)) return 'empty';
  cache.delete(chatId);
  const current = readPromptStash(chatId);
  if (current.length >= PROMPT_STASH_MAX_ENTRIES) return 'full';
  const entry: PromptStashEntry = {
    id: newEntryId(),
    savedAt: Date.now(),
    content,
  };
  if (JSON.stringify(entry).length > CHAT_DRAFT_MAX_CHARS) return 'too-large';
  const result = writeStash(chatId, [entry, ...current], scope);
  return result === 'written' ? 'stashed' : result;
}

export function takePromptStashEntry(
  chatId: string,
  entryId: string,
): PromptStashEntry | null {
  cache.delete(chatId);
  const current = readPromptStash(chatId);
  const entry = current.find((candidate) => candidate.id === entryId);
  if (!entry) return null;
  writeStash(
    chatId,
    current.filter((candidate) => candidate.id !== entryId),
  );
  return entry;
}

export function deletePromptStashEntry(
  chatId: string,
  entryId: string,
): boolean {
  cache.delete(chatId);
  const current = readPromptStash(chatId);
  if (!current.some((candidate) => candidate.id === entryId)) return true;
  return (
    writeStash(
      chatId,
      current.filter((candidate) => candidate.id !== entryId),
    ) === 'written'
  );
}

export function removePromptStash(chatId: string): void {
  writeStash(chatId, NO_ENTRIES);
}

export function takePromptStash(chatId: string): readonly PromptStashEntry[] {
  cache.delete(chatId);
  const entries = readPromptStash(chatId);
  removePromptStash(chatId);
  return entries;
}

export function returnPromptStash(
  chatId: string,
  entries: readonly PromptStashEntry[],
  scope: string,
): void {
  cache.delete(chatId);
  const current = readPromptStash(chatId);
  const missing = entries.filter(
    ({ id }) => !current.some((entry) => entry.id === id),
  );
  if (missing.length > 0)
    writeStash(chatId, [...current, ...missing], scope, false);
}

export function movePromptStash(
  from: string,
  to: string,
  scope: string,
  relocate = (content: Descendant[]): Descendant[] => content,
): void {
  cache.clear();
  const old = readPromptStash(from);
  if (old.length === 0) return;
  const entries = merge(
    readPromptStash(to),
    old.map((entry) => ({ ...entry, content: relocate(entry.content) })),
  );
  writeStash(to, entries, scope, false);
  const stored = readStored(to);
  const missing = merge(stored, entries).slice(stored.length);
  if (missing.length === 0) {
    removePromptStash(from);
    return;
  }
  reportClientAppError(new Error("Couldn't store the moved prompts."));
  writeStash(from, old, '', false);
  memoryStashes.set(to, { scope, entries: missing });
  notify();
}

export function rebindPromptStashScope(
  projectId: string,
  fromWorktreeId: string,
  toWorktreeId: string | null,
): boolean {
  const from = promptStashScope(projectId, fromWorktreeId);
  const to =
    toWorktreeId === null ? '' : promptStashScope(projectId, toWorktreeId);
  let moved = true;
  cache.clear();
  for (const chatId of chatIdsWhere((scope) => scope === from)) {
    if (writeStash(chatId, readPromptStash(chatId), to, false) === 'written')
      continue;
    const held = memoryStashes.get(chatId);
    const kept = readStored(chatId);
    if (kept.length === 0 || writeStash(chatId, kept, to, false) !== 'written')
      moved = false;
    if (held) memoryStashes.set(chatId, { ...held, scope: to });
    notify();
  }
  return moved;
}

export function hasPromptStashForScope(
  projectId: string,
  worktreeId: string,
): boolean {
  const wanted = promptStashScope(projectId, worktreeId);
  return chatIdsWhere((scope) => scope === wanted).length > 0;
}

export function removePromptStashesForScope(
  projectId: string,
  worktreeId: string,
): void {
  removeStashesWhere(
    (scope) => scope === promptStashScope(projectId, worktreeId),
  );
}

export function removePromptStashesForProject(projectId: string): void {
  const prefix = promptStashScope(projectId, '');
  removeStashesWhere(
    (scope) => scope !== undefined && scope.startsWith(prefix),
  );
}

function chatIdsWhere(
  matches: (scope: string | undefined) => boolean,
): string[] {
  const chatIds: string[] = [];
  for (const [chatId, stash] of memoryStashes)
    if (matches(stash.scope)) chatIds.push(chatId);
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key?.startsWith(PREFIX) === true && matches(storedScope(key)))
        chatIds.push(key.slice(PREFIX.length));
    }
  } catch (error) {
    reportClientAppError(error);
  }
  return chatIds;
}

function removeStashesWhere(
  matches: (scope: string | undefined) => boolean,
): void {
  for (const chatId of chatIdsWhere(matches)) removePromptStash(chatId);
}

function inlineText(nodes: readonly Descendant[]): string {
  return nodes
    .map((node) => {
      if (Text.isText(node)) return node.text;
      if (node.type === 'file-reference') return ` @${node.displayPath} `;
      return inlineText(node.children);
    })
    .join('');
}

export function promptStashPreview(entry: PromptStashEntry): string {
  return entry.content
    .map((node) => inlineText([node]))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

let storageListenerInstalled = false;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!storageListenerInstalled && typeof window !== 'undefined') {
    storageListenerInstalled = true;
    window.addEventListener('storage', (event) => {
      if (event.key === null || event.key.startsWith(PREFIX)) notify();
    });
  }
  return (): void => {
    listeners.delete(listener);
  };
}

export function usePromptStash(
  chatId: string | undefined,
): readonly PromptStashEntry[] {
  return useSyncExternalStore(subscribe, () =>
    chatId === undefined ? NO_ENTRIES : readPromptStash(chatId),
  );
}

registerPairedTeardown('prompt stash', (drops) => {
  let changed = false;
  const remote = isRemoteWindow();
  for (const chatId of Array.from(memoryStashes.keys())) {
    if (!remote && !drops(chatId)) continue;
    memoryStashes.delete(chatId);
    changed = true;
  }
  if (changed) notify();
});
