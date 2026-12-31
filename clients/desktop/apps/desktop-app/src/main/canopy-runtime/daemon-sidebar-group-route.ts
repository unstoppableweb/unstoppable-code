import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import { markIpcOperationPayload } from '@canopy/desktop-shared/ipc/operation-failure';
import {
  CoreSidebarGroupListParamsSchema,
  CoreSidebarGroupListResultSchema,
  type SidebarGroupScope,
} from '@canopy/protocol/canopy-core';
import type {
  SidebarItemGroup,
  SidebarItemGroupScope,
} from '@canopy/protocol/sidebar';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import { hasPendingGroupChildBranchesPreferenceOverrideReadOnly } from '../lib/preferences-store';
import { assertWritableScope } from '../lib/read-only-scope';
import {
  SidebarItemGroupsFileTooLargeError,
  SidebarItemGroupsVersionError,
} from '../lib/sidebar-item-groups';
import { validateId } from '../lib/validation';
import { hasRecentlyRemovedWorktrees } from '../lib/workspace-persistence';
import { WorktreeUpdateRefusedError } from '../lib/worktree-update';
import {
  errorPayload,
  onDaemonShared,
} from './electron-daemon-worktree-access';

/**
 * Platforms on which a local window's `sidebar-item-groups:list` reads from
 * core-daemon's W5 host (`core.sidebar.group.list`, CAN-9905). Enabled on
 * macOS, Linux and Windows (`win32: true`).
 */
export const DAEMON_SIDEBAR_GROUP_LIST_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/** How long a sidebar-group list waits on core-daemon before falling back in process. */
export const SIDEBAR_GROUP_LIST_DEADLINE = { ms: 2_000 };

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/**
 * Resolves the IPC scope to a canonical wire scope, preserving main's
 * synchronous id/scope validation and legacy Cowork migration map lookup.
 * Returns `null` when the shape is malformed so main's schema check raises its
 * existing validation error.
 */
function resolveWireScope(scope: unknown): SidebarGroupScope | null {
  if (typeof scope !== 'object' || scope === null || Array.isArray(scope))
    return null;
  const keys = Object.keys(scope);
  if (keys.length !== 1) return null;
  if ('appAdvisor' in scope && scope.appAdvisor === true)
    return { appAdvisor: true };
  if (
    'workspaceLocalId' in scope &&
    typeof scope.workspaceLocalId === 'string'
  ) {
    validateId(scope.workspaceLocalId, 'workspace id');
    assertWritableScope(scope.workspaceLocalId);
    const workspaceId = resolveCoworkWorkspaceId(scope.workspaceLocalId);
    assertWritableScope(workspaceId);
    return { workspaceId };
  }
  return null;
}

const SUPPORTED_SIDEBAR_GROUPS_VERSION = 1;

function unsupportedVersionFrom(details: unknown): number | undefined {
  if (typeof details !== 'object' || details === null || Array.isArray(details))
    return undefined;
  const version = 'version' in details ? details.version : undefined;
  return typeof version === 'number' &&
    Number.isInteger(version) &&
    version > SUPPORTED_SIDEBAR_GROUPS_VERSION
    ? version
    : undefined;
}

function detailString(details: unknown, key: string): string | undefined {
  if (typeof details !== 'object' || details === null || Array.isArray(details))
    return undefined;
  const value: unknown = Reflect.get(details, key);
  return typeof value === 'string' ? value : undefined;
}

function positiveIntegerDetail(
  details: unknown,
  key: string,
): number | undefined {
  if (typeof details !== 'object' || details === null || Array.isArray(details))
    return undefined;
  const value: unknown = Reflect.get(details, key);
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}

/**
 * Bounds Electron main's local read-only fallback with the same finite
 * deadline as the daemon call, aborting the controller on timeout so stalled
 * disk reads stop starting new stages and the IPC settles cleanly (CAN-9905).
 */
export async function withSidebarGroupListFallbackDeadline(
  run: (signal: AbortSignal) => Promise<SidebarItemGroup[]>,
): Promise<SidebarItemGroup[]> {
  const { ms } = SIDEBAR_GROUP_LIST_DEADLINE;
  const deadlineAt = performance.now() + ms;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('Sidebar item group list timed out.'));
    }, ms);
  });
  const read = run(controller.signal);
  try {
    const result = await Promise.race([read, timeout]);
    if (controller.signal.aborted || performance.now() >= deadlineAt) {
      controller.abort();
      throw new Error('Sidebar item group list timed out.');
    }
    return result;
  } catch (error) {
    if (controller.signal.aborted) {
      // Prevent unhandled rejection if the aborted read settles later.
      void read.catch(() => undefined);
    }
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * A local window's `sidebar-item-groups:list` from core-daemon (CAN-9905), or
 * `null` to read in process. A daemon that is unreachable, doesn't advertise
 * the read, declines an unprivileged attached session (`permission_denied`) or
 * misses the deadline leaves main's own read-only snapshot; this read writes
 * nothing. Definite domain refusals (`readOnlyScope`, `unsupportedVersion`,
 * `workspaceUnavailable`) with valid kind propagate directly without redundant
 * local disk I/O (constructing `SidebarItemGroupsVersionError` when
 * `unsupportedVersion` carries an integer `details.version` above 1).
 */
export async function listSidebarItemGroupsOnDaemon(
  scope: SidebarItemGroupScope,
): Promise<SidebarItemGroup[] | null> {
  const platform = hostPlatform();
  if (
    platform === null ||
    DAEMON_SIDEBAR_GROUP_LIST_PLATFORMS[platform] !== true
  )
    return null;
  const wireScope = resolveWireScope(scope);
  if (wireScope === null) return null;
  const params = CoreSidebarGroupListParamsSchema.safeParse({
    scope: wireScope,
  });
  if (!params.success) return null;
  const { ms } = SIDEBAR_GROUP_LIST_DEADLINE;
  const deadlineAt = new Date(Date.now() + ms).toISOString();
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      resolve(null);
    }, ms);
  });
  let answer: unknown;
  try {
    const read = (async (): Promise<unknown> => {
      if ('workspaceId' in wireScope) {
        // Keep main's read-only path while process-local removal tombstones or
        // an active local grouping-preference override are pending.
        if (hasRecentlyRemovedWorktrees(wireScope.workspaceId)) return null;
        if (
          await hasPendingGroupChildBranchesPreferenceOverrideReadOnly(
            controller.signal,
          )
        ) {
          return null;
        }
        if (controller.signal.aborted) return null;
      }
      return onDaemonShared('core.sidebar.group.list', (session) =>
        session.query('core.sidebar.group.list', params.data, {
          signal: controller.signal,
          metadata: { deadlineAt },
        }),
      );
    })();
    answer = await Promise.race([read, expired]);
    if (timedOut) {
      // Prevent unhandled rejection if the underlying read rejects after timeout.
      void read.catch(() => undefined);
      return null;
    }
  } catch (error) {
    if (timedOut || controller.signal.aborted) return null;
    const payload = errorPayload(error);
    if (payload?.kind === 'permission_denied') return null;
    if (
      payload?.code === 'core.sidebar.readOnlyScope' &&
      payload.kind === 'failed_precondition'
    ) {
      throw error;
    }
    if (
      payload?.code === 'core.sidebar.unsupportedVersion' &&
      payload.kind === 'failed_precondition'
    ) {
      const version = unsupportedVersionFrom(payload.details);
      if (version !== undefined)
        throw markIpcOperationPayload(
          new SidebarItemGroupsVersionError(version),
          payload,
        );
      // Never silently bypass a recognized protocol refusal when version
      // details are absent or cannot be parsed into an unsupported version.
      throw error;
    }
    if (
      payload?.code === 'core.sidebar.workspaceUnavailable' &&
      payload.kind === 'resource_exhausted'
    ) {
      const maxBytes = positiveIntegerDetail(payload.details, 'maxBytes');
      const refused =
        detailString(payload.details, 'reason') === 'fileTooLarge' &&
        maxBytes !== undefined
          ? new SidebarItemGroupsFileTooLargeError(maxBytes)
          : new Error(payload.message);
      throw markIpcOperationPayload(refused, payload);
    }
    if (
      payload?.code === 'core.sidebar.workspaceUnavailable' &&
      payload.kind === 'unavailable'
    ) {
      const refused =
        detailString(payload.details, 'reason') === 'worktreesUnavailable'
          ? new WorktreeUpdateRefusedError(
              'worktrees-unavailable',
              payload.message,
            )
          : new Error(payload.message);
      throw markIpcOperationPayload(refused, payload);
    }
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (answer === null || answer === undefined) return null;
  const parsed = CoreSidebarGroupListResultSchema.safeParse(answer);
  if (!parsed.success) return null;
  return parsed.data.groups;
}
