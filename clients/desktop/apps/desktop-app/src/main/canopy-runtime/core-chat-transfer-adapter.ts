import { createHash } from 'node:crypto';
import type {
  ChatSessionCloudExportDeleteResponse,
  ChatSessionCloudExportListRequest,
  ChatSessionCloudExportListResponse,
  SessionCloudExportRepoSummary,
} from '@canopy/desktop-shared/types';
import type {
  CanopyCallerDescriptor,
  CanopyQueryHandlerMap,
} from '@canopy/protocol/canopy-core';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  canopyPermissionDeniedError,
} from '@canopy/core-runtime/runtime/errors';
import {
  type CanopyDispatcherInstructionHandlerMap,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import { validateId } from '../lib/validation';
import type { DesktopInstructionDefinitions } from './desktop-instruction-definitions';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';

export interface CoreChatTransferHost {
  list(
    request: ChatSessionCloudExportListRequest,
  ): Promise<ChatSessionCloudExportListResponse>;
  delete(
    exportId: string,
    idempotencyKey: string,
    options?: {
      readonly signal?: AbortSignal;
      readonly expectedCloudAccountId?: string;
    },
  ): Promise<ChatSessionCloudExportDeleteResponse>;
}

export function createDesktopChatTransferHost(): CoreChatTransferHost {
  return {
    list: async (request) => {
      const route = await import('../lib/daemon-chat-transfer-route');
      return route.listChatTransfersInDaemon(request);
    },
    delete: async (exportId, idempotencyKey, options) => {
      const route = await import('../lib/daemon-chat-transfer-route');
      return route.deleteChatTransferInDaemon(
        exportId,
        idempotencyKey,
        options,
      );
    },
  };
}

export type CoreChatTransferInstructionName =
  | 'core.chat.transfer.export'
  | 'core.chat.transfer.delete'
  | 'core.chat.transfer.import.inspect'
  | 'core.chat.transfer.import'
  | 'core.chat.transfer.import.discard';

const WARNING_MAX = 2048;
const TEXT_MAX = 4096;
const NAME_MAX = 1024;
const SHORT_MAX = 64;

function cap(text: string, max: number): string {
  return text.slice(0, max);
}

function capOptional(
  text: string | undefined,
  max: number,
): string | undefined {
  return text === undefined ? undefined : cap(text, max);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function summaryRepo(repo: SessionCloudExportRepoSummary): {
  name: string;
  branchName: string;
  remoteUrl?: string;
} {
  const remoteUrl = capOptional(repo.remoteUrl, TEXT_MAX);
  return {
    name: cap(repo.name, NAME_MAX),
    branchName: cap(repo.branchName, NAME_MAX),
    ...(remoteUrl === undefined ? {} : { remoteUrl }),
  };
}

function guardCaller(caller: CanopyCallerDescriptor): void {
  if (caller.authorityId !== LOCAL_DESKTOP_AUTHORITY_ID) {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'The selected chat authority is unavailable.',
      retry: { kind: 'never' },
    });
  }
  if (caller.interfaceKind === 'portal') {
    throw canopyPermissionDeniedError(
      'Portal clients cannot transfer chat sessions.',
    );
  }
}

function validateIds(ids: Record<string, string>): void {
  try {
    for (const [name, value] of Object.entries(ids)) validateId(value, name);
  } catch (error) {
    throw canopyInvalidArgumentError(messageOf(error));
  }
}

async function attempt<T>(run: () => Promise<T>, daemon = false): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (daemon && error instanceof CanopyOperationError) throw error;
    throw new CanopyOperationError(
      {
        kind: 'failed_precondition',
        code: 'core.chat.transfer.failed',
        message: cap(messageOf(error), WARNING_MAX) || 'Chat transfer failed.',
        retry: { kind: 'never' },
      },
      error,
    );
  }
}

export function createCoreChatTransferAdapter(
  host: CoreChatTransferHost = createDesktopChatTransferHost(),
): {
  queries: Pick<
    CanopyQueryHandlerMap<CanopyHandlerContext>,
    'core.chat.transfer.list'
  >;
  instructions: Pick<
    CanopyDispatcherInstructionHandlerMap<DesktopInstructionDefinitions>,
    CoreChatTransferInstructionName
  >;
} {
  return {
    queries: {
      'core.chat.transfer.list': async (params, context) => {
        guardCaller(context.caller);
        return attempt(async () => {
          const response = await host.list({
            ...(params.query === undefined ? {} : { q: params.query }),
            ...(params.cursor ? { cursor: params.cursor } : {}),
            ...(params.limit === undefined ? {} : { limit: params.limit }),
          });
          return {
            transfers: response.data.map(({ id, ...rest }) => ({
              transferId: id,
              title: cap(rest.title, TEXT_MAX),
              workspaceName: cap(rest.workspaceName, NAME_MAX),
              workspaceType: cap(rest.workspaceType, SHORT_MAX),
              repos: rest.repos.map(summaryRepo),
              sizeBytes: rest.sizeBytes,
              createdAt: cap(rest.createdAt, SHORT_MAX),
              updatedAt: cap(rest.updatedAt, SHORT_MAX),
            })),
            nextCursor: response.nextCursor,
          };
        }, true);
      },
    },
    instructions: {
      'core.chat.transfer.export': async (params, context) => {
        guardCaller(context.caller);
        validateIds({
          projectId: params.projectId,
          worktreeId: params.worktreeId,
          chatId: params.chatId,
        });
        const route = await import('../lib/daemon-chat-transfer-route');
        return route.exportChatSessionInDaemon(params, context);
      },
      'core.chat.transfer.delete': async (params, context) => {
        guardCaller(context.caller);
        validateIds({ exportId: params.transferId });
        const key = createHash('sha256')
          .update(
            `${context.caller.principalId}\0${params._meta.idempotencyKey}`,
          )
          .digest('hex');
        return attempt(
          () =>
            host.delete(params.transferId, `chat-transfer-delete:${key}`, {
              signal: context.signal,
              ...(context.metadata.expectedCloudAccountId !== undefined && {
                expectedCloudAccountId: context.metadata.expectedCloudAccountId,
              }),
            }),
          true,
        );
      },
      'core.chat.transfer.import.inspect': async (params, context) => {
        guardCaller(context.caller);
        validateIds({
          exportId: params.transferId,
          workspaceId: params.workspaceId,
        });
        const route = await import('../lib/daemon-chat-transfer-route');
        return route.inspectChatSessionInDaemon(params, context);
      },
      'core.chat.transfer.import': async (params, context) => {
        guardCaller(context.caller);
        validateIds({
          exportId: params.transferId,
          workspaceId: params.workspaceId,
        });
        if (params.worktreeId !== undefined)
          throw canopyInvalidArgumentError(
            'An import creates its own worktree.',
          );
        const route = await import('../lib/daemon-chat-transfer-route');
        return route.importChatSessionInDaemon(params, context);
      },
      'core.chat.transfer.import.discard': async (params, context) => {
        guardCaller(context.caller);
        validateIds({ exportId: params.transferId });
        const route = await import('../lib/daemon-chat-transfer-route');
        return route.discardChatSessionInDaemon(params, context);
      },
    },
  };
}
