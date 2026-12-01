import {
  readProjectedSidebarItemGroups,
  SIDEBAR_ITEM_GROUP_LIMIT,
  SIDEBAR_ITEM_GROUP_NAME_LIMIT,
} from '@canopy/protocol/sidebar';
import type { ToolServiceOutcome } from '../../define-tool';
import type { ConnectedHostRoute } from '../../host-tool';
import {
  hostProjectGroupListResultSchema,
  type HostProjectGroupListInput,
  type HostProjectGroupListResult,
} from '../../host-wire/task-chat';
import type { ResolvedRemote } from '../../remotes/types';
import { toolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { fitReadPage } from '../hosts/read-result-budget';
import { connectedOrganizationError } from './connected-organization';
import {
  refreshRemote,
  remoteNotFound,
  resolveProjectIdentity,
} from './projection';
import {
  authorizeRemoteProject,
  remoteAgentReads,
  requireActiveRemote,
} from './target';

const GROUP_COLOR_CHARACTERS = 64;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function groupListFailure(): {
  ok: false;
  error: ReturnType<typeof toolError>;
} {
  return {
    ok: false,
    error: toolError('unavailable', 'Groups could not be loaded.'),
  };
}

function tooLarge(): { ok: false; error: ReturnType<typeof toolError> } {
  return {
    ok: false,
    error: toolError(
      'resource_exhausted',
      'The result is larger than this server returns in one call.',
    ),
  };
}

/**
 * True when the snapshot's raw groups could not be listed whole: more groups
 * than a workspace may hold, or a name the projection would clamp. Group
 * names select groups on `task_update`, so a clamped name must never be
 * returned as if it were the group's name.
 */
function exceedsListLimits(rawGroups: readonly unknown[]): boolean {
  if (rawGroups.length > SIDEBAR_ITEM_GROUP_LIMIT) return true;
  return rawGroups.some(
    (group) =>
      record(group) &&
      typeof group.name === 'string' &&
      Array.from(group.name.trim()).length > SIDEBAR_ITEM_GROUP_NAME_LIMIT,
  );
}

/**
 * A project's named groups, read from the workspace's `itemGroups` in a live
 * session snapshot (a group change invalidates that snapshot). A snapshot
 * without readable `itemGroups` is `unavailable`, never an empty list.
 */
export async function runConnectedProjectGroupList(
  input: HostProjectGroupListInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolServiceOutcome<HostProjectGroupListResult>> {
  const organizationError = connectedOrganizationError(input);
  if (organizationError !== null) {
    return { ok: false, error: organizationError };
  }
  try {
    const localWorkspaceId = await resolveProjectIdentity(
      context,
      remote,
      input.projectId,
    );
    if (localWorkspaceId === null) return remoteNotFound();
    const authorized = await authorizeRemoteProject(
      context,
      remote,
      localWorkspaceId,
    );
    if (!authorized.ok) return authorized;
    if (authorized.scope.projectId !== input.projectId) return remoteNotFound();

    const inactive = await requireActiveRemote(remote);
    if (inactive !== null) return inactive;
    const refreshed = await refreshRemote(
      remoteAgentReads(remote),
      context,
      remote,
      { scope: 'workspace', localWorkspaceId },
    );
    if (!refreshed.ok) return refreshed;
    const workspace = refreshed.value.snapshot.entities.find(
      (entity) =>
        entity.entityType === 'workspace' &&
        entity.localId === localWorkspaceId,
    );
    if (
      workspace === undefined ||
      !record(workspace.payload) ||
      !Array.isArray(workspace.payload.itemGroups)
    ) {
      return groupListFailure();
    }
    const rawGroups: readonly unknown[] = workspace.payload.itemGroups;
    if (exceedsListLimits(rawGroups)) return tooLarge();
    const projected = readProjectedSidebarItemGroups(rawGroups);
    if (
      projected.some(
        (group) =>
          Array.from(group.color).length > GROUP_COLOR_CHARACTERS ||
          group.name.length === 0,
      )
    ) {
      return tooLarge();
    }

    const groups = projected.map((group) => ({
      name: group.name,
      color: group.color,
      // One sidebar item per task, as Portal counted: distinct memberships,
      // never a host-provided aggregate.
      taskCount: new Set(group.memberIds).size,
    }));
    const output = { host: input.host, groups };
    const validated = hostProjectGroupListResultSchema.safeParse(output);
    if (!validated.success) return tooLarge();

    const fitted = fitReadPage(groups, (candidate) => ({
      structuredContent: { host: input.host, groups: candidate },
      text: `Loaded ${candidate.length} groups.`,
    }));
    // This read has no public cursor. Never turn a budget fit into a partial,
    // apparently complete group list.
    if (fitted === null || fitted.items.length !== groups.length)
      return tooLarge();

    return {
      ok: true,
      output: validated.data,
      text: `Loaded ${groups.length} groups.`,
    };
  } catch {
    const inactive = await requireActiveRemote(remote).catch(() => null);
    return inactive ?? groupListFailure();
  }
}

export const connectedProjectGroupListRoute: ConnectedHostRoute<
  HostProjectGroupListInput,
  HostProjectGroupListResult
> = {
  connected: runConnectedProjectGroupList,
};
