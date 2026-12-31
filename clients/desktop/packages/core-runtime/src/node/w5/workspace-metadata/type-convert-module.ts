import {
  CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS,
  CoreWorkspaceTypeConvertResultSchema,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeInstructionGuard,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../../runtime/errors';
import {
  CoreLifecycleRefusedError,
  toCoreLifecycleWireError,
} from '../../workspace/source-composition-wire-errors';
import {
  createW5DaemonMetadataBinding,
  type W5DaemonMetadataBindingOptions,
} from './daemon-binding';

/*
 * `core.workspace.type.convert` on the daemon's W5 host (CAN-9912,
 * CAN-3819), for the conversion to single-repo only. It writes the source
 * repository's `canopy.json`, so only the launching desktop's proven peer
 * reaches it, through a marker `core.workspace.write` alone does not carry
 * (the hook settings save's rule, CAN-4413). The desktop lifecycle caller
 * rule (Q8) names Electron's own principals, which no daemon connection
 * has; the marker is this host's form of it.
 */

const TYPE_CONVERT = 'core.workspace.type.convert';

/** The workspace writes the daemon hosts for its desktop peer (CAN-9912). */
export const W5_HOSTED_TYPE_CONVERT_OPERATIONS: readonly string[] = [
  TYPE_CONVERT,
];

/** The marker only the launching desktop's proven peer holds (CAN-9912). */
export const DAEMON_TYPE_CONVERT_PEER_GRANT = 'core.workspace.type.write';
export const DAEMON_TYPE_CONVERT_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [DAEMON_TYPE_CONVERT_PEER_GRANT];

const DEFINITION =
  CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS[TYPE_CONVERT];

export interface W5HostedTypeConvertModuleOptions extends W5DaemonMetadataBindingOptions {
  /**
   * The daemon's instruction guard, run when a new key is admitted (a
   * same-key retry replays first) and released once settled.
   */
  readonly guard?: RuntimeInstructionGuard;
}

/** `core.workspace.type.convert` to single-repo on the daemon's W5 host. */
export function createW5HostedTypeConvertModule(
  options: W5HostedTypeConvertModuleOptions,
): RuntimeModule {
  const binding = createW5DaemonMetadataBinding(options);
  return defineRuntimeModule({
    name: 'core.workspace.type',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: { [TYPE_CONVERT]: DEFINITION },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        [TYPE_CONVERT]: async (params, context) => {
          if (!context.caller.grants.includes(DAEMON_TYPE_CONVERT_PEER_GRANT))
            throw new CanopyOperationError({
              kind: 'permission_denied',
              message: 'Converting this project is unavailable on this host.',
              details: { reason: 'caller-refused' },
              retry: { kind: 'never' },
            });
          const idempotencyKey = context.metadata.idempotencyKey;
          // The dispatcher refuses a keyed instruction without a key first.
          if (!idempotencyKey)
            throw new Error('An idempotency key is required.');
          const releases: (() => void)[] = [];
          try {
            if (params.targetKind !== 'single_repo')
              throw new CoreLifecycleRefusedError(
                'feature-unavailable',
                'Converting a project to multi-repo is unavailable on this host.',
              );
            if (!options.typeConversion)
              throw new CoreLifecycleRefusedError(
                'feature-unavailable',
                'Converting this project is unavailable on this host.',
              );
            const converted = await binding
              .forCall(context.caller.principalId, {
                admitAddress: async () => {
                  const release = await options.guard?.(
                    TYPE_CONVERT,
                    params,
                    context,
                  );
                  if (release) releases.push(release);
                },
              })
              .convertToSingleRepo({
                workspaceId: params.workspaceId,
                ...(params.expectedRevision !== undefined && {
                  expectedRevision: params.expectedRevision,
                }),
                idempotencyKey,
                source: 'desktop',
              });
            return CoreWorkspaceTypeConvertResultSchema.parse(converted);
          } catch (error) {
            throw toCoreLifecycleWireError(DEFINITION, TYPE_CONVERT, error);
          } finally {
            for (const release of releases) release();
          }
        },
      },
      streams: {},
    },
  });
}
