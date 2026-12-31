import { CORE_MEMORY_CONSOLIDATION_RUN_OPERATIONS } from '../memory-consolidation-run';
import {
  CORE_MEMORY_EXPLORER_OPERATIONS,
  CORE_MEMORY_EXPLORER_WRITE_OPERATIONS,
} from '../memory-explorer';
import { CORE_MEMORY_IMPORT_OPERATIONS } from '../memory-import';
import { CORE_MEMORY_SNAPSHOT_RESTORE_OPERATIONS } from '../memory-snapshot-restore-module';
import type { DaemonRouteRegistryDomain } from './types';

export const MEMORY_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    'core.memory.snapshot.list',
    'core.memory.orgFeedback.get',
    'core.memory.search',
    'core.memory.entry.get',
    'core.memory.entry.recordBotUsage',
    'core.memory.entry.append',
    'core.memory.scopes.list',
    'core.memory.scope.events',
    'core.memory.chats.search',
    'core.memory.chats.excerpt',
    'core.memory.chats.learn',
    ...CORE_MEMORY_IMPORT_OPERATIONS,
    ...CORE_MEMORY_EXPLORER_OPERATIONS,
    'core.memory.consolidation.status.get',
    ...CORE_MEMORY_SNAPSHOT_RESTORE_OPERATIONS,
    ...CORE_MEMORY_CONSOLIDATION_RUN_OPERATIONS,
  ],
  leaseBoundPrefixes: ['core.memory.sync.'],
  sameKeyFencedOperations: [
    ...CORE_MEMORY_EXPLORER_WRITE_OPERATIONS,
    ...CORE_MEMORY_SNAPSHOT_RESTORE_OPERATIONS,
    ...CORE_MEMORY_CONSOLIDATION_RUN_OPERATIONS,
  ],
};
