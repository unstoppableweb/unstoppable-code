import { join } from 'node:path';
import {
  buildChatSearchDoc,
  type ChatSearchDoc,
  type TrackedPlanIndexEntry,
} from '@canopy/core-runtime/node/chat/search/indexer';
import type { TrackedPlanReviewStatus } from '@canopy/core-runtime/node/chat/search/types';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import { COWORK_HOME_WORKTREE_ID } from '@canopy/protocol/chat-targets';
import { readDaemonArchivedChatEntry } from './chat-host-ports';

export interface ConfinedSearchSourceReader {
  readText(segments: readonly string[]): Promise<string | null>;
  list(
    segments: readonly string[],
    kind: 'file' | 'directory',
  ): Promise<readonly string[] | null>;
}

const SCOPE_FAMILIES = ['chats', 'chat-archives', 'chat-storage-manifests'];

export async function listRowlessChatScopeKeys(
  reader: ConfinedSearchSourceReader,
  chatRoot: readonly string[],
): Promise<readonly string[]> {
  const keys = new Set<string>();
  for (const family of SCOPE_FAMILIES) {
    for (const name of (await reader.list([...chatRoot, family], 'file')) ??
      []) {
      if (!name.endsWith('.json') || name.startsWith('plan-explore-chats-'))
        continue;
      keys.add(name.slice(0, -'.json'.length));
    }
  }
  return [...keys].sort();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const PLAN_REVIEW_STATUSES: readonly TrackedPlanReviewStatus[] = [
  'pending',
  'approved',
  'dismissed',
];

export async function readTrackedPlansForIndex(
  reader: ConfinedSearchSourceReader,
  workspaceId: string,
  storageKey: string,
): Promise<TrackedPlanIndexEntry[] | null> {
  const raw = await reader.readText([
    'workspaces',
    workspaceId,
    'plans',
    `${storageKey}.json`,
  ]);
  if (raw === null) return null;
  const parsed: unknown = JSON.parse(raw);
  const plans = isRecord(parsed) ? parsed.plans : undefined;
  if (!Array.isArray(plans)) throw new Error('Invalid tracked plans file.');
  const entries: TrackedPlanIndexEntry[] = [];
  for (const plan of plans as unknown[]) {
    if (
      !isRecord(plan) ||
      typeof plan.id !== 'string' ||
      typeof plan.title !== 'string' ||
      typeof plan.content !== 'string'
    )
      continue;
    const reviewStatus = PLAN_REVIEW_STATUSES.find(
      (status) => status === plan.reviewStatus,
    );
    entries.push({
      id: plan.id,
      title: plan.title,
      content: plan.content,
      ...(typeof plan.hidden === 'boolean' && { hidden: plan.hidden }),
      ...(typeof plan.createdAt === 'string' && { createdAt: plan.createdAt }),
      ...(typeof plan.updatedAt === 'string' && { updatedAt: plan.updatedAt }),
      ...(reviewStatus && { reviewStatus }),
    });
  }
  return entries;
}

export type CoworkArchiveRead = {
  readonly chatId: string;
  readonly doc: ChatSearchDoc | null | undefined;
};

export async function readCoworkArchivesForIndex(
  reader: ConfinedSearchSourceReader,
  dataRoot: string,
  workspaceId: string,
  ownership: readonly StorageOwnershipRow[],
): Promise<readonly CoworkArchiveRead[]> {
  const history = ['workspaces', workspaceId, 'chat-history'];
  const reads: CoworkArchiveRead[] = [];
  for (const chatId of (await reader.list(history, 'directory')) ?? []) {
    try {
      reads.push(
        await readCoworkArchive(reader, dataRoot, history, chatId, ownership),
      );
    } catch {
      reads.push({ chatId, doc: undefined });
    }
  }
  return reads;
}

export async function isCoworkArchiveRetained(
  reader: ConfinedSearchSourceReader,
  dataRoot: string,
  workspaceId: string,
  chatId: string,
  ownership: readonly StorageOwnershipRow[],
): Promise<boolean> {
  const history = ['workspaces', workspaceId, 'chat-history'];
  if (!((await reader.list(history, 'directory')) ?? []).includes(chatId))
    return false;
  const read = await readCoworkArchive(
    reader,
    dataRoot,
    history,
    chatId,
    ownership,
  );
  return read.doc !== null;
}

async function readCoworkArchive(
  reader: ConfinedSearchSourceReader,
  dataRoot: string,
  history: readonly string[],
  chatId: string,
  ownership: readonly StorageOwnershipRow[],
): Promise<CoworkArchiveRead> {
  const rawMeta = await reader.readText([...history, chatId, 'meta.json']);
  const parsed: unknown = rawMeta === null ? null : JSON.parse(rawMeta);
  if (parsed !== null && (!isRecord(parsed) || parsed.version !== 1))
    throw new Error('Invalid cowork archive metadata.');
  const meta = parsed;
  const directory = join(dataRoot, ...history, chatId);
  const archived = await readDaemonArchivedChatEntry(
    directory,
    chatId,
    ownership,
  );
  const text = (key: string): string | undefined => {
    const value = meta?.[key];
    return typeof value === 'string' ? value : undefined;
  };
  if (!archived && meta?.archived !== true) return { chatId, doc: null };
  const createdAt =
    text('createdAt') ?? archived?.tab.createdAt ?? new Date(0).toISOString();
  const tab: Parameters<typeof buildChatSearchDoc>[3] = {
    ...(archived?.tab ?? {
      id: chatId,
      messages: [],
      createdAt,
      title: text('description') ?? chatId,
    }),
    ...Object.fromEntries(
      ['title', 'description', 'providerType'].flatMap((key) =>
        text(key) === undefined ? [] : [[key, text(key)]],
      ),
    ),
  };
  return {
    chatId,
    doc: buildChatSearchDoc(
      history[1],
      COWORK_HOME_WORKTREE_ID,
      'cowork-archive',
      tab,
      text('archivedAt') ?? archived?.archivedAt ?? createdAt,
    ),
  };
}
