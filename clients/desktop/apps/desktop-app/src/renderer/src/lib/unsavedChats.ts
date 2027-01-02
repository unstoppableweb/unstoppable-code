import { create } from 'zustand';
import { z } from 'zod';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { CreateTabTarget } from '@/stores/chat/types';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { rendererSurface } from './rendererSurface';
import { reportRendererConsoleError } from './renderer-error-logging';
import { isGuestSignIn } from './stoppedSendCopies';

const PREFIX = 'canopy:unsaved-chat:v1:';
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export type UnsavedChat = CreateTabTarget & { id: string };

const RecordSchema = z.object({
  surface: z.string(),
  owner: z.string().min(1),
  createdAt: z.number(),
  chat: z.custom<UnsavedChat>(
    (value) =>
      z
        .object({
          projectId: z.string().min(1),
          worktreeId: z.string().min(1),
          id: z.string().min(1),
          title: z.string().optional(),
          model: z.string().optional(),
          thinkingLevel: z.string().optional(),
          interfaceMode: z.string().optional(),
          modelConfig: z.object({}).optional(),
          pluginSelections: z.object({}).optional(),
          selectedRepoId: z.string().optional(),
          deferredToolsAllowed: z.boolean().optional(),
          planMode: z.boolean().optional(),
          approvalMode: z.enum(['ask', 'auto', 'full-access']).optional(),
        })
        .safeParse(value).success,
  ),
});
type UnsavedChatRecord = z.infer<typeof RecordSchema>;

interface OpenUnsavedChat {
  epoch: number;
  readonly createdAt: number;
  chat: UnsavedChat;
  raw?: string;
}

const openChats = new Map<string, OpenUnsavedChat>();

type Copy = 'chat' | 'draft';

const useCopies = create<{
  readonly missing: Readonly<Record<string, readonly Copy[]>>;
  readonly written: ReadonlySet<string>;
}>(() => ({ missing: {}, written: new Set<string>() }));

export const useUnsavedChatCopy = (
  chatId: string | undefined,
): 'kept' | 'missing' | undefined =>
  useCopies(({ missing, written }) => {
    if (chatId === undefined) return undefined;
    if (missing[chatId] !== undefined) return 'missing';
    return written.has(chatId) ? 'kept' : undefined;
  });

export const hasUnsavedChatCopy = (chatId: string): boolean =>
  useCopies.getState().written.has(chatId);

function noteWritten(chatId: string, kept: boolean): void {
  useCopies.setState(({ written }) => {
    if (written.has(chatId) === kept) return {};
    const next = new Set(written);
    if (kept) next.add(chatId);
    else next.delete(chatId);
    return { written: next };
  });
}

function noteCopy(chatId: string, copy: Copy, kept: boolean): void {
  useCopies.setState((state) => {
    const before = state.missing[chatId] ?? [];
    if (before.includes(copy) !== kept) return state;
    const after = kept
      ? before.filter((entry) => entry !== copy)
      : [...before, copy];
    const missing = { ...state.missing };
    if (after.length > 0) missing[chatId] = after;
    else delete missing[chatId];
    return { missing };
  });
}

export function noteUnsavedChatDraft(chatId: string, kept: boolean): void {
  if (openChats.has(chatId)) noteCopy(chatId, 'draft', kept);
}

const DAMAGED_RECORD = 'An unsaved chat record could not be read';

const damagedReported = new Set<string>();

function isFirstDamage(key: string): boolean {
  if (damagedReported.has(key)) return false;
  damagedReported.add(key);
  reportRendererConsoleError(DAMAGED_RECORD);
  return true;
}

function parseRecord(
  key: string,
  raw: string | null,
): UnsavedChatRecord | undefined {
  if (raw === null) return undefined;
  try {
    const { data } = RecordSchema.safeParse(JSON.parse(raw));
    if (!data && isFirstDamage(key))
      reportClientAppError(new Error(DAMAGED_RECORD));
    return data;
  } catch {
    if (isFirstDamage(key)) reportClientAppError(new Error(DAMAGED_RECORD));
    return undefined;
  }
}

function storedRecords(): {
  readonly key: string;
  readonly record: UnsavedChatRecord;
}[] {
  const found: { key: string; record: UnsavedChatRecord }[] = [];
  const stale: string[] = [];
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key?.startsWith(PREFIX)) continue;
      const record = parseRecord(key, localStorage.getItem(key));
      if (!record) continue;
      if (Date.now() - record.createdAt < MAX_AGE_MS)
        found.push({ key, record });
      else stale.push(key);
    }
    for (const key of stale) localStorage.removeItem(key);
  } catch (error) {
    reportClientAppError(error);
  }
  return found.sort((a, b) => a.record.createdAt - b.record.createdAt);
}

function writeRecord(chatId: string, entry: OpenUnsavedChat): void {
  const { accountEpoch, identityGeneration, messageOwner } =
    useWorkspaceContextStore.getState();
  if (entry.epoch !== accountEpoch) return;
  if (identityGeneration === null || messageOwner === undefined) {
    noteCopy(chatId, 'chat', false);
    return;
  }
  const record: UnsavedChatRecord = {
    surface: rendererSurface(),
    owner: messageOwner,
    createdAt: entry.createdAt,
    chat: entry.chat,
  };
  const raw = JSON.stringify(record);
  if (raw === entry.raw) return;
  try {
    localStorage.setItem(PREFIX + chatId, raw);
    entry.raw = raw;
    noteCopy(chatId, 'chat', true);
    noteWritten(chatId, true);
  } catch (error) {
    reportClientAppError(error);
    noteCopy(chatId, 'chat', false);
  }
}

export function keepUnsavedChat(chat: UnsavedChat): void {
  const entry = openChats.get(chat.id) ?? {
    epoch: useWorkspaceContextStore.getState().accountEpoch,
    createdAt:
      parseRecord(PREFIX + chat.id, readRaw(chat.id))?.createdAt ?? Date.now(),
    chat,
  };
  entry.chat = chat;
  openChats.set(chat.id, entry);
  writeRecord(chat.id, entry);
}

function readRaw(chatId: string): string | null {
  try {
    return localStorage.getItem(PREFIX + chatId);
  } catch (error) {
    reportClientAppError(error);
    return null;
  }
}

export function forgetUnsavedChat(chatId: string): void {
  if (!openChats.delete(chatId)) return;
  noteCopy(chatId, 'chat', true);
  noteCopy(chatId, 'draft', true);
  noteWritten(chatId, false);
  try {
    localStorage.removeItem(PREFIX + chatId);
  } catch (error) {
    reportClientAppError(error);
  }
}

export function unsavedChatsIn(
  projectId: string,
  worktreeId: string,
): readonly UnsavedChat[] {
  const { identityGeneration, messageOwner } =
    useWorkspaceContextStore.getState();
  if (identityGeneration === null || messageOwner === undefined) return [];
  return storedRecords().flatMap(({ record: { surface, owner, chat } }) =>
    surface === rendererSurface() &&
    owner === messageOwner &&
    chat.projectId === projectId &&
    chat.worktreeId === worktreeId
      ? [chat]
      : [],
  );
}

function moveRecords(from: string, to: string): void {
  for (const { key, record } of storedRecords()) {
    if (record.owner !== from) continue;
    try {
      localStorage.setItem(key, JSON.stringify({ ...record, owner: to }));
    } catch (error) {
      reportClientAppError(error);
    }
  }
}

useWorkspaceContextStore.subscribe((current, previous) => {
  const { messageOwner } = current;
  if (messageOwner === undefined) return;
  if (current.accountEpoch === previous.accountEpoch) {
    if (messageOwner === previous.messageOwner) return;
    if (current.messageOwnerEnrichedFrom !== undefined)
      moveRecords(current.messageOwnerEnrichedFrom, messageOwner);
  } else {
    if (
      previous.messageOwner === undefined ||
      !isGuestSignIn(previous.messageOwner, messageOwner) ||
      previous.identityGeneration === null ||
      current.identityGeneration !== previous.identityGeneration + 1
    )
      return;
    moveRecords(previous.messageOwner, messageOwner);
    for (const entry of openChats.values())
      if (entry.epoch === previous.accountEpoch)
        entry.epoch = current.accountEpoch;
  }
  for (const [chatId, entry] of openChats) writeRecord(chatId, entry);
});
