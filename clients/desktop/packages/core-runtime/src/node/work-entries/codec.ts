import type { AgentProviderType } from '@canopy/protocol/agent-providers';
import { readTaskCreator, type BotId } from '@canopy/protocol/chat-targets';
import type { CoworkWorkEntrySummary } from '@canopy/protocol/work-entries';
import { isRecord } from '../type-guards';

/*
 * The Work Entry registry codec (`work-entries.json`): the one parser and
 * normalizer, kept in core-runtime so core-daemon can reuse it (CAN-9912 L6
 * W5). Electron main binds it to its own `CoworkWorkEntryData` types. The row
 * types below name only what the codec checks; summaries use the shared
 * `@canopy/protocol/work-entries` type.
 */

/** A registry row whose identity is checked; every other field is unchecked. */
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

/** A normalized registry row: every named field below has been checked. */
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

/** Mirrors `SAFE_ID_RE` in `core-runtime/node/identifiers.ts`. */
const SAFE_WORK_ENTRY_ID = /^[a-z0-9][a-z0-9-]*$/;

export function isWorkEntryData(
  value: unknown,
): value is WorkEntryRegistryRawRow {
  if (!isRecord(value) || typeof value.id !== 'string') return false;
  if (!SAFE_WORK_ENTRY_ID.test(value.id)) return false;
  return (
    typeof value.createdAt === 'string' &&
    (value.title === undefined || typeof value.title === 'string')
    // `status` is deliberately NOT validated here — `normalizeWorkEntryStatus`
    // narrows every unrecognized shape (unknown string, number, object) to
    // absent. Rejecting the row instead would make one bad status blank the
    // whole workspace, which is the failure this normalization exists to avoid.
  );
}

/**
 * Narrow a persisted `status` to the values this build understands, treating
 * anything else as absent (which reads as "active").
 *
 * `parseWorkEntriesFile` is all-or-nothing and `readWorkEntriesFile` swallows a
 * parse failure into an EMPTY registry, so rejecting an unrecognized status
 * would make a single row written by a NEWER build hide every Work Entry in the
 * workspace — a far worse outcome than ignoring a value this build cannot act
 * on.
 *
 * Scope of the guarantee: READS are lenient. WRITES are still lossy — every
 * mutation path (`updateWorkEntry`, `reorderWorkEntries`, `removeWorkEntryRow`,
 * `createWorkEntry`) reads the whole registry through this parser and rewrites
 * it, so an older build renaming entry A drops an unrecognized status on
 * untouched entry B. That is an accepted tradeoff, not an oversight: it
 * replaces a loud failure that hid every entry with a silent one that loses a
 * single field this build never understood. Revisit if `status` ever gains a
 * value old builds must preserve.
 */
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

/** Shape check only; summaries are written already normalized. */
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
    (value.model === undefined || typeof value.model === 'string') &&
    (value.unread === undefined || typeof value.unread === 'boolean') &&
    (value.pluginSelections === undefined ||
      isCompactPluginSelections(value.pluginSelections))
  );
}

/**
 * Nested values (`sharedRun`, chat refs and selections) are checked for shape
 * only: main writes summaries already normalized.
 */
function isWorkEntrySummary(value: unknown): value is CoworkWorkEntrySummary {
  return (
    isRecord(value) &&
    value.version === 1 &&
    (value.sourceMtimeNs === undefined ||
      typeof value.sourceMtimeNs === 'string') &&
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

/**
 * Validate the top-level registry envelope and each row's identity (`id`,
 * `createdAt`, optional `title`) without normalizing optional fields (`status`,
 * `createdBy`, `lastTouchedAt`, `summary`, etc.), which stay `unknown` in the
 * returned raw rows. Callers that need normalized rows must use
 * {@link parseWorkEntriesFile}.
 */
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
      // Copy in place so unknown fields and key order survive a rewrite. Every
      // field `WorkEntryRegistryCodecRow` adds is then dropped or replaced
      // with its checked value below.
      const normalized: WorkEntryRegistryCodecRow = { ...entry };
      if (entry.pinned !== true) {
        delete normalized.pinned;
      }
      if (entry.hasUserChanges !== true) {
        delete normalized.hasUserChanges;
      }
      // BOTS-21: a malformed creator is dropped, never projected.
      const createdBy = readTaskCreator(entry.createdBy);
      if (createdBy === undefined) delete normalized.createdBy;
      else normalized.createdBy = createdBy;
      const status = normalizeWorkEntryStatus(entry.status);
      if (status === undefined) {
        // Drop the key entirely rather than setting it to `undefined`, so the
        // parsed shape matches a row that never carried a status at all.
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
      // A malformed or newer summary must not blank the whole registry. It is
      // safe to discard because the list path can rebuild this derived field
      // from the owning chat file.
      if (isWorkEntrySummary(entry.summary)) {
        normalized.summary = entry.summary;
      } else {
        delete normalized.summary;
      }
      return normalized;
    }),
  };
}
