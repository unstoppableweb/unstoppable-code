import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { PersistedChatTab } from '@canopy/agent-transcript/chat-state/types';
import type { AgentProviderType } from '@canopy/protocol/agent-providers';
import { ChatStorageV2 } from './storage/chat-storage-v2';
import { LegacyChatInput } from './state/lib/legacy-chat-input';
import { isErrnoException, isRecord } from '../type-guards';

/*
 * CAN-9908 W-1: the read side of the legacy standalone (cowork) history
 * index, `workspaces/{id}/derived/history-index.json`. Only plain reads live
 * here; the host resolves every path and still writes the index file.
 */

export interface HistoryArchiveSnapshot {
  version: 1;
  chatId: string;
  archivedAt: string;
  tab: PersistedChatTab;
}

/** A legacy `conversation.json` archive snapshot (desktop open path too). */
export function isHistoryArchiveSnapshot(
  value: unknown,
): value is HistoryArchiveSnapshot {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.projectId === 'string' &&
    typeof value.chatId === 'string' &&
    typeof value.archivedAt === 'string' &&
    isRecord(value.tab)
  );
}

/** Catalog projection of one archived cowork chat: metadata only, no rows. */
export interface StandaloneArchiveListing {
  archivedAt: string;
  title: string;
  createdAt: string;
  providerType?: AgentProviderType;
  messageCount: number;
}

/** The `chat-history/{chatId}/meta.json` fields the history index reads. */
export interface HistoryChatMeta {
  title?: string;
  description: string;
  createdAt: string;
  messageCount?: number;
  lastMessageAt?: string;
  providerType?: AgentProviderType;
  archived?: boolean;
  archivedAt?: string;
}

/** One history index row (desktop `StandaloneArchiveListEntry`). */
export interface HistoryIndexEntry {
  chatId: string;
  title: string;
  summaryPreview?: string;
  createdAt: string;
  archivedAt: string;
  messageCount: number;
  providerType?: AgentProviderType;
  hasConversationSnapshot: boolean;
  legacySummaryOnly: boolean;
}

/**
 * Read-only listing for bulk callers (history index rebuild, retention
 * gating). It never admits or migrates the archive: a v2 archive answers from
 * its archive index, a legacy `conversation.json` is parsed with the message
 * rows spilled to temp scratch. Missing archives are `null`; corrupt ones
 * throw so callers cannot mistake damage for absence.
 */
export async function readHistoryArchiveListing(
  chatId: string,
  filePath: string,
): Promise<StandaloneArchiveListing | null> {
  const store = new ChatStorageV2(dirname(filePath), chatId, [filePath]);
  if ((await store.authority()) === 'v2') {
    const { archive } = await store.indexes();
    const entry = archive.archived.find((entry) => entry.tab.id === chatId);
    if (!entry) throw new Error('Standalone archive index is missing its chat');
    return {
      archivedAt: entry.archivedAt,
      title: entry.tab.title,
      createdAt: entry.tab.createdAt,
      ...(entry.tab.providerType
        ? { providerType: entry.tab.providerType }
        : {}),
      messageCount: entry.tab.transcript.messageCount ?? 0,
    };
  }
  try {
    await stat(filePath);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return null;
    throw error;
  }
  const scratch = await mkdtemp(join(tmpdir(), 'canopy-history-listing-'));
  let input: LegacyChatInput | undefined;
  try {
    input = await LegacyChatInput.create(scratch);
    const parsed = await input.snapshot(filePath);
    if (
      !isHistoryArchiveSnapshot(parsed) ||
      parsed.chatId !== chatId ||
      parsed.tab.id !== chatId ||
      !Array.isArray(parsed.tab.messages)
    )
      throw new Error(`Invalid standalone archive snapshot: ${filePath}`);
    return {
      archivedAt: parsed.archivedAt,
      title: parsed.tab.title,
      createdAt: parsed.tab.createdAt,
      ...(parsed.tab.providerType
        ? { providerType: parsed.tab.providerType }
        : {}),
      messageCount:
        parsed.tab.transcript?.messageCount ??
        input.messages(parsed.tab.messages).size,
    };
  } finally {
    await input?.close();
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Strict metadata reader used when a failed read must preserve indexed data. */
export async function readHistoryChatMetaFile<T>(
  filePath: string,
  isMeta: (value: unknown) => value is T,
): Promise<T | null> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return null;
    throw error;
  }
  const parsed: unknown = JSON.parse(raw);
  if (!isMeta(parsed)) {
    throw new Error(`Invalid standalone chat metadata: ${filePath}`);
  }
  return parsed;
}

function trimSummaryPreview(summary: string): string | undefined {
  const trimmed = summary.replace(/\s+/g, ' ').trim();
  if (!trimmed) return undefined;
  return trimmed.length > 240 ? `${trimmed.slice(0, 237)}...` : trimmed;
}

function shouldIndexHistoryEntry(
  meta: HistoryChatMeta | null,
  snapshot: StandaloneArchiveListing | null,
): boolean {
  if (!meta && !snapshot) {
    return false;
  }

  return snapshot !== null || meta?.archived === true;
}

function getHistoryTitle(
  chatId: string,
  meta: HistoryChatMeta | null,
  snapshot: StandaloneArchiveListing | null,
): string {
  return snapshot?.title || meta?.title || meta?.description || chatId;
}

function getHistoryCreatedAt(
  meta: HistoryChatMeta | null,
  snapshot: StandaloneArchiveListing | null,
): string {
  return snapshot?.createdAt || meta?.createdAt || new Date().toISOString();
}

function getHistoryArchivedAt(
  meta: HistoryChatMeta | null,
  snapshot: StandaloneArchiveListing | null,
): string {
  return (
    snapshot?.archivedAt ||
    meta?.archivedAt ||
    meta?.lastMessageAt ||
    meta?.createdAt ||
    new Date().toISOString()
  );
}

function getHistoryMessageCount(
  meta: HistoryChatMeta | null,
  snapshot: StandaloneArchiveListing | null,
): number {
  return snapshot?.messageCount ?? meta?.messageCount ?? 0;
}

function getOptionalHistoryFields(
  meta: HistoryChatMeta | null,
  snapshot: StandaloneArchiveListing | null,
  summary: string,
): Partial<Pick<HistoryIndexEntry, 'providerType' | 'summaryPreview'>> {
  const fields: Partial<
    Pick<HistoryIndexEntry, 'providerType' | 'summaryPreview'>
  > = {};
  const summaryPreview = trimSummaryPreview(summary);
  const providerType = snapshot?.providerType || meta?.providerType;

  if (summaryPreview) {
    fields.summaryPreview = summaryPreview;
  }
  if (providerType) {
    fields.providerType = providerType;
  }

  return fields;
}

/** Chat ids under a `chat-history` root; a missing or unreadable root is []. */
export async function listHistoryChatIdsIn(
  historyDir: string,
): Promise<string[]> {
  try {
    const dirents = await readdir(historyDir, { withFileTypes: true });
    return dirents
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/**
 * One history index row from the host-bound reads of one archived chat
 * (paths already resolved). Listing is a catalog read: `readListing` never
 * admits or migrates the archive; migration stays on the host's explicit
 * open path. Positional on purpose: object keys survive minification and
 * this ships in the Electron main bundle.
 */
export async function buildHistoryEntry(
  chatId: string,
  readMeta: () => Promise<HistoryChatMeta | null>,
  readListing: () => Promise<StandaloneArchiveListing | null>,
  readSummary: () => Promise<string>,
): Promise<HistoryIndexEntry | null> {
  const [meta, snapshot, summary] = await Promise.all([
    readMeta(),
    readListing().catch(() => null),
    readSummary(),
  ]);

  if (!shouldIndexHistoryEntry(meta, snapshot)) {
    return null;
  }

  return {
    chatId,
    title: getHistoryTitle(chatId, meta, snapshot),
    ...getOptionalHistoryFields(meta, snapshot, summary),
    createdAt: getHistoryCreatedAt(meta, snapshot),
    archivedAt: getHistoryArchivedAt(meta, snapshot),
    messageCount: getHistoryMessageCount(meta, snapshot),
    hasConversationSnapshot: snapshot !== null,
    legacySummaryOnly: snapshot === null,
  };
}
