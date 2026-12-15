/*
 * In-process Antigravity provider runtime assembler (CAN-9909, Lane 3 PR 6).
 *
 * Only the composing host (`desktop-runtime.ts` on Electron main, or the core
 * daemon's agent host) imports this module and installs its returned
 * `AntigravityRuntimePort` into `@canopy/core-runtime/node/agent/providers/antigravity`.
 * `antigravity-session.ts` stays lazily imported inside `providerFor()`.
 */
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
import { antigravityAdvertisedSchema } from './mcp-schema';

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
