import { createHash, randomUUID } from 'node:crypto';
import { finalizeAdhocCopy } from './adhoc-copy-baseline';
import {
  admitChatStorageWriter,
  type ChatStorageWriterAdmission,
} from './chat-delta-journal/writer-lock';
import {
  copyFile,
  link,
  mkdir as makeScratch,
  mkdtemp,
  rm as removeScratch,
  stat as statScratch,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import type { PersistedToolOutputReference } from '@canopy/agent-transcript/types';
import type { TranscriptStreamRegistration } from '@canopy/protocol/canopy-core';
import {
  storedArtifactDirectories,
  storedArtifactRefsOf,
} from './chat-artifact-references';
import {
  checkActiveSidecarMessageRecordBudget,
  decodeActiveRowAnchors,
  encodeActiveRowAnchors,
  type ActiveRowAnchor,
  type ActiveSidecarMessageRecord,
} from './chat-transcript-live-positions';
import {
  type ChatStorageV2,
  type ChatLiveIndex,
  type ChatArchiveIndex,
  type ChatRecoveryIndex,
  assertChatStorageIndexes,
} from './chat-storage-v2';
import {
  ChatTranscriptIntegrityError,
  ChatTranscriptLog,
  TranscriptStreamStore,
  readCompleteTranscriptMessages,
  readCompleteTranscriptRows,
  prepareRowsWithActiveTail,
  sealTranscriptLines,
  transcriptFieldPolicy,
  type TranscriptFieldMode,
  type TranscriptDescriptor,
} from './chat-transcript-log';
import {
  CreatedArtifacts,
  assertTranscriptIdentity,
} from './chat-transcript-artifacts';
import {
  recordChatStorageAtomicReplacement,
  recordChatStorageCommit,
  recordChatStorageIndexParses,
  recordChatStorageIndexSerializations,
  recordChatStoragePayloadPass,
} from '../chat-storage-activity';
import { iterateAsync, writeJsonValuesCooperatively } from './cooperative-json';
import { fsyncDirectory } from './directory-sync';
import {
  assertPathConfined,
  lstat,
  mkdir,
  readdir,
  rename,
  rm,
  stat,
} from './confined-fs';
import { ChatScopePathEscapeError } from '../host/workspace/chat-scope-paths';
import { isErrnoException, isRecord } from '../../type-guards';
import {
  chatIndexRecord,
  chatStagedTranscriptRowCodec,
  isChatScopeRecordEmpty,
  readChatScopeRecordText,
  writeChatScopeRecordValues,
  type ChatScopeRecord,
  type ChatScopeSealing,
  type ChatTranscriptRowCodec,
} from './chat-scope-file-codec';
import {
  loadStreamCatalog,
  loadStreamRegistry,
  parseStreamDescriptor,
  readStreamMetadata,
  streamDescriptorAnswerReferences,
  streamRegistryPaths,
} from './chat-delta-journal/stream-registry';
import {
  scanDelegationRegistryAnswerReferences,
  registrySnapshotDigest,
} from './chat-delta-journal/delegation-registry-store';
import { delegationTranscriptPaths } from './transcript-stream-paths';

export interface ChildArtifactSnapshot {
  publication: string;
  identity: string;
  streams: readonly {
    target: TranscriptStreamRegistration['target'];
    streamKey: string;
    committedByteLength: number;
  }[];
  identityInputs: readonly {
    streamKey: string;
    streamRevision: number;
    committedSha256: string;
    committedByteLength: number;
  }[];
}

export interface ChatStorageIndexes {
  live: ChatLiveIndex;
  archive: ChatArchiveIndex;
  recovery: ChatRecoveryIndex;
}
export interface ChatTranscriptWrite {
  chatId: string;
  kind: 'append' | 'active' | 'active-replace' | 'replace' | 'delete';
  messages?:
    | Iterable<PersistedChatMessage>
    | AsyncIterable<PersistedChatMessage>;
  activeTailCount?: number;
  anchors?: [string, ActiveRowAnchor][];
}
interface PreparedWrite {
  chatId: string;
  kind: ChatTranscriptWrite['kind'];
  create: boolean;
  count: number;
  sha256: string;
  activeTailCount?: number;
  appendCommittedCount?: number;
  anchors?: [string, ActiveRowAnchor][];
}
interface PendingCommit {
  v: 2;
  transactionId: string;
  expectedRevision: number;
  indexes: ChatStorageIndexes;
  writes: PreparedWrite[];
}
type Checkpoint = 'prepared' | 'journal' | 'transcripts' | 'indexes';
const tails = new Map<string, Promise<unknown>>();

function decodeAnchors(value: unknown): Map<string, ActiveRowAnchor> {
  const result = decodeActiveRowAnchors(value);
  if (result.status === 'invalid')
    throw new Error(`Invalid active row anchors: ${result.reason}`);
  return result.anchors;
}

const RETAINED_PAYLOAD_BYTES = 8 * 1024 * 1024;

type ValidatedPayloads = ReadonlyMap<number, readonly PersistedChatMessage[]>;
type UncommittedIdsByWrite = ReadonlyMap<number, readonly string[]>;

export interface ChatStorageTransactionsOptions extends ChatStorageWriterAdmission {
  retainedPayloadBytes?: number;
  readOnly?: boolean;
}

export class ChatStorageUnsettledError extends Error {
  public constructor() {
    super('Chat storage has changes its writer has not applied yet');
    this.name = 'ChatStorageUnsettledError';
  }
}

function indexedTab(
  indexes: ChatStorageIndexes,
  chatId: string,
): ChatLiveIndex['tabs'][number] | undefined {
  return (
    indexes.live.tabs.find((tab) => tab.id === chatId) ??
    indexes.archive.archived.find((entry) => entry.tab.id === chatId)?.tab
  );
}

export function withTranscriptDescriptor(
  indexes: ChatStorageIndexes,
  chatId: string,
  descriptor: TranscriptDescriptor,
  creating = false,
): ChatStorageIndexes {
  const liveIndex = indexes.live.tabs.findIndex((tab) => tab.id === chatId);
  if (liveIndex !== -1) {
    const tabs = indexes.live.tabs.slice();
    tabs[liveIndex] = { ...tabs[liveIndex], transcript: descriptor };
    if (creating) finalizeAdhocCopy(tabs[liveIndex]);
    return { ...indexes, live: { ...indexes.live, tabs } };
  }
  const archiveIndex = indexes.archive.archived.findIndex(
    (entry) => entry.tab.id === chatId,
  );
  if (archiveIndex === -1)
    throw new Error('Transcript effect targets an unknown indexed chat');
  const archived = indexes.archive.archived.slice();
  const entry = archived[archiveIndex];
  archived[archiveIndex] = {
    ...entry,
    tab: { ...entry.tab, transcript: descriptor },
    ...(descriptor.userMessageCount !== undefined
      ? { turnCount: descriptor.userMessageCount }
      : {}),
  };
  return { ...indexes, archive: { ...indexes.archive, archived } };
}

async function atomicValues(
  record: ChatScopeRecord,
  path: string,
  values: readonly unknown[],
  jsonl = false,
  onPublished?: () => void,
  preparePublish?: () => Promise<void>,
  beforePublish?: () => void,
  syncParent = true,
): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    await writeChatScopeRecordValues(record, temporary, values, {
      pretty: false,
      separator: jsonl ? '\n' : '',
      trailingSeparator: jsonl,
    });
    await preparePublish?.();
    beforePublish?.();
    await rename(temporary, path);
    renamed = true;
    recordChatStorageAtomicReplacement(path);
    onPublished?.();
    if (syncParent) await fsyncDirectory(dirname(path));
  } finally {
    if (!renamed) await rm(temporary, { force: true });
  }
}

async function atomicIndex(
  scope: ChatScopeSealing,
  path: string,
  value: unknown,
): Promise<void> {
  await atomicValues(
    chatIndexRecord(scope, basename(path)),
    path,
    [value],
    false,
    undefined,
    undefined,
    undefined,
    false,
  );
  recordChatStorageIndexSerializations(1);
}

function assertIndexes(
  indexes: unknown,
): asserts indexes is ChatStorageIndexes {
  assertChatStorageIndexes(indexes, {
    allowPendingTranscriptDescriptors: true,
  });
  if (indexes.live.revision < 0)
    throw new Error('Invalid v2 transaction indexes');
  const activeTabId = indexes.live.activeTabId;
  if (activeTabId && !indexes.live.tabs.some((tab) => tab.id === activeTabId))
    throw new Error('Active tab is absent from the v2 index');
}

function isPreparedWrite(value: unknown): value is PreparedWrite {
  return (
    isRecord(value) &&
    typeof value.chatId === 'string' &&
    ['append', 'active', 'active-replace', 'replace', 'delete'].includes(
      typeof value.kind === 'string' ? value.kind : '',
    ) &&
    typeof value.create === 'boolean' &&
    Number.isSafeInteger(value.count) &&
    typeof value.sha256 === 'string' &&
    (value.activeTailCount === undefined ||
      Number.isSafeInteger(value.activeTailCount)) &&
    (value.appendCommittedCount === undefined ||
      Number.isSafeInteger(value.appendCommittedCount)) &&
    (!Object.prototype.hasOwnProperty.call(value, 'anchors') ||
      Array.isArray(value.anchors))
  );
}

function appendActiveTailCount(write: PreparedWrite): number {
  if (write.appendCommittedCount !== undefined)
    return write.count - write.appendCommittedCount;
  return write.kind === 'append' ? (write.activeTailCount ?? 0) : 0;
}

function isSemanticAppend(write: PreparedWrite): boolean {
  return write.kind === 'append' || write.appendCommittedCount !== undefined;
}

function normalizeAppendActiveTails(pending: PendingCommit): PendingCommit {
  const writes: PreparedWrite[] = pending.writes.map((write) => {
    if (write.kind !== 'append' || write.activeTailCount === undefined)
      return write;
    const { activeTailCount: _activeTailCount, ...withoutActiveTailCount } =
      write;
    void _activeTailCount;
    return {
      ...withoutActiveTailCount,
      kind: 'active-replace',
      appendCommittedCount: write.count - write.activeTailCount,
    };
  });
  return writes.some((write, index) => write !== pending.writes[index])
    ? { ...pending, writes }
    : pending;
}

export class ChatStorageTransactions {
  public readonly transcripts: ChatTranscriptLog;
  private readonly journalPath: string;
  private readonly sealing: ChatScopeSealing;
  private readonly journalRecord: ChatScopeRecord;
  private readonly retainedPayloadBytes: number;
  private readonly admission: ChatStorageWriterAdmission;
  private readonly readOnly: boolean;
  private deltaJournalClear?: () => boolean;
  public async childArtifactSnapshot(
    chatId: string,
    previous?: ChildArtifactSnapshot,
  ): Promise<ChildArtifactSnapshot> {
    if ((await this.store.format()) !== 'v4')
      return {
        publication: 'no-child-streams',
        identity: 'no-child-streams',
        streams: [],
        identityInputs: [],
      };
    const root = join(this.store.directory, 'transcripts');
    const catalog = await loadStreamCatalog(root);
    const parent = catalog.parents[chatId];
    const registryDigest = await registrySnapshotDigest(root, chatId);
    const publication = JSON.stringify([
      catalog.checkpointRevision,
      parent?.registrySha256 ?? null,
      registryDigest,
    ]);
    if (previous?.publication === publication) return previous;
    if (!parent) {
      return {
        publication,
        identity: `${catalog.checkpointRevision}:no-parent:${registryDigest}`,
        streams: [],
        identityInputs: [
          {
            streamKey: 'delegation-result-registry',
            streamRevision: 0,
            committedSha256: registryDigest,
            committedByteLength: 0,
          },
        ],
      };
    }
    const registry = await loadStreamRegistry(root, chatId, { readOnly: true });
    const identities = [String(catalog.checkpointRevision), registry.sha256];
    const streams: Array<ChildArtifactSnapshot['streams'][number]> = [];
    const identityInputs: Array<{
      streamKey: string;
      streamRevision: number;
      committedSha256: string;
      committedByteLength: number;
    }> = [];
    for (const entry of registry.entries) {
      const paths = streamRegistryPaths(root, chatId, entry.streamKey);
      const descriptor = parseStreamDescriptor(
        await readStreamMetadata(root, paths.descriptor),
      );
      identityInputs.push({
        streamKey: entry.streamKey,
        streamRevision: descriptor.streamRevision,
        committedSha256: descriptor.committedSha256,
        committedByteLength: descriptor.committedByteLength,
      });
      identities.push(
        JSON.stringify([
          descriptor.streamKey,
          descriptor.streamRevision,
          descriptor.committedSha256,
          descriptor.committedByteLength,
        ]),
      );
      streams.push({
        target: entry.target,
        streamKey: entry.streamKey,
        committedByteLength: descriptor.committedByteLength,
      });
    }
    identities.push(registryDigest);
    identityInputs.push({
      streamKey: 'delegation-result-registry',
      streamRevision: 0,
      committedSha256: registryDigest,
      committedByteLength: 0,
    });
    return {
      publication,
      identity: createHash('sha256')
        .update(identities.join('\n'))
        .digest('hex'),
      streams,
      identityInputs,
    };
  }

  public async *registryAnswerReferences(
    chatId: string,
  ): AsyncGenerator<PersistedToolOutputReference | null> {
    if ((await this.store.format()) !== 'v4') return;
    yield* scanDelegationRegistryAnswerReferences(
      join(this.store.directory, 'transcripts'),
      chatId,
    );
    const root = join(this.store.directory, 'transcripts');
    const catalog = await loadStreamCatalog(root);
    if (!catalog.parents[chatId]) return;
    const registry = await loadStreamRegistry(root, chatId, {
      readOnly: true,
    });
    for (const entry of registry.entries) {
      const paths = streamRegistryPaths(root, chatId, entry.streamKey);
      const descriptor = parseStreamDescriptor(
        await readStreamMetadata(root, paths.descriptor),
      );
      const references = Array.from(
        streamDescriptorAnswerReferences(descriptor),
      );
      if (references.length === 0) yield null;
      else for (const reference of references) yield reference;
    }
  }

  public childArtifactStore(
    target: TranscriptStreamRegistration['target'],
  ): TranscriptStreamStore {
    return new TranscriptStreamStore(
      delegationTranscriptPaths(
        join(this.store.directory, 'transcripts'),
        target,
      ),
      this.transcripts.artifacts,
      undefined,
      { readOnly: true, childMode: true, sealing: this.sealing },
    );
  }
  public constructor(
    private readonly store: ChatStorageV2,
    private readonly checkpoint: (
      point: Checkpoint,
    ) => Promise<void> = (): Promise<void> => Promise.resolve(),
    options: ChatStorageTransactionsOptions = {},
  ) {
    this.readOnly = options.readOnly === true;
    this.transcripts = new ChatTranscriptLog(
      join(store.directory, 'transcripts'),
      undefined,
      { sealing: store.sealing, readOnly: this.readOnly },
    );
    this.journalPath = join(store.directory, 'metadata-journal.jsonl');
    this.sealing = store.sealing;
    this.journalRecord = chatIndexRecord(
      this.sealing,
      'metadata-journal.jsonl',
    );
    this.retainedPayloadBytes =
      options.retainedPayloadBytes ?? RETAINED_PAYLOAD_BYTES;
    this.admission = {
      ...(options.writerPrincipal
        ? { writerPrincipal: options.writerPrincipal }
        : {}),
      ...(options.ownershipRows
        ? { ownershipRows: options.ownershipRows }
        : {}),
    };
  }

  public setDeltaJournalClear(clear: (() => boolean) | undefined): void {
    this.deltaJournalClear = clear;
  }

  public async journalIsClear(): Promise<boolean> {
    return (
      (await isChatScopeRecordEmpty(this.journalRecord, this.journalPath)) &&
      (!(await this.store.journalFile()) || this.deltaJournalClear?.() === true)
    );
  }
  private async fieldMode(): Promise<TranscriptFieldMode> {
    return (await this.store.format()) === 'v4' ? 'format4' : 'legacy';
  }

  private async serial<T>(work: () => Promise<T>): Promise<T> {
    const promise = (tails.get(this.store.directory) ?? Promise.resolve())
      .catch(() => undefined)
      .then(work);
    tails.set(this.store.directory, promise);
    try {
      return await promise;
    } finally {
      if (tails.get(this.store.directory) === promise)
        tails.delete(this.store.directory);
    }
  }
  private payloadPath(transactionId: string, index: number): string {
    assertTranscriptIdentity(transactionId);
    return join(
      this.store.directory,
      'pending-transcripts',
      transactionId,
      `${index}.jsonl`,
    );
  }
  private payloadCodec(
    transactionId: string,
    index: number,
    chatId: string,
  ): ChatTranscriptRowCodec | undefined {
    assertTranscriptIdentity(transactionId);
    return chatStagedTranscriptRowCodec(
      this.sealing,
      chatId,
      `pending-transcripts/${transactionId}/${index}.jsonl`,
    );
  }
  private async *readPayload(
    transactionId: string,
    index: number,
    hashed: boolean,
    chatId: string,
  ): AsyncGenerator<PersistedChatMessage> {
    recordChatStoragePayloadPass(hashed);
    yield* readCompleteTranscriptMessages(
      this.payloadPath(transactionId, index),
      this.payloadCodec(transactionId, index, chatId),
    );
  }
  public async load(): Promise<ChatStorageIndexes> {
    return this.serial(async () => {
      if (!this.readOnly) await this.recover();
      else if (!(await this.journalIsClear()))
        throw new ChatStorageUnsettledError();
      const indexes = await this.store.indexes();
      await this.assertTranscriptExtents(indexes);
      return indexes;
    });
  }
  private async assertTranscriptExtents(
    indexes: ChatStorageIndexes,
  ): Promise<void> {
    for (const tab of [
      ...indexes.live.tabs,
      ...indexes.archive.archived.map((entry) => entry.tab),
    ]) {
      let size: number;
      try {
        size = (
          await stat(
            join(this.store.directory, 'transcripts', `${tab.id}.jsonl`),
          )
        ).size;
      } catch (error) {
        if (isErrnoException(error) && error.code === 'ENOENT') continue;
        throw error;
      }
      if (size < tab.transcript.committedByteLength)
        throw new ChatTranscriptIntegrityError(
          `Transcript ${tab.id} is shorter than its committed index: ${size} of ${tab.transcript.committedByteLength} bytes`,
        );
    }
  }
  private async recover(): Promise<void> {
    await this.store.migrate(
      () =>
        Promise.reject(
          new Error('Scope must migrate before accepting v2 transactions'),
        ),
      undefined,
      this.admission,
    );
    const text = await readChatScopeRecordText(
      this.journalRecord,
      this.journalPath,
    );
    if (!text.trim()) return;
    await admitChatStorageWriter(this.store.directory, this.admission);
    const parsed: unknown = JSON.parse(text);
    recordChatStorageIndexParses(3);
    if (
      !isRecord(parsed) ||
      parsed.v !== 2 ||
      typeof parsed.transactionId !== 'string' ||
      !Number.isSafeInteger(parsed.expectedRevision) ||
      Number(parsed.expectedRevision) < 0 ||
      !Array.isArray(parsed.writes) ||
      !parsed.writes.every(isPreparedWrite)
    )
      throw new Error('Invalid v2 metadata journal');
    assertIndexes(parsed.indexes);
    if (parsed.indexes.live.revision !== Number(parsed.expectedRevision) + 1)
      throw new Error('Invalid v2 metadata journal');
    const pending: PendingCommit = {
      v: 2,
      transactionId: parsed.transactionId,
      expectedRevision: Number(parsed.expectedRevision),
      indexes: parsed.indexes,
      writes: parsed.writes,
    };
    const effectChatIds = new Set<string>();
    for (const write of pending.writes) {
      if (effectChatIds.has(write.chatId))
        throw new Error(
          'Only one transcript effect per chat is allowed in a scope transaction',
        );
      effectChatIds.add(write.chatId);
    }
    assertChatStorageIndexes(pending.indexes, {
      pendingTranscriptChatIds: new Set(
        pending.writes
          .filter((write) => write.create)
          .map((write) => write.chatId),
      ),
    });
    for (const name of ['live-index.json', 'archive-index.json']) {
      const current: unknown = JSON.parse(
        await readChatScopeRecordText(
          chatIndexRecord(this.sealing, name),
          join(this.store.directory, name),
        ),
      );
      recordChatStorageIndexParses(1);
      if (
        !isRecord(current) ||
        (current.revision !== pending.expectedRevision &&
          current.revision !== pending.expectedRevision + 1)
      )
        throw new Error(
          'V2 journal revision conflicts with the canonical indexes',
        );
    }
    const validated = await this.validatePrepared(pending);
    await this.validateAnchorProjections(pending, validated, new Map(), true);
    await this.apply(pending, validated);
    if (pending.writes.length === 0)
      await rm(dirname(this.payloadPath(pending.transactionId, 0)), {
        recursive: true,
        force: true,
      });
  }

  public async commit(
    expectedRevision: number,
    next: ChatStorageIndexes,
    writes: readonly ChatTranscriptWrite[],
    created: CreatedArtifacts = new CreatedArtifacts(),
    beforePublish?: () => void,
    preparePublish?: () => Promise<void>,
    onPublished?: () => void,
    onJournalDurable?: () => void,
  ): Promise<ChatStorageIndexes> {
    if (this.readOnly) throw new Error('Chat storage is read-only');
    const requestedAt = performance.now();
    return this.serial(async () => {
      const startedAt = performance.now();
      await admitChatStorageWriter(this.store.directory, this.admission);
      await this.recover();
      const current = await this.store.committedIndexSummary();
      if (current.revision !== expectedRevision)
        throw new Error(
          `V2 revision conflict: expected ${expectedRevision}, current ${current.revision}`,
        );
      const indexes = next;
      assertIndexes(indexes);
      if (indexes.live.revision !== expectedRevision + 1)
        throw new Error('V2 revision must advance exactly once');
      const existing = current.chatIds;
      const remaining = new Set(
        [
          ...indexes.live.tabs,
          ...indexes.archive.archived.map((entry) => entry.tab),
        ].map((tab) => tab.id),
      );
      assertChatStorageIndexes(indexes, {
        pendingTranscriptChatIds: new Set(
          Array.from(remaining).filter((id) => !existing.has(id)),
        ),
      });
      const transactionId = randomUUID();
      const directory = dirname(this.payloadPath(transactionId, 0));
      const hasPayloads = writes.length > 0;
      const fields: TranscriptFieldMode = hasPayloads
        ? await this.fieldMode()
        : 'legacy';
      if (hasPayloads) await mkdir(directory, { recursive: true });
      const prepared: PreparedWrite[] = [];
      const payloadBytes: number[] = [];
      const explicitAnchors = new Map<number, Map<string, ActiveRowAnchor>>();
      const capturedAnchors = new Map<number, Map<string, ActiveRowAnchor>>();
      let published = false;
      try {
        const changed = new Set<string>();
        for (const [index, write] of Array.from(writes.entries())) {
          assertTranscriptIdentity(write.chatId);
          if (write.anchors !== undefined)
            explicitAnchors.set(index, decodeAnchors(write.anchors));
          if (changed.has(write.chatId))
            throw new Error(
              'Only one transcript effect per chat is allowed in a scope transaction',
            );
          changed.add(write.chatId);
          if ((write.kind === 'delete') === remaining.has(write.chatId))
            throw new Error(
              'Transcript effect disagrees with target index membership',
            );
          if (write.kind !== 'delete' && existing.has(write.chatId)) {
            await stat(
              join(
                this.store.directory,
                'transcripts',
                `${write.chatId}.jsonl`,
              ),
            );
            await this.transcripts.descriptor(write.chatId);
            if (write.kind === 'replace') {
              const anchors = await this.transcripts.activeRowAnchors(
                write.chatId,
              );
              if (anchors.size > 0) capturedAnchors.set(index, anchors);
            }
          }
          const hash = createHash('sha256');
          let count = 0;
          const transcript = this.transcripts;
          const input:
            | Iterable<PersistedChatMessage>
            | AsyncIterable<PersistedChatMessage> = write.messages ?? [];
          const activeTailCount =
            write.kind === 'replace'
              ? (write.activeTailCount ?? 0)
              : write.kind === 'append' || write.kind === 'delete'
                ? 0
                : Number.POSITIVE_INFINITY;
          const codec = this.payloadCodec(transactionId, index, write.chatId);
          const rows = (async function* (): AsyncGenerator<string> {
            for await (const stored of prepareRowsWithActiveTail(
              input,
              activeTailCount,
              (message, final) => {
                if (write.kind === 'delete')
                  throw new Error('Delete must not carry transcript data');
                return transcript.artifacts.externalize(
                  write.chatId,
                  message,
                  created,
                  transcriptFieldPolicy(fields, final),
                );
              },
            )) {
              const json = JSON.stringify(stored);
              if (json === undefined)
                throw new Error('Prepared transcript row is not serializable');
              hash.update(json).update('\n');
              count += 1;
              yield json;
            }
          })();
          const bytes = await writeJsonValuesCooperatively(
            this.payloadPath(transactionId, index),
            codec ? sealTranscriptLines(codec, rows) : rows,
            {
              pretty: false,
              serializedValues: true,
              separator: '\n',
              trailingSeparator: true,
            },
          );
          payloadBytes.push(bytes);
          prepared.push({
            chatId: write.chatId,
            kind: write.kind,
            create: !existing.has(write.chatId),
            count,
            sha256: hash.digest('hex'),
            ...(write.activeTailCount !== undefined
              ? { activeTailCount: write.activeTailCount }
              : {}),
          });
        }
        for (const id of Array.from(remaining))
          if (!existing.has(id) && !changed.has(id))
            throw new Error(
              'New chat must initialize a transcript in the same transaction',
            );
        for (const id of Array.from(existing))
          if (!remaining.has(id) && !changed.has(id))
            throw new Error(
              'Removed chat must declare its transcript deletion',
            );
        if (hasPayloads) {
          await fsyncDirectory(directory);
          await fsyncDirectory(dirname(directory));
          await fsyncDirectory(this.store.directory);
        }
        await this.checkpoint('prepared');
        const pending: PendingCommit = {
          v: 2,
          transactionId,
          expectedRevision,
          indexes,
          writes: prepared,
        };
        const validated = await this.validatePrepared(
          pending,
          payloadBytes,
          true,
        );
        const activeSnapshots = await this.readActiveSnapshots(pending);
        for (const [index, anchors] of Array.from(
          activeSnapshots.anchors.entries(),
        ))
          if (anchors.size > 0) capturedAnchors.set(index, anchors);
        const uncommittedIds = await this.validateAdmission(
          pending,
          validated,
          activeSnapshots.messages,
          activeSnapshots.anchors,
        );
        await this.capturePreparedAnchors(
          pending,
          validated,
          capturedAnchors,
          explicitAnchors,
          activeSnapshots.messages,
          uncommittedIds,
        );
        await this.validateAnchorProjections(
          pending,
          validated,
          activeSnapshots.messages,
          false,
        );
        await this.assertTranscriptTargets(prepared);
        const journalPending = normalizeAppendActiveTails(pending);
        await atomicValues(
          this.journalRecord,
          this.journalPath,
          [journalPending],
          true,
          () => {
            published = true;
            onPublished?.();
          },
          preparePublish,
          beforePublish,
        );
        onJournalDurable?.();
        recordChatStorageIndexSerializations(3);
        await this.checkpoint('journal');
        const committed = await this.apply(journalPending, validated, fields);
        recordChatStorageCommit({
          scopeDirectory: this.store.directory,
          durationMs: performance.now() - requestedAt,
          queueWaitMs: startedAt - requestedAt,
        });
        return committed;
      } finally {
        if (!published) {
          if (hasPayloads)
            await rm(directory, { recursive: true, force: true });
          await created.discard();
        }
      }
    });
  }

  private async assertTranscriptTargets(
    writes: readonly PreparedWrite[],
  ): Promise<void> {
    const root = join(this.store.directory, 'transcripts');
    for (const { chatId } of writes)
      for (const name of [
        `${chatId}.jsonl`,
        `${chatId}.index.json`,
        `${chatId}.turns.json`,
        `${chatId}.active.json`,
        join('message-index', chatId),
      ])
        try {
          await lstat(join(root, name));
        } catch (error) {
          if (!(isErrnoException(error) && error.code === 'ENOENT'))
            throw error;
        }
  }

  private async validateAdmission(
    pending: PendingCommit,
    validated: ValidatedPayloads,
    activeSnapshots: ReadonlyMap<number, readonly PersistedChatMessage[]>,
    activeSnapshotAnchors: ReadonlyMap<
      number,
      ReadonlyMap<string, ActiveRowAnchor>
    >,
  ): Promise<UncommittedIdsByWrite> {
    const uncommittedIds = new Map<number, readonly string[]>();
    for (const [index, write] of Array.from(pending.writes.entries())) {
      if (
        write.create ||
        !['append', 'active', 'active-replace'].includes(write.kind)
      )
        continue;
      await this.transcripts.withCommittedMessageStates(
        write.chatId,
        async (committed) => {
          const active = activeSnapshots.get(index) ?? [];
          const activeAnchors = activeSnapshotAnchors.get(index) ?? new Map();
          const ids = new Set<string>();
          const appended: string[] = [];
          const ordinaryPrefix: string[] = [];
          const retained = validated.get(index);
          const activeTailCount = appendActiveTailCount(write);
          const committedPrefixLength = isSemanticAppend(write)
            ? write.count - activeTailCount
            : write.count;
          let ordinal = 0;
          for await (const message of retained
            ? iterateAsync(retained)
            : this.readPayload(
                pending.transactionId,
                index,
                false,
                write.chatId,
              )) {
            ids.add(message.id);
            const state = await committed.committedMessageState(message);
            if (state === 'different')
              throw new Error(`Conflicting committed message ${message.id}`);
            if (
              state === 'identical' &&
              isSemanticAppend(write) &&
              activeTailCount > 0 &&
              ordinal >= committedPrefixLength
            )
              throw new Error(
                `Active suffix contains committed message ${message.id}`,
              );
            if (state === 'absent') {
              appended.push(message.id);
              if (
                isSemanticAppend(write) &&
                ordinal < committedPrefixLength &&
                !activeAnchors.has(message.id)
              )
                ordinaryPrefix.push(message.id);
            }
            ordinal += 1;
          }
          uncommittedIds.set(index, appended);
          if (write.kind === 'active-replace') {
            return;
          } else if (write.kind === 'active') {
            if (active.some((message) => !ids.has(message.id)))
              throw new Error(
                'Active update would discard uncommitted messages',
              );
          } else if (
            isSemanticAppend(write) &&
            write.activeTailCount !== undefined
          ) {
            for (const message of active) {
              if (ids.has(message.id)) continue;
              const state = await committed.committedMessageState(message);
              if (state === 'different')
                throw new Error(`Conflicting committed message ${message.id}`);
              if (state === 'absent')
                throw new Error(
                  'Active update would discard uncommitted messages',
                );
            }
            const ordinaryActive = active.filter(
              (message) => !activeAnchors.has(message.id),
            );
            const ordinaryActiveIds = new Set(
              ordinaryActive.map((message) => message.id),
            );
            const committedOrdinaryActivePrefix = ordinaryPrefix.filter((id) =>
              ordinaryActiveIds.has(id),
            );
            if (
              committedOrdinaryActivePrefix.some(
                (id, prefixOrdinal) =>
                  prefixOrdinal < ordinaryActive.length &&
                  ordinaryActive[prefixOrdinal].id !== id,
              )
            )
              throw new Error(
                'Finalized messages must follow active transcript order',
              );
          } else if (
            appended.some(
              (id, ordinal) =>
                ordinal < active.length && active[ordinal].id !== id,
            )
          ) {
            throw new Error(
              'Finalized messages must follow active transcript order',
            );
          }
        },
      );
    }
    return uncommittedIds;
  }

  private async readActiveSnapshots(pending: PendingCommit): Promise<{
    messages: Map<number, PersistedChatMessage[]>;
    anchors: Map<number, Map<string, ActiveRowAnchor>>;
  }> {
    const snapshots = new Map<number, PersistedChatMessage[]>();
    const anchors = new Map<number, Map<string, ActiveRowAnchor>>();
    for (const [index, write] of Array.from(pending.writes.entries())) {
      if (
        write.create ||
        !['append', 'active', 'active-replace'].includes(write.kind)
      )
        continue;
      const snapshot = await this.transcripts.activeSnapshot(write.chatId);
      snapshots.set(index, snapshot.messages);
      if (snapshot.anchors) anchors.set(index, snapshot.anchors);
    }
    return { messages: snapshots, anchors };
  }

  private async capturePreparedAnchors(
    pending: PendingCommit,
    validated: ValidatedPayloads,
    captured: ReadonlyMap<number, ReadonlyMap<string, ActiveRowAnchor>>,
    explicit: ReadonlyMap<number, ReadonlyMap<string, ActiveRowAnchor>>,
    activeSnapshots: ReadonlyMap<number, readonly PersistedChatMessage[]>,
    uncommittedIds: UncommittedIdsByWrite,
  ): Promise<void> {
    for (const [index, write] of Array.from(pending.writes.entries())) {
      if (write.kind === 'delete') continue;
      const candidates = new Map(captured.get(index) ?? []);
      for (const [id, anchor] of Array.from(explicit.get(index) ?? []))
        candidates.set(id, anchor);
      if (candidates.size === 0) continue;
      const eligibleIds = new Set(uncommittedIds.get(index) ?? []);

      const hasCompleteAppendSuffix =
        write.kind === 'append' && write.activeTailCount !== undefined;
      const tailStart =
        write.kind === 'replace' || hasCompleteAppendSuffix
          ? write.count - (write.activeTailCount ?? 0)
          : 0;
      const survivors = new Map<string, ActiveRowAnchor>();
      const payloadIds = new Set<string>();
      const retained = validated.get(index);
      const rows = retained
        ? iterateAsync(retained)
        : this.readPayload(pending.transactionId, index, false, write.chatId);
      let ordinal = 0;
      for await (const message of rows) {
        payloadIds.add(message.id);
        const activeRow =
          (write.kind !== 'replace' && !hasCompleteAppendSuffix) ||
          ordinal >= tailStart;
        if (activeRow) {
          const anchor = candidates.get(message.id);
          if (
            anchor &&
            (write.kind === 'replace' ||
              write.create ||
              eligibleIds.has(message.id))
          )
            survivors.set(message.id, anchor);
        }
        ordinal += 1;
      }
      if (write.kind === 'append' && !hasCompleteAppendSuffix) {
        for (const message of activeSnapshots.get(index) ?? []) {
          if (payloadIds.has(message.id)) continue;
          const anchor = candidates.get(message.id);
          if (anchor) survivors.set(message.id, anchor);
        }
      }
      if (survivors.size > 0) write.anchors = encodeActiveRowAnchors(survivors);
    }
  }

  private async validateAnchorProjections(
    pending: PendingCommit,
    validated: ValidatedPayloads,
    activeSnapshots: ReadonlyMap<number, readonly PersistedChatMessage[]>,
    recovery: boolean,
  ): Promise<void> {
    for (const [index, write] of Array.from(pending.writes.entries())) {
      if (write.anchors === undefined) continue;
      const anchors = decodeAnchors(write.anchors);
      if (anchors.size === 0) continue;

      const contextIds = new Set<string>();
      for (const [id, anchor] of Array.from(anchors)) {
        contextIds.add(id);
        contextIds.add(anchor.runId);
        if (anchor.after !== null) contextIds.add(anchor.after);
      }
      const contextRows = new Map<string, PersistedChatMessage>();
      const appendActiveIds = new Set<string>();
      const semanticAppendTailCount = appendActiveTailCount(write);
      const hasCompleteAppendSuffix =
        isSemanticAppend(write) &&
        (write.activeTailCount !== undefined ||
          write.appendCommittedCount !== undefined);
      if (isSemanticAppend(write)) {
        const activeMessages = recovery
          ? await this.transcripts.activeMessagesForAnchorValidation(
              write.chatId,
            )
          : (activeSnapshots.get(index) ?? []);
        for (const message of activeMessages) {
          appendActiveIds.add(message.id);
          if (contextIds.has(message.id)) contextRows.set(message.id, message);
        }
      }
      const activePayloadIds = new Set<string>();
      const payloadContextIds = new Set<string>();
      const tailStart =
        write.kind === 'replace'
          ? write.count - (write.activeTailCount ?? 0)
          : 0;
      const appendTailStart = write.count - semanticAppendTailCount;
      const retained = validated.get(index);
      const rows = retained
        ? iterateAsync(retained)
        : this.readPayload(pending.transactionId, index, false, write.chatId);
      let ordinal = 0;
      for await (const message of rows) {
        if (contextIds.has(message.id)) {
          contextRows.set(message.id, message);
          payloadContextIds.add(message.id);
          const activePayload = isSemanticAppend(write)
            ? !hasCompleteAppendSuffix || ordinal >= appendTailStart
            : write.kind !== 'replace' || ordinal >= tailStart;
          if (activePayload) activePayloadIds.add(message.id);
        }
        ordinal += 1;
      }

      if (write.kind === 'replace') {
        for (const [id, anchor] of Array.from(anchors)) {
          if (!activePayloadIds.has(id))
            throw new Error(
              `Anchored message is not active in replacement: ${id}`,
            );
          if (!payloadContextIds.has(anchor.runId))
            throw new Error(
              `Replacement payload is missing run card ${anchor.runId} for anchor ${id}`,
            );
          if (anchor.after !== null && !payloadContextIds.has(anchor.after))
            throw new Error(
              `Replacement payload is missing predecessor ${anchor.after} for anchor ${id}`,
            );
        }
      } else {
        const validActiveIds = new Set(activePayloadIds);
        if (isSemanticAppend(write) && !hasCompleteAppendSuffix)
          for (const id of Array.from(appendActiveIds)) validActiveIds.add(id);
        for (const id of Array.from(anchors.keys()))
          if (!validActiveIds.has(id))
            throw new Error(`Anchored message is not active: ${id}`);
      }

      const projection = Array.from(contextRows.values());
      await this.transcripts.validateActiveRowAnchors(
        write.chatId,
        projection,
        anchors,
      );

      for (const [id, anchor] of Array.from(anchors)) {
        const message = contextRows.get(id);
        if (!message) throw new Error(`Anchored message is not active: ${id}`);
        const finalizing =
          isSemanticAppend(write) &&
          !hasCompleteAppendSuffix &&
          activePayloadIds.has(id);
        const record: ActiveSidecarMessageRecord = {
          version: 2,
          kind: 'message',
          message,
          anchor,
          ...(finalizing ? { finalizing: true } : {}),
        };
        const budget = checkActiveSidecarMessageRecordBudget(record);
        if (!budget.withinLimit)
          throw new Error(
            `Active sidecar message record exceeds maximum size (${budget.bytes} of ${budget.ceiling} bytes)`,
          );
      }
    }
  }

  private async validatePrepared(
    pending: PendingCommit,
    payloadBytes?: readonly number[],
    allowAppendActiveTail = false,
  ): Promise<ValidatedPayloads> {
    const validated = new Map<number, PersistedChatMessage[]>();
    let retainable = payloadBytes ? this.retainedPayloadBytes : 0;
    for (const [index, write] of Array.from(pending.writes.entries())) {
      assertTranscriptIdentity(write.chatId);
      if (
        !['append', 'active', 'active-replace', 'replace', 'delete'].includes(
          write.kind,
        ) ||
        typeof write.create !== 'boolean' ||
        !Number.isSafeInteger(write.count) ||
        write.count < 0
      )
        throw new Error('Invalid transcript effect');
      if (write.anchors !== undefined) decodeAnchors(write.anchors);
      const activeCount = write.activeTailCount ?? 0;
      const appendCommittedCount = write.appendCommittedCount;
      const hasValidAppendIntent =
        appendCommittedCount !== undefined &&
        write.kind === 'active-replace' &&
        write.activeTailCount === undefined &&
        Number.isSafeInteger(appendCommittedCount) &&
        appendCommittedCount >= 0 &&
        appendCommittedCount <= write.count;
      if (
        !Number.isSafeInteger(activeCount) ||
        activeCount < 0 ||
        activeCount > write.count ||
        (appendCommittedCount !== undefined && !hasValidAppendIntent) ||
        (activeCount > 0 &&
          write.kind !== 'replace' &&
          !(allowAppendActiveTail && write.kind === 'append'))
      )
        throw new Error('Invalid replacement active suffix');
      const ids = new Set<string>();
      const rawHash = createHash('sha256');
      let count = 0;
      const bytes = payloadBytes?.[index];
      let rows: PersistedChatMessage[] | undefined;
      if (bytes !== undefined && bytes <= retainable) {
        rows = [];
        retainable -= bytes;
      }
      recordChatStoragePayloadPass(true);
      for await (const {
        message,
        bytes: jsonBytes,
      } of readCompleteTranscriptRows(
        this.payloadPath(pending.transactionId, index),
        this.payloadCodec(pending.transactionId, index, write.chatId),
      )) {
        if (ids.has(message.id))
          throw new Error('Duplicate prepared message id');
        ids.add(message.id);
        rows?.push(message);
        rawHash.update(jsonBytes).update('\n');
        count += 1;
        for await (const reference of this.transcripts.artifacts.referenceClosure(
          write.chatId,
          message,
        ))
          await this.transcripts.artifacts.verify(write.chatId, reference);
        const logical = await this.transcripts.artifacts.expandBlocks(
          write.chatId,
          message,
        );
        for (const block of logical.blocks)
          for (const ref of storedArtifactRefsOf(block))
            if (ref.family === 'visual')
              await this.transcripts.artifacts.verifyArtifact(
                write.chatId,
                ref,
              );
      }
      if (count !== write.count)
        throw new Error('Prepared transcript failed integrity validation');
      if (rawHash.digest('hex') !== write.sha256) {
        const canonicalHash = createHash('sha256');
        for await (const message of this.readPayload(
          pending.transactionId,
          index,
          true,
          write.chatId,
        ))
          canonicalHash.update(JSON.stringify(message)).update('\n');
        if (canonicalHash.digest('hex') !== write.sha256)
          throw new Error('Prepared transcript failed integrity validation');
      }
      if (rows) validated.set(index, rows);
    }
    return validated;
  }

  private async apply(
    pending: PendingCommit,
    validated?: ValidatedPayloads,
    selected?: TranscriptFieldMode,
  ): Promise<ChatStorageIndexes> {
    if (!validated) await this.validatePrepared(pending);
    const fields: TranscriptFieldMode =
      (selected ?? (await this.fieldMode())) === 'format4'
        ? 'format4-verify'
        : 'legacy';
    let indexes = pending.indexes;
    for (const [index, write] of Array.from(pending.writes.entries())) {
      if (write.kind === 'delete') continue;
      const path = join(
        this.store.directory,
        'transcripts',
        `${write.chatId}.jsonl`,
      );
      try {
        await stat(path);
      } catch (error) {
        if (
          !write.create ||
          !(isErrnoException(error) && error.code === 'ENOENT')
        )
          throw error;
        await this.transcripts.initialize(write.chatId);
      }
      const retained = validated?.get(index);
      const rows = retained
        ? iterateAsync(retained)
        : this.readPayload(pending.transactionId, index, false, write.chatId);
      const anchors =
        write.anchors === undefined ? undefined : decodeAnchors(write.anchors);
      if (write.kind === 'replace') {
        const mutable: PersistedChatMessage[] = [];
        const activeCount = write.activeTailCount ?? 0;
        if (
          !Number.isSafeInteger(activeCount) ||
          activeCount < 0 ||
          activeCount > write.count
        )
          throw new Error('Invalid replacement active suffix');
        const prior = indexedTab(indexes, write.chatId);
        await this.transcripts.replace(
          write.chatId,
          (async function* (): AsyncGenerator<PersistedChatMessage> {
            let ordinal = 0;
            for await (const message of rows) {
              if (ordinal++ < write.count - activeCount) yield message;
              else mutable.push(message);
            }
          })(),
          Math.max(
            indexes.live.revision,
            (prior?.transcript.transcriptRevision ?? 0) + 1,
          ),
          fields,
        );
        if (mutable.length)
          await this.transcripts.writeActive(
            write.chatId,
            mutable,
            anchors,
            fields,
          );
      } else {
        const messages: PersistedChatMessage[] = [];
        for await (const message of rows) messages.push(message);
        if (write.appendCommittedCount !== undefined)
          await this.transcripts.append(
            write.chatId,
            messages,
            anchors,
            appendActiveTailCount(write),
            fields,
          );
        else if (write.kind === 'append')
          await this.transcripts.append(
            write.chatId,
            messages,
            anchors,
            undefined,
            fields,
          );
        else if (write.kind === 'active-replace')
          await this.transcripts.replaceActive(
            write.chatId,
            messages,
            anchors,
            fields,
          );
        else
          await this.transcripts.writeActive(
            write.chatId,
            messages,
            anchors,
            fields,
          );
      }
      const descriptor = await this.transcripts.descriptor(write.chatId);
      indexes = withTranscriptDescriptor(
        indexes,
        write.chatId,
        descriptor,
        write.create,
      );
    }
    assertChatStorageIndexes(indexes);
    await this.checkpoint('transcripts');
    await atomicIndex(
      this.sealing,
      join(this.store.directory, 'live-index.json'),
      indexes.live,
    );
    await atomicIndex(
      this.sealing,
      join(this.store.directory, 'archive-index.json'),
      indexes.archive,
    );
    await atomicIndex(
      this.sealing,
      join(this.store.directory, 'recovery-index.json'),
      indexes.recovery,
    );
    await fsyncDirectory(this.store.directory);
    await this.store.recordPublishedIndexes(indexes);
    for (const write of pending.writes)
      if (write.kind !== 'delete' && write.create)
        this.transcripts.childDeleteFence.restoreIfDeleted(write.chatId);
    await this.checkpoint('indexes');
    for (const write of pending.writes)
      if (write.kind === 'delete') await this.transcripts.remove(write.chatId);
    await atomicValues(this.journalRecord, this.journalPath, [], true);
    if (pending.writes.length)
      await rm(dirname(this.payloadPath(pending.transactionId, 0)), {
        recursive: true,
        force: true,
      });
    return indexes;
  }
}

async function listOptionalDirectoryNames(
  directory: string,
): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return [];
    throw error;
  }
}

async function copyOptionalFile(source: string, target: string): Promise<void> {
  await assertPathConfined(source);
  try {
    await copyFile(source, target);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return;
    throw error;
  }
}

async function linkOrCopyOptionalFile(
  source: string,
  target: string,
): Promise<void> {
  await assertPathConfined(source);
  try {
    await link(source, target);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return;
    await copyOptionalFile(source, target);
  }
}

async function copyOptionalTree(
  source: string,
  target: string,
  copyEntry: (from: string, to: string) => Promise<void>,
): Promise<void> {
  let entries;
  try {
    entries = await readdir(source, { withFileTypes: true });
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return;
    throw error;
  }
  await makeScratch(target, { recursive: true });
  for (const entry of entries) {
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (entry.isDirectory()) await copyOptionalTree(from, to, copyEntry);
    else if (entry.isFile()) await copyEntry(from, to);
    else if (entry.isSymbolicLink()) throw new ChatScopePathEscapeError();
  }
}

async function copyPendingChatFiles(
  source: string,
  target: string,
  chatId: string,
  rootNames: readonly string[],
): Promise<void> {
  const prefix = `${chatId}.`;
  for (const name of rootNames)
    if (
      name.startsWith(prefix) &&
      (['jsonl', 'index.json', 'turns.json', 'active.json'].some(
        (extension) => name === `${prefix}${extension}`,
      ) ||
        name.endsWith('.append.tmp'))
    )
      await copyOptionalFile(join(source, name), join(target, name));
  await copyOptionalTree(
    join(source, 'message-index', chatId),
    join(target, 'message-index', chatId),
    copyOptionalFile,
  );
  for (const directory of storedArtifactDirectories())
    await copyOptionalTree(
      join(source, directory, chatId),
      join(target, directory, chatId),
      linkOrCopyOptionalFile,
    );
}

async function parsePendingTransaction(
  store: ChatStorageV2,
): Promise<PendingCommit | undefined> {
  const journalPath = join(store.directory, 'metadata-journal.jsonl');
  const journalRecord = chatIndexRecord(
    store.sealing,
    'metadata-journal.jsonl',
  );
  const text = await readChatScopeRecordText(journalRecord, journalPath);
  if (!text.trim()) return undefined;
  const parsed: unknown = JSON.parse(text);
  if (
    !isRecord(parsed) ||
    parsed.v !== 2 ||
    typeof parsed.transactionId !== 'string' ||
    !Number.isSafeInteger(parsed.expectedRevision) ||
    Number(parsed.expectedRevision) < 0 ||
    !Array.isArray(parsed.writes) ||
    !parsed.writes.every(isPreparedWrite)
  )
    return undefined;
  assertIndexes(parsed.indexes);
  if (parsed.indexes.live.revision !== Number(parsed.expectedRevision) + 1)
    return undefined;
  const pending: PendingCommit = {
    v: 2,
    transactionId: parsed.transactionId,
    expectedRevision: Number(parsed.expectedRevision),
    indexes: parsed.indexes,
    writes: parsed.writes,
  };
  const effectChatIds = new Set<string>();
  const indexedIds = new Set([
    ...pending.indexes.live.tabs.map((tab) => tab.id),
    ...pending.indexes.archive.archived.map((entry) => entry.tab.id),
  ]);
  for (const write of pending.writes) {
    assertTranscriptIdentity(write.chatId);
    if (effectChatIds.has(write.chatId)) return undefined;
    if (write.kind !== 'delete' && !indexedIds.has(write.chatId))
      return undefined;
    effectChatIds.add(write.chatId);
  }
  assertChatStorageIndexes(pending.indexes, {
    pendingTranscriptChatIds: new Set(
      pending.writes
        .filter((write) => write.create)
        .map((write) => write.chatId),
    ),
  });
  for (const name of ['live-index.json', 'archive-index.json']) {
    const current: unknown = JSON.parse(
      await readChatScopeRecordText(
        chatIndexRecord(store.sealing, name),
        join(store.directory, name),
      ),
    );
    if (
      !isRecord(current) ||
      (current.revision !== pending.expectedRevision &&
        current.revision !== pending.expectedRevision + 1)
    )
      return undefined;
  }
  return pending;
}

export async function readPendingTransactionIndexes(
  store: ChatStorageV2,
): Promise<ChatStorageIndexes | undefined> {
  return (await parsePendingTransaction(store))?.indexes;
}

export interface PendingTransactionView {
  readonly indexes: ChatStorageIndexes;
  transcript(chatId: string): ChatTranscriptLog;
  dispose(): Promise<void>;
}

export async function openPendingTransactionView(
  store: ChatStorageV2,
  chatIds?: readonly string[],
): Promise<PendingTransactionView | undefined> {
  const pending = await parsePendingTransaction(store);
  if (!pending) return undefined;
  assertTranscriptIdentity(pending.transactionId);
  const canonicalRoot = join(store.directory, 'transcripts');
  const canonical = new ChatTranscriptLog(canonicalRoot, undefined, {
    readOnly: true,
    sealing: store.sealing,
  });
  const selectedIds = new Set(chatIds ?? []);
  const transcriptWrites = pending.writes
    .map((write, index) => ({ write, index }))
    .filter(
      ({ write }) => write.kind !== 'delete' && selectedIds.has(write.chatId),
    );
  if (transcriptWrites.length === 0) {
    return {
      indexes: pending.indexes,
      transcript: () => canonical,
      dispose: () => Promise.resolve(undefined),
    };
  }
  const scratch = await mkdtemp(join(tmpdir(), 'chat-v2-pending-'));
  try {
    const scratchRoot = join(scratch, 'transcripts');
    await makeScratch(scratchRoot, { recursive: true });
    const rootNames = await listOptionalDirectoryNames(canonicalRoot);
    const materialized = new Set<string>();
    for (const { write } of transcriptWrites) {
      assertTranscriptIdentity(write.chatId);
      materialized.add(write.chatId);
      await copyPendingChatFiles(
        canonicalRoot,
        scratchRoot,
        write.chatId,
        rootNames,
      );
    }
    const writable = new ChatTranscriptLog(scratchRoot, undefined, {
      sealing: store.sealing,
    });
    const fields: TranscriptFieldMode =
      (await store.format()) === 'v4' ? 'format4-verify' : 'legacy';
    let indexes = pending.indexes;
    for (const { write, index } of transcriptWrites) {
      const payloadPath = join(
        store.directory,
        'pending-transcripts',
        pending.transactionId,
        `${index}.jsonl`,
      );
      const codec = chatStagedTranscriptRowCodec(
        store.sealing,
        write.chatId,
        `pending-transcripts/${pending.transactionId}/${index}.jsonl`,
      );
      const ids = new Set<string>();
      const rawHash = createHash('sha256');
      let count = 0;
      for await (const {
        message,
        bytes: jsonBytes,
      } of readCompleteTranscriptRows(payloadPath, codec)) {
        if (ids.has(message.id))
          throw new Error('Duplicate prepared message id');
        ids.add(message.id);
        count += 1;
        rawHash.update(jsonBytes).update('\n');
        for await (const reference of writable.artifacts.referenceClosure(
          write.chatId,
          message,
        ))
          await writable.artifacts.verify(write.chatId, reference);
        const logical = await writable.artifacts.expandBlocks(
          write.chatId,
          message,
        );
        for (const block of logical.blocks)
          for (const ref of storedArtifactRefsOf(block))
            if (ref.family === 'visual')
              await writable.artifacts.verifyArtifact(write.chatId, ref);
      }
      if (count !== write.count)
        throw new Error('Prepared transcript failed integrity validation');
      if (rawHash.digest('hex') !== write.sha256) {
        const canonicalHash = createHash('sha256');
        for await (const message of readCompleteTranscriptMessages(
          payloadPath,
          codec,
        ))
          canonicalHash.update(JSON.stringify(message)).update('\n');
        if (canonicalHash.digest('hex') !== write.sha256)
          throw new Error('Prepared transcript failed integrity validation');
      }
      const transcriptPath = join(scratchRoot, `${write.chatId}.jsonl`);
      try {
        await statScratch(transcriptPath);
      } catch (error) {
        if (
          !write.create ||
          !(isErrnoException(error) && error.code === 'ENOENT')
        )
          throw error;
        await writable.initialize(write.chatId);
      }
      const anchors =
        write.anchors === undefined ? undefined : decodeAnchors(write.anchors);
      if (write.kind === 'replace') {
        const activeCount = write.activeTailCount ?? 0;
        if (
          !Number.isSafeInteger(activeCount) ||
          activeCount < 0 ||
          activeCount > write.count
        )
          throw new Error('Invalid replacement active suffix');
        const mutable: PersistedChatMessage[] = [];
        const prior = indexedTab(indexes, write.chatId);
        await writable.replace(
          write.chatId,
          (async function* (): AsyncGenerator<PersistedChatMessage> {
            let ordinal = 0;
            for await (const message of readCompleteTranscriptMessages(
              payloadPath,
              codec,
            )) {
              if (ordinal++ < write.count - activeCount) yield message;
              else mutable.push(message);
            }
          })(),
          Math.max(
            indexes.live.revision,
            (prior?.transcript.transcriptRevision ?? 0) + 1,
          ),
          fields,
        );
        if (mutable.length)
          await writable.writeActive(write.chatId, mutable, anchors, fields);
      } else {
        const messages: PersistedChatMessage[] = [];
        for await (const message of readCompleteTranscriptMessages(
          payloadPath,
          codec,
        ))
          messages.push(message);
        if (write.appendCommittedCount !== undefined) {
          await writable.append(
            write.chatId,
            messages,
            anchors,
            appendActiveTailCount(write),
            fields,
          );
        } else if (write.kind === 'append') {
          await writable.append(
            write.chatId,
            messages,
            anchors,
            undefined,
            fields,
          );
        } else if (write.kind === 'active-replace') {
          await writable.replaceActive(write.chatId, messages, anchors, fields);
        } else {
          await writable.writeActive(write.chatId, messages, anchors, fields);
        }
      }
      const descriptor = await writable.descriptor(write.chatId);
      indexes = withTranscriptDescriptor(
        indexes,
        write.chatId,
        descriptor,
        write.create,
      );
    }
    assertChatStorageIndexes(indexes, {
      pendingTranscriptChatIds: new Set(
        pending.writes
          .filter((write) => write.create && !materialized.has(write.chatId))
          .map((write) => write.chatId),
      ),
    });
    const scratchLog = new ChatTranscriptLog(scratchRoot, undefined, {
      readOnly: true,
      sealing: store.sealing,
    });
    return {
      indexes,
      transcript: (chatId) =>
        materialized.has(chatId) ? scratchLog : canonical,
      dispose: async () => {
        await removeScratch(scratch, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await removeScratch(scratch, { recursive: true, force: true }).catch(
      () => undefined,
    );
    throw error;
  }
}
