// ---------------------------------------------------------------------------
// The cloud run location resolver over the database (CAN-6672): the
// caller's cloud projects and worktrees as the cloud service reads them, and
// a repository project's checkouts as a new worktree would pin them.
// ---------------------------------------------------------------------------

import 'server-only';
import { CloudNotFoundError } from '@/lib/cloud/cloud-errors';
import { CloudWorktreeError } from '@/lib/cloud/cloud-worktree-errors';
import { GitHubCloudConnectionError } from '@/lib/github/cloud-connection-errors';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { refuse } from '@/lib/web-core/operations';
import {
  cloudRunLocationResolver,
  type CloudRunCheckout,
  type CloudRunLocationResolver,
  type CloudRunLocationSource,
} from './cloud-run-location';

const log = loggerFor('web-core');

export const PRISMA_CLOUD_RUN_LOCATION_SOURCE: CloudRunLocationSource = {
  async project(userId, projectId) {
    const row = await prisma.cloudWorkspace.findUnique({
      where: { externalId: projectId.toLowerCase() },
      select: {
        externalId: true,
        archivedAt: true,
        purgedAt: true,
        executionKind: true,
        repositoryProvisioningState: true,
        coreSandboxTemplateId: true,
        account: { select: { userId: true } },
        ownerOrganization: { select: { id: true, externalId: true } },
      },
    });
    if (row === null || row.purgedAt !== null || row.account.userId !== userId)
      return null;
    const { assertCloudWorkOwner } =
      await import('@/lib/cloud/cloud-work-owner');
    const { WorkOwnerRefusedError } =
      await import('@/lib/work-owner/verified-work-owner');
    let ownerAllowed = true;
    try {
      // An owner who left the project's organization reaches nothing (REG-3091).
      await assertCloudWorkOwner(userId, row.ownerOrganization);
    } catch (error) {
      if (!(error instanceof WorkOwnerRefusedError)) throw error;
      ownerAllowed = false;
    }
    return {
      externalId: row.externalId,
      ownerOrganizationId: row.ownerOrganization?.externalId ?? null,
      ownerAllowed,
      archived: row.archivedAt !== null,
      executionKind: row.executionKind,
      templateId:
        row.executionKind === 'REPOSITORY' &&
        row.repositoryProvisioningState === 'READY'
          ? row.coreSandboxTemplateId
          : null,
    };
  },

  async worktree(userId, worktreeId) {
    const { readOwnedWorktreeRow } =
      await import('@/lib/cloud/cloud-worktree-store');
    const row = await readOwnedWorktreeRow(userId, worktreeId);
    if (row === null) return null;
    return {
      externalId: row.externalId,
      projectId: row.cloudWorkspace.externalId,
      ready:
        row.state === 'READY' &&
        row.archivedAt === null &&
        row.cloudWorkspace.archivedAt === null &&
        row.activeCombineId === null &&
        row.recoveryProgress === null &&
        row.sandboxRecoveryNeededAt === null,
    };
  },

  async checkouts(userId, projectId) {
    const { resolveCloudProjectRunCheckouts } =
      await import('@/lib/cloud/cloud-worktrees');
    let checkouts: readonly CloudRunCheckout[];
    try {
      checkouts = await resolveCloudProjectRunCheckouts(userId, projectId);
    } catch (error) {
      throw checkoutRefusal(error);
    }
    return checkouts;
  },
};

/** A checkout resolution's failure as the start's refusal. */
export function checkoutRefusal(error: unknown): unknown {
  if (error instanceof CloudNotFoundError)
    return refuse('not_found', 'This project or worktree was not found.');
  if (error instanceof GitHubCloudConnectionError) {
    if (error.code === 'github-cloud-needs-reauth')
      return refuse(
        'failed_precondition',
        'Reconnect GitHub to run workflows in this project.',
        {
          code: 'core.pipeline.cloudRunRefused',
          details: { reason: 'github_reauth' },
        },
      );
    // Not connected, or the app can't see the repository: asking again
    // changes nothing until the person does (CAN-6869). Only a transient
    // GitHub or setup state is worth retrying.
    if (error.code === 'github-cloud-disconnected')
      return refuse(
        'failed_precondition',
        'Connect GitHub to run workflows in this project.',
        {
          code: 'core.pipeline.cloudRunRefused',
          details: { reason: 'github_disconnected' },
        },
      );
    if (
      error.code === 'github-cloud-needs-install' ||
      error.code === 'github-cloud-installation-not-visible'
    )
      return refuse(
        'failed_precondition',
        "The GitHub app can't reach this project's repository. Install it for the repository, then run again.",
        {
          code: 'core.pipeline.cloudRunRefused',
          details: { reason: 'github_needs_install' },
        },
      );
    return refuse(
      'unavailable',
      "Couldn't reach GitHub to pin this project's checkout. Try again in a moment.",
      { retry: { kind: 'same_request', delayMs: 5_000 } },
    );
  }
  if (error instanceof CloudWorktreeError) {
    log.info('cloud_run_checkout_refused', { code: error.code });
    return refuse(
      'failed_precondition',
      "This project's repositories can't be checked out for a run right now.",
      {
        code: 'core.pipeline.cloudRunRefused',
        details: { reason: 'checkout_unavailable' },
      },
    );
  }
  return error;
}

export const PRISMA_CLOUD_RUN_LOCATIONS: CloudRunLocationResolver =
  cloudRunLocationResolver(PRISMA_CLOUD_RUN_LOCATION_SOURCE);
