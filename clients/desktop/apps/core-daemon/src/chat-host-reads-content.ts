import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { ChatScopePathEscapeError } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import { ChatVisualReadError } from '@canopy/core-runtime/node/chat/state/lib/chat-visual-read-errors';
import { ChatStateRepositoryLoadError } from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { IdentifierValidationError } from '@canopy/core-runtime/node/identifiers';
import { StorageWriteRefusedError } from '@canopy/core-runtime/storage';
import {
  CORE_QUERY_DEFINITIONS,
  CoreChatContentReadResultSchema,
  CoreChatSendReceiptResultSchema,
  type CanopyQueryResult,
  type CoreChatDirectoryEntry,
} from '@canopy/protocol/canopy-core';
import {
  isChatScopeWriterLockError,
  isChatTranscriptInvalidStateError,
} from './chat-host-ports';
import {
  admitChatReadScope,
  assertDerivedChatStorageConfined,
  assertTranscriptSourceServed,
  unservedScope,
  unwrapCauseChain,
} from './chat-host-reads';
import { DaemonRepositoryPortRefusalError } from './chat-repository-port';
import { createDaemonAttachmentPreviewBytes } from './chat-host-attachment-preview';
import type { DaemonChatFileRoots } from './chat-host-file-roots';
import { DaemonWorkspaceScopeUnservedError } from './chat-workspace-port';
import {
  DaemonWorkspacePathConfinementError,
  DaemonWorkspaceS2ScopeUnservedError,
  DaemonWorkspaceWorktreeUnknownError,
} from './chat-workspace-port-s2';

/**
 * The remaining storage-backed `core.chat.*` queries this module registers on
 * the daemon chat host (CAN-9199 S16).
 *
 * Not served, and not registered, so the manifest never advertises them:
 * - `core.chat.locate` answers only bot and Work Entry (cowork) workspaces,
 *   which the daemon refuses as `*_scope_unserved`;
 * - `core.chat.attachmentPreview.read` needs the desktop's stored-secret
 *   screen, Electron main only; the daemon serves its unscreened bytes to the
 *   proven peer as `core.chat.attachmentPreview.bytes` (CAN-9199), and main
 *   screens them before it answers;
 * - `core.chat.turn.authors.get` is web-core only and absent from the core
 *   registry, as on the desktop.
 */
export const DAEMON_CHAT_CONTENT_READ_OPERATIONS = [
  'core.chat.attachmentPreview.bytes',
  'core.chat.content.read',
  'core.chat.directory.list',
  'core.chat.send.receipt',
  'core.chat.toolOutput.read',
  'core.chat.visual.read',
] as const;

type ContentReadOperation =
  (typeof DAEMON_CHAT_CONTENT_READ_OPERATIONS)[number];
type CanonicalChatState = Awaited<
  ReturnType<ChatStateV2Repository['getState']>
>;
type StoredReceipt = NonNullable<
  Awaited<ReturnType<ChatStateV2Repository['getReceipt']>>
>;

/** Operations whose error schema has `<operation>.notFound` / `.invalidState` codes. */
const CODED_OPERATIONS: ReadonlySet<ContentReadOperation> = new Set([
  'core.chat.content.read',
  'core.chat.toolOutput.read',
  'core.chat.visual.read',
]);

const NOT_FOUND_MESSAGES = new Set([
  'Unknown child stream',
  'Transcript message not found',
  'Transcript field has no stored body for this row',
  'Transcript block does not own tool output reference',
  'Transcript target does not match chat',
]);

const INVALID_RANGE_MESSAGES = new Set([
  'Invalid tool output range',
  'Tool output offset splits a UTF-8 character',
  'Tool output offset splits a UTF-16 code unit',
  'Invalid transcript block range',
]);

function codeFor(
  operation: ContentReadOperation,
  suffix: 'notFound' | 'invalidState',
): { code?: `${ContentReadOperation}.${typeof suffix}` } {
  return CODED_OPERATIONS.has(operation)
    ? { code: `${operation}.${suffix}` }
    : {};
}

function notFound(
  operation: ContentReadOperation,
  message: string,
  cause: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'not_found',
      ...codeFor(operation, 'notFound'),
      message,
      retry: { kind: 'never' },
    },
    cause,
  );
}

/**
 * Scope, storage and repository failures become fixed-message typed errors
 * with only the codes each operation's error schema allows. A raw storage or
 * filesystem message can carry a host path, so none crosses the wire.
 */
function translateContentReadError(
  error: unknown,
  operation: ContentReadOperation,
  chatId: string | undefined,
): never {
  for (const candidate of unwrapCauseChain(error)) {
    if (candidate instanceof CanopyOperationError) throw candidate;
    if (
      candidate instanceof DaemonWorkspaceScopeUnservedError ||
      candidate instanceof DaemonWorkspaceS2ScopeUnservedError
    ) {
      throw unservedScope(candidate.code, error);
    }
    if (candidate instanceof DaemonRepositoryPortRefusalError) {
      if (candidate.code === 'invalid_project_id') {
        throw canopyInvalidArgumentError('Invalid chat workspace identifier.');
      }
      throw unservedScope(candidate.code, error);
    }
    if (candidate instanceof DaemonWorkspaceWorktreeUnknownError) {
      if (candidate.code === 'invalid_worktree_id') {
        throw canopyInvalidArgumentError('Invalid chat worktree identifier.');
      }
      if (candidate.code === 'worktree_unknown') {
        throw notFound(operation, 'Chat worktree scope was not found.', error);
      }
      throw new CanopyOperationError(
        {
          kind: 'failed_precondition',
          message: 'Workspace worktree registry is unreadable.',
          retry: { kind: 'never' },
        },
        error,
      );
    }
    if (
      candidate instanceof IdentifierValidationError ||
      candidate instanceof ChatScopePathEscapeError ||
      candidate instanceof DaemonWorkspacePathConfinementError ||
      (candidate instanceof Error &&
        candidate.message === 'W5 record workspace ID is invalid')
    ) {
      throw canopyInvalidArgumentError('Invalid chat scope identifier.');
    }
    if (candidate instanceof StorageWriteRefusedError) {
      throw new CanopyOperationError(
        {
          kind: 'failed_precondition',
          message: 'Chat storage writes are refused for this host.',
          details: { reason: candidate.reason },
          retry: { kind: 'never' },
        },
        error,
      );
    }
    if (isChatScopeWriterLockError(candidate)) {
      throw new CanopyOperationError(
        {
          kind: 'unavailable',
          message: 'Chat storage writer lock is unavailable.',
          details: { reason: candidate.code },
          retry: { kind: 'never' },
        },
        error,
      );
    }
    if (candidate instanceof ChatVisualReadError) {
      if (candidate.reason === 'not_found') {
        throw notFound(operation, 'Chat visual not found.', error);
      }
      throw new CanopyOperationError(
        {
          kind: 'failed_precondition',
          ...codeFor(operation, 'invalidState'),
          message: 'Chat visual failed integrity validation.',
          retry: { kind: 'never' },
        },
        error,
      );
    }
    if (!(candidate instanceof Error)) continue;
    const message = candidate.message;
    if (
      NOT_FOUND_MESSAGES.has(message) ||
      (chatId !== undefined && message === `Unknown chat: ${chatId}`)
    ) {
      throw notFound(operation, 'The chat content was not found.', error);
    }
    if (INVALID_RANGE_MESSAGES.has(message)) {
      throw canopyInvalidArgumentError('Invalid chat content range.');
    }
    if (
      candidate instanceof ChatStateRepositoryLoadError ||
      isChatTranscriptInvalidStateError(candidate)
    ) {
      throw new CanopyOperationError(
        {
          kind: 'failed_precondition',
          ...(operation === 'core.chat.send.receipt'
            ? { code: 'core.chat.send.receipt.invalidState' }
            : codeFor(operation, 'invalidState')),
          message: 'The chat state could not be loaded.',
          retry: { kind: 'never' },
        },
        error,
      );
    }
    if (candidate.name === 'AbortError') {
      throw new CanopyOperationError(
        {
          kind: 'cancelled',
          message: 'The chat read was cancelled.',
          retry: { kind: 'never' },
        },
        error,
      );
    }
  }
  if (operation === 'core.chat.directory.list') {
    // The desktop handler's answer for any read failure of a served scope.
    throw new CanopyOperationError(
      {
        kind: 'unavailable',
        code: 'core.chat.directory.list.unavailable',
        message: 'Chats cannot be read right now.',
        retry: { kind: 'same_request', delayMs: 1000 },
      },
      error,
    );
  }
  throw new CanopyOperationError(
    {
      kind: 'internal',
      message: 'Chat content read failed.',
      retry: { kind: 'never' },
    },
    error,
  );
}

/**
 * A scope's live chats and archived chat ids, exactly as the desktop's
 * `core.chat.directory.list` handler projects its tabs and archives files.
 */
export function projectDaemonChatDirectory(
  state: Pick<CanonicalChatState, 'tabsFile' | 'archivesFile'>,
): CanopyQueryResult<'core.chat.directory.list'> {
  return {
    live: state.tabsFile.tabs
      .filter((tab) => tab.kind !== 'file')
      .map((tab): CoreChatDirectoryEntry => {
        const lastMessageAt = tab.transcript?.lastMessageAt;
        return {
          chatId: tab.id,
          title: tab.title,
          ...(typeof tab.customTitle === 'string'
            ? { customTitle: tab.customTitle }
            : {}),
          ...(typeof tab.description === 'string'
            ? { description: tab.description }
            : {}),
          createdAt: typeof tab.createdAt === 'string' ? tab.createdAt : null,
          ...(typeof lastMessageAt === 'number' &&
          Number.isFinite(lastMessageAt)
            ? { lastActivityAt: new Date(lastMessageAt).toISOString() }
            : {}),
        };
      }),
    archivedChatIds: state.archivesFile.archived.map((entry) => entry.tab.id),
  };
}

/**
 * A stored command receipt as `core.chat.send.receipt` answers it for a
 * chat, matching the desktop handler's command-id path: a receipt of another
 * chat, without a message, or for another chat's portal send is a conflict.
 */
export function projectDaemonSendReceipt(
  receipt: StoredReceipt | undefined,
  chatId: string,
): CanopyQueryResult<'core.chat.send.receipt'> {
  if (!receipt) return { outcome: 'missing' };
  if (
    receipt.entityId !== chatId ||
    !receipt.messageId ||
    (receipt.portalSend && receipt.portalSend.chatId !== chatId)
  ) {
    return { outcome: 'conflict' };
  }
  return CoreChatSendReceiptResultSchema.parse({
    outcome: 'matched',
    receipt: {
      commandId: receipt.commandId,
      revision: receipt.revision,
      outcome: receipt.outcome,
      ...(receipt.entityId ? { entityId: receipt.entityId } : {}),
      ...(receipt.messageId ? { messageId: receipt.messageId } : {}),
    },
  });
}

/** A visual byte range on the wire, as the desktop handler encodes it. */
export function projectDaemonVisualRead(
  result: Awaited<ReturnType<ChatStateV2Repository['visual']>>,
): CanopyQueryResult<'core.chat.visual.read'> {
  return {
    data: Buffer.from(result.bytes).toString('base64'),
    offset: result.offset,
    length: result.length,
    byteLength: result.byteLength,
    sha256: result.sha256,
  };
}

export interface DaemonChatContentReadsModuleOptions {
  /** Supplies the composed chat repository once the chat host starts. */
  readonly getRepository: () => ChatStateV2Repository | undefined;
  /** Canonical daemon data root for derived storage path confinement. */
  readonly dataRoot: string;
  /** The scopes' file-root catalog, for attachment previews (CAN-9199). */
  readonly fileRoots?: DaemonChatFileRoots;
}

/**
 * The daemon chat host's content, receipt and directory reads (CAN-9199 S16).
 * Each read is a plain, read-only repository read of the live chat store,
 * after S11b's derived-storage confinement, so unserved scopes and symlink
 * escapes refuse before any repository I/O. Archive-container and
 * standalone-history selectors refuse, as S12's transcript reads do, rather
 * than reading the live store in their place.
 */
export function createDaemonChatContentReadsModule(
  options: DaemonChatContentReadsModuleOptions,
): RuntimeModule {
  const requireRepository = (): ChatStateV2Repository => {
    const repository = options.getRepository();
    if (!repository) {
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The daemon chat state host is not ready.',
        retry: { kind: 'never' },
      });
    }
    return repository;
  };
  const confined = async (scope: {
    readonly workspaceId: string;
    readonly worktreeId: string;
  }): Promise<{ projectId: string; worktreeId: string }> => {
    await assertDerivedChatStorageConfined(options.dataRoot, scope);
    return { projectId: scope.workspaceId, worktreeId: scope.worktreeId };
  };
  return defineRuntimeModule({
    name: 'core.daemon.chat-content-reads',
    plane: 'core',
    definitions: {
      queries: {
        'core.chat.attachmentPreview.bytes':
          CORE_QUERY_DEFINITIONS['core.chat.attachmentPreview.bytes'],
        'core.chat.content.read':
          CORE_QUERY_DEFINITIONS['core.chat.content.read'],
        'core.chat.directory.list':
          CORE_QUERY_DEFINITIONS['core.chat.directory.list'],
        'core.chat.send.receipt':
          CORE_QUERY_DEFINITIONS['core.chat.send.receipt'],
        'core.chat.toolOutput.read':
          CORE_QUERY_DEFINITIONS['core.chat.toolOutput.read'],
        'core.chat.visual.read':
          CORE_QUERY_DEFINITIONS['core.chat.visual.read'],
      },
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.chat.attachmentPreview.bytes': createDaemonAttachmentPreviewBytes(
          {
            getRepository: options.getRepository,
            dataRoot: options.dataRoot,
            ...(options.fileRoots && { fileRoots: options.fileRoots }),
          },
        ),
        'core.chat.directory.list': async (
          params,
          context,
        ): Promise<CanopyQueryResult<'core.chat.directory.list'>> => {
          admitChatReadScope(params.scope, context.caller);
          const repository = requireRepository();
          try {
            const scope = await confined(params.scope);
            const state = await repository.getState(scope, { chatIds: [] });
            return projectDaemonChatDirectory(state);
          } catch (error) {
            return translateContentReadError(
              error,
              'core.chat.directory.list',
              undefined,
            );
          }
        },
        'core.chat.send.receipt': async (
          params,
          context,
        ): Promise<CanopyQueryResult<'core.chat.send.receipt'>> => {
          admitChatReadScope(params.scope, context.caller);
          if (params.identity !== undefined) {
            // The Remote Control send probe (identity match and transcript
            // fallback) stays with its desktop host.
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              message: 'Remote send receipts are not served by the daemon.',
              details: { reason: 'remote_send_receipt_unserved' },
              retry: { kind: 'never' },
            });
          }
          const repository = requireRepository();
          try {
            const scope = await confined(params.scope);
            const receipt = await repository.getReceipt(
              scope,
              params.commandId,
            );
            return projectDaemonSendReceipt(receipt, params.scope.chatId);
          } catch (error) {
            return translateContentReadError(
              error,
              'core.chat.send.receipt',
              params.scope.chatId,
            );
          }
        },
        'core.chat.content.read': async (
          params,
          context,
        ): Promise<CanopyQueryResult<'core.chat.content.read'>> => {
          admitChatReadScope(params.scope, context.caller);
          assertTranscriptSourceServed(params);
          const repository = requireRepository();
          try {
            const scope = await confined(params.scope);
            const result = await repository.content(
              {
                ...scope,
                chatId: params.scope.chatId,
                ...(params.target === undefined
                  ? {}
                  : { target: params.target }),
                messageId: params.messageId,
                blockOrdinal: params.blockOrdinal,
                field: params.field,
                ...(params.fieldSource === undefined
                  ? {}
                  : { fieldSource: params.fieldSource }),
                requestId: context.requestId,
                offset: params.offset,
                limit: params.limit,
              },
              context.signal,
            );
            return CoreChatContentReadResultSchema.parse(result);
          } catch (error) {
            return translateContentReadError(
              error,
              'core.chat.content.read',
              params.scope.chatId,
            );
          }
        },
        'core.chat.toolOutput.read': async (
          params,
          context,
        ): Promise<CanopyQueryResult<'core.chat.toolOutput.read'>> => {
          admitChatReadScope(params.scope, context.caller);
          assertTranscriptSourceServed(params);
          const repository = requireRepository();
          try {
            const scope = await confined(params.scope);
            const request = {
              ...scope,
              chatId: params.scope.chatId,
              ...(params.target === undefined ? {} : { target: params.target }),
              messageId: params.messageId,
              toolUseId: params.toolUseId,
              reference: params.reference,
              offset: params.offset,
              limit: params.limit,
              requestId: context.requestId,
            };
            const result = await repository.toolOutput(
              scope,
              request.chatId,
              request.messageId,
              request.toolUseId,
              request.reference,
              request.offset,
              request.limit,
              context.signal,
              request,
            );
            return {
              text: result.text,
              ...(result.nextOffset === undefined
                ? {}
                : { nextOffset: result.nextOffset }),
              byteLength: result.byteLength,
            };
          } catch (error) {
            return translateContentReadError(
              error,
              'core.chat.toolOutput.read',
              params.scope.chatId,
            );
          }
        },
        'core.chat.visual.read': async (
          params,
          context,
        ): Promise<CanopyQueryResult<'core.chat.visual.read'>> => {
          admitChatReadScope(params.scope, context.caller);
          assertTranscriptSourceServed(params);
          const repository = requireRepository();
          try {
            const scope = await confined(params.scope);
            const result = await repository.visual(
              scope,
              params.scope.chatId,
              params.messageId,
              params.toolUseId,
              params.reference,
              params.offset,
              params.limit,
              context.signal,
            );
            return projectDaemonVisualRead(result);
          } catch (error) {
            return translateContentReadError(
              error,
              'core.chat.visual.read',
              params.scope.chatId,
            );
          }
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
