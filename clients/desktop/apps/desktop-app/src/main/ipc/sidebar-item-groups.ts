import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type {
  SidebarItemGroup,
  SidebarItemGroupScope,
} from '@canopy/protocol/sidebar';
import { registerIpcHandler } from './register';
import {
  isDaemonSidebarGroupProject,
  sidebarItemGroupsService,
  type SidebarItemGroupCommitOptions,
} from '../services/sidebar-item-groups-service';
import { assertSidebarChangeAuthorized } from '../services/chat-dispatch-authorization';
import {
  isRemoteBridgeSender,
  listGoneRemoteBridgeIds,
  remoteBridgeCommitGuard,
} from '../remote-control/host/bridge-window';
import {
  listSidebarItemGroupsOnDaemon,
  withSidebarGroupListFallbackDeadline,
} from '../canopy-runtime/daemon-sidebar-group-route';
import {
  W5_PROJECTION_ONLY_READ,
  withW5ProjectionOnlyRead,
} from '../lib/w5-fallback-read';
import { randomUUID } from 'node:crypto';
import {
  CORE_SIDEBAR_GROUP_INSTRUCTION_DEFINITIONS,
  CoreSidebarGroupCreateResultSchema,
  type SidebarGroupScope,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type CanopyInstructionOptions } from '@canopy/core-runtime';
import { validateId } from '../lib/validation';
import { getActiveDesktopRuntime } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { preserveRuntimeCauseError } from '../canopy-runtime/runtime-cause-error';
import { runWithSidebarGroupCommitOptions } from '../canopy-runtime/core-sidebar-group-adapter';
import { onSidebarItemGroupsChanged } from '../lib/sidebar-item-groups';
import { sendToAllWindows } from '../lib/window-send';
import { scheduleDesktopSessionSnapshotInvalidation } from '../services/desktop-session-snapshot-invalidation';
import {
  routeSidebarGroupWrite,
  type DaemonSidebarGroupOperation,
  type DaemonWorktreeSettingsCall,
} from '../lib/daemon-worktree-settings-route';

let stopProjection: (() => void) | undefined;

/**
 * A remote caller's pairing, captured at entry before any wait, so a bridge
 * closing mid-call can never fall back to local authority (CAN-8093). The
 * service checks it again inside its lock, before it writes. Undefined for
 * this computer's own windows.
 */
function commitOptions(event: {
  readonly sender: { readonly id: number };
}): SidebarItemGroupCommitOptions {
  const canCommit = remoteBridgeCommitGuard(event.sender);
  assertSidebarChangeAuthorized(canCommit);
  return canCommit === undefined ? {} : { canCommit };
}

/** The ids a group request names, read without trusting its shape. */
function requestIds(request: unknown): {
  workspaceLocalId?: unknown;
  ids: unknown[];
  groupId?: unknown;
} {
  if (typeof request !== 'object' || request === null) return { ids: [] };
  const scope = 'scope' in request ? request.scope : undefined;
  return {
    workspaceLocalId:
      typeof scope === 'object' && scope !== null && 'workspaceLocalId' in scope
        ? scope.workspaceLocalId
        : undefined,
    ids: [
      'itemId' in request ? request.itemId : undefined,
      'before' in request ? request.before : undefined,
      'after' in request ? request.after : undefined,
    ],
    groupId: 'groupId' in request ? request.groupId : undefined,
  };
}

/**
 * The service's own id checks with its labels, so a malformed id keeps
 * today's message rather than the operation schema's.
 */
function assertGroupIds(request: unknown): void {
  const { workspaceLocalId, ids, groupId } = requestIds(request);
  if (typeof workspaceLocalId === 'string')
    validateId(workspaceLocalId, 'sidebar id');
  const [itemId, before, after] = ids;
  if (typeof itemId === 'string') validateId(itemId, 'sidebar id');
  if (typeof groupId === 'string') {
    if (!groupId.startsWith('grp-')) throw new Error('Invalid group id prefix');
    validateId(groupId.slice(4), 'group id');
  }
  for (const anchor of [before, after])
    if (typeof anchor === 'string') validateId(anchor, 'sidebar id');
}

/** The request with the channel's `workspaceLocalId` scope as `workspaceId`. */
function groupParams(request: unknown): unknown {
  if (typeof request !== 'object' || request === null) return request;
  const { workspaceLocalId } = requestIds(request);
  const scope = 'scope' in request ? request.scope : undefined;
  return {
    ...request,
    scope:
      typeof workspaceLocalId === 'string' &&
      typeof scope === 'object' &&
      scope !== null &&
      Object.keys(scope).length === 1
        ? { workspaceId: workspaceLocalId }
        : scope,
  };
}

function schemaRefusal(name: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message: `The ${name} request does not match its schema.`,
    retry: { kind: 'never' },
  });
}

const DESKTOP_SIDEBAR_CALL: Pick<CanopyInstructionOptions, 'caller'> = {
  caller: {
    principalId: 'local-desktop-user',
    clientInstanceId: 'desktop-main-sidebar-item-groups',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: ['core.sidebar.write'],
  },
};

/**
 * A local window's write for a code project, sent to core-daemon when its
 * route takes it (CAN-9912 B-1). `null` keeps the write in process: a paired
 * remote window (CAN-8398), the Default Bot, and a Cowork or Bot project,
 * whose groups main still writes.
 */
function routeGroupWrite(
  operation: DaemonSidebarGroupOperation,
  options: SidebarItemGroupCommitOptions,
  scope: SidebarGroupScope,
  call: DaemonWorktreeSettingsCall,
): Promise<{ readonly result: unknown } | null> {
  if (options.canCommit !== undefined || !('workspaceId' in scope))
    return Promise.resolve(null);
  const { workspaceId } = scope;
  return routeSidebarGroupWrite(
    operation,
    workspaceId,
    () => isDaemonSidebarGroupProject(workspaceId),
    call,
  );
}

/**
 * The group writes on the desktop dispatcher (CAN-4727 L7c). Each captures
 * the pairing at entry, checks ids as the service does, then runs its
 * operation inside that capture and rethrows the host's own error.
 */
const groupWrites = {
  async create(
    event: { readonly sender: { readonly id: number } },
    request: unknown,
  ): Promise<SidebarItemGroup> {
    const options = commitOptions(event);
    assertGroupIds(request);
    const name = 'core.sidebar.group.create';
    const parsed = CORE_SIDEBAR_GROUP_INSTRUCTION_DEFINITIONS[
      name
    ].params.safeParse(groupParams(request));
    if (!parsed.success) throw schemaRefusal(name);
    const sent = await routeGroupWrite(
      name,
      options,
      parsed.data.scope,
      (client, call) => client.instruction(name, parsed.data, call),
    );
    if (sent)
      return CoreSidebarGroupCreateResultSchema.parse(sent.result).group;
    const { group } = await runWithSidebarGroupCommitOptions(options, () =>
      preserveRuntimeCauseError(
        getActiveDesktopRuntime().instruction(name, parsed.data, {
          ...DESKTOP_SIDEBAR_CALL,
          metadata: { idempotencyKey: randomUUID() },
        }),
      ),
    );
    return group;
  },
  async update(
    event: { readonly sender: { readonly id: number } },
    request: unknown,
  ): Promise<void> {
    const options = commitOptions(event);
    assertGroupIds(request);
    const name = 'core.sidebar.group.update';
    const parsed = CORE_SIDEBAR_GROUP_INSTRUCTION_DEFINITIONS[
      name
    ].params.safeParse(groupParams(request));
    if (!parsed.success) throw schemaRefusal(name);
    const sent = await routeGroupWrite(
      name,
      options,
      parsed.data.scope,
      (client, call) => client.instruction(name, parsed.data, call),
    );
    if (sent) return;
    await runWithSidebarGroupCommitOptions(options, () =>
      preserveRuntimeCauseError(
        getActiveDesktopRuntime().instruction(name, parsed.data, {
          ...DESKTOP_SIDEBAR_CALL,
          metadata: { idempotencyKey: randomUUID() },
        }),
      ),
    );
  },
  async ungroup(
    event: { readonly sender: { readonly id: number } },
    request: unknown,
  ): Promise<void> {
    const options = commitOptions(event);
    assertGroupIds(request);
    const name = 'core.sidebar.group.ungroup';
    const parsed = CORE_SIDEBAR_GROUP_INSTRUCTION_DEFINITIONS[
      name
    ].params.safeParse(groupParams(request));
    if (!parsed.success) throw schemaRefusal(name);
    const sent = await routeGroupWrite(
      name,
      options,
      parsed.data.scope,
      (client, call) => client.instruction(name, parsed.data, call),
    );
    if (sent) return;
    await runWithSidebarGroupCommitOptions(options, () =>
      preserveRuntimeCauseError(
        getActiveDesktopRuntime().instruction(name, parsed.data, {
          ...DESKTOP_SIDEBAR_CALL,
          metadata: { idempotencyKey: randomUUID() },
        }),
      ),
    );
  },
  async moveItem(
    event: { readonly sender: { readonly id: number } },
    request: unknown,
  ): Promise<void> {
    const options = commitOptions(event);
    assertGroupIds(request);
    const name = 'core.sidebar.group.item.move';
    const parsed = CORE_SIDEBAR_GROUP_INSTRUCTION_DEFINITIONS[
      name
    ].params.safeParse(groupParams(request));
    if (!parsed.success) throw schemaRefusal(name);
    const sent = await routeGroupWrite(
      name,
      options,
      parsed.data.scope,
      (client, call) => client.instruction(name, parsed.data, call),
    );
    if (sent) return;
    await runWithSidebarGroupCommitOptions(options, () =>
      preserveRuntimeCauseError(
        getActiveDesktopRuntime().instruction(name, parsed.data, {
          ...DESKTOP_SIDEBAR_CALL,
          metadata: { idempotencyKey: randomUUID() },
        }),
      ),
    );
  },
  async moveGroup(
    event: { readonly sender: { readonly id: number } },
    request: unknown,
  ): Promise<void> {
    const options = commitOptions(event);
    assertGroupIds(request);
    const name = 'core.sidebar.group.move';
    const parsed = CORE_SIDEBAR_GROUP_INSTRUCTION_DEFINITIONS[
      name
    ].params.safeParse(groupParams(request));
    if (!parsed.success) throw schemaRefusal(name);
    const sent = await routeGroupWrite(
      name,
      options,
      parsed.data.scope,
      (client, call) => client.instruction(name, parsed.data, call),
    );
    if (sent) return;
    await runWithSidebarGroupCommitOptions(options, () =>
      preserveRuntimeCauseError(
        getActiveDesktopRuntime().instruction(name, parsed.data, {
          ...DESKTOP_SIDEBAR_CALL,
          metadata: { idempotencyKey: randomUUID() },
        }),
      ),
    );
  },
};

/** Group collapse is not part of core.sidebar.group.update; it stays here. */
function carriesCollapsed(request: unknown): boolean {
  return (
    typeof request === 'object' &&
    request !== null &&
    'collapsed' in request &&
    request.collapsed !== undefined
  );
}

/** Additive, unmigrated core-owned host IPC; the canonical registry writers stay in place. */
export function registerSidebarItemGroupHandlers(): void {
  stopProjection?.();
  stopProjection = onSidebarItemGroupsChanged((workspaceId) => {
    const scope: SidebarItemGroupScope =
      // Default Bot only: the Portal scope has a dedicated Orchestrator key.
      workspaceId === 'app-advisor'
        ? { appAdvisor: true }
        : { workspaceLocalId: workspaceId };
    sendToAllWindows(IPC_CHANNELS.sidebarItemGroupsChanged, scope);
    scheduleDesktopSessionSnapshotInvalidation();
  });
  registerIpcHandler<[SidebarItemGroupScope], SidebarItemGroup[]>(
    IPC_CHANNELS.sidebarItemGroupsList,
    async (event, scope) => {
      // Local windows read from core-daemon's W5 host (CAN-9905); paired
      // remote windows (including a bridge torn down after the call was
      // queued) keep main's own bounded read-only snapshot (CAN-8398).
      const isRemoteBridge =
        isRemoteBridgeSender(event.sender) ||
        listGoneRemoteBridgeIds().includes(event.sender.id);
      const daemonGroups = isRemoteBridge
        ? null
        : await listSidebarItemGroupsOnDaemon(scope);
      return (
        daemonGroups ??
        withSidebarGroupListFallbackDeadline((signal) =>
          isRemoteBridge
            ? sidebarItemGroupsService.list(scope, { signal, paired: true })
            : withW5ProjectionOnlyRead(W5_PROJECTION_ONLY_READ, () =>
                sidebarItemGroupsService.list(scope, { signal }),
              ),
        )
      );
    },
  );
  registerIpcHandler<[unknown], SidebarItemGroup>(
    IPC_CHANNELS.sidebarItemGroupsCreate,
    (event, request) => groupWrites.create(event, request),
  );
  registerIpcHandler<[unknown], void>(
    IPC_CHANNELS.sidebarItemGroupsUpdate,
    (event, request) =>
      carriesCollapsed(request)
        ? sidebarItemGroupsService.update(request, commitOptions(event))
        : groupWrites.update(event, request),
  );
  registerIpcHandler<[unknown], void>(
    IPC_CHANNELS.sidebarItemGroupsUngroup,
    (event, request) => groupWrites.ungroup(event, request),
  );
  registerIpcHandler<[unknown], void>(
    IPC_CHANNELS.sidebarItemGroupsMoveItem,
    (event, request) => groupWrites.moveItem(event, request),
  );
  registerIpcHandler<[unknown], void>(
    IPC_CHANNELS.sidebarItemGroupsMoveGroup,
    (event, request) => groupWrites.moveGroup(event, request),
  );
}
