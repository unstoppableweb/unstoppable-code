import { AsyncLocalStorage } from 'node:async_hooks';
import type { SidebarItemGroupScope } from '@canopy/protocol/sidebar';
import type { SidebarGroupScope } from '@canopy/protocol/canopy-core';
import {
  createSidebarGroupLifecycleHandlers,
  SidebarGroupRefusedError,
  type SidebarGroupLifecycleHost,
  type SidebarGroupRefusal,
} from '@canopy/core-runtime/node/sidebar-groups';
import type * as SidebarItemGroupsServiceModule from '../services/sidebar-item-groups-service';
import type { SidebarItemGroupCommitOptions } from '../services/sidebar-item-groups-service';
import type { DesktopDomainAdapter } from './desktop-runtime';

let serviceModule: typeof SidebarItemGroupsServiceModule | undefined;
async function loadService(): Promise<typeof SidebarItemGroupsServiceModule> {
  serviceModule ??= await import('../services/sidebar-item-groups-service');
  return serviceModule;
}

const commitCapture = new AsyncLocalStorage<SidebarItemGroupCommitOptions>();

export function runWithSidebarGroupCommitOptions<T>(
  options: SidebarItemGroupCommitOptions,
  run: () => Promise<T>,
): Promise<T> {
  return commitCapture.run(options, run);
}

function serviceScope(scope: SidebarGroupScope): SidebarItemGroupScope {
  return 'appAdvisor' in scope
    ? { appAdvisor: true }
    : { workspaceLocalId: scope.workspaceId };
}

const REFUSAL_CODES: Partial<Record<string, SidebarGroupRefusal>> = {
  group_limit_reached: 'groupLimitReached',
  item_not_groupable: 'itemNotGroupable',
  group_not_found: 'groupNotFound',
};

async function refusalOf(
  error: Error,
): Promise<SidebarGroupRefusal | undefined> {
  const [
    { SidebarItemGroupRefusalError },
    { SidebarItemGroupsVersionError },
    {
      ChatSendAuthorizationRevokedError,
      SIDEBAR_CHANGE_AUTHORIZATION_REVOKED_MESSAGE,
    },
    { READ_ONLY_SCOPE_ERROR },
    { W5CommitRefusedError },
  ] = await Promise.all([
    loadService(),
    import('../lib/sidebar-item-groups'),
    import('../services/chat-dispatch-authorization'),
    import('../lib/read-only-scope'),
    import('@canopy/core-runtime/node/w5/commit-log/errors'),
  ]);
  if (error instanceof SidebarItemGroupRefusalError)
    return REFUSAL_CODES[error.code];
  if (error instanceof SidebarItemGroupsVersionError)
    return 'unsupportedVersion';
  if (
    error instanceof ChatSendAuthorizationRevokedError &&
    error.message === SIDEBAR_CHANGE_AUTHORIZATION_REVOKED_MESSAGE
  )
    return 'callerRefused';
  if (
    error instanceof W5CommitRefusedError &&
    error.reason === 'unapplied-change' &&
    error.message ===
      'An earlier change to the worktree list has not finished saving.'
  )
    return 'unappliedChange';
  if (error.message === READ_ONLY_SCOPE_ERROR) return 'readOnlyScope';
  if (error.message === 'Sidebar group project is unavailable')
    return 'workspaceUnavailable';
  if (error.message === 'Invalid sidebar group move anchor')
    return 'invalidAnchor';
  return undefined;
}

async function typed<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const refusal = error instanceof Error ? await refusalOf(error) : undefined;
    if (refusal !== undefined && error instanceof Error)
      throw new SidebarGroupRefusedError(refusal, error);
    throw error;
  }
}

function commitOptions(): SidebarItemGroupCommitOptions {
  return commitCapture.getStore() ?? {};
}

export const DESKTOP_SIDEBAR_GROUP_HOST: SidebarGroupLifecycleHost = {
  create: ({ scope, ...rest }) =>
    typed(async () =>
      (await loadService()).sidebarItemGroupsService.create(
        { scope: serviceScope(scope), ...rest },
        commitOptions(),
      ),
    ),
  update: ({ scope, ...rest }) =>
    typed(async () =>
      (await loadService()).sidebarItemGroupsService.update(
        { scope: serviceScope(scope), ...rest },
        commitOptions(),
      ),
    ),
  ungroup: ({ scope, ...rest }) =>
    typed(async () =>
      (await loadService()).sidebarItemGroupsService.ungroup(
        { scope: serviceScope(scope), ...rest },
        commitOptions(),
      ),
    ),
  moveItem: ({ scope, ...rest }) =>
    typed(async () =>
      (await loadService()).sidebarItemGroupsService.moveItem(
        { scope: serviceScope(scope), ...rest },
        commitOptions(),
      ),
    ),
  moveGroup: ({ scope, ...rest }) =>
    typed(async () =>
      (await loadService()).sidebarItemGroupsService.moveGroup(
        { scope: serviceScope(scope), ...rest },
        commitOptions(),
      ),
    ),
};

export function createCoreSidebarGroupAdapter(
  host: SidebarGroupLifecycleHost = DESKTOP_SIDEBAR_GROUP_HOST,
): DesktopDomainAdapter {
  const handlers = createSidebarGroupLifecycleHandlers(host);
  return {
    instructions: {
      'core.sidebar.group.create': handlers['core.sidebar.group.create'],
      'core.sidebar.group.update': handlers['core.sidebar.group.update'],
      'core.sidebar.group.ungroup': handlers['core.sidebar.group.ungroup'],
      'core.sidebar.group.item.move': handlers['core.sidebar.group.item.move'],
      'core.sidebar.group.move': handlers['core.sidebar.group.move'],
    },
  };
}
