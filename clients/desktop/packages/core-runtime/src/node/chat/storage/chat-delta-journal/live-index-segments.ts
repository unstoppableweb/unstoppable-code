/**
 * Segmented live-index storage for the chat delta journal (CAN-9870 / T5).
 *
 * Keeps the hot active segment (`live-index.json`) bounded in tab count and
 * byte size while cold tabs live in immutable, SHA-256-verified archived
 * segments under `live-index-segments/<id>.json`.
 *
 * Invariants:
 * - Scopes within the active budget stay plain monolithic `live-index.json`
 *   with no `liveIndexSegments` field and no `live-index-segments/` directory,
 *   preserving byte-identity with version 2 storage.
 * - Existing monolithic `live-index.json` files of any size load transparently
 *   and migrate lazily into segments on their next checkpoint.
 * - Archived segment files are write-once, immutable, and written + synced
 *   before `live-index.json.checkpoint` and the `publishing` marker appear.
 * - Retired/compacted segment files are pruned only after publication completes
 *   and the checkpoint marker is removed, so a crash at any point recovers
 *   cleanly from either the previous checkpoint + journal replay or the
 *   staged `publishing` checkpoint.
 * - Reconstructed `ChatLiveIndex` objects are structurally and order-identical
 *   to monolithic `live-index.json` (preserving top-level key order, `tabs`
 *   order, and `runtimeByChatId` key order), and never expose internal segment
 *   metadata to callers.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ChatIndexEntry, ChatLiveIndex } from '../chat-storage-v2';
import type { ChatRuntimeState } from '../documents';
import {
  chatIndexRecord,
  chatScopeSealingForDirectory,
  decodeChatScopeRecordText,
  readChatScopeRecordText,
  writeChatScopeRecordValues,
  type ChatScopeSealing,
} from '../chat-scope-file-codec';
import { fsyncDirectory } from '../directory-sync';
import { isErrnoException, isRecord } from '../../../type-guards';
import {
  ChatDeltaJournalIntegrityError,
  ChatStorageNewerFormatError,
} from './format';

export const LIVE_INDEX_SEGMENTS_DIRECTORY = 'live-index-segments';
export const LIVE_INDEX_SEGMENT_FORMAT = 'segmented-v1';
// Older readers require version 2 and must refuse a partial active index.
const SEGMENTED_LIVE_INDEX_VERSION = 3;

/** Default active-segment bounds: small scopes stay monolithic. */
export const DEFAULT_MAX_ACTIVE_TABS = 64;
export const DEFAULT_MAX_ACTIVE_BYTES = 256 * 1024;
/** Default immutable archived-segment bounds. */
export const DEFAULT_MAX_ARCHIVED_SEGMENT_TABS = 256;
export const DEFAULT_MAX_ARCHIVED_SEGMENT_BYTES = 1024 * 1024;

/** Maximum fragmented archived segments compacted in one checkpoint. */
const MAX_COMPACTED_SEGMENTS_PER_CHECKPOINT = 2;
/** Yield threshold while scanning large live indexes on the event loop. */
const COOPERATIVE_SCAN_YIELD_INTERVAL = 64;

const SEGMENT_ID_PATTERN = /^seg-\d{6,}-[a-f0-9]{16}$/;
const SEGMENT_FILE_PATTERN = /^(seg-\d{6,}-[a-f0-9]{16})\.json$/;
const SEGMENT_TEMP_PATTERN =
  /^seg-\d{6,}-[a-f0-9]{16}\.json\.[0-9a-f-]{36}\.tmp$/i;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

export interface LiveIndexSegmentationOptions {
  /** Max tabs kept in the hot active segment (`live-index.json`). Default 64. */
  maxActiveTabs?: number;
  /** Max estimated UTF-8 JSON bytes in the hot active segment. Default 256 KiB. */
  maxActiveBytes?: number;
  /** Max tabs per immutable archived segment file. Default 256. */
  maxArchivedSegmentTabs?: number;
  /** Target max bytes per immutable archived segment file. Default 1 MiB. */
  maxArchivedSegmentBytes?: number;
}

export interface ResolvedLiveIndexSegmentationOptions {
  readonly maxActiveTabs: number;
  readonly maxActiveBytes: number;
  readonly maxArchivedSegmentTabs: number;
  readonly maxArchivedSegmentBytes: number;
}

export interface LiveIndexSegmentDescriptor {
  id: string;
  sha256: string;
  tabCount: number;
  byteLength: number;
  tabIds: string[];
  runtimeIds: string[];
}

export interface LiveIndexSegmentsMetadata {
  format: typeof LIVE_INDEX_SEGMENT_FORMAT;
  nextSequence: number;
  segments: LiveIndexSegmentDescriptor[];
  tabOrder: string[];
  runtimeOrder: string[];
}

export interface RawTabRecord extends Record<string, unknown> {
  id: string;
}

export interface LiveIndexArchivedSegmentFile {
  version: 1;
  id: string;
  tabs: RawTabRecord[];
  runtimeByChatId: Record<string, Record<string, unknown>>;
}

/**
 * In-memory tracking of immutable archived segments on disk so subsequent
 * checkpoints identify unchanged archived tabs/runtime entries in O(1)
 * reference checks without re-reading or rewriting archived segment files.
 */
export interface LiveIndexSegmentTracking {
  nextSequence: number;
  segments: LiveIndexSegmentDescriptor[];
  archivedTabs: Map<string, { segmentId: string; tab: object }>;
  archivedRuntime: Map<string, { segmentId: string; runtime: object }>;
}

export interface PlannedArchivedSegment {
  sequence: number;
  tabs: ChatIndexEntry[];
  runtimeEntries: Array<[string, ChatRuntimeState]>;
}

export interface SegmentedLiveIndexPlan {
  readonly kind: 'segmented';
  readonly retainedSegments: LiveIndexSegmentDescriptor[];
  readonly newSegments: PlannedArchivedSegment[];
  readonly activeTabs: ChatIndexEntry[];
  readonly activeRuntimeEntries: Array<[string, ChatRuntimeState]>;
  readonly tabOrder: string[];
  readonly runtimeOrder: string[];
  readonly nextSequence: number;
  readonly scalarFields: Record<string, unknown>;
  readonly keyOrder: string[];
  buildTracking(
    writtenSegments: readonly {
      descriptor: LiveIndexSegmentDescriptor;
      tabs: readonly ChatIndexEntry[];
      runtimeEntries: readonly [string, ChatRuntimeState][];
    }[],
  ): LiveIndexSegmentTracking;
}

export type LiveIndexWritePlan =
  | { readonly kind: 'monolithic' }
  | SegmentedLiveIndexPlan;

function integrity(message: string, cause?: unknown): never {
  throw new ChatDeltaJournalIntegrityError(
    message,
    cause === undefined ? undefined : { cause },
  );
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function defineProperty(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function hasOwn(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

function isRawTabRecord(value: unknown): value is RawTabRecord {
  return isRecord(value) && typeof value.id === 'string';
}

export function resolveSegmentationOptions(
  options?: LiveIndexSegmentationOptions,
): ResolvedLiveIndexSegmentationOptions {
  const positive = (candidate: number | undefined, fallback: number): number =>
    candidate !== undefined && Number.isSafeInteger(candidate) && candidate >= 1
      ? candidate
      : fallback;
  return {
    maxActiveTabs: positive(options?.maxActiveTabs, DEFAULT_MAX_ACTIVE_TABS),
    maxActiveBytes: positive(options?.maxActiveBytes, DEFAULT_MAX_ACTIVE_BYTES),
    maxArchivedSegmentTabs: positive(
      options?.maxArchivedSegmentTabs,
      DEFAULT_MAX_ARCHIVED_SEGMENT_TABS,
    ),
    maxArchivedSegmentBytes: positive(
      options?.maxArchivedSegmentBytes,
      DEFAULT_MAX_ARCHIVED_SEGMENT_BYTES,
    ),
  };
}

/**
 * Fast, allocation-free approximate UTF-8 JSON byte estimator using an explicit
 * stack (no recursion limit, no large intermediate strings).
 */
export function estimateJsonBytes(value: unknown): number {
  let bytes = 0;
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === null || current === undefined) {
      bytes += 4;
    } else if (typeof current === 'string') {
      bytes +=
        current.length < 256
          ? current.length + 2
          : Buffer.byteLength(current, 'utf8') + 2;
    } else if (typeof current === 'number') {
      bytes += 12;
    } else if (typeof current === 'boolean') {
      bytes += current ? 4 : 5;
    } else if (Array.isArray(current)) {
      bytes += 2 + current.length;
      for (let i = 0; i < current.length; i += 1) stack.push(current[i]);
    } else if (typeof current === 'object') {
      bytes += 2;
      const keys = Object.keys(current);
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i];
        const entry: unknown = Reflect.get(current, key);
        if (
          entry === undefined ||
          typeof entry === 'function' ||
          typeof entry === 'symbol'
        )
          continue;
        bytes += key.length + 4;
        stack.push(entry);
      }
    }
  }
  return bytes;
}

export function formatLiveIndexSegmentId(
  sequence: number,
  contentSha256: string,
): string {
  const padded = String(sequence).padStart(6, '0');
  return `seg-${padded}-${contentSha256.slice(0, 16)}`;
}

export function liveIndexSegmentsDirectory(scopeDirectory: string): string {
  return join(scopeDirectory, LIVE_INDEX_SEGMENTS_DIRECTORY);
}

export function liveIndexSegmentFilePath(
  scopeDirectory: string,
  segmentId: string,
): string {
  if (!SEGMENT_ID_PATTERN.test(segmentId))
    integrity('Invalid live index segment identifier');
  return join(
    scopeDirectory,
    LIVE_INDEX_SEGMENTS_DIRECTORY,
    `${segmentId}.json`,
  );
}

export function liveIndexSegmentRecordName(segmentId: string): string {
  if (!SEGMENT_ID_PATTERN.test(segmentId))
    integrity('Invalid live index segment identifier');
  return `${LIVE_INDEX_SEGMENTS_DIRECTORY}/${segmentId}.json`;
}

export function parseLiveIndexSegmentsMetadata(
  value: unknown,
): LiveIndexSegmentsMetadata {
  if (!isRecord(value)) integrity('Invalid segmented live index metadata');
  if (value.format !== LIVE_INDEX_SEGMENT_FORMAT)
    throw new ChatStorageNewerFormatError(
      'Segmented live index format is newer than this version',
    );
  if (
    !isPositiveSafeInteger(value.nextSequence) ||
    !Array.isArray(value.segments) ||
    !isStringArray(value.tabOrder) ||
    !isStringArray(value.runtimeOrder)
  )
    integrity('Invalid segmented live index metadata');
  const seenIds = new Set<string>();
  const segments: LiveIndexSegmentDescriptor[] = [];
  for (const item of value.segments) {
    if (
      !isRecord(item) ||
      typeof item.id !== 'string' ||
      !SEGMENT_ID_PATTERN.test(item.id) ||
      seenIds.has(item.id) ||
      typeof item.sha256 !== 'string' ||
      !SHA256_PATTERN.test(item.sha256) ||
      !isNonNegativeSafeInteger(item.tabCount) ||
      !isPositiveSafeInteger(item.byteLength) ||
      !isStringArray(item.tabIds) ||
      item.tabIds.length !== item.tabCount ||
      !isStringArray(item.runtimeIds)
    )
      integrity('Invalid live index segment descriptor');
    seenIds.add(item.id);
    segments.push({
      id: item.id,
      sha256: item.sha256,
      tabCount: item.tabCount,
      byteLength: item.byteLength,
      tabIds: item.tabIds,
      runtimeIds: item.runtimeIds,
    });
  }
  return {
    format: LIVE_INDEX_SEGMENT_FORMAT,
    nextSequence: value.nextSequence,
    segments,
    tabOrder: value.tabOrder,
    runtimeOrder: value.runtimeOrder,
  };
}

function parseArchivedSegmentFile(
  text: string,
  descriptor: LiveIndexSegmentDescriptor,
): LiveIndexArchivedSegmentFile {
  const plaintextBytes = Buffer.from(text, 'utf8');
  if (plaintextBytes.byteLength !== descriptor.byteLength)
    integrity(
      `Live index segment ${descriptor.id} byte length does not match manifest`,
    );
  const actualSha256 = createHash('sha256')
    .update(plaintextBytes)
    .digest('hex');
  if (actualSha256 !== descriptor.sha256)
    integrity(
      `Live index segment ${descriptor.id} checksum does not match manifest`,
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return integrity(
      `Live index segment ${descriptor.id} is not valid JSON`,
      error,
    );
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    parsed.id !== descriptor.id ||
    !Array.isArray(parsed.tabs) ||
    parsed.tabs.length !== descriptor.tabCount ||
    !isRecord(parsed.runtimeByChatId)
  )
    integrity(`Live index segment ${descriptor.id} has invalid shape`);
  const tabs: RawTabRecord[] = [];
  for (const entry of parsed.tabs) {
    if (!isRawTabRecord(entry))
      integrity(`Live index segment ${descriptor.id} has invalid tab entry`);
    tabs.push(entry);
  }
  const runtimeByChatId: Record<string, Record<string, unknown>> = {};
  for (const key of Object.keys(parsed.runtimeByChatId)) {
    const runtime = parsed.runtimeByChatId[key];
    if (!isRecord(runtime))
      integrity(
        `Live index segment ${descriptor.id} has invalid runtime entry`,
      );
    defineProperty(runtimeByChatId, key, runtime);
  }
  return {
    version: 1,
    id: descriptor.id,
    tabs,
    runtimeByChatId,
  };
}

function parseRawLiveIndexRecord(
  text: string,
  sourceName: string,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return integrity(`${sourceName} is not valid JSON`, error);
  }
  if (!isRecord(parsed)) integrity(`${sourceName} is not a JSON object`);
  return parsed;
}

function extractActiveTabs(raw: Record<string, unknown>): RawTabRecord[] {
  if (!Array.isArray(raw.tabs))
    integrity('Live index tabs field is not an array');
  const tabs: RawTabRecord[] = [];
  for (const entry of raw.tabs) {
    if (!isRawTabRecord(entry)) integrity('Live index tab entry is invalid');
    tabs.push(entry);
  }
  return tabs;
}

function extractActiveRuntime(
  raw: Record<string, unknown>,
): Record<string, Record<string, unknown>> {
  if (!isRecord(raw.runtimeByChatId))
    integrity('Live index runtimeByChatId field is not an object');
  const runtime: Record<string, Record<string, unknown>> = {};
  for (const key of Object.keys(raw.runtimeByChatId)) {
    const entry = raw.runtimeByChatId[key];
    if (entry === undefined) continue;
    if (!isRecord(entry)) integrity('Live index runtime entry is invalid');
    defineProperty(runtime, key, entry);
  }
  return runtime;
}

/**
 * Lazy reader for a scope's live index (segmented or monolithic).
 *
 * Opening reads ONLY `live-index.json`; archived segment files under
 * `live-index-segments/` are loaded on demand when a tab outside the active
 * segment is requested (or when `loadAll()` materializes the full index), and
 * immutable segments are cached by `(id, sha256)` so they are verified and
 * parsed at most once.
 */
export class LiveIndexSegmentLoader {
  private readonly cache = new Map<string, LiveIndexArchivedSegmentFile>();
  private readonly activeTabsById: Map<string, RawTabRecord>;
  private readonly activeRuntime: Record<string, Record<string, unknown>>;
  private readonly tabOwnerById = new Map<string, LiveIndexSegmentDescriptor>();

  public constructor(
    private readonly directory: string,
    private readonly sealing: ChatScopeSealing,
    private readonly raw: Record<string, unknown>,
    public readonly metadata: LiveIndexSegmentsMetadata | undefined,
  ) {
    const activeTabs = extractActiveTabs(raw);
    this.activeTabsById = new Map(activeTabs.map((tab) => [tab.id, tab]));
    this.activeRuntime = extractActiveRuntime(raw);
    if (metadata) {
      // Oldest to newest: later segments win over earlier segments.
      for (const segment of metadata.segments) {
        for (const tabId of segment.tabIds)
          this.tabOwnerById.set(tabId, segment);
      }
    }
  }

  public get isSegmented(): boolean {
    return this.metadata !== undefined;
  }

  public get revision(): number {
    return typeof this.raw.revision === 'number' ? this.raw.revision : 0;
  }

  public get segmentDescriptors(): readonly LiveIndexSegmentDescriptor[] {
    return this.metadata?.segments ?? [];
  }

  public loadedSegmentIds(): string[] {
    return Array.from(this.cache.values(), (segment) => segment.id);
  }

  /** Lazily load and verify one immutable archived segment, caching by id+sha256. */
  public async loadSegment(
    descriptor: LiveIndexSegmentDescriptor,
  ): Promise<LiveIndexArchivedSegmentFile> {
    const cacheKey = `${descriptor.id}:${descriptor.sha256}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;
    const filePath = liveIndexSegmentFilePath(this.directory, descriptor.id);
    let text: string;
    try {
      text = await readChatScopeRecordText(
        chatIndexRecord(
          this.sealing,
          liveIndexSegmentRecordName(descriptor.id),
        ),
        filePath,
      );
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT')
        integrity(
          `Referenced live index segment ${descriptor.id} is missing`,
          error,
        );
      throw error;
    }
    const parsed = parseArchivedSegmentFile(text, descriptor);
    this.cache.set(cacheKey, parsed);
    return parsed;
  }

  /**
   * Look up a single tab lazily: hits the active segment in O(1), or loads at
   * most the single immutable archived segment that owns `tabId`.
   */
  public async getTab(tabId: string): Promise<RawTabRecord | undefined> {
    const active = this.activeTabsById.get(tabId);
    if (active) return active;
    if (!this.metadata) return undefined;
    if (!this.metadata.tabOrder.includes(tabId)) return undefined;
    const owner = this.tabOwnerById.get(tabId);
    if (!owner)
      integrity(`Segmented live index is missing declared tab ${tabId}`);
    const segment = await this.loadSegment(owner);
    return segment.tabs.find((tab) => tab.id === tabId);
  }

  /**
   * Materialize the complete canonical `ChatLiveIndex`, preserving exact key
   * order, tab order, and runtime entry order, and returning tracking state for
   * incremental subsequent checkpoints.
   */
  public async loadAll(): Promise<{
    live: unknown;
    tracking: LiveIndexSegmentTracking | undefined;
  }> {
    if (!this.metadata) return { live: this.raw, tracking: undefined };

    const loadedBySegmentId = new Map<string, LiveIndexArchivedSegmentFile>();
    for (const descriptor of this.metadata.segments) {
      loadedBySegmentId.set(descriptor.id, await this.loadSegment(descriptor));
    }

    const archivedTabsById = new Map<
      string,
      { segmentId: string; tab: RawTabRecord }
    >();
    const archivedRuntimeById = new Map<
      string,
      { segmentId: string; runtime: Record<string, unknown> }
    >();
    // Oldest to newest so later segments supersede earlier ones.
    for (const descriptor of this.metadata.segments) {
      const segment = loadedBySegmentId.get(descriptor.id);
      if (!segment) continue;
      for (const tab of segment.tabs)
        archivedTabsById.set(tab.id, { segmentId: descriptor.id, tab });
      for (const key of Object.keys(segment.runtimeByChatId)) {
        const entry = segment.runtimeByChatId[key];
        if (entry !== undefined)
          archivedRuntimeById.set(key, {
            segmentId: descriptor.id,
            runtime: entry,
          });
      }
    }

    const tabs: RawTabRecord[] = [];
    const liveTabIds = new Set<string>();
    for (const tabId of this.metadata.tabOrder) {
      if (liveTabIds.has(tabId))
        integrity(`Segmented live index repeats tab ${tabId} in tabOrder`);
      liveTabIds.add(tabId);
      const fromActive = this.activeTabsById.get(tabId);
      if (fromActive) {
        tabs.push(fromActive);
        continue;
      }
      const fromArchive = archivedTabsById.get(tabId);
      if (!fromArchive)
        integrity(`Segmented live index is missing declared tab ${tabId}`);
      tabs.push(fromArchive.tab);
    }

    const runtimeByChatId: Record<string, Record<string, unknown>> = {};
    const liveRuntimeIds = new Set<string>();
    for (const key of this.metadata.runtimeOrder) {
      if (liveRuntimeIds.has(key))
        integrity(
          `Segmented live index repeats runtime key ${key} in runtimeOrder`,
        );
      liveRuntimeIds.add(key);
      if (hasOwn(this.activeRuntime, key)) {
        defineProperty(runtimeByChatId, key, this.activeRuntime[key]);
        continue;
      }
      const fromArchive = archivedRuntimeById.get(key);
      if (!fromArchive)
        integrity(`Segmented live index is missing declared runtime ${key}`);
      defineProperty(runtimeByChatId, key, fromArchive.runtime);
    }

    // Reconstruct the canonical top-level object in exact key order, stripping
    // the internal `liveIndexSegments` property.
    const reconstructed: Record<string, unknown> = {};
    for (const key of Object.keys(this.raw)) {
      if (key === 'liveIndexSegments') continue;
      if (key === 'version') defineProperty(reconstructed, 'version', 2);
      else if (key === 'tabs') defineProperty(reconstructed, 'tabs', tabs);
      else if (key === 'runtimeByChatId')
        defineProperty(reconstructed, 'runtimeByChatId', runtimeByChatId);
      else defineProperty(reconstructed, key, this.raw[key]);
    }

    // Track only the archived entries that are currently authoritative (not
    // overridden by the active segment and not deleted).
    const trackedTabs = new Map<string, { segmentId: string; tab: object }>();
    for (const tabId of this.metadata.tabOrder) {
      if (this.activeTabsById.has(tabId)) continue;
      const entry = archivedTabsById.get(tabId);
      if (entry) trackedTabs.set(tabId, entry);
    }
    const trackedRuntime = new Map<
      string,
      { segmentId: string; runtime: object }
    >();
    for (const key of this.metadata.runtimeOrder) {
      if (hasOwn(this.activeRuntime, key)) continue;
      const entry = archivedRuntimeById.get(key);
      if (entry) trackedRuntime.set(key, entry);
    }

    return {
      live: reconstructed,
      tracking: {
        nextSequence: this.metadata.nextSequence,
        segments: this.metadata.segments.slice(),
        archivedTabs: trackedTabs,
        archivedRuntime: trackedRuntime,
      },
    };
  }
}

/**
 * Open a lazy live-index segment loader by reading ONLY `live-index.json` (or a
 * specified file name such as `live-index.json.checkpoint`). Archived segments
 * remain unread on disk until accessed via `getTab()` / `loadSegment()` /
 * `loadAll()`.
 */
export async function openLiveIndexSegmentLoader(
  directory: string,
  scopeId: string,
  fileName = 'live-index.json',
): Promise<LiveIndexSegmentLoader> {
  const sealing = chatScopeSealingForDirectory(directory, scopeId);
  const bytes = await readFile(join(directory, fileName));
  const recordName = fileName.endsWith('.checkpoint')
    ? fileName.slice(0, -'.checkpoint'.length)
    : fileName;
  const text = await decodeChatScopeRecordText(
    chatIndexRecord(sealing, recordName),
    bytes,
  );
  const raw = parseRawLiveIndexRecord(text, fileName);
  const metadata =
    raw.liveIndexSegments !== undefined
      ? parseLiveIndexSegmentsMetadata(raw.liveIndexSegments)
      : undefined;
  if (metadata && raw.version !== SEGMENTED_LIVE_INDEX_VERSION)
    integrity('Invalid segmented live index version');
  return new LiveIndexSegmentLoader(directory, sealing, raw, metadata);
}

/**
 * Decode already-read `live-index.json` (or `live-index.json.checkpoint`) bytes
 * and transparently materialize any referenced archived segments.
 */
export async function readLiveIndexFromDisk(
  directory: string,
  sealing: ChatScopeSealing,
  rawBytes: Buffer,
  recordName = 'live-index.json',
  /**
   * Re-reads the live index file. A checkpoint that publishes and prunes
   * between this reader's index read and its segment reads removes segments
   * the stale bytes still reference; re-reading selects the new index.
   */
  reread?: () => Promise<Buffer>,
): Promise<{
  live: unknown;
  tracking: LiveIndexSegmentTracking | undefined;
}> {
  let bytes = rawBytes;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await decodeLiveIndexBytes(directory, sealing, bytes, recordName);
    } catch (error) {
      if (
        !reread ||
        attempt >= 3 ||
        !(error instanceof Error) ||
        !/Referenced live index segment .* is missing/.test(error.message)
      )
        throw error;
      bytes = await reread();
    }
  }
}

async function decodeLiveIndexBytes(
  directory: string,
  sealing: ChatScopeSealing,
  rawBytes: Buffer,
  recordName: string,
): Promise<{
  live: unknown;
  tracking: LiveIndexSegmentTracking | undefined;
}> {
  const text = await decodeChatScopeRecordText(
    chatIndexRecord(sealing, recordName),
    rawBytes,
  );
  const raw = parseRawLiveIndexRecord(text, recordName);
  if (raw.liveIndexSegments === undefined) {
    return { live: raw, tracking: undefined };
  }
  if (raw.version !== SEGMENTED_LIVE_INDEX_VERSION)
    integrity('Invalid segmented live index version');
  const metadata = parseLiveIndexSegmentsMetadata(raw.liveIndexSegments);
  const loader = new LiveIndexSegmentLoader(directory, sealing, raw, metadata);
  return loader.loadAll();
}

function sameEntry(a: unknown, b: unknown): boolean {
  return a === b || isDeepStrictEqual(a, b);
}

/**
 * Plan how `nextLive` should be written at checkpoint time:
 * - If no archived segments exist and `nextLive` fits within the active segment
 *   budget, returns `{ kind: 'monolithic' }` so small scopes stay byte-identical
 *   to version 2 storage.
 * - Otherwise, keeps unchanged archived tabs/runtime entries in their immutable
 *   segments without re-reading or rewriting them, promotes modified/new tabs
 *   into the active segment, drops dead segments, bounds compaction, and rolls
 *   overflow cold tabs into new immutable archived segments.
 */
export async function planSegmentedLiveIndex(
  nextLive: ChatLiveIndex,
  previousTracking: LiveIndexSegmentTracking | undefined,
  touchedChatIds: ReadonlySet<string>,
  options?: LiveIndexSegmentationOptions,
): Promise<LiveIndexWritePlan> {
  const config = resolveSegmentationOptions(options);
  const existingSegments = previousTracking?.segments ?? [];

  // Fast path: small unsegmented scope stays plain monolithic live-index.json.
  if (
    existingSegments.length === 0 &&
    nextLive.tabs.length <= config.maxActiveTabs
  ) {
    let estimated = 0;
    let exceeds = false;
    for (let i = 0; i < nextLive.tabs.length; i += 1) {
      estimated += estimateJsonBytes(nextLive.tabs[i]);
      if (estimated > config.maxActiveBytes) {
        exceeds = true;
        break;
      }
      if ((i + 1) % COOPERATIVE_SCAN_YIELD_INTERVAL === 0)
        await yieldToEventLoop();
    }
    if (!exceeds) {
      const runtimeKeys = Object.keys(nextLive.runtimeByChatId);
      for (let i = 0; i < runtimeKeys.length; i += 1) {
        const key = runtimeKeys[i];
        const entry = nextLive.runtimeByChatId[key];
        if (entry === undefined) continue;
        estimated += key.length + 4 + estimateJsonBytes(entry);
        if (estimated > config.maxActiveBytes) {
          exceeds = true;
          break;
        }
        if ((i + 1) % COOPERATIVE_SCAN_YIELD_INTERVAL === 0)
          await yieldToEventLoop();
      }
    }
    if (!exceeds) return { kind: 'monolithic' };
  }

  const nextTabOrder = nextLive.tabs.map((tab) => tab.id);
  const nextRuntimeOrder = Object.keys(nextLive.runtimeByChatId).filter(
    (key) => nextLive.runtimeByChatId[key] !== undefined,
  );
  const nextTabsById = new Map<string, ChatIndexEntry>(
    nextLive.tabs.map((tab) => [tab.id, tab]),
  );

  // Classify each tab and runtime entry as either unchanged-archived or active.
  const unchangedArchivedTabs = new Map<
    string,
    { segmentId: string; tab: object }
  >();
  const unchangedArchivedRuntime = new Map<
    string,
    { segmentId: string; runtime: object }
  >();
  const activeTabPool: ChatIndexEntry[] = [];
  const activeRuntimeMap = new Map<string, ChatRuntimeState>();

  const prevArchivedTabs = previousTracking?.archivedTabs;
  const prevArchivedRuntime = previousTracking?.archivedRuntime;

  for (let i = 0; i < nextLive.tabs.length; i += 1) {
    const tab = nextLive.tabs[i];
    const prior = prevArchivedTabs?.get(tab.id);
    if (prior && sameEntry(prior.tab, tab)) {
      unchangedArchivedTabs.set(tab.id, {
        segmentId: prior.segmentId,
        tab,
      });
    } else {
      activeTabPool.push(tab);
    }
    if ((i + 1) % (COOPERATIVE_SCAN_YIELD_INTERVAL * 4) === 0)
      await yieldToEventLoop();
  }

  for (let i = 0; i < nextRuntimeOrder.length; i += 1) {
    const key = nextRuntimeOrder[i];
    const runtime = nextLive.runtimeByChatId[key];
    if (runtime === undefined) continue;
    const prior = prevArchivedRuntime?.get(key);
    if (prior && sameEntry(prior.runtime, runtime)) {
      unchangedArchivedRuntime.set(key, {
        segmentId: prior.segmentId,
        runtime,
      });
    } else {
      activeRuntimeMap.set(key, runtime);
    }
    if ((i + 1) % (COOPERATIVE_SCAN_YIELD_INTERVAL * 4) === 0)
      await yieldToEventLoop();
  }

  // Count how many live tabs/runtime entries each existing archived segment
  // still owns so dead segments can be dropped and fragmented ones compacted.
  const liveCountBySegment = new Map<string, number>();
  for (const { segmentId } of unchangedArchivedTabs.values())
    liveCountBySegment.set(
      segmentId,
      (liveCountBySegment.get(segmentId) ?? 0) + 1,
    );
  for (const { segmentId } of unchangedArchivedRuntime.values())
    liveCountBySegment.set(
      segmentId,
      (liveCountBySegment.get(segmentId) ?? 0) + 1,
    );

  const retainedSegments: LiveIndexSegmentDescriptor[] = [];
  const compactedSegmentIds = new Set<string>();
  let compactedCount = 0;

  for (const segment of existingSegments) {
    const liveCount = liveCountBySegment.get(segment.id) ?? 0;
    if (liveCount === 0) {
      // 100% dead: drop immediately (file pruned only after publication).
      continue;
    }
    const totalEntries = segment.tabIds.length + segment.runtimeIds.length;
    if (
      compactedCount < MAX_COMPACTED_SEGMENTS_PER_CHECKPOINT &&
      totalEntries >= 2 &&
      liveCount * 2 <= totalEntries
    ) {
      compactedSegmentIds.add(segment.id);
      compactedCount += 1;
      continue;
    }
    retainedSegments.push(segment);
  }

  // Move any live entries belonging to compacted segments back into the active
  // pool so they can either stay active or roll over cleanly into a new compact
  // segment.
  if (compactedSegmentIds.size > 0) {
    for (const [tabId, entry] of Array.from(unchangedArchivedTabs.entries())) {
      if (!compactedSegmentIds.has(entry.segmentId)) continue;
      unchangedArchivedTabs.delete(tabId);
      const current = nextTabsById.get(tabId);
      if (current) activeTabPool.push(current);
    }
    for (const [key, entry] of Array.from(unchangedArchivedRuntime.entries())) {
      if (!compactedSegmentIds.has(entry.segmentId)) continue;
      unchangedArchivedRuntime.delete(key);
      const current = nextLive.runtimeByChatId[key];
      if (current !== undefined) activeRuntimeMap.set(key, current);
    }
  }

  // Decide which entries in `activeTabPool` stay hot in `live-index.json` vs
  // roll over into new immutable archived segments.
  const tabBytes = new Map<string, number>();
  let totalActivePoolBytes = 0;
  for (let i = 0; i < activeTabPool.length; i += 1) {
    const tab = activeTabPool[i];
    const runtime = activeRuntimeMap.get(tab.id);
    const size =
      estimateJsonBytes(tab) +
      (runtime !== undefined
        ? tab.id.length + 4 + estimateJsonBytes(runtime)
        : 0);
    tabBytes.set(tab.id, size);
    totalActivePoolBytes += size;
    if ((i + 1) % COOPERATIVE_SCAN_YIELD_INTERVAL === 0)
      await yieldToEventLoop();
  }

  // Runtime entries changed without their tab (an unchanged archived tab, or
  // no tab at all) also land in the active segment, so they count against its
  // budget and roll over like cold tabs instead of growing it without bound.
  const orphanRuntime: Array<{
    key: string;
    runtime: ChatRuntimeState;
    size: number;
  }> = [];
  for (const [key, runtime] of activeRuntimeMap) {
    if (tabBytes.has(key)) continue;
    const size = key.length + 4 + estimateJsonBytes(runtime);
    orphanRuntime.push({ key, runtime, size });
    totalActivePoolBytes += size;
  }

  // If all archived segments are gone and everything fits in active budget,
  // collapse cleanly back to monolithic `live-index.json`.
  if (
    retainedSegments.length === 0 &&
    activeTabPool.length <= config.maxActiveTabs &&
    totalActivePoolBytes <= config.maxActiveBytes
  ) {
    return { kind: 'monolithic' };
  }

  const needsRollover =
    activeTabPool.length > config.maxActiveTabs ||
    totalActivePoolBytes > config.maxActiveBytes;

  let activeTabs: ChatIndexEntry[] = activeTabPool;
  const newSegments: PlannedArchivedSegment[] = [];
  let nextSequence = previousTracking?.nextSequence ?? 1;

  if (needsRollover && (activeTabPool.length > 1 || orphanRuntime.length > 0)) {
    // Keep the currently active tab, recently touched tabs, and newest tabs in
    // the active segment up to budget (always retaining at least 1 tab).
    const keepIds = new Set<string>();
    let keptBytes = 0;

    const tryKeep = (tabId: string, force = false): void => {
      if (keepIds.has(tabId)) return;
      const size = tabBytes.get(tabId) ?? 0;
      if (
        !force &&
        (keepIds.size >= config.maxActiveTabs ||
          keptBytes + size > config.maxActiveBytes)
      )
        return;
      keepIds.add(tabId);
      keptBytes += size;
    };

    if (nextLive.activeTabId && tabBytes.has(nextLive.activeTabId))
      tryKeep(nextLive.activeTabId, true);
    for (const chatId of Array.from(touchedChatIds)) {
      if (tabBytes.has(chatId)) tryKeep(chatId, keepIds.size === 0);
    }
    for (let i = activeTabPool.length - 1; i >= 0; i -= 1) {
      tryKeep(activeTabPool[i].id, keepIds.size === 0);
      if (keepIds.size >= config.maxActiveTabs) break;
    }

    // Hot runtime-only entries keep their place while the budget allows,
    // touched chats first; the rest roll over below.
    const keptOrphans = new Set<string>();
    const orphanOrder = [
      ...orphanRuntime.filter((item) => touchedChatIds.has(item.key)),
      ...orphanRuntime.filter((item) => !touchedChatIds.has(item.key)),
    ];
    for (const item of orphanOrder) {
      if (keptBytes + item.size > config.maxActiveBytes) continue;
      keptOrphans.add(item.key);
      keptBytes += item.size;
    }

    const coldTabs: ChatIndexEntry[] = [];
    const hotTabs: ChatIndexEntry[] = [];
    for (const tab of activeTabPool) {
      if (keepIds.has(tab.id)) hotTabs.push(tab);
      else coldTabs.push(tab);
    }
    activeTabs = hotTabs;

    // Partition `coldTabs` into bounded immutable archived segments.
    let chunkTabs: ChatIndexEntry[] = [];
    let chunkRuntime: Array<[string, ChatRuntimeState]> = [];
    let chunkBytes = 0;
    const flushChunk = (): void => {
      if (chunkTabs.length === 0 && chunkRuntime.length === 0) return;
      newSegments.push({
        sequence: nextSequence,
        tabs: chunkTabs,
        runtimeEntries: chunkRuntime,
      });
      nextSequence += 1;
      chunkTabs = [];
      chunkRuntime = [];
      chunkBytes = 0;
    };

    for (const tab of coldTabs) {
      const size = tabBytes.get(tab.id) ?? 0;
      if (
        chunkTabs.length > 0 &&
        (chunkTabs.length >= config.maxArchivedSegmentTabs ||
          chunkBytes + size > config.maxArchivedSegmentBytes)
      ) {
        flushChunk();
      }
      chunkTabs.push(tab);
      const runtime = activeRuntimeMap.get(tab.id);
      if (runtime !== undefined) {
        chunkRuntime.push([tab.id, runtime]);
        activeRuntimeMap.delete(tab.id);
      }
      chunkBytes += size;
    }
    flushChunk();

    // Cold runtime-only entries get their own bounded segments.
    for (const item of orphanOrder) {
      if (keptOrphans.has(item.key)) continue;
      if (
        chunkRuntime.length > 0 &&
        (chunkRuntime.length >= config.maxArchivedSegmentTabs ||
          chunkBytes + item.size > config.maxArchivedSegmentBytes)
      )
        flushChunk();
      chunkRuntime.push([item.key, item.runtime]);
      activeRuntimeMap.delete(item.key);
      chunkBytes += item.size;
    }
    flushChunk();
  }

  // If no segments exist (neither retained nor newly rolled over), stay monolithic.
  if (retainedSegments.length === 0 && newSegments.length === 0) {
    return { kind: 'monolithic' };
  }

  const activeRuntimeEntries: Array<[string, ChatRuntimeState]> = [];
  for (const key of nextRuntimeOrder) {
    const entry = activeRuntimeMap.get(key);
    if (entry !== undefined) activeRuntimeEntries.push([key, entry]);
  }

  const keyOrder: string[] = [];
  const scalarFields: Record<string, unknown> = {};
  for (const key of Object.keys(nextLive)) {
    if (key === 'liveIndexSegments') continue;
    const value: unknown = Reflect.get(nextLive, key);
    if (
      value === undefined ||
      typeof value === 'function' ||
      typeof value === 'symbol'
    )
      continue;
    keyOrder.push(key);
    if (key !== 'tabs' && key !== 'runtimeByChatId')
      defineProperty(scalarFields, key, value);
  }
  keyOrder.push('liveIndexSegments');

  return {
    kind: 'segmented',
    retainedSegments,
    newSegments,
    activeTabs,
    activeRuntimeEntries,
    tabOrder: nextTabOrder,
    runtimeOrder: nextRuntimeOrder,
    nextSequence,
    scalarFields,
    keyOrder,
    buildTracking(writtenSegments): LiveIndexSegmentTracking {
      const allSegments = [
        ...retainedSegments,
        ...writtenSegments.map((item) => item.descriptor),
      ];
      const nextArchivedTabs = new Map(unchangedArchivedTabs);
      const nextArchivedRuntime = new Map(unchangedArchivedRuntime);
      for (const written of writtenSegments) {
        for (const tab of written.tabs)
          nextArchivedTabs.set(tab.id, {
            segmentId: written.descriptor.id,
            tab,
          });
        for (const [key, runtime] of written.runtimeEntries)
          nextArchivedRuntime.set(key, {
            segmentId: written.descriptor.id,
            runtime,
          });
      }
      return {
        nextSequence,
        segments: allSegments,
        archivedTabs: nextArchivedTabs,
        archivedRuntime: nextArchivedRuntime,
      };
    },
  };
}

/** Build the serialized active `live-index.json` object for a segmented plan. */
export function buildSegmentedLiveIndexObject(
  plan: SegmentedLiveIndexPlan,
  writtenDescriptors: readonly LiveIndexSegmentDescriptor[],
): Record<string, unknown> {
  const metadata: LiveIndexSegmentsMetadata = {
    format: LIVE_INDEX_SEGMENT_FORMAT,
    nextSequence: plan.nextSequence,
    segments: [...plan.retainedSegments, ...writtenDescriptors],
    tabOrder: plan.tabOrder,
    runtimeOrder: plan.runtimeOrder,
  };
  const activeRuntime: Record<string, ChatRuntimeState> = {};
  for (const [key, value] of plan.activeRuntimeEntries)
    defineProperty(activeRuntime, key, value);
  const output: Record<string, unknown> = {};
  for (const key of plan.keyOrder) {
    if (key === 'version')
      defineProperty(output, 'version', SEGMENTED_LIVE_INDEX_VERSION);
    else if (key === 'tabs') defineProperty(output, 'tabs', plan.activeTabs);
    else if (key === 'runtimeByChatId')
      defineProperty(output, 'runtimeByChatId', activeRuntime);
    else if (key === 'liveIndexSegments')
      defineProperty(output, 'liveIndexSegments', metadata);
    else defineProperty(output, key, plan.scalarFields[key]);
  }
  return output;
}

/**
 * In-process writer for one immutable archived segment (used for sealed
 * workflow scopes or when off-thread checkpointing is disabled).
 */
export async function writeArchivedSegmentInProcess(
  scopeDirectory: string,
  sealing: ChatScopeSealing,
  segment: PlannedArchivedSegment,
): Promise<LiveIndexSegmentDescriptor> {
  const segmentsDir = liveIndexSegmentsDirectory(scopeDirectory);
  await mkdir(segmentsDir, { recursive: true });
  const runtimeByChatId: Record<string, ChatRuntimeState> = {};
  const runtimeIds: string[] = [];
  for (const [key, value] of segment.runtimeEntries) {
    defineProperty(runtimeByChatId, key, value);
    runtimeIds.push(key);
  }
  const contentHash = createHash('sha256')
    .update(
      JSON.stringify({
        version: 1,
        tabs: segment.tabs,
        runtimeByChatId,
      }),
    )
    .digest('hex');
  const id = formatLiveIndexSegmentId(segment.sequence, contentHash);
  const payload = {
    version: 1,
    id,
    tabs: segment.tabs,
    runtimeByChatId,
  };
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const sha256 = createHash('sha256').update(plaintext).digest('hex');
  const finalPath = liveIndexSegmentFilePath(scopeDirectory, id);
  const tempPath = `${finalPath}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    await writeChatScopeRecordValues(
      chatIndexRecord(sealing, liveIndexSegmentRecordName(id)),
      tempPath,
      [payload],
      { pretty: false },
    );
    await rename(tempPath, finalPath);
    renamed = true;
  } finally {
    if (!renamed) await rm(tempPath, { force: true });
  }
  return {
    id,
    sha256,
    tabCount: segment.tabs.length,
    byteLength: plaintext.byteLength,
    tabIds: segment.tabs.map((tab) => tab.id),
    runtimeIds,
  };
}

/** Remove unpublished `.tmp` segment files left by a crash mid-write. */
export async function removeLiveIndexSegmentTemporaries(
  scopeDirectory: string,
): Promise<boolean> {
  const segmentsDir = liveIndexSegmentsDirectory(scopeDirectory);
  let names: string[];
  try {
    names = await readdir(segmentsDir);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return false;
    throw error;
  }
  let removed = false;
  for (const name of names) {
    if (SEGMENT_TEMP_PATTERN.test(name)) {
      await rm(join(segmentsDir, name), { force: true });
      removed = true;
    }
  }
  if (removed) await fsyncDirectory(segmentsDir);
  return removed;
}

/**
 * Remove segment files no longer referenced by the published `live-index.json`
 * (and any `.tmp` leftovers). Must ONLY be called after publication completes
 * and the checkpoint marker is gone (or during recovery with no active marker).
 */
export async function pruneUnreferencedLiveIndexSegments(
  scopeDirectory: string,
  referencedSegmentIds: ReadonlySet<string>,
): Promise<boolean> {
  const segmentsDir = liveIndexSegmentsDirectory(scopeDirectory);
  let names: string[];
  try {
    names = await readdir(segmentsDir);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return false;
    throw error;
  }
  let removed = false;
  let remaining = 0;
  for (const name of names) {
    if (SEGMENT_TEMP_PATTERN.test(name)) {
      await rm(join(segmentsDir, name), { force: true });
      removed = true;
      continue;
    }
    const match = SEGMENT_FILE_PATTERN.exec(name);
    if (match && !referencedSegmentIds.has(match[1])) {
      await rm(join(segmentsDir, name), { force: true });
      removed = true;
      continue;
    }
    remaining += 1;
  }
  if (remaining === 0 && referencedSegmentIds.size === 0) {
    await rm(segmentsDir, { recursive: true, force: true });
    await fsyncDirectory(scopeDirectory);
    return true;
  }
  if (removed) await fsyncDirectory(segmentsDir);
  return removed;
}
