import type { DaemonRouteRegistryDomain } from './types';

export const ARCHIVE_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    'core.worktree.archive',
    'core.worktree.delete',
    'core.archive.container.list',
    'core.archive.chat.get',
    'core.archive.chat.tab.get',
    'core.archive.chat.summaries.list',
    'core.archive.workEntry.list',
    'core.archive.container.pullRequests.refresh',
    'core.archive.container.summaries.list',
    'core.archive.container.changes.list',
    'core.archive.container.changeDiff.read',
    'core.archive.container.delete',
    'core.archive.container.update',
    'core.archive.container.restore',
    'core.archive.container.setLocked',
    'core.archive.container.purge',
  ],
  leaseBoundPrefixes: ['core.archive.execution.'],
  sameKeyFencedOperations: [
    'core.worktree.delete',
    'core.archive.container.delete',
    'core.archive.container.update',
    'core.archive.container.restore',
    'core.archive.container.setLocked',
    'core.archive.container.purge',
  ],
};
