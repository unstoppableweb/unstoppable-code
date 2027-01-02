import { Buffer } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { CanopyOperationError } from '@canopy/core-runtime';
import { ChatAttachmentPreviewError } from '@canopy/core-runtime/node/chat/attachment-preview';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import type { DaemonWorkflowRecordSealerFactory } from '@canopy/core-runtime/node/vault/workflow-vault-keys';
import {
  WORKFLOW_CHAT_REGISTRY_AAD,
  WORKFLOW_CHAT_REGISTRY_FILE,
  workflowAttachmentBlobMaxBytes,
} from '@canopy/core-runtime/node/workflow/attachment-blobs';
import type { WorkflowRecordSealer } from '@canopy/core-runtime/node/workflow/sealed-records';
import type { DaemonWorkspaceContextStore } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import {
  isSameWorkspaceContext,
  parseWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { openAttachmentNoFollow } from './chat-host-attachment-open';
import {
  DerivedChatStorageConfinementTransientError,
  isTransientConfinementFsError,
} from './chat-host-reads';
import { chatStorageRefusalIn } from './chat-storage-refusals';

export interface DaemonWorkflowAttachmentAccess {
  readonly sealer: DaemonWorkflowRecordSealerFactory;
  readonly workspaceContext: Pick<DaemonWorkspaceContextStore, 'get'>;
}

export interface DaemonWorkflowStore {
  readonly dataRoot: string;
  readonly access: DaemonWorkflowAttachmentAccess;
}

export interface WorkflowOwnerCheck {
  readonly owner: string;
  readonly revision: number;
  readonly accountEpoch: number;
}

export const tryAgain = (message: string): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'unavailable',
    message,
    retry: { kind: 'same_request', delayMs: 1_000 },
  });

const codeOf = (error: unknown): unknown =>
  isRecord(error) ? error.code : undefined;

const isMissing = (error: unknown): boolean =>
  ['ENOENT', 'ENOTDIR'].includes(String(codeOf(error)));

const isDenied = (error: unknown): boolean =>
  hostOperatingSystem() !== 'win32' &&
  ['EACCES', 'EPERM'].includes(String(codeOf(error)));

export const isPassing = (error: unknown): boolean =>
  chatStorageRefusalIn(error) instanceof
    DerivedChatStorageConfinementTransientError ||
  isTransientConfinementFsError(error);

const busy = (): CanopyOperationError =>
  tryAgain('The attachment file cannot be read right now.');

export const fileFault = (error: unknown): Error =>
  isPassing(error) ? busy() : new ChatAttachmentPreviewError('refused');

interface ActiveWorkflowEntry {
  readonly owner: string;
  readonly locator: unknown;
}

function activeEntryOf(
  text: string,
  scopeId: string,
): ActiveWorkflowEntry | null {
  const file: unknown = JSON.parse(text);
  if (!isRecord(file) || file.version !== 1 || !isRecord(file.scopes))
    return null;
  const entry = Object.prototype.hasOwnProperty.call(file.scopes, scopeId)
    ? file.scopes[scopeId]
    : undefined;
  return isRecord(entry) &&
    entry.scopeId === scopeId &&
    entry.state === 'active' &&
    typeof entry.owner === 'string'
    ? { owner: entry.owner, locator: entry.locator }
    : null;
}

function activeOwnerOf(text: string, scopeId: string): string | null {
  const entry = activeEntryOf(text, scopeId);
  return entry !== null &&
    (entry.locator === null ||
      (isRecord(entry.locator) && entry.locator.kind !== 'library'))
    ? entry.owner
    : null;
}

async function readWorkflowRegistry(
  dataRoot: string,
  sealer: WorkflowRecordSealer,
): Promise<string> {
  let envelope: Buffer;
  try {
    envelope = await readFile(join(dataRoot, WORKFLOW_CHAT_REGISTRY_FILE));
  } catch (error) {
    throw fileFault(error);
  }
  return sealer
    .open('metadata', WORKFLOW_CHAT_REGISTRY_AAD, envelope)
    .toString('utf8');
}

export async function isActiveLibraryWithOwnArchive(
  dataRoot: string,
  sealer: DaemonWorkflowRecordSealerFactory,
  libraryScopeId: string,
  archiveScopeId: string,
): Promise<boolean> {
  const registry = await readWorkflowRegistry(dataRoot, await sealer());
  const library = activeEntryOf(registry, libraryScopeId);
  const archive = activeEntryOf(registry, archiveScopeId);
  return (
    isRecord(library?.locator) &&
    library.locator.kind === 'library' &&
    archive?.locator === null &&
    archive.owner === library.owner
  );
}

export async function checkWorkflowOwner(
  { dataRoot, access }: DaemonWorkflowStore,
  sealer: WorkflowRecordSealer,
  scopeId: string,
): Promise<WorkflowOwnerCheck> {
  const owner = activeOwnerOf(
    await readWorkflowRegistry(dataRoot, sealer),
    scopeId,
  );
  const recorded = owner === null ? null : parseWorkspaceContext(owner);
  const selected = await access.workspaceContext.get();
  if (selected.accountEpoch === 0)
    throw tryAgain('The selected organization is not known yet.');
  if (
    owner === null ||
    recorded === null ||
    !isSameWorkspaceContext(recorded, selected.context)
  )
    throw new ChatAttachmentPreviewError('refused');
  const { revision, accountEpoch } = selected;
  return { owner, revision, accountEpoch };
}

export async function readSealedAttachment(
  folder: string,
  name: string,
  maxContentBytes: number,
): Promise<Buffer> {
  let opened;
  try {
    opened = await openAttachmentNoFollow(join(folder, name), {
      paths: [folder],
    });
  } catch (error) {
    if (isMissing(error)) throw new ChatAttachmentPreviewError('missing');
    if (isDenied(error)) throw new ChatAttachmentPreviewError('refused');
    throw fileFault(error);
  }
  const { fileHandle, fileStat } = opened;
  try {
    if (fileStat.size > workflowAttachmentBlobMaxBytes(maxContentBytes))
      throw new ChatAttachmentPreviewError('too-large');
    const buffer = Buffer.alloc(fileStat.size + 1);
    let filled = 0;
    while (filled < buffer.byteLength) {
      const { bytesRead } = await fileHandle
        .read(buffer, filled, buffer.byteLength - filled, filled)
        .catch((error: unknown): never => {
          throw fileFault(error);
        });
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    if (filled !== fileStat.size)
      throw new ChatAttachmentPreviewError('refused');
    return buffer.subarray(0, filled);
  } finally {
    await fileHandle.close();
  }
}
