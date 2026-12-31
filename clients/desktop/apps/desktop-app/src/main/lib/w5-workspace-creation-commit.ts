import { w5RecordReadPaths } from './paths';
import type { W5RepositoryLock } from './w5-repository-locks';
import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { isMissingFileError } from './fs-utils';
import { IdentifierValidationError, validateId } from './validation';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  workspaceCreationDiagnosticsSchema,
  type WorkspaceCreationDiagnostics,
  type WorkspaceCreationRepository,
} from './w5-workspace-creation-diagnostics';
import { getW5IdentityStore } from './w5-commit-log-file-store';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { W5CommitOptions } from './w5-commit-log-file-store';
import { commitW5BoundaryStep } from './w5-composition-operation';
import { isW5CaptureWorkspaceId } from '@canopy/core-runtime/node/w5/commit-log/worker-contract';

export interface WorkspaceCreationReservationOptions {
  releaseBeforeEffects?: boolean;
}

interface CreationCommitContext {
  options: W5CommitOptions;
  active: boolean;
  beforeEffects?: () => void;
  identityReservationId?: string;
  effectsStarted?: boolean;
  diagnostics?: WorkspaceCreationDiagnostics;
  preEffectFailure?: (error: unknown) => void;
}
const context = new AsyncLocalStorage<CreationCommitContext>();

export function markWorkspaceCreationEffectsStarted(): void {
  const scope = context.getStore();
  if (scope?.active) {
    scope.effectsStarted = true;
    scope.beforeEffects?.();
  }
}

export async function recordWorkspaceCreationRepository(
  repository: WorkspaceCreationRepository,
): Promise<void> {
  const scope = context.getStore();
  const store = getW5IdentityStore();
  if (
    !scope?.active ||
    !scope.identityReservationId ||
    !scope.diagnostics ||
    !store
  )
    return;
  const repositories = [...(scope.diagnostics.repositories ?? [])];
  const index = repositories.findIndex(
    (entry) => entry.role === repository.role && entry.id === repository.id,
  );
  if (index < 0) repositories.push(repository);
  else repositories[index] = repository;
  const diagnostics: WorkspaceCreationDiagnostics = {
    ...scope.diagnostics,
    ownedPaths: Array.from(
      new Set([
        ...scope.diagnostics.ownedPaths,
        ...(repository.owned ? [repository.path] : []),
      ]),
    ),
    phase:
      repository.status === 'completed'
        ? 'before-canonical-commit'
        : repository.role === 'member'
          ? 'member-import'
          : repository.action === 'clone'
            ? 'remote-clone'
            : 'source-initialization',
    repositories,
  };
  await store.updateReservationDiagnostics(
    scope.identityReservationId,
    diagnostics,
  );
  scope.diagnostics = diagnostics;
}

export async function withWorkspaceCreationCommit<T>(
  options: W5CommitOptions,
  work: () => Promise<T>,
  beforeEffects?: () => void,
  preEffectFailure?: (error: unknown) => void,
): Promise<T> {
  const scope: CreationCommitContext = {
    options,
    active: true,
    beforeEffects,
    preEffectFailure,
  };
  try {
    return await context.run(scope, work);
  } finally {
    scope.active = false;
  }
}

function refuseBotProjectId(workspaceId: string): void {
  if (isBotProjectId(workspaceId))
    throw new IdentifierValidationError(
      'Invalid workspaceId: reserved for Bots',
    );
}

export async function commitWorkspaceCreation<T>(
  work: () => Promise<T>,
  workspaceIds: readonly string[] = [],
  beforeDecision?: () => void,
): Promise<T> {
  workspaceIds.forEach(refuseBotProjectId);
  const scope = context.getStore();
  if (!scope?.active) return work();
  const locks: W5RepositoryLock[] = [
    { kind: 'index', path: w5RecordReadPaths.index() },
    ...workspaceIds.map((id): W5RepositoryLock => ({
      kind: 'manifest',
      path: w5RecordReadPaths.manifest(id),
    })),
    ...workspaceIds.map((id): W5RepositoryLock => ({
      kind: 'list',
      path: w5RecordReadPaths.worktrees(id),
    })),
  ];
  const scopeBeforeDecision = scope.options.beforeDecision;
  const publication: W5CommitOptions = {
    operation: scope.options.operation,
    expectedRevisions: scope.options.expectedRevisions,
    beforeDecision:
      beforeDecision || scopeBeforeDecision
        ? (): void => {
            beforeDecision?.();
            scopeBeforeDecision?.();
          }
        : undefined,
    reservationId: scope.identityReservationId,
  };
  const result = await commitW5BoundaryStep(publication, locks, work);
  scope.options.expectedRevisions = publication.expectedRevisions;
  return result;
}

export async function pendingWorkspaceCreationIds(): Promise<string[]> {
  const reservations = (await getW5IdentityStore()?.readReservations()) ?? [];
  return reservations.flatMap((entry) => {
    const parsed = workspaceCreationDiagnosticsSchema.safeParse(
      entry.diagnostics,
    );
    return parsed.success ? [parsed.data.workspaceId] : [];
  });
}

export interface WorkspaceCreationReservation {
  prepare<T>(work: () => Promise<T>): Promise<T>;
  run<T>(work: () => Promise<T>): Promise<T>;
  releaseRemoved(this: void): Promise<void>;
}

export async function reserveWorkspaceCreation(
  workspaceId: string,
  ownedPaths: string[],
  options?: WorkspaceCreationReservationOptions,
): Promise<WorkspaceCreationReservation> {
  validateId(workspaceId, 'workspaceId');
  refuseBotProjectId(workspaceId);
  const store = getW5IdentityStore();
  if (!store)
    return {
      prepare: (work) => work(),
      run: (work) => work(),
      releaseRemoved: () => Promise.resolve(),
    };
  const parent = context.getStore();
  const reservationId = randomUUID();
  const diagnostics: WorkspaceCreationDiagnostics = {
    kind: 'local-workspace-create',
    workspaceId,
    ownedPaths,
    phase: 'before-canonical-commit',
  };
  await store.reserve({
    ...(isW5CaptureWorkspaceId(workspaceId) && {
      workspaceIdentity: workspaceId,
    }),
    reservationId,
    operation: parent?.active
      ? parent.options.operation
      : 'core.workspace.create',
    diagnostics,
  });
  if (parent?.active && !options?.releaseBeforeEffects)
    parent.beforeEffects?.();
  const scope: CreationCommitContext = {
    options: parent?.active
      ? parent.options
      : { operation: 'core.workspace.create' },
    beforeEffects: parent?.active ? parent.beforeEffects : undefined,
    active: true,
    identityReservationId: reservationId,
    diagnostics,
    preEffectFailure: parent?.active ? parent.preEffectFailure : undefined,
  };
  const execute = async <T>(
    work: () => Promise<T>,
    complete: boolean,
  ): Promise<T> => {
    let failed = false;
    try {
      return await context.run(scope, work);
    } catch (error) {
      failed = true;
      if (options?.releaseBeforeEffects && !scope.effectsStarted) {
        let released = false;
        try {
          await store.releaseReservation(reservationId);
          released = true;
        } catch {}
        if (released) scope.preEffectFailure?.(error);
      }
      throw error;
    } finally {
      if (complete || failed) scope.active = false;
    }
  };
  return {
    prepare: (work) => execute(work, false),
    run: (work) => execute(work, true),
    releaseRemoved: async (): Promise<void> => {
      if (scope.active)
        throw new Error('A running workspace creation cannot be released');
      await store.releaseReservation(reservationId);
    },
  };
}

export async function withLocalWorkspaceCreation<T>(
  workspaceId: string,
  ownedPaths: string[],
  work: () => Promise<T>,
): Promise<T> {
  const reservation = await reserveWorkspaceCreation(workspaceId, ownedPaths);
  return reservation.run(work);
}

export async function pendingWorkspaceCreationPaths(): Promise<string[]> {
  const reservations = (await getW5IdentityStore()?.readReservations()) ?? [];
  return reservations.flatMap((entry) => {
    const parsed = workspaceCreationDiagnosticsSchema.safeParse(
      entry.diagnostics,
    );
    return parsed.success ? parsed.data.ownedPaths : [];
  });
}

export async function workspaceCreationPathOccupied(
  path: string,
): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isMissingFileError(error)) return false;
    throw error;
  }
}
