// ---------------------------------------------------------------------------
// The cloud execution boundary. Browser-safe.
//
// REG-3022 routes every chat of a repository project to its worktree's own
// sandbox through one explicit binding: the chat's worktree. Nothing in a
// REPOSITORY project ever runs on a project (Cowork) sandbox or on the
// account template Cowork projects are cut from, and a missing or foreign
// binding is a typed refusal, never a fallback.
//
// `assertCloudExecutionTarget` is the decision table every execution entry
// point (chat row claim, Core session start or fork, the project-sandbox
// mint) runs before it reserves, writes or calls anything. It decides on the
// target as the caller read it; the authoritative re-check runs again under
// the worktree row lock when the durable execution claim is admitted
// (`cloud-worktree-store.ts`), so a stale snapshot cannot pass a fence.
// `__tests__/cloud-execution-guard.test.ts` keeps a census of those entry
// points and the guard each one runs.
//
// `assertCloudWorkspaceExecutable` is the REG-3021 project-level refusal. It
// still fronts project files, which stay project-scoped and refused for
// repository projects (no project sandbox exists for them).
//
// `assertCloudWorktreeMintable` is the worktree mint's refusal (REG-3022 A5):
// a worktree sandbox is cut only from the project's own READY revision-1
// template, before any claim and again immediately before the Core create.
// ---------------------------------------------------------------------------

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

/** The worktree facts the execution decision reads. */
export interface CloudExecutionWorktreeTarget {
  readonly externalId: string;
  readonly state: CloudWorktreeState;
  /** The worktree's current Core sandbox; null until provisioning binds one. */
  readonly coreSandboxId: string | null;
  readonly archivedAt: Date | null;
  readonly purgedAt: Date | null;
  /** Sticky VM-loss marker. */
  readonly sandboxRecoveryNeededAt: Date | null;
  /** A rebuild is running (the row carries recovery progress). */
  readonly recoveryInProgress: boolean;
  /** The rebuild waits on the user's choice or is cancelling. */
  readonly recoveryBlocked: boolean;
  /** An Add repository combine owns the worktree (`activeCombineId`). */
  readonly combining: boolean;
}

export interface CloudExecutionTarget {
  readonly workspace: { readonly executionKind: CloudWorkspaceExecutionKind };
  /** The chat's (or request's) worktree; null when it names none. */
  readonly worktree: CloudExecutionWorktreeTarget | null;
}

/** The binding half of the decision table; null when the binding holds. */
function bindingRefusal(
  target: CloudExecutionTarget,
): CloudWorktreeErrorCode | null {
  if (target.workspace.executionKind === 'REPOSITORY') {
    return target.worktree === null ? 'cloud-worktree-binding-missing' : null;
  }
  return target.worktree === null ? null : 'cloud-worktree-binding-invalid';
}

/**
 * Why a target cannot execute now, or null when it can:
 *
 * - COWORK with no worktree executes on the project sandbox (unchanged);
 *   COWORK with a worktree → `cloud-worktree-binding-invalid`.
 * - REPOSITORY with no worktree → `cloud-worktree-binding-missing`.
 * - An unfinished combine → `cloud-worktree-combining`.
 * - ARCHIVED, or `archivedAt`/`purgedAt` set → `cloud-worktree-archived`;
 *   ARCHIVING → `cloud-worktree-archiving`; CREATING →
 *   `cloud-worktree-provisioning-in-progress`; FAILED →
 *   `cloud-worktree-provisioning-failed`.
 * - A running rebuild → `cloud-worktree-recovery-in-progress` (retryable);
 *   a blocked or cancelling one, or the recovery flag alone →
 *   `cloud-worktree-recovery-needed`.
 * - READY without a sandbox → `cloud-worktree-binding-missing`: an execution
 *   path never mints one (provisioning and recovery own the mint).
 */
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

/**
 * A chat whose session is bound to a sandbox other than its worktree's
 * current one (or to none) cannot dispatch: a Core fork or turn would run on
 * the retired sandbox, and its files and terminal would address it. Its
 * session must be rehomed onto the current sandbox first; until that exists
 * the request is refused.
 */
export function staleChatBindingError(): CloudWorktreeError {
  return new CloudWorktreeError('cloud-worktree-binding-missing', {
    details: { reason: 'session-rehome-required' },
  });
}

/**
 * The binding half alone: a Cowork chat names no worktree, and a repository
 * chat names exactly one. Decided on what the request asked for, before a
 * replay looks up its own claim and before any state fence.
 */
export function assertCloudExecutionBinding(
  target: CloudExecutionTarget,
): void {
  const code = bindingRefusal(target);
  if (code !== null) throw new CloudWorktreeError(code);
}

/** Throws the typed refusal `cloudExecutionTargetRefusal` names, if any. */
export function assertCloudExecutionTarget(target: CloudExecutionTarget): void {
  const code = cloudExecutionTargetRefusal(target);
  if (code !== null) throw new CloudWorktreeError(code);
}

/**
 * Throws `cloud-repository-execution-unavailable` for a REPOSITORY workspace:
 * the project-level refusal for project-scoped work (project files), which a
 * repository project never has a project sandbox for. Its copy says so, for
 * a READY project as much as for one still setting up.
 */
export function assertCloudWorkspaceExecutable(workspace: {
  readonly executionKind: CloudWorkspaceExecutionKind;
}): void {
  if (workspace.executionKind === 'REPOSITORY') {
    throw new CloudRepositoryError('cloud-repository-execution-unavailable');
  }
}

/**
 * The project facts a worktree mint reads. `OwnedWorkspace` satisfies it;
 * declared structurally so this module stays browser-safe.
 */
export interface CloudWorktreeMintableWorkspace {
  readonly executionKind: CloudWorkspaceExecutionKind;
  readonly repositoryProvisioningState: RepositoryProvisioningState | null;
  /** The project's own frozen template (`CloudWorkspace.coreSandboxTemplateId`). */
  readonly repositorySandboxTemplateId: string | null;
  readonly repositorySandboxTemplateRevision: number;
}

/**
 * Throws `cloud-worktree-template-not-ready` unless a new worktree sandbox
 * may be cut from this project: a REPOSITORY project whose REG-3021 setup is
 * READY, with its template stored and frozen at revision 1. A PENDING or
 * FAILED setup, a Cowork project and a missing template are all refused, so
 * nothing is claimed, minted or bought for them.
 */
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
