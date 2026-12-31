import type { AgentProviderType } from '@canopy/protocol/agent-providers';
import { readTaskCreator, type BotId } from '@canopy/protocol/chat-targets';
import type { CoworkWorkEntrySummary } from '@canopy/protocol/work-entries';
import { isRecord } from '../type-guards';

export interface WorkEntryRegistryRawRow {
  id: string;
  createdAt: string;
  title?: string;
  [field: string]: unknown;
}

export interface WorkEntryRegistryRawFile {
  version: 1;
  entries: WorkEntryRegistryRawRow[];
  firstTaskCommitted?: true;
}

export interface WorkEntryRegistryCodecRow extends WorkEntryRegistryRawRow {
  status?: 'active' | 'done';
  pinned?: true;
  hasUserChanges?: true;
  lastTouchedAt?: string;
  createdBy?: { kind: 'bot'; botId: BotId };
  summary?: CoworkWorkEntrySummary;
}

export interface WorkEntryRegistryCodecFile {
  version: 1;
  entries: WorkEntryRegistryCodecRow[];
  firstTaskCommitted?: true;
}

const SAFE_WORK_ENTRY_ID = /^[a-z0-9][a-z0-9-]*$/;

export function isWorkEntryData(
  value: unknown,
): value is WorkEntryRegistryRawRow {
  if (!isRecord(value) || typeof value.id !== 'string') return false;
  if (!SAFE_WORK_ENTRY_ID.test(value.id)) return false;
  return (
    typeof value.createdAt === 'string' &&
    (value.title === undefined || typeof value.title === 'string')
  );
}

function normalizeWorkEntryStatus(
  value: unknown,
): WorkEntryRegistryCodecRow['status'] {
  return value === 'active' || value === 'done' ? value : undefined;
}

function normalizeIsoTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp)
    ? new Date(timestamp).toISOString()
    : undefined;
}

function isProviderType(value: unknown): value is AgentProviderType {
  return (
    value === 'claude' ||
    value === 'codex' ||
    value === 'ollama' ||
    value === 'opencode'
  );
}

function isUnreadChatRef(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.chatId === 'string' &&
    (value.title === undefined || typeof value.title === 'string') &&
    (value.providerType === undefined || isProviderType(value.providerType)) &&
    (value.preview === undefined || typeof value.preview === 'string') &&
    (value.markedUnread === undefined ||
      typeof value.markedUnread === 'boolean')
  );
}

function isCompactPluginSelections(value: unknown): boolean {
  return (
    isRecord(value) &&
    Array.isArray(value.collectionIds) &&
    Array.isArray(value.skillRefs) &&
    Array.isArray(value.pluginRefs)
  );
}

function isWorkEntryChatSummary(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.title === 'string' &&
    typeof value.createdAt === 'string' &&
    typeof value.lastMessageAt === 'string' &&
    (value.lastMessageRole === undefined ||
      value.lastMessageRole === 'user' ||
      value.lastMessageRole === 'assistant') &&
    (value.description === undefined ||
      typeof value.description === 'string') &&
    (value.providerType === undefined || isProviderType(value.providerType)) &&
    (value.executionHarnessExplicitlyChosen === undefined ||
      typeof value.executionHarnessExplicitlyChosen === 'boolean') &&
    (value.model === undefined || typeof value.model === 'string') &&
    (value.unread === undefined || typeof value.unread === 'boolean') &&
    (value.pluginSelections === undefined ||
      isCompactPluginSelections(value.pluginSelections))
  );
}

function isWorkEntrySummary(value: unknown): value is CoworkWorkEntrySummary {
  return (
    isRecord(value) &&
    value.version === 1 &&
    (value.sourceMtimeNs === undefined ||
      typeof value.sourceMtimeNs === 'string') &&
    (value.backfillFailedAtMs === undefined ||
      Number.isSafeInteger(value.backfillFailedAtMs)) &&
    typeof value.title === 'string' &&
    Number.isInteger(value.chatCount) &&
    Number(value.chatCount) >= 0 &&
    (value.lastMessageAt === undefined ||
      typeof value.lastMessageAt === 'string') &&
    (value.providerType === undefined || isProviderType(value.providerType)) &&
    (value.sharedRun === undefined || isRecord(value.sharedRun)) &&
    (value.unreadChats === undefined ||
      (Array.isArray(value.unreadChats) &&
        value.unreadChats.every(isUnreadChatRef))) &&
    Array.isArray(value.chats) &&
    value.chats.every(isWorkEntryChatSummary)
  );
}

export function parseWorkEntryRegistry(raw: string): WorkEntryRegistryRawFile {
  const parsed: unknown = JSON.parse(raw);
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    !Array.isArray(parsed.entries) ||
    !parsed.entries.every(isWorkEntryData)
  ) {
    throw new Error('Invalid work-entry registry');
  }
  return {
    version: 1,
    entries: parsed.entries,
    ...(parsed.firstTaskCommitted === true ? { firstTaskCommitted: true } : {}),
  };
}

export function parseWorkEntriesFile(raw: string): WorkEntryRegistryCodecFile {
  const registry = parseWorkEntryRegistry(raw);
  return {
    ...registry,
    entries: registry.entries.map((entry) => {
      const normalized: WorkEntryRegistryCodecRow = { ...entry };
      if (entry.pinned !== true) {
        delete normalized.pinned;
      }
      if (entry.hasUserChanges !== true) {
        delete normalized.hasUserChanges;
      }
      const createdBy = readTaskCreator(entry.createdBy);
      if (createdBy === undefined) delete normalized.createdBy;
      else normalized.createdBy = createdBy;
      const status = normalizeWorkEntryStatus(entry.status);
      if (status === undefined) {
        delete normalized.status;
      } else {
        normalized.status = status;
      }
      const lastTouchedAt = normalizeIsoTimestamp(entry.lastTouchedAt);
      if (lastTouchedAt === undefined) {
        delete normalized.lastTouchedAt;
      } else {
        normalized.lastTouchedAt = lastTouchedAt;
      }
      delete normalized.autoArchiveLocked;
      if (isWorkEntrySummary(entry.summary)) {
        normalized.summary = entry.summary;
      } else {
        delete normalized.summary;
      }
      return normalized;
    }),
  };
}
