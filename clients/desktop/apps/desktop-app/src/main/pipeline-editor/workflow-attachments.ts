import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  isUnreadableWorkflowRecord,
  openWorkflowAttachmentBlob,
  parseWorkflowAttachmentMetadata,
  WORKFLOW_ATTACHMENT_EXTENSION,
  WORKFLOW_ATTACHMENT_MAX_BYTES,
  WORKFLOW_ATTACHMENT_METADATA_MAX_BYTES,
  WORKFLOW_ATTACHMENT_NAME,
  WORKFLOW_ATTACHMENT_PREFIX_BYTES,
  workflowAttachmentAad,
  workflowAttachmentBlobMaxBytes,
  type WorkflowAttachmentMetadata,
} from '@canopy/core-runtime/node/workflow/attachment-blobs';
import { remoteControlAttachmentMediaTypeForFilename } from '@canopy/protocol/cloud-attachments';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  createDirectoryDurably,
  syncDirectory,
  writeFileAtomically,
} from '../lib/atomic-file';
import {
  getChatScopeSealedStorage,
  setChatScopeSealedStorageProvider,
} from '../lib/chat-scope-file-codec';
import { getDataDir, getWorkflowAssistantAttachmentsDir } from '../lib/paths';
import { isRecord } from '../lib/type-guards';
import { getWorkflowChatRegistry } from './workflow-chat-registry';
import {
  getWorkflowSealedStorage,
  type WorkflowSealedStorage,
} from './workflow-sealed-storage';

export { WORKFLOW_ATTACHMENT_MAX_BYTES };
export type { WorkflowAttachmentMetadata };

const BLOB_MAX_BYTES = workflowAttachmentBlobMaxBytes(
  WORKFLOW_ATTACHMENT_MAX_BYTES,
);
const ORIGINAL_FILENAME_MAX_LENGTH = 255;

export interface WorkflowAttachmentEntry {
  readonly name: string;
  readonly sizeBytes: number;
  readonly createdAt: string;
}

export interface WorkflowAttachmentSource {
  readonly filename: string;
  readonly bytes: Uint8Array;
}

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

class AttachmentSourceNotFileError extends Error {
  readonly code = 'EISDIR';
  constructor() {
    super('The attachment source is not a file.');
    this.name = 'AttachmentSourceNotFileError';
  }
}

export interface WorkflowAttachmentStore {
  scopeDir(scopeId: string): string;
  blobPath(scopeId: string, name: string): string;
  importBytes(
    scopeId: string,
    source: WorkflowAttachmentSource,
  ): Promise<WorkflowAttachmentEntry>;
  importFile(scopeId: string, path: string): Promise<WorkflowAttachmentEntry>;
  copyToScope(
    sourceScopeId: string,
    destinationScopeId: string,
    name: string,
  ): Promise<void>;
  list(scopeId: string): Promise<WorkflowAttachmentEntry[]>;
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
  readonly dataRoot: () => string;
  readonly vault: () => Promise<WorkflowSealedStorage>;
  readonly ownerOf: (scopeId: string) => Promise<string | null>;
}

function originalFilename(filename: string): string {
  const name = basename(filename.split('\\').join('/')).trim();
  return (name || 'attachment').slice(0, ORIGINAL_FILENAME_MAX_LENGTH);
}

class AttachmentSourceChangedError extends Error {
  constructor() {
    super('The attachment source changed while it was read.');
    this.name = 'AttachmentSourceChangedError';
  }
}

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
      workflowAttachmentAad(scopeId, owner, blobId, 'metadata'),
      JSON.stringify(metadata),
    );
    const contentEnvelope = await vault.seal(
      'attachment',
      workflowAttachmentAad(scopeId, owner, blobId, 'content'),
      bytes,
    );
    const prefix = Buffer.alloc(WORKFLOW_ATTACHMENT_PREFIX_BYTES);
    prefix.writeUInt32BE(metadataEnvelope.byteLength);
    const dir = scopeDir(scopeId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await createDirectoryDurably(dir, { dataRoot: options.dataRoot() });
    const name = `${blobId}${WORKFLOW_ATTACHMENT_EXTENSION}`;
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
      name: `${blobId}${WORKFLOW_ATTACHMENT_EXTENSION}`,
      sizeBytes: metadata.sizeBytes,
      createdAt: metadata.createdAt,
    };
  };

  const readMetadataEnvelope = async (path: string): Promise<Buffer | null> => {
    const handle = await open(path, 'r');
    try {
      const prefix = Buffer.alloc(WORKFLOW_ATTACHMENT_PREFIX_BYTES);
      const { bytesRead } = await handle.read(prefix, 0, prefix.byteLength, 0);
      if (bytesRead !== WORKFLOW_ATTACHMENT_PREFIX_BYTES) return null;
      const length = prefix.readUInt32BE();
      if (length === 0 || length > WORKFLOW_ATTACHMENT_METADATA_MAX_BYTES)
        return null;
      const envelope = Buffer.alloc(length);
      const read = await handle.read(
        envelope,
        0,
        length,
        WORKFLOW_ATTACHMENT_PREFIX_BYTES,
      );
      if (read.bytesRead !== length) return null;
      return envelope;
    } finally {
      await handle.close();
    }
  };

  const readMetadata = async (
    scopeId: string,
    name: string,
  ): Promise<WorkflowAttachmentMetadata | null> => {
    if (!WORKFLOW_ATTACHMENT_NAME.test(name)) return null;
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
    const blobId = name.slice(0, -WORKFLOW_ATTACHMENT_EXTENSION.length);
    try {
      const plaintext = await vault.open(
        'attachment',
        workflowAttachmentAad(scopeId, owner, blobId, 'metadata'),
        found,
      );
      return parseWorkflowAttachmentMetadata(plaintext.toString('utf8'));
    } catch (error) {
      if (isUnreadableWorkflowRecord(error)) return null;
      throw error;
    }
  };

  const store: WorkflowAttachmentStore = {
    scopeDir,
    blobPath(scopeId, name) {
      if (!WORKFLOW_ATTACHMENT_NAME.test(name))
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
          name.slice(0, -WORKFLOW_ATTACHMENT_EXTENSION.length),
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
      if (!WORKFLOW_ATTACHMENT_NAME.test(name)) return null;
      const owner = await options.ownerOf(scopeId);
      if (owner === null) return null;
      const vault = await options.vault();
      const path = join(scopeDir(scopeId), name);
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
      return openWorkflowAttachmentBlob(vault, { scopeId, owner, name }, file);
    },
  };
  return store;
}

let ownerResolverForTesting:
  | ((scopeId: string) => Promise<string | null>)
  | null = null;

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

setChatScopeSealedStorageProvider(getWorkflowSealedStorage);

const appStore = createWorkflowAttachmentStore({
  root: getWorkflowAssistantAttachmentsDir,
  dataRoot: getDataDir,
  vault: getChatScopeSealedStorage,
  ownerOf: registryOwner,
});

export function getWorkflowAttachmentStore(): WorkflowAttachmentStore {
  return appStore;
}
