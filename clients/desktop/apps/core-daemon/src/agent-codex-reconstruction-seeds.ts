import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  defineRuntimeModule,
  isDesktopPeerCaller,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { publishCodexReconstructionSeed } from '@canopy/core-runtime/node/agent/providers/codex/reconstruction-seed-writer';
import {
  StorageWriteRefusedError,
  type StorageHostPlatform,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_AGENT_CODEX_RECONSTRUCTION_SEED_GRANTS,
  CORE_AGENT_CODEX_RECONSTRUCTION_SEED_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';

function hostPlatform(): StorageHostPlatform {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function createDaemonCodexReconstructionSeeds(
  dataRoot: string,
  ownership?: readonly StorageOwnershipRow[],
  platform: StorageHostPlatform = hostPlatform(),
): { readonly module: RuntimeModule } {
  const module = defineRuntimeModule({
    name: 'core.agent.codexReconstructionSeed',
    plane: 'core',
    definitions: {
      queries: {},
      instructions:
        CORE_AGENT_CODEX_RECONSTRUCTION_SEED_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.agent.codexReconstructionSeed.publish': async (
          params,
          context,
        ) => {
          if (!isDesktopPeerCaller(context.caller))
            throw new CanopyOperationError({
              kind: 'permission_denied',
              message: 'Only the launching desktop publishes Codex seeds.',
              retry: { kind: 'never' },
            });
          try {
            return {
              seedId: await publishCodexReconstructionSeed(
                dataRoot,
                params.items,
                ownership,
                platform,
              ),
            };
          } catch (error) {
            throw new CanopyOperationError(
              {
                kind: 'unavailable',
                code: 'core.agent.codexReconstructionSeed.unavailable',
                message: 'The Codex reconstruction seed could not be written.',
                retry: {
                  kind:
                    error instanceof StorageWriteRefusedError
                      ? 'never'
                      : 'same_request',
                },
              },
              error,
            );
          }
        },
      },
      streams: {},
    },
  });
  return { module };
}

export const daemonCodexSeeds = {
  create: createDaemonCodexReconstructionSeeds,
  callerGrants: [CORE_AGENT_CODEX_RECONSTRUCTION_SEED_GRANTS.host],
  operations: Object.keys(
    CORE_AGENT_CODEX_RECONSTRUCTION_SEED_INSTRUCTION_DEFINITIONS,
  ),
} as const;
