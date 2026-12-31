// Whole-file chat storage records for one scope: the manifest, the index
// files, the checkpoint marker and anchors, and the metadata journal. Every
// scope keeps its plaintext JSON bytes except a workflow assistant scope,
// whose records are sealed under the workflow vault's transcript key
// (workflow assistant history plan, phase 01d1).

import { open as openFile, readFile, stat } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import {
  isLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
  WORKFLOW_ASSISTANT_CHAT_ROOT_NAME,
} from '@canopy/protocol/chat-targets';
import {
  recordChatStorageFileSync,
  recordChatStorageFileWrite,
} from '../chat-storage-activity';
import {
  writeJsonValuesCooperatively,
  type CooperativeJsonWriteOptions,
} from './cooperative-json';
import {
  emptyChatInstallSlot,
  installIntoChatSlot,
  type ChatInstallSlot,
} from '../install-slot';

/** Resolves the workflow assistant root under the host's current data directory. */
export type ChatScopeRootResolver = () => string;

/**
 * A different resolver is already live. The live one is never replaced: the
 * resolver decides which scopes are sealed, so a replacement would send one
 * host's sealed-scope writes to another host's data root.
 */
export class ChatScopeRootResolverConflictError extends Error {
  readonly code = 'chat_scope_root_resolver_conflict';

  constructor() {
    super('A different chat scope root resolver is already installed');
    this.name = 'ChatScopeRootResolverConflictError';
  }
}

const scopeRootSlot: ChatInstallSlot<ChatScopeRootResolver> =
  emptyChatInstallSlot<ChatScopeRootResolver>();

/**
 * The host supplies the canonical root for its current data directory, once,
 * as `installIntoChatSlot` does: a different resolver while one is live
 * throws `ChatScopeRootResolverConflictError`. Returns the uninstall handle.
 */
export function installChatScopeRootResolver(
  resolveRoot: ChatScopeRootResolver,
): () => void {
  return installIntoChatSlot(scopeRootSlot, resolveRoot, {
    conflict: () => new ChatScopeRootResolverConflictError(),
  });
}

/**
 * A scope id whose chat storage is sealed. Only workflow assistant scopes
 * qualify, and no build before phase 01d1 ever created one.
 */
export function isSealedChatScopeId(scopeId: string): boolean {
  return (
    isWorkflowAssistantScopeId(scopeId) ||
    isLegacyWorkflowArchiveScopeId(scopeId)
  );
}

/** Whether one scope's records are sealed, and the scope id they authenticate. */
export interface ChatScopeSealing {
  readonly scopeId: string;
  readonly sealed: boolean;
}

/**
 * A scope is sealed only when both its id is a workflow assistant scope id and
 * it lives in the workflow assistant root itself, as the installed resolver names it.
 * An ordinary worktree whose id happens to match keeps its plaintext storage
 * where it is, even in a workspace folder of the same name.
 */
export function chatScopeSealing(
  workspaceRoot: string,
  scopeId: string,
): ChatScopeSealing {
  return {
    scopeId,
    sealed: isSealedChatScope(workspaceRoot, scopeId),
  };
}

/**
 * Whether a scope's chat storage is sealed, the same test as
 * `chatScopeSealing`. A utility worker, which can open no sealed record and
 * doesn't resolve the data directory, passes the workflow assistant root main
 * handed it; the root is only resolved for a workflow assistant scope id.
 */
export function isSealedChatScope(
  workspaceRoot: string,
  scopeId: string,
  workflowAssistantChatsDir?: string,
): boolean {
  if (!isSealedChatScopeId(scopeId)) return false;
  const root = resolve(workspaceRoot);
  const canonicalRoot =
    workflowAssistantChatsDir ?? scopeRootSlot.installed?.();
  // Hosts without a resolver still recognize the reserved root.
  return canonicalRoot === undefined
    ? basename(root) === WORKFLOW_ASSISTANT_CHAT_ROOT_NAME
    : root === resolve(canonicalRoot);
}

/** The same, from a scope's `chat-storage-v2/<scopeId>` directory or a staging copy beside it. */
export function chatScopeSealingForDirectory(
  directory: string,
  scopeId: string,
): ChatScopeSealing {
  return chatScopeSealing(dirname(dirname(directory)), scopeId);
}

/**
 * The same, from a scope's `transcripts` directory: `<scopeDirectory>/transcripts`,
 * where the scope directory may be a `<scopeId>.staging-<id>` copy. A
 * transcripts root anywhere else names no sealed scope.
 */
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

/**
 * Names one whole-file record. `fileName` is the record's final name, never a
 * temporary or staged copy's, so a renamed file still opens.
 */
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

/**
 * OS secure storage could not be used, which may clear, unlike a record that
 * fails to authenticate. Read by name so callers need not load the vault.
 */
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

// Electron main registers the app's sealed storage when it builds the chat
// state service. Chat storage is also bundled into utility workers, which
// can't load OS secure storage; there no provider is registered, and a sealed
// record fails closed.
let mainProvider: SealedStorageProvider | null = null;
let testStorage: ChatScopeSealedStorage | null = null;

/** Called once by Electron main with the app's sealed storage. */
export function setChatScopeSealedStorageProvider(
  next: SealedStorageProvider | null,
): void {
  mainProvider = next;
}

/** Tests inject sealed storage over a fake OS secure storage port. */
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

/**
 * A delta journal frame's payload for a sealed scope: an envelope of the
 * record's JSON whose AAD binds the scope id and the frame's byte offset in
 * its journal, its sequence there. Frames are never moved, so an offset
 * never changes once written. Callers use these only for a sealed scope.
 */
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

/**
 * Seals and opens the committed rows of one chat's transcript lines for a
 * sealed scope (phase 01d3a). Each stored line is the base64 of an envelope
 * of the row's exact JSON text; lines stay newline-delimited, so byte offsets,
 * locators and torn-append completion work on the stored lines unchanged.
 * Row digests stay over the JSON, never over the stored line.
 */
export interface ChatTranscriptRowCodec {
  /** The stored line, without its newline, for row JSON starting at `startOffset`. */
  seal(startOffset: number, json: string): Promise<string>;
  /** The row JSON of the stored line, without its newline, at `startOffset`. */
  open(startOffset: number, line: Uint8Array): Promise<Buffer>;
  /** The longest stored line a row within `rowLimit` JSON bytes can need. */
  lineLimit(rowLimit: number): number;
}

// `CWF1\0`, the IV and the tag around the ciphertext; see workflow-sealed-storage.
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
      // Only the canonical encoding of an envelope is a stored row, so no
      // other bytes decode to the same row.
      if (envelope.toString('base64') !== text)
        throw new Error('Sealed transcript row is not base64');
      return (await provider()).open('transcript', aad(startOffset), envelope);
    },
    lineLimit(rowLimit) {
      return sealedTranscriptLineLength(rowLimit);
    },
  };
}

/**
 * The row codec of a chat's committed log, `transcripts/<chatId>.jsonl`, and
 * of the staged `.append.tmp` and `.rewrite.tmp` files whose lines land at the
 * same offsets in it; `undefined` for a scope that is not sealed. AAD:
 * `{ purpose: 'chat-transcript-record', scopeId, chatId, startOffset }`, where
 * `startOffset` is the line's byte offset in the committed log, so a row moved
 * to another offset, chat or scope fails to authenticate.
 */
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

/**
 * The row codec of a temporary file of rows that never becomes a committed
 * log itself: a version 2 transaction payload or a delta journal checkpoint's
 * staged rows. AAD: `{ purpose: 'chat-transcript-staged-row', scopeId, chatId,
 * file, startOffset }`, where `file` names the staged file (for example
 * `pending-transcripts/<txId>/<index>.jsonl`) and `startOffset` is the line's
 * byte offset in it. `undefined` for a scope that is not sealed.
 */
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

/**
 * The line codecs of a chat's active sidecar, `transcripts/<chatId>.active.json`
 * (phase 01d3b). Every write is a new snapshot with a fresh random id, which
 * its sealed header names. The header line, at offset 0, has AAD `{ purpose:
 * 'chat-transcript-active-row', scopeId, chatId, startOffset: 0 }`; each
 * record line adds the snapshot: `{ ..., startOffset, snapshot }`, where
 * `startOffset` is the line's byte offset in the sidecar. Artifact
 * maintenance's resumable byte cursors therefore keep naming stored lines,
 * and a line of another snapshot, chat or scope, or at another offset, fails
 * to authenticate, even where an equal-length rewrite puts it at the same
 * offset. A sidecar is written to a temporary file and renamed, so its
 * offsets never move within a snapshot.
 */
export interface ChatActiveSidecarCodec {
  /** The header line's codec, which a reader opens to learn the snapshot. */
  readonly header: ChatTranscriptRowCodec;
  /** Every line of one snapshot: its header at offset 0, its records after. */
  snapshot(snapshot: string): ChatTranscriptRowCodec;
}

/** `undefined` for a scope that is not sealed. */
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

/**
 * A chat's sparse index or turn index, `transcripts/<chatId>.index.json` or
 * `transcripts/<chatId>.turns.json`, as a whole-file record (phase 01d3b). The
 * record's file name is its path under the scope directory, so a copy from
 * another chat or scope fails to authenticate.
 */
export function chatTranscriptIndexRecord(
  scope: ChatScopeSealing,
  chatId: string,
  extension: 'index.json' | 'turns.json',
): ChatScopeRecord {
  return chatIndexRecord(scope, `transcripts/${chatId}.${extension}`);
}

/**
 * One message locator, `transcripts/message-index/<chatId>/<name>`, as a
 * whole-file record (phase 01d3b). `name` is the locator's final name,
 * `<sha256(messageId)>.json`, even while it is written into a temporary
 * directory that is renamed into place.
 */
export function chatMessageLocatorRecord(
  scope: ChatScopeSealing,
  chatId: string,
  name: string,
): ChatScopeRecord {
  return chatIndexRecord(scope, `transcripts/message-index/${chatId}/${name}`);
}

/**
 * The row codec of a delegation child stream's committed log,
 * `transcripts/delegations/<parentChatId>/v2/<streamKey>/transcript.jsonl`,
 * and of its staged appends, whose lines land at the same offsets (phase
 * 01d3c). AAD: `{ purpose: 'chat-delegation-stream-record', scopeId, chatId:
 * parentChatId, streamKey, startOffset }`. Its own purpose keeps a child row
 * from ever opening as a primary chat's, and the parent and stream key keep
 * it from opening in another stream. `undefined` for a scope that is not
 * sealed.
 */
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

/**
 * The line codecs of a child stream's open rows, its `transcript.active.json`,
 * snapshot-bound as a primary chat's sidecar is: AAD `{ purpose:
 * 'chat-delegation-stream-active-row', scopeId, chatId: parentChatId,
 * streamKey, startOffset[, snapshot] }`. `undefined` for a scope that is not
 * sealed.
 */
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

/**
 * A whole-file record under a scope's `transcripts/delegations/` directory:
 * a child stream's index, turn index, sequence index or descriptor, a
 * parent's stream registry and its locator, or the stream catalog (phase
 * 01d3c); or a delegation result registry's manifest, head, checkpoint or
 * locator (phase 01d3d). `relativePath` is the file's path under the `transcripts`
 * directory, such as `delegations/<parent>/v2/<streamKey>/descriptor.json`,
 * so a record moved to another stream, parent or scope fails to
 * authenticate.
 */
export function chatDelegationFileRecord(
  scope: ChatScopeSealing,
  relativePath: string,
): ChatScopeRecord {
  return chatIndexRecord(scope, `transcripts/${relativePath}`);
}

/**
 * The row codec of one segment of a chat's delegation result registry,
 * `transcripts/delegations/<chatId>/registry/<owner>/segments/<segment>.jsonl`,
 * which is appended to in place and read by offset (phase 01d3d). AAD: `{
 * purpose: 'chat-delegation-registry-record', scopeId, chatId, file,
 * startOffset }`, where `file` is the segment's path under the scope
 * directory, naming its owner and segment, and `startOffset` is the line's
 * byte offset in it. A record moved to another offset, segment, owner, chat
 * or scope fails to authenticate; the owner's sealed head, which records the
 * committed count and digest chain, refuses a dropped or truncated tail.
 * `undefined` for a scope that is not sealed.
 */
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

/**
 * Plaintext bytes in each sealed chunk of a transcript artifact (phase 01d4).
 * A range read opens only the chunks it touches: a tool output page, at most
 * 64 KiB plus its look-ahead and look-back, spans at most three.
 */
export const SEALED_CHAT_ARTIFACT_CHUNK_BYTES = 64 * 1024;

/** Seals and opens the chunks of one sealed artifact file, by index. */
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

/**
 * The chunk codec of a stored transcript artifact,
 * `transcripts/tool-output/<chatId>/<artifactId>.txt` or
 * `transcripts/visuals/<chatId>/<artifactId>.html` (phase 01d4); `undefined`
 * for a scope that is not sealed. The file is the artifact's plaintext cut
 * into {@link SEALED_CHAT_ARTIFACT_CHUNK_BYTES} chunks, each an envelope, at
 * least one even for an empty artifact. AAD: `{ purpose: 'chat-artifact',
 * scopeId, chatId, family, artifactId, byteLength, chunk, chunks }`, where
 * `artifactId` and `byteLength` are the reference's, over the plaintext,
 * `chunk` is the chunk's index and `chunks` their count. An artifact moved to
 * another chat, scope, family or artifact id fails to authenticate, as does a
 * chunk moved to another index, and a file missing its last chunks has the
 * wrong length.
 */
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

/**
 * The chunk codec of a temporary file that stages a streamed artifact body
 * before its content address is known. AAD: `{ purpose:
 * 'chat-artifact-staged', scopeId, chatId, file, chunk }`, where `file` is
 * the staging file's name. Such a chunk never opens as an artifact's.
 * `undefined` for a scope that is not sealed.
 */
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

/** Chunks in a sealed artifact of `byteLength` plaintext bytes: at least one. */
export function sealedChatArtifactChunkCount(byteLength: number): number {
  return Math.max(1, Math.ceil(byteLength / SEALED_CHAT_ARTIFACT_CHUNK_BYTES));
}

/** The stored length of a sealed artifact of `byteLength` plaintext bytes. */
export function sealedChatArtifactStoredLength(byteLength: number): number {
  return (
    byteLength +
    sealedChatArtifactChunkCount(byteLength) * ROW_ENVELOPE_OVERHEAD
  );
}

/** The stored length of a sealed transcript line, without its newline. */
export function sealedTranscriptLineLength(jsonBytes: number): number {
  return Math.ceil((jsonBytes + ROW_ENVELOPE_OVERHEAD) / 3) * 4;
}

/**
 * A sealed record that is not an envelope or fails to authenticate, as
 * opposed to OS secure storage that could not be used. Read by name so callers
 * need not load the vault.
 */
export function isChatScopeRecordRejected(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== 'WorkflowSealedStorageError')
    return false;
  const code: unknown = Reflect.get(error, 'code');
  return code === 'envelope_invalid' || code === 'authentication_failed';
}

/**
 * The text of a derived record that the transcript log rebuilds from its
 * committed rows when unreadable: a sparse index, a turn index or a message
 * locator. For every other scope this is `readFile(path, 'utf8')`. A sealed
 * record that fails to authenticate throws a `SyntaxError`, as a torn
 * plaintext file fails to parse, so it is rebuilt from the authenticated log
 * and never trusted; a missing file and unavailable secure storage throw as
 * they are.
 */
export async function readChatScopeDerivedRecordText(
  record: ChatScopeRecord,
  path: string,
): Promise<string> {
  if (!record.scope.sealed) return readFile(path, 'utf8');
  const bytes = await readFile(path);
  try {
    return await open(record, bytes);
  } catch (error) {
    if (isChatScopeRecordRejected(error))
      throw new SyntaxError('Sealed chat record failed to authenticate');
    throw error;
  }
}

/** A codec for lines read from a file whose offset 0 lands at `base` in the log. */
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

/**
 * The most bytes a record whose text is within `textLimit` bytes can store:
 * `textLimit` for every other scope, plus an envelope's fixed overhead for a
 * sealed one. A reader bounds the stored file by this and the opened text by
 * `textLimit`.
 */
export function chatScopeRecordStoredLimit(
  record: ChatScopeRecord,
  textLimit: number,
): number {
  return record.scope.sealed ? textLimit + ROW_ENVELOPE_OVERHEAD : textLimit;
}

/** A record's text as the bytes to store: the text itself, or its envelope. */
export async function encodeChatScopeRecordText(
  record: ChatScopeRecord,
  text: string,
): Promise<Buffer> {
  return record.scope.sealed ? seal(record, text) : Buffer.from(text);
}

/**
 * A record's text. Errors, including a missing file, are the read's; a
 * sealed record that fails to authenticate throws without any plaintext.
 */
export async function readChatScopeRecordText(
  record: ChatScopeRecord,
  path: string,
): Promise<string> {
  if (!record.scope.sealed) return readFile(path, 'utf8');
  return decodeChatScopeRecordText(record, await readFile(path));
}

/** The text of a record's stored bytes, already read by the caller. */
export async function decodeChatScopeRecordText(
  record: ChatScopeRecord,
  bytes: Buffer,
): Promise<string> {
  if (!record.scope.sealed) return bytes.toString('utf8');
  // Even an empty sealed record is an envelope, so truncating a file can't
  // pass for a cleared one; open refuses anything that isn't an envelope.
  return open(record, bytes);
}

/**
 * The exact bytes of a record's stored bytes: themselves for every other
 * scope, the opened envelope for a sealed one.
 */
export async function decodeChatScopeRecordBytes(
  record: ChatScopeRecord,
  bytes: Buffer,
): Promise<Buffer> {
  if (!record.scope.sealed) return bytes;
  return (await provider()).open('transcript', recordAad(record), bytes);
}

/**
 * Whether a record holds no text: a zero-length file for every other scope,
 * an authenticated empty envelope for a sealed one. A cleared metadata
 * journal is tested this way.
 */
export async function isChatScopeRecordEmpty(
  record: ChatScopeRecord,
  path: string,
): Promise<boolean> {
  if (!record.scope.sealed) return (await stat(path)).size === 0;
  return (await readChatScopeRecordText(record, path)) === '';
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

/**
 * One value as the bytes to store: its JSON for every other scope, an
 * envelope of that JSON for a sealed scope.
 */
export async function encodeChatScopeRecord(
  record: ChatScopeRecord,
  value: unknown,
): Promise<Buffer> {
  const text = JSON.stringify(value);
  if (text === undefined) throw new Error('Chat record is not serializable');
  return record.scope.sealed ? seal(record, text) : Buffer.from(text);
}

/**
 * Writes `values` to `path` exactly as `writeJsonValuesCooperatively` does for
 * every other scope. A sealed scope writes and syncs one envelope of the same
 * text, empty text included; it never appends, because two envelopes in one
 * file can't be read. The caller renames and syncs the directory as before.
 */
export async function writeChatScopeRecordValues(
  record: ChatScopeRecord,
  path: string,
  values: readonly unknown[],
  options: CooperativeJsonWriteOptions,
): Promise<number> {
  if (!record.scope.sealed)
    return writeJsonValuesCooperatively(path, values, options);
  if (options.append)
    throw new Error('A sealed chat record is never appended to');
  const envelope = await seal(record, serialize(values, options));
  const handle = await openFile(path, 'w');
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

/** Shares main's registered vault with sealed audit sidecars. */
export function getChatScopeSealedStorage(): Promise<ChatScopeSealedStorage> {
  return provider();
}
