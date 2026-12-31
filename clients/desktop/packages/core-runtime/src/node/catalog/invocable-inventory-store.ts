import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import * as path from 'node:path';
import type {
  InvocableInventoryEnableRef,
  InvocableInventoryEntry,
  InvocableInventoryKind,
  InvocableInventoryProvider,
} from '@canopy/protocol/canopy-core';

/** Cache schema version persisted in `<data>/invocable-inventory-cache.json`. */
export const INVOCABLE_INVENTORY_CACHE_VERSION = 6 as const;

/** Wire/cache limits aligned with `@canopy/protocol/canopy-core`. */
export const MAX_INVOCABLE_INVENTORY_ENTRIES = 20_000;
const MAX_SHORT_TEXT = 512;
const MAX_KEY_TEXT = 1_024;
const MAX_DESCRIPTION_TEXT = 4_096;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const RENAME_ATTEMPTS = 5;
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

export interface InvocableInventoryCacheRecord {
  version: typeof INVOCABLE_INVENTORY_CACHE_VERSION;
  builtAt: string;
  entries: InvocableInventoryEntry[];
  inheritedFingerprint?: string;
}

export interface InvocableInventoryStore {
  read(): Promise<InvocableInventoryCacheRecord | null>;
  write(cache: InvocableInventoryCacheRecord): Promise<void>;
  drain(): Promise<void>;
}

export interface CreateInvocableInventoryStoreOptions {
  /** Canonical data root holding `invocable-inventory-cache.json`. */
  readonly dataRoot: string;
  /** Optional platform directory flush invoked after atomic rename. */
  readonly flushDirectory?: (dirPath: string) => Promise<void>;
}

const VALID_PROVIDERS = new Set<string>([
  'claude',
  'codex',
  'ollama',
  'cursor',
  'copilot',
  'antigravity',
  'opencode',
]);

const VALID_KINDS = new Set<string>([
  'skill',
  'plugin_skill',
  'plugin_command',
  'inherited_skill',
  'inherited_command',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isProvider(value: unknown): value is InvocableInventoryProvider {
  return typeof value === 'string' && VALID_PROVIDERS.has(value);
}

function isKind(value: unknown): value is InvocableInventoryKind {
  return typeof value === 'string' && VALID_KINDS.has(value);
}

function clampString(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : value.slice(0, maxLength);
}

function normalizeOptionalShortText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return clampString(trimmed, MAX_SHORT_TEXT);
}

function normalizeEnableRef(
  value: unknown,
): InvocableInventoryEnableRef | null {
  if (!isRecord(value) || typeof value.kind !== 'string') return null;
  if (value.kind === 'none') {
    return { kind: 'none' };
  }
  if (value.kind === 'skill') {
    if (
      typeof value.sourceId === 'string' &&
      value.sourceId.length > 0 &&
      value.sourceId.length <= MAX_SHORT_TEXT &&
      typeof value.skillName === 'string' &&
      value.skillName.length > 0 &&
      value.skillName.length <= MAX_SHORT_TEXT
    ) {
      return {
        kind: 'skill',
        sourceId: value.sourceId,
        skillName: value.skillName,
      };
    }
    return null;
  }
  if (value.kind === 'plugin') {
    if (
      typeof value.marketplaceId === 'string' &&
      value.marketplaceId.length > 0 &&
      value.marketplaceId.length <= MAX_SHORT_TEXT &&
      typeof value.pluginName === 'string' &&
      value.pluginName.length > 0 &&
      value.pluginName.length <= MAX_SHORT_TEXT
    ) {
      return {
        kind: 'plugin',
        marketplaceId: value.marketplaceId,
        pluginName: value.pluginName,
      };
    }
    return null;
  }
  return null;
}

function entryKindMatchesEnableRef(
  kind: InvocableInventoryKind,
  enableRef: InvocableInventoryEnableRef,
): boolean {
  if (kind === 'skill') return enableRef.kind === 'skill';
  if (kind === 'plugin_skill' || kind === 'plugin_command') {
    return enableRef.kind === 'plugin';
  }
  return enableRef.kind === 'none';
}

/**
 * Clamp and normalize a single inventory entry so oversized frontmatter
 * descriptions, empty optional labels, or unknown keys on `enableRef` can
 * never poison whole-response Zod validation. Returns null only if required
 * identity fields or kind/enableRef pairing are invalid.
 */
export function fitInvocableInventoryEntry(
  value: unknown,
): InvocableInventoryEntry | null {
  if (!isRecord(value)) return null;
  const enableRef = normalizeEnableRef(value.enableRef);
  if (
    typeof value.id !== 'string' ||
    value.id.length === 0 ||
    !isProvider(value.provider) ||
    !isKind(value.kind) ||
    typeof value.name !== 'string' ||
    value.name.length === 0 ||
    typeof value.displayName !== 'string' ||
    value.displayName.length === 0 ||
    typeof value.description !== 'string' ||
    typeof value.insertText !== 'string' ||
    value.insertText.length === 0 ||
    typeof value.invocationKey !== 'string' ||
    value.invocationKey.length === 0 ||
    enableRef === null ||
    !entryKindMatchesEnableRef(value.kind, enableRef)
  ) {
    return null;
  }
  const sourceName = normalizeOptionalShortText(value.sourceName);
  const sourceLabel = normalizeOptionalShortText(value.sourceLabel);
  return {
    id: clampString(value.id, MAX_KEY_TEXT),
    provider: value.provider,
    kind: value.kind,
    name: clampString(value.name, MAX_SHORT_TEXT),
    displayName: clampString(value.displayName, MAX_KEY_TEXT),
    description: clampString(value.description, MAX_DESCRIPTION_TEXT),
    insertText: clampString(value.insertText, MAX_KEY_TEXT),
    invocationKey: clampString(value.invocationKey, MAX_KEY_TEXT),
    enableRef,
    ...(sourceName !== undefined ? { sourceName } : {}),
    ...(typeof value.requiresCodexCompatPrepare === 'boolean'
      ? { requiresCodexCompatPrepare: value.requiresCodexCompatPrepare }
      : {}),
    ...(sourceLabel !== undefined ? { sourceLabel } : {}),
  };
}

/**
 * Fit a cache record to wire/cache invariants prior to persistence.
 */
export function fitInvocableInventoryCache(
  cache: InvocableInventoryCacheRecord,
): InvocableInventoryCacheRecord {
  const entries: InvocableInventoryEntry[] = [];
  for (const rawEntry of cache.entries) {
    if (entries.length >= MAX_INVOCABLE_INVENTORY_ENTRIES) break;
    const fitted = fitInvocableInventoryEntry(rawEntry);
    if (fitted) entries.push(fitted);
  }
  const builtAt =
    cache.builtAt.length > 0 &&
    cache.builtAt.length <= 64 &&
    Number.isFinite(Date.parse(cache.builtAt))
      ? cache.builtAt
      : new Date().toISOString();
  const inheritedFingerprint =
    typeof cache.inheritedFingerprint === 'string' &&
    SHA256_HEX_RE.test(cache.inheritedFingerprint)
      ? cache.inheritedFingerprint
      : undefined;
  return {
    version: INVOCABLE_INVENTORY_CACHE_VERSION,
    builtAt,
    entries,
    ...(inheritedFingerprint ? { inheritedFingerprint } : {}),
  };
}

/**
 * Validate and normalize a persisted `invocable-inventory-cache.json` payload.
 * Returns null if the file version or required envelope shape is incompatible,
 * causing the caller to schedule a clean rebuild.
 */
export function normalizeInvocableInventoryCache(
  raw: unknown,
): InvocableInventoryCacheRecord | null {
  if (!isRecord(raw)) return null;
  if (raw.version !== INVOCABLE_INVENTORY_CACHE_VERSION) return null;
  if (
    typeof raw.builtAt !== 'string' ||
    raw.builtAt.length === 0 ||
    raw.builtAt.length > 64 ||
    !Number.isFinite(Date.parse(raw.builtAt))
  ) {
    return null;
  }
  if (!Array.isArray(raw.entries)) return null;
  if (
    raw.inheritedFingerprint !== undefined &&
    (typeof raw.inheritedFingerprint !== 'string' ||
      !SHA256_HEX_RE.test(raw.inheritedFingerprint))
  ) {
    return null;
  }

  const entries: InvocableInventoryEntry[] = [];
  for (const entry of raw.entries) {
    if (entries.length >= MAX_INVOCABLE_INVENTORY_ENTRIES) break;
    const fitted = fitInvocableInventoryEntry(entry);
    if (fitted) entries.push(fitted);
  }

  return {
    version: INVOCABLE_INVENTORY_CACHE_VERSION,
    builtAt: raw.builtAt,
    entries,
    ...(typeof raw.inheritedFingerprint === 'string'
      ? { inheritedFingerprint: raw.inheritedFingerprint }
      : {}),
  };
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = isRecord(error) ? error.code : undefined;
      if (
        attempt >= RENAME_ATTEMPTS ||
        typeof code !== 'string' ||
        !RENAME_RETRY_CODES.has(code)
      ) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
    }
  }
}

/**
 * Single admitted writer for `<data>/invocable-inventory-cache.json`
 * (`invocable_inventory_cache` in `storage-ownership.yaml`, CAN-9911).
 *
 * Serializes all writes through an internal promise queue, writes exclusively
 * to a `0o600` temp file with `sync()`, atomically renames with Windows retry
 * and temp-file cleanup on failure, and flushes the parent directory.
 */
export function createInvocableInventoryStore(
  options: CreateInvocableInventoryStoreOptions,
): InvocableInventoryStore {
  const filePath = path.join(
    options.dataRoot,
    'invocable-inventory-cache.json',
  );
  let writeQueue: Promise<void> = Promise.resolve();

  return {
    async read(): Promise<InvocableInventoryCacheRecord | null> {
      try {
        const raw = await readFile(filePath, 'utf8');
        const parsed: unknown = JSON.parse(raw);
        return normalizeInvocableInventoryCache(parsed);
      } catch {
        return null;
      }
    },

    async write(cache: InvocableInventoryCacheRecord): Promise<void> {
      const fitted = fitInvocableInventoryCache(cache);
      const run = async (): Promise<void> => {
        const dir = path.dirname(filePath);
        await mkdir(dir, { recursive: true });
        const tempPath = `${filePath}.${randomUUID()}.tmp`;
        try {
          const handle = await open(tempPath, 'wx', 0o600);
          try {
            await handle.writeFile(JSON.stringify(fitted, null, 2), 'utf8');
            await handle.sync();
          } finally {
            await handle.close();
          }
          await renameWithRetry(tempPath, filePath);
        } catch (error) {
          await unlink(tempPath).catch(() => undefined);
          throw error;
        }
        if (options.flushDirectory) {
          await options.flushDirectory(dir);
        }
      };

      const queued = writeQueue.then(run, run);
      writeQueue = queued.catch(() => undefined);
      await queued;
    },

    async drain(): Promise<void> {
      await writeQueue;
    },
  };
}
