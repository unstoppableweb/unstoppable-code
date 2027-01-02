import type { AntigravityRuntimePort } from '@canopy/core-runtime/node/agent/providers/antigravity';
import type { AgentProviderHostTypeAugmentationsLoaded } from '../host-type-augmentations';
import {
  antigravityChildCapabilityRefusal,
  createAntigravityDelegationRunner,
} from './antigravity-runner';
import { getAntigravityWorkerRuntime } from './antigravity-worker-runtime';
import { captureAntigravityCapabilitySnapshot } from './capability-snapshot';
import {
  getAntigravityConnectionGeneration,
  onAntigravityDisconnect,
  retireAntigravityConnection,
} from './connection-generation';
import {
  antigravityChildAdmission,
  antigravityDelegateRawModel,
  antigravityNativeDiscoveryIsolation,
} from './delegation-admission';
import { openAntigravityExtensions } from './extensions';
import { mcpToolDeclarationKey } from './external-mcp-schemas';
import { antigravityAdvertisedSchema } from '@canopy/desktop-shared/node/antigravity/mcp-schema';

export type _AntigravityAugmentations =
  AgentProviderHostTypeAugmentationsLoaded;

export function createAntigravityProviderRuntime(): AntigravityRuntimePort {
  return {
    getAntigravityWorkerRuntime,
    createAntigravityDelegationRunner,
    antigravityChildCapabilityRefusal,
    openAntigravityExtensions,
    captureAntigravityCapabilitySnapshot,
    antigravityAdvertisedSchema,
    mcpToolDeclarationKey,
    getAntigravityConnectionGeneration,
    onAntigravityDisconnect,
    retireAntigravityConnection,
    antigravityChildAdmission,
    antigravityDelegateRawModel,
    antigravityNativeDiscoveryIsolation,
  };
}
