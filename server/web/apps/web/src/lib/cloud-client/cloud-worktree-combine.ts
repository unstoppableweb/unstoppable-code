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
  readonly worktree: CloudWorktreeSummaryDto | null;
}

export function readCloudWorktreeCombineAnswer(
  body: unknown,
): CloudWorktreeCombineAnswer | null {
  if (!isRecord(body)) return null;
  const operation = readOperation(body.operation);
  if (operation === null) return null;
  return { operation, worktree: readWorktreeSummary(body.worktree) };
}

export interface CloudWorktreeCombineStanding {
  readonly intent: 'neutral' | 'attention' | 'destructive' | 'positive';
  readonly title: string;
  readonly message: string;
  readonly canResume: boolean;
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

export interface CloudWorktreeCombineProject {
  readonly localId: string;
  readonly externalId: string;
  readonly name: string;
  readonly color: string;
  readonly ownerOrganizationId: string | null;
  readonly ready: boolean;
  readonly providerRepoId: string | null;
  readonly repoCount: number;
  readonly temporary: boolean;
  readonly sharedFrom: boolean;
}

export interface CloudWorktreeCombineOption {
  readonly id: string;
  readonly name: string;
  readonly color: string;
  readonly isMultiRepo: boolean;
  readonly repoCount: number;
  readonly temporary: boolean;
}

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
