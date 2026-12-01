import { AI_CREDITS_WORK_OWNER_REFUSED_MESSAGE } from '@canopy/protocol';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { createModelLibraryAccessResolver } from '@/lib/billing/model-library-access';
import { isModelLibraryRequiresPurchaseForBrowserUser } from '@/lib/feature-flags/model-library';
import { isCloudChatSharingEnabledForUserId } from '@/lib/feature-flags/cloud-chat-sharing';
import {
  listWorkspaces,
  CloudOwnerOrganizationNotFoundError,
  resolveCloudWorkspaceOwnerOrganization,
  type CloudWorkspaceSummary,
} from '@/lib/cloud/cloud-service';
import { isRealtimeStreamEnabled } from '@/lib/realtime/route-support';
import { readRealtimeHeadSequence } from '@/lib/realtime/sse-core';
import { CLOUD_WORKSPACE_STREAM_FILTER } from '@/lib/cloud/cloud-workspace-realtime-publish';
import { getCurrentSessionUser } from '@/lib/session-user';

/**
 * The owner's cloud workspace stream position, read before the listing: the
 * page opens its stream after its first load and resumes from here, so a chat
 * created in between is replayed to it rather than missed. Null when streams
 * are off or the position cannot be read; the page then starts from the head.
 */
async function workspaceStreamCursor(userId: number): Promise<number | null> {
  if (!isRealtimeStreamEnabled()) return null;
  try {
    return await readRealtimeHeadSequence(
      { kind: 'owner', ownerType: 'USER', ownerUserId: userId },
      CLOUD_WORKSPACE_STREAM_FILTER,
    );
  } catch {
    return null;
  }
}

/** What `GET /api/cloud/workspaces` answers, before serialization. */
export interface CloudWorkspaceListing {
  /** Each with its `modelLibrary` access. */
  readonly workspaces: readonly CloudWorkspaceSummary[];
  readonly cloudChatSharingEnabled: boolean;
  /** The page opens no stream the stream route would refuse. */
  readonly realtimeStream: boolean;
  readonly realtimeCursor?: number;
}

/**
 * The caller's project listing: `GET /api/cloud/workspaces` and the web
 * core's `core.workspace.list` (CAN-6111) both answer it. Throws
 * `CloudOwnerOrganizationNotFoundError` when an owner organization no longer
 * has the caller.
 */
export async function readCloudWorkspaceListing(
  user: CurrentAccountUser,
): Promise<CloudWorkspaceListing> {
  const userId = user.id;
  const [[realtimeCursor, workspaces], cloudChatSharingEnabled] =
    await Promise.all([
      workspaceStreamCursor(userId).then(
        async (cursor) => [cursor, await listWorkspaces(userId)] as const,
      ),
      user.isAnonymous
        ? Promise.resolve(false)
        : isCloudChatSharingEnabledForUserId(userId),
    ]);
  const access = createModelLibraryAccessResolver(
    { id: userId, isGuest: user.isAnonymous },
    () => isModelLibraryRequiresPurchaseForBrowserUser(user),
  );
  const organizations = new Map<string, Promise<number>>();
  const ownerId = (externalId: string): Promise<number> => {
    let pending = organizations.get(externalId);
    if (!pending) {
      pending = resolveCloudWorkspaceOwnerOrganization(userId, externalId);
      organizations.set(externalId, pending);
    }
    return pending;
  };
  const projected = await Promise.all(
    workspaces.map(async (workspace) => ({
      ...workspace,
      modelLibrary: await access(
        workspace.ownerOrganizationId
          ? {
              kind: 'organization',
              id: await ownerId(workspace.ownerOrganizationId),
              externalId: workspace.ownerOrganizationId,
            }
          : { kind: 'personal' },
      ),
    })),
  );
  return {
    workspaces: projected,
    cloudChatSharingEnabled,
    realtimeStream: isRealtimeStreamEnabled(),
    ...(realtimeCursor === null ? {} : { realtimeCursor }),
  };
}

/**
 * `GET /api/cloud/workspaces`. The route handler is this responder inside
 * `cloudRoute`; the server-rendered first screen calls it behind the same
 * family gate, so the read has one authorization path and one reader.
 */
export async function respondCloudWorkspaces(
  request: Request,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request, {
    allowAnonymous: true,
  });
  if (!auth.ok) return auth.response;
  try {
    return Response.json(await readCloudWorkspaceListing(auth.user));
  } catch (error) {
    if (error instanceof CloudOwnerOrganizationNotFoundError)
      return Response.json(
        {
          error: {
            code: 'work_owner_not_member',
            message: AI_CREDITS_WORK_OWNER_REFUSED_MESSAGE,
          },
        },
        { status: 403 },
      );
    throw error;
  }
}
