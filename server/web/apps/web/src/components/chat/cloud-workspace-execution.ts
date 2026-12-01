// ---------------------------------------------------------------------------
// How the browser decides whether a cloud project can execute (REG-3021,
// REG-3022).
//
// A workspace listing row says how it executes in `executionKind`; older
// servers omit it, and those rows are Cowork. The sidebar projection's
// structural `type` never answers this question: execution availability comes
// from the explicit kind, read here, and nowhere else in the client.
//
// Fails closed. A REPOSITORY row stays a REPOSITORY project even when the
// server could not read its repository (it then sends `repository: null`),
// and a row whose execution fields are inconsistent or unknown reads as
// "unknown", which is never executable. Nothing here ever turns a repository
// project into Cowork, so a composer draft can never fall through to the
// account sandbox Cowork projects share.
//
// A repository project's chats run in their own worktrees (REG-3022), so it
// executes like any project; what it gates separately is creating a NEW
// worktree (`cloudWorktreeCreationRefusal`), which needs Cloud Git,
// the deployment's readiness and a READY project setup.
//
// Browser-safe and pure.
// ---------------------------------------------------------------------------

import {
  readCloudWorkspaceExecution,
  type CloudWorkspaceExecutionSummary,
} from '@/lib/cloud/cloud-repository-contracts';
import { CLOUD_WORKTREE_ERROR_COPY } from '@/lib/cloud/cloud-worktree-errors';

/**
 * Why no work starts in a project whose execution kind could not be read.
 * Local copy: the server's `cloud-repository-execution-unavailable` copy is
 * about refused project files, which is not what is wrong here.
 */
export const CLOUD_WORKSPACE_EXECUTION_UNAVAILABLE_MESSAGE =
  "Couldn't read this project's details. Reload the page and try again.";

/**
 * Why a repository project whose setup is not READY takes no new worktree:
 * the sentence the server refuses a new worktree with, so the notice already
 * says what a submit would.
 */
export const CLOUD_WORKTREE_SETUP_NOT_READY_MESSAGE =
  CLOUD_WORKTREE_ERROR_COPY['cloud-worktree-template-not-ready'];

/**
 * Why New task makes no worktree in a repository project while Cloud Git
 * or the deployment's readiness is off. Existing worktrees keep
 * working either way.
 */
export const CLOUD_WORKTREE_CREATION_UNAVAILABLE_MESSAGE =
  "New worktrees aren't available yet.";

/**
 * What decides whether a NEW repository worktree may be created, as the
 * server projects it to the browser (`chat-page.tsx`): Cloud Git
 * and the deployment's readiness. The browser never reads either from
 * the environment itself.
 */
export interface CloudWorktreeCreationGates {
  readonly cloudGitEnabled: boolean;
  readonly worktreeCreationAvailable: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A listing row's execution fields, or `null` when they cannot be trusted.
 *
 * An absent kind is Cowork (an older server). A REPOSITORY row keeps its
 * kind with `repository: null` when its summary is missing or unreadable.
 * Anything else inconsistent (an unknown kind, a Cowork row carrying a
 * repository) is `null`, which callers treat as not executable.
 */
export function readCloudWorkspaceRowExecution(
  value: unknown,
): CloudWorkspaceExecutionSummary | null {
  const execution = readCloudWorkspaceExecution(value);
  if (execution !== null) return execution;
  if (isRecord(value) && value.executionKind === 'REPOSITORY') {
    return { executionKind: 'REPOSITORY', repository: null };
  }
  return null;
}

/**
 * Whether work may start in a project with these execution fields: yes for a
 * Cowork project and for a repository project, whose chats run in their own
 * worktrees (REG-3022); no for fields that could not be read. Creating a new
 * repository worktree has its own gate (`cloudWorktreeCreationRefusal`).
 */
export function isCloudWorkspaceExecutionAvailable(
  execution: CloudWorkspaceExecutionSummary | null,
): boolean {
  return execution !== null;
}

/**
 * Why New task cannot create a worktree in this project, or `null` when it
 * can. Only a repository project is gated here: Cloud Git or the readiness
 * switch off refuses with the creation copy, and a project whose REG-3021
 * setup is not READY (or could not be read) with the setup copy, before any
 * request. Cowork projects, and rows whose kind could not be read (refused by
 * `isCloudWorkspaceExecutionAvailable` instead), answer `null`.
 */
export function cloudWorktreeCreationRefusal(
  execution: CloudWorkspaceExecutionSummary | null,
  gates: CloudWorktreeCreationGates,
): string | null {
  if (execution === null || execution.executionKind !== 'REPOSITORY') {
    return null;
  }
  if (!gates.cloudGitEnabled || !gates.worktreeCreationAvailable) {
    return CLOUD_WORKTREE_CREATION_UNAVAILABLE_MESSAGE;
  }
  return execution.repository?.provisioningState === 'READY'
    ? null
    : CLOUD_WORKTREE_SETUP_NOT_READY_MESSAGE;
}
