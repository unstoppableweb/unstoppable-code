import { randomUUID } from 'node:crypto';
import { types } from 'node:util';
import type { ShareOperationResult } from '@canopy/protocol/sharing';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  PUBLICATION_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { toShareOperationResult } from '../sharing/share-operation-result';
import {
  IPC_CHANNELS,
  type CreateRunCommentThreadRequest,
  type ListRunCommentsRequest,
  type ListRunCommentsResponse,
  type MarkRunCommentsSeenRequest,
  type MarkRunCommentsSeenResponse,
  type ReplyRunCommentThreadRequest,
  type RunCommentSendOptions,
  type RunCommentMutationResponse,
  type SetRunCommentThreadStatusRequest,
  type ShareRunEligibilityRequest,
  type ShareRunEligibilityResponse,
  type ShareRunRequest,
  type ShareRunResponse,
  type UnshareRunRequest,
  type UnshareRunResponse,
} from '@canopy/desktop-shared/types';
import { shareRun, stopSharing } from '../lib/shared-run-sync';
import { getShareRunEligibilityInDaemon } from '../lib/daemon-telemetry-sync-route';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import { getObservabilityService } from '../observability';
import { getSharedRunAutoUpdater } from '../services/shared-run-auto-updater';
import {
  normalizeCount,
  sharedRunIdempotencyKey,
} from '@canopy/core-runtime/node/publication/run-comment-keys';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import type { DesktopIpcCallerResolver } from './file-tree';
import { isUuid } from '@canopy/protocol/uuid';
import { validateId } from '../lib/validation';
import {
  isNotWatchedMark,
  requestPublicationCommentPoll,
  sendPublicationCommentWrite,
  unsharePublicationRun,
} from '../lib/daemon-publication-comment-route';
import { registerIpcHandler } from './register';

function validateSessionRef(request: {
  projectId: string;
  worktreeId: string;
  chatId: string;
}): void {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  validateId(request.chatId, 'chatId');
}

function validateCommentThreadId(threadId: string): void {
  if (
    typeof threadId !== 'string' ||
    threadId.length === 0 ||
    threadId.length > 128 ||
    !/^[A-Za-z0-9:_-]+$/.test(threadId)
  ) {
    throw new Error('Invalid threadId');
  }
}

export async function shareRunEligibilityForWindow(
  request: ShareRunEligibilityRequest,
): Promise<ShareRunEligibilityResponse> {
  validateSessionRef(request);
  await getObservabilityService()
    .flush()
    .catch(() => undefined);
  const { context } = getWorkspaceContextService().getState();
  const result = await getShareRunEligibilityInDaemon({
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    chatId: request.chatId,
    selectedOrganizationId:
      context.kind === 'organization' ? context.organizationId : null,
  });
  if (result.shareable) {
    return { shareable: true, auditRetentionDays: result.auditRetentionDays };
  }
  return result.reason === 'blocked-by-org-policy'
    ? {
        shareable: false,
        reason: result.reason,
        auditRetentionDays: result.auditRetentionDays,
        blockedByOrganizationNames: result.blockedByOrganizationNames,
      }
    : {
        shareable: false,
        reason: result.reason,
        auditRetentionDays: result.auditRetentionDays,
      };
}

export async function shareRunForWindow(
  request: ShareRunRequest,
): Promise<ShareOperationResult<ShareRunResponse>> {
  validateSessionRef(request);
  if (request.teamId !== undefined) {
    validateId(request.teamId, 'teamId');
  }
  if (request.organizationId !== undefined) {
    validateId(request.organizationId, 'organizationId');
  }
  return toShareOperationResult(() => shareRun(request));
}

export async function unshareRunForWindow(
  request: UnshareRunRequest,
): Promise<UnshareRunResponse> {
  validateSessionRef(request);
  getSharedRunAutoUpdater().cancelPending(
    request.projectId,
    request.worktreeId,
    request.chatId,
  );
  const { unshared } = await stopSharing(request, (accountId) =>
    unsharePublicationRun(
      {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
      },
      accountId,
    ),
  );
  return { unshared };
}

export function listRunCommentsForIpc(
  dispatcher: Pick<DesktopCanopyDispatcher, 'query'>,
  caller: CanopyCallerDescriptor,
  request: ListRunCommentsRequest,
): Promise<ListRunCommentsResponse> {
  validateSessionRef(request);
  void requestPublicationCommentPoll();
  return dispatcher.query('core.publication.comment.list', request, {
    caller,
  });
}

export async function markRunCommentsSeenForIpc(
  dispatcher: Pick<DesktopCanopyDispatcher, 'instruction'>,
  caller: CanopyCallerDescriptor,
  request: MarkRunCommentsSeenRequest,
): Promise<MarkRunCommentsSeenResponse> {
  validateSessionRef(request);
  if (
    request.externalId !== undefined &&
    (typeof request.externalId !== 'string' || !isUuid(request.externalId))
  )
    throw new Error('Invalid externalId: must be a shared run id');
  try {
    const { seenRevision, unreadCount } = await dispatcher.instruction(
      'core.publication.comment.markSeen',
      {
        publicationId: sharedRunIdempotencyKey(
          request.projectId,
          request.worktreeId,
          request.chatId,
        ),
        throughRevision: normalizeCount(request.commentRevision),
        ...(typeof request.externalId === 'string'
          ? { externalId: request.externalId }
          : {}),
      },
      {
        caller: { ...caller, grants: [PUBLICATION_GRANTS.write] },
        metadata: { idempotencyKey: randomUUID() },
      },
    );
    return {
      lastSeenCommentRevision: seenRevision,
      unreadCommentCount: unreadCount,
    };
  } catch (error) {
    if (!(error instanceof CanopyOperationError)) throw error;
    if (isNotWatchedMark(error))
      return { lastSeenCommentRevision: 0, unreadCommentCount: 0 };
    if (
      error.payload.kind === 'internal' &&
      (error.runtimeCause instanceof Error ||
        types.isNativeError(error.runtimeCause))
    )
      throw error.runtimeCause;
    throw error;
  }
}

function draftSendKey(options: unknown): string | undefined {
  if (options === undefined || options === null) return undefined;
  const key: unknown =
    typeof options === 'object'
      ? Reflect.get(options, 'idempotencyKey')
      : undefined;
  if (typeof key !== 'string' || !isUuid(key)) {
    throw new Error('Invalid comment send key');
  }
  return key;
}

const READ_GRANTS = [PUBLICATION_GRANTS.read, 'core.workspace.read'] as const;

export function registerRunsHandlers(
  dispatcher: Pick<DesktopCanopyDispatcher, 'query' | 'instruction'>,
  resolveCaller: DesktopIpcCallerResolver,
): void {
  registerIpcHandler<[ShareRunRequest], ShareOperationResult<ShareRunResponse>>(
    IPC_CHANNELS.runsShare,
    (_event, request) => shareRunForWindow(request),
  );

  registerIpcHandler<[ShareRunEligibilityRequest], ShareRunEligibilityResponse>(
    IPC_CHANNELS.runsShareEligibility,
    (_event, request) => shareRunEligibilityForWindow(request),
  );

  registerIpcHandler<[UnshareRunRequest], UnshareRunResponse>(
    IPC_CHANNELS.runsUnshare,
    (_event, request) => unshareRunForWindow(request),
  );

  registerIpcHandler<[ListRunCommentsRequest], ListRunCommentsResponse>(
    IPC_CHANNELS.runsCommentsList,
    (event, request) =>
      listRunCommentsForIpc(
        dispatcher,
        {
          ...resolveCaller(event),
          grants: [...READ_GRANTS],
        },
        request,
      ),
  );

  registerIpcHandler<
    [CreateRunCommentThreadRequest, RunCommentSendOptions?],
    RunCommentMutationResponse
  >(IPC_CHANNELS.runsCommentsCreate, (event, request, sendOptions) => {
    validateSessionRef(request);
    resolveCaller(event);
    return sendPublicationCommentWrite(
      { name: 'core.publication.comment.create', params: request },
      { idempotencyKey: draftSendKey(sendOptions) ?? randomUUID() },
    );
  });

  registerIpcHandler<
    [ReplyRunCommentThreadRequest, RunCommentSendOptions?],
    RunCommentMutationResponse
  >(IPC_CHANNELS.runsCommentsReply, (event, request, sendOptions) => {
    validateSessionRef(request);
    validateCommentThreadId(request.threadId);
    resolveCaller(event);
    return sendPublicationCommentWrite(
      { name: 'core.publication.comment.reply', params: request },
      { idempotencyKey: draftSendKey(sendOptions) ?? randomUUID() },
    );
  });

  registerIpcHandler<
    [SetRunCommentThreadStatusRequest],
    RunCommentMutationResponse
  >(IPC_CHANNELS.runsCommentsSetStatus, (event, request) => {
    validateSessionRef(request);
    validateCommentThreadId(request.threadId);
    resolveCaller(event);
    return sendPublicationCommentWrite(
      { name: 'core.publication.comment.update', params: request },
      { idempotencyKey: randomUUID() },
    );
  });

  registerIpcHandler<[MarkRunCommentsSeenRequest], MarkRunCommentsSeenResponse>(
    IPC_CHANNELS.runsCommentsMarkSeen,
    (event, request) =>
      markRunCommentsSeenForIpc(dispatcher, resolveCaller(event), request),
  );
}
