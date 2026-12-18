import {
  CanopyOperationError,
  defineRuntimeModule,
  isDesktopPeerCaller,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { publishCodexReconstructionSeed } from '@canopy/core-runtime/node/agent/providers/codex/reconstruction-seed-writer';
import {
  assertStorageWriteAllowed,
  STORAGE_OWNERSHIP,
  StorageWriteRefusedError,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_AGENT_CODEX_RECONSTRUCTION_SEED_GRANTS,
  CORE_AGENT_CODEX_RECONSTRUCTION_SEED_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';

/*
 * Codex reconstruction seeds on core-daemon (CAN-9909 P4a), on macOS, Linux
 * and Windows. Only the launching desktop's proven peer may publish. Inert
 * until the compiled row names the daemon the seeds' writer (P4a cut 3):
 * until then every publish is refused with nothing written, and Electron
 * main keeps writing seeds through desktop-shared.
 */

function createDaemonCodexReconstructionSeeds(
  dataRoot: string,
  /** Tests only: the compiled storage rows otherwise. */
  ownership?: readonly StorageOwnershipRow[],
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
            // Inert until the row names the daemon its writer (P4a cut 3).
            assertStorageWriteAllowed(
              'codex_reconstruction_seeds',
              'daemon',
              ownership ?? STORAGE_OWNERSHIP,
            );
            return {
              seedId: await publishCodexReconstructionSeed(
                dataRoot,
                params.items,
              ),
            };
          } catch (error) {
            throw new CanopyOperationError(
              {
                kind: 'unavailable',
                code: 'core.agent.codexReconstructionSeed.unavailable',
                message: 'The Codex reconstruction seed could not be written.',
                // The rows refusing the daemon is not transient on this host.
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

/**
 * What the daemon composes: the module, the grant only the launching
 * desktop's proven peer gets (`connectionCaller`), and the operations bound
 * to an interface lease.
 */
export const daemonCodexSeeds = {
  create: createDaemonCodexReconstructionSeeds,
  callerGrants: [CORE_AGENT_CODEX_RECONSTRUCTION_SEED_GRANTS.host],
  operations: Object.keys(
    CORE_AGENT_CODEX_RECONSTRUCTION_SEED_INSTRUCTION_DEFINITIONS,
  ),
} as const;
