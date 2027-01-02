import { basename, dirname, resolve } from 'node:path';
import {
  isLegacyWorkflowArchiveScopeId,
  isReadableLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
  WORKFLOW_ASSISTANT_CHAT_ROOT_NAME,
} from '@canopy/protocol/chat-targets';
import {
  recordChatStorageFileSync,
  recordChatStorageFileWrite,
} from '../chat-storage-activity';
import { confinedFsFor, type ConfinedFs } from './confined-fs';
import {
  writeJsonValuesCooperatively,
  type CooperativeJsonWriteOptions,
} from './cooperative-json';
import {
  emptyChatInstallSlot,
  installIntoChatSlot,
  type ChatInstallSlot,
} from '../install-slot';

export type ChatScopeRootResolver = () => string;

export class ChatScopeRootResolverConflictError extends Error {
  readonly code = 'chat_scope_root_resolver_conflict';

  constructor() {
    super('A different chat scope root resolver is already installed');
    this.name = 'ChatScopeRootResolverConflictError';
  }
}

const scopeRootSlot: ChatInstallSlot<ChatScopeRootResolver> =
  emptyChatInstallSlot<ChatScopeRootResolver>();

export function installChatScopeRootResolver(
  resolveRoot: ChatScopeRootResolver,
): () => void {
  return installIntoChatSlot(scopeRootSlot, resolveRoot, {
    conflict: () => new ChatScopeRootResolverConflictError(),
  });
}

export function isSealedChatScopeId(scopeId: string): boolean {
  return (
    isWorkflowAssistantScopeId(scopeId) ||
    isLegacyWorkflowArchiveScopeId(scopeId)
  );
}

export interface ChatScopeSealing {
  readonly scopeId: string;
  readonly sealed: boolean;
}

interface PermitScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export class WorkflowLibraryArchivePermit {
  private constructor(
    private readonly sourceScopeId: string,
    private readonly archiveScopeId: string,
  ) {}

  public static issue(
    source: PermitScope,
    archive: PermitScope,
  ): WorkflowLibraryArchivePermit {
    if (
      source.projectId !== PIPELINE_EDITOR_PROJECT_ID ||
      archive.projectId !== PIPELINE_EDITOR_PROJECT_ID ||
      !isWorkflowAssistantScopeId(source.worktreeId) ||
      !isReadableLegacyWorkflowArchiveScopeId(archive.worktreeId)
    )
      throw new Error(
        'Only a workflow Library is resealed, and only for its archive',
      );
    return new WorkflowLibraryArchivePermit(
      source.worktreeId,
      archive.worktreeId,
    );
  }

  public allows(source: ChatScopeSealing, archive: ChatScopeSealing): boolean {
    return (
      source.sealed &&
      archive.sealed &&
      source.scopeId === this.sourceScopeId &&
      archive.scopeId === this.archiveScopeId
    );
  }
}

export function mayCopySealedContent(
  source: ChatScopeSealing,
  destination: ChatScopeSealing,
  permit?: WorkflowLibraryArchivePermit,
): boolean {
  if (!source.sealed && !destination.sealed) return true;
  if (source.sealed && destination.sealed)
    return (
      source.scopeId === destination.scopeId ||
      permit?.allows(source, destination) === true
    );
  return false;
}

export function chatScopeSealing(
  workspaceRoot: string,
  scopeId: string,
): ChatScopeSealing {
  return {
    scopeId,
    sealed: isSealedChatScope(workspaceRoot, scopeId),
  };
}

export function isSealedChatScope(
  workspaceRoot: string,
  scopeId: string,
  workflowAssistantChatsDir?: string,
): boolean {
  if (!isSealedChatScopeId(scopeId)) return false;
  const root = resolve(workspaceRoot);
  const canonicalRoot =
    workflowAssistantChatsDir ?? scopeRootSlot.installed?.();
  return canonicalRoot === undefined
    ? basename(root) === WORKFLOW_ASSISTANT_CHAT_ROOT_NAME
    : root === resolve(canonicalRoot);
}

export function chatScopeSealingForDirectory(
  directory: string,
  scopeId: string,
): ChatScopeSealing {
  return chatScopeSealing(dirname(dirname(directory)), scopeId);
}

export function chatScopeSealingForTranscriptsRoot(
  root: string,
): ChatScopeSealing {
  const scopeDirectory = dirname(root);
  const name = basename(scopeDirectory);
  const staging = name.indexOf('.staging-');
  return chatScopeSealingForDirectory(
    scopeDirectory,
    staging === -1 ? name : name.slice(0, staging),
  );
}

export type ChatScopeRecord =
  | { readonly kind: 'manifest'; readonly scope: ChatScopeSealing }
  | {
      readonly kind: 'index';
      readonly scope: ChatScopeSealing;
      readonly fileName: string;
    };

export function chatManifestRecord(scope: ChatScopeSealing): ChatScopeRecord {
  return { kind: 'manifest', scope };
}

export function chatIndexRecord(
  scope: ChatScopeSealing,
  fileName: string,
): ChatScopeRecord {
  return { kind: 'index', scope, fileName };
}

export function isChatScopeSecureStorageUnavailable(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
    if (
      current.name === 'WorkflowSealedStorageError' &&
      Reflect.get(current, 'code') === 'secure_storage_unavailable'
    )
      return true;
    current = Reflect.get(current, 'cause');
  }
  return false;
}

export interface WorkflowRecordAad {
  readonly purpose: string;
  readonly [field: string]: string | number;
}

export interface ChatScopeSealedStorage {
  seal(
    purpose: 'transcript',
    aad: WorkflowRecordAad,
    plaintext: Uint8Array | string,
  ): Promise<Buffer>;
  open(
    purpose: 'transcript',
    aad: WorkflowRecordAad,
    envelope: Uint8Array,
  ): Promise<Buffer>;
}

type SealedStorageProvider = () => ChatScopeSealedStorage;

let mainProvider: SealedStorageProvider | null = null;
let testStorage: ChatScopeSealedStorage | null = null;

export function setChatScopeSealedStorageProvider(
  next: SealedStorageProvider | null,
): void {
  mainProvider = next;
}

export function setChatScopeSealedStorageForTesting(
  storage: ChatScopeSealedStorage | null,
): void {
  testStorage = storage;
}

function provider(): Promise<ChatScopeSealedStorage> {
  const storage = testStorage ?? mainProvider?.();
  return storage
    ? Promise.resolve(storage)
    : Promise.reject(
        new Error('Workflow assistant chat storage is not available here'),
      );
}

function recordAad(record: ChatScopeRecord): {
  purpose: string;
  scopeId: string;
  fileName?: string;
} {
  return record.kind === 'manifest'
    ? { purpose: 'chat-manifest', scopeId: record.scope.scopeId }
    : {
        purpose: 'chat-index',
        scopeId: record.scope.scopeId,
        fileName: record.fileName,
      };
}

async function seal(record: ChatScopeRecord, text: string): Promise<Buffer> {
  return (await provider()).seal('transcript', recordAad(record), text);
}

async function open(record: ChatScopeRecord, bytes: Buffer): Promise<string> {
  return (await provider())
    .open('transcript', recordAad(record), bytes)
    .then((plaintext) => plaintext.toString('utf8'));
}

export async function sealChatJournalFrame(
  scope: ChatScopeSealing,
  offset: number,
  plaintext: Buffer,
): Promise<Buffer> {
  return (await provider()).seal(
    'transcript',
    { purpose: 'chat-journal-frame', scopeId: scope.scopeId, sequence: offset },
    plaintext,
  );
}

export async function openChatJournalFrame(
  scope: ChatScopeSealing,
  offset: number,
  payload: Buffer,
): Promise<Buffer> {
  return (await provider()).open(
    'transcript',
    { purpose: 'chat-journal-frame', scopeId: scope.scopeId, sequence: offset },
    payload,
  );
}

export interface ChatTranscriptRowCodec {
  seal(startOffset: number, json: string): Promise<string>;
  open(startOffset: number, line: Uint8Array): Promise<Buffer>;
  lineLimit(rowLimit: number): number;
}

const ROW_ENVELOPE_OVERHEAD = 5 + 12 + 16;

function rowCodec(
  aad: (startOffset: number) => {
    purpose: string;
    [field: string]: string | number;
  },
): ChatTranscriptRowCodec {
  return {
    async seal(startOffset, json) {
      return (await provider())
        .seal('transcript', aad(startOffset), json)
        .then((envelope) => envelope.toString('base64'));
    },
    async open(startOffset, line) {
      const text = Buffer.from(
        line.buffer,
        line.byteOffset,
        line.byteLength,
      ).toString('latin1');
      const envelope = Buffer.from(text, 'base64');
      if (envelope.toString('base64') !== text)
        throw new Error('Sealed transcript row is not base64');
      return (await provider()).open('transcript', aad(startOffset), envelope);
    },
    lineLimit(rowLimit) {
      return sealedTranscriptLineLength(rowLimit);
    },
  };
}

export function chatTranscriptRowCodec(
  scope: ChatScopeSealing,
  chatId: string,
): ChatTranscriptRowCodec | undefined {
  if (!scope.sealed) return undefined;
  return rowCodec((startOffset) => ({
    purpose: 'chat-transcript-record',
    scopeId: scope.scopeId,
    chatId,
    startOffset,
  }));
}

export function chatStagedTranscriptRowCodec(
  scope: ChatScopeSealing,
  chatId: string,
  file: string,
): ChatTranscriptRowCodec | undefined {
  if (!scope.sealed) return undefined;
  return rowCodec((startOffset) => ({
    purpose: 'chat-transcript-staged-row',
    scopeId: scope.scopeId,
    chatId,
    file,
    startOffset,
  }));
}

export interface ChatActiveSidecarCodec {
  readonly header: ChatTranscriptRowCodec;
  snapshot(snapshot: string): ChatTranscriptRowCodec;
}

export function chatActiveSidecarCodec(
  scope: ChatScopeSealing,
  chatId: string,
): ChatActiveSidecarCodec | undefined {
  if (!scope.sealed) return undefined;
  return activeSidecarCodec({
    purpose: 'chat-transcript-active-row',
    scopeId: scope.scopeId,
    chatId,
  });
}

function activeSidecarCodec(identity: {
  purpose: string;
  [field: string]: string;
}): ChatActiveSidecarCodec {
  const header = rowCodec(() => ({ ...identity, startOffset: 0 }));
  return {
    header,
    snapshot(snapshot) {
      const records = rowCodec((startOffset) => ({
        ...identity,
        startOffset,
        snapshot,
      }));
      return {
        seal: (startOffset, json) =>
          startOffset === 0
            ? header.seal(0, json)
            : records.seal(startOffset, json),
        open: (startOffset, line) =>
          startOffset === 0
            ? header.open(0, line)
            : records.open(startOffset, line),
        lineLimit: (rowLimit) => records.lineLimit(rowLimit),
      };
    },
  };
}

export function chatTranscriptIndexRecord(
  scope: ChatScopeSealing,
  chatId: string,
  extension: 'index.json' | 'turns.json',
): ChatScopeRecord {
  return chatIndexRecord(scope, `transcripts/${chatId}.${extension}`);
}

export function chatMessageLocatorRecord(
  scope: ChatScopeSealing,
  chatId: string,
  name: string,
): ChatScopeRecord {
  return chatIndexRecord(scope, `transcripts/message-index/${chatId}/${name}`);
}

export function chatDelegationStreamRowCodec(
  scope: ChatScopeSealing,
  parentChatId: string,
  streamKey: string,
): ChatTranscriptRowCodec | undefined {
  if (!scope.sealed) return undefined;
  return rowCodec((startOffset) => ({
    purpose: 'chat-delegation-stream-record',
    scopeId: scope.scopeId,
    chatId: parentChatId,
    streamKey,
    startOffset,
  }));
}

export function chatDelegationStreamActiveSidecarCodec(
  scope: ChatScopeSealing,
  parentChatId: string,
  streamKey: string,
): ChatActiveSidecarCodec | undefined {
  if (!scope.sealed) return undefined;
  return activeSidecarCodec({
    purpose: 'chat-delegation-stream-active-row',
    scopeId: scope.scopeId,
    chatId: parentChatId,
    streamKey,
  });
}

export function chatDelegationFileRecord(
  scope: ChatScopeSealing,
  relativePath: string,
): ChatScopeRecord {
  return chatIndexRecord(scope, `transcripts/${relativePath}`);
}

export function chatDelegationRegistryRecordCodec(
  scope: ChatScopeSealing,
  chatId: string,
  relativePath: string,
): ChatTranscriptRowCodec | undefined {
  if (!scope.sealed) return undefined;
  return rowCodec((startOffset) => ({
    purpose: 'chat-delegation-registry-record',
    scopeId: scope.scopeId,
    chatId,
    file: `transcripts/${relativePath}`,
    startOffset,
  }));
}

export const SEALED_CHAT_ARTIFACT_CHUNK_BYTES = 64 * 1024;

export interface ChatArtifactChunkCodec {
  seal(index: number, plaintext: Uint8Array): Promise<Buffer>;
  open(index: number, envelope: Uint8Array): Promise<Buffer>;
}

function chunkCodec(
  aad: (index: number) => { purpose: string; [field: string]: string | number },
): ChatArtifactChunkCodec {
  return {
    async seal(index, plaintext) {
      return (await provider()).seal('transcript', aad(index), plaintext);
    },
    async open(index, envelope) {
      return (await provider()).open('transcript', aad(index), envelope);
    },
  };
}

export function chatArtifactChunkCodec(
  scope: ChatScopeSealing,
  chatId: string,
  family: 'tool-output' | 'visual',
  artifact: { readonly artifactId: string; readonly byteLength: number },
): ChatArtifactChunkCodec | undefined {
  if (!scope.sealed) return undefined;
  const chunks = sealedChatArtifactChunkCount(artifact.byteLength);
  return chunkCodec((chunk) => ({
    purpose: 'chat-artifact',
    scopeId: scope.scopeId,
    chatId,
    family,
    artifactId: artifact.artifactId,
    byteLength: artifact.byteLength,
    chunk,
    chunks,
  }));
}

export function chatStagedArtifactChunkCodec(
  scope: ChatScopeSealing,
  chatId: string,
  file: string,
): ChatArtifactChunkCodec | undefined {
  if (!scope.sealed) return undefined;
  return chunkCodec((chunk) => ({
    purpose: 'chat-artifact-staged',
    scopeId: scope.scopeId,
    chatId,
    file,
    chunk,
  }));
}

export function sealedChatArtifactChunkCount(byteLength: number): number {
  return Math.max(1, Math.ceil(byteLength / SEALED_CHAT_ARTIFACT_CHUNK_BYTES));
}

export function sealedChatArtifactStoredLength(byteLength: number): number {
  return (
    byteLength +
    sealedChatArtifactChunkCount(byteLength) * ROW_ENVELOPE_OVERHEAD
  );
}

export function sealedTranscriptLineLength(jsonBytes: number): number {
  return Math.ceil((jsonBytes + ROW_ENVELOPE_OVERHEAD) / 3) * 4;
}

export function isChatScopeRecordRejected(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== 'WorkflowSealedStorageError')
    return false;
  const code: unknown = Reflect.get(error, 'code');
  return code === 'envelope_invalid' || code === 'authentication_failed';
}

export async function readChatScopeDerivedRecordText(
  record: ChatScopeRecord,
  path: string,
  files: ConfinedFs = confinedFsFor(dirname(path)),
): Promise<string> {
  if (!record.scope.sealed) return files.readFile(path, 'utf8');
  const bytes = await files.readFile(path);
  try {
    return await open(record, bytes);
  } catch (error) {
    if (isChatScopeRecordRejected(error))
      throw new SyntaxError('Sealed chat record failed to authenticate');
    throw error;
  }
}

export function shiftedChatTranscriptRowCodec(
  codec: ChatTranscriptRowCodec,
  base: number,
): ChatTranscriptRowCodec {
  return {
    seal: (startOffset, json) => codec.seal(base + startOffset, json),
    open: (startOffset, line) => codec.open(base + startOffset, line),
    lineLimit: (rowLimit) => codec.lineLimit(rowLimit),
  };
}

export function chatScopeRecordStoredLimit(
  record: ChatScopeRecord,
  textLimit: number,
): number {
  return record.scope.sealed ? textLimit + ROW_ENVELOPE_OVERHEAD : textLimit;
}

export async function encodeChatScopeRecordText(
  record: ChatScopeRecord,
  text: string,
): Promise<Buffer> {
  return record.scope.sealed ? seal(record, text) : Buffer.from(text);
}

export async function readChatScopeRecordText(
  record: ChatScopeRecord,
  path: string,
  files: ConfinedFs = confinedFsFor(dirname(path)),
): Promise<string> {
  if (!record.scope.sealed) return files.readFile(path, 'utf8');
  return decodeChatScopeRecordText(record, await files.readFile(path));
}

export async function decodeChatScopeRecordText(
  record: ChatScopeRecord,
  bytes: Buffer,
): Promise<string> {
  if (!record.scope.sealed) return bytes.toString('utf8');
  return open(record, bytes);
}

export async function decodeChatScopeRecordBytes(
  record: ChatScopeRecord,
  bytes: Buffer,
): Promise<Buffer> {
  if (!record.scope.sealed) return bytes;
  return (await provider()).open('transcript', recordAad(record), bytes);
}

export async function isChatScopeRecordEmpty(
  record: ChatScopeRecord,
  path: string,
  files: ConfinedFs = confinedFsFor(dirname(path)),
): Promise<boolean> {
  if (!record.scope.sealed) return (await files.stat(path)).size === 0;
  return (await readChatScopeRecordText(record, path, files)) === '';
}

function serialize(
  values: readonly unknown[],
  options: CooperativeJsonWriteOptions,
): string {
  const separator = options.separator ?? '';
  const rows = values.map((value) => {
    if (options.serializedValues && typeof value === 'string') return value;
    const json = JSON.stringify(value, null, options.pretty ? 2 : undefined);
    if (json === undefined) throw new Error('Chat record is not serializable');
    return json;
  });
  return (
    rows.join(separator) +
    (options.trailingSeparator && rows.length > 0 ? separator : '')
  );
}

export async function encodeChatScopeRecord(
  record: ChatScopeRecord,
  value: unknown,
): Promise<Buffer> {
  const text = JSON.stringify(value);
  if (text === undefined) throw new Error('Chat record is not serializable');
  return record.scope.sealed ? seal(record, text) : Buffer.from(text);
}

export async function writeChatScopeRecordValues(
  record: ChatScopeRecord,
  path: string,
  values: readonly unknown[],
  options: CooperativeJsonWriteOptions,
  files: ConfinedFs = confinedFsFor(dirname(path)),
): Promise<number> {
  if (!record.scope.sealed)
    return writeJsonValuesCooperatively(path, values, { ...options, files });
  if (options.append)
    throw new Error('A sealed chat record is never appended to');
  const envelope = await seal(record, serialize(values, options));
  const handle = await files.open(path, 'w');
  try {
    await handle.writeFile(envelope);
    await handle.sync();
    recordChatStorageFileWrite(path, envelope.byteLength, true);
    recordChatStorageFileSync(path);
  } finally {
    await handle.close();
  }
  return envelope.byteLength;
}

export function getChatScopeSealedStorage(): Promise<ChatScopeSealedStorage> {
  return provider();
}
