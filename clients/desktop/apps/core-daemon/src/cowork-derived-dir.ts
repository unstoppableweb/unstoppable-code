import { defineRuntimeModule, type RuntimeModule } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { IdentifierValidationError } from '@canopy/core-runtime/node/identifiers';
import { ensureCoworkDerivedDir } from '@canopy/core-runtime/node/workspace/cowork-derived-dir';
import { CORE_COWORK_DERIVED_INSTRUCTIONS } from '@canopy/protocol/canopy-core';

/*
 * CAN-9912 L6: `core.workspace.cowork.derived.ensure`, core-daemon's alone.
 * The daemon is the `workspace_derived` writer: it creates a Cowork
 * workspace's `derived` folder under its own data root when Electron main's
 * Cowork scaffold asks. A malformed id is refused before any path is named;
 * a filesystem failure answers `internal` with no path in its message.
 */

export interface DaemonCoworkDerivedDirOptions {
  readonly dataRoot: string;
}

export function createDaemonCoworkDerivedDirModule(
  options: DaemonCoworkDerivedDirOptions,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.workspace.cowork.derived',
    plane: 'core',
    services: [],
    definitions: {
      queries: {},
      instructions: CORE_COWORK_DERIVED_INSTRUCTIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.workspace.cowork.derived.ensure': async ({ workspaceId }) => {
          try {
            await ensureCoworkDerivedDir(options.dataRoot, workspaceId);
            return {};
          } catch (error) {
            if (error instanceof IdentifierValidationError)
              throw new CanopyOperationError(
                {
                  kind: 'invalid_argument',
                  message: 'The project id is not valid.',
                  retry: { kind: 'never' },
                },
                error,
              );
            throw new CanopyOperationError(
              {
                kind: 'internal',
                message: "The project's data folder couldn't be created.",
                retry: { kind: 'same_request' },
              },
              error,
            );
          }
        },
      },
      streams: {},
    },
  });
}
