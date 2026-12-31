import type {
  CloudWorkspaceExecutionKind,
  RepositoryProvisioningState,
} from './cloud-repository-contracts';
import { CloudRepositoryError } from './cloud-repository-errors';
import type {
  CloudWorktreeErrorCode,
  CloudWorktreeState,
} from './cloud-worktree-contracts';
import { CloudWorktreeError } from './cloud-worktree-errors';

export interface CloudExecutionWorktreeTarget {
  readonly externalId: string;
  readonly state: CloudWorktreeState;
  readonly coreSandboxId: string | null;
  readonly archivedAt: Date | null;
  readonly purgedAt: Date | null;
  readonly sandboxRecoveryNeededAt: Date | null;
  readonly recoveryInProgress: boolean;
  readonly recoveryBlocked: boolean;
  readonly combining: boolean;
}

export interface CloudExecutionTarget {
  readonly workspace: { readonly executionKind: CloudWorkspaceExecutionKind };
  readonly worktree: CloudExecutionWorktreeTarget | null;
}

function bindingRefusal(
  target: CloudExecutionTarget,
): CloudWorktreeErrorCode | null {
  if (target.workspace.executionKind === 'REPOSITORY') {
    return target.worktree === null ? 'cloud-worktree-binding-missing' : null;
  }
  return target.worktree === null ? null : 'cloud-worktree-binding-invalid';
}

export function cloudExecutionTargetRefusal(
  target: CloudExecutionTarget,
): CloudWorktreeErrorCode | null {
  const binding = bindingRefusal(target);
  const { worktree } = target;
  if (binding !== null || worktree === null) return binding;
  if (worktree.combining) return 'cloud-worktree-combining';
  if (
    worktree.state === 'ARCHIVED' ||
    worktree.archivedAt !== null ||
    worktree.purgedAt !== null
  ) {
    return 'cloud-worktree-archived';
  }
  if (worktree.state === 'ARCHIVING') return 'cloud-worktree-archiving';
  if (worktree.state === 'CREATING') {
    return 'cloud-worktree-provisioning-in-progress';
  }
  if (worktree.state === 'FAILED') return 'cloud-worktree-provisioning-failed';
  if (worktree.recoveryInProgress && !worktree.recoveryBlocked) {
    return 'cloud-worktree-recovery-in-progress';
  }
  if (
    worktree.recoveryInProgress ||
    worktree.sandboxRecoveryNeededAt !== null
  ) {
    return 'cloud-worktree-recovery-needed';
  }
  return worktree.coreSandboxId === null
    ? 'cloud-worktree-binding-missing'
    : null;
}

export function staleChatBindingError(): CloudWorktreeError {
  return new CloudWorktreeError('cloud-worktree-binding-missing', {
    details: { reason: 'session-rehome-required' },
  });
}

export function assertCloudExecutionBinding(
  target: CloudExecutionTarget,
): void {
  const code = bindingRefusal(target);
  if (code !== null) throw new CloudWorktreeError(code);
}

export function assertCloudExecutionTarget(target: CloudExecutionTarget): void {
  const code = cloudExecutionTargetRefusal(target);
  if (code !== null) throw new CloudWorktreeError(code);
}

export function assertCloudWorkspaceExecutable(workspace: {
  readonly executionKind: CloudWorkspaceExecutionKind;
}): void {
  if (workspace.executionKind === 'REPOSITORY') {
    throw new CloudRepositoryError('cloud-repository-execution-unavailable');
  }
}

export interface CloudWorktreeMintableWorkspace {
  readonly executionKind: CloudWorkspaceExecutionKind;
  readonly repositoryProvisioningState: RepositoryProvisioningState | null;
  readonly repositorySandboxTemplateId: string | null;
  readonly repositorySandboxTemplateRevision: number;
}

export function assertCloudWorktreeMintable(
  workspace: CloudWorktreeMintableWorkspace,
): void {
  if (
    workspace.executionKind !== 'REPOSITORY' ||
    workspace.repositoryProvisioningState !== 'READY' ||
    workspace.repositorySandboxTemplateId === null ||
    workspace.repositorySandboxTemplateId === '' ||
    workspace.repositorySandboxTemplateRevision !== 1
  ) {
    throw new CloudWorktreeError('cloud-worktree-template-not-ready');
  }
}
