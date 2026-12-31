/** Checkpointed stream metadata mechanics. No backend policy lives here. */
import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  TranscriptStreamCatalogSchema,
  TranscriptStreamDescriptorSchema,
  TranscriptStreamRegistrationSchema,
  TranscriptStreamRegistryHeaderSchema,
  type TranscriptStreamCatalog,
  type TranscriptStreamDescriptor,
  type TranscriptStreamDescriptorUpdate,
  type TranscriptStreamRegistration,
  type TranscriptTarget,
} from '@canopy/protocol/canopy-core';
import { type ChatTranscriptRowCodec } from '../chat-scope-file-codec';
import { readCompleteTranscriptRows } from '../chat-transcript-log';
import { fsyncDirectory } from '../directory-sync';
import {
  recordChatStorageFileSync,
  recordChatStorageFileWrite,
} from '../../chat-storage-activity';
import { ChatDeltaJournalIntegrityError, transcriptTargetKey } from './format';
import {
  assertStreamRegistration,
  decodeJson,
  deriveStreamRegistryIndex,
  digest,
  emptyDigest,
  encodeStreamMetadata,
  integrity,
  loadStreamCatalog,
  optionalRead,
  parseStreamDescriptor,
  parseStreamRegistry,
  parseStrict,
  publishedAtOrBefore,
  streamCatalogPath,
  streamLogCodec,
  streamRegistryPaths,
  type ParsedStreamRegistry,
  type StreamRegistryReadOptions,
} from './stream-registry-read';

export * from './stream-registry-read';

export function encodeStreamRegistry(
  parentChatId: string,
  checkpointRevision: number,
  entries: readonly TranscriptStreamRegistration[],
): Buffer {
  const identities = new Set<string>();
  const keys = new Set<string>();
  for (const entry of entries) {
    const parsed = parseStrict(
      TranscriptStreamRegistrationSchema,
      entry,
      'stream registration',
    );
    assertStreamRegistration(parsed, parentChatId);
    const identity = transcriptTargetKey(parsed.target);
    if (identities.has(identity) || keys.has(parsed.streamKey))
      integrity('Duplicate stream registration');
    if (parsed.registeredAtRevision > checkpointRevision)
      integrity('Registration is newer than checkpoint');
    identities.add(identity);
    keys.add(parsed.streamKey);
  }
  const entryLines = Buffer.from(
    entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''),
    'utf8',
  );
  const header = parseStrict(
    TranscriptStreamRegistryHeaderSchema,
    {
      type: 'stream-registry',
      version: 1,
      parentChatId,
      checkpointRevision,
      entryCount: entries.length,
      entriesSha256: digest(entryLines),
    },
    'stream registry header',
  );
  return Buffer.concat([
    Buffer.from(`${JSON.stringify(header)}\n`),
    entryLines,
  ]);
}

export class UnknownTranscriptStreamError extends Error {
  public override readonly name = 'UnknownTranscriptStreamError';
}

/**
 * A child log's length, row count and committed digest. The length counts
 * stored bytes. The digest is over the stored bytes for every other scope;
 * for a sealed scope's `codec` it is over each row's JSON and its newline,
 * which a writer can know before it seals the row, and every row is opened.
 */
export async function streamLogIdentity(
  path: string,
  codec?: ChatTranscriptRowCodec,
): Promise<{
  bytes: number;
  sha256: string;
  rows: number;
  terminated: boolean;
}> {
  if (codec) {
    const hash = createHash('sha256');
    let bytes = 0;
    let rows = 0;
    for await (const row of readCompleteTranscriptRows(path, codec)) {
      hash.update(row.bytes);
      hash.update('\n');
      rows += 1;
      bytes = row.end;
    }
    // An incomplete tail fails the read, so every byte is a whole row.
    return { bytes, sha256: hash.digest('hex'), rows, terminated: true };
  }
  const handle = await open(path, 'r');
  const hash = createHash('sha256');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let bytes = 0;
  let rows = 0;
  let last = -1;
  try {
    while (true) {
      const read = await handle.read(buffer, 0, buffer.length, bytes);
      if (read.bytesRead === 0) break;
      const chunk = buffer.subarray(0, read.bytesRead);
      hash.update(chunk);
      const text = decoder.decode(chunk, { stream: true });
      for (const character of text) if (character === '\n') rows += 1;
      last = chunk[chunk.length - 1];
      bytes += read.bytesRead;
    }
    decoder.decode();
  } finally {
    await handle.close();
  }
  return {
    bytes,
    sha256: hash.digest('hex'),
    rows,
    terminated: bytes === 0 || last === 10,
  };
}

/** Validate one registered target without traversing unrelated children. */
export async function validateStreamTarget(
  root: string,
  catalog: TranscriptStreamCatalog,
  target: TranscriptTarget,
  options: StreamRegistryReadOptions = {},
): Promise<TranscriptStreamDescriptor> {
  const parsedCatalog = parseStrict(
    TranscriptStreamCatalogSchema,
    catalog,
    'stream catalog',
  );
  if (target.kind !== 'delegation')
    throw new UnknownTranscriptStreamError('Unknown transcript stream');
  const reference = parsedCatalog.parents[target.chatId];
  if (!reference)
    throw new UnknownTranscriptStreamError('Unknown transcript stream');
  const registry = await loadStreamRegistry(root, target.chatId, options);
  if (
    !publishedAtOrBefore(
      registry.header.checkpointRevision,
      parsedCatalog.checkpointRevision,
    ) ||
    registry.header.entryCount !== reference.entryCount ||
    registry.bytes.length !== reference.registryBytes ||
    registry.sha256 !== reference.registrySha256
  )
    return integrity('Stream registry disagrees with catalog');
  const entry = registry.entries.find(
    (candidate) =>
      transcriptTargetKey(candidate.target) === transcriptTargetKey(target),
  );
  if (!entry)
    throw new UnknownTranscriptStreamError('Unknown transcript stream');
  const paths = streamRegistryPaths(root, target.chatId, entry.streamKey);
  const bytes = await optionalRead(root, paths.descriptor);
  if (!bytes) return integrity('Missing known stream descriptor');
  const descriptor = parseStreamDescriptor(bytes);
  let logSize: number;
  try {
    logSize = (await stat(paths.log)).size;
  } catch (error) {
    return integrity('Missing known stream log', error);
  }
  if (
    transcriptTargetKey(descriptor.target) !== transcriptTargetKey(target) ||
    descriptor.streamKey !== entry.streamKey ||
    !publishedAtOrBefore(
      descriptor.checkpointRevision,
      parsedCatalog.checkpointRevision,
      entry.registeredAtRevision,
    ) ||
    (options.logMayExtend
      ? descriptor.committedByteLength > logSize
      : descriptor.committedByteLength !== logSize)
  )
    return integrity('Stream descriptor/log mismatch');
  if (options.deep !== false) {
    let identity: Awaited<ReturnType<typeof streamLogIdentity>>;
    try {
      identity = await streamLogIdentity(
        paths.log,
        streamLogCodec(root, target.chatId, entry.streamKey),
      );
    } catch (error) {
      return integrity('Invalid stream log', error);
    }
    if (
      identity.bytes !== descriptor.committedByteLength ||
      identity.sha256 !== descriptor.committedSha256 ||
      identity.rows !== descriptor.committedRowCount ||
      !identity.terminated
    )
      return integrity('Stream log row count, digest or termination mismatch');
  }
  if (
    (descriptor.status === 'open' && descriptor.settleReceipt !== null) ||
    (descriptor.status === 'settled' && descriptor.settleReceipt === null)
  )
    return integrity('Stream descriptor settlement mismatch');
  return descriptor;
}

/** Authoritative registry load; the locator is disposable and rebuilt if stale. */
export async function loadStreamRegistry(
  root: string,
  parentChatId: string,
  options: StreamRegistryReadOptions = {},
): Promise<ParsedStreamRegistry> {
  const paths = streamRegistryPaths(root, parentChatId, emptyDigest);
  const bytes = await optionalRead(root, paths.registry);
  if (!bytes) return integrity('Missing known stream registry');
  const registry = parseStreamRegistry(bytes, parentChatId);
  if (options.readOnly) return registry;
  const expected = deriveStreamRegistryIndex(registry);
  let matches = false;
  try {
    // The locator is derived, so one that fails to authenticate is rewritten.
    const existing = await optionalRead(root, paths.index);
    matches =
      existing !== undefined &&
      JSON.stringify(decodeJson(existing, 'stream locator')) ===
        JSON.stringify(expected);
  } catch (error) {
    if (!(error instanceof ChatDeltaJournalIntegrityError)) throw error;
    matches = false;
  }
  if (!matches)
    await publishStreamMetadata(
      paths.index,
      await encodeStreamMetadata(
        root,
        paths.index,
        Buffer.from(JSON.stringify(expected)),
      ),
    );
  return registry;
}

export function createEmptyStreamDescriptor(
  entry: TranscriptStreamRegistration,
  checkpointRevision: number,
): TranscriptStreamDescriptor {
  return TranscriptStreamDescriptorSchema.parse({
    version: 1,
    target: entry.target,
    streamKey: entry.streamKey,
    checkpointRevision,
    ...(entry.openedAt === undefined ? {} : { openedAt: entry.openedAt }),
    status: 'open',
    streamRevision: 0,
    committedRowCount: 0,
    latestRowTimestamp: null,
    committedByteLength: 0,
    committedSha256: emptyDigest,
    settleReceipt: null,
    cardState: null,
  });
}

/** Journal-order compare-and-set; settlement identity is immutable. */
export function applyStreamDescriptorUpdate(
  descriptor: TranscriptStreamDescriptor,
  update: TranscriptStreamDescriptorUpdate,
): TranscriptStreamDescriptor {
  if (
    transcriptTargetKey(descriptor.target) !==
      transcriptTargetKey(update.target) ||
    descriptor.streamRevision !== update.expectedStreamRevision ||
    update.nextStreamRevision !== update.expectedStreamRevision + 1
  )
    return integrity('Stream descriptor revision mismatch');
  if (
    descriptor.status === 'settled' &&
    (update.status !== undefined || update.settleReceipt !== undefined)
  )
    return integrity('Settled stream descriptor is immutable');
  if (update.status === 'settled' && !update.settleReceipt)
    return integrity('Stream settlement requires receipt');
  if (
    update.settleReceipt &&
    (update.status !== 'settled' ||
      descriptor.settleReceipt !== null ||
      update.settleReceipt.streamRevision !== update.nextStreamRevision)
  )
    return integrity('Stream settlement receipt mismatch');
  return TranscriptStreamDescriptorSchema.parse({
    ...descriptor,
    streamRevision: update.nextStreamRevision,
    ...(update.cardState === undefined ? {} : { cardState: update.cardState }),
    ...(update.latestRowTimestamp === undefined
      ? {}
      : { latestRowTimestamp: update.latestRowTimestamp }),
    ...(update.status === undefined ? {} : { status: update.status }),
    ...(update.settleReceipt === undefined
      ? {}
      : { settleReceipt: update.settleReceipt }),
  });
}

export function encodeStreamDescriptor(
  descriptor: TranscriptStreamDescriptor,
): Buffer {
  const parsed = parseStrict(
    TranscriptStreamDescriptorSchema,
    descriptor,
    'stream descriptor',
  );
  return Buffer.from(JSON.stringify(parsed), 'utf8');
}

export function encodeStreamCatalog(catalog: TranscriptStreamCatalog): Buffer {
  const parsed = parseStrict(
    TranscriptStreamCatalogSchema,
    catalog,
    'stream catalog',
  );
  return Buffer.from(JSON.stringify(parsed), 'utf8');
}

/** Write and sync a named staged file; callers can publish in marker order. */
export async function stageStreamMetadata(
  path: string,
  bytes: Buffer,
): Promise<string> {
  const staged = `${path}.checkpoint`;
  await mkdir(dirname(staged), { recursive: true });
  const handle = await open(staged, 'w');
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  recordChatStorageFileWrite(staged, bytes.length, true);
  recordChatStorageFileSync(staged);
  return staged;
}

/** Atomic authoritative publication, including a directory durability fence. */
export async function publishStagedStreamMetadata(
  staged: string,
  path: string,
): Promise<void> {
  await rename(staged, path);
  await fsyncDirectory(dirname(path));
}

export async function publishStreamMetadata(
  path: string,
  bytes: Buffer,
): Promise<void> {
  const staged = await stageStreamMetadata(path, bytes);
  await publishStagedStreamMetadata(staged, path);
}

/** Validate a catalog-rooted checkpoint without treating missing authority as empty. */
/**
 * Checkpointed format 4 only, where the indexes are complete: a compatibility
 * transaction that deleted a parent leaves its catalog entry and tree behind.
 * Drop the entry, then remove every delegation tree no indexed chat owns, which
 * also sweeps trees an interrupted earlier prune left unnamed.
 */
export async function pruneStreamCatalog(
  root: string,
  indexedChatIds: ReadonlySet<string>,
): Promise<void> {
  const catalog = await loadStreamCatalog(root);
  const parents = Object.fromEntries(
    Object.entries(catalog.parents).filter(([id]) => indexedChatIds.has(id)),
  );
  if (Object.keys(parents).length !== Object.keys(catalog.parents).length)
    await publishStreamMetadata(
      streamCatalogPath(root),
      await encodeStreamMetadata(
        root,
        streamCatalogPath(root),
        Buffer.from(JSON.stringify({ ...catalog, parents })),
      ),
    );
  let owners: Dirent[];
  try {
    owners = await readdir(join(root, 'delegations'), { withFileTypes: true });
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    )
      return;
    throw error;
  }
  for (const owner of owners)
    if (owner.isDirectory() && !indexedChatIds.has(owner.name))
      await rm(join(root, 'delegations', owner.name), {
        recursive: true,
        force: true,
      });
}

export async function validateStreamClosure(
  root: string,
  catalog: TranscriptStreamCatalog,
  options: StreamRegistryReadOptions = {},
): Promise<void> {
  const parsedCatalog = parseStrict(
    TranscriptStreamCatalogSchema,
    catalog,
    'stream catalog',
  );
  for (const [parentChatId, reference] of Object.entries(
    parsedCatalog.parents,
  )) {
    const registry = await loadStreamRegistry(root, parentChatId, options);
    if (
      !publishedAtOrBefore(
        registry.header.checkpointRevision,
        parsedCatalog.checkpointRevision,
      ) ||
      registry.header.entryCount !== reference.entryCount ||
      registry.bytes.length !== reference.registryBytes ||
      registry.sha256 !== reference.registrySha256
    )
      integrity('Stream registry disagrees with catalog');
    for (const entry of registry.entries) {
      const paths = streamRegistryPaths(root, parentChatId, entry.streamKey);
      const descriptorBytes = await optionalRead(root, paths.descriptor);
      let logSize: number;
      try {
        logSize = (await stat(paths.log)).size;
      } catch (error) {
        return integrity('Missing known stream descriptor or log', error);
      }
      if (!descriptorBytes) integrity('Missing known stream descriptor or log');
      const descriptor = parseStreamDescriptor(descriptorBytes);
      if (
        transcriptTargetKey(descriptor.target) !==
          transcriptTargetKey(entry.target) ||
        descriptor.streamKey !== entry.streamKey ||
        !publishedAtOrBefore(
          descriptor.checkpointRevision,
          parsedCatalog.checkpointRevision,
          entry.registeredAtRevision,
        ) ||
        (options.logMayExtend
          ? descriptor.committedByteLength > logSize
          : descriptor.committedByteLength !== logSize)
      )
        integrity('Stream descriptor/log mismatch');
      if (options.deep) {
        let identity: Awaited<ReturnType<typeof streamLogIdentity>>;
        try {
          identity = await streamLogIdentity(
            paths.log,
            streamLogCodec(root, parentChatId, entry.streamKey),
          );
        } catch (error) {
          return integrity('Invalid stream log', error);
        }
        if (
          identity.bytes !== descriptor.committedByteLength ||
          identity.sha256 !== descriptor.committedSha256 ||
          identity.rows !== descriptor.committedRowCount ||
          !identity.terminated
        )
          integrity('Stream log row count, digest or termination mismatch');
      }
      if (
        (descriptor.status === 'open' && descriptor.settleReceipt !== null) ||
        (descriptor.status === 'settled' && descriptor.settleReceipt === null)
      )
        integrity('Stream descriptor settlement mismatch');
    }
  }
}
