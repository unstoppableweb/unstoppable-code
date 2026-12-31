/** Stream metadata reads, paths and codecs. Nothing here writes a file. */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import {
  TranscriptStreamCatalogSchema,
  TranscriptStreamDescriptorSchema,
  TranscriptStreamRegistrationSchema,
  TranscriptStreamRegistryHeaderSchema,
  type TranscriptStreamCatalog,
  type TranscriptStreamDescriptor,
  type TranscriptStreamRegistration,
  type TranscriptStreamRegistryHeader,
} from '@canopy/protocol/canopy-core';
import type { PersistedToolOutputReference } from '@canopy/agent-transcript/types';
import { delegationStreamKey } from '../transcript-stream-paths';
import {
  chatDelegationFileRecord,
  chatDelegationStreamRowCodec,
  chatScopeSealingForTranscriptsRoot,
  decodeChatScopeRecordText,
  encodeChatScopeRecordText,
  isChatScopeRecordRejected,
  type ChatScopeRecord,
  type ChatScopeSealing,
  type ChatTranscriptRowCodec,
} from '../chat-scope-file-codec';
import {
  ChatDeltaJournalIntegrityError,
  ChatStorageNewerFormatError,
  transcriptTargetKey,
} from './format';
import type { ZodType } from 'zod';

const utf8 = new TextDecoder('utf-8', { fatal: true });
const digest = (bytes: Buffer): string =>
  createHash('sha256').update(bytes).digest('hex');
const emptyDigest = digest(Buffer.alloc(0));

function integrity(message: string, cause?: unknown): never {
  throw new ChatDeltaJournalIntegrityError(
    message,
    cause === undefined ? undefined : { cause },
  );
}

function parseStrict<T>(schema: ZodType<T>, value: unknown, label: string): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  if (
    parsed.error.issues.some(
      (issue) =>
        issue.code === 'unrecognized_keys' || issue.code === 'invalid_value',
    )
  )
    throw new ChatStorageNewerFormatError(
      `${label} contains a newer version or unknown fields`,
    );
  return integrity(`Invalid ${label}`);
}

function decodeJson(bytes: Buffer, label: string): unknown {
  try {
    return JSON.parse(utf8.decode(bytes));
  } catch (error) {
    return integrity(`Invalid ${label} JSON or UTF-8`, error);
  }
}

export interface StreamRegistryPaths {
  parentDirectory: string;
  registry: string;
  index: string;
  streamDirectory: string;
  descriptor: string;
  log: string;
}

export function streamRegistryPaths(
  root: string,
  parentChatId: string,
  streamKey: string,
): StreamRegistryPaths {
  // The parent path is independently host-validated by the caller; this
  // helper also refuses traversal for direct use by storage/recovery code.
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(parentChatId) ||
    !/^[a-f0-9]{64}$/.test(streamKey)
  )
    return integrity('Invalid stream registry identity');
  const parentDirectory = join(root, 'delegations', parentChatId, 'v2');
  const streamDirectory = join(parentDirectory, streamKey);
  return {
    parentDirectory,
    registry: join(parentDirectory, 'registry.jsonl'),
    index: join(parentDirectory, 'registry.index.json'),
    streamDirectory,
    descriptor: join(streamDirectory, 'descriptor.json'),
    log: join(streamDirectory, 'transcript.jsonl'),
  };
}

export function streamCatalogPath(root: string): string {
  return join(root, 'delegations', 'stream-catalog.json');
}

/**
 * The sealing of the scope whose `transcripts` directory is `root`. A sealed
 * scope's stream metadata and child logs are sealed (phase 01d3c); every
 * other scope's bytes are unchanged.
 */
export function streamMetadataSealing(root: string): ChatScopeSealing {
  return chatScopeSealingForTranscriptsRoot(root);
}

/**
 * The whole-file record of a stream metadata file at `path` under `root`:
 * the catalog, a registry or its locator, or a descriptor. Its AAD names the
 * file's final path under `transcripts`, never a staged copy's. `undefined`
 * for a scope that is not sealed, whose bytes are stored as they are.
 */
function sealedStreamMetadataRecord(
  root: string,
  path: string,
): ChatScopeRecord | undefined {
  const sealing = streamMetadataSealing(root);
  if (!sealing.sealed) return undefined;
  const name = relative(root, path).split(sep).join('/');
  if (!name.startsWith('delegations/'))
    return integrity('Stream metadata outside its scope');
  return chatDelegationFileRecord(sealing, name);
}

/**
 * The bytes to store for stream metadata `bytes` at `path`: the bytes
 * themselves for every other scope, one envelope of them for a sealed scope.
 * Digests a checkpoint marker pins are over these stored bytes; digests the
 * catalog pins are over the registry's own bytes.
 */
export async function encodeStreamMetadata(
  root: string,
  path: string,
  bytes: Buffer,
): Promise<Buffer> {
  const record = sealedStreamMetadataRecord(root, path);
  return record
    ? encodeChatScopeRecordText(record, bytes.toString('utf8'))
    : bytes;
}

/** The metadata bytes of a file's stored bytes; a sealed one is opened. */
export async function decodeStreamMetadata(
  root: string,
  path: string,
  stored: Buffer,
): Promise<Buffer> {
  const record = sealedStreamMetadataRecord(root, path);
  if (!record) return stored;
  try {
    return Buffer.from(await decodeChatScopeRecordText(record, stored), 'utf8');
  } catch (error) {
    if (isChatScopeRecordRejected(error))
      return integrity('Stream metadata failed to authenticate', error);
    throw error;
  }
}

/** A stream metadata file's bytes, opened for a sealed scope. */
export async function readStreamMetadata(
  root: string,
  path: string,
): Promise<Buffer> {
  return decodeStreamMetadata(root, path, await readFile(path));
}

/**
 * The row codec of a child stream's log under `root`; `undefined` for a
 * scope that is not sealed.
 */
export function streamLogCodec(
  root: string,
  parentChatId: string,
  streamKey: string,
): ChatTranscriptRowCodec | undefined {
  return chatDelegationStreamRowCodec(
    streamMetadataSealing(root),
    parentChatId,
    streamKey,
  );
}

export function assertStreamRegistration(
  entry: TranscriptStreamRegistration,
  parentChatId: string,
): void {
  if (
    entry.target.chatId !== parentChatId ||
    delegationStreamKey(entry.target) !== entry.streamKey
  )
    integrity('Stream registration target/key mismatch');
}

/**
 * Whether stream metadata stamped at `revision` belongs under a catalog
 * published at `catalogRevision`. A checkpoint may leave a registry or a
 * descriptor it did not change at the checkpoint that last wrote it, so an
 * older stamp is valid: the catalog pins each registry by digest, and each
 * descriptor is checked against its log. A stamp newer than the catalog is a
 * publication still in progress, and a descriptor is never older than its
 * stream's registration.
 */
export function publishedAtOrBefore(
  revision: number,
  catalogRevision: number,
  registeredAtRevision = 0,
): boolean {
  return revision <= catalogRevision && revision >= registeredAtRevision;
}

export interface ParsedStreamRegistry {
  header: TranscriptStreamRegistryHeader;
  entries: TranscriptStreamRegistration[];
  bytes: Buffer;
  sha256: string;
}

export function parseStreamRegistry(
  bytes: Buffer,
  parentChatId: string,
): ParsedStreamRegistry {
  if (bytes.length === 0 || bytes[bytes.length - 1] !== 10)
    integrity('Unterminated stream registry');
  let text: string;
  try {
    text = utf8.decode(bytes);
  } catch (error) {
    return integrity('Invalid stream registry UTF-8', error);
  }
  const firstEnd = bytes.indexOf(10);
  if (firstEnd < 0) integrity('Missing stream registry header');
  const header = parseStrict(
    TranscriptStreamRegistryHeaderSchema,
    decodeJson(bytes.subarray(0, firstEnd), 'stream registry header'),
    'stream registry header',
  );
  if (header.parentChatId !== parentChatId)
    integrity('Wrong stream registry parent');
  const entryBytes = bytes.subarray(firstEnd + 1);
  if (digest(entryBytes) !== header.entriesSha256)
    integrity('Stream registry entry hash mismatch');
  const lines = text.slice(firstEnd + 1).split('\n');
  lines.pop();
  if (lines.length !== header.entryCount)
    integrity('Stream registry entry count mismatch');
  const entries = lines.map((line) =>
    parseStrict(
      TranscriptStreamRegistrationSchema,
      decodeJson(Buffer.from(line), 'stream registration'),
      'stream registration',
    ),
  );
  const identities = new Set<string>();
  const keys = new Set<string>();
  for (const entry of entries) {
    assertStreamRegistration(entry, parentChatId);
    if (entry.registeredAtRevision > header.checkpointRevision)
      integrity('Registration is newer than checkpoint');
    const identity = transcriptTargetKey(entry.target);
    if (identities.has(identity) || keys.has(entry.streamKey))
      integrity('Duplicate stream registration');
    identities.add(identity);
    keys.add(entry.streamKey);
  }
  return { header, entries, bytes, sha256: digest(bytes) };
}

export interface StreamRegistryLocatorIndex {
  version: 1;
  registrySha256: string;
  registryBytes: number;
  entries: Record<string, { offset: number; length: number }>;
}

export function deriveStreamRegistryIndex(
  registry: ParsedStreamRegistry,
): StreamRegistryLocatorIndex {
  const entries: Record<string, { offset: number; length: number }> = {};
  let offset = registry.bytes.indexOf(10) + 1;
  for (const entry of registry.entries) {
    const end = registry.bytes.indexOf(10, offset);
    entries[entry.streamKey] = { offset, length: end + 1 - offset };
    offset = end + 1;
  }
  return {
    version: 1,
    registrySha256: registry.sha256,
    registryBytes: registry.bytes.length,
    entries,
  };
}

async function optionalRead(
  root: string,
  path: string,
): Promise<Buffer | undefined> {
  try {
    return await readStreamMetadata(root, path);
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    )
      return undefined;
    throw error;
  }
}

export interface StreamRegistryReadOptions {
  /** Lease-free readers pass true so a stale locator is ignored, not rebuilt. */
  readOnly?: boolean;
  /** Verify digest and row count without buffering the whole log. */
  deep?: boolean;
  /** An unpublished checkpoint may already have appended finals past the descriptor. */
  logMayExtend?: boolean;
}

export function parseStreamDescriptor(
  bytes: Buffer,
): TranscriptStreamDescriptor {
  return parseStrict(
    TranscriptStreamDescriptorSchema,
    decodeJson(bytes, 'stream descriptor'),
    'stream descriptor',
  );
}

/** Enumerate the canonical answer bodies retained by a stream descriptor. */
export function streamDescriptorAnswerReferences(
  descriptor: TranscriptStreamDescriptor,
): readonly PersistedToolOutputReference[] {
  const cardState = descriptor.cardState;
  if (!cardState || cardState.version !== 2 || !cardState.canonical) return [];

  const references: PersistedToolOutputReference[] = [];
  if (cardState.canonical.finalTextRef)
    references.push(cardState.canonical.finalTextRef);
  if (cardState.canonical.partialTextRef)
    references.push(cardState.canonical.partialTextRef);
  return references;
}

export function parseStreamCatalog(bytes: Buffer): TranscriptStreamCatalog {
  return parseStrict(
    TranscriptStreamCatalogSchema,
    decodeJson(bytes, 'stream catalog'),
    'stream catalog',
  );
}

export async function loadStreamCatalog(
  root: string,
): Promise<TranscriptStreamCatalog> {
  const bytes = await optionalRead(root, streamCatalogPath(root));
  if (!bytes) return integrity('Missing stream catalog');
  return parseStreamCatalog(bytes);
}

export {
  decodeJson,
  digest,
  emptyDigest,
  integrity,
  optionalRead,
  parseStrict,
};
