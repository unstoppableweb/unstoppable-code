import { createHash } from 'crypto';
import {
  MAX_SHARED_COLLECTION_BYTES,
  MCP_SHARE_BLOCKED_MESSAGE,
  serializeSharedCollectionForHash,
  type SharedCollectionCustomSkillDraftItem,
  type SharedCollectionCustomSkillItem,
  type SharedCollectionDocument,
  type SharedCollectionItem,
  type SharedCollectionWriteDocument,
  validateSharedCollectionDocument,
} from '@canopy/protocol/collections';
import {
  getShareablePluginRefKey,
  normalizePinnedShareablePluginRef,
  normalizeShareablePluginRef,
  type PinnedShareablePluginRef,
} from '@canopy/protocol/plugins';

export interface ParsedSharedCollection {
  name: string;
  description: string;
  rawCollection: string;
  document: SharedCollectionWriteDocument;
  skillCount: number;
  pluginCount: number;
  customSkillCount: number;
  rawCollectionHash: string;
}

export class CollectionParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CollectionParseError';
  }
}

const SHA_256_RE = /^[a-f0-9]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function readRequiredString(
  value: Record<string, unknown>,
  key: string,
  message: string,
): string {
  const field = value[key];
  if (typeof field !== 'string' || field.trim().length === 0) {
    throw new CollectionParseError(message);
  }
  return field.trim();
}

function readOptionalRequired(value: Record<string, unknown>): {
  required?: boolean;
} {
  if (value.required === undefined) {
    return {};
  }
  if (typeof value.required !== 'boolean') {
    throw new CollectionParseError('Collection item required must be boolean');
  }
  return { required: value.required };
}

function normalizeItem(item: unknown, index: number) {
  if (!isRecord(item)) {
    throw new CollectionParseError(
      `Collection item #${index} must be an object`,
    );
  }

  switch (item.type) {
    case 'skill': {
      try {
        const normalized = normalizeShareablePluginRef(item as never);
        if (normalized.type !== 'skill') {
          throw new Error('Expected skill item');
        }
        return {
          ...normalized,
          ...readOptionalRequired(item),
        };
      } catch (error) {
        throw new CollectionParseError(
          error instanceof Error
            ? error.message
            : `Invalid skill item #${index}`,
        );
      }
    }
    case 'claude_plugin': {
      try {
        const normalized = normalizeShareablePluginRef(item as never);
        if (normalized.type !== 'claude_plugin') {
          throw new Error('Expected claude_plugin item');
        }
        return {
          ...normalized,
          ...readOptionalRequired(item),
        };
      } catch (error) {
        throw new CollectionParseError(
          error instanceof Error
            ? error.message
            : `Invalid plugin item #${index}`,
        );
      }
    }
    case 'codex_plugin': {
      try {
        const normalized = normalizeShareablePluginRef(item as never);
        if (normalized.type !== 'codex_plugin') {
          throw new Error('Expected codex_plugin item');
        }
        return {
          ...normalized,
          ...readOptionalRequired(item),
        };
      } catch (error) {
        throw new CollectionParseError(
          error instanceof Error
            ? error.message
            : `Invalid Codex plugin item #${index}`,
        );
      }
    }
    case 'custom_skill': {
      const skillName = readRequiredString(
        item,
        'skill_name',
        `Collection item #${index} custom_skill must include skill_name`,
      );
      if (typeof item.clientKey === 'string' && item.clientKey.trim()) {
        return {
          type: 'custom_skill',
          clientKey: item.clientKey.trim(),
          skill_name: skillName,
          ...readOptionalRequired(item),
        } satisfies SharedCollectionCustomSkillDraftItem;
      }
      if (typeof item.skillId === 'string' && item.skillId.trim()) {
        const contentHash = readRequiredString(
          item,
          'contentHash',
          `Collection item #${index} custom_skill must include contentHash`,
        );
        if (!SHA_256_RE.test(contentHash)) {
          throw new CollectionParseError(
            `Collection item #${index} custom_skill contentHash must be a SHA-256 hex string`,
          );
        }
        return {
          type: 'custom_skill',
          skillId: item.skillId.trim(),
          skill_name: skillName,
          contentHash,
          ...readOptionalRequired(item),
        } satisfies SharedCollectionCustomSkillItem;
      }
      throw new CollectionParseError(
        `Collection item #${index} custom_skill must include clientKey or skillId`,
      );
    }
    case 'mcp_server':
      throw new CollectionParseError(MCP_SHARE_BLOCKED_MESSAGE);
    default:
      throw new CollectionParseError(
        `Collection item #${index} has unknown type: ${String(item.type)}`,
      );
  }
}

export function hashRawCollection(rawCollection: string): string {
  return createHash('sha256')
    .update(serializeSharedCollectionForHash(rawCollection))
    .digest('hex');
}

// ---------------------------------------------------------------------------
// CAN-10044: plugin pins beside the raw document. The raw bytes and their
// hash never carry a pin; pins sit in their own column with the hash of the
// raw they were reviewed for.
// ---------------------------------------------------------------------------

const MAX_COLLECTION_PLUGIN_PINS = 256;
const PLUGIN_PINS_INVALID = 'pluginPins must be pinned plugin refs';

type CollectionMember =
  | SharedCollectionItem
  | SharedCollectionWriteDocument['items'][number];

/** The keys of a document's GitHub `claude_plugin` members: the only pinnable ones. */
function pinnableMemberKeys(items: readonly CollectionMember[]): Set<string> {
  const keys = new Set<string>();
  for (const item of items)
    if (item.type === 'claude_plugin' && item.marketplace.type === 'github')
      keys.add(
        getShareablePluginRefKey({
          type: 'claude_plugin',
          marketplace: item.marketplace,
          plugin_name: item.plugin_name,
        }),
      );
  return keys;
}

/** A GitHub `claude_plugin` ref with its commit, or undefined (never throws). */
function readPluginPin(
  value: unknown,
): { key: string; ref: PinnedShareablePluginRef } | undefined {
  let pinned: PinnedShareablePluginRef;
  try {
    pinned = normalizePinnedShareablePluginRef(value);
  } catch {
    return undefined;
  }
  if (pinned.type !== 'claude_plugin' || !pinned.revision) return undefined;
  // The key never covers the revision: the member's own key.
  return { key: getShareablePluginRefKey(pinned), ref: pinned };
}

/**
 * CAN-10044 rule C3: a REST write's `pluginPins`. Absent → none. Any entry
 * that is not a pinned GitHub `claude_plugin` ref refuses the write (the
 * message never echoes it); entries for a plugin the document doesn't list
 * are dropped.
 */
export function parseCollectionPluginPins(
  value: unknown,
  items: readonly CollectionMember[],
): PinnedShareablePluginRef[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_COLLECTION_PLUGIN_PINS)
    throw new CollectionParseError(PLUGIN_PINS_INVALID);
  const keys = pinnableMemberKeys(items);
  const pins: PinnedShareablePluginRef[] = [];
  for (const entry of value) {
    const pin = readPluginPin(entry);
    if (pin === undefined) throw new CollectionParseError(PLUGIN_PINS_INVALID);
    if (keys.has(pin.key)) pins.push(pin.ref);
  }
  return pins;
}

/**
 * CAN-10044 rule C4: the pins valid for `items` right now, by member key. A
 * stored envelope counts only when its hash is `contentHash` (so any write
 * that changed the raw without writing pins unpins it), each entry must be a
 * pinned GitHub `claude_plugin` ref the document lists, and entries that
 * disagree on one key give no pin.
 */
export function collectionPluginPins(
  stored: unknown,
  contentHash: string,
  items: readonly CollectionMember[],
): Map<string, PinnedShareablePluginRef> {
  const valid = new Map<string, PinnedShareablePluginRef>();
  if (typeof stored !== 'object' || stored === null) return valid;
  const pins: unknown = Reflect.get(stored, 'pins');
  if (
    Reflect.get(stored, 'contentHash') !== contentHash ||
    !Array.isArray(pins)
  )
    return valid;
  const keys = pinnableMemberKeys(items);
  const conflicted = new Set<string>();
  for (const entry of pins) {
    const pin = readPluginPin(entry);
    if (pin === undefined || !keys.has(pin.key)) continue;
    const earlier = valid.get(pin.key);
    if (
      earlier !== undefined &&
      'revision' in earlier &&
      'revision' in pin.ref &&
      earlier.revision !== pin.ref.revision
    )
      conflicted.add(pin.key);
    valid.set(pin.key, pin.ref);
  }
  for (const key of conflicted) valid.delete(key);
  return valid;
}

/** Rule C4 over a stored raw document; one that can't be read has none. */
export function storedCollectionPluginPins(
  stored: unknown,
  rawCollection: string,
  contentHash: string = hashRawCollection(rawCollection),
): Map<string, PinnedShareablePluginRef> {
  if (stored === null || stored === undefined) return new Map();
  let items: SharedCollectionItem[];
  try {
    items = validateSharedCollectionDocument(JSON.parse(rawCollection)).items;
  } catch {
    return new Map();
  }
  return collectionPluginPins(stored, contentHash, items);
}

/** Whether two valid pin sets name the same commits. */
export function sameCollectionPluginPins(
  a: ReadonlyMap<string, PinnedShareablePluginRef>,
  b: ReadonlyMap<string, PinnedShareablePluginRef>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [key, ref] of a) {
    const other = b.get(key);
    if (
      other === undefined ||
      !('revision' in ref) ||
      !('revision' in other) ||
      ref.revision !== other.revision
    )
      return false;
  }
  return true;
}

/**
 * CAN-10044 rule C6: a reader-2 document. Each pinned GitHub `claude_plugin`
 * member gains `revision`; everything else is the reader-1 document.
 */
export function withCollectionPluginPins(
  document: SharedCollectionDocument,
  pins: ReadonlyMap<string, PinnedShareablePluginRef>,
): SharedCollectionDocument {
  if (pins.size === 0) return document;
  return {
    ...document,
    items: document.items.map((item) => {
      if (item.type !== 'claude_plugin' || item.marketplace.type !== 'github')
        return item;
      const pin = pins.get(
        getShareablePluginRefKey({
          type: 'claude_plugin',
          marketplace: item.marketplace,
          plugin_name: item.plugin_name,
        }),
      );
      return pin !== undefined && 'revision' in pin && pin.revision
        ? { ...item, revision: pin.revision }
        : item;
    }),
  };
}

export function parseSharedCollection(
  rawCollection: string,
): ParsedSharedCollection {
  if (!rawCollection.trim()) {
    throw new CollectionParseError('Collection content cannot be empty');
  }
  if (byteLength(rawCollection) > MAX_SHARED_COLLECTION_BYTES) {
    throw new CollectionParseError('Collection content must be at most 1 MiB');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawCollection);
  } catch {
    throw new CollectionParseError('Collection content must be valid JSON');
  }

  if (!isRecord(parsed)) {
    throw new CollectionParseError('Collection document must be an object');
  }
  if (parsed.version !== 1) {
    throw new CollectionParseError(
      `Unsupported Collection document version: ${String(parsed.version)}`,
    );
  }

  const name = readRequiredString(
    parsed,
    'name',
    'Collection name is required',
  );
  if (name.length > 256) {
    throw new CollectionParseError(
      'Collection name must be at most 256 characters',
    );
  }
  const description =
    typeof parsed.description === 'string' ? parsed.description.trim() : '';

  if (!Array.isArray(parsed.items)) {
    throw new CollectionParseError('Collection items must be an array');
  }

  const items = parsed.items.map((item, index) => normalizeItem(item, index));
  const document: SharedCollectionWriteDocument = {
    version: 1,
    name,
    description,
    items,
  };

  return {
    name,
    description,
    rawCollection,
    document,
    skillCount: items.filter((item) => item.type === 'skill').length,
    pluginCount: items.filter(
      (item) => item.type === 'claude_plugin' || item.type === 'codex_plugin',
    ).length,
    customSkillCount: items.filter((item) => item.type === 'custom_skill')
      .length,
    rawCollectionHash: hashRawCollection(rawCollection),
  };
}

export function serializeCanonicalCollection(
  document: SharedCollectionDocument,
): string {
  return JSON.stringify(document, null, 2);
}

/**
 * The document a public link pins: the stored document with each linked
 * custom skill's current name and hash. The stored document records them as of
 * the last collection save, so a skill edited since then would otherwise leave
 * the public content hash unchanged. The stored bytes come back untouched when
 * nothing differs, or when they do not parse.
 */
export function rawCollectionWithCurrentSkills(
  rawCollection: string,
  skills: ReadonlyArray<{
    externalId: string;
    name: string;
    contentHash: string;
  }>,
): string {
  let document: SharedCollectionDocument;
  try {
    document = validateSharedCollectionDocument(JSON.parse(rawCollection));
  } catch {
    return rawCollection;
  }
  const current = new Map(skills.map((skill) => [skill.externalId, skill]));
  let changed = false;
  const items = document.items.map((item): SharedCollectionItem => {
    if (item.type !== 'custom_skill') return item;
    const skill = current.get(item.skillId);
    if (
      !skill ||
      (skill.name === item.skill_name && skill.contentHash === item.contentHash)
    ) {
      return item;
    }
    changed = true;
    return { ...item, skill_name: skill.name, contentHash: skill.contentHash };
  });
  return changed
    ? serializeCanonicalCollection({ ...document, items })
    : rawCollection;
}

export function isStoredCustomSkillItem(
  item: SharedCollectionWriteDocument['items'][number],
): item is SharedCollectionCustomSkillItem {
  return item.type === 'custom_skill' && 'skillId' in item;
}

export function isDraftCustomSkillItem(
  item: SharedCollectionWriteDocument['items'][number],
): item is SharedCollectionCustomSkillDraftItem {
  return item.type === 'custom_skill' && 'clientKey' in item;
}

export type CanonicalCollectionItem = SharedCollectionItem;
