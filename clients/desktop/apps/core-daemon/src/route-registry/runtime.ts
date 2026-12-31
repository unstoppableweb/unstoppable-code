import { CORE_OPERATION_OPERATIONS } from '@canopy/core-runtime/node/operations/daemon';
import {
  CORE_CLIENT_WINDOW_INSTRUCTION_DEFINITIONS,
  CORE_MUTATION_FENCE_INSTRUCTION_DEFINITIONS,
  CORE_VAULT_EXECUTION_SECRET_INSTRUCTION_DEFINITIONS,
  CORE_VAULT_EXECUTION_SECRET_QUERY_DEFINITIONS,
  CORE_VAULT_FAMILY_SEED_INSTRUCTION_DEFINITIONS,
  CORE_VAULT_COPILOT_IMPORT_INSTRUCTION_DEFINITIONS,
  WORKER_FILESYSTEM_ENTRY_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import type { DaemonRouteRegistryDomain } from './types';

export const RUNTIME_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    ...CORE_OPERATION_OPERATIONS,
    // CAN-4730 E2-G: each fence set belongs to its publishing lease.
    ...Object.keys(CORE_MUTATION_FENCE_INSTRUCTION_DEFINITIONS),
    // CAN-8039: tickets and grants belong to the issuing lease.
    ...Object.keys(CORE_CLIENT_WINDOW_INSTRUCTION_DEFINITIONS),
    // CAN-10293: a family seed writes vault material under a live lease only.
    ...Object.keys(CORE_VAULT_FAMILY_SEED_INSTRUCTION_DEFINITIONS),
    // CAN-4513 P9-S1b: the sealed Copilot import, likewise.
    ...Object.keys(CORE_VAULT_COPILOT_IMPORT_INSTRUCTION_DEFINITIONS),
    // CAN-10311: an execution read returns, and a reject invalidates,
    // vault material under a live lease only.
    ...Object.keys(CORE_VAULT_EXECUTION_SECRET_QUERY_DEFINITIONS),
    ...Object.keys(CORE_VAULT_EXECUTION_SECRET_INSTRUCTION_DEFINITIONS),
  ],
  sameKeyFencedOperations: [
    ...Object.keys(WORKER_FILESYSTEM_ENTRY_INSTRUCTION_DEFINITIONS),
  ],
};
