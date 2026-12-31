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
import { isUuid } from '@/lib/uuid';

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

export interface CloudWorkspaceListing {
  readonly workspaces: readonly CloudWorkspaceSummary[];
  readonly cloudChatSharingEnabled: boolean;
  readonly realtimeStream: boolean;
  readonly realtimeCursor?: number;
}

async function withModelLibrary(
  user: CurrentAccountUser,
  workspaces: readonly CloudWorkspaceSummary[],
): Promise<CloudWorkspaceSummary[]> {
  const access = createModelLibraryAccessResolver(
    { id: user.id, isGuest: false },
    () => isModelLibraryRequiresPurchaseForBrowserUser(user),
  );
  const organizations = new Map<string, Promise<number>>();
  const ownerId = (externalId: string): Promise<number> => {
    let pending = organizations.get(externalId);
    if (!pending) {
      pending = resolveCloudWorkspaceOwnerOrganization(user.id, externalId);
      organizations.set(externalId, pending);
    }
    return pending;
  };
  return Promise.all(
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
}

export async function readCloudWorkspaceListed(
  user: CurrentAccountUser,
  workspaceId: string,
): Promise<CloudWorkspaceSummary | null> {
  if (!isUuid(workspaceId)) return null;
  const [workspace] = await withModelLibrary(
    user,
    await listWorkspaces(user.id, workspaceId),
  );
  return workspace ?? null;
}

export async function readCloudWorkspaceListing(
  user: CurrentAccountUser,
): Promise<CloudWorkspaceListing> {
  const userId = user.id;
  const [[realtimeCursor, workspaces], cloudChatSharingEnabled] =
    await Promise.all([
      workspaceStreamCursor(userId).then(
        async (cursor) => [cursor, await listWorkspaces(userId)] as const,
      ),
      isCloudChatSharingEnabledForUserId(userId),
    ]);
  return {
    workspaces: await withModelLibrary(user, workspaces),
    cloudChatSharingEnabled,
    realtimeStream: isRealtimeStreamEnabled(),
    ...(realtimeCursor === null ? {} : { realtimeCursor }),
  };
}

export async function respondCloudWorkspaces(
  request: Request,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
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
