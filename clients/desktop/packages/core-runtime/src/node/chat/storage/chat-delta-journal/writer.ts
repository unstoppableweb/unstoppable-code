import type {
  DelegationRegistryWriter,
  DelegationRegistryChildWrite,
  DelegationRegistryCheckpoint,
  DelegationRegistryCheckpointReader,
  DelegationRegistryCheckpointWriter,
  DelegationRegistryGenerationMutation,
  DelegationRegistryGenerationResult,
  DelegationRegistryJournalEffect,
  DelegationRegistryReceiptMutation,
  DelegationRegistrySettleMutation,
} from './delegation-registry-api';
import { createHash, randomUUID } from 'node:crypto';
import {
  canonicalCardState,
  chooseSettlementCardDraft,
} from '../../delegation/card-state-rules';
import { CardStateV2Schema } from '@canopy/protocol/canopy-core';
import { isDeepStrictEqual } from 'node:util';
import { basename, dirname, join } from 'node:path';
import type { TranscriptDescriptor } from '@canopy/agent-transcript/transcript-storage';
import type { DelegationChildRow } from '@canopy/agent-transcript';
import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import type { PersistedCommandReceipt } from '../documents';
import {
  recordChatStorageAtomicReplacement,
  recordChatStorageDeltaJournalCheckpoint,
  recordChatStorageFileSync,
  recordChatStorageFileWrite,
  recordChatStorageIndexSerializations,
} from '../../chat-storage-activity';
import {
  assertChatStorageIndexes,
  type ChatStorageV2,
} from '../chat-storage-v2';
import type { ChatStorageIndexes } from '../chat-storage-transactions';
import {
  assertTranscriptIdentity,
  CreatedArtifacts,
} from '../chat-transcript-artifacts';
import {
  assertTranscriptRowWithinLimit,
  ChatTranscriptLog,
  TranscriptStreamStore,
  isDelegationChildRow,
  prepareRowsWithActiveTail,
  readCompleteTranscriptRows,
  transcriptFieldPolicy,
  type TranscriptActiveProjection,
  type TranscriptFieldMode,
} from '../chat-transcript-log';
import type { ActiveRowAnchor } from '../chat-transcript-live-positions';
import {
  iterateAsync,
  writeBufferFully,
  writeJsonValuesCooperatively,
} from '../cooperative-json';
import type { FileHandle } from 'node:fs/promises';
import { mapWithConcurrency } from '../../../concurrency';
import {
  confinedFsFor,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rethrowConfinementError,
  rm,
  stat,
} from '../confined-fs';
import { ChatScopePathEscapeError } from '../../host/workspace/chat-scope-paths';
import { fsyncDirectory } from '../directory-sync';
import { isPathInside } from '../../../path-safety';
import { isErrnoException, isRecord } from '../../../type-guards';
import type { StorageOwnershipRow } from '../../../../storage';
import type { ChatStorageWriterPrincipal } from '../../../agent/hosting';
import {
  admitChatStorageWriter,
  type ChatStorageWriterAdmission,
} from './writer-lock';

export {
  admitChatStorageWriter,
  CHAT_SCOPE_WRITER_LOCKS_DIRECTORY,
  releaseChatScopeWriterLock,
  removeChatScopeWriterLock,
} from './writer-lock';
import {
  chatIndexRecord,
  chatDelegationFileRecord,
  chatManifestRecord,
  chatScopeSealingForDirectory,
  encodeChatScopeRecord,
  decodeChatScopeRecordText,
  encodeChatScopeRecordText,
  sealChatJournalFrame,
  isChatScopeRecordEmpty,
  readChatScopeRecordText,
  writeChatScopeRecordValues,
  type ChatScopeRecord,
  type ChatScopeSealing,
} from '../chat-scope-file-codec';
import {
  assertNoNewerChatStorageManifest,
  ChatDeltaJournalIntegrityError,
  DELTA_CHECKPOINT_MARKER_NAME,
  DELTA_CHECKPOINT_STAGED_SUFFIX,
  DELTA_CHECKPOINT_WORK_DIRECTORY,
  DELTA_JOURNAL_FILE_NAME,
  DELTA_JOURNAL_V2_FILE_NAME,
  DELTA_JOURNAL_V2_FORMAT,
  DELTA_JOURNAL_V2_GENESIS_DIGEST,
  DELTA_JOURNAL_FORMAT,
  DELTA_JOURNAL_GENESIS_DIGEST,
  DELTA_JOURNAL_MANIFEST_VERSION,
  DELTA_JOURNAL_QUARANTINE_PREFIX,
  DELTA_JOURNAL_ECHO_QUARANTINE_PREFIX,
  FRAME_HEADER_BYTES,
  decodeDeltaJournalRecord,
  decodeDeltaJournalV2Record,
  encodeDeltaJournalFrame,
  frameDeltaJournalPayload,
  type AnyDeltaJournalRecord,
  isActiveEffect,
  isDeltaJournalStorageManifest,
  journalFileFor,
  parseChatStorageManifest,
  transcriptTargetKey,
  type DeltaJournalStorageManifest,
  type DeltaJournalTailReason,
  type DeltaJournalTranscriptEffect,
  type DeltaJournalV2TranscriptEffect,
  type Format4StorageManifest,
} from './format';
import type {
  TranscriptStreamDescriptor,
  TranscriptStreamDescriptorUpdate,
  TranscriptStreamRegistration,
  TranscriptTarget,
} from '@canopy/protocol/canopy-core';
import {
  canonicalDelegationJson,
  delegationTranscriptSettlementDigest,
} from '../../delegation/settlement-identity';
import { validateDelegationReceiptEntry } from '../../delegation/receipt-reply';
import {
  type DelegationTranscriptGeneration,
  type DelegationTranscriptGenerationEntry,
  type DelegationTranscriptGenerationRequest,
  type DelegationTranscriptRegistryIdentity,
  type DelegationTranscriptResultAnswerRequest,
  type DelegationTranscriptResultEntry,
  type DelegationTranscriptReceiptAppendResult,
  type DelegationTranscriptReceiptEntry,
  type DelegationTranscriptReceiptIdentity,
  type DelegationTranscriptResultRequest,
  type DelegationTranscriptResultsPage,
  type DelegationTranscriptGenerationsPage,
  type DelegationTranscriptRegistryPageRequest,
  type DelegationTranscriptTarget,
  type DelegationTranscriptContentRange,
  type DelegationTranscriptSettleRequest,
  type DelegationTranscriptSettleResult,
  DELEGATION_REGISTRY_MAX_ENTRY_BYTES,
} from '../../delegation/transcript-port';
import { DelegationRegistryOperationError } from './delegation-registry-error';
import { createDelegationRegistryReader } from './delegation-registry-reader';
import { DelegationRegistryStore } from './delegation-registry-store';
import {
  registryEffectIdentity,
  registryOwner,
  registryOwnerKey,
  type RegistryIdentity,
} from './delegation-registry-owner';
import {
  delegationStreamKey,
  delegationTranscriptPaths,
} from '../transcript-stream-paths';
import {
  createEmptyStreamDescriptor,
  encodeStreamRegistry,
  loadStreamCatalog,
  loadStreamRegistry,
  parseStreamRegistry,
  parseStreamCatalog,
  parseStreamDescriptor,
  applyStreamDescriptorUpdate,
  encodeStreamMetadata,
  readStreamMetadata,
  stageStreamMetadata,
  streamCatalogPath,
  streamRegistryPaths,
  validateStreamClosure,
} from './stream-registry';
import {
  checkpointAnchorCapturePath,
  encodeCheckpointAnchorCapture,
  readCheckpointAnchorCapture,
} from './checkpoint-anchors';
import {
  activeTurnDelta,
  journalCheckpointDue,
  type ActiveTurnDelta,
} from './active-turn';
import { GroupCommitQueue, type GroupCommitBatch } from './group-commit';
import { diffChatIndexes } from './index-delta';
import {
  applyTranscriptEffect,
  withTranscriptDescriptors,
} from './materialize';
import {
  applyRecordMetadata,
  assertJournalCovers,
  DELTA_INDEX_FILE_NAMES,
  readCheckpointState,
  readDeltaJournal,
  recordsAfter,
  replayIndexMetadata,
  replayIndexMetadataCooperative,
  verifyRecordArtifacts,
  primaryEffects,
  type JournalCommit,
  type DeltaCheckpointMarker,
  type DeltaCheckpointState,
  type DeltaJournalContents,
} from './replay';
import {
  buildSegmentedLiveIndexObject,
  liveIndexSegmentsDirectory,
  planSegmentedLiveIndex,
  pruneUnreferencedLiveIndexSegments,
  removeLiveIndexSegmentTemporaries,
  writeArchivedSegmentInProcess,
  type LiveIndexSegmentDescriptor,
  type LiveIndexSegmentationOptions,
  type LiveIndexSegmentTracking,
} from './live-index-segments';
import {
  openCheckpointWorkerSession,
  type CheckpointWorkerSession,
} from './checkpoint-worker';

export { type LiveIndexSegmentationOptions };
import {
  ChatTranscriptOverlay,
  messageDigest,
  upsertActiveMessages,
  type TranscriptOverlayBase,
} from './transcript-overlay';
import { isPersistedChatMessage } from '../persisted-chat-message-validation';
import {
  ChildJournalOverlay,
  readMergedChildStreamPage,
  type ChildStreamCompatibilitySource,
  type ChildStreamPageOptions,
} from './child-overlay';

export class DeltaJournalCheckpointRequiredError extends Error {
  public override readonly name = 'DeltaJournalCheckpointRequiredError';
}

export const DELTA_JOURNAL_CHECKPOINT_BYTES = 4 * 1024 * 1024;
const QUARANTINE_TEMPORARY_PREFIX = `.${DELTA_JOURNAL_QUARANTINE_PREFIX}`;

interface QuarantineFamily {
  prefix: string;
  extension: string;
  boundary: Extract<
    DeltaJournalBoundary,
    'tail-quarantined' | 'echo-quarantined'
  >;
}
const TAIL_QUARANTINE: QuarantineFamily = {
  prefix: DELTA_JOURNAL_QUARANTINE_PREFIX,
  extension: '.bin',
  boundary: 'tail-quarantined',
};
const ECHO_QUARANTINE: QuarantineFamily = {
  prefix: DELTA_JOURNAL_ECHO_QUARANTINE_PREFIX,
  extension: '.json',
  boundary: 'echo-quarantined',
};
const STREAM_METADATA_IO_CONCURRENCY = 16;

type Settled<T> = { ok: true; value: T } | { ok: false };

async function eachStreamMetadataFile<T, R>(
  items: readonly T[],
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  let failure: { error: unknown } | undefined;
  const settled = await mapWithConcurrency(
    items,
    STREAM_METADATA_IO_CONCURRENCY,
    async (item): Promise<Settled<R>> => {
      if (failure) return { ok: false };
      try {
        return { ok: true, value: await task(item) };
      } catch (error) {
        failure ??= { error };
        return { ok: false };
      }
    },
  );
  if (failure) throw failure.error;
  return settled.flatMap((outcome): R[] => (outcome.ok ? [outcome.value] : []));
}

const manifestGenerations = new Map<string, number>();

function manifestGeneration(directory: string): number {
  return manifestGenerations.get(directory) ?? 0;
}

function quarantineOrdinal(
  name: string,
  family: QuarantineFamily = TAIL_QUARANTINE,
): number | undefined {
  if (!name.startsWith(family.prefix) || !name.endsWith(family.extension))
    return undefined;
  const ordinal = name.slice(
    family.prefix.length,
    name.length - family.extension.length,
  );
  return /^\d+$/.test(ordinal) ? Number(ordinal) : undefined;
}

function isQuarantineTemporary(name: string): boolean {
  return name.startsWith(QUARANTINE_TEMPORARY_PREFIX) && name.endsWith('.tmp');
}

function isJournalTemporary(name: string): boolean {
  return /^(?:delta-journal(?:-v2)?\.log|delta-checkpoint\.json|(?:live|archive|recovery)-index\.json\.checkpoint)\.[0-9a-f-]{36}\.tmp$/i.test(
    name,
  );
}

async function removeJournalTemporaries(directory: string): Promise<boolean> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return false;
    throw error;
  }
  let removed = false;
  for (const name of names)
    if (isJournalTemporary(name)) {
      await rm(join(directory, name), { force: true });
      removed = true;
    }
  if (removed) await fsyncDirectory(directory);
  return removed;
}

export const DELTA_JOURNAL_MUTATION_ID_WINDOW = 4096;

export type ChatScopeWriterAdmission = ChatStorageWriterAdmission;

function admissionOf(
  options: ChatScopeWriterAdmission,
): ChatScopeWriterAdmission {
  return {
    ...(options.writerPrincipal
      ? { writerPrincipal: options.writerPrincipal }
      : {}),
    ...(options.ownershipRows ? { ownershipRows: options.ownershipRows } : {}),
  };
}

function admitChatScopeWriter(
  store: ChatStorageV2,
  options: ChatScopeWriterAdmission,
): Promise<void> {
  return admitChatStorageWriter(store.directory, options);
}

export type DeltaJournalWrite =
  | {
      chatId: string;
      target?: TranscriptTarget;
      kind:
        | 'append'
        | 'active'
        | 'active-replace'
        | 'active-upsert'
        | 'replace'
        | 'delete';
      messages?:
        | Iterable<PersistedChatMessage>
        | AsyncIterable<PersistedChatMessage>;
      activeTailCount?: number;
    }
  | {
      chatId: string;
      target?: TranscriptTarget;
      kind: 'patch';
      patches: readonly PersistedChatMessage[];
      removedMessageIds: readonly string[];
      tail: readonly PersistedChatMessage[];
      activeTailCount?: number;
    };

export interface DeltaJournalCommitInput {
  expectedRevision: number;
  next: ChatStorageIndexes;
  writes: readonly DeltaJournalWrite[];
  mutationIds: readonly string[];
  streamRegistrations?: readonly {
    target: Extract<TranscriptTarget, { kind: 'delegation' }>;
    streamKey: string;
    openedAt?: number;
  }[];
  streamDescriptorUpdates?: readonly {
    target: Extract<TranscriptTarget, { kind: 'delegation' }>;
    update: TranscriptStreamDescriptorUpdate;
  }[];
  childWrites?: readonly DelegationRegistryChildWrite[];
  registryEffects?: readonly DelegationRegistryJournalEffect[];
  created?: CreatedArtifacts;
  preparePublish?: () => Promise<void>;
  beforePublish?: () => void;
  onPublished?: () => void;
  beforeAdmit?: () => void;
}

export type DeltaJournalCommitResult =
  | { applied: true; revision: number; indexes: ChatStorageIndexes }
  | { applied: false; revision: number };

export interface DeltaJournalAdmission {
  result: DeltaJournalCommitResult;
  durable: Promise<void>;
}

export type DeltaJournalDiagnostic =
  | DeltaJournalTornTailDiagnostic
  | DeltaJournalConflictingEchoDiagnostic;

export interface DeltaJournalConflictingEchoDiagnostic {
  kind: 'delta_journal_conflicting_echo_quarantined';
  rowCount: number;
  journalQuarantineFile: string;
}

export interface DeltaJournalTornTailDiagnostic {
  kind: 'delta_journal_torn_tail_dropped';
  journalBytes: number;
  recordBytes: number;
  recordCount: number;
  journalTailReason: DeltaJournalTailReason;
  journalQuarantineFile?: string;
}

export type DeltaJournalBoundary =
  | 'record-written'
  | 'record-synced'
  | 'tail-quarantined'
  | 'echo-quarantined'
  | 'tail-truncated'
  | 'catalog-temp-written'
  | 'catalog-temp-synced'
  | 'segment-temp-written'
  | 'segment-temp-synced'
  | 'segment-renamed'
  | 'segment-directory-synced'
  | 'manifest-published'
  | 'manifest-temp-written'
  | 'manifest-temp-synced'
  | 'manifest-directory-synced'
  | 'writer-reopened'
  | 'checkpoint-transcripts-applied'
  | 'checkpoint-child-append-prepared'
  | 'checkpoint-live-segments-written'
  | 'checkpoint-metadata-staged'
  | 'checkpoint-publishing-marked'
  | 'checkpoint-descriptors-published'
  | 'checkpoint-registries-published'
  | 'checkpoint-catalog-published'
  | 'checkpoint-indexes-published'
  | 'checkpoint-journal-rotated'
  | 'checkpoint-removed-parents'
  | 'marker-removed'
  | 'registry-answer-published'
  | 'registry-settle-admitted'
  | 'finalize-artifact'
  | 'finalize-journal'
  | 'finalize-checkpoint'
  | 'receipt-effect';

export interface ChatDeltaJournalWriterOptions {
  writerPrincipal?: ChatStorageWriterPrincipal;
  ownershipRows?: readonly StorageOwnershipRow[];
  onBoundary?: (boundary: DeltaJournalBoundary) => Promise<void>;
  onDiagnostic?: (diagnostic: DeltaJournalDiagnostic) => void;
  checkpointJournalBytes?: number;
  onChildLogTotals?: (metrics: {
    readonly committedBytesRead: number;
    readonly committedRowCount: number;
    readonly appendedRowCount: number;
    readonly committedLogSegmentsRead: number;
    readonly hashBufferAllocationCount: number;
    readonly hashBufferBytesPerAllocation: number;
  }) => void;
  maxManifestVersion?: 3 | 4;
  incrementalStreamMetadata?: boolean;
  log?: ChatTranscriptLog;
  liveIndexSegmentation?: LiveIndexSegmentationOptions;
  offThreadCheckpoint?: boolean;
}

interface ActiveRun {
  messages?: PersistedChatMessage[];
  upserts: PersistedChatMessage[][];
  transcriptRevision: number;
}

interface PreparedRecord {
  base: JournalCommit;
  encoded: { frame: Buffer; digest: string };
  record: JournalCommit;
  indexes: ChatStorageIndexes;
  admitted: Map<string, ChatTranscriptOverlay>;
  admittedChildren: Map<string, ChildJournalOverlay>;
  admittedDescriptors: Map<string, TranscriptStreamDescriptor>;
  primaryRecord: boolean;
}

interface WriterState {
  checkpointIndexes: ChatStorageIndexes;
  indexes: ChatStorageIndexes;
  records: JournalCommit[];
  overlays: Map<string, ChatTranscriptOverlay>;
  childOverlays: Map<string, ChildJournalOverlay>;
  descriptorOverlays: Map<string, TranscriptStreamDescriptor>;
  lastDigest: string;
  journalBytes: number;
  mutationIds: Set<string>;
  registeredTargets: TranscriptTarget[];
  primaryRecordCount: number;
  liveIndexTracking?: LiveIndexSegmentTracking;
}

function jsonKeysOf(value: object, ignoreKey?: string): string[] {
  const keys: string[] = [];
  for (const key of Object.keys(value)) {
    if (key === ignoreKey) continue;
    const entry: unknown = Reflect.get(value, key);
    if (
      entry === undefined ||
      typeof entry === 'function' ||
      typeof entry === 'symbol'
    )
      continue;
    keys.push(key);
  }
  return keys;
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (
    typeof a !== 'object' ||
    typeof b !== 'object' ||
    a === null ||
    b === null
  )
    return JSON.stringify(a) === JSON.stringify(b);
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
      return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] === b[i]) continue;
      if (!sameJsonValue(a[i], b[i])) return false;
    }
    return true;
  }
  const keysA = jsonKeysOf(a);
  const keysB = jsonKeysOf(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i];
    if (key !== keysB[i]) return false;
    const valA: unknown = Reflect.get(a, key);
    const valB: unknown = Reflect.get(b, key);
    if (valA === valB) continue;
    if (!sameJsonValue(valA, valB)) return false;
  }
  return true;
}

function sameObjectIgnoringKey(
  a: object,
  b: object,
  ignoreKey: string,
): boolean {
  if (a === b) return true;
  const keysA = jsonKeysOf(a, ignoreKey);
  const keysB = jsonKeysOf(b, ignoreKey);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i];
    if (key !== keysB[i]) return false;
    const valA: unknown = Reflect.get(a, key);
    const valB: unknown = Reflect.get(b, key);
    if (valA === valB) continue;
    if (!sameJsonValue(valA, valB)) return false;
  }
  return true;
}

function sameNonRevisionIndexState(
  a: ChatStorageIndexes,
  b: ChatStorageIndexes,
): boolean {
  return (
    sameObjectIgnoringKey(a.live, b.live, 'revision') &&
    sameObjectIgnoringKey(a.archive, b.archive, 'revision') &&
    sameObjectIgnoringKey(a.recovery, b.recovery, 'mutationIds')
  );
}

function referencedSegmentIds(
  tracking: LiveIndexSegmentTracking | undefined,
): Set<string> {
  return new Set(tracking?.segments.map((segment) => segment.id) ?? []);
}

function withPrimaryEffects(
  record: JournalCommit,
  applied: readonly DeltaJournalTranscriptEffect[],
): JournalCommit {
  const changed = primaryEffects(record).some((effect, index) => {
    const replay = applied[index];
    return (
      isActiveEffect(effect) &&
      replay !== undefined &&
      isActiveEffect(replay) &&
      replay.messages !== effect.messages
    );
  });
  if (!changed) return record;
  if (record.v === 1) return { ...record, transcripts: [...applied] };
  let index = 0;
  return {
    ...record,
    transcripts: record.transcripts.map((effect) => {
      if (
        effect.kind === 'child-upsert' ||
        effect.kind === 'child-settle' ||
        effect.target.kind !== 'primary'
      )
        return effect;
      const replay = applied[index];
      index += 1;
      if (
        replay === undefined ||
        !isActiveEffect(replay) ||
        (effect.kind !== 'active' &&
          effect.kind !== 'active-replace' &&
          effect.kind !== 'active-upsert')
      )
        return effect;
      return { ...effect, messages: replay.messages };
    }),
  };
}

function chatIds(indexes: ChatStorageIndexes): Set<string> {
  return new Set([
    ...indexes.live.tabs.map((tab) => tab.id),
    ...indexes.archive.archived.map((entry) => entry.tab.id),
  ]);
}

function indexedTranscriptRevision(
  indexes: ChatStorageIndexes,
  chatId: string,
): number {
  const entry =
    indexes.live.tabs.find((tab) => tab.id === chatId) ??
    indexes.archive.archived.find((candidate) => candidate.tab.id === chatId)
      ?.tab;
  return entry?.transcript?.transcriptRevision ?? 0;
}

async function writeAt(
  handle: FileHandle,
  bytes: Buffer,
  position: number,
): Promise<void> {
  await writeBufferFully(bytes, async (buffer, offset, length) => {
    const { bytesWritten } = await handle.write(
      buffer,
      offset,
      length,
      position + offset,
    );
    return bytesWritten;
  });
}

function assertUniqueIds(messages: readonly PersistedChatMessage[]): void {
  const ids = new Set<string>();
  for (const message of messages) {
    if (ids.has(message.id)) throw new Error('Duplicate prepared message id');
    ids.add(message.id);
  }
}

async function writeAtomicJson(
  record: ChatScopeRecord | undefined,
  path: string,
  value: unknown,
  boundary?: (point: DeltaJournalBoundary) => Promise<void>,
  boundaryPoints: {
    written: DeltaJournalBoundary;
    synced: DeltaJournalBoundary;
    published?: DeltaJournalBoundary;
    directorySynced?: DeltaJournalBoundary;
  } = {
    written: 'manifest-temp-written',
    synced: 'manifest-temp-synced',
    published: 'manifest-published',
    directorySynced: 'manifest-directory-synced',
  },
): Promise<void> {
  const files = confinedFsFor(dirname(path));
  const temporary = `${path}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    if (boundary) {
      const bytes = record
        ? await encodeChatScopeRecord(record, value)
        : Buffer.from(JSON.stringify(value));
      const handle = await files.open(temporary, 'wx', 0o600);
      try {
        await writeAt(handle, bytes, 0);
        recordChatStorageFileWrite(temporary, bytes.length, true);
        await boundary(boundaryPoints.written);
        await handle.sync();
        recordChatStorageFileSync(temporary);
        await boundary(boundaryPoints.synced);
      } finally {
        await handle.close();
      }
    } else if (record)
      await writeChatScopeRecordValues(record, temporary, [value], {
        pretty: false,
      });
    else
      await writeJsonValuesCooperatively(temporary, [value], { pretty: false });
    await files.rename(temporary, path);
    renamed = true;
    recordChatStorageAtomicReplacement(path);
    if (boundaryPoints.published) await boundary?.(boundaryPoints.published);
    await fsyncDirectory(dirname(path));
    if (boundaryPoints.directorySynced)
      await boundary?.(boundaryPoints.directorySynced);
  } finally {
    if (!renamed) await files.rm(temporary, { force: true });
  }
}

async function encodeJournalFrame(
  sealing: ChatScopeSealing,
  offset: number,
  record: AnyDeltaJournalRecord,
): Promise<{ frame: Buffer; digest: string }> {
  if (!sealing.sealed) return encodeDeltaJournalFrame(record);
  return frameDeltaJournalPayload(
    await sealChatJournalFrame(
      sealing,
      offset,
      Buffer.from(JSON.stringify(record), 'utf8'),
    ),
  );
}

async function writeJournalSegment(
  directory: string,
  scopeId: string,
  baseRevision: number,
  prev: string,
  syncDirectory = true,
  version: 1 | 2 = 1,
  boundary?: (point: DeltaJournalBoundary) => Promise<void>,
): Promise<{ digest: string; bytes: number }> {
  const path = join(
    directory,
    version === 1 ? DELTA_JOURNAL_FILE_NAME : DELTA_JOURNAL_V2_FILE_NAME,
  );
  const { frame, digest } = await encodeJournalFrame(
    chatScopeSealingForDirectory(directory, scopeId),
    0,
    { type: 'segment', v: version, scopeId, baseRevision, prev },
  );
  const temporary = `${path}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await writeAt(handle, frame, 0);
      recordChatStorageFileWrite(temporary, frame.length, true);
      await boundary?.('segment-temp-written');
      await handle.sync();
      recordChatStorageFileSync(temporary);
      await boundary?.('segment-temp-synced');
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
    renamed = true;
    recordChatStorageAtomicReplacement(path);
    await boundary?.('segment-renamed');
    if (syncDirectory) await fsyncDirectory(directory);
    if (syncDirectory) await boundary?.('segment-directory-synced');
  } finally {
    if (!renamed) await rm(temporary, { force: true });
  }
  return { digest, bytes: frame.length };
}

interface ChildLogTotals {
  committedRowCount: number;
  committedByteLength: number;
  committedSha256: string;
}

type ChildAdmissionEffect = Extract<
  DelegationRegistryJournalEffect,
  { kind: 'child-admission' }
>;

function childAdmissionEffects(
  target: ChildAdmissionEffect['target'],
  items: ChildAdmissionEffect['items'],
): ChildAdmissionEffect[] {
  const envelope = Buffer.byteLength(
    canonicalDelegationJson({ kind: 'child-admission', target, items: [] }),
    'utf8',
  );
  const effects: ChildAdmissionEffect[] = [];
  let chunk: ChildAdmissionEffect['items'][number][] = [];
  let bytes = envelope;
  for (const item of items) {
    const size = Buffer.byteLength(canonicalDelegationJson(item), 'utf8') + 1;
    if (
      chunk.length > 0 &&
      bytes + size > DELEGATION_REGISTRY_MAX_ENTRY_BYTES
    ) {
      effects.push({ kind: 'child-admission', target, items: chunk });
      chunk = [];
      bytes = envelope;
    }
    chunk.push(item);
    bytes += size;
  }
  if (chunk.length > 0)
    effects.push({ kind: 'child-admission', target, items: chunk });
  return effects;
}

function receiptMatches(
  receipt: ChildLogTotals,
  totals: ChildLogTotals,
): boolean {
  return (
    receipt.committedRowCount === totals.committedRowCount &&
    receipt.committedByteLength === totals.committedByteLength &&
    receipt.committedSha256 === totals.committedSha256
  );
}

function registryError(
  code:
    | 'invalid_request'
    | 'not_found'
    | 'conflict'
    | 'corruption'
    | 'answer_unavailable'
    | 'unsupported_format'
    | 'stale_identity',
  message: string,
  extra: {
    storedLastResultIndex?: number;
    storedItemRevision?: number;
  } = {},
): never {
  throw new DelegationRegistryOperationError({
    code,
    message,
    retryable: false,
    ...extra,
  });
}

function registryIdentityKey(identity: RegistryIdentity): string {
  return registryOwnerKey(identity);
}

function registryIdentityFor(
  target: DelegationTranscriptTarget,
): DelegationTranscriptRegistryIdentity {
  return { chatId: target.chatId, delegationId: target.delegationId };
}

function validRegistryId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

function maximumRowTimestamp(
  existing: number | null,
  rows: readonly DelegationChildRow[],
): number | null {
  let latest = existing;
  for (const row of rows)
    if (latest === null || row.timestamp > latest) latest = row.timestamp;
  return latest;
}

export class ChatDeltaJournalWriter {
  public result(
    input: DelegationTranscriptResultRequest,
  ): Promise<DelegationTranscriptResultEntry | undefined> {
    this.assertRegistryIdentity(input);
    return this.withRegistryRead(() => this.registryReader.result(input));
  }

  public appendDelegationReceipt(
    input: DelegationRegistryReceiptMutation,
  ): Promise<DelegationTranscriptReceiptAppendResult> {
    return this.appendRegistryReceipt(input);
  }

  public receipt(commandId: string): PersistedCommandReceipt | undefined;
  public receipt(
    input: DelegationTranscriptReceiptIdentity,
  ): Promise<DelegationTranscriptReceiptEntry | undefined>;
  public receipt(
    input: string | DelegationTranscriptReceiptIdentity,
  ):
    | PersistedCommandReceipt
    | undefined
    | Promise<DelegationTranscriptReceiptEntry | undefined> {
    if (typeof input === 'string')
      return this.current().indexes.recovery.receipts.find(
        (receipt) => receipt.commandId === input,
      );
    if (this.journalVersion !== 2)
      return registryError(
        'unsupported_format',
        'Delegation receipts require a format 4 journal.',
      );
    this.assertRegistryChat(input.chatId);
    return this.withRegistryRead(() => this.registry.receipt(input));
  }

  private async appendRegistryReceipt(
    input: DelegationRegistryReceiptMutation,
  ): Promise<DelegationTranscriptReceiptAppendResult> {
    if (this.journalVersion !== 2)
      registryError(
        'unsupported_format',
        'Delegation receipts require a format 4 journal.',
      );
    if (!validRegistryId(input.mutationId))
      registryError(
        'invalid_request',
        'The receipt mutation identity is invalid.',
      );
    const validated = validateDelegationReceiptEntry(input.entry);
    if (!validated.ok) registryError('invalid_request', validated.reason);
    const entry = validated.entry;
    this.assertRegistryChat(entry.chatId);
    const identity: DelegationTranscriptReceiptIdentity = {
      chatId: entry.chatId,
      receiptKind: entry.receiptKind,
      key: entry.key,
    };
    const existing = await this.withRegistryRead(() =>
      this.registry.receipt(identity),
    );
    if (existing !== undefined) {
      if (canonicalDelegationJson(existing) !== canonicalDelegationJson(entry))
        registryError(
          'conflict',
          'Receipt identity conflicts with stored entry.',
        );
      return { entry: existing, replayed: true };
    }

    const owner = registryOwner({
      kind: 'chat_receipts',
      chatId: entry.chatId,
    });
    if (owner.kind !== 'chat_receipts')
      registryError('corruption', 'Invalid receipt registry owner.');
    const effect: DelegationRegistryJournalEffect = {
      kind: 'delegation-receipt',
      owner,
      entry,
    };
    const applied = await this.writeRegistryMutation(input.mutationId, [
      effect,
    ]);
    if (applied) return { entry, replayed: false };

    const replayedEntry = await this.withRegistryRead(() =>
      this.registry.receipt(identity),
    );
    if (replayedEntry === undefined)
      registryError('corruption', 'The committed receipt is missing.');
    if (
      canonicalDelegationJson(replayedEntry) !== canonicalDelegationJson(entry)
    )
      registryError(
        'conflict',
        'Receipt identity conflicts with stored entry.',
      );
    return { entry: replayedEntry, replayed: true };
  }

  public resultBySettlementKey(
    input: Parameters<DelegationRegistryWriter['resultBySettlementKey']>[0],
  ): Promise<DelegationTranscriptResultEntry | undefined> {
    this.assertRegistryIdentity(input);
    if (!validRegistryId(input.settlementKey))
      return Promise.reject(
        new DelegationRegistryOperationError({
          code: 'invalid_request',
          message: 'The settlement key is invalid.',
          retryable: false,
        }),
      );
    return this.withRegistryRead(() =>
      this.registryReader.resultBySettlementKey(input),
    );
  }

  public resultByGeneration(
    input: DelegationTranscriptGenerationRequest,
  ): Promise<DelegationTranscriptResultEntry | undefined> {
    this.assertRegistryIdentity(input);
    return this.withRegistryRead(() =>
      this.registryReader.resultByGeneration(input),
    );
  }

  public generation(
    input: DelegationTranscriptGenerationRequest,
  ): Promise<DelegationTranscriptGeneration | undefined> {
    this.assertRegistryIdentity(input);
    return this.withRegistryRead(() => this.registryReader.generation(input));
  }

  public resultsPage(
    input: DelegationTranscriptRegistryPageRequest,
    context: Parameters<DelegationRegistryWriter['resultsPage']>[1],
  ): Promise<DelegationTranscriptResultsPage> {
    this.assertRegistryIdentity(input);
    return this.withRegistryRead(() =>
      this.registryReader.resultsPage(input, context),
    );
  }

  public generationsPage(
    input: DelegationTranscriptRegistryPageRequest,
    context: Parameters<DelegationRegistryWriter['generationsPage']>[1],
  ): Promise<DelegationTranscriptGenerationsPage> {
    this.assertRegistryIdentity(input);
    return this.withRegistryRead(() =>
      this.registryReader.generationsPage(input, context),
    );
  }

  public resultAnswerRange(
    input: DelegationTranscriptResultAnswerRequest,
    signal?: AbortSignal,
  ): Promise<DelegationTranscriptContentRange> {
    this.assertRegistryIdentity(input);
    return this.withRegistryRead(() =>
      this.registryReader.resultAnswerRange(input, signal),
    );
  }

  public itemAdmission(
    input: Parameters<DelegationRegistryWriter['itemAdmission']>[0],
  ): Promise<Awaited<ReturnType<DelegationRegistryWriter['itemAdmission']>>> {
    this.assertRegistryIdentity({
      chatId: input.target.chatId,
      delegationId: input.target.delegationId,
      runGeneration: input.target.runGeneration,
    });
    return this.withRegistryRead(() =>
      this.registryReader.itemAdmission(input),
    );
  }

  public async registerGeneration(
    input: DelegationRegistryGenerationMutation,
  ): Promise<DelegationRegistryGenerationResult> {
    const registration = input.registration;
    const identity = {
      chatId: registration.chatId,
      delegationId: registration.delegationId,
    };
    this.assertRegistryIdentity({
      ...identity,
      runGeneration: registration.runGeneration,
    });
    if (!validRegistryId(input.mutationId))
      registryError(
        'invalid_request',
        'The generation mutation identity is invalid.',
      );
    const entry: DelegationTranscriptGenerationEntry = {
      version: 1,
      kind: 'generation',
      chatId: registration.chatId,
      delegationId: registration.delegationId,
      runGeneration: registration.runGeneration,
      createdAt: registration.createdAt,
      store: registration.store,
      origin: {
        kind: registration.origin.kind,
        ...(registration.origin.anchorMessageId === undefined
          ? {}
          : { anchorMessageId: registration.origin.anchorMessageId }),
        ...(registration.origin.authoredItemId === undefined
          ? {}
          : { authoredItemId: registration.origin.authoredItemId }),
      },
      executionMode: registration.executionMode,
    };
    const effect: DelegationRegistryJournalEffect = {
      kind: 'delegation-generation',
      identity,
      entry,
    };
    const existing = await this.withRegistryRead(() =>
      this.registry.generationEntry({
        ...identity,
        runGeneration: entry.runGeneration,
      }),
    );
    if (existing !== undefined) {
      if (canonicalDelegationJson(existing) !== canonicalDelegationJson(entry))
        registryError(
          'conflict',
          'Generation registration conflicts with the stored entry.',
        );
      return { entry: existing, replayed: true };
    }

    const applied = await this.writeRegistryMutation(input.mutationId, [
      effect,
    ]);
    if (applied) return { entry, replayed: false };
    const replayedEntry = await this.withRegistryRead(() =>
      this.registry.generationEntry({
        ...identity,
        runGeneration: entry.runGeneration,
      }),
    );
    if (
      replayedEntry === undefined ||
      canonicalDelegationJson(replayedEntry) !== canonicalDelegationJson(entry)
    )
      registryError(
        'conflict',
        'Generation registration conflicts with the stored entry.',
      );
    return { entry: replayedEntry, replayed: true };
  }

  public settleDelegationResult(
    input: DelegationRegistrySettleMutation,
  ): Promise<DelegationTranscriptSettleResult> {
    return this.settleRegistryMutation(input);
  }

  private assertRegistryIdentity(
    identity: DelegationTranscriptRegistryIdentity & {
      readonly runGeneration?: number;
    },
  ): void {
    if (
      !validRegistryId(identity.chatId) ||
      !validRegistryId(identity.delegationId) ||
      (identity.runGeneration !== undefined &&
        (!Number.isSafeInteger(identity.runGeneration) ||
          identity.runGeneration < 0))
    )
      registryError(
        'invalid_request',
        'The delegation registry identity is invalid.',
      );
    this.assertRegistryChat(identity.chatId);
  }

  private assertRegistryChat(chatId: string): void {
    if (!validRegistryId(chatId))
      registryError(
        'invalid_request',
        'The delegation registry identity is invalid.',
      );
    try {
      assertTranscriptIdentity(chatId);
    } catch {
      registryError(
        'invalid_request',
        'The delegation registry identity is invalid.',
      );
    }
    if (!chatIds(this.current().indexes).has(chatId))
      registryError('not_found', 'The parent chat was not found.');
  }

  private async withRegistryRead<T>(read: () => Promise<T>): Promise<T> {
    return this.serial(async () => {
      await this.drainGroupCommit();
      await this.registryTail;
      this.current();
      return read();
    });
  }

  private async appendRegistryEffects(
    record: JournalCommit,
    notifySettlement = true,
  ): Promise<void> {
    if (record.v !== 2 || !record.registryEffects?.length) return;
    const effectsByChat = new Map<string, DelegationRegistryJournalEffect[]>();
    for (const effect of record.registryEffects) {
      const chatId = registryEffectIdentity(effect).chatId;
      const effects = effectsByChat.get(chatId) ?? [];
      effects.push(effect);
      effectsByChat.set(chatId, effects);
    }
    const publication = this.registryTail.then(async () => {
      for (const [chatId, effects] of Array.from(effectsByChat.entries()))
        await this.registry.append(chatId, effects);
    });
    this.registryTail = publication.then(
      () => undefined,
      () => undefined,
    );
    await publication;
    if (
      notifySettlement &&
      record.registryEffects.some(
        (effect) => effect.kind === 'delegation-result',
      )
    )
      await this.boundary('registry-settle-admitted');
  }

  private async readRegistryAnswerRange(
    input: DelegationTranscriptResultAnswerRequest,
    signal?: AbortSignal,
  ): Promise<DelegationTranscriptContentRange> {
    this.assertRegistryIdentity(input);
    if (
      !Number.isSafeInteger(input.offset) ||
      input.offset < 0 ||
      !Number.isSafeInteger(input.limit) ||
      input.limit < 4 ||
      input.limit > 65_536
    )
      registryError('invalid_request', 'The result answer range is invalid.');
    signal?.throwIfAborted();
    const result = await this.registry.result({
      chatId: input.chatId,
      delegationId: input.delegationId,
      resultIndex: input.resultIndex,
    });
    if (!result) registryError('not_found', 'The result was not found.');
    if (result.answer.kind === 'none')
      registryError('not_found', 'The result has no answer.');
    if (result.answer.kind === 'lost')
      registryError('answer_unavailable', 'The result answer is unavailable.');
    if (result.answer.kind === 'empty') {
      if (input.offset !== 0)
        registryError('invalid_request', 'The result answer range is invalid.');
      return { text: '', byteLength: 0, encoding: 'utf8' };
    }
    try {
      const range = await this.log.artifacts.readRange(
        input.chatId,
        result.answer.ref,
        input.offset,
        input.limit,
        signal,
      );
      return { ...range, encoding: result.answer.encoding };
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT')
        registryError('corruption', 'The result answer body is missing.');
      throw error;
    }
  }

  private nextRegistryIndexes(mutationId: string): {
    expectedRevision: number;
    next: ChatStorageIndexes;
  } {
    const state = this.current();
    if (!Number.isSafeInteger(state.indexes.live.revision + 1))
      registryError(
        'invalid_request',
        'The parent chat revision is exhausted.',
      );
    const nextRevision = state.indexes.live.revision + 1;
    const retained = state.indexes.recovery.mutationIds.filter(
      (candidate) => candidate !== mutationId,
    );
    const next: ChatStorageIndexes = {
      live: { ...state.indexes.live, revision: nextRevision },
      archive: { ...state.indexes.archive, revision: nextRevision },
      recovery: {
        ...state.indexes.recovery,
        mutationIds: [...retained, mutationId].slice(
          -DELTA_JOURNAL_MUTATION_ID_WINDOW,
        ),
      },
    };
    return { expectedRevision: state.indexes.live.revision, next };
  }

  private async writeRegistryMutation(
    mutationId: string,
    registryEffects: readonly DelegationRegistryJournalEffect[],
    created?: CreatedArtifacts,
    childWrites?: readonly DelegationRegistryChildWrite[],
    preparePublish?: () => Promise<void>,
  ): Promise<boolean> {
    const { expectedRevision, next } = this.nextRegistryIndexes(mutationId);
    const result = await this.commit({
      expectedRevision,
      next,
      writes: [],
      mutationIds: [mutationId],
      registryEffects,
      ...(childWrites === undefined ? {} : { childWrites }),
      ...(created === undefined ? {} : { created }),
      ...(preparePublish === undefined ? {} : { preparePublish }),
    });
    return result.applied;
  }

  private async settleRegistryMutation(
    input: DelegationRegistrySettleMutation,
  ): Promise<DelegationTranscriptSettleResult> {
    const { target } = input;
    const identity = registryIdentityFor(target);
    this.assertRegistryIdentity({
      ...identity,
      runGeneration: target.runGeneration,
    });
    if (
      this.journalVersion !== 2 ||
      !validRegistryId(input.mutationId) ||
      !validRegistryId(input.mutationKey) ||
      !validRegistryId(input.resultEntry.settlementKey) ||
      !Number.isSafeInteger(input.resultEntry.resultIndex) ||
      input.resultEntry.resultIndex < 1 ||
      input.resultEntry.runGeneration !== target.runGeneration ||
      !/^[a-f0-9]{64}$/.test(input.resultEntry.settlementDigest)
    )
      registryError(
        'invalid_request',
        'The delegation settlement metadata is invalid.',
      );
    const request: DelegationTranscriptSettleRequest = {
      target,
      settlementKey: input.resultEntry.settlementKey,
      resultIndex: input.resultEntry.resultIndex,
      outcome: input.resultEntry.outcome,
      finalChanges: input.finalRows.map((row) => ({ row })),
      answer: input.answerBody,
      openRows: input.openRows ?? 'reject',
    };
    let digest: string;
    try {
      digest = delegationTranscriptSettlementDigest(request);
    } catch {
      registryError(
        'invalid_request',
        'The delegation settlement content is invalid.',
      );
    }
    if (digest !== input.resultEntry.settlementDigest)
      registryError(
        'invalid_request',
        'The delegation settlement digest does not match its content.',
      );

    const existing = await this.registry.resultBySettlementKey({
      ...identity,
      settlementKey: input.resultEntry.settlementKey,
    });
    if (existing) {
      if (existing.settlementDigest !== digest)
        registryError(
          'conflict',
          'The settlement key already names different content.',
        );
      return {
        settlement: {
          target,
          settlementKey: existing.settlementKey,
          streamRevision: existing.settlement.streamRevision,
          contentRevision: existing.settlement.contentRevision,
          finalItemCount: existing.settlement.finalItemCount,
          replayed: true,
        },
        result: existing,
      };
    }

    const resultForGeneration = await this.registry.resultByGeneration({
      ...identity,
      runGeneration: target.runGeneration,
    });
    if (resultForGeneration)
      registryError(
        'conflict',
        'The delegation generation already has a result.',
      );
    const lastResultIndex = await this.registry.lastResultIndex(identity);
    if (
      lastResultIndex !== undefined &&
      (lastResultIndex === Number.MAX_SAFE_INTEGER ||
        input.resultEntry.resultIndex !== lastResultIndex + 1)
    )
      registryError('conflict', 'The result index is not consecutive.', {
        storedLastResultIndex: lastResultIndex,
      });

    const state = this.current();
    if (
      !state.registeredTargets.some(
        (candidate) =>
          transcriptTargetKey(candidate) === transcriptTargetKey(target),
      )
    )
      registryError('not_found', 'The delegation stream was not registered.');
    const descriptor = await this.streamDescriptorFor(
      state.descriptorOverlays,
      target,
    );
    if (descriptor.status === 'settled')
      registryError('conflict', 'The delegation stream is already settled.');
    if (
      descriptor.streamRevision !==
      input.descriptorSettle.expectedStreamRevision
    )
      registryError(
        'stale_identity',
        'The delegation stream revision changed.',
      );
    if (!Number.isSafeInteger(descriptor.streamRevision + 1))
      registryError(
        'invalid_request',
        'The delegation stream revision is exhausted.',
      );

    const created = new CreatedArtifacts();
    let handedOff = false;
    try {
      const validationOverlay = (
        await this.childOverlayFor(state.childOverlays, target)
      ).clone();
      const validationRows: DelegationChildRow[] = [];
      for (const row of input.finalRows) {
        if (!isDelegationChildRow(row) || !row.final)
          registryError(
            'invalid_request',
            'Settlement rows must be final delegation rows.',
          );
        const validated =
          this.fieldMode === 'format4'
            ? await this.log.artifacts.externalize(
                target.chatId,
                row,
                undefined,
                { kind: 'format4', final: true, dryRun: true },
              )
            : await this.log.artifacts.externalize(
                target.chatId,
                row,
                undefined,
                transcriptFieldPolicy(this.fieldMode, true),
              );
        if (!isDelegationChildRow(validated) || !validated.final)
          registryError(
            'invalid_request',
            'Settlement rows must be final delegation rows.',
          );
        assertTranscriptRowWithinLimit(validated);
        validationRows.push(validated);
      }
      await validationOverlay.apply(validationRows);

      const sourceRows = [...input.finalRows];
      if (input.openRows === 'finalize') {
        for (const row of validationOverlay.openRows) {
          if (!Number.isSafeInteger(row.itemRevision + 1))
            registryError(
              'invalid_request',
              'A child item revision is exhausted.',
            );
          sourceRows.push({
            ...row,
            itemRevision: row.itemRevision + 1,
            final: true,
          });
        }
      } else if (validationOverlay.openRows.length > 0)
        registryError('conflict', 'A delegation with open rows cannot settle.');

      let answer: DelegationTranscriptResultEntry['answer'];
      if (input.answerBody === null) answer = { kind: 'none' };
      else if ('lost' in input.answerBody)
        answer = {
          kind: 'lost',
          role: input.answerBody.role,
          sha256: input.answerBody.lost.sha256,
          length: input.answerBody.lost.length,
        };
      else if (input.answerBody.text.length === 0)
        answer = { kind: 'empty', role: input.answerBody.role };
      else {
        const ref = await this.log.artifacts.put(
          target.chatId,
          input.answerBody.text,
          created,
        );
        await this.boundary('registry-answer-published');
        answer = {
          kind: 'body',
          role: input.answerBody.role,
          byteLength: ref.byteLength,
          encoding: ref.encoding === 'utf-8' ? 'utf8' : 'utf16le',
          sha256: ref.sha256,
          ref,
        };
      }

      const storedRows: DelegationChildRow[] = [];
      for (const row of sourceRows) {
        const stored = await this.log.artifacts.externalize(
          target.chatId,
          row,
          created,
          transcriptFieldPolicy(this.fieldMode, true),
        );
        if (!isDelegationChildRow(stored) || !stored.final)
          registryError(
            'invalid_request',
            'Settlement rows must be final delegation rows.',
          );
        assertTranscriptRowWithinLimit(stored);
        storedRows.push(stored);
      }
      if (input.openRows === 'finalize')
        await this.boundary('finalize-artifact');

      const childOverlay = (
        await this.childOverlayFor(state.childOverlays, target)
      ).clone();
      const changedRows = await childOverlay.apply(storedRows);
      if (childOverlay.openRows.length > 0)
        registryError('conflict', 'A delegation with open rows cannot settle.');
      const totals = await this.childLogTotals(
        target,
        childOverlay.newlyFinalRows,
        true,
      );
      const scopeRevision = state.indexes.live.revision + 1;
      const streamRevision = descriptor.streamRevision + 1;
      const latestRowTimestamp = maximumRowTimestamp(
        descriptor.latestRowTimestamp,
        changedRows,
      );
      const settlement = {
        streamRevision,
        contentRevision: streamRevision,
        finalItemCount: totals.committedRowCount,
        finalItemsDigest: totals.committedSha256,
      };
      const result: DelegationTranscriptResultEntry = {
        ...input.resultEntry,
        answer,
        settlement,
      };
      const receipt = {
        mutationId: input.resultEntry.settlementKey,
        scopeRevision,
        streamRevision,
        committedRowCount: totals.committedRowCount,
        committedByteLength: totals.committedByteLength,
        committedSha256: totals.committedSha256,
      };
      const descriptorUpdate: TranscriptStreamDescriptorUpdate = {
        version: 1,
        target,
        expectedStreamRevision: descriptor.streamRevision,
        nextStreamRevision: streamRevision,
        status: 'settled',
        latestRowTimestamp,
        settleReceipt: receipt,
        cardState: ((): NonNullable<
          TranscriptStreamDescriptor['cardState']
        > => {
          const chosen = chooseSettlementCardDraft(descriptor.cardState, input);
          if (!chosen.ok)
            registryError('invalid_request', chosen.error.message);
          const card = CardStateV2Schema.safeParse({
            ...chosen.value,
            canonical: canonicalCardState(
              {
                outcome: input.resultEntry.outcome,
                resultIndex: input.resultEntry.resultIndex,
                answer: input.answerBody,
              },
              answer,
            ),
          });
          if (!card.success)
            registryError(
              'invalid_request',
              'The canonical card state exceeds its bound.',
            );
          return card.data;
        })(),
      };
      const registryEffect: DelegationRegistryJournalEffect = {
        kind: 'delegation-result',
        target,
        entry: result,
      };
      handedOff = true;
      const applied = await this.writeRegistryMutation(
        input.mutationId,
        [registryEffect],
        created,
        [
          {
            target,
            rows: storedRows,
            mutationKey: input.mutationKey,
            settle: {
              key: input.resultEntry.settlementKey,
              descriptorUpdate,
            },
          },
        ],
        input.openRows === 'finalize'
          ? (): Promise<void> => this.boundary('finalize-journal')
          : undefined,
      );
      if (!applied) {
        const replay = await this.registry.resultBySettlementKey({
          ...identity,
          settlementKey: result.settlementKey,
        });
        if (replay && replay.settlementDigest === digest)
          return {
            settlement: {
              target,
              settlementKey: replay.settlementKey,
              streamRevision: replay.settlement.streamRevision,
              contentRevision: replay.settlement.contentRevision,
              finalItemCount: replay.settlement.finalItemCount,
              replayed: true,
            },
            result: replay,
          };
        registryError(
          'corruption',
          'The applied settlement result is missing.',
        );
      }
      const committed = await this.registry.resultBySettlementKey({
        ...identity,
        settlementKey: result.settlementKey,
      });
      if (!committed)
        registryError(
          'corruption',
          'The committed settlement result is missing.',
        );
      return {
        settlement: {
          target,
          settlementKey: committed.settlementKey,
          streamRevision: committed.settlement.streamRevision,
          contentRevision: committed.settlement.contentRevision,
          finalItemCount: committed.settlement.finalItemCount,
          replayed: false,
        },
        result: committed,
      };
    } catch (error) {
      if (!handedOff) await created.discard();
      throw error;
    }
  }

  public highWater(
    input: DelegationRegistryCheckpoint['identity'],
  ): Promise<
    Awaited<ReturnType<DelegationRegistryCheckpointReader['highWater']>>
  > {
    if ('delegationId' in input) this.assertRegistryIdentity(input);
    else {
      if (this.journalVersion !== 2)
        registryError(
          'unsupported_format',
          'Receipt-owner checkpoints require a format 4 journal.',
        );
      this.assertRegistryChat(input.chatId);
    }
    return this.withRegistryRead(() => this.registry.highWater(input));
  }

  public answerReferences(
    chatId: string,
  ): ReturnType<DelegationRegistryCheckpointReader['answerReferences']> {
    this.assertRegistryIdentity({ chatId, delegationId: 'registry-scope' });
    return this.registry.answerReferences(chatId);
  }

  public checkpointDelegationRegistry(
    input: Parameters<
      DelegationRegistryCheckpointWriter['checkpointDelegationRegistry']
    >[0],
  ): Promise<
    Awaited<
      ReturnType<
        DelegationRegistryCheckpointWriter['checkpointDelegationRegistry']
      >
    >
  > {
    if ('delegationId' in input.identity)
      this.assertRegistryIdentity(input.identity);
    else {
      if (this.journalVersion !== 2)
        registryError(
          'unsupported_format',
          'Receipt-owner checkpoints require a format 4 journal.',
        );
      this.assertRegistryChat(input.identity.chatId);
    }
    return this.withRegistryRead(() => this.registry.checkpoint(input));
  }

  private readonly directory: string;
  private readonly scopeId: string;
  private readonly sealing: ChatScopeSealing;
  private readonly transcriptsRoot: string;
  private readonly journalPath: string;
  private readonly journalVersion: 1 | 2;
  private readonly manifest:
    | DeltaJournalStorageManifest
    | Format4StorageManifest;
  private readonly log: ChatTranscriptLog;
  private readonly base: TranscriptOverlayBase;
  private readonly registry: DelegationRegistryStore;
  private readonly registryReader: DelegationRegistryCheckpointReader;
  private state?: WriterState;
  private poisoned?: Error;
  private tail: Promise<unknown> = Promise.resolve();
  private registryTail: Promise<void> = Promise.resolve();
  private readonly groupCommit: GroupCommitQueue;
  private materializing = false;
  private readonly quarantinedEchoes: Array<{
    file: string;
    rowCount: number;
  }> = [];
  private readonly manifestGenerationAtOpen: number;

  private constructor(
    store: ChatStorageV2,
    manifest: DeltaJournalStorageManifest | Format4StorageManifest,
    private readonly options: ChatDeltaJournalWriterOptions,
  ) {
    this.directory = store.directory;
    this.manifestGenerationAtOpen = manifestGeneration(store.directory);
    this.scopeId = store.descriptor().scopeId;
    this.sealing = store.sealing;
    this.transcriptsRoot = join(store.directory, 'transcripts');
    this.manifest = manifest;
    this.journalVersion = manifest.version === 4 ? 2 : 1;
    this.journalPath = join(
      store.directory,
      journalFileFor(manifest) ?? DELTA_JOURNAL_FILE_NAME,
    );
    this.log =
      options.log ??
      new ChatTranscriptLog(this.transcriptsRoot, undefined, {
        sealing: store.sealing,
      });
    this.registry = new DelegationRegistryStore(this.transcriptsRoot);
    this.registryReader = createDelegationRegistryReader({
      store: this.registry,
      readDescriptor: async (target) => {
        const state = this.current();
        if (
          !state.registeredTargets.some(
            (candidate) =>
              transcriptTargetKey(candidate) === transcriptTargetKey(target),
          )
        )
          return undefined;
        return this.streamDescriptorFor(state.descriptorOverlays, target);
      },
      readAnswerRange: async (input, signal) =>
        this.readRegistryAnswerRange(input, signal),
    });
    this.groupCommit = new GroupCommitQueue(
      (batch) => this.writeBatch(batch),
      (error): void => {
        this.poisoned ??= error;
      },
    );
    const log = this.log;
    const root = this.transcriptsRoot;
    this.base = {
      exists: async (chatId: string): Promise<boolean> => {
        assertTranscriptIdentity(chatId);
        try {
          await stat(join(root, `${chatId}.jsonl`));
          return true;
        } catch (error) {
          if (isErrnoException(error) && error.code === 'ENOENT') return false;
          throw error;
        }
      },
      committedMessageState: (
        chatId: string,
        message: PersistedChatMessage,
      ): Promise<'absent' | 'identical' | 'different'> =>
        log.committedMessageState(chatId, message),
      hasCommittedMessage: (
        chatId: string,
        messageId: string,
      ): Promise<boolean> => log.hasCommittedMessage(chatId, messageId),
      matchesCommitted: (
        chatId: string,
        open: PersistedChatMessage,
        committed: PersistedChatMessage,
      ): Promise<boolean> => log.matchesCommitted(chatId, open, committed),
      activeMessages: (chatId: string): Promise<PersistedChatMessage[]> =>
        log.activeMessages(chatId),
      activeSnapshot: (
        chatId: string,
      ): ReturnType<ChatTranscriptLog['activeSnapshot']> =>
        log.activeSnapshot(chatId),
      iterate: (chatId: string): AsyncIterable<PersistedChatMessage> =>
        log.iterate(chatId),
      transcriptRevision: async (chatId: string): Promise<number> =>
        (await log.descriptor(chatId)).transcriptRevision,
    };
  }

  public static async open(
    store: ChatStorageV2,
    options: ChatDeltaJournalWriterOptions = {},
  ): Promise<ChatDeltaJournalWriter> {
    await admitChatScopeWriter(store, options);
    const manifest: unknown = JSON.parse(
      await readChatScopeRecordText(
        chatManifestRecord(store.sealing),
        store.manifestPath,
      ),
    );
    assertNoNewerChatStorageManifest(
      manifest,
      store.descriptor().scopeId,
      options.maxManifestVersion ?? store.maxManifestVersion,
    );
    if (
      !journalFileFor(manifest) ||
      !isRecord(manifest) ||
      manifest.scopeId !== store.descriptor().scopeId
    )
      throw new Error('Scope does not use the delta journal');
    const writer = new ChatDeltaJournalWriter(
      store,
      parseChatStorageManifest(manifest),
      options,
    );
    writer.materializing = true;
    try {
      await writer.recover();
    } finally {
      writer.materializing = false;
    }
    if (writer.state)
      writer.restoreRecoveredCreatedFences(
        writer.state.records,
        writer.state.indexes,
      );
    if (writer.quarantinedEchoes.length > 0) {
      await writer.checkpoint();
      for (const { file, rowCount } of writer.quarantinedEchoes)
        options.onDiagnostic?.({
          kind: 'delta_journal_conflicting_echo_quarantined',
          rowCount,
          journalQuarantineFile: file,
        });
    }
    return writer;
  }

  private async boundary(point: DeltaJournalBoundary): Promise<void> {
    await this.options.onBoundary?.(point);
  }

  private current(): WriterState {
    if (manifestGeneration(this.directory) !== this.manifestGenerationAtOpen)
      throw new Error('Delta journal writer is closed: its authority changed');
    if (this.poisoned)
      throw Object.assign(new Error('Delta journal writer must be reopened'), {
        cause: this.poisoned,
      });
    if (!this.state) throw new Error('Delta journal writer is not open');
    return this.state;
  }

  private registeredChildState(
    target: Extract<TranscriptTarget, { kind: 'delegation' }>,
  ): WriterState {
    const state = this.current();
    const identity = transcriptTargetKey(target);
    if (
      !state.registeredTargets.some(
        (candidate) => transcriptTargetKey(candidate) === identity,
      )
    )
      throw new Error('Unknown child stream');
    return state;
  }

  private async serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.catch(() => undefined).then(work);
    this.tail = next;
    return next;
  }

  public isOpen(): boolean {
    return (
      this.state !== undefined &&
      this.poisoned === undefined &&
      manifestGeneration(this.directory) === this.manifestGenerationAtOpen
    );
  }

  public journaledChatIds(): string[] {
    return Array.from(this.current().overlays.values())
      .filter((overlay) => !overlay.isDeleted)
      .map((overlay) => overlay.chatId);
  }

  public get revision(): number {
    return this.current().indexes.live.revision;
  }

  public indexes(): ChatStorageIndexes {
    return this.current().indexes;
  }

  public get journalBytes(): number {
    return this.current().journalBytes;
  }

  public get pendingRecordCount(): number {
    return this.current().records.length;
  }

  public pendingPrimaryRecordCount(): number {
    return this.current().primaryRecordCount;
  }

  public childTargets(): Iterable<TranscriptTarget> {
    return this.current().registeredTargets.values();
  }

  public hasChildStreams(): boolean {
    return this.current().registeredTargets.length > 0;
  }

  public async childDescriptor(
    target: Extract<TranscriptTarget, { kind: 'delegation' }>,
  ): Promise<TranscriptStreamDescriptor> {
    return this.serial(async () => {
      const state = this.registeredChildState(target);
      const descriptor = await this.streamDescriptorFor(
        state.descriptorOverlays,
        target,
      );
      if (
        transcriptTargetKey(descriptor.target) !== transcriptTargetKey(target)
      )
        throw new ChatDeltaJournalIntegrityError(
          'Child descriptor target mismatch',
        );
      return descriptor;
    });
  }

  public async childPage(
    target: Extract<TranscriptTarget, { kind: 'delegation' }>,
    options: ChildStreamPageOptions = {},
  ): Promise<{ rows: readonly DelegationChildRow[]; nextBefore?: number }> {
    return this.serial(async () => {
      const state = this.registeredChildState(target);
      const descriptor = await this.streamDescriptorFor(
        state.descriptorOverlays,
        target,
      );
      if (
        transcriptTargetKey(descriptor.target) !== transcriptTargetKey(target)
      )
        throw new ChatDeltaJournalIntegrityError(
          'Child descriptor target mismatch',
        );
      const overlay = await this.childOverlayFor(state.childOverlays, target);
      const streamKey = delegationStreamKey(target);
      const child = this.childStore(target, true);
      return readMergedChildStreamPage(
        descriptor.committedRowCount,
        overlay.pendingRows,
        (pageOptions) => child.readChildStreamPage(streamKey, pageOptions),
        options,
      );
    });
  }

  public async childCompatibilitySnapshot(
    target: Extract<TranscriptTarget, { kind: 'delegation' }>,
  ): Promise<ChildStreamCompatibilitySource> {
    return this.serial(async () => {
      const state = this.registeredChildState(target);
      const descriptor = await this.streamDescriptorFor(
        state.descriptorOverlays,
        target,
      );
      if (
        transcriptTargetKey(descriptor.target) !== transcriptTargetKey(target)
      )
        throw new ChatDeltaJournalIntegrityError(
          'Child descriptor target mismatch',
        );
      const overlay = await this.childOverlayFor(state.childOverlays, target);
      const streamKey = delegationStreamKey(target);
      const store = this.childStore(target, true);
      return {
        committedEntries: await store.childStreamSequenceEntries(streamKey),
        ...overlay.compatibilityRows(),
        readCommittedRow: (entry) =>
          store.readChildStreamSequenceEntry(streamKey, entry),
      };
    });
  }

  public async childRow(
    target: Extract<TranscriptTarget, { kind: 'delegation' }>,
    id: string,
  ): Promise<DelegationChildRow | undefined> {
    return this.serial(async () => {
      const state = this.registeredChildState(target);
      const overlay = await this.childOverlayFor(state.childOverlays, target);
      const pending = overlay.pendingRows.find((row) => row.id === id);
      if (pending) return pending;

      const paths = streamRegistryPaths(
        this.transcriptsRoot,
        target.chatId,
        delegationStreamKey(target),
      );
      try {
        await stat(paths.log);
      } catch (error) {
        if (isErrnoException(error) && error.code === 'ENOENT')
          return undefined;
        throw error;
      }
      return this.childStore(target, true).childStreamRowById(
        delegationStreamKey(target),
        id,
      );
    });
  }

  public childOpenBytes(): number {
    let bytes = 0;
    for (const overlay of Array.from(this.current().childOverlays.values()))
      bytes += overlay.openBytes;
    return bytes;
  }

  public get fieldMode(): TranscriptFieldMode {
    return this.journalVersion === 2 ? 'format4' : 'legacy';
  }

  private get materializeFieldMode(): TranscriptFieldMode {
    return this.journalVersion === 2 ? 'format4-verify' : 'legacy';
  }

  public needsCheckpoint(): boolean {
    return journalCheckpointDue(
      this.current().journalBytes,
      this.options.checkpointJournalBytes ?? DELTA_JOURNAL_CHECKPOINT_BYTES,
      this.activeTurnBytes() + this.childOpenBytes(),
    );
  }

  public activeTurnBytes(): number {
    let bytes = 0;
    for (const overlay of Array.from(this.current().overlays.values()))
      bytes += overlay.activeBytes;
    return bytes;
  }

  public holdsActiveTurn(): boolean {
    for (const overlay of Array.from(this.current().overlays.values()))
      if (overlay.hasOrdinaryActiveRows) return true;
    return false;
  }

  public hasMutation(mutationId: string): boolean {
    return this.current().mutationIds.has(mutationId);
  }

  public hasCommittedRowChanges(): boolean {
    for (const overlay of Array.from(this.current().overlays.values()))
      if (overlay.changesCommittedRows) return true;
    return false;
  }

  public activeProjection(
    chatId: string,
  ): TranscriptActiveProjection | undefined {
    if (this.materializing) return undefined;
    const overlay = this.current().overlays.get(chatId);
    if (!overlay) return undefined;
    if (overlay.changesCommittedRows)
      throw new Error(
        'Delta journal holds committed transcript rows a checkpoint has not written',
      );
    return overlay.activeProjection();
  }

  public activeTurnDelta(
    chatId: string,
    since: number,
  ): ActiveTurnDelta | undefined {
    if (this.materializing) return undefined;
    const overlay = this.current().overlays.get(chatId);
    const projection = overlay?.activeProjection();
    if (!overlay || !projection) return undefined;
    return activeTurnDelta(
      this.current().records,
      chatId,
      since,
      projection,
      overlay.baseRevision,
    );
  }

  public async committedMessages(
    chatId: string,
  ): Promise<PersistedChatMessage[]> {
    return this.serial(async () => {
      await this.drainGroupCommit();
      const overlay = this.current().overlays.get(chatId);
      const rows: PersistedChatMessage[] = [];
      for await (const message of overlay
        ? overlay.committed()
        : this.log.iterate(chatId))
        rows.push(message);
      return rows;
    });
  }

  public async activeMessages(chatId: string): Promise<PersistedChatMessage[]> {
    return this.serial(async () => {
      await this.drainGroupCommit();
      const overlay = this.current().overlays.get(chatId);
      return overlay
        ? overlay.activeMessages()
        : this.log.activeMessages(chatId);
    });
  }

  private async recover(): Promise<void> {
    await this.removeQuarantineTemporaries();
    await removeJournalTemporaries(this.directory);
    await removeLiveIndexSegmentTemporaries(this.directory);
    let journal = await readDeltaJournal(
      this.directory,
      this.scopeId,
      this.manifest,
    );
    const torn = journal.tornTail;
    if (torn) {
      const quarantineFile =
        torn.reason === 'checksum_mismatch'
          ? await this.quarantineTail(journal.validEnd, torn.bytes)
          : undefined;
      const handle = await open(this.journalPath, 'r+');
      try {
        await handle.truncate(journal.validEnd);
        await handle.sync();
        recordChatStorageFileSync(this.journalPath);
      } finally {
        await handle.close();
      }
      await this.boundary('tail-truncated');
      this.options.onDiagnostic?.({
        kind: 'delta_journal_torn_tail_dropped',
        journalBytes: journal.validEnd,
        recordBytes: torn.bytes,
        recordCount: journal.records.length,
        journalTailReason: torn.reason,
        ...(quarantineFile ? { journalQuarantineFile: quarantineFile } : {}),
      });
      journal = { ...journal, fileBytes: journal.validEnd };
      delete journal.tornTail;
    }
    let checkpoint = await readCheckpointState(
      this.directory,
      this.scopeId,
      assertChatStorageIndexes,
    );
    assertJournalCovers(journal, checkpoint);
    const resumedCheckpoint = checkpoint.marker !== undefined;
    if (checkpoint.marker) {
      await this.resumeCheckpoint(journal, checkpoint, checkpoint.marker);
      journal = await readDeltaJournal(
        this.directory,
        this.scopeId,
        this.manifest,
      );
      checkpoint = await readCheckpointState(
        this.directory,
        this.scopeId,
        assertChatStorageIndexes,
      );
      assertJournalCovers(journal, checkpoint);
    }
    if (!checkpoint.marker) {
      await rm(join(this.directory, DELTA_CHECKPOINT_WORK_DIRECTORY), {
        recursive: true,
        force: true,
      });
      let removedStaged = false;
      for (const name of DELTA_INDEX_FILE_NAMES) {
        const stagedPath = join(
          this.directory,
          `${name}${DELTA_CHECKPOINT_STAGED_SUFFIX}`,
        );
        if (await exists(stagedPath)) {
          await rm(stagedPath, { force: true });
          removedStaged = true;
        }
      }
      if (removedStaged) await fsyncDirectory(this.directory);
      await pruneUnreferencedLiveIndexSegments(
        this.directory,
        referencedSegmentIds(checkpoint.liveIndexTracking),
      );
    }
    const checkpointedTargets: TranscriptTarget[] = [];
    if (this.journalVersion === 2) {
      if (
        (await loadStreamCatalog(this.transcriptsRoot)).checkpointRevision <
        checkpoint.revision
      )
        await this.restampStreamMetadata(checkpoint.indexes);
      await validateStreamClosure(
        this.transcriptsRoot,
        await loadStreamCatalog(this.transcriptsRoot),
        { deep: resumedCheckpoint },
      );
      const catalog = await loadStreamCatalog(this.transcriptsRoot);
      for (const parent of Object.keys(catalog.parents))
        for (const entry of (
          await loadStreamRegistry(this.transcriptsRoot, parent)
        ).entries)
          checkpointedTargets.push(entry.target);
    }
    const records = recordsAfter(journal, checkpoint.revision);
    await verifyRecordArtifacts(this.transcriptsRoot, records);
    for (const record of records)
      await this.appendRegistryEffects(record, false);
    const metadata = replayIndexMetadata(
      checkpoint.indexes,
      records,
      assertChatStorageIndexes,
    );
    const registeredTargetsByKey = new Map<string, TranscriptTarget>();
    for (const target of checkpointedTargets)
      registeredTargetsByKey.set(transcriptTargetKey(target), target);
    for (const record of records)
      if (record.v === 2)
        for (const registration of record.streamRegistrations)
          registeredTargetsByKey.set(
            transcriptTargetKey(registration.target),
            registration.target,
          );
    const presentChats = chatIds(metadata.indexes);
    const registeredTargets = Array.from(
      registeredTargetsByKey.values(),
    ).filter((target) => presentChats.has(target.chatId));
    let primaryRecordCount = 0;
    let priorIndexes = checkpoint.indexes;
    for (const record of records) {
      const nextIndexes = applyRecordMetadata(
        priorIndexes,
        record,
        assertChatStorageIndexes,
      );
      if (
        record.v === 1 ||
        primaryEffects(record).length ||
        !sameNonRevisionIndexState(priorIndexes, nextIndexes)
      )
        primaryRecordCount += 1;
      priorIndexes = nextIndexes;
    }
    const overlays = new Map<string, ChatTranscriptOverlay>();
    const replayed: JournalCommit[] = [];
    for (const record of records) {
      const applied: DeltaJournalTranscriptEffect[] = [];
      for (const effect of primaryEffects(record)) {
        const overlay = await this.overlayFor(overlays, effect);
        const kept = await this.withoutConflictingEchoes(
          overlay,
          effect,
          record,
        );
        try {
          await overlay.apply(kept, record.toRevision);
          applied.push(kept);
        } catch (error) {
          rethrowConfinementError(error);
          if (
            error instanceof ChatDeltaJournalIntegrityError ||
            isErrnoException(error)
          )
            throw error;
          throw new ChatDeltaJournalIntegrityError(
            'Delta journal record cannot be applied to its transcript',
            { cause: error },
          );
        }
        overlays.set(effect.chatId, overlay);
      }
      replayed.push(withPrimaryEffects(record, applied));
    }
    const childOverlays = new Map<string, ChildJournalOverlay>();
    const descriptorOverlays = new Map<string, TranscriptStreamDescriptor>();
    const knownTargets = new Set(checkpointedTargets.map(transcriptTargetKey));
    for (const record of records) {
      if (record.v !== 2) continue;
      for (const registration of record.streamRegistrations) {
        const key = transcriptTargetKey(registration.target);
        knownTargets.add(transcriptTargetKey(registration.target));
        if (!descriptorOverlays.has(key))
          descriptorOverlays.set(
            key,
            createEmptyStreamDescriptor(
              registration,
              checkpoint.indexes.live.revision,
            ),
          );
      }
      for (const effect of record.transcripts) {
        if (effect.kind !== 'child-upsert' && effect.kind !== 'child-settle')
          continue;
        const key = transcriptTargetKey(effect.target);
        if (!knownTargets.has(key))
          throw new ChatDeltaJournalIntegrityError('Unregistered child target');
        const overlay = await this.childOverlayFor(
          childOverlays,
          effect.target,
        );
        await overlay.apply(effect.rows);
        childOverlays.set(key, overlay);
      }
      for (const update of record.descriptorUpdates) {
        const key = transcriptTargetKey(update.target);
        if (!knownTargets.has(key))
          throw new ChatDeltaJournalIntegrityError(
            'Unregistered descriptor target',
          );
        const descriptor = await this.streamDescriptorFor(
          descriptorOverlays,
          update.target,
        );
        descriptorOverlays.set(
          key,
          applyStreamDescriptorUpdate(descriptor, update),
        );
      }
    }
    this.state = {
      checkpointIndexes: checkpoint.indexes,
      indexes: metadata.indexes,
      records: replayed,
      overlays,
      childOverlays,
      descriptorOverlays,
      lastDigest: journal.lastDigest,
      journalBytes: journal.validEnd,
      mutationIds: new Set(metadata.indexes.recovery.mutationIds),
      registeredTargets,
      primaryRecordCount,
      ...(checkpoint.liveIndexTracking
        ? { liveIndexTracking: checkpoint.liveIndexTracking }
        : {}),
    };
  }

  private async removeQuarantineTemporaries(): Promise<void> {
    let removed = false;
    for (const name of await readdir(this.directory))
      if (isQuarantineTemporary(name)) {
        await rm(join(this.directory, name), { force: true });
        removed = true;
      }
    if (removed) await fsyncDirectory(this.directory);
  }

  private async withoutCommittedEchoes(
    overlays: ReadonlyMap<string, ChatTranscriptOverlay>,
    staged: Map<string, ChatTranscriptOverlay>,
    effect: DeltaJournalTranscriptEffect,
  ): Promise<DeltaJournalTranscriptEffect> {
    if (!isActiveEffect(effect) || effect.create) return effect;
    const overlay =
      staged.get(effect.chatId) ?? (await this.overlayFor(overlays, effect));
    staged.set(effect.chatId, overlay);
    const messages: PersistedChatMessage[] = [];
    for (const message of effect.messages)
      if ((await overlay.committedMessageState(message)) !== 'identical')
        messages.push(message);
    return messages.length === effect.messages.length
      ? effect
      : { ...effect, messages };
  }

  private async withoutConflictingEchoes(
    overlay: ChatTranscriptOverlay,
    effect: DeltaJournalTranscriptEffect,
    record: { toRevision: number },
  ): Promise<DeltaJournalTranscriptEffect> {
    if (!isActiveEffect(effect)) return effect;
    const conflicting: PersistedChatMessage[] = [];
    for (const message of effect.messages)
      if ((await overlay.committedMessageState(message)) === 'different')
        conflicting.push(message);
    if (conflicting.length === 0) return effect;
    const text = `${JSON.stringify({
      chatId: effect.chatId,
      effect: effect.kind,
      toRevision: record.toRevision,
      rows: conflicting,
    })}\n`;
    const echoRecord = this.echoQuarantineRecord();
    const file = await this.publishQuarantine(
      await encodeChatScopeRecordText(echoRecord, text),
      ECHO_QUARANTINE,
      this.sealing.sealed
        ? async (existing): Promise<boolean> =>
            (await decodeChatScopeRecordText(echoRecord, existing)) === text
        : undefined,
    );
    this.quarantinedEchoes.push({ file, rowCount: conflicting.length });
    return {
      ...effect,
      messages: effect.messages.filter(
        (message) => !conflicting.includes(message),
      ),
    };
  }

  private echoQuarantineRecord(): ChatScopeRecord {
    return chatIndexRecord(this.sealing, DELTA_JOURNAL_ECHO_QUARANTINE_PREFIX);
  }

  private async withoutQuarantinedEchoes(
    records: readonly JournalCommit[],
  ): Promise<JournalCommit[]> {
    const key = (
      revision: number,
      chatId: string,
      row: PersistedChatMessage,
    ): string => JSON.stringify([revision, chatId, messageDigest(row)]);
    const copies = new Map<string, string>();
    for (const name of await readdir(this.directory)) {
      if (quarantineOrdinal(name, ECHO_QUARANTINE) === undefined) continue;
      let copy: unknown;
      try {
        copy = JSON.parse(
          await readChatScopeRecordText(
            this.echoQuarantineRecord(),
            join(this.directory, name),
          ),
        );
      } catch (error) {
        rethrowConfinementError(error);
        if (isErrnoException(error)) throw error;
        throw new ChatDeltaJournalIntegrityError(
          'Echo quarantine copy is unreadable',
          { cause: error },
        );
      }
      if (
        !isRecord(copy) ||
        typeof copy.chatId !== 'string' ||
        typeof copy.toRevision !== 'number' ||
        !Array.isArray(copy.rows) ||
        !copy.rows.every(isPersistedChatMessage)
      )
        throw new ChatDeltaJournalIntegrityError(
          'Echo quarantine copy is unreadable',
        );
      for (const row of copy.rows)
        copies.set(key(copy.toRevision, copy.chatId, row), name);
    }
    if (copies.size === 0) return [...records];
    const dropped = new Map<string, number>();
    const kept = records.map((record) =>
      withPrimaryEffects(
        record,
        primaryEffects(record).map((effect) => {
          if (!isActiveEffect(effect)) return effect;
          const messages = effect.messages.filter((message) => {
            const file = copies.get(
              key(record.toRevision, effect.chatId, message),
            );
            if (file !== undefined)
              dropped.set(file, (dropped.get(file) ?? 0) + 1);
            return file === undefined;
          });
          return messages.length === effect.messages.length
            ? effect
            : { ...effect, messages };
        }),
      ),
    );
    for (const [file, rowCount] of dropped)
      this.quarantinedEchoes.push({ file, rowCount });
    return kept;
  }

  private async quarantineTail(
    offset: number,
    length: number,
  ): Promise<string> {
    const tail = Buffer.alloc(length);
    const journal = await open(this.journalPath, 'r');
    try {
      let read = 0;
      while (read < length) {
        const { bytesRead } = await journal.read(
          tail,
          read,
          length - read,
          offset + read,
        );
        if (bytesRead === 0) throw new Error('Delta journal tail changed');
        read += bytesRead;
      }
    } finally {
      await journal.close();
    }
    return this.publishQuarantine(tail, TAIL_QUARANTINE);
  }

  private async publishQuarantine(
    content: Buffer,
    family: QuarantineFamily,
    sameContent?: (existing: Buffer) => Promise<boolean>,
  ): Promise<string> {
    let next = 1;
    for (const name of await readdir(this.directory)) {
      const ordinal = quarantineOrdinal(name, family);
      if (ordinal === undefined) continue;
      next = Math.max(next, ordinal + 1);
      const path = join(this.directory, name);
      if (sameContent) {
        if (!(await sameContent(await readFile(path)))) continue;
      } else {
        if ((await stat(path)).size !== content.length) continue;
        if (!content.equals(await readFile(path))) continue;
      }
      const existing = await open(path, 'r+');
      try {
        await existing.sync();
        recordChatStorageFileSync(path);
      } finally {
        await existing.close();
      }
      await fsyncDirectory(this.directory);
      await this.boundary(family.boundary);
      return name;
    }
    const name = `${family.prefix}${next}${family.extension}`;
    const path = join(this.directory, name);
    const temporary = join(
      this.directory,
      `${QUARANTINE_TEMPORARY_PREFIX}${randomUUID()}.tmp`,
    );
    let renamed = false;
    try {
      const handle = await open(temporary, 'wx', 0o600);
      try {
        await writeAt(handle, content, 0);
        recordChatStorageFileWrite(temporary, content.length, false);
        await handle.sync();
        recordChatStorageFileSync(temporary);
      } finally {
        await handle.close();
      }
      await rename(temporary, path);
      renamed = true;
      recordChatStorageAtomicReplacement(path);
      await fsyncDirectory(this.directory);
    } finally {
      if (!renamed) await rm(temporary, { force: true });
    }
    await this.boundary(family.boundary);
    return name;
  }

  private async overlayFor(
    overlays: ReadonlyMap<string, ChatTranscriptOverlay>,
    effect: DeltaJournalTranscriptEffect,
  ): Promise<ChatTranscriptOverlay> {
    const existing = overlays.get(effect.chatId);
    if (existing) return existing.clone();
    if (effect.kind === 'delete')
      return ChatTranscriptOverlay.deletedChat(effect.chatId, this.base);
    return ChatTranscriptOverlay.open(
      effect.chatId,
      this.base,
      effect.kind === 'patch' ? false : effect.create,
    );
  }

  private childStore(
    target: Extract<TranscriptTarget, { kind: 'delegation' }>,
    readOnly = false,
    checkpointAppend = false,
  ): TranscriptStreamStore {
    return new TranscriptStreamStore(
      delegationTranscriptPaths(this.transcriptsRoot, target),
      this.log.artifacts,
      (point) =>
        checkpointAppend && point === 'prepared'
          ? this.boundary('checkpoint-child-append-prepared')
          : Promise.resolve(),
      { childMode: true, readOnly, sealing: this.log.sealing },
    );
  }

  private async childLogTotals(
    target: Extract<TranscriptTarget, { kind: 'delegation' }>,
    appended: readonly DelegationChildRow[],
    readOnly: boolean,
    published?: Pick<
      TranscriptStreamDescriptor,
      'committedByteLength' | 'committedSha256'
    >,
  ): Promise<ChildLogTotals> {
    const streamKey = delegationStreamKey(target);
    const logPath = streamRegistryPaths(
      this.transcriptsRoot,
      target.chatId,
      streamKey,
    ).log;
    const codec = this.childStore(target, true).rowCodec(streamKey);
    const hash = createHash('sha256');
    let committedRowCount = 0;
    let committedByteLength = 0;
    let committedBytesRead = 0;
    let hashBufferAllocationCount = 0;
    let hashBufferBytesPerAllocation = 0;
    let exists = true;
    try {
      await stat(logPath);
    } catch (error) {
      if (!(isErrnoException(error) && error.code === 'ENOENT')) throw error;
      if (published && published.committedByteLength > 0)
        throw new ChatDeltaJournalIntegrityError('Child log truncated');
      exists = false;
    }
    if (exists) {
      const committed = await this.childStore(target, readOnly).descriptor(
        streamKey,
      );
      committedRowCount = committed.committedMessageCount;
      committedByteLength = committed.committedByteLength;
      if (published && published.committedByteLength > committedByteLength)
        throw new ChatDeltaJournalIntegrityError('Child log truncated');
      if (codec && committedByteLength > 0) {
        for await (const row of readCompleteTranscriptRows(logPath, codec)) {
          if (row.end > committedByteLength)
            throw new ChatDeltaJournalIntegrityError('Child log truncated');
          committedBytesRead += row.end - row.offset;
          hash.update(row.bytes);
          hash.update('\n');
          if (
            published &&
            row.end === published.committedByteLength &&
            hash.copy().digest('hex') !== published.committedSha256
          )
            throw new ChatDeltaJournalIntegrityError(
              'Committed child log changed since its checkpoint',
            );
          if (row.end === committedByteLength) break;
        }
        if (committedBytesRead !== committedByteLength)
          throw new ChatDeltaJournalIntegrityError('Child log truncated');
      } else if (!codec) {
        const handle = await open(logPath, 'r');
        try {
          const chunk = Buffer.alloc(64 * 1024);
          hashBufferAllocationCount += 1;
          hashBufferBytesPerAllocation = chunk.length;
          for (let offset = 0; offset < committedByteLength;) {
            const end =
              published && offset < published.committedByteLength
                ? published.committedByteLength
                : committedByteLength;
            const { bytesRead } = await handle.read(
              chunk,
              0,
              Math.min(chunk.length, end - offset),
              offset,
            );
            if (bytesRead === 0)
              throw new ChatDeltaJournalIntegrityError('Child log truncated');
            committedBytesRead += bytesRead;
            hash.update(chunk.subarray(0, bytesRead));
            offset += bytesRead;
            if (
              published &&
              offset === published.committedByteLength &&
              hash.copy().digest('hex') !== published.committedSha256
            )
              throw new ChatDeltaJournalIntegrityError(
                'Committed child log changed since its checkpoint',
              );
          }
        } finally {
          await handle.close();
        }
      }
    }
    if (
      published &&
      published.committedByteLength === 0 &&
      published.committedSha256 !== createHash('sha256').digest('hex')
    )
      throw new ChatDeltaJournalIntegrityError(
        'Committed child log changed since its checkpoint',
      );
    this.options.onChildLogTotals?.({
      committedBytesRead,
      committedRowCount,
      appendedRowCount: appended.length,
      committedLogSegmentsRead:
        committedByteLength > 0 && committedBytesRead > 0 ? 1 : 0,
      hashBufferAllocationCount,
      hashBufferBytesPerAllocation,
    });
    for (const row of appended) {
      const line = Buffer.from(`${JSON.stringify(row)}\n`, 'utf8');
      hash.update(line);
      committedRowCount += 1;
      committedByteLength += codec
        ? codec.lineLimit(line.length - 1) + 1
        : line.length;
    }
    return {
      committedRowCount,
      committedByteLength,
      committedSha256: hash.digest('hex'),
    };
  }

  private async childOverlayFor(
    overlays: ReadonlyMap<string, ChildJournalOverlay>,
    target: Extract<TranscriptTarget, { kind: 'delegation' }>,
    writable = false,
  ): Promise<ChildJournalOverlay> {
    const existing = overlays.get(transcriptTargetKey(target));
    if (existing) return existing.clone();
    const key = delegationStreamKey(target);
    const paths = streamRegistryPaths(this.transcriptsRoot, target.chatId, key);
    try {
      await stat(paths.log);
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT')
        return new ChildJournalOverlay(
          target,
          () => Promise.resolve(undefined),
          [],
        );
      throw error;
    }
    const stream = this.childStore(target, !writable);
    const openRows = await stream.activeMessages(key);
    const open: DelegationChildRow[] = [];
    for (const row of openRows) {
      if (!isDelegationChildRow(row))
        throw new ChatDeltaJournalIntegrityError('Invalid open child row');
      open.push(row);
    }
    return new ChildJournalOverlay(
      target,
      (id) => stream.childStreamRowById(key, id),
      open,
    );
  }

  private async streamDescriptorFor(
    descriptors: ReadonlyMap<string, TranscriptStreamDescriptor>,
    target: Extract<TranscriptTarget, { kind: 'delegation' }>,
  ): Promise<TranscriptStreamDescriptor> {
    const key = transcriptTargetKey(target);
    const pending = descriptors.get(key);
    if (pending) return pending;
    const streamKey = delegationStreamKey(target);
    const paths = streamRegistryPaths(
      this.transcriptsRoot,
      target.chatId,
      streamKey,
    );
    try {
      return parseStreamDescriptor(
        await readStreamMetadata(this.transcriptsRoot, paths.descriptor),
      );
    } catch (error) {
      if (!(isErrnoException(error) && error.code === 'ENOENT')) throw error;
      return createEmptyStreamDescriptor(
        {
          type: 'stream',
          version: 1,
          target,
          streamKey,
          registeredAtRevision: 0,
        },
        0,
      );
    }
  }

  private async prepareEffect(
    write: DeltaJournalWrite,
    create: boolean,
    next: ChatStorageIndexes,
    created: CreatedArtifacts,
  ): Promise<DeltaJournalTranscriptEffect> {
    const fields = this.fieldMode;
    const prepare = async (
      message: PersistedChatMessage,
      final: boolean,
    ): Promise<PersistedChatMessage> => {
      const value = await this.log.artifacts.externalize(
        write.chatId,
        message,
        created,
        transcriptFieldPolicy(fields, final),
      );
      assertTranscriptRowWithinLimit(value);
      return value;
    };
    const externalize = async (
      messages:
        | Iterable<PersistedChatMessage>
        | AsyncIterable<PersistedChatMessage>,
      activeTailCount: number,
    ): Promise<PersistedChatMessage[]> => {
      const stored: PersistedChatMessage[] = [];
      for await (const message of prepareRowsWithActiveTail(
        messages,
        activeTailCount,
        prepare,
      ))
        stored.push(message);
      assertUniqueIds(stored);
      return stored;
    };
    const activeTailCount = write.activeTailCount ?? 0;
    if (!Number.isSafeInteger(activeTailCount) || activeTailCount < 0)
      throw new Error('Invalid replacement active suffix');
    if (write.kind === 'patch') {
      if (create) throw new Error('A patch requires an existing transcript');
      const patches = await externalize(write.patches, 0);
      const tail = await externalize(write.tail, activeTailCount);
      if (activeTailCount > tail.length)
        throw new Error('Invalid replacement active suffix');
      return {
        chatId: write.chatId,
        kind: 'patch',
        patches,
        removedMessageIds: [...write.removedMessageIds],
        tail,
        activeTailCount,
        priorTranscriptRevision: indexedTranscriptRevision(next, write.chatId),
      };
    }
    if (write.kind === 'delete') {
      for await (const message of iterateAsync(write.messages ?? [])) {
        void message;
        throw new Error('Delete must not carry transcript data');
      }
      return { chatId: write.chatId, kind: 'delete' };
    }
    const messages = await externalize(
      write.messages ?? [],
      write.kind === 'replace'
        ? activeTailCount
        : write.kind === 'append'
          ? 0
          : Number.POSITIVE_INFINITY,
    );
    if (write.kind === 'replace') {
      if (activeTailCount > messages.length)
        throw new Error('Invalid replacement active suffix');
      return {
        chatId: write.chatId,
        kind: 'replace',
        create,
        messages,
        activeTailCount,
        priorTranscriptRevision: indexedTranscriptRevision(next, write.chatId),
      };
    }
    if (activeTailCount > 0)
      throw new Error('Invalid replacement active suffix');
    return { chatId: write.chatId, kind: write.kind, create, messages };
  }

  private validateCommit(
    state: WriterState,
    input: DeltaJournalCommitInput,
  ): { existing: Set<string>; remaining: Set<string> } {
    const { next, expectedRevision } = input;
    if (state.indexes.live.revision !== expectedRevision)
      throw new Error(
        `V2 revision conflict: expected ${expectedRevision}, current ${state.indexes.live.revision}`,
      );
    assertChatStorageIndexes(next, { allowPendingTranscriptDescriptors: true });
    const activeTabId = next.live.activeTabId;
    if (activeTabId && !next.live.tabs.some((tab) => tab.id === activeTabId))
      throw new Error('Active tab is absent from the v2 index');
    if (next.live.revision !== expectedRevision + 1)
      throw new Error('V2 revision must advance exactly once');
    if (next.recovery.mutationIds.length > DELTA_JOURNAL_MUTATION_ID_WINDOW)
      throw new Error('Mutation id window exceeded');
    const retained = new Set(next.recovery.mutationIds);
    if (input.mutationIds.some((id) => !retained.has(id)))
      throw new Error('Committed mutation ids must be retained');
    const existing = chatIds(state.indexes);
    const remaining = chatIds(next);
    for (const { id, transcript } of [
      ...next.live.tabs,
      ...next.archive.archived.map((entry) => entry.tab),
    ])
      if (
        existing.has(id) &&
        transcript?.format !== 'complete-message-jsonl-v1'
      )
        throw new Error('Invalid or duplicate chat index entry');
    const changed = new Set<string>();
    for (const write of input.writes) {
      if (
        write.target &&
        (write.target.kind !== 'primary' ||
          write.target.chatId !== write.chatId)
      )
        throw new Error(
          'Delegation transcript content is not supported in format 4 phase 05',
        );
      assertTranscriptIdentity(write.chatId);
      const identity = transcriptTargetKey({
        kind: 'primary',
        chatId: write.chatId,
      });
      if (changed.has(identity))
        throw new Error(
          'Only one transcript effect per target is allowed in a scope transaction',
        );
      changed.add(identity);
      if ((write.kind === 'delete') === remaining.has(write.chatId))
        throw new Error(
          'Transcript effect disagrees with target index membership',
        );
    }
    for (const id of Array.from(remaining))
      if (
        !existing.has(id) &&
        !changed.has(transcriptTargetKey({ kind: 'primary', chatId: id }))
      )
        throw new Error(
          'New chat must initialize a transcript in the same transaction',
        );
    for (const id of Array.from(existing))
      if (
        !remaining.has(id) &&
        !changed.has(transcriptTargetKey({ kind: 'primary', chatId: id }))
      )
        throw new Error('Removed chat must declare its transcript deletion');
    return { existing, remaining };
  }

  private async prepareRegistrations(
    input: DeltaJournalCommitInput,
    state: WriterState,
  ): Promise<TranscriptStreamRegistration[]> {
    const requested = input.streamRegistrations ?? [];
    if (requested.length === 0) return [];
    if (this.journalVersion !== 2)
      throw new Error('Stream registration requires format 4');
    const parents = chatIds(input.next);
    const seen = new Set<string>();
    const existing = new Set<string>();
    for (const record of state.records)
      if (record.v === 2)
        for (const entry of record.streamRegistrations)
          existing.add(transcriptTargetKey(entry.target));
    const entries: TranscriptStreamRegistration[] = [];
    for (const item of requested) {
      assertTranscriptIdentity(item.target.chatId);
      if (!parents.has(item.target.chatId))
        throw new Error(
          'Stream registration requires a parent chat in resulting indexes',
        );
      const key = transcriptTargetKey(item.target);
      if (seen.has(key) || existing.has(key))
        throw new Error('Duplicate stream registration');
      seen.add(key);
      if (delegationStreamKey(item.target) !== item.streamKey)
        throw new Error('Stream registration key mismatch');
      const path = streamRegistryPaths(
        this.transcriptsRoot,
        item.target.chatId,
        item.streamKey,
      );
      try {
        const registry = parseStreamRegistry(
          await readStreamMetadata(this.transcriptsRoot, path.registry),
          item.target.chatId,
        );
        if (
          registry.entries.some(
            (entry) => transcriptTargetKey(entry.target) === key,
          )
        )
          throw new Error('Duplicate stream registration');
      } catch (error) {
        if (!(isErrnoException(error) && error.code === 'ENOENT')) throw error;
      }
      entries.push({
        type: 'stream',
        version: 1,
        target: item.target,
        streamKey: item.streamKey,
        registeredAtRevision: input.expectedRevision + 1,
        ...(item.openedAt === undefined ? {} : { openedAt: item.openedAt }),
      });
    }
    return entries;
  }

  private async isAppliedRetry(
    state: WriterState,
    input: DeltaJournalCommitInput,
    childIdentical: boolean,
  ): Promise<boolean> {
    if (
      input.mutationIds.length > 0 &&
      input.mutationIds.every((id) => state.mutationIds.has(id))
    ) {
      if (!childIdentical)
        throw new Error(
          'Commit reuses an applied mutation with different child content or registry effects',
        );
      const matchingRecords = state.records.filter((record) =>
        record.mutationIds.some((id) => input.mutationIds.includes(id)),
      );
      if (matchingRecords.length > 0) {
        const expectedEffects = matchingRecords.flatMap((record) =>
          record.v === 2 ? (record.registryEffects ?? []) : [],
        );
        const expectedExplicitEffects = expectedEffects.filter(
          (effect) => effect.kind !== 'child-admission',
        );
        const expectedAdmissions = expectedEffects.filter(
          (effect) => effect.kind === 'child-admission',
        );
        const actualEffects = input.registryEffects ?? [];
        if (
          expectedExplicitEffects.length !== actualEffects.length ||
          expectedExplicitEffects.some(
            (effect, index) => !isDeepStrictEqual(effect, actualEffects[index]),
          )
        )
          throw new Error(
            'Commit reuses an applied mutation with different registry effects',
          );
        const actualAdmissions: DelegationRegistryJournalEffect[] = [];
        for (const write of input.childWrites ?? []) {
          if (write.mutationKey === undefined) continue;
          const items = [];
          for (const row of write.rows) {
            const item = await this.registry.itemAdmission({
              target: write.target,
              messageId: row.id,
              itemRevision: row.itemRevision,
            });
            if (item && item.mutationKey === write.mutationKey)
              items.push(item);
          }
          actualAdmissions.push(...childAdmissionEffects(write.target, items));
        }
        if (
          expectedAdmissions.length !== actualAdmissions.length ||
          expectedAdmissions.some(
            (effect, index) =>
              !isDeepStrictEqual(effect, actualAdmissions[index]),
          )
        )
          throw new Error(
            'Commit reuses an applied mutation with different child admissions',
          );
      }
      return true;
    }
    if (input.mutationIds.some((id) => state.mutationIds.has(id)))
      throw new Error('Commit repeats part of an applied mutation');
    return false;
  }

  private async childReplay(
    state: WriterState,
    input: DeltaJournalCommitInput,
    created: CreatedArtifacts,
  ): Promise<{ replay: boolean; identical: boolean }> {
    if (
      !input.childWrites?.length &&
      !input.registryEffects?.length &&
      !input.streamDescriptorUpdates?.length
    )
      return { replay: false, identical: true };
    let identical = true;
    for (const write of input.childWrites ?? []) {
      const overlay = await this.childOverlayFor(
        state.childOverlays,
        write.target,
      );
      const stored: DelegationChildRow[] = [];
      for (const row of write.rows) {
        if (!isDelegationChildRow(row)) throw new Error('Invalid child row');
        const externalized = await this.log.artifacts.externalize(
          write.target.chatId,
          row,
          created,
          transcriptFieldPolicy(this.fieldMode, row.final),
        );
        if (!isDelegationChildRow(externalized))
          throw new Error('Invalid externalized child row');
        stored.push(externalized);
      }
      if (!(await overlay.matches(stored))) identical = false;
      await overlay.apply(stored);
      if (write.settle) {
        const descriptor = await this.streamDescriptorFor(
          state.descriptorOverlays,
          write.target,
        );
        const update = write.settle.descriptorUpdate;
        if (
          descriptor.status !== 'settled' ||
          descriptor.settleReceipt?.mutationId !== write.settle.key ||
          !isDeepStrictEqual(descriptor.settleReceipt, update.settleReceipt) ||
          descriptor.streamRevision !== update.nextStreamRevision ||
          (update.cardState !== undefined &&
            !isDeepStrictEqual(descriptor.cardState, update.cardState))
        )
          identical = false;
      }
      if (write.mutationKey !== undefined) {
        for (const row of stored) {
          const admission = await this.registry.itemAdmission({
            target: write.target,
            messageId: row.id,
            itemRevision: row.itemRevision,
          });
          if (
            (admission && admission.id !== row.id) ||
            (admission !== undefined &&
              (admission.itemRevision !== row.itemRevision ||
                !Number.isSafeInteger(admission.admittingStreamRevision) ||
                admission.admittingStreamRevision < 1))
          )
            registryError(
              'conflict',
              'Child item admission conflicts with the stored revision.',
            );
          if (!admission) identical = false;
        }
      }
    }
    for (const effect of input.registryEffects ?? [])
      if (!(await this.registryEffectMatches(effect))) identical = false;
    for (const descriptorInput of input.streamDescriptorUpdates ?? []) {
      const descriptor = await this.streamDescriptorFor(
        state.descriptorOverlays,
        descriptorInput.target,
      );
      if (
        descriptor.streamRevision !==
          descriptorInput.update.nextStreamRevision ||
        !isDeepStrictEqual(
          descriptor.cardState,
          descriptorInput.update.cardState ?? null,
        )
      )
        identical = false;
    }
    return {
      identical,
      replay:
        identical &&
        input.writes.length === 0 &&
        (input.streamRegistrations?.length ?? 0) === 0 &&
        sameNonRevisionIndexState(state.indexes, input.next),
    };
  }

  private async registryEffectMatches(
    effect: DelegationRegistryJournalEffect,
  ): Promise<boolean> {
    if (effect.kind === 'delegation-receipt') {
      const stored = await this.registry.receipt({
        chatId: effect.entry.chatId,
        receiptKind: effect.entry.receiptKind,
        key: effect.entry.key,
      });
      if (stored === undefined) return false;
      if (
        canonicalDelegationJson(stored) !==
        canonicalDelegationJson(effect.entry)
      )
        registryError(
          'conflict',
          'Receipt identity conflicts with stored entry.',
        );
      return true;
    }
    if (effect.kind === 'delegation-generation') {
      const stored = await this.registry.generationEntry({
        ...effect.identity,
        runGeneration: effect.entry.runGeneration,
      });
      if (stored === undefined) return false;
      if (
        canonicalDelegationJson(stored) !==
        canonicalDelegationJson(effect.entry)
      )
        registryError(
          'conflict',
          'Generation registration conflicts with the stored entry.',
        );
      return true;
    }
    if (effect.kind === 'delegation-result') {
      await this.registry.result({
        chatId: effect.target.chatId,
        delegationId: effect.target.delegationId,
        resultIndex: effect.entry.resultIndex,
      });
      const stored = await this.registry.resultBySettlementKey({
        chatId: effect.target.chatId,
        delegationId: effect.target.delegationId,
        settlementKey: effect.entry.settlementKey,
      });
      const byGeneration = await this.registry.resultByGeneration({
        chatId: effect.target.chatId,
        delegationId: effect.target.delegationId,
        runGeneration: effect.target.runGeneration,
      });
      if (stored === undefined && byGeneration === undefined) return false;
      if (
        !stored ||
        !byGeneration ||
        !isDeepStrictEqual(stored, effect.entry) ||
        !isDeepStrictEqual(byGeneration, effect.entry)
      )
        registryError(
          'conflict',
          'Delegation result conflicts with the stored entry.',
        );
      return true;
    }
    for (const item of effect.items) {
      const stored = await this.registry.itemAdmission({
        target: effect.target,
        messageId: item.id,
        itemRevision: item.itemRevision,
      });
      if (stored === undefined) return false;
      if (!isDeepStrictEqual(stored, item))
        registryError(
          'conflict',
          'Child admission conflicts with the stored revision.',
        );
    }
    return true;
  }

  private async encodeSealedRecord(
    state: WriterState,
    base: JournalCommit,
    batchStart: number | undefined,
  ): Promise<Pick<PreparedRecord, 'encoded' | 'record'>> {
    const value = batchStart === undefined ? base : { ...base, batchStart };
    const { record } = this.encodeRecord(state, base, batchStart);
    return {
      encoded: await encodeJournalFrame(
        this.sealing,
        state.journalBytes,
        value,
      ),
      record,
    };
  }

  private encodeRecord(
    state: WriterState,
    base: JournalCommit,
    batchStart: number | undefined,
  ): Pick<PreparedRecord, 'encoded' | 'record'> {
    const encoded = encodeDeltaJournalFrame(
      batchStart === undefined ? base : { ...base, batchStart },
    );
    const decode =
      this.journalVersion === 1
        ? decodeDeltaJournalRecord
        : decodeDeltaJournalV2Record;
    const record = decode({
      offset: state.journalBytes,
      end: state.journalBytes + encoded.frame.length,
      digest: encoded.digest,
      payload: encoded.frame.subarray(FRAME_HEADER_BYTES),
    });
    if (record.type !== 'commit')
      throw new Error('Encoded delta journal record is not a commit');
    return { encoded, record };
  }

  private async prepareRecord(
    state: WriterState,
    input: DeltaJournalCommitInput,
    created: CreatedArtifacts,
    batchStart: number | undefined,
  ): Promise<PreparedRecord> {
    if (this.checkpointRequiredFor(input.writes.map((write) => write.chatId)))
      throw new DeltaJournalCheckpointRequiredError(
        'A chat deleted since the last checkpoint is being created again',
      );
    const { existing } = this.validateCommit(state, input);
    const effects: DeltaJournalTranscriptEffect[] = [];
    const staged = new Map<string, ChatTranscriptOverlay>();
    for (const write of input.writes) {
      const effect = await this.withoutCommittedEchoes(
        state.overlays,
        staged,
        await this.prepareEffect(
          write,
          !existing.has(write.chatId),
          input.next,
          created,
        ),
      );
      if (isActiveEffect(effect))
        effect.transcriptRevision =
          (state.overlays.get(effect.chatId)?.transcriptRevision ??
            (await this.base.transcriptRevision(effect.chatId))) + 1;
      effects.push(effect);
    }
    const common = {
      type: 'commit' as const,
      prev: state.lastDigest,
      fromRevision: input.expectedRevision,
      toRevision: input.expectedRevision + 1,
      mutationIds: [...input.mutationIds],
      delta: diffChatIndexes(state.indexes, input.next),
    };
    const streamRegistrations = await this.prepareRegistrations(input, state);
    if (
      this.journalVersion !== 2 &&
      (input.childWrites?.length ||
        input.registryEffects?.length ||
        input.streamDescriptorUpdates?.length)
    )
      throw new Error('Child writes require format 4');
    const knownTargets = new Set(
      Array.from(this.childTargets(), transcriptTargetKey),
    );
    for (const registration of streamRegistrations)
      knownTargets.add(transcriptTargetKey(registration.target));
    const childEffects: DeltaJournalV2TranscriptEffect[] = [];
    const admittedChildren = new Map<string, ChildJournalOverlay>();
    const admittedDescriptors = new Map<string, TranscriptStreamDescriptor>();
    const descriptorUpdates: TranscriptStreamDescriptorUpdate[] = [];
    for (const registration of streamRegistrations)
      admittedDescriptors.set(
        transcriptTargetKey(registration.target),
        createEmptyStreamDescriptor(
          registration,
          state.checkpointIndexes.live.revision,
        ),
      );
    const registryEffects: DelegationRegistryJournalEffect[] = [];
    for (const effect of input.registryEffects ?? []) {
      if (effect.kind === 'child-admission')
        throw new Error('Child admission metadata is writer-generated');
      registryEffects.push(effect);
    }
    for (const write of input.childWrites ?? []) {
      const key = transcriptTargetKey(write.target);
      if (!knownTargets.has(key))
        throw new Error('Child target is not registered');
      if (admittedChildren.has(key))
        throw new Error(
          'Only one transcript effect per target is allowed in a scope transaction',
        );
      const rows: DelegationChildRow[] = [];
      for (const row of write.rows) {
        if (!isDelegationChildRow(row)) throw new Error('Invalid child row');
        const stored = await this.log.artifacts.externalize(
          write.target.chatId,
          row,
          created,
          transcriptFieldPolicy(this.fieldMode, row.final),
        );
        if (!isDelegationChildRow(stored))
          throw new Error('Invalid externalized child row');
        assertTranscriptRowWithinLimit(stored);
        rows.push(stored);
      }
      const overlay = await this.childOverlayFor(
        state.childOverlays,
        write.target,
      );
      const changedRows = await overlay.apply(rows);
      admittedChildren.set(key, overlay);
      const descriptor =
        admittedDescriptors.get(key) ??
        (await this.streamDescriptorFor(
          state.descriptorOverlays,
          write.target,
        ));
      if (descriptor.status === 'settled')
        throw new Error('Settled child stream is immutable');
      const latestRowTimestamp = maximumRowTimestamp(
        descriptor.latestRowTimestamp,
        changedRows,
      );
      const settleUpdate = write.settle?.descriptorUpdate;
      if (
        settleUpdate?.latestRowTimestamp !== undefined &&
        settleUpdate.latestRowTimestamp !== latestRowTimestamp
      )
        throw new Error(
          'Child settlement latest row timestamp disagrees with its rows',
        );
      const update: TranscriptStreamDescriptorUpdate = settleUpdate
        ? { ...settleUpdate, latestRowTimestamp }
        : {
            version: 1,
            target: write.target,
            expectedStreamRevision: descriptor.streamRevision,
            nextStreamRevision: descriptor.streamRevision + 1,
            latestRowTimestamp,
          };
      if (transcriptTargetKey(update.target) !== key)
        throw new Error('Child descriptor target mismatch');
      admittedDescriptors.set(
        key,
        applyStreamDescriptorUpdate(descriptor, update),
      );
      descriptorUpdates.push(update);
      if (write.settle) {
        if (
          write.settle.descriptorUpdate.target.kind !== 'delegation' ||
          transcriptTargetKey(write.settle.descriptorUpdate.target) !== key
        )
          throw new Error('Child settlement descriptor target mismatch');
        const receipt = write.settle.descriptorUpdate.settleReceipt;
        if (
          write.settle.key.length === 0 ||
          rows.some((row) => !row.final) ||
          overlay.openRows.length > 0 ||
          write.settle.descriptorUpdate.status !== 'settled' ||
          receipt?.mutationId !== write.settle.key ||
          receipt.scopeRevision !== input.expectedRevision + 1
        )
          throw new Error('Invalid child settlement');
        if (
          !receiptMatches(
            receipt,
            await this.childLogTotals(
              write.target,
              overlay.newlyFinalRows,
              true,
            ),
          )
        )
          throw new Error('Child settlement receipt disagrees with its stream');
        childEffects.push({
          kind: 'child-settle',
          target: write.target,
          rows: changedRows,
          settlementKey: write.settle.key,
        });
      } else
        childEffects.push({
          kind: 'child-upsert',
          target: write.target,
          rows: changedRows,
        });
      if (write.mutationKey !== undefined) {
        if (!validRegistryId(write.mutationKey))
          throw new Error('Invalid child mutation key');
        const mutationKey = write.mutationKey;
        const admissions = changedRows.map((row) => ({
          id: row.id,
          itemRevision: row.itemRevision,
          admittingStreamRevision: update.nextStreamRevision,
          mutationKey,
        }));
        registryEffects.push(
          ...childAdmissionEffects(write.target, admissions),
        );
      }
    }
    for (const descriptorInput of input.streamDescriptorUpdates ?? []) {
      const { target, update } = descriptorInput;
      const key = transcriptTargetKey(target);
      if (!knownTargets.has(key))
        throw new Error('Descriptor target is not registered');
      if (admittedDescriptors.has(key))
        throw new Error(
          'Only one descriptor update per target is allowed in a scope transaction',
        );
      const allowedKeys = new Set([
        'version',
        'target',
        'expectedStreamRevision',
        'nextStreamRevision',
        'cardState',
      ]);
      if (
        transcriptTargetKey(update.target) !== key ||
        Object.keys(update).some((field) => !allowedKeys.has(field))
      )
        throw new Error(
          'Card-only descriptor update contains unsupported fields',
        );
      const descriptor = await this.streamDescriptorFor(
        state.descriptorOverlays,
        target,
      );
      if (
        descriptor.streamRevision !== update.expectedStreamRevision ||
        update.nextStreamRevision !== update.expectedStreamRevision + 1
      )
        throw new Error('Card-only descriptor update revision is stale');
      admittedDescriptors.set(
        key,
        applyStreamDescriptorUpdate(descriptor, update),
      );
      descriptorUpdates.push(update);
    }
    const base: JournalCommit =
      this.journalVersion === 1
        ? { ...common, v: 1, transcripts: effects }
        : {
            ...common,
            v: 2,
            transcripts: [
              ...effects.map((effect) => {
                const { chatId, ...payload } = effect;
                return {
                  ...payload,
                  target: { kind: 'primary' as const, chatId },
                };
              }),
              ...childEffects,
            ],
            streamRegistrations,
            descriptorUpdates,
            ...(registryEffects.length === 0 ? {} : { registryEffects }),
          };
    const { encoded, record } = this.sealing.sealed
      ? await this.encodeSealedRecord(state, base, batchStart)
      : this.encodeRecord(state, base, batchStart);
    const indexes = applyRecordMetadata(
      state.indexes,
      record,
      assertChatStorageIndexes,
    );
    const admitted = new Map<string, ChatTranscriptOverlay>();
    for (const effect of primaryEffects(record)) {
      const overlay =
        staged.get(effect.chatId) ??
        (await this.overlayFor(state.overlays, effect));
      await overlay.apply(effect, record.toRevision);
      if (
        isActiveEffect(effect) &&
        effect.transcriptRevision !== overlay.transcriptRevision
      )
        throw new Error('Active update revision disagrees with its log');
      admitted.set(effect.chatId, overlay);
    }
    return {
      base,
      encoded,
      record,
      indexes,
      admitted,
      admittedChildren,
      admittedDescriptors,
      primaryRecord:
        record.v === 1 ||
        primaryEffects(record).length > 0 ||
        !sameNonRevisionIndexState(state.indexes, indexes),
    };
  }

  private advanced(state: WriterState, prepared: PreparedRecord): WriterState {
    const registrations =
      prepared.record.v === 2 ? prepared.record.streamRegistrations : [];
    const deletedParents =
      registrations.length > 0 || state.registeredTargets.length > 0
        ? new Set(
            primaryEffects(prepared.record)
              .filter((effect) => effect.kind === 'delete')
              .map((effect) => effect.chatId),
          )
        : new Set<string>();
    const registeredTargets =
      registrations.length === 0 && deletedParents.size === 0
        ? state.registeredTargets
        : Array.from(
            new Map([
              ...state.registeredTargets.map(
                (target) => [transcriptTargetKey(target), target] as const,
              ),
              ...registrations.map(
                (registration) =>
                  [
                    transcriptTargetKey(registration.target),
                    registration.target,
                  ] as const,
              ),
            ]).values(),
          ).filter((target) => !deletedParents.has(target.chatId));
    return {
      ...state,
      indexes: prepared.indexes,
      records: [...state.records, prepared.record],
      overlays: new Map([
        ...Array.from(state.overlays),
        ...Array.from(prepared.admitted),
      ]),
      childOverlays: new Map([
        ...Array.from(state.childOverlays),
        ...Array.from(prepared.admittedChildren),
      ]),
      descriptorOverlays: new Map([
        ...Array.from(state.descriptorOverlays),
        ...Array.from(prepared.admittedDescriptors),
      ]),
      lastDigest: prepared.encoded.digest,
      journalBytes: state.journalBytes + prepared.encoded.frame.length,
      mutationIds: new Set(prepared.indexes.recovery.mutationIds),
      registeredTargets,
      primaryRecordCount:
        state.primaryRecordCount + (prepared.primaryRecord ? 1 : 0),
    };
  }

  public async commit(
    input: DeltaJournalCommitInput,
  ): Promise<DeltaJournalCommitResult> {
    return this.serial(async () => {
      const created = input.created ?? new CreatedArtifacts();
      let wrote = false;
      try {
        await this.drainGroupCommit();
        const state = this.current();
        const child = await this.childReplay(state, input, created);
        if (child.replay) {
          await created.discard();
          return { applied: false, revision: state.indexes.live.revision };
        }
        if (await this.isAppliedRetry(state, input, child.identical)) {
          await created.discard();
          return { applied: false, revision: state.indexes.live.revision };
        }
        const prepared = await this.prepareRecord(
          state,
          input,
          created,
          undefined,
        );
        const { frame } = prepared.encoded;
        const handle = await open(this.journalPath, 'r+');
        try {
          if (
            prepared.record.v === 2 &&
            prepared.record.registryEffects?.some(
              (effect) => effect.kind === 'delegation-receipt',
            )
          )
            await this.boundary('receipt-effect');
          await input.preparePublish?.();
          input.beforePublish?.();
          wrote = true;
          input.onPublished?.();
          await writeAt(handle, frame, state.journalBytes);
          recordChatStorageFileWrite(this.journalPath, frame.length, true);
          await this.boundary('record-written');
          await handle.sync();
          recordChatStorageFileSync(this.journalPath);
          await this.boundary('record-synced');
        } finally {
          await handle.close();
        }
        this.state = this.advanced(state, prepared);
        await this.appendRegistryEffects(prepared.record);
        this.restoreCreatedChatFences(prepared.record, created);
        return {
          applied: true,
          revision: prepared.indexes.live.revision,
          indexes: prepared.indexes,
        };
      } catch (error) {
        if (wrote) {
          this.poisoned =
            error instanceof Error ? error : new Error(String(error));
        } else await created.discard();
        throw error;
      }
    });
  }

  public async admit(
    input: DeltaJournalCommitInput,
  ): Promise<DeltaJournalAdmission> {
    if (input.preparePublish || input.beforePublish || input.onPublished)
      throw new Error('A commit with publish hooks is not group committed');
    return this.serial(async () => {
      const created = input.created ?? new CreatedArtifacts();
      let queued = false;
      try {
        const state = this.current();
        const child = await this.childReplay(state, input, created);
        if (child.replay) {
          await created.discard();
          return {
            result: { applied: false, revision: state.indexes.live.revision },
            durable: this.groupCommit.settled(),
          };
        }
        if (await this.isAppliedRetry(state, input, child.identical)) {
          await created.discard();
          return {
            result: { applied: false, revision: state.indexes.live.revision },
            durable: this.groupCommit.settled(),
          };
        }
        const openBatch = this.groupCommit.joinableStart();
        let prepared = await this.prepareRecord(
          state,
          input,
          created,
          openBatch,
        );
        const sealedUnjoined =
          this.sealing.sealed && openBatch !== undefined
            ? await this.encodeSealedRecord(state, prepared.base, undefined)
            : undefined;
        if (this.current() !== state)
          throw new Error('Delta journal state changed during admission');
        input.beforeAdmit?.();
        let joined = openBatch;
        if (
          joined !== undefined &&
          (this.groupCommit.joinableStart() !== joined ||
            !this.groupCommit.fits(prepared.encoded.frame.length))
        ) {
          joined = undefined;
          prepared = {
            ...prepared,
            ...(sealedUnjoined ??
              this.encodeRecord(state, prepared.base, undefined)),
          };
        }
        const durable = this.groupCommit
          .add(state.journalBytes, prepared.encoded.frame, joined)
          .then(async () => {
            try {
              await this.appendRegistryEffects(prepared.record);
            } catch (error) {
              this.poisoned ??=
                error instanceof Error ? error : new Error(String(error));
              throw error;
            }
            this.restoreCreatedChatFences(prepared.record, created);
          });
        durable.catch(() => undefined);
        queued = true;
        this.state = this.advanced(state, prepared);
        return {
          result: {
            applied: true,
            revision: prepared.indexes.live.revision,
            indexes: prepared.indexes,
          },
          durable,
        };
      } catch (error) {
        if (!queued) await created.discard();
        throw error;
      }
    });
  }

  private async writeBatch(batch: GroupCommitBatch): Promise<void> {
    if (manifestGeneration(this.directory) !== this.manifestGenerationAtOpen)
      throw new Error('Delta journal writer is closed: its scope is version 2');
    const bytes =
      batch.frames.length === 1
        ? batch.frames[0]
        : Buffer.concat(batch.frames, batch.bytes);
    const handle = await open(this.journalPath, 'r+');
    try {
      await writeAt(handle, bytes, batch.start);
      recordChatStorageFileWrite(this.journalPath, bytes.length, true);
      await this.boundary('record-written');
      await handle.sync();
      recordChatStorageFileSync(this.journalPath);
      await this.boundary('record-synced');
    } finally {
      await handle.close();
    }
  }

  private async drainGroupCommit(): Promise<void> {
    while (this.groupCommit.active)
      await this.groupCommit.settled().catch(() => undefined);
  }

  public pendingDurability(): Promise<void> | undefined {
    return this.groupCommit.active ? this.groupCommit.settled() : undefined;
  }

  public checkpointRequiredFor(chatIds: readonly string[]): boolean {
    const { overlays } = this.current();
    return chatIds.some((chatId) => overlays.get(chatId)?.isDeleted === true);
  }

  public async checkpoint(): Promise<ChatStorageIndexes> {
    return this.serial(async () => {
      await this.drainGroupCommit();
      return this.checkpointLocked();
    });
  }

  private async checkpointLocked(): Promise<ChatStorageIndexes> {
    const state = this.current();
    if (state.records.length === 0) return state.indexes;
    this.materializing = true;
    try {
      const result = await this.runCheckpoint(
        state.checkpointIndexes,
        state.records,
        state.checkpointIndexes.live.revision,
        state.lastDigest,
        false,
        state.liveIndexTracking,
      );
      const presentChats = chatIds(result.indexes);
      this.state = {
        checkpointIndexes: result.indexes,
        indexes: result.indexes,
        records: [],
        overlays: new Map(),
        childOverlays: new Map(),
        descriptorOverlays: new Map(),
        lastDigest: result.digest,
        journalBytes: result.journalBytes,
        mutationIds: new Set(result.indexes.recovery.mutationIds),
        registeredTargets: state.registeredTargets.filter((target) =>
          presentChats.has(target.chatId),
        ),
        primaryRecordCount: 0,
        ...(result.liveIndexTracking
          ? { liveIndexTracking: result.liveIndexTracking }
          : {}),
      };
      return result.indexes;
    } catch (error) {
      this.poisoned = error instanceof Error ? error : new Error(String(error));
      throw error;
    } finally {
      this.materializing = false;
    }
  }

  private async writeMarker(marker: DeltaCheckpointMarker): Promise<void> {
    await writeAtomicJson(
      chatIndexRecord(this.sealing, DELTA_CHECKPOINT_MARKER_NAME),
      join(this.directory, DELTA_CHECKPOINT_MARKER_NAME),
      marker,
    );
  }

  private async checkpointAnchors(
    workDirectory: string,
    checkpointFromRevision: number,
    checkpointTargetRevision: number,
    record: JournalCommit,
    effect: DeltaJournalTranscriptEffect,
    effectIndex: number,
  ): Promise<ReadonlyMap<string, ActiveRowAnchor>> {
    const identity = {
      checkpointFromRevision,
      checkpointTargetRevision,
      record,
      effectIndex,
      effect,
    };
    const existing = await readCheckpointAnchorCapture(
      workDirectory,
      identity,
      this.scopeId,
    );
    if (existing) return existing;

    let anchors = new Map<string, ActiveRowAnchor>();
    if (await this.base.exists(effect.chatId)) {
      const snapshot = this.base.activeSnapshot
        ? await this.base.activeSnapshot(effect.chatId)
        : undefined;
      anchors = snapshot?.anchors ?? anchors;
    }
    const createdDirectory = await mkdir(workDirectory, { recursive: true });
    if (createdDirectory) await fsyncDirectory(this.directory);
    const capturePath = checkpointAnchorCapturePath(
      workDirectory,
      record,
      effectIndex,
      effect.chatId,
    );
    await writeAtomicJson(
      chatIndexRecord(this.sealing, basename(capturePath)),
      capturePath,
      encodeCheckpointAnchorCapture(identity, anchors),
    );
    return anchors;
  }

  private async applyTranscriptRecords(
    records: readonly JournalCommit[],
    fromRevision: number,
    targetRevision: number,
    appliedThrough: number,
    markerOnDisk: boolean,
    workDirectory: string,
  ): Promise<void> {
    let marked: number | undefined = markerOnDisk ? appliedThrough : undefined;
    const mark = async (through: number): Promise<void> => {
      if (marked === through) return;
      await this.writeMarker({
        v: this.journalVersion,
        phase: 'transcripts',
        fromRevision,
        targetRevision,
        appliedThrough: through,
      });
      marked = through;
    };
    const beforeWrite = async (): Promise<void> => {
      if (marked === undefined) await mark(appliedThrough);
    };
    const runs = new Map<string, ActiveRun>();
    const takeRun = async (
      chatId: string,
    ): Promise<
      | { messages: PersistedChatMessage[]; transcriptRevision: number }
      | undefined
    > => {
      const run = runs.get(chatId);
      if (!run) return undefined;
      runs.delete(chatId);
      let messages = run.messages ?? (await this.log.activeMessages(chatId));
      for (const upserts of run.upserts)
        messages = upsertActiveMessages(messages, upserts);
      return { messages, transcriptRevision: run.transcriptRevision };
    };
    const writeRun = async (chatId: string): Promise<void> => {
      const run = await takeRun(chatId);
      if (!run) return;
      await beforeWrite();
      await this.log.writeActiveAtRevision(
        chatId,
        run.messages,
        run.transcriptRevision,
        undefined,
        this.materializeFieldMode,
      );
    };
    const writeRuns = async (): Promise<void> => {
      for (const chatId of Array.from(runs.keys())) await writeRun(chatId);
    };
    const foldRun = (
      effect: DeltaJournalTranscriptEffect,
      transcriptRevision: number,
    ): void => {
      if (!isActiveEffect(effect)) throw new Error('Not an active update');
      const run = runs.get(effect.chatId) ?? {
        upserts: [],
        transcriptRevision,
      };
      run.transcriptRevision = transcriptRevision;
      if (effect.kind !== 'active-upsert') {
        run.messages = [...effect.messages];
        run.upserts = [];
      } else if (run.messages)
        run.messages = upsertActiveMessages(run.messages, effect.messages);
      else run.upserts.push(effect.messages);
      runs.set(effect.chatId, run);
    };
    const last = records[records.length - 1];
    for (const record of records) {
      if (record.toRevision <= appliedThrough) continue;
      const effects = primaryEffects(record);
      if (effects.length === 0) continue;
      const coalesced =
        effects.length > 0 &&
        effects.every(
          (effect) =>
            isActiveEffect(effect) && effect.transcriptRevision !== undefined,
        );
      if (coalesced) {
        for (const effect of effects)
          if (isActiveEffect(effect) && effect.transcriptRevision !== undefined)
            foldRun(effect, effect.transcriptRevision);
        continue;
      }
      const finalizing = new Set(
        effects
          .filter(
            (effect) =>
              effect.kind === 'append' &&
              !effect.create &&
              runs.has(effect.chatId),
          )
          .map((effect) => effect.chatId),
      );
      for (const chatId of Array.from(runs.keys()))
        if (!finalizing.has(chatId)) await writeRun(chatId);
      if (marked !== undefined && finalizing.size === 0)
        await mark(record.fromRevision);
      for (
        let effectIndex = 0;
        effectIndex < effects.length;
        effectIndex += 1
      ) {
        const effect = effects[effectIndex];
        if (!effect) throw new Error('Missing transcript effect');
        await beforeWrite();
        const run =
          effect.kind === 'append' && finalizing.has(effect.chatId)
            ? await takeRun(effect.chatId)
            : undefined;
        if (run && effect.kind === 'append')
          await this.log.appendAfterActive(
            effect.chatId,
            effect.messages,
            run.messages,
            run.transcriptRevision,
            undefined,
            this.materializeFieldMode,
          );
        else if (
          isActiveEffect(effect) &&
          effect.transcriptRevision !== undefined
        ) {
          foldRun(effect, effect.transcriptRevision);
          await writeRun(effect.chatId);
        } else {
          const anchors =
            effect.kind === 'replace' || effect.kind === 'patch'
              ? await this.checkpointAnchors(
                  workDirectory,
                  fromRevision,
                  targetRevision,
                  record,
                  effect,
                  effectIndex,
                )
              : undefined;
          await applyTranscriptEffect(
            this.log,
            this.transcriptsRoot,
            effect,
            record.toRevision,
            workDirectory,
            this.materializeFieldMode,
            anchors,
          );
        }
      }
      if (marked !== undefined && record !== last)
        await mark(record.toRevision);
    }
    await writeRuns();
    if (this.journalVersion === 2) {
      const removedParents = new Set(
        records.flatMap((record) =>
          primaryEffects(record)
            .filter((effect) => effect.kind === 'delete')
            .map((effect) => effect.chatId),
        ),
      );
      for (const record of records)
        if (record.v === 2)
          for (const registration of record.streamRegistrations) {
            if (removedParents.has(registration.target.chatId)) continue;
            const paths = streamRegistryPaths(
              this.transcriptsRoot,
              registration.target.chatId,
              registration.streamKey,
            );
            await beforeWrite();
            await mkdir(paths.streamDirectory, { recursive: true });
            const log = await open(paths.log, 'a');
            try {
              await log.sync();
            } finally {
              await log.close();
            }
          }
      const children = new Map<string, ChildJournalOverlay>();
      const changed = new Set<string>();
      for (const record of records) {
        if (record.v !== 2) continue;
        for (const effect of record.transcripts) {
          if (effect.kind !== 'child-upsert' && effect.kind !== 'child-settle')
            continue;
          if (removedParents.has(effect.target.chatId)) continue;
          const key = transcriptTargetKey(effect.target);
          const overlay = await this.childOverlayFor(
            children,
            effect.target,
            true,
          );
          await overlay.apply(effect.rows, true);
          children.set(key, overlay);
          changed.add(key);
        }
      }
      const overlays = Array.from(changed).flatMap((key) => {
        const overlay = children.get(key);
        return overlay?.hasChanges ? [overlay] : [];
      });
      if (overlays.length > 0) await beforeWrite();
      await eachStreamMetadataFile(overlays, async (overlay) => {
        const store = this.childStore(overlay.target, false, true);
        const streamKey = delegationStreamKey(overlay.target);
        if (overlay.newlyFinalRows.length)
          await store.appendChildFinalRows(
            streamKey,
            overlay.newlyFinalRows,
            overlay.openRows,
            targetRevision,
            this.materializeFieldMode,
          );
        else
          await store.writeChildOpenRows(
            streamKey,
            overlay.openRows,
            targetRevision,
            this.materializeFieldMode,
          );
      });
    }
  }

  private async stageCheckpointStreamMetadata(
    records: readonly JournalCommit[],
    indexes: ChatStorageIndexes,
  ): Promise<NonNullable<DeltaCheckpointMarker['metadata']>> {
    const removedParents = new Set<string>();
    const registrations = new Map<string, TranscriptStreamRegistration[]>();
    const childTimestamps = new Map<string, number>();
    const updates = new Map<string, TranscriptStreamDescriptorUpdate[]>();
    const changedStreams = new Set<string>();
    const changedParents = new Set<string>();
    const incremental = this.options.incrementalStreamMetadata === true;
    for (const record of records) {
      for (const effect of primaryEffects(record))
        if (effect.kind === 'delete') removedParents.add(effect.chatId);
      if (record.v === 2) {
        for (const entry of record.streamRegistrations) {
          const list = registrations.get(entry.target.chatId) ?? [];
          list.push(entry);
          registrations.set(entry.target.chatId, list);
        }
        for (const effect of record.transcripts)
          if (
            effect.kind === 'child-upsert' ||
            effect.kind === 'child-settle'
          ) {
            const key = transcriptTargetKey(effect.target);
            changedStreams.add(key);
            changedParents.add(effect.target.chatId);
            for (const row of effect.rows)
              childTimestamps.set(
                key,
                Math.max(
                  childTimestamps.get(key) ?? row.timestamp,
                  row.timestamp,
                ),
              );
          }
        for (const update of record.descriptorUpdates) {
          const key = transcriptTargetKey(update.target);
          changedStreams.add(key);
          changedParents.add(update.target.chatId);
          const list = updates.get(key) ?? [];
          list.push(update);
          updates.set(key, list);
        }
      }
    }
    const digest = (bytes: Buffer): string =>
      createHash('sha256').update(bytes).digest('hex');
    const stage = async (path: string, bytes: Buffer): Promise<string> => {
      const stored = await encodeStreamMetadata(
        this.transcriptsRoot,
        path,
        bytes,
      );
      await stageStreamMetadata(path, stored);
      await fsyncDirectory(dirname(path));
      return digest(stored);
    };
    const childDescriptor = async (
      entry: TranscriptStreamRegistration,
      prior: ReturnType<typeof createEmptyStreamDescriptor>,
    ): Promise<ReturnType<typeof createEmptyStreamDescriptor>> => {
      const key = transcriptTargetKey(entry.target);
      let descriptor = prior;
      for (const update of updates.get(key) ?? [])
        descriptor = applyStreamDescriptorUpdate(descriptor, update);
      const totals = await this.childLogTotals(entry.target, [], false, prior);
      const windowLatest = childTimestamps.get(key);
      const next: TranscriptStreamDescriptor = {
        ...descriptor,
        checkpointRevision: indexes.live.revision,
        committedRowCount: totals.committedRowCount,
        committedByteLength: totals.committedByteLength,
        committedSha256: totals.committedSha256,
        latestRowTimestamp:
          windowLatest === undefined
            ? descriptor.latestRowTimestamp
            : Math.max(
                windowLatest,
                descriptor.latestRowTimestamp ?? windowLatest,
              ),
      };
      if (next.settleReceipt && !receiptMatches(next.settleReceipt, totals))
        throw new ChatDeltaJournalIntegrityError(
          'Child settlement receipt disagrees with committed stream',
        );
      return next;
    };
    const unchangedDescriptor = async (
      entry: TranscriptStreamRegistration,
      existing: ReturnType<typeof createEmptyStreamDescriptor>,
      log: string,
    ): Promise<ReturnType<typeof createEmptyStreamDescriptor>> => {
      let size: number | undefined;
      try {
        size = (await stat(log)).size;
      } catch (error) {
        if (!(isErrnoException(error) && error.code === 'ENOENT')) throw error;
      }
      return size === existing.committedByteLength
        ? { ...existing, checkpointRevision: indexes.live.revision }
        : childDescriptor(entry, existing);
    };
    const descriptors: { path: string; sha256: string }[] = [];
    const registries: { path: string; sha256: string }[] = [];
    const catalogPath = streamCatalogPath(this.transcriptsRoot);
    const parents: Record<
      string,
      { entryCount: number; registrySha256: string; registryBytes: number }
    > = {
      ...parseStreamCatalog(
        await readStreamMetadata(this.transcriptsRoot, catalogPath),
      ).parents,
    };
    const present = chatIds(indexes);
    for (const parent of Object.keys(parents))
      if (!present.has(parent)) removedParents.add(parent);
    for (const parent of Array.from(removedParents)) delete parents[parent];
    const catalogued = new Set(Object.keys(parents));
    const plans: Array<{
      parent: string;
      registry: string;
      prior: TranscriptStreamRegistration[];
      entries: TranscriptStreamRegistration[];
    }> = [];
    for (const parent of Array.from(
      new Set([...Object.keys(parents), ...Array.from(registrations.keys())]),
    )) {
      const entries = registrations.get(parent) ?? [];
      if (removedParents.has(parent) || !present.has(parent)) continue;
      if (
        incremental &&
        entries.length === 0 &&
        !changedParents.has(parent) &&
        catalogued.has(parent)
      )
        continue;
      const first = entries[0];
      const paths = streamRegistryPaths(
        this.transcriptsRoot,
        parent,
        first?.streamKey ?? '0'.repeat(64),
      );
      let prior: TranscriptStreamRegistration[] = [];
      try {
        prior = parseStreamRegistry(
          await readStreamMetadata(this.transcriptsRoot, paths.registry),
          parent,
        ).entries;
      } catch (error) {
        if (!(isErrnoException(error) && error.code === 'ENOENT')) throw error;
        if (catalogued.has(parent))
          throw new ChatDeltaJournalIntegrityError(
            'Missing known stream registry',
          );
      }
      plans.push({ parent, registry: paths.registry, prior, entries });
    }
    descriptors.push(
      ...(await eachStreamMetadataFile(
        plans.flatMap(({ parent, prior }) =>
          prior
            .filter(
              (entry) =>
                !incremental ||
                changedStreams.has(transcriptTargetKey(entry.target)),
            )
            .map((entry) => ({ parent, entry })),
        ),
        async ({ parent, entry }) => {
          const entryPaths = streamRegistryPaths(
            this.transcriptsRoot,
            parent,
            entry.streamKey,
          );
          const existing = parseStreamDescriptor(
            await readStreamMetadata(
              this.transcriptsRoot,
              entryPaths.descriptor,
            ),
          );
          if (
            transcriptTargetKey(existing.target) !==
              transcriptTargetKey(entry.target) ||
            existing.streamKey !== entry.streamKey
          )
            throw new ChatDeltaJournalIntegrityError(
              'Known descriptor disagrees with registry',
            );
          const bytes = Buffer.from(
            JSON.stringify(
              changedStreams.has(transcriptTargetKey(entry.target))
                ? await childDescriptor(entry, existing)
                : await unchangedDescriptor(entry, existing, entryPaths.log),
            ),
          );
          return {
            path: entryPaths.descriptor,
            sha256: await stage(entryPaths.descriptor, bytes),
          };
        },
      )),
    );
    const registryFiles: Array<{
      parent: string;
      path: string;
      bytes: Buffer;
      entryCount: number;
    }> = [];
    for (const { parent, registry, prior, entries } of plans) {
      const identities = new Set(
        prior.map((entry) => transcriptTargetKey(entry.target)),
      );
      for (const entry of entries) {
        const identity = transcriptTargetKey(entry.target);
        if (identities.has(identity))
          throw new ChatDeltaJournalIntegrityError(
            'Duplicate stream registration at checkpoint',
          );
        identities.add(identity);
        const entryPaths = streamRegistryPaths(
          this.transcriptsRoot,
          parent,
          entry.streamKey,
        );
        await mkdir(entryPaths.streamDirectory, { recursive: true });
        const chatDirectory = dirname(entryPaths.parentDirectory);
        for (const directory of [
          entryPaths.parentDirectory,
          chatDirectory,
          dirname(chatDirectory),
          dirname(dirname(chatDirectory)),
        ])
          await fsyncDirectory(directory);
        const log = await open(entryPaths.log, 'a');
        try {
          await log.sync();
        } finally {
          await log.close();
        }
        await fsyncDirectory(entryPaths.streamDirectory);
        const descriptor = Buffer.from(
          JSON.stringify(
            await childDescriptor(
              entry,
              createEmptyStreamDescriptor(entry, indexes.live.revision),
            ),
          ),
        );
        descriptors.push({
          path: entryPaths.descriptor,
          sha256: await stage(entryPaths.descriptor, descriptor),
        });
        prior.push(entry);
      }
      if (incremental && entries.length === 0 && catalogued.has(parent))
        continue;
      registryFiles.push({
        parent,
        path: registry,
        bytes: encodeStreamRegistry(parent, indexes.live.revision, prior),
        entryCount: prior.length,
      });
    }
    const stagedRegistries = await eachStreamMetadataFile(
      registryFiles,
      ({ path, bytes }) => stage(path, bytes),
    );
    for (let position = 0; position < registryFiles.length; position += 1) {
      const { parent, path, bytes, entryCount } = registryFiles[position];
      const sha256 = stagedRegistries[position];
      if (sha256 === undefined)
        throw new ChatDeltaJournalIntegrityError('Unstaged stream registry');
      registries.push({ path, sha256 });
      parents[parent] = {
        entryCount,
        registrySha256: digest(bytes),
        registryBytes: bytes.length,
      };
    }
    const catalogBytes = Buffer.from(
      JSON.stringify({
        version: 1,
        checkpointRevision: indexes.live.revision,
        parents,
      }),
    );
    const catalogSha256 = await stage(catalogPath, catalogBytes);
    return {
      descriptors,
      registries,
      catalog: { path: catalogPath, sha256: catalogSha256 },
      removedParents: Array.from(removedParents),
    };
  }

  private async runCheckpoint(
    base: ChatStorageIndexes,
    records: readonly JournalCommit[],
    appliedThrough: number,
    lastDigest: string,
    markerOnDisk: boolean,
    previousLiveIndexTracking?: LiveIndexSegmentTracking,
  ): Promise<{
    indexes: ChatStorageIndexes;
    digest: string;
    journalBytes: number;
    liveIndexTracking?: LiveIndexSegmentTracking;
  }> {
    const fromRevision = base.live.revision;
    const targetRevision =
      records[records.length - 1]?.toRevision ?? fromRevision;
    const workDirectory = join(this.directory, DELTA_CHECKPOINT_WORK_DIRECTORY);
    await this.checkpointRegistryRecords(records);
    await this.applyTranscriptRecords(
      records,
      fromRevision,
      targetRevision,
      appliedThrough,
      markerOnDisk,
      workDirectory,
    );
    if (
      records.some(
        (record) =>
          record.v === 2 &&
          record.transcripts.some((effect) => effect.kind === 'child-settle'),
      )
    )
      await this.boundary('finalize-checkpoint');
    await this.boundary('checkpoint-transcripts-applied');
    const metadata = await replayIndexMetadataCooperative(
      base,
      records,
      assertChatStorageIndexes,
    );
    const descriptors = new Map<string, TranscriptDescriptor>();
    for (const chatId of Array.from(metadata.touched))
      descriptors.set(chatId, await this.log.descriptor(chatId));
    const indexes = withTranscriptDescriptors(
      metadata.indexes,
      descriptors,
      metadata.turnCountFromDescriptor,
    );
    assertChatStorageIndexes(indexes);

    const useOffThread =
      !this.sealing.sealed && this.options.offThreadCheckpoint !== false;
    const livePlan = await planSegmentedLiveIndex(
      indexes.live,
      previousLiveIndexTracking,
      metadata.touched,
      this.options.liveIndexSegmentation,
    );

    let liveIndexValue: unknown = indexes.live;
    let nextLiveIndexTracking: LiveIndexSegmentTracking | undefined;
    const stage = async (
      workerSession: CheckpointWorkerSession | undefined,
    ): Promise<void> => {
      if (livePlan.kind === 'segmented') {
        const writtenSegments: Array<{
          descriptor: LiveIndexSegmentDescriptor;
          tabs: readonly (typeof livePlan.newSegments)[number]['tabs'][number][];
          runtimeEntries: readonly (typeof livePlan.newSegments)[number]['runtimeEntries'][number][];
        }> = [];
        for (const planned of livePlan.newSegments) {
          if (workerSession) {
            const written = await workerSession.writeArchivedSegment(
              this.directory,
              planned,
            );
            recordChatStorageFileWrite(
              written.finalPath,
              written.descriptor.byteLength,
              true,
            );
            recordChatStorageFileSync(written.finalPath);
            recordChatStorageAtomicReplacement(written.finalPath);
            writtenSegments.push({
              descriptor: written.descriptor,
              tabs: planned.tabs,
              runtimeEntries: planned.runtimeEntries,
            });
          } else {
            const descriptor = await writeArchivedSegmentInProcess(
              this.directory,
              this.sealing,
              planned,
            );
            writtenSegments.push({
              descriptor,
              tabs: planned.tabs,
              runtimeEntries: planned.runtimeEntries,
            });
          }
        }
        if (writtenSegments.length > 0) {
          await fsyncDirectory(liveIndexSegmentsDirectory(this.directory));
          await fsyncDirectory(this.directory);
          await this.boundary('checkpoint-live-segments-written');
        }
        liveIndexValue = buildSegmentedLiveIndexObject(
          livePlan,
          writtenSegments.map((item) => item.descriptor),
        );
        nextLiveIndexTracking = livePlan.buildTracking(writtenSegments);
      }

      const values: Record<(typeof DELTA_INDEX_FILE_NAMES)[number], unknown> = {
        'live-index.json': liveIndexValue,
        'archive-index.json': indexes.archive,
        'recovery-index.json': indexes.recovery,
      };
      for (const name of DELTA_INDEX_FILE_NAMES) {
        const stagedPath = join(
          this.directory,
          `${name}${DELTA_CHECKPOINT_STAGED_SUFFIX}`,
        );
        if (workerSession) {
          const staged = await workerSession.writeStagedIndex(
            stagedPath,
            values[name],
          );
          recordChatStorageFileWrite(staged.path, staged.bytesWritten, true);
          recordChatStorageFileSync(staged.path);
        } else {
          await writeChatScopeRecordValues(
            chatIndexRecord(this.sealing, name),
            stagedPath,
            [values[name]],
            { pretty: false },
          );
        }
        recordChatStorageIndexSerializations(1);
      }
    };
    const worthAThread =
      livePlan.kind === 'segmented'
        ? livePlan.newSegments.length > 0 || indexes.live.tabs.length > 64
        : indexes.live.tabs.length > 64;
    let session: CheckpointWorkerSession | undefined;
    try {
      if (useOffThread && worthAThread) {
        try {
          session = openCheckpointWorkerSession();
        } catch {
          session = undefined;
        }
      }
      await stage(session);
    } catch (error) {
      rethrowConfinementError(error);
      if (!session) throw error;
      await session.close();
      session = undefined;
      await stage(undefined);
    } finally {
      await session?.close();
    }
    const streamMetadata =
      this.journalVersion === 2
        ? await this.stageCheckpointStreamMetadata(records, indexes)
        : undefined;
    await this.boundary('checkpoint-metadata-staged');
    await fsyncDirectory(this.directory);
    await this.writeMarker({
      v: this.journalVersion,
      phase: 'publishing',
      fromRevision,
      targetRevision,
      appliedThrough: targetRevision,
      ...(streamMetadata ? { metadata: streamMetadata } : {}),
    });
    await this.boundary('checkpoint-publishing-marked');
    const rotated = await this.finishPublication(
      targetRevision,
      lastDigest,
      false,
      streamMetadata,
      referencedSegmentIds(nextLiveIndexTracking),
      () => this.restoreRecoveredCreatedFences(records, indexes),
    );
    recordChatStorageDeltaJournalCheckpoint();
    await rm(workDirectory, { recursive: true, force: true });
    return {
      indexes,
      ...rotated,
      ...(nextLiveIndexTracking
        ? { liveIndexTracking: nextLiveIndexTracking }
        : {}),
    };
  }

  private restoreCreatedChatFences(
    record: JournalCommit,
    created?: CreatedArtifacts,
  ): void {
    const deleted = new Set<string>();
    for (const effect of primaryEffects(record)) {
      if (effect.kind === 'delete') {
        deleted.add(effect.chatId);
        continue;
      }
      if (effect.kind !== 'patch' && effect.create)
        this.log.childDeleteFence.restoreIfDeleted(effect.chatId);
    }
    created?.applyPublishedFenceRestores(deleted);
  }

  private restoreRecoveredCreatedFences(
    records: readonly JournalCommit[],
    indexes: ChatStorageIndexes,
  ): void {
    if (records.length === 0) return;
    const present = chatIds(indexes);
    for (const record of records)
      for (const effect of primaryEffects(record))
        if (
          effect.kind !== 'delete' &&
          effect.kind !== 'patch' &&
          effect.create &&
          present.has(effect.chatId)
        )
          this.log.childDeleteFence.restoreIfDeleted(effect.chatId);
  }

  private async checkpointRegistryRecords(
    records: readonly JournalCommit[],
  ): Promise<void> {
    const identities = new Map<string, RegistryIdentity>();
    for (const record of records) {
      if (record.v !== 2) continue;
      for (const effect of record.registryEffects ?? []) {
        const identity = registryEffectIdentity(effect);
        identities.set(registryIdentityKey(identity), identity);
      }
    }
    const chats = new Map<string, RegistryIdentity[]>();
    for (const identity of Array.from(identities.values()))
      chats.set(identity.chatId, [
        ...(chats.get(identity.chatId) ?? []),
        identity,
      ]);
    const settled = await Promise.allSettled(
      Array.from(chats.values(), async (chat) => {
        const highWaters: DelegationRegistryCheckpoint[] = [];
        for (const identity of chat)
          highWaters.push(await this.registry.highWater(identity));
        await this.registry.checkpointChat(highWaters);
      }),
    );
    for (const result of settled)
      if (result.status === 'rejected') throw result.reason;
  }

  private async publishStagedStreamItem(item: {
    path: string;
    sha256: string;
  }): Promise<void> {
    if (
      item.path === this.transcriptsRoot ||
      !isPathInside(this.transcriptsRoot, item.path) ||
      !/^[a-f0-9]{64}$/.test(item.sha256)
    )
      throw new ChatDeltaJournalIntegrityError(
        'Invalid checkpoint metadata path or digest',
      );
    const staged = `${item.path}.checkpoint`;
    let bytes: Buffer;
    try {
      bytes = await readFile(staged);
    } catch (error) {
      if (!(isErrnoException(error) && error.code === 'ENOENT')) throw error;
      bytes = await readFile(item.path);
    }
    if (createHash('sha256').update(bytes).digest('hex') !== item.sha256)
      throw new ChatDeltaJournalIntegrityError(
        'Staged stream metadata digest mismatch',
      );
    if (await exists(staged)) {
      await rename(staged, item.path);
      await fsyncDirectory(dirname(item.path));
    }
  }

  private async restampStreamMetadata(
    indexes: ChatStorageIndexes,
  ): Promise<void> {
    const metadata = await this.stageCheckpointStreamMetadata([], indexes);
    for (const parent of metadata.removedParents) {
      assertTranscriptIdentity(parent);
      await rm(join(this.transcriptsRoot, 'delegations', parent), {
        recursive: true,
        force: true,
      });
      this.registry.forgetChat(parent);
    }
    const publish = (item: { path: string; sha256: string }): Promise<void> =>
      this.publishStagedStreamItem(item);
    await eachStreamMetadataFile(metadata.descriptors, publish);
    await eachStreamMetadataFile(metadata.registries, publish);
    if (metadata.catalog) await publish(metadata.catalog);
  }

  private async finishPublication(
    targetRevision: number,
    lastDigest: string,
    alreadyRotated: boolean,
    metadata?: DeltaCheckpointMarker['metadata'],
    retainedLiveSegmentIds: ReadonlySet<string> = new Set(),
    onIndexesPublished?: () => void,
  ): Promise<{ digest: string; journalBytes: number }> {
    const publish = (item: { path: string; sha256: string }): Promise<void> =>
      this.publishStagedStreamItem(item);
    if (metadata) {
      await eachStreamMetadataFile(metadata.descriptors, publish);
      await this.boundary('checkpoint-descriptors-published');
      await eachStreamMetadataFile(metadata.registries, publish);
      await this.boundary('checkpoint-registries-published');
      if (metadata.catalog) await publish(metadata.catalog);
      await this.boundary('checkpoint-catalog-published');
    }
    for (const name of DELTA_INDEX_FILE_NAMES) {
      const staged = join(
        this.directory,
        `${name}${DELTA_CHECKPOINT_STAGED_SUFFIX}`,
      );
      try {
        await rename(staged, join(this.directory, name));
      } catch (error) {
        if (isErrnoException(error) && error.code === 'ENOENT') continue;
        throw error;
      }
      recordChatStorageAtomicReplacement(join(this.directory, name));
    }
    await fsyncDirectory(this.directory);
    onIndexesPublished?.();
    await this.boundary('checkpoint-indexes-published');
    const rotated = alreadyRotated
      ? undefined
      : await writeJournalSegment(
          this.directory,
          this.scopeId,
          targetRevision,
          lastDigest,
          false,
          this.journalVersion,
        );
    await this.boundary('checkpoint-journal-rotated');
    if (metadata) {
      for (const parent of metadata.removedParents)
        assertTranscriptIdentity(parent);
      for (const parent of metadata.removedParents) {
        await rm(join(this.transcriptsRoot, 'delegations', parent), {
          recursive: true,
          force: true,
        });
        this.registry.forgetChat(parent);
      }
      await this.boundary('checkpoint-removed-parents');
    }
    await rm(join(this.directory, DELTA_CHECKPOINT_MARKER_NAME), {
      force: true,
    });
    await fsyncDirectory(this.directory);
    await this.boundary('marker-removed');
    await pruneUnreferencedLiveIndexSegments(
      this.directory,
      retainedLiveSegmentIds,
    );
    if (rotated) return { digest: rotated.digest, journalBytes: rotated.bytes };
    const journal = await readDeltaJournal(
      this.directory,
      this.scopeId,
      this.manifest,
    );
    return { digest: journal.lastDigest, journalBytes: journal.validEnd };
  }

  private async resumeCheckpoint(
    journal: DeltaJournalContents,
    checkpoint: DeltaCheckpointState,
    marker: DeltaCheckpointMarker,
  ): Promise<void> {
    if (marker.targetRevision !== journal.lastRevision)
      throw new ChatDeltaJournalIntegrityError(
        'Interrupted checkpoint does not cover the whole journal',
      );
    if (marker.phase === 'publishing') {
      const rotated =
        journal.segment.baseRevision === marker.targetRevision &&
        journal.records.length === 0;
      const publishingRecords = rotated
        ? []
        : recordsAfter(journal, marker.fromRevision);
      await this.finishPublication(
        marker.targetRevision,
        journal.lastDigest,
        rotated,
        marker.metadata,
        referencedSegmentIds(checkpoint.liveIndexTracking),
        () =>
          this.restoreRecoveredCreatedFences(
            publishingRecords,
            checkpoint.indexes,
          ),
      );
      await rm(join(this.directory, DELTA_CHECKPOINT_WORK_DIRECTORY), {
        recursive: true,
        force: true,
      });
      return;
    }
    const records = await this.withoutQuarantinedEchoes(
      recordsAfter(journal, checkpoint.revision),
    );
    await verifyRecordArtifacts(
      this.transcriptsRoot,
      recordsAfter(journal, checkpoint.transcriptProgress),
    );
    await this.runCheckpoint(
      checkpoint.indexes,
      records,
      checkpoint.transcriptProgress,
      journal.lastDigest,
      true,
      checkpoint.liveIndexTracking,
    );
  }
}

function isPromotableManifest(
  value: unknown,
  scopeId: string,
): value is {
  version: 2;
  scopeId: string;
  sourceDigest: string;
  cleanupComplete: true;
} {
  return (
    isRecord(value) &&
    value.version === 2 &&
    value.scopeId === scopeId &&
    typeof value.sourceDigest === 'string' &&
    /^[a-f0-9]{64}$/.test(value.sourceDigest) &&
    value.cleanupComplete === true
  );
}

async function clearCheckpointLeftovers(directory: string): Promise<void> {
  await rm(join(directory, DELTA_CHECKPOINT_MARKER_NAME), { force: true });
  await rm(join(directory, DELTA_CHECKPOINT_WORK_DIRECTORY), {
    recursive: true,
    force: true,
  });
  for (const name of DELTA_INDEX_FILE_NAMES)
    await rm(join(directory, `${name}${DELTA_CHECKPOINT_STAGED_SUFFIX}`), {
      force: true,
    });
  await removeLiveIndexSegmentTemporaries(directory);
  await fsyncDirectory(directory);
}

function metadataJournalClear(store: ChatStorageV2): Promise<boolean> {
  return isChatScopeRecordEmpty(
    chatIndexRecord(store.sealing, 'metadata-journal.jsonl'),
    join(store.directory, 'metadata-journal.jsonl'),
  );
}

export async function promoteToDeltaJournal(
  store: ChatStorageV2,
  options: ChatScopeWriterAdmission = {},
): Promise<void> {
  await admitChatScopeWriter(store, options);
  const { scopeId } = store.descriptor();
  const manifest: unknown = JSON.parse(
    await readChatScopeRecordText(
      chatManifestRecord(store.sealing),
      store.manifestPath,
    ),
  );
  assertNoNewerChatStorageManifest(manifest, scopeId, store.maxManifestVersion);
  if (
    isRecord(manifest) &&
    manifest.version === 4 &&
    store.maxManifestVersion === 4
  ) {
    if (journalFileFor(manifest)) return;
    const checkpointed = parseChatStorageManifest(manifest);
    if (checkpointed.version !== 4) throw new Error('Expected format 4');
    if (!(await metadataJournalClear(store)))
      throw new Error('Flush the version 2 journal before promotion');
    const indexes = await store.indexes();
    await clearCheckpointLeftovers(store.directory);
    await writeJournalSegment(
      store.directory,
      scopeId,
      indexes.live.revision,
      DELTA_JOURNAL_V2_GENESIS_DIGEST,
      true,
      2,
    );
    await writeAtomicJson(
      chatManifestRecord(store.sealing),
      store.manifestPath,
      {
        ...checkpointed,
        migrationId: randomUUID(),
        sourceRevision: indexes.live.revision,
        journal: DELTA_JOURNAL_V2_FORMAT,
      },
    );
    return;
  }
  if (!isPromotableManifest(manifest, scopeId))
    throw new Error('Only a cleaned-up version 2 scope can be promoted');
  if (!(await metadataJournalClear(store)))
    throw new Error('Flush the version 2 journal before promotion');
  const indexes = await store.indexes();
  await clearCheckpointLeftovers(store.directory);
  await writeJournalSegment(
    store.directory,
    scopeId,
    indexes.live.revision,
    DELTA_JOURNAL_GENESIS_DIGEST,
  );
  const promoted: DeltaJournalStorageManifest = {
    version: DELTA_JOURNAL_MANIFEST_VERSION,
    scopeId,
    migrationId: randomUUID(),
    sourceRevision: indexes.live.revision,
    sourceDigest: manifest.sourceDigest,
    cleanupComplete: true,
    journal: DELTA_JOURNAL_FORMAT,
    demotesTo: manifest,
  };
  await writeAtomicJson(
    chatManifestRecord(store.sealing),
    store.manifestPath,
    promoted,
  );
}

export async function promoteToFormat4Journal(
  store: ChatStorageV2,
  options: DeltaJournalDemotionOptions = {},
): Promise<ChatDeltaJournalWriter> {
  if (store.maxManifestVersion !== 4)
    throw new Error('Format 4 promotion requires a ceiling-4 store');
  const scopeId = store.descriptor().scopeId;
  const raw: unknown = JSON.parse(
    await readChatScopeRecordText(
      chatManifestRecord(store.sealing),
      store.manifestPath,
    ),
  );
  assertNoNewerChatStorageManifest(raw, scopeId, 4);
  if (isRecord(raw) && raw.version === 4) {
    const current = parseChatStorageManifest(raw);
    if (current.version !== 4 || !current.journal)
      throw new Error('Format 4 scope is not journaled');
    return ChatDeltaJournalWriter.open(store, options);
  }
  if (!isDeltaJournalStorageManifest(raw) || raw.scopeId !== scopeId)
    throw new Error('Only a settled format 3 scope can be promoted');
  const { writer: provided, ...writerOptions } = options;
  const writer =
    provided ?? (await ChatDeltaJournalWriter.open(store, writerOptions));
  await writer.checkpoint();
  const revision = writer.revision;
  manifestGenerations.set(
    store.directory,
    manifestGeneration(store.directory) + 1,
  );
  const v1 = await readDeltaJournal(store.directory, scopeId, raw);
  if (v1.records.length || v1.tornTail || v1.segment.baseRevision !== revision)
    throw new Error('Format 3 promotion requires a verified empty journal');
  const catalog = streamCatalogPath(join(store.directory, 'transcripts'));
  await mkdir(dirname(catalog), { recursive: true });
  await fsyncDirectory(join(store.directory, 'transcripts'));
  await writeAtomicJson(
    chatDelegationFileRecord(store.sealing, 'delegations/stream-catalog.json'),
    catalog,
    {
      version: 1,
      checkpointRevision: revision,
      parents: {},
    },
    options.onBoundary,
    {
      written: 'catalog-temp-written',
      synced: 'catalog-temp-synced',
    },
  );
  await writeJournalSegment(
    store.directory,
    scopeId,
    revision,
    DELTA_JOURNAL_V2_GENESIS_DIGEST,
    true,
    2,
    options.onBoundary,
  );
  const next: Format4StorageManifest = {
    version: 4,
    scopeId,
    migrationId: randomUUID(),
    sourceRevision: revision,
    sourceDigest: raw.sourceDigest,
    cleanupComplete: true,
    journal: DELTA_JOURNAL_V2_FORMAT,
  };
  await writeAtomicJson(
    chatManifestRecord(store.sealing),
    store.manifestPath,
    next,
    options.onBoundary,
  );
  try {
    await rm(join(store.directory, DELTA_JOURNAL_FILE_NAME), { force: true });
    await fsyncDirectory(store.directory);
  } catch (error) {
    if (error instanceof ChatScopePathEscapeError) throw error;
  }
  const opened = await ChatDeltaJournalWriter.open(store, writerOptions);
  await options.onBoundary?.('writer-reopened');
  return opened;
}

export async function transitionFormat4ToCheckpointed(
  store: ChatStorageV2,
  options: DeltaJournalDemotionOptions = {},
): Promise<boolean> {
  if (store.maxManifestVersion !== 4)
    throw new Error('Format 4 transition requires a ceiling-4 store');
  const raw: unknown = JSON.parse(
    await readChatScopeRecordText(
      chatManifestRecord(store.sealing),
      store.manifestPath,
    ),
  );
  assertNoNewerChatStorageManifest(raw, store.descriptor().scopeId, 4);
  const manifest = parseChatStorageManifest(raw);
  if (manifest.version !== 4 || !manifest.journal) return false;
  const { writer: provided, ...writerOptions } = options;
  const writer =
    provided ?? (await ChatDeltaJournalWriter.open(store, writerOptions));
  await writer.checkpoint();
  const revision = writer.revision;
  manifestGenerations.set(
    store.directory,
    manifestGeneration(store.directory) + 1,
  );
  const journal = await readDeltaJournal(
    store.directory,
    manifest.scopeId,
    manifest,
  );
  if (
    journal.records.length ||
    journal.tornTail ||
    journal.segment.baseRevision !== revision
  )
    throw new Error('Format 4 transition requires a verified empty journal');
  const { journal: ignored, ...checkpointed } = manifest;
  void ignored;
  await writeAtomicJson(
    chatManifestRecord(store.sealing),
    store.manifestPath,
    checkpointed,
    options.onBoundary,
  );
  try {
    await rm(join(store.directory, DELTA_JOURNAL_V2_FILE_NAME), {
      force: true,
    });
    await fsyncDirectory(store.directory);
  } catch (error) {
    if (error instanceof ChatScopePathEscapeError) throw error;
  }
  return true;
}

function demotedManifest(manifest: DeltaJournalStorageManifest): unknown {
  if (isPromotableManifest(manifest.demotesTo, manifest.scopeId))
    return manifest.demotesTo;
  return {
    version: 2,
    scopeId: manifest.scopeId,
    migrationId: manifest.migrationId,
    sourceRevision: manifest.sourceRevision,
    sourceDigest: manifest.sourceDigest,
    cleanupComplete: true,
  };
}

export type StrayDeltaJournalOutcome = 'absent' | 'removed' | 'retained';

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return false;
    throw error;
  }
}

export async function removeStrayDeltaJournal(
  store: ChatStorageV2,
  options: ChatScopeWriterAdmission = {},
): Promise<StrayDeltaJournalOutcome> {
  const { scopeId } = store.descriptor();
  let manifest: unknown;
  try {
    manifest = JSON.parse(
      await readChatScopeRecordText(
        chatManifestRecord(store.sealing),
        store.manifestPath,
      ),
    );
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return 'absent';
    throw error;
  }
  assertNoNewerChatStorageManifest(manifest, scopeId, store.maxManifestVersion);
  if (
    !isRecord(manifest) ||
    (manifest.version !== 2 && manifest.version !== 3 && manifest.version !== 4)
  )
    return 'absent';
  await admitChatScopeWriter(store, options);
  const selected = journalFileFor(manifest);
  const candidates = [
    DELTA_JOURNAL_FILE_NAME,
    DELTA_JOURNAL_V2_FILE_NAME,
  ].filter((name) => name !== selected);
  const leftovers = selected
    ? []
    : [
        join(store.directory, DELTA_CHECKPOINT_MARKER_NAME),
        join(store.directory, DELTA_CHECKPOINT_WORK_DIRECTORY),
        ...DELTA_INDEX_FILE_NAMES.map((name) =>
          join(store.directory, `${name}${DELTA_CHECKPOINT_STAGED_SUFFIX}`),
        ),
      ];
  let present = await removeJournalTemporaries(store.directory);
  for (const name of candidates)
    if (await exists(join(store.directory, name))) present = true;
  for (const path of leftovers) if (await exists(path)) present = true;
  if (!present) return 'absent';
  for (const name of candidates) {
    const journalPath = join(store.directory, name);
    if (!(await exists(journalPath))) continue;
    let empty = false;
    try {
      const journal = await readDeltaJournal(
        store.directory,
        scopeId,
        name === DELTA_JOURNAL_FILE_NAME
          ? {
              version: 3,
              scopeId,
              migrationId: 'stray',
              sourceRevision: 0,
              sourceDigest: '0'.repeat(64),
              cleanupComplete: true,
              journal: DELTA_JOURNAL_FORMAT,
            }
          : {
              version: 4,
              scopeId,
              migrationId: 'stray',
              sourceRevision: 0,
              sourceDigest: '0'.repeat(64),
              cleanupComplete: true,
              journal: DELTA_JOURNAL_V2_FORMAT,
            },
      );
      empty = journal.records.length === 0 && !journal.tornTail;
    } catch (error) {
      rethrowConfinementError(error);
      empty = false;
    }
    if (!empty) return 'retained';
    await rm(journalPath, { force: true });
  }
  for (const path of leftovers)
    await rm(path, { recursive: true, force: true });
  await fsyncDirectory(store.directory);
  return 'removed';
}

export interface DeltaJournalDemotionOptions extends ChatDeltaJournalWriterOptions {
  writer?: ChatDeltaJournalWriter;
}

export async function demoteFromDeltaJournal(
  store: ChatStorageV2,
  options: DeltaJournalDemotionOptions = {},
): Promise<boolean> {
  const { scopeId } = store.descriptor();
  const manifest: unknown = JSON.parse(
    await readChatScopeRecordText(
      chatManifestRecord(store.sealing),
      store.manifestPath,
    ),
  );
  assertNoNewerChatStorageManifest(manifest, scopeId, store.maxManifestVersion);
  if (
    isRecord(manifest) &&
    manifest.version === 4 &&
    store.maxManifestVersion === 4
  )
    return transitionFormat4ToCheckpointed(store, options);
  if (
    !isDeltaJournalStorageManifest(manifest) ||
    manifest.scopeId !== scopeId
  ) {
    await removeStrayDeltaJournal(store, admissionOf(options));
    return false;
  }
  const { writer: provided, ...writerOptions } = options;
  const writer =
    provided ?? (await ChatDeltaJournalWriter.open(store, writerOptions));
  await writer.checkpoint();
  if (writer.pendingRecordCount !== 0)
    throw new Error('Delta journal demotion requires an empty journal');
  manifestGenerations.set(
    store.directory,
    manifestGeneration(store.directory) + 1,
  );
  const materializedIndexes = await readCheckpointState(
    store.directory,
    scopeId,
    assertChatStorageIndexes,
  );
  if (materializedIndexes.liveIndexTracking) {
    await writeAtomicJson(
      chatIndexRecord(store.sealing, 'live-index.json'),
      join(store.directory, 'live-index.json'),
      materializedIndexes.indexes.live,
    );
    await pruneUnreferencedLiveIndexSegments(store.directory, new Set());
  }
  await writeAtomicJson(
    chatManifestRecord(store.sealing),
    store.manifestPath,
    demotedManifest(manifest),
  );
  try {
    await removeStrayDeltaJournal(store, admissionOf(options));
  } catch (error) {
    if (error instanceof ChatScopePathEscapeError) throw error;
  }
  return true;
}
