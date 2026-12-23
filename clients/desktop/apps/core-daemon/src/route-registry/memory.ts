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
    // CAN-9905: external memory imports, confirmed and automatic.
    ...CORE_MEMORY_IMPORT_OPERATIONS,
    // CAN-9910 M1a: Explorer CRUD — lease required; the control plane
    // drops the reply when the lease ends (handlers do not check
    // context.signal, so a write may still commit).
    ...CORE_MEMORY_EXPLORER_OPERATIONS,
    // CAN-9910 M2a: consolidation status read and snapshot restore write
    // are both lease-required; a revoked lease drops the reply.
    'core.memory.consolidation.status.get',
    ...CORE_MEMORY_SNAPSHOT_RESTORE_OPERATIONS,
    // CAN-9910 M2b: consolidation run and rebuild — lease required.
    ...CORE_MEMORY_CONSOLIDATION_RUN_OPERATIONS,
  ],
  leaseBoundPrefixes: ['core.memory.sync.'],
  sameKeyFencedOperations: [
    // CAN-9910 M1a: lease-fence retry hint only; no concurrent dedup
    // or result replay until CAN-4733.
    ...CORE_MEMORY_EXPLORER_WRITE_OPERATIONS,
    // CAN-9910 M2a: snapshot restore concurrent dedup.
    ...CORE_MEMORY_SNAPSHOT_RESTORE_OPERATIONS,
    // CAN-9910 M2b: consolidation run and rebuild same-key fence.
    ...CORE_MEMORY_CONSOLIDATION_RUN_OPERATIONS,
  ],
};
