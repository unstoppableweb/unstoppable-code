import type { DaemonRouteRegistryDomain } from './types';

export const ARCHIVE_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    'core.archive.container.list',
    'core.archive.chat.get',
    'core.archive.chat.tab.get',
    'core.archive.chat.summaries.list',
    'core.archive.workEntry.list',
    'core.archive.container.pullRequests.refresh',
    'core.archive.container.summaries.list',
    'core.archive.container.changes.list',
    'core.archive.container.changeDiff.read',
  ],
  leaseBoundPrefixes: ['core.archive.execution.'],
};
