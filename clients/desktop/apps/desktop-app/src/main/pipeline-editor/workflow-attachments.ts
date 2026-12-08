// Sealed attachment store for workflow assistant scopes (workflow assistant
// history plan, phase 01e3). Each attachment is one opaque
// `<scopeId>/<blobId>.cwfblob` file: a length-prefixed metadata envelope (the
// original file name, MIME type, creation time and size), then a content
// envelope of the bytes. Both are sealed under the vault's attachment key and
// authenticate the scope, its pinned owner, the blob id and their part, so no
// name, type or byte is ever on disk in plaintext and no envelope opens in
// another scope, owner, blob or part.

import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { remoteControlAttachmentMediaTypeForFilename } from '@canopy/protocol/cloud-attachments';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  createDirectoryDurably,
  syncDirectory,
  writeFileAtomically,
} from '../lib/atomic-file';
import { getChatScopeSealedStorage } from '../lib/chat-scope-file-codec';
import { getDataDir, getWorkflowAssistantAttachmentsDir } from '../lib/paths';
import { isRecord } from '../lib/type-guards';
import { getWorkflowChatRegistry } from './workflow-chat-registry';
import {
  WorkflowSealedStorageError,
  type WorkflowRecordAad,
  type WorkflowSealedStorage,
} from './workflow-sealed-storage';

/** Read whole into memory to seal, so one attachment is bounded. */
export const WORKFLOW_ATTACHMENT_MAX_BYTES = 32 * 1024 * 1024;

const BLOB_EXTENSION = '.cwfblob';
const BLOB_NAME =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.cwfblob$/;
const LENGTH_PREFIX_BYTES = 4;
const METADATA_ENVELOPE_MAX_BYTES = 64 * 1024;
const ORIGINAL_FILENAME_MAX_LENGTH = 255;
// An envelope adds its magic, IV and tag; this leaves room to spare.
const ENVELOPE_OVERHEAD_MAX_BYTES = 1024;
const BLOB_MAX_BYTES =
  LENGTH_PREFIX_BYTES +
  METADATA_ENVELOPE_MAX_BYTES +
  WORKFLOW_ATTACHMENT_MAX_BYTES +
  ENVELOPE_OVERHEAD_MAX_BYTES;

export interface WorkflowAttachmentMetadata {
  readonly originalFilename: string;
  readonly mimeType: string;
  /** RFC 3339. */
  readonly createdAt: string;
  readonly sizeBytes: number;
}

/** One stored attachment as the store lists it: only its opaque name is on disk. */
export interface WorkflowAttachmentEntry {
  readonly name: string;
  readonly sizeBytes: number;
  readonly createdAt: string;
}

export interface WorkflowAttachmentSource {
  readonly filename: string;
  readonly bytes: Uint8Array;
}

/** The scope is unknown or retired, so it has no owner to bind. */
export class WorkflowAttachmentScopeUnavailableError extends Error {
  override readonly name = 'WorkflowAttachmentScopeUnavailableError';
  constructor() {
    super('This workflow assistant scope does not hold attachments.');
  }
}

export class WorkflowAttachmentTooLargeError extends Error {
  override readonly name = 'WorkflowAttachmentTooLargeError';
  constructor() {
    super('The attachment is too large for a workflow assistant chat.');
  }
}

export class WorkflowSourceAttachmentUnavailableError extends Error {
  override readonly name = 'WorkflowSourceAttachmentUnavailableError';
  constructor() {
    super('The source workflow attachment is unavailable.');
  }
}

/** A source that is not a regular file, with the errno a copy would report. */
class AttachmentSourceNotFileError extends Error {
  readonly code = 'EISDIR';
  constructor() {
    super('The attachment source is not a file.');
    this.name = 'AttachmentSourceNotFileError';
  }
}

export interface WorkflowAttachmentStore {
  /** The scope's folder; it holds only `.cwfblob` files. */
  scopeDir(scopeId: string): string;
  /** The sealed file of one listed attachment. */
  blobPath(scopeId: string, name: string): string;
  importBytes(
    scopeId: string,
    source: WorkflowAttachmentSource,
  ): Promise<WorkflowAttachmentEntry>;
  importFile(scopeId: string, path: string): Promise<WorkflowAttachmentEntry>;
  /** Reseals an existing blob for another scope pinned to the same owner. */
  copyToScope(
    sourceScopeId: string,
    destinationScopeId: string,
    name: string,
  ): Promise<void>;
  /** Newest first; a record that fails to open is left out. */
  list(scopeId: string): Promise<WorkflowAttachmentEntry[]>;
  /** `null` for an unknown name or a record that fails to open. */
  readMetadata(
    scopeId: string,
    name: string,
  ): Promise<WorkflowAttachmentMetadata | null>;
  read(
    scopeId: string,
    name: string,
  ): Promise<{ metadata: WorkflowAttachmentMetadata; bytes: Buffer } | null>;
}

export interface WorkflowAttachmentStoreOptions {
  readonly root: () => string;
  /** The data root the store's folders are made durable up to. */
  readonly dataRoot: () => string;
  readonly vault: () => Promise<WorkflowSealedStorage>;
  /** The scope's pinned owner, serialized, or `null` for an unknown or retired scope. */
  readonly ownerOf: (scopeId: string) => Promise<string | null>;
}

type Part = 'metadata' | 'content';

function aad(
  scopeId: string,
  owner: string,
  blobId: string,
  part: Part,
): WorkflowRecordAad {
  return {
    version: 1,
    purpose: 'workflow-attachment',
    scopeId,
    owner,
    blobId,
    part,
  };
}

function parseMetadata(text: string): WorkflowAttachmentMetadata | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    !isRecord(parsed) ||
    typeof parsed.originalFilename !== 'string' ||
    typeof parsed.mimeType !== 'string' ||
    typeof parsed.createdAt !== 'string' ||
    typeof parsed.sizeBytes !== 'number' ||
    !Number.isSafeInteger(parsed.sizeBytes) ||
    parsed.sizeBytes < 0
  )
    return null;
  return {
    originalFilename: parsed.originalFilename,
    mimeType: parsed.mimeType,
    createdAt: parsed.createdAt,
    sizeBytes: parsed.sizeBytes,
  };
}

function originalFilename(filename: string): string {
  const name = basename(filename.split('\\').join('/')).trim();
  return (name || 'attachment').slice(0, ORIGINAL_FILENAME_MAX_LENGTH);
}

/** Only a record that is not a valid envelope for this scope is skipped. */
function isUnreadableRecord(error: unknown): boolean {
  return (
    error instanceof WorkflowSealedStorageError &&
    (error.code === 'authentication_failed' ||
      error.code === 'envelope_invalid')
  );
}

/** A source that changed size while it was read. */
class AttachmentSourceChangedError extends Error {
  constructor() {
    super('The attachment source changed while it was read.');
    this.name = 'AttachmentSourceChangedError';
  }
}

/** A regular file of at most `limit` bytes, read whole. */
/** A record that is not in this scope's folder, or the folder itself is absent. */
function isMissingRecord(error: unknown): boolean {
  return (
    isRecord(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  );
}

async function readBoundedFile(path: string, limit: number): Promise<Buffer> {
  const handle = await open(path, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new AttachmentSourceNotFileError();
    if (info.size > limit) throw new WorkflowAttachmentTooLargeError();
    // One byte past the stat size shows a file that grew after it.
    const buffer = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < buffer.byteLength) {
      const { bytesRead } = await handle.read(
        buffer,
        length,
        buffer.byteLength - length,
        length,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length !== info.size) throw new AttachmentSourceChangedError();
    return buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
}

export function createWorkflowAttachmentStore(
  options: WorkflowAttachmentStoreOptions,
): WorkflowAttachmentStore {
  const scopeDir = (scopeId: string): string => join(options.root(), scopeId);
  const requireOwner = async (scopeId: string): Promise<string> => {
    const owner = await options.ownerOf(scopeId);
    if (owner === null) throw new WorkflowAttachmentScopeUnavailableError();
    return owner;
  };

  const writeBlob = async (
    scopeId: string,
    owner: string,
    blobId: string,
    metadata: WorkflowAttachmentMetadata,
    bytes: Uint8Array,
  ): Promise<void> => {
    const vault = await options.vault();
    const metadataEnvelope = await vault.seal(
      'attachment',
      aad(scopeId, owner, blobId, 'metadata'),
      JSON.stringify(metadata),
    );
    const contentEnvelope = await vault.seal(
      'attachment',
      aad(scopeId, owner, blobId, 'content'),
      bytes,
    );
    const prefix = Buffer.alloc(LENGTH_PREFIX_BYTES);
    prefix.writeUInt32BE(metadataEnvelope.byteLength);
    const dir = scopeDir(scopeId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // The scope folder's entry is flushed too, so a first record survives a
    // power loss once its import is acknowledged.
    await createDirectoryDurably(dir, { dataRoot: options.dataRoot() });
    const name = `${blobId}${BLOB_EXTENSION}`;
    await writeFileAtomically(
      join(dir, name),
      Buffer.concat([prefix, metadataEnvelope, contentEnvelope]),
      { mode: 0o600, overwrite: false, durable: true },
    );
  };

  const importBytes = async (
    scopeId: string,
    source: WorkflowAttachmentSource,
  ): Promise<WorkflowAttachmentEntry> => {
    if (source.bytes.byteLength > WORKFLOW_ATTACHMENT_MAX_BYTES)
      throw new WorkflowAttachmentTooLargeError();
    const owner = await requireOwner(scopeId);
    const blobId = randomUUID();
    const filename = originalFilename(source.filename);
    const metadata: WorkflowAttachmentMetadata = {
      originalFilename: filename,
      mimeType: remoteControlAttachmentMediaTypeForFilename(filename),
      createdAt: new Date().toISOString(),
      sizeBytes: source.bytes.byteLength,
    };
    await writeBlob(scopeId, owner, blobId, metadata, source.bytes);
    return {
      name: `${blobId}${BLOB_EXTENSION}`,
      sizeBytes: metadata.sizeBytes,
      createdAt: metadata.createdAt,
    };
  };

  /** The metadata envelope's bytes and where the content envelope starts. */
  const readMetadataEnvelope = async (
    path: string,
  ): Promise<{ envelope: Buffer; contentOffset: number } | null> => {
    const handle = await open(path, 'r');
    try {
      const prefix = Buffer.alloc(LENGTH_PREFIX_BYTES);
      const { bytesRead } = await handle.read(prefix, 0, prefix.byteLength, 0);
      if (bytesRead !== LENGTH_PREFIX_BYTES) return null;
      const length = prefix.readUInt32BE();
      if (length === 0 || length > METADATA_ENVELOPE_MAX_BYTES) return null;
      const envelope = Buffer.alloc(length);
      const read = await handle.read(envelope, 0, length, LENGTH_PREFIX_BYTES);
      if (read.bytesRead !== length) return null;
      return { envelope, contentOffset: LENGTH_PREFIX_BYTES + length };
    } finally {
      await handle.close();
    }
  };

  const readMetadata = async (
    scopeId: string,
    name: string,
  ): Promise<WorkflowAttachmentMetadata | null> => {
    if (!BLOB_NAME.test(name)) return null;
    const owner = await options.ownerOf(scopeId);
    if (owner === null) return null;
    const vault = await options.vault();
    let found: Awaited<ReturnType<typeof readMetadataEnvelope>>;
    try {
      found = await readMetadataEnvelope(join(scopeDir(scopeId), name));
    } catch (error) {
      if (isMissingRecord(error)) return null;
      throw error;
    }
    if (!found) return null;
    const blobId = name.slice(0, -BLOB_EXTENSION.length);
    try {
      const plaintext = await vault.open(
        'attachment',
        aad(scopeId, owner, blobId, 'metadata'),
        found.envelope,
      );
      return parseMetadata(plaintext.toString('utf8'));
    } catch (error) {
      if (isUnreadableRecord(error)) return null;
      throw error;
    }
  };

  const store: WorkflowAttachmentStore = {
    scopeDir,
    blobPath(scopeId, name) {
      if (!BLOB_NAME.test(name))
        throw new Error('Not a workflow attachment name.');
      return join(scopeDir(scopeId), name);
    },
    importBytes,
    async importFile(scopeId, path) {
      const bytes = await readBoundedFile(path, WORKFLOW_ATTACHMENT_MAX_BYTES);
      return importBytes(scopeId, { filename: path, bytes });
    },
    async copyToScope(sourceScopeId, destinationScopeId, name) {
      const sourceOwner = await requireOwner(sourceScopeId);
      const destinationOwner = await requireOwner(destinationScopeId);
      if (sourceOwner !== destinationOwner)
        throw new WorkflowAttachmentScopeUnavailableError();

      // A source that is missing, unreadable or not a file is unavailable,
      // so a migration keeps its history and can retry the copy.
      const source = await store
        .read(sourceScopeId, name)
        .catch((error: unknown) => {
          if (
            error instanceof AttachmentSourceNotFileError ||
            (isRecord(error) &&
              (error.code === 'EACCES' || error.code === 'EPERM'))
          )
            return null;
          throw error;
        });
      if (!source) throw new WorkflowSourceAttachmentUnavailableError();

      try {
        await writeBlob(
          destinationScopeId,
          destinationOwner,
          name.slice(0, -BLOB_EXTENSION.length),
          source.metadata,
          source.bytes,
        );
      } catch (error) {
        if (!isRecord(error) || error.code !== 'EEXIST') throw error;
        const existing = await store.read(destinationScopeId, name);
        if (
          !existing ||
          JSON.stringify(existing.metadata) !==
            JSON.stringify(source.metadata) ||
          !existing.bytes.equals(source.bytes)
        ) {
          throw new Error(
            'The destination workflow attachment differs from its source.',
          );
        }
        // A previous write can be installed but still need a directory flush.
        await syncDirectory(scopeDir(destinationScopeId));
      }
    },
    async list(scopeId) {
      let names: string[];
      try {
        names = await readdir(scopeDir(scopeId));
      } catch (error) {
        if (isRecord(error) && error.code === 'ENOENT') return [];
        throw error;
      }
      const entries: WorkflowAttachmentEntry[] = [];
      for (const name of names) {
        let metadata: WorkflowAttachmentMetadata | null;
        try {
          metadata = await readMetadata(scopeId, name);
        } catch (error) {
          // A record removed while listing is simply gone.
          if (isMissingRecord(error)) continue;
          throw error;
        }
        if (metadata)
          entries.push({
            name,
            sizeBytes: metadata.sizeBytes,
            createdAt: metadata.createdAt,
          });
      }
      return entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },
    readMetadata,
    async read(scopeId, name) {
      if (!BLOB_NAME.test(name)) return null;
      const owner = await options.ownerOf(scopeId);
      if (owner === null) return null;
      const vault = await options.vault();
      const path = join(scopeDir(scopeId), name);
      const blobId = name.slice(0, -BLOB_EXTENSION.length);
      let file: Buffer;
      try {
        file = await readBoundedFile(path, BLOB_MAX_BYTES);
      } catch (error) {
        if (
          error instanceof WorkflowAttachmentTooLargeError ||
          isMissingRecord(error)
        )
          return null;
        throw error;
      }
      if (file.byteLength < LENGTH_PREFIX_BYTES) return null;
      const length = file.readUInt32BE();
      const contentOffset = LENGTH_PREFIX_BYTES + length;
      if (
        length === 0 ||
        length > METADATA_ENVELOPE_MAX_BYTES ||
        contentOffset >= file.byteLength
      )
        return null;
      try {
        const metadata = parseMetadata(
          (
            await vault.open(
              'attachment',
              aad(scopeId, owner, blobId, 'metadata'),
              file.subarray(LENGTH_PREFIX_BYTES, contentOffset),
            )
          ).toString('utf8'),
        );
        if (!metadata) return null;
        const bytes = await vault.open(
          'attachment',
          aad(scopeId, owner, blobId, 'content'),
          file.subarray(contentOffset),
        );
        if (bytes.byteLength !== metadata.sizeBytes) return null;
        return { metadata, bytes };
      } catch (error) {
        if (isUnreadableRecord(error)) return null;
        throw error;
      }
    },
  };
  return store;
}

let ownerResolverForTesting:
  | ((scopeId: string) => Promise<string | null>)
  | null = null;

/** Tests pin scope owners without the OS-secured registry. */
export function setWorkflowAttachmentOwnersForTesting(
  resolver: ((scopeId: string) => Promise<string | null>) | null,
): void {
  ownerResolverForTesting = resolver;
}

async function registryOwner(scopeId: string): Promise<string | null> {
  if (ownerResolverForTesting) return ownerResolverForTesting(scopeId);
  const scope = await getWorkflowChatRegistry().getWorkflowChatScope(scopeId);
  return scope ? serializeWorkspaceContext(scope.owner) : null;
}

const appStore = createWorkflowAttachmentStore({
  root: getWorkflowAssistantAttachmentsDir,
  dataRoot: getDataDir,
  vault: getChatScopeSealedStorage,
  ownerOf: registryOwner,
});

/** The app's store, on the current data directory and main's vault. */
export function getWorkflowAttachmentStore(): WorkflowAttachmentStore {
  return appStore;
}
