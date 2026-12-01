// ---------------------------------------------------------------------------
// Add repository on the client (Task 6): the combine routes' paths, a strict
// reader for their `{ operation, worktree }` answer, the combine's standing,
// and the picker's candidate projects. Browser-safe and pure.
// ---------------------------------------------------------------------------

import {
  CLOUD_WORKTREE_COMBINE_FAILURE_COPY,
  CLOUD_WORKTREE_COMBINE_STATUSES,
  isCloudWorktreeCombineFailureCode,
  type CloudWorktreeCombineOperationDto,
  type CloudWorktreeCombineStatus,
} from '@/lib/cloud/cloud-worktree-combine-contracts';
import type { CloudWorktreeSummaryDto } from '@/lib/cloud/cloud-worktree-contracts';
import { cloudWorktreePath } from './cloud-worktree-lifecycle';
import { readWorktreeSummary } from './cloud-worktree-summaries';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * `POST` starts or resumes; `…/<operationId>` reads; `…/cancel` cancels.
 * Backend-relative: the combine routes are versioned (`/api/v1/cloud/…`).
 */
export function cloudWorktreeCombinePath(
  worktreeExternalId: string,
  operationId?: string,
): string {
  const base = `/v1${cloudWorktreePath(worktreeExternalId)}/combine`;
  return operationId === undefined
    ? base
    : `${base}/${encodeURIComponent(operationId)}`;
}

export function readCloudWorktreeCombineStatus(
  value: unknown,
): CloudWorktreeCombineStatus | undefined {
  return CLOUD_WORKTREE_COMBINE_STATUSES.find((status) => status === value);
}

function readDestination(
  value: unknown,
): CloudWorktreeCombineOperationDto['destination'] | undefined {
  if (value === null) return null;
  if (
    !isRecord(value) ||
    !isText(value.projectId) ||
    !isText(value.worktreeId) ||
    typeof value.created !== 'boolean'
  ) {
    return undefined;
  }
  return {
    projectId: value.projectId,
    worktreeId: value.worktreeId,
    created: value.created,
  };
}

function readFailure(
  value: unknown,
): CloudWorktreeCombineOperationDto['failure'] | undefined {
  if (value === null) return null;
  if (
    !isRecord(value) ||
    !isCloudWorktreeCombineFailureCode(value.code) ||
    typeof value.retryable !== 'boolean'
  ) {
    return undefined;
  }
  return { code: value.code, retryable: value.retryable };
}

function readOperation(
  value: unknown,
): CloudWorktreeCombineOperationDto | null {
  if (!isRecord(value)) return null;
  const status = readCloudWorktreeCombineStatus(value.status);
  const destination = readDestination(value.destination);
  const failure = readFailure(value.failure);
  if (
    !isText(value.id) ||
    status === undefined ||
    !isText(value.phase) ||
    !isRevision(value.revision) ||
    destination === undefined ||
    failure === undefined
  ) {
    return null;
  }
  return {
    id: value.id,
    status,
    phase: value.phase,
    revision: value.revision,
    destination,
    failure,
  };
}

export interface CloudWorktreeCombineAnswer {
  readonly operation: CloudWorktreeCombineOperationDto;
  /** The worktree as the answer saw it; null when it could not be read. */
  readonly worktree: CloudWorktreeSummaryDto | null;
}

/** A combine route's answer, or null when its operation is unreadable. */
export function readCloudWorktreeCombineAnswer(
  body: unknown,
): CloudWorktreeCombineAnswer | null {
  if (!isRecord(body)) return null;
  const operation = readOperation(body.operation);
  if (operation === null) return null;
  return { operation, worktree: readWorktreeSummary(body.worktree) };
}

/** What a saved attempt's status means for the dialog. */
export interface CloudWorktreeCombineStanding {
  readonly intent: 'neutral' | 'attention' | 'destructive' | 'positive';
  readonly title: string;
  readonly message: string;
  /** Polling or a resume can still move it forward. */
  readonly canResume: boolean;
  /** A cancel is still possible: nothing is decided yet. */
  readonly canCancel: boolean;
}

export function cloudWorktreeCombineStanding(
  operation: Pick<CloudWorktreeCombineOperationDto, 'status' | 'failure'>,
): CloudWorktreeCombineStanding {
  const failure =
    operation.failure === null
      ? null
      : CLOUD_WORKTREE_COMBINE_FAILURE_COPY[operation.failure.code];
  switch (operation.status) {
    case 'pending':
      return {
        intent: 'neutral',
        title: 'Adding repositories',
        message: `${
          failure ?? 'This worktree is paused while repositories are added.'
        } Closing this keeps it going.`,
        canResume: true,
        canCancel: true,
      };
    case 'blocked': {
      const canResume = operation.failure?.retryable === true;
      return {
        intent: 'attention',
        title: 'Adding repositories stopped',
        message: `${failure ?? 'Couldn’t add the repositories.'} ${
          canResume
            ? 'This worktree stays paused until you resume or cancel.'
            : 'This worktree stays paused until you cancel.'
        }`,
        canResume,
        canCancel: true,
      };
    }
    case 'cancelling':
      return {
        intent: 'neutral',
        title: 'Cancelling',
        message:
          'This worktree stays where it was. It resumes once the cancel finishes.',
        canResume: true,
        canCancel: false,
      };
    case 'cancelled':
      return {
        intent: failure === null ? 'neutral' : 'destructive',
        title: failure === null ? 'Cancelled' : 'Couldn’t add the repositories',
        message:
          failure ?? 'Nothing changed. This worktree stays in its project.',
        canResume: false,
        canCancel: false,
      };
    case 'committed':
    case 'completed':
      return {
        intent: 'neutral',
        title: 'Repositories added',
        message: 'This worktree moved to the combined project.',
        canResume: false,
        canCancel: false,
      };
  }
}

/** A project the picker may offer, as the cloud listing describes it. */
export interface CloudWorktreeCombineProject {
  /** `cloud:ws:<externalId>`. */
  readonly localId: string;
  readonly externalId: string;
  readonly name: string;
  readonly color: string;
  readonly ownerOrganizationId: string | null;
  readonly ready: boolean;
  readonly providerRepoId: string | null;
  /** Repositories it holds: 1 for one repository. */
  readonly repoCount: number;
  readonly temporary: boolean;
  /** A synthetic shared-with-me row: never a destination. */
  readonly sharedFrom: boolean;
}

/** The picker's option: the shared shape keyed by the project's external id. */
export interface CloudWorktreeCombineOption {
  readonly id: string;
  readonly name: string;
  readonly color: string;
  readonly isMultiRepo: boolean;
  readonly repoCount: number;
  readonly temporary: boolean;
}

/**
 * Candidates: other READY repository projects with the same owner. The
 * server revalidates access, deduplicates repositories and refuses a project
 * that adds nothing; here a one-repository project of the source's own
 * repository is left out because it can never add one.
 */
export function cloudWorktreeCombineOptions(
  source: CloudWorktreeCombineProject,
  projects: readonly CloudWorktreeCombineProject[],
): readonly CloudWorktreeCombineOption[] {
  return projects.flatMap((project) =>
    project.localId === source.localId ||
    project.sharedFrom ||
    !project.ready ||
    project.ownerOrganizationId !== source.ownerOrganizationId ||
    (project.repoCount === 1 &&
      project.providerRepoId !== null &&
      project.providerRepoId === source.providerRepoId)
      ? []
      : [
          {
            id: project.externalId,
            name: project.name,
            color: project.color,
            isMultiRepo: project.repoCount > 1,
            repoCount: project.repoCount,
            temporary: project.temporary,
          },
        ],
  );
}
