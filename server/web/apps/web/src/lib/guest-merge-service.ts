import { moveLedgerScopesToMergedAccount } from '@/lib/ledger/account-binding';
import { loggerFor } from '@/lib/logger';
import { pullRequestOwnerScopeKey } from '@/lib/telemetry/pull-request-owner-scope';
import { Prisma } from '../../generated/client';
import { CLOUD_WORKSPACE_REVISION_BUMP } from '@/lib/cloud/cloud-workspace-revision';

const logger = loggerFor('guest-merge-service');

export async function mergeGuestIntoUser(
  guestUserId: number,
  realUserId: number,
  tx: Prisma.TransactionClient,
): Promise<void> {
  if (guestUserId === realUserId) {
    return;
  }

  await tx.$queryRaw(
    Prisma.sql`SELECT id FROM users WHERE id = ${guestUserId} FOR UPDATE`,
  );

  const claimed = await tx.user.updateMany({
    where: { id: guestUserId, isAnonymous: true, status: 'ACTIVE' },
    data: { status: 'INACTIVE' },
  });
  if (claimed.count !== 1) {
    throw new Error(
      'Refusing to merge: source user is not an unmerged anonymous guest',
    );
  }

  const realOnboardingProfile = await tx.userOnboardingProfile.findUnique({
    where: { userId: realUserId },
    select: { userId: true },
  });
  if (realOnboardingProfile) {
    await tx.userOnboardingProfile.deleteMany({
      where: { userId: guestUserId },
    });
  } else {
    await tx.userOnboardingProfile.updateMany({
      where: { userId: guestUserId },
      data: { userId: realUserId },
    });
  }

  const realProviders = await tx.oAuthLink.findMany({
    where: { userId: realUserId },
    select: { provider: true },
  });
  if (realProviders.length > 0) {
    await tx.oAuthLink.deleteMany({
      where: {
        userId: guestUserId,
        provider: { in: realProviders.map((row) => row.provider) },
      },
    });
  }
  await tx.oAuthLink.updateMany({
    where: { userId: guestUserId },
    data: { userId: realUserId },
  });

  const realWorkspaceLocalIds = await tx.workspace.findMany({
    where: { createdByUserId: realUserId },
    select: { clientLocalId: true },
  });
  if (realWorkspaceLocalIds.length > 0) {
    await tx.workspace.deleteMany({
      where: {
        createdByUserId: guestUserId,
        clientLocalId: {
          in: realWorkspaceLocalIds.map((row) => row.clientLocalId),
        },
      },
    });
  }
  await tx.workspace.updateMany({
    where: { createdByUserId: guestUserId },
    data: { createdByUserId: realUserId },
  });
  await tx.workspace.updateMany({
    where: { ownerUserId: guestUserId },
    data: { ownerUserId: realUserId },
  });

  const realWorktreeIdentities = await tx.worktree.findMany({
    where: { createdByUserId: realUserId },
    select: { workspaceId: true, clientLocalId: true },
  });
  if (realWorktreeIdentities.length > 0) {
    await tx.worktree.deleteMany({
      where: {
        createdByUserId: guestUserId,
        OR: realWorktreeIdentities.map((row) => ({
          workspaceId: row.workspaceId,
          clientLocalId: row.clientLocalId,
        })),
      },
    });
  }
  await tx.worktree.updateMany({
    where: { createdByUserId: guestUserId },
    data: { createdByUserId: realUserId },
  });
  await tx.worktree.updateMany({
    where: { ownerUserId: guestUserId },
    data: { ownerUserId: realUserId },
  });

  await tx.plan.updateMany({
    where: { createdByUserId: guestUserId },
    data: { createdByUserId: realUserId },
  });
  await tx.plan.updateMany({
    where: { ownerUserId: guestUserId },
    data: { ownerUserId: realUserId },
  });

  await tx.pipelineRun.updateMany({
    where: { createdByUserId: guestUserId },
    data: { createdByUserId: realUserId },
  });
  await tx.pipelineRun.updateMany({
    where: { ownerUserId: guestUserId },
    data: { ownerUserId: realUserId },
  });

  await tx.transcriptTurn.updateMany({
    where: { createdByUserId: guestUserId },
    data: { createdByUserId: realUserId },
  });
  await tx.transcriptTurn.updateMany({
    where: { ownerUserId: guestUserId },
    data: { ownerUserId: realUserId },
  });

  const guestPullRequests = await tx.worktreePullRequest.findMany({
    where: { createdByUserId: guestUserId },
    select: {
      id: true,
      prUrl: true,
      ownerScopeKey: true,
      ownerType: true,
      ownerUserId: true,
      ownerOrganizationTeamId: true,
      ownerOrganizationId: true,
    },
  });
  const guestPullRequestTargets = guestPullRequests.map((pullRequest) => ({
    id: pullRequest.id,
    prUrl: pullRequest.prUrl,
    ownerType: pullRequest.ownerType,
    ownerScopeKey: pullRequestOwnerScopeKey({
      ownerUserId:
        pullRequest.ownerUserId === guestUserId
          ? realUserId
          : pullRequest.ownerUserId,
      ownerOrganizationTeamId: pullRequest.ownerOrganizationTeamId,
      ownerOrganizationId: pullRequest.ownerOrganizationId,
    }),
  }));
  const realPullRequests =
    guestPullRequestTargets.length === 0
      ? []
      : await tx.worktreePullRequest.findMany({
          where: {
            createdByUserId: realUserId,
            OR: guestPullRequestTargets.map((pullRequest) => ({
              prUrl: pullRequest.prUrl,
              ownerType: pullRequest.ownerType,
              ownerScopeKey: pullRequest.ownerScopeKey,
            })),
          },
          select: { prUrl: true, ownerType: true, ownerScopeKey: true },
        });
  const realPullRequestKeys = new Set(
    realPullRequests.map(
      (pullRequest) =>
        `${pullRequest.prUrl}\n${pullRequest.ownerType}\n${pullRequest.ownerScopeKey}`,
    ),
  );
  const collidingPullRequestIds = guestPullRequestTargets
    .filter((pullRequest) =>
      realPullRequestKeys.has(
        `${pullRequest.prUrl}\n${pullRequest.ownerType}\n${pullRequest.ownerScopeKey}`,
      ),
    )
    .map((pullRequest) => pullRequest.id);
  if (collidingPullRequestIds.length > 0) {
    await tx.worktreePullRequest.deleteMany({
      where: { id: { in: collidingPullRequestIds } },
    });
  }

  await tx.worktreePullRequest.updateMany({
    where: { createdByUserId: guestUserId },
    data: { createdByUserId: realUserId },
  });
  await tx.worktreePullRequest.updateMany({
    where: { ownerUserId: guestUserId },
    data: { ownerUserId: realUserId },
  });

  await tx.worktreeSummary.updateMany({
    where: { createdByUserId: guestUserId },
    data: { createdByUserId: realUserId },
  });

  await moveLedgerScopesToMergedAccount(tx, guestUserId, realUserId);

  await tx.pipeline.updateMany({
    where: { createdByUserId: guestUserId },
    data: { createdByUserId: realUserId },
  });
  await tx.pipeline.updateMany({
    where: { ownerUserId: guestUserId },
    data: { ownerUserId: realUserId },
  });

  await tx.customSkill.updateMany({
    where: { createdByUserId: guestUserId },
    data: { createdByUserId: realUserId },
  });
  await tx.customSkill.updateMany({
    where: { ownerUserId: guestUserId },
    data: { ownerUserId: realUserId },
  });

  await tx.skillCollection.updateMany({
    where: { createdByUserId: guestUserId },
    data: { createdByUserId: realUserId },
  });
  await tx.skillCollection.updateMany({
    where: { ownerUserId: guestUserId },
    data: { ownerUserId: realUserId },
  });

  const realPlanLocalIds = await tx.sharedPlan.findMany({
    where: { createdByUserId: realUserId },
    select: { clientLocalPlanId: true },
  });
  if (realPlanLocalIds.length > 0) {
    await tx.sharedPlan.deleteMany({
      where: {
        createdByUserId: guestUserId,
        clientLocalPlanId: {
          in: realPlanLocalIds.map((row) => row.clientLocalPlanId),
        },
      },
    });
  }
  await tx.sharedPlan.updateMany({
    where: { createdByUserId: guestUserId },
    data: { createdByUserId: realUserId },
  });
  await tx.sharedPlan.updateMany({
    where: { ownerUserId: guestUserId },
    data: { ownerUserId: realUserId },
  });

  await tx.pipelineRevision.updateMany({
    where: { savedByUserId: guestUserId },
    data: { savedByUserId: realUserId },
  });
  await tx.customSkillRevision.updateMany({
    where: { savedByUserId: guestUserId },
    data: { savedByUserId: realUserId },
  });
  await tx.customSkillPublicShare.updateMany({
    where: { publishedByUserId: guestUserId },
    data: { publishedByUserId: realUserId },
  });
  await tx.pipelinePublicShare.updateMany({
    where: { publishedByUserId: guestUserId },
    data: { publishedByUserId: realUserId },
  });
  await tx.skillCollectionRevision.updateMany({
    where: { savedByUserId: guestUserId },
    data: { savedByUserId: realUserId },
  });
  await tx.sharedPlanRevision.updateMany({
    where: { savedByUserId: guestUserId },
    data: { savedByUserId: realUserId },
  });
  await tx.sharedPlanComment.updateMany({
    where: { authorUserId: guestUserId },
    data: { authorUserId: realUserId },
  });
  await tx.shareEvent.updateMany({
    where: { actorUserId: guestUserId },
    data: { actorUserId: realUserId },
  });
  await tx.productActivityEvent.updateMany({
    where: { userId: guestUserId },
    data: { userId: realUserId },
  });
  await tx.curatedPluginEvent.updateMany({
    where: { actorUserId: guestUserId },
    data: { actorUserId: realUserId },
  });

  await tx.realtimeEvent.updateMany({
    where: { ownerType: 'USER', ownerUserId: guestUserId },
    data: { ownerUserId: realUserId },
  });

  const realTurnFeedbackMessageIds = await tx.turnFeedback.findMany({
    where: { userId: realUserId },
    select: { clientUserMessageId: true },
  });
  if (realTurnFeedbackMessageIds.length > 0) {
    await tx.turnFeedback.deleteMany({
      where: {
        userId: guestUserId,
        clientUserMessageId: {
          in: realTurnFeedbackMessageIds.map((row) => row.clientUserMessageId),
        },
      },
    });
  }
  await tx.turnFeedback.updateMany({
    where: { userId: guestUserId },
    data: { userId: realUserId },
  });

  await tx.userApiKey.deleteMany({
    where: { userId: guestUserId, source: 'GUEST' },
  });
  await tx.userApiKey.updateMany({
    where: { userId: guestUserId },
    data: { userId: realUserId },
  });
  await tx.cloudDelegationTreeBudget.updateMany({
    where: { userId: guestUserId },
    data: { userId: realUserId },
  });
  await tx.cloudDelegationTreeMember.updateMany({
    where: { userId: guestUserId },
    data: { userId: realUserId },
  });

  const realCloudAccount = await tx.cloudAccount.findFirst({
    where: { userId: realUserId },
    select: { id: true },
  });
  const guestCloudAccount = await tx.cloudAccount.findFirst({
    where: { userId: guestUserId },
    select: { id: true },
  });

  let guestRetainsCloudAccount = guestCloudAccount !== null;
  if (guestCloudAccount && !realCloudAccount) {
    await tx.cloudAccount.update({
      where: { userId: guestUserId },
      data: { userId: realUserId },
    });
    guestRetainsCloudAccount = false;
  } else if (guestCloudAccount) {
    const archivedWorkspaces = await tx.cloudWorkspace.updateMany({
      where: { accountId: guestCloudAccount.id, archivedAt: null },
      data: { archivedAt: new Date(), ...CLOUD_WORKSPACE_REVISION_BUMP },
    });
    logger.warn('guest cloud content left behind on merge', {
      guestUserId,
      realUserId,
      guestCloudAccountId: guestCloudAccount.id,
      archivedWorkspaceCount: archivedWorkspaces.count,
    });
  }

  const guestBillingAccount = await tx.billingAccount.findFirst({
    where: { userId: guestUserId },
    select: { id: true },
  });
  const guestBusinessBootstrap = await tx.billingBusinessBootstrap.findFirst({
    where: { userId: guestUserId },
    select: { id: true },
  });
  const guestLedgerEntry = await tx.aiCreditLedgerEntry.findFirst({
    where: { userId: guestUserId },
    select: { id: true },
  });
  const guestPendingDebit = await tx.coworkSessionPendingDebit.findFirst({
    where: { userId: guestUserId },
    select: { id: true },
  });
  const canDeleteGuest =
    guestBillingAccount === null &&
    guestBusinessBootstrap === null &&
    guestLedgerEntry === null &&
    guestPendingDebit === null &&
    !guestRetainsCloudAccount;

  if (canDeleteGuest) {
    await tx.user.delete({ where: { id: guestUserId } });
  } else {
    await tx.session.deleteMany({ where: { userId: guestUserId } });
    await tx.guestDevice.deleteMany({ where: { userId: guestUserId } });
    await tx.guestLinkTicket.deleteMany({
      where: { userId: guestUserId, consumedAt: null },
    });
    await tx.desktopOAuthCode.updateMany({
      where: { guestUserId, consumedAt: null },
      data: { guestUserId: null },
    });
  }

  logger.info('Merged guest user into real user', {
    guestUserId,
    realUserId,
    guestDisposition: canDeleteGuest ? 'deleted' : 'tombstoned',
    guestHadRestrictedBillingRows:
      guestBillingAccount !== null ||
      guestBusinessBootstrap !== null ||
      guestLedgerEntry !== null ||
      guestPendingDebit !== null,
    guestRetainsCloudAccount,
  });
}
