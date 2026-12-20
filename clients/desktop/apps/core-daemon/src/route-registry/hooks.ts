import { CORE_HOOK_RUN_OPERATIONS } from '@canopy/core-runtime/node/initiated-work/daemon-hook-runs';
import { CORE_HOOK_QUEUE_OPERATIONS } from '@canopy/protocol/canopy-core';
import {
  CORE_HOOK_CONFIG_OPERATIONS,
  CORE_HOOK_CONFIG_WRITE_OPERATIONS,
} from '../hook-config';
import type { DaemonRouteRegistryDomain } from './types';

export const HOOKS_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    'core.initiatedWork.source.get',
    'core.initiatedWork.source.list',
    'core.initiatedWork.watcher.list',
    'core.initiatedWork.watcher.create',
    'core.initiatedWork.watcher.delete',
    'core.initiatedWork.watcher.firingHold.set',
    'core.initiatedWork.watcher.firingHold.release',
    'core.initiatedWork.watcher.delivery.acknowledge',
    ...CORE_HOOK_RUN_OPERATIONS,
    ...CORE_HOOK_QUEUE_OPERATIONS,
    ...CORE_HOOK_CONFIG_OPERATIONS,
  ],
  sameKeyFencedOperations: [...CORE_HOOK_CONFIG_WRITE_OPERATIONS],
};
