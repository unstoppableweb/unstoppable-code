import {
  ARCHIVE_GRANTS,
  CORE_ARCHIVE_COMMAND_INSTRUCTION_DEFINITIONS,
  CORE_ARCHIVE_INSTRUCTION_DEFINITIONS,
  type ArchiveContainerSummary,
  type CanopyCallerDescriptor,
  type CanopyWorkspaceScope,
  type CoreArchiveContainerRestoreResult,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type {
  CanopyDispatcherInstructionHandlerMap,
  CanopyHandlerContext,
} from '../../runtime/types';
import { validateId } from '../identifiers';
import { KeyedOutcomes } from '../operations/keyed-outcomes';
import { deriveCoreLifecycleOperationId } from '../workspace/lifecycle-commands';
import {
  notServed,
  toArchiveContainerSummary,
  validWorkspaceId,
  type ArchivedContainerSummary,
} from './core-archive-list';

/*
 * CAN-9912: daemon-side instruction handlers for `core.archive.container.update`
 * and `core.archive.container.restore`. Both stay gated on the
 * `archived_containers` single-writer ownership flip and #14621 before Electron
 * main routes writes to them.
 */

/** The grants a daemon client needs for archive container writes. */
export const CORE_ARCHIVE_WRITE_CALLER_GRANTS = [ARCHIVE_GRANTS.write] as const;

/** Operation names served by the daemon archive writes module. */
export const CORE_ARCHIVE_WRITE_OPERATIONS = [
  'core.archive.container.update',
  'core.archive.container.restore',
] as const;

export const CORE_ARCHIVE_WRITE_INSTRUCTION_DEFINITIONS = {
  'core.archive.container.update':
    CORE_ARCHIVE_INSTRUCTION_DEFINITIONS['core.archive.container.update'],
  'core.archive.container.restore':
    CORE_ARCHIVE_COMMAND_INSTRUCTION_DEFINITIONS[
      'core.archive.container.restore'
    ],
} as const;

export interface CoreArchiveContainerRestoreHostInput {
  readonly workspaceId: string;
  readonly archiveId: string;
  readonly expectedRevision: number;
  readonly idempotencyKey: string;
  readonly caller: CanopyCallerDescriptor;
}

export interface CoreArchiveContainerRestoreHostResult {
  readonly restoredScope: CanopyWorkspaceScope;
  readonly warnings?: readonly string[];
  readonly restoredWorktreeId?: string;
  readonly restoredEntryId?: string;
  readonly branchName?: string;
}

/** The daemon host backing `core.archive.container.{update,restore}`. */
export interface CoreArchiveWriteHost {
  setLocked(input: {
    readonly workspaceId: string;
    readonly archiveId: string;
    readonly locked: boolean;
  }): Promise<ArchivedContainerSummary>;
  /** The project's name, or null when the index has no such project. */
  workspaceName(workspaceId: string): Promise<string | null>;
  restoreArchive(
    input: CoreArchiveContainerRestoreHostInput,
  ): Promise<CoreArchiveContainerRestoreHostResult>;
}

function validArchiveId(archiveId: string): string {
  try {
    validateId(archiveId, 'archiveId');
  } catch {
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: 'Not a valid archived container id.',
      retry: { kind: 'never' },
    });
  }
  return archiveId;
}

function destinationWorkspaceForRestore(
  scope: CanopyWorkspaceScope,
  caller: CanopyCallerDescriptor,
): string {
  const { workspaceId, authorityId, ...others } = scope;
  if (
    Object.values(others).some((value) => value !== undefined) ||
    (authorityId !== undefined && authorityId !== caller.authorityId)
  ) {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'This host restores an archive only into its own project.',
      details: { reason: 'destination-unavailable' },
      retry: { kind: 'never' },
    });
  }
  if (workspaceId === undefined) {
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: "Name the archive's project in destinationScope.workspaceId.",
      details: { reason: 'destination-workspace-required' },
      retry: { kind: 'never' },
    });
  }
  return validWorkspaceId(workspaceId);
}

function isRetryableError(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.retry.kind !== 'never'
  );
}

export function createCoreArchiveWriteHandlers(
  host: CoreArchiveWriteHost,
  options?: {
    readonly ownAuthority?: (context: CanopyHandlerContext) => void;
  },
): CanopyDispatcherInstructionHandlerMap<
  typeof CORE_ARCHIVE_WRITE_INSTRUCTION_DEFINITIONS
> {
  const ownAuthority = options?.ownAuthority ?? ((): void => undefined);

  const updates = new KeyedOutcomes<{ container: ArchiveContainerSummary }>({
    reusedError: (): CanopyOperationError =>
      new CanopyOperationError({
        kind: 'conflict',
        message: 'This idempotency key was used with other parameters.',
        retry: { kind: 'never' },
      }),
    forget: isRetryableError,
  });

  const restores = new KeyedOutcomes<CoreArchiveContainerRestoreResult>({
    reusedError: (): CanopyOperationError =>
      new CanopyOperationError({
        kind: 'conflict',
        code: 'core.archive.idempotencyKeyReused',
        message: 'This idempotency key was used with other parameters.',
        retry: { kind: 'never' },
      }),
    forget: isRetryableError,
  });

  return {
    'core.archive.container.update': async (params, context) => {
      ownAuthority(context);
      if (params.expectedRevision !== undefined) {
        throw notServed(
          'expectedRevision',
          'This desktop keeps no revision per archived container.',
        );
      }
      const workspaceId = validWorkspaceId(params.workspaceId);
      const archiveId = validArchiveId(params.archiveId);
      const fingerprint = {
        workspaceId,
        archiveId,
        locked: params.locked,
      };
      return await updates.run(context, fingerprint, async () => {
        const [summary, workspaceName] = await Promise.all([
          host.setLocked({
            workspaceId,
            archiveId,
            locked: params.locked,
          }),
          host.workspaceName(workspaceId),
        ]);
        return {
          container: toArchiveContainerSummary(
            summary,
            workspaceId,
            workspaceName ?? workspaceId,
          ),
        };
      });
    },

    'core.archive.container.restore': async (params, context) => {
      ownAuthority(context);
      const workspaceId = destinationWorkspaceForRestore(
        params.destinationScope,
        context.caller,
      );
      if (params.conflictPolicy !== 'fail') {
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          message:
            'This host restores an archive only with the fail conflict policy.',
          details: { reason: 'conflict-policy-unavailable' },
          retry: { kind: 'never' },
        });
      }
      const archiveId = validArchiveId(params.archiveId);
      const idempotencyKey =
        context.metadata.idempotencyKey ?? params._meta.idempotencyKey;
      const fingerprint = {
        workspaceId,
        archiveId,
        expectedRevision: params.expectedRevision,
        conflictPolicy: params.conflictPolicy,
      };
      return await restores.run(context, fingerprint, async () => {
        const restored = await host.restoreArchive({
          workspaceId,
          archiveId,
          expectedRevision: params.expectedRevision,
          idempotencyKey,
          caller: context.caller,
        });
        return {
          operation: {
            operationId: deriveCoreLifecycleOperationId(
              context.caller.principalId,
              'core.archive.container.restore',
              idempotencyKey,
            ),
            kind: 'core.archive.container.restore',
            status: 'completed',
          },
          restoredScope: restored.restoredScope,
          ...(restored.warnings !== undefined
            ? { warnings: [...restored.warnings] }
            : {}),
          ...(restored.restoredWorktreeId !== undefined
            ? { restoredWorktreeId: restored.restoredWorktreeId }
            : {}),
          ...(restored.restoredEntryId !== undefined
            ? { restoredEntryId: restored.restoredEntryId }
            : {}),
          ...(restored.branchName !== undefined
            ? { branchName: restored.branchName }
            : {}),
        };
      });
    },
  };
}

/**
 * `core.archive.container.update` and `core.archive.container.restore` over
 * `host`, with keyed idempotency replay and parameter/scope validation matching
 * the desktop protocol contracts.
 */
export function createCoreArchiveWriteModule(
  host: CoreArchiveWriteHost,
  options?: {
    readonly ownAuthority?: (context: CanopyHandlerContext) => void;
  },
): RuntimeModule {
  const instructions = createCoreArchiveWriteHandlers(host, options);
  return defineRuntimeModule({
    name: 'core.archive.writes',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_ARCHIVE_WRITE_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions,
      streams: {},
    },
  });
}
