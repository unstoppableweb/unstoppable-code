import {
  ARCHIVE_GRANTS,
  CORE_ARCHIVE_DELETE_INSTRUCTION_DEFINITIONS,
  type ArchiveContainerDeleteParams,
  type ArchiveContainerDeleteResult,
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
import { validWorkspaceId } from './core-archive-list';

/*
 * CAN-9912: daemon-side instruction handler for `core.archive.container.delete`
 * (covering `archived-containers:delete`, row 72). Remains gated on the
 * `archived_containers` single-writer ownership flip, `#14621` (archive
 * host-Git / archive I/O), and `#12932` (chat-search cleanup) before Electron
 * main routes deletions to it.
 */

/** The grants a daemon client needs for archive container deletion. */
export const CORE_ARCHIVE_DELETE_CALLER_GRANTS = [
  ARCHIVE_GRANTS.write,
] as const;

/** Operation names served by the daemon archive delete module. */
export const CORE_ARCHIVE_DELETE_OPERATIONS = [
  'core.archive.container.delete',
] as const;

/** Host implementation for daemon-side `core.archive.container.delete`. */
export interface CoreArchiveDeleteHost {
  deleteContainer(
    params: {
      readonly workspaceId: string;
      readonly archiveId: string;
      readonly expectedRevision: number;
    },
    context: CanopyHandlerContext,
  ): Promise<ArchiveContainerDeleteResult>;
}

export type CoreArchiveDeleteInstructionHandlers =
  CanopyDispatcherInstructionHandlerMap<
    typeof CORE_ARCHIVE_DELETE_INSTRUCTION_DEFINITIONS
  >;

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

/**
 * Builds the pre-effect abort error for an archive delete context: reports
 * `deadline_exceeded` (retry `same_idempotency_key`) when the request deadline
 * elapsed or the dispatcher aborted for `'deadline'`, and `cancelled`
 * otherwise.
 */
export function archiveDeleteAbortError(
  context: CanopyHandlerContext,
): CanopyOperationError {
  const deadlineAt = context.metadata.deadlineAt;
  const deadlineMs =
    deadlineAt === undefined ? Number.NaN : Date.parse(deadlineAt);
  if (
    context.signal.reason === 'deadline' ||
    (Number.isFinite(deadlineMs) && deadlineMs <= Date.now())
  ) {
    return new CanopyOperationError({
      kind: 'deadline_exceeded',
      message: 'The archive delete request deadline elapsed before execution.',
      retry: { kind: 'same_idempotency_key' },
    });
  }
  return new CanopyOperationError({
    kind: 'cancelled',
    message: 'The archive delete request was cancelled before execution.',
    retry: { kind: 'never' },
  });
}

/**
 * Throws before admission or irreversible effects if the request has been
 * cancelled or its wall-clock deadline has elapsed.
 */
export function assertArchiveDeleteRequestActive(
  context: CanopyHandlerContext,
): void {
  const deadlineAt = context.metadata.deadlineAt;
  const deadlineMs =
    deadlineAt === undefined ? Number.NaN : Date.parse(deadlineAt);
  if (
    context.signal.aborted ||
    (Number.isFinite(deadlineMs) && deadlineMs <= Date.now())
  ) {
    throw archiveDeleteAbortError(context);
  }
}

/**
 * Retryable pre-effect refusals and pre-effect cancellations release the
 * idempotency key so a caller can refresh (e.g. unlock, finish restore, or
 * refresh revision) and retry cleanly.
 */
function shouldForgetDeleteOutcome(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    (error.payload.retry.kind !== 'never' || error.payload.kind === 'cancelled')
  );
}

/**
 * Builds the `core.archive.container.delete` handler over `host` with
 * authority validation, identifier validation, deadline enforcement, and keyed
 * idempotency replay/conflict handling.
 */
export function createCoreArchiveDeleteHandlers(
  host: CoreArchiveDeleteHost,
  ownAuthority: (context: CanopyHandlerContext) => void = () => undefined,
): CoreArchiveDeleteInstructionHandlers {
  const deletions = new KeyedOutcomes<ArchiveContainerDeleteResult>({
    reusedError: (): CanopyOperationError =>
      new CanopyOperationError({
        kind: 'conflict',
        message: 'This idempotency key was used with other parameters.',
        retry: { kind: 'never' },
      }),
    forget: shouldForgetDeleteOutcome,
  });

  return {
    'core.archive.container.delete': async (
      params: ArchiveContainerDeleteParams,
      context: CanopyHandlerContext,
    ): Promise<ArchiveContainerDeleteResult> => {
      ownAuthority(context);
      const workspaceId = validWorkspaceId(params.workspaceId);
      const archiveId = validArchiveId(params.archiveId);
      assertArchiveDeleteRequestActive(context);

      const semanticParams = {
        workspaceId,
        archiveId,
        expectedRevision: params.expectedRevision,
      };
      return deletions.run(context, semanticParams, () =>
        host.deleteContainer(semanticParams, context),
      );
    },
  };
}

/** Runtime module serving `core.archive.container.delete` on core-daemon. */
export function createCoreArchiveDeleteModule(
  host: CoreArchiveDeleteHost,
  ownAuthority?: (context: CanopyHandlerContext) => void,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.archive.delete',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_ARCHIVE_DELETE_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: createCoreArchiveDeleteHandlers(host, ownAuthority),
      streams: {},
    },
  });
}
