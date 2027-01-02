import type {
  ShareRunRequest,
  ShareRunResponse,
} from '@canopy/desktop-shared/types';
import type { PublicationRunShareResult } from '@canopy/protocol/canopy-core';
import { CanopyCloudClientError } from '../canopy-cloud/client';
import { getTelemetrySyncService } from '../services/telemetry-sync-service';
import {
  commentAccountId,
  sharePublicationRun,
  unsharePublicationRun,
  type SharedRunCommentChatRef,
} from './daemon-publication-comment-route';
import { assertShareScopeTarget } from './share-scope-target';
import { getWorkspaceContextService } from './workspace-context-service';

interface ChatRequests {
  readonly waiting: Set<Set<Promise<string | undefined>>>;
  readonly stops: Set<Promise<string | undefined>>;
}

const chatRequests = new Map<string, ChatRequests>();

function requestsOf(chat: SharedRunCommentChatRef): ChatRequests {
  const key = `${chat.projectId}\n${chat.worktreeId}\n${chat.chatId}`;
  const requests = chatRequests.get(key) ?? {
    waiting: new Set(),
    stops: new Set(),
  };
  chatRequests.set(key, requests);
  return requests;
}

function forgetIfIdle(chat: SharedRunCommentChatRef): void {
  const { waiting, stops } = requestsOf(chat);
  if (waiting.size === 0 && stops.size === 0)
    chatRequests.delete(
      `${chat.projectId}\n${chat.worktreeId}\n${chat.chatId}`,
    );
}

async function signedInAccountId(): Promise<string> {
  const accountId = await commentAccountId();
  if (accountId !== undefined) return accountId;
  throw new CanopyCloudClientError(
    'missing-api-key',
    'Sign in to your cloud account to share this run.',
  );
}

async function rejectIfStopped(
  stops: ReadonlySet<Promise<string | undefined>>,
  accountId: string,
): Promise<void> {
  for (let seen = -1; seen !== stops.size;) {
    seen = stops.size;
    if ((await Promise.all(stops)).includes(accountId))
      throw new Error('Sharing was stopped.');
  }
}

function responseOf(result: PublicationRunShareResult): ShareRunResponse {
  if (result.status === 'shared') return { externalId: result.externalId };
  const { status: reason, auditRetentionDays } = result;
  return {
    externalId: null,
    reason,
    auditRetentionDays,
    ...(result.status === 'no-activity'
      ? {}
      : { blockedByOrganizationNames: [...result.organizationNames] }),
  };
}

export async function shareRun(
  request: ShareRunRequest,
): Promise<ShareRunResponse> {
  const { projectId, worktreeId, chatId, shareScope } = request;
  const { waiting, stops: earlierStops } = requestsOf(request);
  const before = [...earlierStops];
  const stops = new Set<Promise<string | undefined>>();
  waiting.add(stops);
  try {
    const accountId = await signedInAccountId();
    await Promise.all(before);
    if (shareScope === undefined)
      throw new Error('Choose a team or organization to share this run with.');
    assertShareScopeTarget(request, 'a run');
    const { getAdmittedChatStateService } =
      await import('../services/chat-state-service');
    await getAdmittedChatStateService()?.flushScope(projectId, worktreeId);
    await getTelemetrySyncService().flushSessionForShare(
      projectId,
      worktreeId,
      chatId,
    );
    const context = getWorkspaceContextService().getState()?.context;
    const result = await sharePublicationRun(
      {
        projectId,
        worktreeId,
        chatId,
        shareScope,
        ...(request.teamId ? { teamId: request.teamId } : {}),
        ...(request.organizationId
          ? { organizationId: request.organizationId }
          : {}),
        selectedOrganizationId:
          context?.kind === 'organization' ? context.organizationId : null,
        ...(request.preserveExistingOwner
          ? { preserveExistingOwner: true }
          : {}),
      },
      accountId,
      async () => {
        await rejectIfStopped(stops, accountId);
        waiting.delete(stops);
      },
    );
    return responseOf(result);
  } finally {
    waiting.delete(stops);
    forgetIfIdle(request);
  }
}

export async function stopSharing({
  projectId,
  worktreeId,
  chatId,
}: SharedRunCommentChatRef): Promise<{ unshared: boolean }> {
  const chat = { projectId, worktreeId, chatId };
  const { waiting, stops } = requestsOf(chat);
  const stopped = commentAccountId().then(async (accountId) => ({
    accountId,
    ...(await unsharePublicationRun(chat, accountId)),
  }));
  const stop = stopped.then(
    ({ accountId }) => accountId,
    () => undefined,
  );
  stops.add(stop);
  for (const share of waiting) share.add(stop);
  try {
    return { unshared: (await stopped).unshared };
  } finally {
    stops.delete(stop);
    forgetIfIdle(chat);
  }
}
