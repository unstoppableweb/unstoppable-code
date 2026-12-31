import {
  createHistoryTranscriptReader,
  type AdmitHistoryWrite,
} from './chat-host-history-transcript';
import {
  createArchivedContainerTranscriptReader,
  servesArchivedContainer,
} from './chat-host-archived-container-transcript';
import { findDaemonChatVisual } from './chat-host-visual-find';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { ChatScopePathEscapeError } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import { ChatVisualReadError } from '@canopy/core-runtime/node/chat/state/lib/chat-visual-read-errors';
import { ChatStateRepositoryLoadError } from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { IdentifierValidationError } from '@canopy/core-runtime/node/identifiers';
import {
  STORAGE_OWNERSHIP,
  StorageWriteRefusedError,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_CHAT_VISUAL_FIND_QUERY_DEFINITIONS,
  CORE_CHAT_ATTACHMENT_CHECK_QUERY_DEFINITIONS,
  CORE_CHAT_AUTHORIZATION_FACTS_QUERY_DEFINITIONS,
  CORE_CHAT_COPY_SOURCES_QUERY_DEFINITIONS,
  CORE_QUERY_DEFINITIONS,
  CoreChatContentReadResultSchema,
  CoreChatSendReceiptResultSchema,
  type CanopyQueryResult,
  type CoreChatDirectoryEntry,
  type CoreChatVisualFindResult,
} from '@canopy/protocol/canopy-core';
import {
  isChatScopeWriterLockError,
  isChatTranscriptInvalidStateError,
} from './chat-host-ports';
import {
  admitChatReadScope,
  assertNoSymlinkChain,
  assertDerivedChatStorageConfined,
  assertTranscriptSourceServed,
  DerivedChatStorageConfinementTransientError,
  unservedScope,
  unwrapCauseChain,
} from './chat-host-reads';
import { chatStorageRefusalIn } from './chat-storage-refusals';
import { DaemonRepositoryPortRefusalError } from './chat-repository-port';
import { createDaemonChatAttachmentCheck } from './chat-host-attachment-check';
import { createDaemonAttachmentPreviewBytes } from './chat-host-attachment-preview';
import { createDaemonChatAuthorizationFacts } from './chat-host-authorization-facts';
import { createDaemonChatCopySources } from './chat-host-copy-sources';
import {
  createChatTurnRecordTexts,
  readChatTurnRecords,
} from './chat-host-turn-records';
import type { DaemonChatFileRoots } from './chat-host-file-roots';
import type { DaemonWorkflowAttachmentAccess } from './chat-host-workflow-owner';
import { DaemonWorkspaceScopeUnservedError } from './chat-workspace-port';
import {
  DaemonWorkspacePathConfinementError,
  DaemonWorkspaceS2ScopeUnservedError,
  DaemonWorkspaceWorktreeUnknownError,
} from './chat-workspace-port-s2';

export const DAEMON_CHAT_CONTENT_READ_OPERATIONS = [
  'core.chat.attachment.check',
  'core.chat.attachmentPreview.bytes',
  'core.chat.authorizationFacts.get',
  'core.chat.content.read',
  'core.chat.copySources.get',
  'core.chat.directory.list',
  'core.chat.send.receipt',
  'core.chat.toolOutput.read',
  'core.chat.visual.find',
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

const CODED_OPERATIONS: ReadonlySet<ContentReadOperation> = new Set([
  'core.chat.content.read',
  'core.chat.toolOutput.read',
  'core.chat.visual.find',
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
    if (candidate instanceof DerivedChatStorageConfinementTransientError) {
      throw new CanopyOperationError(
        {
          kind: 'unavailable',
          message: 'Chat storage is temporarily unavailable.',
          retry: { kind: 'same_request', delayMs: 1_000 },
        },
        error,
      );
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
      (candidate instanceof ChatStateRepositoryLoadError ||
        isChatTranscriptInvalidStateError(candidate)) &&
      !chatStorageRefusalIn(candidate)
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

function admitTranscriptSource(
  params: Parameters<typeof assertTranscriptSourceServed>[0],
  context: CanopyHandlerContext,
): void {
  if (
    !servesArchivedContainer(params.scope, params.archivedContainerId, context)
  )
    assertTranscriptSourceServed(params, context);
}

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
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly dataRoot: string;
  readonly ownershipRows?: readonly StorageOwnershipRow[];
  readonly admitScopeWrite?: AdmitHistoryWrite;
  readonly fileRoots?: DaemonChatFileRoots;
  readonly workflowAttachments?: DaemonWorkflowAttachmentAccess;
}

export function createDaemonChatContentReadsModule(
  options: DaemonChatContentReadsModuleOptions,
): RuntimeModule {
  const openHistoryTranscript = createHistoryTranscriptReader(
    options.dataRoot,
    assertNoSymlinkChain,
    options.ownershipRows ?? STORAGE_OWNERSHIP,
    options.admitScopeWrite,
  );
  const turnRecordTexts = createChatTurnRecordTexts();
  const openArchivedContainer = createArchivedContainerTranscriptReader({
    dataRoot: options.dataRoot,
    ownershipRows: options.ownershipRows ?? STORAGE_OWNERSHIP,
  });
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
  const openSource = async (
    params: Parameters<typeof admitTranscriptSource>[0] & {
      readonly scope: { readonly chatId: string };
    },
    context: CanopyHandlerContext,
  ): Promise<{
    repository: Pick<
      ChatStateV2Repository,
      'content' | 'toolOutput' | 'visual'
    >;
    scope: { projectId: string; worktreeId: string };
  }> => {
    const { workspaceId, worktreeId } = params.scope;
    if (!params.standaloneHistory && params.archivedContainerId === undefined)
      return {
        repository: requireRepository(),
        scope: await confined(params.scope),
      };
    return {
      repository: params.standaloneHistory
        ? await openHistoryTranscript(params.scope)
        : await openArchivedContainer(params.scope, context.signal),
      scope: { projectId: workspaceId, worktreeId },
    };
  };
  return defineRuntimeModule({
    name: 'core.daemon.chat-content-reads',
    plane: 'core',
    definitions: {
      queries: {
        'core.chat.attachment.check':
          CORE_CHAT_ATTACHMENT_CHECK_QUERY_DEFINITIONS[
            'core.chat.attachment.check'
          ],
        'core.chat.attachmentPreview.bytes':
          CORE_QUERY_DEFINITIONS['core.chat.attachmentPreview.bytes'],
        'core.chat.authorizationFacts.get':
          CORE_CHAT_AUTHORIZATION_FACTS_QUERY_DEFINITIONS[
            'core.chat.authorizationFacts.get'
          ],
        'core.chat.content.read':
          CORE_QUERY_DEFINITIONS['core.chat.content.read'],
        'core.chat.copySources.get':
          CORE_CHAT_COPY_SOURCES_QUERY_DEFINITIONS['core.chat.copySources.get'],
        'core.chat.directory.list':
          CORE_QUERY_DEFINITIONS['core.chat.directory.list'],
        'core.chat.send.receipt':
          CORE_QUERY_DEFINITIONS['core.chat.send.receipt'],
        'core.chat.toolOutput.read':
          CORE_QUERY_DEFINITIONS['core.chat.toolOutput.read'],
        'core.chat.visual.find':
          CORE_CHAT_VISUAL_FIND_QUERY_DEFINITIONS['core.chat.visual.find'],
        'core.chat.visual.read':
          CORE_QUERY_DEFINITIONS['core.chat.visual.read'],
      },
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.chat.attachment.check': createDaemonChatAttachmentCheck({
          getRepository: options.getRepository,
          dataRoot: options.dataRoot,
          ...(options.fileRoots && { fileRoots: options.fileRoots }),
        }),
        'core.chat.attachmentPreview.bytes': createDaemonAttachmentPreviewBytes(
          {
            getRepository: options.getRepository,
            dataRoot: options.dataRoot,
            ...(options.fileRoots && { fileRoots: options.fileRoots }),
            ...(options.workflowAttachments && {
              workflowAttachments: options.workflowAttachments,
            }),
          },
        ),
        'core.chat.authorizationFacts.get': createDaemonChatAuthorizationFacts({
          getRepository: requireRepository,
          dataRoot: options.dataRoot,
        }),
        'core.chat.copySources.get': createDaemonChatCopySources({
          getRepository: requireRepository,
          dataRoot: options.dataRoot,
        }),
        'core.chat.directory.list': async (
          params,
          context,
        ): Promise<CanopyQueryResult<'core.chat.directory.list'>> => {
          admitChatReadScope(params.scope, context.caller);
          const repository = requireRepository();
          try {
            const scope = await confined(params.scope);
            const state = await repository.getState(
              scope,
              { chatIds: [] },
              { initializeIfMissing: false },
            );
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
              { initializeIfMissing: false },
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
          admitTranscriptSource(params, context);
          try {
            if (params.turnRecords !== undefined)
              return await readChatTurnRecords(
                { ...params, turnRecords: params.turnRecords },
                context.caller,
                async () => ({
                  repository: requireRepository(),
                  scope: await confined(params.scope),
                }),
                turnRecordTexts,
              );
            const { repository, scope } = await openSource(params, context);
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
          admitTranscriptSource(params, context);
          try {
            const { repository, scope } = await openSource(params, context);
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
        'core.chat.visual.find': async (
          params,
          context,
        ): Promise<CoreChatVisualFindResult> => {
          admitChatReadScope(params.scope, context.caller);
          try {
            return await findDaemonChatVisual(params, context, async () => ({
              repository: requireRepository(),
              scope: await confined(params.scope),
            }));
          } catch (error) {
            return translateContentReadError(
              error,
              'core.chat.visual.find',
              params.scope.chatId,
            );
          }
        },
        'core.chat.visual.read': async (
          params,
          context,
        ): Promise<CanopyQueryResult<'core.chat.visual.read'>> => {
          admitChatReadScope(params.scope, context.caller);
          admitTranscriptSource(params, context);
          try {
            const { repository, scope } = await openSource(params, context);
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
